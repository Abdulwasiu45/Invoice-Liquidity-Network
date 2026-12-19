import { useQuery } from '@tanstack/react-query';
import type { ILNClient, Invoice } from '@iln/sdk';
import { useILNClient } from '../context';
import type { InvoiceRole } from './useInvoiceList';

export type { InvoiceRole };

export interface UseInvoicesOptions {
  role?: InvoiceRole;
  /** 1-based page number. See {@link normalizeInvoicePagination}. */
  page?: number;
  /** Rows per page, capped at {@link MAX_INVOICE_PAGE_SIZE}. */
  pageSize?: number;
}

export interface UseInvoicesResult {
  data: Invoice[] | undefined;
  totalCount: number;
  /** Effective (normalized) page number. */
  page: number;
  /** Effective (normalized) page size. */
  pageSize: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
  isLoading: boolean;
  error: Error | null;
}

export const DEFAULT_INVOICE_PAGE = 1;
export const DEFAULT_INVOICE_PAGE_SIZE = 10;
/** Upper bound on rows rendered per page. */
export const MAX_INVOICE_PAGE_SIZE = 100;

/**
 * Pagination policy for {@link useInvoices}.
 *
 * - `page`: non-finite or non-numeric values fall back to 1; fractional
 *   values are floored; anything below 1 is clamped to 1.
 * - `pageSize`: non-finite or non-numeric values fall back to
 *   {@link DEFAULT_INVOICE_PAGE_SIZE}; fractional values are floored; a
 *   result below 1 falls back to the default; values above
 *   {@link MAX_INVOICE_PAGE_SIZE} are clamped to the cap.
 *
 * The returned values are what the hook slices with, reports in its result,
 * and uses in its query key.
 */
export function normalizeInvoicePagination(
  page: unknown = DEFAULT_INVOICE_PAGE,
  pageSize: unknown = DEFAULT_INVOICE_PAGE_SIZE
): { page: number; pageSize: number } {
  let effectivePage = DEFAULT_INVOICE_PAGE;
  if (typeof page === 'number' && Number.isFinite(page)) {
    effectivePage = Math.max(DEFAULT_INVOICE_PAGE, Math.floor(page));
  }

  let effectivePageSize = DEFAULT_INVOICE_PAGE_SIZE;
  if (typeof pageSize === 'number' && Number.isFinite(pageSize)) {
    const floored = Math.floor(pageSize);
    if (floored >= 1) {
      effectivePageSize = Math.min(MAX_INVOICE_PAGE_SIZE, floored);
    }
  }

  return { page: effectivePage, pageSize: effectivePageSize };
}

/**
 * Statuses in which an LP still has capital deployed in an invoice: partially
 * or fully funded, or under dispute/appeal review after funding.
 */
export const LP_ACTIVE_POSITION_STATUSES = [
  'PartiallyFunded',
  'Funded',
  'Disputed',
  'Appealed',
] as const;

/**
 * Payer history covers every canonical lifecycle state, so an invoice stays
 * visible to its payer after it is funded, settled, disputed or closed.
 */
export const PAYER_HISTORY_STATUSES = [
  'Pending',
  'PartiallyFunded',
  'Funded',
  'Paid',
  'Defaulted',
  'Appealed',
  'Disputed',
  'Expired',
  'Cancelled',
] as const;

function compareInvoiceIds(a: Invoice, b: Invoice): number {
  try {
    const left = BigInt(a.id as bigint | number | string);
    const right = BigInt(b.id as bigint | number | string);
    return left < right ? -1 : left > right ? 1 : 0;
  } catch {
    return String(a.id).localeCompare(String(b.id));
  }
}

/**
 * Fetch each status, keep invoices matching `predicate`, drop duplicates that
 * appear in more than one status result, and return them ordered by id.
 */
async function fetchByStatuses(
  client: ILNClient,
  statuses: readonly string[],
  predicate: (invoice: Invoice) => boolean
): Promise<Invoice[]> {
  const results = await Promise.all(statuses.map((status) => client.getInvoicesByStatus(status)));
  const byId = new Map<string, Invoice>();
  for (const invoices of results) {
    for (const invoice of invoices) {
      const key = String(invoice.id);
      if (!byId.has(key) && predicate(invoice)) {
        byId.set(key, invoice);
      }
    }
  }
  return Array.from(byId.values()).sort(compareInvoiceIds);
}

const invoicesKeys = {
  all: ['invoices', 'paginated'] as const,
  list: (address: string, role: InvoiceRole, page: number, pageSize: number) =>
    [...invoicesKeys.all, address, role, page, pageSize] as const,
};

/**
 * Fetches a paginated list of invoices filtered by address and role.
 *
 * - `issuer`: invoices submitted by `address`.
 * - `lp`: active positions ({@link LP_ACTIVE_POSITION_STATUSES}) whose
 *   `funder` is `address`.
 * - `payer`: invoices owed by `address` in any lifecycle state
 *   ({@link PAYER_HISTORY_STATUSES}).
 *
 * `page` and `pageSize` are normalized by {@link normalizeInvoicePagination}.
 *
 * @param address - The Stellar address to filter by
 * @param options - Optional role, page, and pageSize controls
 * @returns {UseInvoicesResult} Paginated invoices, pagination metadata, loading state, and error
 *
 * @example
 * ```tsx
 * function InvoiceListPage({ address }: { address: string }) {
 *   const [page, setPage] = React.useState(1);
 *   const { data, hasNextPage, hasPreviousPage } = useInvoices(address, {
 *     role: 'issuer',
 *     page,
 *     pageSize: 5,
 *   });
 *
 *   return (
 *     <>
 *       <InvoiceTable invoices={data ?? []} />
 *       <button disabled={!hasPreviousPage} onClick={() => setPage((p) => p - 1)}>Prev</button>
 *       <button disabled={!hasNextPage} onClick={() => setPage((p) => p + 1)}>Next</button>
 *     </>
 *   );
 * }
 * ```
 */
export function useInvoices(address: string, options: UseInvoicesOptions = {}): UseInvoicesResult {
  const { role = 'issuer' } = options;
  const { page, pageSize } = normalizeInvoicePagination(options.page, options.pageSize);
  const client = useILNClient();

  const {
    data: allData,
    isLoading,
    error,
  } = useQuery({
    queryKey: invoicesKeys.list(address, role, page, pageSize),
    queryFn: async () => {
      switch (role) {
        case 'issuer':
          return client.getInvoicesByIssuer(address);
        case 'lp':
          return fetchByStatuses(
            client,
            LP_ACTIVE_POSITION_STATUSES,
            (inv) => inv.funder === address
          );
        case 'payer':
          return fetchByStatuses(client, PAYER_HISTORY_STATUSES, (inv) => inv.payer === address);
        default:
          return [];
      }
    },
    enabled: !!address && address.startsWith('G'),
    staleTime: 30_000,
  });

  const totalCount = allData?.length ?? 0;
  const start = (page - 1) * pageSize;
  const end = start + pageSize;
  const data = allData?.slice(start, end);

  return {
    data,
    totalCount,
    page,
    pageSize,
    hasNextPage: end < totalCount,
    hasPreviousPage: page > 1,
    isLoading,
    error: error instanceof Error ? error : null,
  };
}
