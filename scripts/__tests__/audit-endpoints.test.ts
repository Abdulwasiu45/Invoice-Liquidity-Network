import { describe, expect, it } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';

import {
  auditHosts,
  auditPorts,
  auditRoutes,
  extractRoutesFromSource,
  normalizePath,
  parseApiCollectionDoc,
  runAudit,
} from '../audit-endpoints';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const DOC = `
## Services

### Indexer Service

Testnet: \`http://localhost:3001\` (development)

| Method | Endpoint | Purpose |
|---|---|---|
| GET | \`/invoices\` or \`/v1/invoices\` | List |
| GET | \`/invoice/:id\` | One |
| GET/POST | \`/graphql\` | GraphQL |
| POST | \`/admin/purge\` | Admin only: requires bearer token |

### Notifications Service

| Method | Endpoint | Purpose |
|---|---|---|
| POST | \`/subscribe\` | Subscribe |
| GET | \`/gone\` | Removed long ago |
`;

const kinds = (routes: ReturnType<typeof extractRoutesFromSource>, mounted = {}) =>
  auditRoutes(routes, parseApiCollectionDoc(DOC), mounted).map((f) => f.kind);

describe('route extraction and normalisation', () => {
  it('finds app/router routes across lines and ignores non-path calls', () => {
    const src = [
      "app.get('/a', h);",
      'router\n  .post(\n    "/b/:id",\n    h);',
      "app.get('trust proxy');",
      "adminRouter.delete(`/c`, h);",
    ].join('\n');
    const routes = extractRoutesFromSource(src, 'Indexer');
    expect(routes.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /a', 'POST /b/:id', 'DELETE /c']);
    expect(routes[1].lineNumber).toBe(2);
  });

  it('treats :id, {id}, /v1 prefixes and trailing slashes as equal', () => {
    expect(normalizePath('/v1/invoice/{id}/')).toBe(normalizePath('/invoice/:id'));
    expect(normalizePath('/')).toBe('/');
  });
});

describe('route audit', () => {
  it('passes when source and doc agree (versioned alternatives, multi-method rows, mounts)', () => {
    const routes = [
      ...extractRoutesFromSource("app.get('/v1/invoices', h); app.get('/invoice/{id}', h);", 'Indexer'),
      ...extractRoutesFromSource("app.post('/admin/purge', h);", 'Indexer'),
      ...extractRoutesFromSource("app.post('/subscribe', h); app.get('/gone', h);", 'Notifications'),
    ];
    expect(kinds(routes, { Indexer: ['/graphql'] })).toEqual([]);
  });

  it('flags an undocumented route and a stale doc entry (a documented route that was removed)', () => {
    const routes = [
      ...extractRoutesFromSource("app.get('/invoices', h); app.get('/invoice/:id', h); app.get('/new', h);", 'Indexer'),
      ...extractRoutesFromSource("app.post('/subscribe', h);", 'Notifications'),
    ];
    const found = kinds(routes, { Indexer: ['/graphql'] });
    expect(found).toContain('undocumented'); // GET /new
    expect(found).toContain('stale-doc'); // GET /gone, POST /admin/purge
  });

  it('does not let the same path in another service mask a gap', () => {
    // Doc documents POST /subscribe for Notifications only; Indexer registering it is undocumented.
    const routes = extractRoutesFromSource("app.post('/subscribe', h);", 'Indexer');
    expect(kinds(routes)).toContain('undocumented');
  });

  it('does not accept a loose prefix match as documentation', () => {
    const routes = extractRoutesFromSource("app.get('/invoices/secret-export', h);", 'Indexer');
    expect(kinds(routes)).toContain('undocumented');
  });

  it('flags private routes that are undocumented or documented as if public', () => {
    const undocumented = extractRoutesFromSource("app.post('/internal/reset', h);", 'Indexer');
    expect(kinds(undocumented)).toContain('private-undocumented');

    const doc = parseApiCollectionDoc(DOC.replace('Admin only: requires bearer token', 'Purge old rows'));
    const routes = extractRoutesFromSource("app.post('/admin/purge', h);", 'Indexer');
    expect(auditRoutes(routes, doc).map((f) => f.kind)).toContain('private-unmarked');
  });
});

describe('host and network metadata', () => {
  it('flags a documented port that differs from the service default', () => {
    const doc = parseApiCollectionDoc(DOC);
    expect(auditPorts(doc, { Indexer: 3001 })).toEqual([]);
    expect(auditPorts(doc, { Indexer: 4001 }).map((f) => f.kind)).toEqual(['port-mismatch']);
  });

  it('flags mismatched network labels, retired hosts and non-TLS remote hosts', () => {
    const md = [
      '- Testnet: `https://horizon.stellar.org`',
      '- Public: `https://horizon-testnet.stellar.org` (mainnet)',
      'Use https://rpc-futurenet.stellar.org for previews.',
      'Legacy: http://rpc.example.com/path and http://localhost:3001/health',
      '- Testnet: `https://soroban-testnet.stellar.org`',
    ].join('\n');
    const found = auditHosts(md).map((f) => f.kind);
    expect(found.filter((k) => k === 'network-mismatch')).toHaveLength(2);
    expect(found.filter((k) => k === 'stale-host')).toHaveLength(2);
  });
});

describe('the real repository', () => {
  it('docs/api-collection.md matches the services (source of truth: route registrations)', () => {
    const result = runAudit(repoRoot);
    expect(result.findings.map((f) => f.message)).toEqual([]);
    expect(result.routes).toBeGreaterThan(50);
  });
});
