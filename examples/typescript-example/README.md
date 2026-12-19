# TypeScript Example

This example demonstrates type-safe usage of the ILN SDK with TypeScript.

## Features

- Full type safety with imported interfaces
- Protocol configuration and compatibility checks
- Invoice submission and querying
- Reputation and statistics queries
- Formatted output helpers

## Setup

```bash
cd examples/typescript-example
npm install
cp .env.example .env
# Edit .env with your credentials
```

## Run

```bash
npm start
```

## What It Does

1. Loads and validates configuration from environment variables
2. Derives the displayed network from the configured passphrase (or an explicit `NETWORK_NAME`) and refuses conflicting labels
3. Checks SDK-to-contract compatibility
4. Submits a new invoice for 10 USDC with 5% discount
5. Queries invoice details with exact bigint-safe amount formatting (USDC, 6 decimals)
6. Checks freelancer reputation score
7. Fetches protocol-wide statistics

## Network & amount formatting

- `NETWORK_NAME` may be set to `testnet`, `mainnet`, `standalone`, or `custom`. If provided, it must match the passphrase for public networks; custom/standalone names are rejected when paired with a public passphrase.
- Amounts are rendered with the SDK's bigint-safe formatter (no `Number` conversion), so large on-chain values display exactly.

## TypeScript Interfaces

The example imports and uses these key types:

- `Invoice` — Full invoice data from the contract
- `ProtocolConfig` — Protocol-level configuration
- `BatchResult` — Result of batch operations
