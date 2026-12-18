import 'dotenv/config';
import {
  ILNSdk,
  ILN_TESTNET,
  createKeypairSigner,
  ILNError,
  NetworkError,
  TimeoutError,
} from '@iln/sdk';
import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk';

// Retry configuration
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 2000;

// RPC phases that always complete before the transaction is broadcast.
// A failure in one of these phases cannot have created an invoice, so it is
// safe to retry. Failures during `sendTransaction`/`pollTransaction` have an
// unknown outcome and must never be retried automatically.
const PRE_SUBMIT_OPERATION_PATTERN = /simulate|getAccount|prepare/i;

function getOperationName(error: unknown): string {
  if (error instanceof TimeoutError && typeof error.operation === 'string') {
    return error.operation;
  }
  return error instanceof Error ? error.message : String(error);
}

function isRetryablePreSubmitError(error: unknown): boolean {
  return (
    (error instanceof NetworkError || error instanceof TimeoutError) &&
    PRE_SUBMIT_OPERATION_PATTERN.test(getOperationName(error))
  );
}

// True when the submission outcome cannot be determined locally: either the
// error is not a typed SDK error, or it is a network/timeout failure that may
// have happened after the transaction was broadcast.
function hasUnknownOutcome(error: unknown): boolean {
  return (
    !(error instanceof ILNError) ||
    error instanceof NetworkError ||
    error instanceof TimeoutError
  );
}

function printReconciliationInstructions(freelancerAddress: string, config: ReturnType<typeof validateEnv>) {
  const network = config.networkPassphrase === Networks.TESTNET ? 'testnet' : 'public';
  console.error('  - The outcome of this submission is uncertain: the transaction may or');
  console.error('    may not have been included on-chain. Do NOT simply re-run this script.');
  console.error('');
  console.error('    Reconcile before retrying:');
  console.error(`    1. Open the freelancer account on Stellar Expert:`);
  console.error(`       https://stellar.expert/explorer/${network}/account/${freelancerAddress}`);
  console.error(`    2. Look for a successful \`submit_invoice\` invocation of contract`);
  console.error(`       ${config.contractId} in the account's recent transactions.`);
  console.error('    3. If one exists, the invoice was created - recover its ID from the');
  console.error('       transaction events instead of submitting again.');
  console.error('    4. If no successful submission exists, it is safe to run this script again.');
}

// Sleep utility
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Retry function with exponential backoff. Only retries errors that are known
// to occur before the transaction is broadcast; all other errors propagate.
async function withRetry<T>(
  fn: () => Promise<T>,
  shouldRetry: (error: unknown) => boolean = isRetryablePreSubmitError,
  retries: number = MAX_RETRIES,
  delayMs: number = RETRY_DELAY_MS
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (retries <= 1 || !shouldRetry(error)) {
      throw error;
    }
    console.log(`Retrying in ${delayMs}ms... (${retries - 1} attempts left)`);
    await sleep(delayMs);
    return withRetry(fn, shouldRetry, retries - 1, delayMs * 2);
  }
}

// Validate environment variables
function validateEnv() {
  const required = [
    'FREELANCER_SECRET_KEY',
    'PAYER_ADDRESS',
    'INVOICE_AMOUNT',
    'INVOICE_DUE_DATE',
    'INVOICE_DISCOUNT_RATE',
  ];

  for (const key of required) {
    if (!process.env[key]) {
      throw new Error(`Missing required environment variable: ${key}`);
    }
  }

  // Validate keypair
  try {
    Keypair.fromSecret(process.env.FREELANCER_SECRET_KEY!);
  } catch {
    throw new Error('Invalid FREELANCER_SECRET_KEY: not a valid Stellar secret key');
  }

  // Validate payer address before building the request
  try {
    if (!StrKey.isValidPublicKey(process.env.PAYER_ADDRESS!)) {
      throw new Error('invalid');
    }
  } catch {
    throw new Error('Invalid PAYER_ADDRESS: not a valid Stellar account address');
  }

  // Validate invoice amount
  const amount = BigInt(process.env.INVOICE_AMOUNT!);
  if (amount <= 0) {
    throw new Error('INVOICE_AMOUNT must be a positive number');
  }

  // Validate due date: must be a finite integer Unix timestamp (seconds)
  const dueDate = Number(process.env.INVOICE_DUE_DATE!);
  if (!Number.isInteger(dueDate) || dueDate <= Math.floor(Date.now() / 1000)) {
    throw new Error(
      'INVOICE_DUE_DATE must be a finite integer Unix timestamp (in seconds) in the future'
    );
  }

  // Validate discount rate: integer basis points, matching the SDK/contract
  // (100 bps = 1%, 500 bps = 5%, 10000 bps = 100%)
  const discountRate = Number(process.env.INVOICE_DISCOUNT_RATE!);
  if (!Number.isInteger(discountRate) || discountRate < 1 || discountRate > 10000) {
    throw new Error(
      'INVOICE_DISCOUNT_RATE must be an integer between 1 and 10000 basis points (100 bps = 1%)'
    );
  }

  return {
    freelancerSecretKey: process.env.FREELANCER_SECRET_KEY!,
    payerAddress: process.env.PAYER_ADDRESS!,
    amount: amount,
    dueDate: dueDate,
    discountRate: discountRate,
    contractId: process.env.CONTRACT_ID || ILN_TESTNET.contractId,
    rpcUrl: process.env.RPC_URL || ILN_TESTNET.rpcUrl,
    networkPassphrase: process.env.NETWORK_PASSPHRASE || ILN_TESTNET.networkPassphrase,
  };
}

async function main() {
  console.log('=== Invoice Submission Script ===');

  // Load and validate configuration
  const config = validateEnv();
  const freelancerKeypair = Keypair.fromSecret(config.freelancerSecretKey);
  const freelancerAddress = freelancerKeypair.publicKey();

  console.log('\nConfiguration:');
  console.log(`- Freelancer address: ${freelancerAddress}`);
  console.log(`- Payer address: ${config.payerAddress}`);
  console.log(`- Amount: ${config.amount} stroops`);
  console.log(`- Due date: ${new Date(config.dueDate * 1000).toISOString()}`);
  console.log(`- Discount rate: ${config.discountRate} bps (${(config.discountRate / 100).toFixed(2)}%)`);
  console.log(`- Contract ID: ${config.contractId}`);
  console.log(
    `- Network: ${config.networkPassphrase === Networks.TESTNET ? 'Testnet' : 'Custom'}\n`
  );

  // Create signer and SDK instance
  const signer = createKeypairSigner(config.freelancerSecretKey);
  const sdk = new ILNSdk({
    contractId: config.contractId,
    rpcUrl: config.rpcUrl,
    networkPassphrase: config.networkPassphrase,
    signer,
  });

  // Build invoice parameters
  const invoiceParams = {
    freelancer: freelancerAddress,
    payer: config.payerAddress,
    amount: config.amount,
    dueDate: config.dueDate,
    discountRate: config.discountRate,
  };

  console.log('Submitting invoice...');

  try {
    // Retry only errors known to occur before the transaction is broadcast.
    // Errors with an unknown outcome (e.g. a timeout while polling) are not
    // retried to avoid submitting a duplicate invoice.
    const invoiceId = await withRetry(async () => {
      return await sdk.submitInvoice(invoiceParams);
    });

    console.log('\n✅ Invoice submitted successfully!');
    console.log(`📋 Invoice ID: ${invoiceId}`);
    console.log(
      `🔗 Check on Stellar Explorer: https://stellar.expert/explorer/testnet/contract/${config.contractId}`
    );

    // Optional: Verify the invoice was created
    console.log('\nVerifying invoice...');
    const invoice = await sdk.getInvoice(invoiceId);
    console.log('Invoice details:');
    console.log(invoice);
  } catch (error: any) {
    console.error('\n❌ Error submitting invoice:');

    if (hasUnknownOutcome(error)) {
      printReconciliationInstructions(freelancerAddress, config);
    } else if (error.message?.includes('budget') || error.message?.includes('BudgetExceeded')) {
      console.error('  - Soroban simulation failed: Budget exceeded');
    } else if (error.message?.includes('insufficient') || error.message?.includes('balance')) {
      console.error('  - Insufficient balance in the freelancer account');
    } else if (error.message?.includes('network') || error.message?.includes('connection')) {
      console.error('  - Network error (retried multiple times)');
    } else {
      console.error(`  - ${error.message}`);
    }

    console.error('\nFull error details:', error);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
