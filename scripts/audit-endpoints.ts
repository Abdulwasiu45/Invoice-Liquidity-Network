#!/usr/bin/env node
/**
 * Audit endpoints: enumerate every HTTP route in indexer, oracle-service, and
 * notifications, then validate that docs/api-collection.md catalogs them.
 *
 * Source of truth: the route registrations in each service's `src/` tree
 * (app/router .get/.post/.put/.delete/.patch/.options). The document is
 * checked against them, per service, in both directions, and its host and
 * network metadata is checked against the code and the Stellar network it
 * names.
 *
 * Findings (each is an error, exit 1):
 *   undocumented         a route in source that the service's section lacks
 *   stale-doc            a documented route no source file registers any more
 *   private-undocumented an admin/internal/debug route with no doc entry
 *   private-unmarked     a documented private route whose row does not say it is
 *                        private / authenticated (it would read as public API)
 *   port-mismatch        the documented localhost port differs from the
 *                        service's default port in source
 *   network-mismatch     a "Testnet" URL that is not a testnet host, or a
 *                        "Public"/mainnet URL that is
 *   stale-host           a URL on a retired host (e.g. futurenet) or a
 *                        non-TLS URL to a non-local host
 *
 * Exit code:
 *   0 = no findings
 *   1 = at least one finding (or the doc/source could not be read)
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export interface RouteInfo {
  method: string;
  path: string;
  service: string;
  lineNumber: number;
  file?: string;
}

export interface DocEntry {
  method: string;
  path: string;
  service: string;
  line: number;
  text: string;
}

export type FindingKind =
  | 'undocumented'
  | 'stale-doc'
  | 'private-undocumented'
  | 'private-unmarked'
  | 'port-mismatch'
  | 'network-mismatch'
  | 'stale-host';

export interface Finding {
  kind: FindingKind;
  message: string;
}

export const SERVICES = [
  { name: 'Indexer', dir: 'indexer', heading: 'Indexer Service' },
  { name: 'Oracle', dir: 'oracle-service', heading: 'Oracle Service' },
  { name: 'Notifications', dir: 'notifications', heading: 'Notifications Service' },
] as const;

/** Where each service declares its default listen port. */
export const PORT_SOURCES: Record<string, { file: string; pattern: RegExp }> = {
  Indexer: { file: 'src/config.ts', pattern: /PORT\s*\?\?\s*['"](\d{2,5})['"]/ },
  Oracle: { file: 'src/index.ts', pattern: /DEFAULT_PORT\s*=\s*(\d{2,5})/ },
  Notifications: { file: 'src/config.ts', pattern: /['"]PORT['"]\s*,\s*(\d{2,5})/ },
};

/** Hosts that no longer serve the network the document would claim. */
export const RETIRED_HOSTS = [/futurenet/i];

const PRIVATE_SEGMENT = /(^|\/)(admin|internal|debug)(\/|$)/i;
const PRIVATE_MARKER = /\b(admin|internal|private|authenticated|auth required|requires auth|api[- ]?key|bearer)\b/i;
const ROUTE_RE =
  /\b(?:app|router|\w+Router)\s*\.\s*(get|post|put|delete|patch|options)\s*\(\s*(['"`])(\/[^'"`\s]*)\2/g;

// ── Source scanning ──────────────────────────────────────────────────────────

export function extractRoutesFromSource(content: string, service: string, file?: string): RouteInfo[] {
  const routes: RouteInfo[] = [];
  for (const m of content.matchAll(ROUTE_RE)) {
    const lineNumber = content.slice(0, m.index ?? 0).split('\n').length;
    routes.push({ method: m[1].toUpperCase(), path: m[3], service, lineNumber, file });
  }
  return routes;
}

function walkDir(dir: string): string[] {
  let results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!['node_modules', '__tests__', 'dist', 'build', '.next'].includes(entry.name)) {
        results = results.concat(walkDir(fullPath));
      }
    } else {
      results.push(fullPath);
    }
  }
  return results;
}

const MOUNT_ROUTER_RE = /\.use\(\s*(['"`])(\/[^'"`\s]*)\1\s*,\s*(\w+)\s*\(/g;
const MOUNT_ANY_RE = /\.use\(\s*(['"`])(\/[^'"`\s]*)\1\s*,/g;

export interface ServiceScan {
  routes: RouteInfo[];
  /** Paths handed to `app.use('/x', handler)` (GraphQL, Swagger UI, …): live for any method. */
  mounted: string[];
}

/**
 * Scan a service's `src/` tree. A router factory mounted with
 * `app.use('/prefix', createXRouter())` contributes its routes under `/prefix`.
 */
export function scanService(serviceDir: string, serviceName: string): ServiceScan {
  const srcDir = path.join(serviceDir, 'src');
  if (!fs.existsSync(srcDir)) {
    // A missing service tree must not pass silently as "no routes".
    throw new Error(`${serviceName}: src directory not found at ${srcDir}`);
  }
  const files = walkDir(srcDir)
    .filter((f) => f.endsWith('.ts') && !/\.test\.ts$/.test(f))
    .map((file) => ({ file, content: fs.readFileSync(file, 'utf-8') }));

  const prefixByFactory = new Map<string, string>();
  const mounted: string[] = [];
  for (const { content } of files) {
    for (const m of content.matchAll(MOUNT_ROUTER_RE)) prefixByFactory.set(m[3], m[2]);
    for (const m of content.matchAll(MOUNT_ANY_RE)) mounted.push(normalizePath(m[2]));
  }

  const routes: RouteInfo[] = [];
  for (const { file, content } of files) {
    let prefix = '';
    for (const [factory, p] of prefixByFactory) {
      if (new RegExp(`function\\s+${factory}\\b`).test(content)) prefix = p.replace(/\/+$/, '');
    }
    for (const r of extractRoutesFromSource(content, serviceName, file)) {
      routes.push({ ...r, path: r.path === '/' && prefix ? prefix : `${prefix}${r.path}` });
    }
  }
  return { routes, mounted };
}

export function extractRoutes(serviceDir: string, serviceName: string): RouteInfo[] {
  return scanService(serviceDir, serviceName).routes;
}

// ── Path normalisation ───────────────────────────────────────────────────────

/** `:id`, `{id}` and `<id>` are the same parameter; `/v1` prefix and trailing `/` do not matter. */
export function normalizePath(p: string): string {
  let out = p.trim().replace(/\?.*$/, '');
  out = out.replace(/\{[^}]*\}|<[^>]*>|:[A-Za-z_]\w*/g, ':p');
  out = out.replace(/^\/v\d+(?=\/|$)/, '');
  if (out.length > 1) out = out.replace(/\/+$/, '');
  return out === '' ? '/' : out;
}

const keyOf = (method: string, p: string) => `${method.toUpperCase()} ${normalizePath(p)}`;

// ── Document parsing ─────────────────────────────────────────────────────────

export interface ParsedDoc {
  entries: DocEntry[];
  /** Raw text of each service section, for host/port metadata checks. */
  sections: Record<string, string>;
  /** The whole document, split in lines. */
  lines: string[];
}

export function parseApiCollectionDoc(content: string): ParsedDoc {
  const lines = content.split('\n');
  const entries: DocEntry[] = [];
  const sections: Record<string, string[]> = {};
  let service: string | null = null;

  lines.forEach((line, idx) => {
    const heading = /^###\s+(.*?)\s*$/.exec(line);
    if (heading) {
      service = SERVICES.find((s) => s.heading === heading[1])?.name ?? null;
    } else if (/^##\s/.test(line)) {
      service = null;
    }
    if (!service) return;
    (sections[service] ??= []).push(line);

    const row = /^\|\s*((?:GET|POST|PUT|DELETE|PATCH|OPTIONS)(?:\s*\/\s*(?:GET|POST|PUT|DELETE|PATCH|OPTIONS))*)\s*\|\s*([^|]+)\|/.exec(
      line
    );
    if (!row) return;
    const methods = row[1].split('/').map((m) => m.trim());
    const paths = [...row[2].matchAll(/`([^`]+)`/g)].map((m) => m[1]).filter((p) => p.startsWith('/'));
    for (const method of methods) {
      for (const p of paths) {
        entries.push({ method, path: p, service: service!, line: idx + 1, text: line });
      }
    }
  });

  return {
    entries,
    sections: Object.fromEntries(Object.entries(sections).map(([k, v]) => [k, v.join('\n')])),
    lines,
  };
}

// ── Audits ───────────────────────────────────────────────────────────────────

export function auditRoutes(
  routes: RouteInfo[],
  doc: ParsedDoc,
  mounted: Record<string, string[]> = {}
): Finding[] {
  const findings: Finding[] = [];

  const documented = new Map<string, DocEntry[]>();
  for (const e of doc.entries) {
    const k = `${e.service} ${keyOf(e.method, e.path)}`;
    documented.set(k, [...(documented.get(k) ?? []), e]);
  }
  const actual = new Set(routes.map((r) => `${r.service} ${keyOf(r.method, r.path)}`));

  for (const route of routes) {
    const k = `${route.service} ${keyOf(route.method, route.path)}`;
    const isPrivate = PRIVATE_SEGMENT.test(route.path);
    const rows = documented.get(k);
    const where = `${route.service}, line ${route.lineNumber}`;
    if (!rows) {
      findings.push({
        kind: isPrivate ? 'private-undocumented' : 'undocumented',
        message: `${isPrivate ? 'Undocumented private route' : 'Undocumented'}: ${route.method} ${route.path} (${where})`,
      });
    } else if (isPrivate && !rows.some((r) => PRIVATE_MARKER.test(r.text.replace(/`[^`]*`/g, '')))) {
      findings.push({
        kind: 'private-unmarked',
        message: `Private route ${route.method} ${route.path} (${where}) is documented without saying it is private/authenticated (doc line ${rows[0].line})`,
      });
    }
  }

  for (const e of doc.entries) {
    const isMounted = (mounted[e.service] ?? []).includes(normalizePath(e.path));
    if (!isMounted && !actual.has(`${e.service} ${keyOf(e.method, e.path)}`)) {
      findings.push({
        kind: 'stale-doc',
        message: `Stale doc entry: ${e.method} ${e.path} (${e.service}, doc line ${e.line}) is not registered in source`,
      });
    }
  }

  return findings;
}

/** Documented `http://localhost:PORT` per service vs the port the service really defaults to. */
export function auditPorts(doc: ParsedDoc, defaultPorts: Record<string, number | undefined>): Finding[] {
  const findings: Finding[] = [];
  for (const [service, section] of Object.entries(doc.sections)) {
    const expected = defaultPorts[service];
    if (expected === undefined) continue;
    for (const m of section.matchAll(/https?:\/\/(?:localhost|127\.0\.0\.1):(\d+)/g)) {
      if (Number(m[1]) !== expected) {
        findings.push({
          kind: 'port-mismatch',
          message: `${service}: documented port ${m[1]} but the service defaults to ${expected}`,
        });
      }
    }
  }
  return findings;
}

/** Testnet/mainnet labels vs hosts, retired hosts and plain-HTTP remote hosts. */
export function auditHosts(content: string): Finding[] {
  const findings: Finding[] = [];
  content.split('\n').forEach((line, idx) => {
    const at = `doc line ${idx + 1}`;
    const labelled = /^\s*[-*]\s*(Testnet|Public|Mainnet)\b[^:]*:\s*`?(https?:\/\/[^\s`)]+)/i.exec(line);
    if (labelled) {
      const isTestnetLabel = /^testnet$/i.test(labelled[1]);
      const isTestnetHost = /testnet/i.test(labelled[2]);
      if (isTestnetLabel && !isTestnetHost) {
        findings.push({
          kind: 'network-mismatch',
          message: `Testnet URL ${labelled[2]} is not a testnet host (${at})`,
        });
      } else if (!isTestnetLabel && isTestnetHost) {
        findings.push({
          kind: 'network-mismatch',
          message: `Public/mainnet URL ${labelled[2]} is a testnet host (${at})`,
        });
      }
    }
    for (const m of line.matchAll(/https?:\/\/[^\s`)'"|>\]]+/g)) {
      const url = m[0].replace(/[.,;]+$/, '');
      let host = '';
      try {
        host = new URL(url).hostname;
      } catch {
        continue;
      }
      if (RETIRED_HOSTS.some((re) => re.test(host))) {
        findings.push({ kind: 'stale-host', message: `Retired host ${host} (${at})` });
      } else if (url.startsWith('http://') && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(host)) {
        findings.push({ kind: 'stale-host', message: `Non-TLS URL to a remote host ${host} (${at})` });
      }
    }
  });
  return findings;
}

export function readDefaultPort(serviceDir: string, serviceName: string): number | undefined {
  const src = PORT_SOURCES[serviceName];
  if (!src) return undefined;
  const file = path.join(serviceDir, src.file);
  if (!fs.existsSync(file)) return undefined;
  const m = src.pattern.exec(fs.readFileSync(file, 'utf-8'));
  return m ? Number(m[1]) : undefined;
}

export interface AuditResult {
  routes: number;
  documented: number;
  findings: Finding[];
}

export function runAudit(repoRoot: string): AuditResult {
  const docsPath = path.join(repoRoot, 'docs', 'api-collection.md');
  if (!fs.existsSync(docsPath)) throw new Error(`${docsPath} not found`);
  const content = fs.readFileSync(docsPath, 'utf-8');
  const doc = parseApiCollectionDoc(content);

  const routes: RouteInfo[] = [];
  const mounted: Record<string, string[]> = {};
  const ports: Record<string, number | undefined> = {};
  for (const s of SERVICES) {
    const dir = path.join(repoRoot, s.dir);
    const scan = scanService(dir, s.name);
    routes.push(...scan.routes);
    mounted[s.name] = scan.mounted;
    ports[s.name] = readDefaultPort(dir, s.name);
  }

  const findings = [...auditRoutes(routes, doc, mounted), ...auditPorts(doc, ports), ...auditHosts(content)];
  return { routes: routes.length, documented: doc.entries.length, findings };
}

function main(): void {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  console.log('🔍 Auditing API endpoints...\n');

  let result: AuditResult;
  try {
    result = runAudit(repoRoot);
  } catch (err) {
    console.error(`❌ ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  console.log(`Found ${result.routes} actual routes across ${SERVICES.length} services`);
  console.log(`Found ${result.documented} documented route entries\n`);

  for (const f of result.findings) console.error(`❌ [${f.kind}] ${f.message}`);

  if (result.findings.length > 0) {
    console.error(
      `\n⚠ API audit failed with ${result.findings.length} finding(s)!\n` +
        'Update docs/api-collection.md so it matches the routes, ports and hosts in source,\n' +
        'or remove endpoints that are no longer exposed.\n'
    );
    process.exit(1);
  }
  console.log('✅ API audit passed\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main();
}
