// !! AUTO-GENERATED — do not edit by hand.
// Re-generate with: pnpm generate:types
// Source: sdk/src/generated/spec.snapshot.json
// Spec hash: b25b5a31
// SDK version: 0.1.0

/** Contract-level errors returned by the ILN smart contract. */
export enum ContractError {
    InvoiceNotFound = 1,
    AlreadyFunded = 2,
    AlreadyPaid = 3,
    NotFunder = 4,
    NotPayer = 5,
    NotDueYet = 6,
    InvalidAmount = 7,
    InvalidDiscount = 8,
    InvalidDueDate = 9,
    Unauthorized = 10,
}
