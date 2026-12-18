import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockGovernanceClient } from './mock-governance-client.js';
import type { Proposal } from './types.js';

// votingEndsAt is in Unix seconds, matching createProposal.
const VOTING_ENDS = 1_800_000_000;
const QUORUM = 100;

function proposal(overrides: Partial<Proposal> = {}): Proposal {
  return {
    id: 1,
    title: 'Lower fee',
    description: 'Test proposal',
    type: 'ParameterChange',
    status: 'Active',
    proposer: 'GPROPOSER',
    createdAt: VOTING_ENDS - 86_400,
    votingStartsAt: VOTING_ENDS - 86_400,
    votingEndsAt: VOTING_ENDS,
    votesFor: 0,
    votesAgainst: 0,
    votesAbstain: 0,
    quorumRequired: QUORUM,
    parameterChanges: [{ parameter: 'fee_rate_bps', newValue: '50' }],
    ...overrides,
  } as Proposal;
}

/** Runs a client call while fake timers advance, returning its outcome instead of throwing. */
async function call<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: Error }> {
  const outcome = p.then(
    (value) => ({ ok: true as const, value }),
    (error: Error) => ({ ok: false as const, error })
  );
  await vi.runAllTimersAsync();
  return outcome;
}

function atSecond(sec: number): void {
  vi.setSystemTime(new Date(sec * 1000));
}

describe('MockGovernanceClient voting window (#1604)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('accepts a vote before votingEndsAt', async () => {
    const client = new MockGovernanceClient({ proposals: [proposal()] });
    atSecond(VOTING_ENDS - 1);

    const result = await call(client.castVote(1, 'For', 'GVOTER'));

    expect(result.ok).toBe(true);
  });

  it('refuses a vote at exactly votingEndsAt', async () => {
    const client = new MockGovernanceClient({ proposals: [proposal()] });
    atSecond(VOTING_ENDS);

    const result = await call(client.castVote(1, 'For', 'GVOTER'));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.message).toContain('closed');
  });

  it('refuses a vote after votingEndsAt and leaves the tally unchanged', async () => {
    const client = new MockGovernanceClient({ proposals: [proposal()] });
    atSecond(VOTING_ENDS + 60);

    const result = await call(client.castVote(1, 'For', 'GVOTER'));
    const after = await call(client.fetchProposal(1));

    expect(result.ok).toBe(false);
    expect(after.ok && after.value?.votesFor).toBe(0);
  });
});

describe('MockGovernanceClient execution checks (#1605)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('refuses to execute while voting is still open and leaves the status unchanged', async () => {
    const client = new MockGovernanceClient({
      proposals: [proposal({ status: 'Passed', votesFor: 200, votesAgainst: 0 })],
    });
    atSecond(VOTING_ENDS - 1);

    const result = await call(client.executeProposal(1, 'GEXEC'));
    const after = await call(client.fetchProposal(1));

    expect(result.ok).toBe(false);
    expect(after.ok && after.value?.status).toBe('Passed');
  });

  it('refuses to execute a proposal that did not reach quorum', async () => {
    const client = new MockGovernanceClient({
      proposals: [proposal({ status: 'Passed', votesFor: 10, votesAgainst: 0 })],
    });
    atSecond(VOTING_ENDS + 1);

    const result = await call(client.executeProposal(1, 'GEXEC'));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.message).toContain('quorum');
  });

  it('refuses to execute a proposal that did not win a majority', async () => {
    const client = new MockGovernanceClient({
      proposals: [proposal({ status: 'Passed', votesFor: 100, votesAgainst: 100 })],
    });
    atSecond(VOTING_ENDS + 1);

    const result = await call(client.executeProposal(1, 'GEXEC'));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.message).toContain('did not pass');
  });

  it('executes a passed, closed, quorate proposal and applies its change', async () => {
    const client = new MockGovernanceClient({
      proposals: [proposal({ status: 'Passed', votesFor: 200, votesAgainst: 50 })],
    });
    atSecond(VOTING_ENDS + 1);

    const result = await call(client.executeProposal(1, 'GEXEC'));
    const after = await call(client.fetchProposal(1));

    expect(result.ok).toBe(true);
    expect(after.ok && after.value?.status).toBe('Executed');
  });
});
