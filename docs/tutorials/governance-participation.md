# Governance Participation Tutorial

This tutorial walks through how to read an active ILN governance proposal, understand your voting power, cast a vote, verify it was recorded, and monitor the proposal through to execution. An advanced section covers vote delegation.

> This tutorial targets the testnet environment. All examples use the Stellar testnet RPC and testnet governance contract addresses.

---

## How governance works

### Proposals

Any ILN token holder who meets the minimum balance threshold can create a governance proposal. Each proposal encodes a single protocol action — for example, changing the protocol fee rate or adding a new settlement token. Proposals are stored on-chain and identified by a numeric ID.

**Proposal action types:**

| Action | What it does |
|---|---|
| `UpdateFeeRate` | Changes the protocol fee in basis points |
| `AddToken` | Approves a new settlement token |
| `RemoveToken` | Removes a token from the allowed list |
| `UpdateMaxDiscountRate` | Adjusts the ceiling on invoice discount rates |

### Voting window

Each proposal carries a `voting_end` timestamp. Votes are only accepted while the proposal is in `Active` status and before `voting_end`. Voting weight is determined by your ILN token balance (plus any balance delegated to you) at the time you vote.

### Quorum

For a vote to be binding, the total participating weight must reach the protocol's minimum quorum, expressed in basis points of the total token supply (e.g., `1000` = 10 %). A proposal that closes without meeting quorum is automatically rejected regardless of the for/against split.

### Timelock

A proposal that passes (quorum met, majority in favour) enters a timelock before execution. The `eta_ledger` field shows the earliest ledger sequence at which execution is allowed. This window exists to give token holders time to exit or escalate if they disagree with the outcome.

### Execution

After the timelock elapses, any account may call the execution function to apply the governance action on-chain. Execution is permissionless — it does not need to be triggered by the original proposer.

### Admin veto

An admin account can veto a passed proposal before execution (sets status to `Vetoed`). The admin's veto power can itself be removed by a governance vote, subject to a supermajority override.

---

## Prerequisites

- Freighter wallet installed and set to **Testnet** (see [Submit Your First Invoice](./first-invoice.md) for setup steps)
- An ILN governance token balance on testnet. If you do not have one, ask in the developer Discord or use the testnet seeder: `iln dev seed`
- The ILN frontend running locally (`pnpm dev` from the repo root) or deployed on testnet

---

## 1. Navigate to the Governance page

1. Open the ILN frontend in your browser.
2. Click **Governance** in the main navigation.
3. You will see a list of proposals grouped by status: **Active**, **Passed**, **Executed**, **Rejected**, and **Vetoed**.

If no active proposals are present on testnet, create one for practice:

```bash
# From the repo root — creates a sample UpdateFeeRate proposal
iln governance propose --action UpdateFeeRate --value 50 --testnet
```

> This requires your Freighter wallet to be connected and have sufficient token balance to meet the proposal threshold.

---

## 2. Read a proposal

Click any active proposal to open its detail view. The page shows:

| Field | Meaning |
|---|---|
| **ID** | On-chain proposal identifier |
| **Action** | What will change if the proposal passes |
| **Proposed value** | The parameter value being set |
| **Proposer** | Stellar address of the account that created the proposal |
| **Voting ends** | UTC timestamp (and countdown) when voting closes |
| **Votes for / against** | Current cumulative weight, in ILN governance tokens |
| **Quorum progress** | Current participation as a percentage of the required threshold |
| **Status** | Active / Passed / Executed / Rejected / Vetoed |

**How to interpret the action type:**

- `UpdateFeeRate 50` means the proposal would set the protocol fee to 50 bps (0.5 %).
- `AddToken GCUSDT...` means USDC-equivalent token at that address would become a valid settlement token.

Verify the description hash on-chain matches what the proposal documentation claims. The `description_hash` field stores a SHA-256 hash of the off-chain proposal text; run the hash locally and compare:

```bash
echo -n "Proposal text here" | sha256sum
```

---

## 3. Check your voting power

Your voting power equals your ILN governance token balance plus any balance that other accounts have delegated to you.

**In the frontend:** your effective voting weight is displayed on the proposal page next to the **Vote** button when your wallet is connected.

**Using the CLI:**

```bash
iln governance voting-power --address YOUR_PUBLIC_KEY --testnet
```

**Expected output:**

```
Own balance:        250.00 ILN
Delegated to you:   100.00 ILN
Effective weight:   350.00 ILN
```

If your balance is zero, you have no voting power for this proposal. Acquiring governance tokens on testnet via the seeder or a testnet DEX will remedy this for future proposals.

---

## 4. Cast a vote

1. On the proposal detail page, click **Vote For** or **Vote Against**.
2. Freighter opens a transaction signing prompt. Review the transaction details:
   - Contract: the governance contract address
   - Function: `vote`
   - Argument `support`: `true` (for) or `false` (against)
3. Click **Approve** in Freighter.
4. Wait for the transaction to be confirmed (usually one ledger close, ~5 seconds).

**Using the SDK directly:**

```typescript
import { ILNGovernanceClient } from '@iln/sdk';

const client = new ILNGovernanceClient({
  rpcUrl: 'https://soroban-testnet.stellar.org',
  contractId: GOVERNANCE_CONTRACT_ID,
  keypair: yourKeypair,
});

await client.vote({ proposalId: 42n, support: true });
```

---

## 5. Verify your vote was recorded

After the transaction confirms, the proposal page should update the **Votes for** or **Votes against** counter to reflect your weight. You can also verify on-chain:

**Using the CLI:**

```bash
iln governance votes --proposal-id 42 --testnet
```

**Expected output includes your address:**

```
Proposal 42 — votes
  For:
    GYOUR...  350.00 ILN  (ledger 12345678)
  Against:
    (none)
Total for: 350.00 ILN | Total against: 0.00 ILN | Quorum: 7.0%
```

You can also inspect the transaction directly on the [Stellar Expert testnet explorer](https://stellar.expert/explorer/testnet) by searching for your Stellar address and finding the recent governance contract invocation.

---

## 6. Monitor the proposal through to execution

**While voting is open (Active)**

The proposal page refreshes automatically. Watch the quorum progress bar: once it crosses 100 %, the proposal is on track to pass when voting ends.

**After voting closes**

The governance contract evaluates the result at `voting_end`:
- Quorum met and majority for → status becomes **Passed**, `eta_ledger` is set.
- Quorum not met or majority against → status becomes **Rejected**.

**After the timelock elapses**

Once the current ledger sequence exceeds `eta_ledger`:

1. Click **Execute** on the proposal page (or run `iln governance execute --proposal-id 42 --testnet`).
2. The governance contract applies the protocol action on-chain.
3. Status changes to **Executed**.

You can confirm execution by querying the affected parameter — for example, after an `UpdateFeeRate` proposal executes:

```bash
iln protocol fee-rate --testnet
# → Protocol fee rate: 50 bps
```

---

## Advanced: Vote delegation

Delegation lets you assign your voting weight to another address so they can vote on your behalf. This is useful if you hold governance tokens but want an active community member or technical expert to vote for you.

### Delegate your votes

**Using the frontend:**

1. Open **Governance → Delegation**.
2. Enter the Stellar address you want to delegate to.
3. Click **Delegate** and confirm in Freighter.

**Using the SDK:**

```typescript
await client.delegate({ delegatee: 'GDELEGATEE_ADDRESS' });
```

Your token balance is not transferred. The delegatee's effective weight increases by your balance; your own direct-vote weight drops to zero while the delegation is active.

### Transitive delegation and cycle detection

The contract supports transitive delegation (A → B → C). When C votes, their weight includes A's and B's balances in addition to their own. The contract automatically detects and rejects circular delegation chains (A → B → A), so there is no risk of locking tokens in a loop.

### Revoke delegation

To stop delegating and restore your own direct-vote capability:

```typescript
await client.revoke();
```

You can then vote directly on any subsequent proposals. Delegation changes do not affect votes already cast.

### Check the current delegation state

```bash
iln governance delegation --address YOUR_PUBLIC_KEY --testnet
```

**Expected output:**

```
Delegation for GYOUR...
  Delegating to:    (none — voting directly)
  Delegated from:   GOTHER...  100.00 ILN
  Effective weight: 350.00 ILN
```

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Vote button is greyed out | Voting period has ended or proposal is not Active | Check the `voting_end` timestamp |
| "Insufficient balance" error | Token balance is zero or below minimum | Acquire ILN governance tokens on testnet |
| Transaction rejected in Freighter | Wrong network selected | Switch Freighter to Testnet |
| Quorum not met after voting ends | Total participation below threshold | The proposal is Rejected; a new proposal must be submitted |
| `eta_ledger` not yet reached | Timelock has not elapsed | Wait for the ledger counter to exceed `eta_ledger` |

---

## Next steps

- Read the [Governance Contract Reference](../contracts/governance-contract.md) for the full function and event specification.
- Review [LP Funding](./lp-funding.md) to understand how governance decisions affect LP yield parameters.
- Explore the `@iln/sdk` `ILNGovernanceClient` API for programmatic governance integrations.
