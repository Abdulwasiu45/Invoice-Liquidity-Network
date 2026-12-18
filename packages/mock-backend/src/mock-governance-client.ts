import type {
  CreateProposalPayload,
  GovernanceClient,
  ParameterChange,
  Proposal,
  ProposalStatus,
  ProtocolParameters,
  VoteChoice,
} from './types.js';

import { SEED_PROPOSALS, SEED_PROTOCOL_PARAMS } from './seed.js';

function fakeTxHash(): string {
  return Array.from({ length: 32 }, () =>
    Math.floor(Math.random() * 256)
      .toString(16)
      .padStart(2, '0')
  ).join('');
}

/**
 * Rejects seed proposals whose IDs cannot be stored and compared exactly.
 * Duplicates are rejected rather than silently dropped by the Map.
 */
function assertValidSeedIds(proposals: Proposal[]): void {
  const seen = new Set<number>();
  for (const p of proposals) {
    if (!Number.isSafeInteger(p.id) || p.id < 0) {
      throw new Error(`Invalid proposal id ${p.id}: seed ids must be safe non-negative integers`);
    }
    if (seen.has(p.id)) {
      throw new Error(`Duplicate proposal id ${p.id} in seed proposals`);
    }
    seen.add(p.id);
  }
}

/** Next free proposal ID. Throws instead of returning an ID that is not a safe integer. */
function nextProposalId(existing: number[]): number {
  const next = Math.max(0, ...existing) + 1;
  if (!Number.isSafeInteger(next)) {
    throw new Error('Proposal id space exhausted: the next id is not a safe integer');
  }
  return next;
}

function delay(ms = 80): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertValidVotingPower(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer, got ${value}`);
  }
}

/**
 * Parameter names a passed proposal may change, mapped to the scalar
 * ProtocolParameters field they set. Any other parameter name is rejected
 * when the proposal executes; nothing is applied in that case.
 */
const SUPPORTED_PARAMETER_FIELDS = {
  fee_rate_bps: 'feeRateBps',
  max_discount_rate_bps: 'maxDiscountRateBps',
  min_proposal_iln: 'minProposalILN',
} as const;

type SupportedParameterName = keyof typeof SUPPORTED_PARAMETER_FIELDS;
type ScalarParameterField = (typeof SUPPORTED_PARAMETER_FIELDS)[SupportedParameterName];

function isSupportedParameter(name: string): name is SupportedParameterName {
  return Object.prototype.hasOwnProperty.call(SUPPORTED_PARAMETER_FIELDS, name);
}

/**
 * Builds the protocol-parameter updates for a proposal without applying them.
 * Throws on the first unsupported name or malformed value, so the caller can
 * apply all changes or none.
 */
function planParameterUpdates(
  proposalId: number,
  changes: ParameterChange[] | undefined
): Partial<Record<ScalarParameterField, number>> {
  const updates: Partial<Record<ScalarParameterField, number>> = {};
  for (const change of changes ?? []) {
    if (!isSupportedParameter(change.parameter)) {
      throw new Error(
        `Proposal ${proposalId} has unsupported parameter change "${change.parameter}"`
      );
    }
    const trimmed = change.newValue.trim();
    const value = Number(trimmed);
    if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(value)) {
      throw new Error(
        `Proposal ${proposalId} has invalid value "${change.newValue}" for "${change.parameter}"`
      );
    }
    updates[SUPPORTED_PARAMETER_FIELDS[change.parameter]] = value;
  }
  return updates;
}

function copyProtocolParameters(params: ProtocolParameters): ProtocolParameters {
  return {
    ...params,
    acceptedTokens: params.acceptedTokens.map((token) => ({ ...token })),
  };
}

/**
 * In-memory implementation of {@link GovernanceClient}.
 *
 * Voting state and proposals are kept in JS Maps. All mutating operations
 * (castVote, executeProposal, createProposal) update in-memory state so the
 * frontend can see real-time changes within a session without a live contract.
 */
export class MockGovernanceClient implements GovernanceClient {
  private readonly proposals: Map<number, Proposal>;
  /** Votes keyed by proposal, then by signer address. */
  private readonly userVotes: Map<number, Map<string, VoteChoice>>;
  private protocolParams: ProtocolParameters;
  /** Fallback voting power for addresses without an entry in votingPowerByAddress. */
  private readonly votingPower: number;
  /** Per-address voting power. A zero entry is a real balance, not a missing one. */
  private readonly votingPowerByAddress: Map<string, number>;

  constructor(options?: {
    proposals?: Proposal[];
    protocolParams?: ProtocolParameters;
    /**
     * Default ILN voting power for addresses not listed in
     * `votingPowerByAddress` (default 1,250). Must be a non-negative integer.
     */
    votingPower?: number;
    /** Voting power per address. Must be non-negative integers. */
    votingPowerByAddress?: Map<string, number>;
  }) {
    const seed = options?.proposals ?? SEED_PROPOSALS;
    assertValidSeedIds(seed);
    this.proposals = new Map(seed.map((p) => [p.id, { ...p }]));
    this.userVotes = new Map();
    this.protocolParams = copyProtocolParameters(
      options?.protocolParams ?? SEED_PROTOCOL_PARAMS
    );
    this.votingPower = options?.votingPower ?? 1_250;
    assertValidVotingPower(this.votingPower, 'votingPower');
    this.votingPowerByAddress = new Map();
    for (const [address, power] of options?.votingPowerByAddress ?? []) {
      assertValidVotingPower(power, `voting power for ${address}`);
      this.votingPowerByAddress.set(address, power);
    }
  }

  // ─── Reads ──────────────────────────────────────────────────────────────────

  /**
   * `signerAddress` selects whose `userVote` is reported. Without it,
   * `userVote` is left undefined so one voter's choice is never shown to another.
   */
  async fetchProposals(signerAddress?: string): Promise<Proposal[]> {
    await delay(80);
    return [...this.proposals.values()].map((p) => ({
      ...p,
      userVote: this.userVoteFor(p.id, signerAddress),
    }));
  }

  async fetchProposal(id: number, signerAddress?: string): Promise<Proposal | null> {
    await delay(60);
    const proposal = this.proposals.get(id);
    if (!proposal) return null;
    return { ...proposal, userVote: this.userVoteFor(id, signerAddress) };
  }

  async getVotingPower(address: string): Promise<number> {
    await delay(60);
    return this.resolveVotingPower(address);
  }

  async fetchProtocolParameters(): Promise<ProtocolParameters> {
    await delay(80);
    return copyProtocolParameters(this.protocolParams);
  }

  // ─── Internal helpers ───────────────────────────────────────────────────────

  private resolveVotingPower(address: string): number {
    return this.votingPowerByAddress.has(address)
      ? (this.votingPowerByAddress.get(address) as number)
      : this.votingPower;
  }

  private userVoteFor(proposalId: number, signerAddress?: string): VoteChoice | undefined {
    if (signerAddress === undefined) return undefined;
    return this.userVotes.get(proposalId)?.get(signerAddress);
  }

  // ─── Writes ─────────────────────────────────────────────────────────────────

  async castVote(proposalId: number, choice: VoteChoice, signerAddress: string): Promise<string> {
    await delay(200);

    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      throw new Error(`Proposal ${proposalId} not found`);
    }
    if (proposal.status !== 'Active') {
      throw new Error(`Proposal ${proposalId} is not active (status: ${proposal.status})`);
    }
    // votingEndsAt is a Unix timestamp in seconds (see createProposal). Votes are
    // refused at or after that instant.
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec >= proposal.votingEndsAt) {
      throw new Error(`Voting for proposal ${proposalId} closed at ${proposal.votingEndsAt}`);
    }
    const votes = this.userVotes.get(proposalId) ?? new Map<string, VoteChoice>();
    if (votes.has(signerAddress)) {
      throw new Error(`Already voted on proposal ${proposalId}`);
    }

    // Weight comes from the signer's own resolved voting power.
    const weight = this.resolveVotingPower(signerAddress);
    if (choice === 'For') proposal.votesFor += weight;
    else if (choice === 'Against') proposal.votesAgainst += weight;
    else proposal.votesAbstain += weight;

    this.proposals.set(proposalId, proposal);
    votes.set(signerAddress, choice);
    this.userVotes.set(proposalId, votes);

    return fakeTxHash();
  }

  async executeProposal(proposalId: number, _signerAddress: string): Promise<string> {
    await delay(200);

    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      throw new Error(`Proposal ${proposalId} not found`);
    }
    if (proposal.status !== 'Passed') {
      throw new Error(`Proposal ${proposalId} cannot be executed (status: ${proposal.status})`);
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (proposal.executableAfter !== undefined && nowSec < proposal.executableAfter) {
      throw new Error(
        `Proposal ${proposalId} is not executable until ${proposal.executableAfter}`
      );
    }

    // Execution requires a closed vote, quorum, and a majority for the proposal.
    if (nowSec < proposal.votingEndsAt) {
      throw new Error(
        `Proposal ${proposalId} cannot be executed while voting is open (until ${proposal.votingEndsAt})`
      );
    }
    const totalVotes = proposal.votesFor + proposal.votesAgainst + proposal.votesAbstain;
    if (totalVotes < proposal.quorumRequired) {
      throw new Error(
        `Proposal ${proposalId} did not reach quorum (${totalVotes} of ${proposal.quorumRequired})`
      );
    }
    if (proposal.votesFor <= proposal.votesAgainst) {
      throw new Error(`Proposal ${proposalId} did not pass`);
    }

    // Validate every change before touching state, so a failing proposal
    // leaves both its status and the parameters unchanged.
    const updates = planParameterUpdates(proposalId, proposal.parameterChanges);
    this.protocolParams = { ...this.protocolParams, ...updates };

    proposal.status = 'Executed' as ProposalStatus;
    this.proposals.set(proposalId, proposal);
    return fakeTxHash();
  }

  async createProposal(
    payload: CreateProposalPayload,
    signerAddress: string
  ): Promise<{ txHash: string; proposalId: number }> {
    await delay(300);

    const nowSec = Math.floor(Date.now() / 1000);
    const newId = nextProposalId([...this.proposals.keys()]);

    const newProposal: Proposal = {
      id: newId,
      title: payload.title,
      description: payload.description,
      type: payload.type,
      status: 'Active',
      proposer: signerAddress,
      createdAt: nowSec,
      votingStartsAt: nowSec,
      votingEndsAt: nowSec + 7 * 86_400,
      votesFor: 0,
      votesAgainst: 0,
      votesAbstain: 0,
      quorumRequired: 100_000,
      parameterChanges: payload.parameterChanges,
    };

    this.proposals.set(newId, newProposal);
    return { txHash: fakeTxHash(), proposalId: newId };
  }
}
