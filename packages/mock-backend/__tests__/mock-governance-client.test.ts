import { describe, it, expect, beforeEach } from 'vitest';
import { MockGovernanceClient } from '../src/mock-governance-client.js';
import { CAROL } from '../src/seed.js';
import type { Proposal } from '../src/types.js';

function makeClient() {
  return new MockGovernanceClient();
}

describe('MockGovernanceClient — reads', () => {
  it('fetchProposals returns 6 seed proposals', async () => {
    const client = makeClient();
    const proposals = await client.fetchProposals();
    expect(proposals.length).toBeGreaterThanOrEqual(6);
  });

  it('fetchProposal returns correct proposal', async () => {
    const client = makeClient();
    const proposal = await client.fetchProposal(1);
    expect(proposal).not.toBeNull();
    expect(proposal!.id).toBe(1);
    expect(proposal!.status).toBe('Active');
  });

  it('fetchProposal returns null for unknown id', async () => {
    const client = makeClient();
    expect(await client.fetchProposal(9999)).toBeNull();
  });

  it('fetchProposals includes Active, Passed, Executed, Failed statuses', async () => {
    const client = makeClient();
    const proposals = await client.fetchProposals();
    const statuses = new Set(proposals.map((p) => p.status));
    expect(statuses).toContain('Active');
    expect(statuses).toContain('Passed');
    expect(statuses).toContain('Executed');
    expect(statuses).toContain('Failed');
  });

  it('getVotingPower returns default 1250', async () => {
    const client = makeClient();
    expect(await client.getVotingPower(CAROL)).toBe(1_250);
  });

  it('fetchProtocolParameters returns expected structure', async () => {
    const client = makeClient();
    const params = await client.fetchProtocolParameters();
    expect(params.feeRateBps).toBeGreaterThan(0);
    expect(params.maxDiscountRateBps).toBeGreaterThan(0);
    expect(params.acceptedTokens.length).toBeGreaterThan(0);
    expect(params.minProposalILN).toBeGreaterThan(0);
  });
});

describe('MockGovernanceClient — castVote', () => {
  it('castVote increments votesFor', async () => {
    const client = makeClient();
    const before = (await client.fetchProposal(1))!;
    await client.castVote(1, 'For', CAROL);
    const after = (await client.fetchProposal(1))!;
    expect(after.votesFor).toBe(before.votesFor + 1_250);
    expect(after.userVote).toBe('For');
  });

  it('castVote increments votesAgainst', async () => {
    const client = makeClient();
    const before = (await client.fetchProposal(1))!;
    await client.castVote(1, 'Against', CAROL);
    const after = (await client.fetchProposal(1))!;
    expect(after.votesAgainst).toBe(before.votesAgainst + 1_250);
  });

  it('castVote returns a tx hash string', async () => {
    const client = makeClient();
    const hash = await client.castVote(1, 'Abstain', CAROL);
    expect(typeof hash).toBe('string');
    expect(hash.length).toBeGreaterThan(0);
  });

  it('castVote prevents double-voting', async () => {
    const client = makeClient();
    await client.castVote(1, 'For', CAROL);
    await expect(client.castVote(1, 'Against', CAROL)).rejects.toThrow(/Already voted/);
  });

  it('castVote rejects vote on non-Active proposal', async () => {
    const client = makeClient();
    // Proposal 4 is Executed
    await expect(client.castVote(4, 'For', CAROL)).rejects.toThrow(/not active/);
  });
});

function proposalFixture(overrides: Partial<Proposal> & { id: number }): Proposal {
  const now = Math.floor(Date.now() / 1000);
  return {
    title: 'Fixture',
    description: 'Fixture proposal',
    type: 'ParameterUpdate',
    status: 'Passed',
    proposer: CAROL,
    createdAt: now - 1_000,
    votingStartsAt: now - 1_000,
    votingEndsAt: now - 500,
    votesFor: 0,
    votesAgainst: 0,
    votesAbstain: 0,
    quorumRequired: 100_000,
    ...overrides,
  };
}

describe('MockGovernanceClient — executeProposal', () => {
  it('applies a supported parameter change and marks the proposal Executed', async () => {
    const client = new MockGovernanceClient({
      proposals: [
        proposalFixture({
          id: 10,
          parameterChanges: [{ parameter: 'fee_rate_bps', currentValue: '50', newValue: '75' }],
        }),
      ],
    });
    expect((await client.fetchProtocolParameters()).feeRateBps).toBe(50);

    await client.executeProposal(10, CAROL);

    expect((await client.fetchProtocolParameters()).feeRateBps).toBe(75);
    expect((await client.fetchProposal(10))!.status).toBe('Executed');
  });

  it('applies several supported changes in one proposal together', async () => {
    const client = new MockGovernanceClient({
      proposals: [
        proposalFixture({
          id: 11,
          parameterChanges: [
            { parameter: 'fee_rate_bps', currentValue: '50', newValue: '60' },
            { parameter: 'max_discount_rate_bps', currentValue: '500', newValue: '900' },
            { parameter: 'min_proposal_iln', currentValue: '500', newValue: '600' },
          ],
        }),
      ],
    });

    await client.executeProposal(11, CAROL);

    const params = await client.fetchProtocolParameters();
    expect(params.feeRateBps).toBe(60);
    expect(params.maxDiscountRateBps).toBe(900);
    expect(params.minProposalILN).toBe(600);
  });

  it('leaves parameters unchanged when the proposal is not Passed', async () => {
    const client = new MockGovernanceClient({
      proposals: [
        proposalFixture({
          id: 12,
          status: 'Active',
          parameterChanges: [{ parameter: 'fee_rate_bps', currentValue: '50', newValue: '75' }],
        }),
      ],
    });

    await expect(client.executeProposal(12, CAROL)).rejects.toThrow(/cannot be executed/);

    expect((await client.fetchProtocolParameters()).feeRateBps).toBe(50);
    expect((await client.fetchProposal(12))!.status).toBe('Active');
  });

  it('leaves parameters unchanged when the proposal is not yet executable', async () => {
    const future = Math.floor(Date.now() / 1000) + 3_600;
    const client = new MockGovernanceClient({
      proposals: [
        proposalFixture({
          id: 13,
          executableAfter: future,
          parameterChanges: [{ parameter: 'fee_rate_bps', currentValue: '50', newValue: '75' }],
        }),
      ],
    });

    await expect(client.executeProposal(13, CAROL)).rejects.toThrow(/not executable until/);

    expect((await client.fetchProtocolParameters()).feeRateBps).toBe(50);
    expect((await client.fetchProposal(13))!.status).toBe('Passed');
  });

  it('applies none of the changes when one change is unsupported', async () => {
    const client = new MockGovernanceClient({
      proposals: [
        proposalFixture({
          id: 14,
          parameterChanges: [
            { parameter: 'fee_rate_bps', currentValue: '50', newValue: '75' },
            { parameter: 'accepted_tokens', currentValue: '[USDC]', newValue: '[USDC, EURC]' },
          ],
        }),
      ],
    });

    await expect(client.executeProposal(14, CAROL)).rejects.toThrow(
      /unsupported parameter change "accepted_tokens"/
    );

    expect((await client.fetchProtocolParameters()).feeRateBps).toBe(50);
    expect((await client.fetchProposal(14))!.status).toBe('Passed');
  });

  it('rejects a supported parameter with a non-integer value without changing state', async () => {
    const client = new MockGovernanceClient({
      proposals: [
        proposalFixture({
          id: 15,
          parameterChanges: [{ parameter: 'fee_rate_bps', currentValue: '50', newValue: '12.5' }],
        }),
      ],
    });

    await expect(client.executeProposal(15, CAROL)).rejects.toThrow(/invalid value "12.5"/);

    expect((await client.fetchProtocolParameters()).feeRateBps).toBe(50);
    expect((await client.fetchProposal(15))!.status).toBe('Passed');
  });

  it('surfaces the unsupported seed change on proposal 3 instead of applying it', async () => {
    const client = makeClient();
    await expect(client.executeProposal(3, CAROL)).rejects.toThrow(
      /unsupported parameter change "accepted_tokens"/
    );
    expect((await client.fetchProposal(3))!.status).toBe('Passed');
  });

  it('returns a defensive snapshot of protocol parameters', async () => {
    const client = makeClient();
    const snapshot = await client.fetchProtocolParameters();
    snapshot.feeRateBps = 9_999;
    snapshot.acceptedTokens[0]!.symbol = 'HACK';
    snapshot.acceptedTokens.push({ address: 'X', name: 'X', symbol: 'X' });

    const fresh = await client.fetchProtocolParameters();
    expect(fresh.feeRateBps).not.toBe(9_999);
    expect(fresh.acceptedTokens[0]!.symbol).not.toBe('HACK');
    expect(fresh.acceptedTokens.some((t) => t.symbol === 'X')).toBe(false);
  });
});

describe('MockGovernanceClient — createProposal', () => {
  it('creates a new proposal and returns id + hash', async () => {
    const client = makeClient();
    const result = await client.createProposal(
      {
        title: 'Test proposal',
        description: 'A test',
        type: 'TextProposal',
      },
      CAROL
    );
    expect(result.proposalId).toBeGreaterThan(0);
    expect(result.txHash).toHaveLength(64);
  });

  it('new proposal appears in fetchProposals', async () => {
    const client = makeClient();
    const { proposalId } = await client.createProposal(
      { title: 'New one', description: 'desc', type: 'ParameterUpdate' },
      CAROL
    );
    const found = await client.fetchProposal(proposalId);
    expect(found).not.toBeNull();
    expect(found!.status).toBe('Active');
    expect(found!.proposer).toBe(CAROL);
  });
});

describe('MockGovernanceClient — proposal id allocation', () => {
  function seedProposal(id: number): Proposal {
    return {
      id,
      title: `Seed ${id}`,
      description: 'Seed proposal',
      type: 'TextProposal',
      status: 'Active',
      proposer: CAROL,
      createdAt: 1,
      votingStartsAt: 1,
      votingEndsAt: 2,
      votesFor: 0,
      votesAgainst: 0,
      votesAbstain: 0,
      quorumRequired: 100_000,
    };
  }

  const create = (client: MockGovernanceClient) =>
    client.createProposal({ title: 'New', description: 'New', type: 'TextProposal' }, CAROL);

  it('an empty seed starts allocating at 1', async () => {
    const client = new MockGovernanceClient({ proposals: [] });
    expect((await create(client)).proposalId).toBe(1);
  });

  it('allocates the next id after sparse safe seed ids', async () => {
    const client = new MockGovernanceClient({ proposals: [seedProposal(3), seedProposal(100)] });
    const { proposalId } = await create(client);
    expect(proposalId).toBe(101);
    expect(await client.fetchProposal(101)).not.toBeNull();
  });

  it('gives every created proposal a distinct id', async () => {
    const client = new MockGovernanceClient({ proposals: [seedProposal(7)] });
    const ids = [await create(client), await create(client), await create(client)].map(
      (r) => r.proposalId
    );
    expect(new Set(ids).size).toBe(3);
    expect(ids).toEqual([8, 9, 10]);
  });

  it('rejects duplicate seed ids instead of silently dropping one', () => {
    expect(
      () => new MockGovernanceClient({ proposals: [seedProposal(2), seedProposal(2)] })
    ).toThrow(/Duplicate proposal id 2/);
  });

  it('rejects unsafe and negative seed ids', () => {
    expect(
      () => new MockGovernanceClient({ proposals: [seedProposal(Number.MAX_SAFE_INTEGER + 2)] })
    ).toThrow(/Invalid proposal id/);
    expect(() => new MockGovernanceClient({ proposals: [seedProposal(-1)] })).toThrow(
      /Invalid proposal id -1/
    );
  });

  it('fails clearly when the next id would not be a safe integer, without changing state', async () => {
    const client = new MockGovernanceClient({
      proposals: [seedProposal(Number.MAX_SAFE_INTEGER)],
    });
    await expect(create(client)).rejects.toThrow(/id space exhausted/);
    const proposals = await client.fetchProposals();
    expect(proposals.map((p) => p.id)).toEqual([Number.MAX_SAFE_INTEGER]);
  });
});

// ─── Voting power by address (#1606) and votes by signer (#1603) ─────────────

import { ALICE as GOV_ALICE, BOB as GOV_BOB } from '../src/seed.js';

describe('MockGovernanceClient — voting power by address', () => {
  it('keeps the scalar default for existing single-wallet construction', async () => {
    expect(await makeClient().getVotingPower(GOV_ALICE)).toBe(1_250);
  });

  it('returns individual power for configured addresses and the default otherwise', async () => {
    const client = new MockGovernanceClient({
      votingPower: 1_250,
      votingPowerByAddress: new Map([
        [GOV_ALICE, 500],
        [GOV_BOB, 0],
      ]),
    });
    expect(await client.getVotingPower(GOV_ALICE)).toBe(500);
    expect(await client.getVotingPower(GOV_BOB)).toBe(0);
    expect(await client.getVotingPower(CAROL)).toBe(1_250);
  });

  it('rejects negative and fractional power', () => {
    expect(
      () => new MockGovernanceClient({ votingPowerByAddress: new Map([[GOV_ALICE, -1]]) })
    ).toThrow(RangeError);
    expect(
      () => new MockGovernanceClient({ votingPowerByAddress: new Map([[GOV_ALICE, 1.5]]) })
    ).toThrow(RangeError);
  });

  it('castVote weights the vote by the signer’s own power', async () => {
    const client = new MockGovernanceClient({
      votingPowerByAddress: new Map([[GOV_ALICE, 500]]),
    });
    const before = (await client.fetchProposal(1))!;
    await client.castVote(1, 'For', GOV_ALICE);
    const after = (await client.fetchProposal(1, GOV_ALICE))!;
    expect(after.votesFor - before.votesFor).toBe(500);
  });
});

describe('MockGovernanceClient — votes by signer', () => {
  it('one signer cannot vote twice on a proposal', async () => {
    const client = makeClient();
    await client.castVote(1, 'For', GOV_ALICE);
    await expect(client.castVote(1, 'Against', GOV_ALICE)).rejects.toThrow(/Already voted/);
  });

  it('two distinct signers can each vote once and see only their own choice', async () => {
    const client = makeClient();
    await client.castVote(1, 'For', GOV_ALICE);
    await client.castVote(1, 'Against', GOV_BOB);
    expect((await client.fetchProposal(1, GOV_ALICE))!.userVote).toBe('For');
    expect((await client.fetchProposal(1, GOV_BOB))!.userVote).toBe('Against');
    expect((await client.fetchProposal(1))!.userVote).toBeUndefined();
    const [proposal] = (await client.fetchProposals(GOV_ALICE)).filter((p) => p.id === 1);
    expect(proposal!.userVote).toBe('For');
  });

  it('aggregate totals include both accepted votes', async () => {
    const client = makeClient();
    const before = (await client.fetchProposal(1))!;
    await client.castVote(1, 'For', GOV_ALICE);
    await client.castVote(1, 'Abstain', GOV_BOB);
    const after = (await client.fetchProposal(1))!;
    expect(after.votesFor - before.votesFor).toBe(1_250);
    expect(after.votesAbstain - before.votesAbstain).toBe(1_250);
  });

  it('unknown proposal behaviour is unchanged', async () => {
    const client = makeClient();
    expect(await client.fetchProposal(9_999, GOV_ALICE)).toBeNull();
    await expect(client.castVote(9_999, 'For', GOV_ALICE)).rejects.toThrow(/not found/);
  });
});
