import { Command, InvalidArgumentError, Option } from 'commander';
import { ILNEventIndexer } from '@iln/indexer';
import { parse as json2csv } from 'json2csv';
import { StrKey, xdr } from '@stellar/stellar-sdk';

const FORMAT_CHOICES = ['json', 'csv'] as const;
type ReportFormat = (typeof FORMAT_CHOICES)[number];

// Default decimals for Stellar/SAC tokens when formatting base-unit totals for display.
const DEFAULT_TOKEN_DECIMALS = 7;

const program = new Command();

program
  .name('portfolio-report')
  .description('Generate a portfolio report for LPs and freelancers using ILN')
  .requiredOption('-w, --wallet <address>', 'Wallet address (Stellar public key)')
  .option('-n, --network <url>', 'Horizon network URL', 'https://horizon-testnet.stellar.org')
  .requiredOption('-c, --contract <id>', 'ILN contract ID (Stellar contract ID, e.g. C...)')
  .addOption(
    new Option('-f, --format <type>', 'Output format: json or csv')
      .argParser(parseReportFormat)
      .default('json')
  )
  .option('--start-date <date>', 'Start date (ISO format, e.g. 2024-01-01)')
  .option('--end-date <date>', 'End date (ISO format, e.g. 2024-12-31; date-only values include the whole day)')
  .parse(process.argv);

const options = program.opts();

function parseReportFormat(value: string): ReportFormat {
  const normalized = value.toLowerCase() as ReportFormat;
  if (!FORMAT_CHOICES.includes(normalized)) {
    throw new InvalidArgumentError(
      `Unsupported format "${value}". Supported formats: ${FORMAT_CHOICES.join(', ')}`
    );
  }
  return normalized;
}

function assertValidContractId(id: string): void {
  if (!StrKey.isValidContract(id)) {
    throw new Error(`Invalid contract ID "${id}". Expected a Stellar contract ID (C...).`);
  }
}

const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function parseStartBoundary(input?: string): Date {
  if (!input) return new Date(0);
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Invalid --start-date "${input}". Use an ISO 8601 date or datetime.`);
  }
  return d;
}

interface EndBoundary {
  /** Events at exactly this instant are included only when `inclusive` is true. */
  at: Date;
  inclusive: boolean;
}

function parseEndBoundary(input?: string): EndBoundary {
  if (!input) return { at: new Date(), inclusive: true };
  if (DATE_ONLY_PATTERN.test(input)) {
    const dayStart = new Date(`${input}T00:00:00.000Z`);
    if (Number.isNaN(dayStart.getTime())) {
      throw new Error(`Invalid --end-date "${input}". Use an ISO 8601 date or datetime.`);
    }
    // Date-only values are inclusive of the whole stated calendar day: use the
    // exclusive next-day boundary (UTC) so later events on that day are kept.
    dayStart.setUTCDate(dayStart.getUTCDate() + 1);
    return { at: dayStart, inclusive: false };
  }
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Invalid --end-date "${input}". Use an ISO 8601 date or datetime.`);
  }
  return { at: d, inclusive: true };
}

/** Convert an event amount to exact base units; reject ambiguous non-integer values. */
function toBaseUnits(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      throw new Error(`Cannot aggregate non-integer amount ${value}; expected integer base units.`);
    }
    if (!Number.isSafeInteger(value)) {
      throw new Error(
        `Cannot aggregate unsafe integer amount ${value}; the value exceeds Number.MAX_SAFE_INTEGER.`
      );
    }
    return BigInt(value);
  }
  throw new Error(`Cannot aggregate amount of type ${typeof value}; expected integer base units.`);
}

function formatBaseUnits(amount: bigint, decimals: number = DEFAULT_TOKEN_DECIMALS): string {
  const scale = 10n ** BigInt(decimals);
  const whole = amount / scale;
  const fraction = (amount % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/**
 * Attempts to decode a base64 XDR value into a usable JS value.
 */
function decodeXdrValue(value: unknown): any {
  if (typeof value === 'string') {
    try {
      const scVal = xdr.ScVal.fromXDR(value, 'base64');
      return scVal.value();
    } catch {
      return value;
    }
  }
  return value;
}

async function main() {
  const { wallet, network, contract, format, startDate, endDate } = options;

  assertValidContractId(contract);
  const start = parseStartBoundary(startDate);
  const end = parseEndBoundary(endDate);

  console.error(`Fetching events for wallet ${wallet} on ${network}...`);
  const indexer = new ILNEventIndexer(contract, { horizonUrl: network });

  // Fetch all events for the wallet
  const allEvents = await indexer.getEventsForAddress(wallet);

  // Filter by date range if provided. Date-only end values are inclusive of the
  // whole stated calendar day via an exclusive next-day boundary.
  const events = allEvents.filter((e: any) => {
    const d = new Date(e.ledgerClosedAt);
    if (d < start) return false;
    return end.inclusive ? d <= end.at : d < end.at;
  });

  console.error(`Found ${events.length} events in the specified date range.`);

  // Data structures for the report
  const submitterInvoices: any[] = [];
  const fundedPositions: any[] = [];
  let totalEarnings = 0n;
  let totalVolume = 0n;
  const tokenBreakdown: Record<string, number> = {};

  for (const event of events) {
    const decodedValue = decodeXdrValue(event.value);

    // In soroban, topics often encode the actor or the ID.
    // We make best-effort assumptions based on standard ILN event types.
    if (event.type === 'InvoiceCreated') {
      submitterInvoices.push({
        txHash: event.txHash,
        ledgerClosedAt: event.ledgerClosedAt,
        type: event.type,
        topics: event.topics,
        value: decodedValue,
      });
      // Rough volume estimation based on value if it's an integer amount
      if (typeof decodedValue === 'number' || typeof decodedValue === 'bigint') {
        totalVolume += toBaseUnits(decodedValue);
      }
    }

    if (event.type === 'InvoiceFunded' || event.type === 'LiquidityAdded') {
      fundedPositions.push({
        txHash: event.txHash,
        ledgerClosedAt: event.ledgerClosedAt,
        type: event.type,
        topics: event.topics,
        value: decodedValue,
      });
    }

    if (event.type === 'InvoiceRepaid') {
      // Assuming earnings or repaid amounts are stored in value
      if (typeof decodedValue === 'number' || typeof decodedValue === 'bigint') {
        totalEarnings += toBaseUnits(decodedValue);
      }
    }

    // Track per-token interactions using the event's token field or contract address topic
    const rawToken =
      (decodedValue && typeof decodedValue === 'object' ? (decodedValue as { token?: unknown }).token : undefined) ??
      (event as { token?: unknown }).token ??
      (Array.isArray(event.topics) ? event.topics.find((t: unknown) => typeof t === 'string' && /^[GC][A-Z2-7]{55}$/.test(t)) : undefined);
    const tokenStr = typeof rawToken === 'string' && rawToken.length > 0 ? rawToken : 'unknown';
    tokenBreakdown[tokenStr] = (tokenBreakdown[tokenStr] || 0) + 1;
  }

  // Totals stay as exact base-unit integers; human-readable decimals are only
  // produced at output time (default Stellar decimals = 7).
  const report = {
    wallet,
    network,
    contract,
    dateRange: {
      start: start.toISOString(),
      end: end.inclusive ? end.at.toISOString() : new Date(end.at.getTime() - 1).toISOString(),
    },
    summary: {
      totalEarnings: totalEarnings.toString(),
      totalEarningsDisplay: formatBaseUnits(totalEarnings),
      totalVolume: totalVolume.toString(),
      totalVolumeDisplay: formatBaseUnits(totalVolume),
      tokenBreakdown,
    },
    submitterInvoices,
    fundedPositions,
  };

  if (format === 'csv') {
    // Generate CSV for invoices
    try {
      const csvInvoices =
        submitterInvoices.length > 0
          ? json2csv(submitterInvoices.map((i) => ({ role: 'Submitter', ...i })))
          : 'No submitter invoices';

      const csvFunded =
        fundedPositions.length > 0
          ? json2csv(fundedPositions.map((i) => ({ role: 'LP', ...i })))
          : 'No funded positions';

      console.log('=== Submitter Invoices ===');
      console.log(csvInvoices);
      console.log('\n=== Funded Positions ===');
      console.log(csvFunded);
      console.log('\n=== Summary ===');
      console.log(`Total Earnings (base units),Total Volume (base units)`);
      console.log(`${totalEarnings.toString()},${totalVolume.toString()}`);
      console.log('\n=== Token Breakdown ===');
      console.log('Token,Count');
      for (const [token, count] of Object.entries(tokenBreakdown)) {
        console.log(`${token},${count}`);
      }
    } catch (err) {
      console.error('Error generating CSV:', err);
    }
  } else {
    console.log(JSON.stringify(report, null, 2));
  }
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
