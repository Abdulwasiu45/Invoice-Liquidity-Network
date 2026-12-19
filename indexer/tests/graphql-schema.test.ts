import { describe, expect, it } from 'vitest';
import { printSchema, buildSchema } from 'graphql';
import { typeDefs as yogaTypeDefs } from '../src/graphql';
import { typeDefs as modularTypeDefs } from '../src/graphql/schema';

// All nine on-chain states from packages/shared/src/types.ts.
// This list is the canonical contract checklist: if the shared type gains a new
// value, add it here too so the parity test fails at review time, not at runtime.
const CANONICAL_STATUSES = [
  'Pending',
  'PartiallyFunded',
  'Funded',
  'Paid',
  'Defaulted',
  'Appealed',
  'Disputed',
  'Expired',
  'Cancelled',
];

function normalizeSchema(sdl: string): string {
  const schema = buildSchema(sdl);
  return printSchema(schema);
}

/** Extract enum values for a named enum from a printed schema string. */
function extractEnumValues(printed: string, enumName: string): string[] {
  const match = printed.match(new RegExp(`enum ${enumName} \\{([^}]+)\\}`));
  if (!match) return [];
  return match[1]
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

describe('GraphQL schema snapshot', () => {
  it('monolithic schema (graphql.ts) should match snapshot', () => {
    const sdl = normalizeSchema(yogaTypeDefs);
    expect(sdl).toMatchSnapshot();
  });

  it('modular schema (graphql/schema.ts) should match snapshot', () => {
    const sdl = normalizeSchema(modularTypeDefs);
    expect(sdl).toMatchSnapshot();
  });
});

describe('GraphQL InvoiceStatus enum parity with shared types', () => {
  it('monolithic schema exposes all canonical invoice statuses', () => {
    const printed = normalizeSchema(yogaTypeDefs);
    const graphqlValues = extractEnumValues(printed, 'InvoiceStatus');
    for (const status of CANONICAL_STATUSES) {
      expect(graphqlValues).toContain(status);
    }
  });

  it('modular schema exposes all canonical invoice statuses', () => {
    const printed = normalizeSchema(modularTypeDefs);
    const graphqlValues = extractEnumValues(printed, 'InvoiceStatus');
    for (const status of CANONICAL_STATUSES) {
      expect(graphqlValues).toContain(status);
    }
  });

  it('monolithic schema does not expose unknown statuses', () => {
    const printed = normalizeSchema(yogaTypeDefs);
    const graphqlValues = extractEnumValues(printed, 'InvoiceStatus');
    for (const v of graphqlValues) {
      expect(CANONICAL_STATUSES).toContain(v);
    }
  });

  it('modular schema does not expose unknown statuses', () => {
    const printed = normalizeSchema(modularTypeDefs);
    const graphqlValues = extractEnumValues(printed, 'InvoiceStatus');
    for (const v of graphqlValues) {
      expect(CANONICAL_STATUSES).toContain(v);
    }
  });
});
