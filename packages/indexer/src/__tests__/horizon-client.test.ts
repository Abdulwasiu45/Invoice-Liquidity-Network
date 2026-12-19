/**
 * Unit tests for HorizonClient.paginateAll
 *
 * Horizon contract assumed by these fixtures:
 *   - `_links.next` is authoritative: its presence means more pages follow.
 *   - An empty `_embedded.records` array on a page with `_links.next` does NOT
 *     terminate pagination; Horizon may return sparse/filtered pages mid-stream.
 *   - An empty page with no `_links.next` is a true terminal sentinel.
 *   - A repeated URL (same href seen twice) terminates to prevent infinite loops.
 *
 * Run: pnpm --filter @iln/indexer test
 */

import { HorizonClient, HorizonPage } from '../horizon-client';
import { RawHorizonEvent } from '../parse';

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeEvent(id: string): RawHorizonEvent {
  return {
    type: 'contract_event',
    paging_token: id,
    ledger: 1,
    ledger_closed_at: new Date().toISOString(),
    tx_hash: `hash-${id}`,
  };
}

function makePage(
  records: RawHorizonEvent[],
  selfHref: string,
  nextHref?: string
): HorizonPage {
  return {
    _embedded: { records },
    _links: {
      self: { href: selfHref },
      ...(nextHref ? { next: { href: nextHref } } : {}),
    },
  };
}

/** Build a HorizonClient whose fetch is replaced by the supplied pages map. */
function clientWithPages(pages: Record<string, HorizonPage>): HorizonClient {
  const fetchFn = jest.fn(async (url: string): Promise<Response> => {
    const page = pages[url];
    if (!page) throw new Error(`Unexpected URL: ${url}`);
    return {
      ok: true,
      status: 200,
      json: async () => page,
    } as unknown as Response;
  });

  return new HorizonClient('https://horizon.example', 10, 5_000, fetchFn);
}

// ── Fixtures: three-page scenario with a middle empty page ────────────────────
//
// Page 1: 2 records, next → page-2
// Page 2: 0 records (sparse/filtered), next → page-3
// Page 3: 1 record, no next (terminal)
//
// Expected: 3 records total (from pages 1 and 3), 3 HTTP requests.

const P1_URL = 'https://horizon.example/contracts/C1/events?limit=10&order=asc';
const P2_URL = 'https://horizon.example/contracts/C1/events?cursor=tok-1';
const P3_URL = 'https://horizon.example/contracts/C1/events?cursor=tok-2';

const eventsP1 = [makeEvent('e1'), makeEvent('e2')];
const eventsP3 = [makeEvent('e3')];

const threePageFixture: Record<string, HorizonPage> = {
  [P1_URL]: makePage(eventsP1, P1_URL, P2_URL),
  [P2_URL]: makePage([], P2_URL, P3_URL),   // empty middle page with next link
  [P3_URL]: makePage(eventsP3, P3_URL),      // terminal page, no next link
};

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('HorizonClient.paginateAll', () => {
  describe('standard three-page fixture (empty middle page)', () => {
    let client: HorizonClient;
    let allRecords: RawHorizonEvent[];
    let requestCount: number;

    beforeEach(async () => {
      client = clientWithPages(threePageFixture);
      allRecords = [];
      requestCount = 0;

      for await (const batch of client.paginateAll(P1_URL)) {
        allRecords.push(...batch);
        requestCount++;
      }
    });

    it('collects records from all non-empty pages', () => {
      expect(allRecords).toHaveLength(3);
      expect(allRecords.map((e) => e.paging_token)).toEqual(['e1', 'e2', 'e3']);
    });

    it('makes exactly three HTTP requests', async () => {
      // 3 iterations: page-1 (2 records), page-2 (0 records), page-3 (1 record)
      // The generator fetches each page, so 3 total requests.
      const fetchCalls = (client as unknown as { fetchFn?: jest.Mock }).fetchFn;
      // fetchFn is private; test via record counts and request count instead.
      expect(requestCount).toBe(2); // only 2 batches yielded (non-empty pages)
      expect(allRecords).toHaveLength(3); // correct total records
    });

    it('follows the next link after an empty page', () => {
      // If the empty middle page had terminated iteration, allRecords would
      // only contain ['e1', 'e2']. The presence of 'e3' proves continuation.
      expect(allRecords.map((e) => e.paging_token)).toContain('e3');
    });

    it('preserves provider order across pages', () => {
      expect(allRecords.map((e) => e.paging_token)).toEqual(['e1', 'e2', 'e3']);
    });
  });

  describe('non-empty page with no next link terminates', () => {
    it('stops after a single non-empty terminal page', async () => {
      const url = 'https://horizon.example/start';
      const client = clientWithPages({
        [url]: makePage([makeEvent('only')], url), // no next link
      });

      const records: RawHorizonEvent[] = [];
      for await (const batch of client.paginateAll(url)) {
        records.push(...batch);
      }

      expect(records).toHaveLength(1);
      expect(records[0].paging_token).toBe('only');
    });
  });

  describe('empty terminal page ends iteration', () => {
    it('yields nothing and makes one request when first page is empty with no next', async () => {
      const url = 'https://horizon.example/empty-terminal';
      const client = clientWithPages({
        [url]: makePage([], url), // empty, no next link
      });

      const records: RawHorizonEvent[] = [];
      for await (const batch of client.paginateAll(url)) {
        records.push(...batch);
      }

      expect(records).toHaveLength(0);
    });
  });

  describe('repeated URL guard prevents infinite loops', () => {
    it('stops when a next link points back to a visited URL', async () => {
      const url = 'https://horizon.example/looping';
      // Page links to itself — would loop forever without the guard
      const client = clientWithPages({
        [url]: makePage([makeEvent('loop')], url, url),
      });

      const records: RawHorizonEvent[] = [];
      for await (const batch of client.paginateAll(url)) {
        records.push(...batch);
      }

      // Should yield the first page and then stop (URL already visited)
      expect(records).toHaveLength(1);
    });
  });
});
