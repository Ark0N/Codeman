/**
 * @fileoverview Antigravity's plan usage (the 5-hour and weekly limits of each model group), for the
 * header plan-usage chip.
 *
 * The `agy` CLI has no scriptable usage command, and the sign-in token it keeps on disk
 * (`~/.gemini/jetski-standalone-oauth-token`) is refreshed only in memory, so the copy on disk is
 * normally expired; renewing it would take Antigravity's own OAuth client credentials, which Codeman
 * does not carry. Instead this asks a RUNNING Antigravity language server, which holds a live
 * sign-in: every hub (the Antigravity app or editor extension, `agy --hub`) registers itself as
 * `~/.gemini/<appDataDir>/daemon/hub_<port>.json` with `{ pid, httpPort, csrfToken }`, and answers
 * `LanguageServerService/RetrieveUserQuotaSummary` (Connect JSON) on loopback, the same snapshot the
 * app's own usage view shows.
 *
 * Read-only, best-effort and silent: no live hub, a refused request or a changed shape yields `null`
 * and the chip simply has no Antigravity rows. Codeman's own request never leaves this machine: it goes
 * to 127.0.0.1 only (`redirect: 'error'`), and the hub's CSRF token is never logged, stored or broadcast.
 * How the hub gets the numbers it returns is up to Antigravity.
 *
 * @module utils/antigravity-plan-usage
 */

import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseAntigravityQuotaSummary, type AntigravityPlanUsage } from '../usage-telemetry.js';

export const ANTIGRAVITY_QUOTA_RPC_PATH = '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary';
const REQUEST_TIMEOUT_MS = 5_000;
/** Hubs leave their file behind when they exit, so a long-lived install collects dozens; bound the scan. */
const MAX_APP_DATA_DIRS = 16;
const MAX_HUB_FILES_PER_DIR = 1024;
const MAX_HUB_FILE_BYTES = 4096;
/** Newest first; a dead or refusing hub falls through to the next, up to this many. */
const MAX_HUBS_TRIED = 3;
const HUB_FILE_RE = /^hub_\d{1,5}\.json$/;

/** One live Antigravity language server, as its daemon file describes it. */
export interface AntigravityHub {
  pid: number;
  httpPort: number;
  csrfToken: string;
}

/** Signal 0 checks for a process owned by this user; EPERM means another account reused the pid. */
function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function parseHubFile(raw: string): AntigravityHub | null {
  try {
    const value = JSON.parse(raw) as { pid?: unknown; httpPort?: unknown; csrfToken?: unknown };
    const { pid, httpPort, csrfToken } = value ?? {};
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
    if (typeof httpPort !== 'number' || !Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65_535) return null;
    // The token goes out as a header value: printable ASCII only.
    if (typeof csrfToken !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(csrfToken)) return null;
    return { pid, httpPort, csrfToken };
  } catch {
    return null;
  }
}

export interface FindAntigravityHubsOptions {
  /** Antigravity's data root; defaults to `~/.gemini`. */
  geminiDir?: string;
  /** Injectable for tests. */
  isAlive?: (pid: number) => boolean;
}

/**
 * Every live hub on this host, most recently registered first. Reads only small files under
 * `<geminiDir>/<appDataDir>/daemon/`; spawns nothing.
 */
export async function findAntigravityHubs(opts: FindAntigravityHubsOptions = {}): Promise<AntigravityHub[]> {
  const root = opts.geminiDir ?? join(homedir(), '.gemini');
  const isAlive = opts.isAlive ?? defaultIsAlive;
  let appDataDirs: string[];
  try {
    appDataDirs = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }

  const candidates: Array<{ file: string; mtimeMs: number }> = [];
  let scannedDaemonDirs = 0;
  for (const appDataDir of appDataDirs) {
    const daemonDir = join(root, appDataDir, 'daemon');
    let names: string[];
    try {
      names = (await readdir(daemonDir)).filter((name) => HUB_FILE_RE.test(name)).slice(0, MAX_HUB_FILES_PER_DIR);
    } catch {
      continue;
    }
    scannedDaemonDirs++;
    for (const name of names) {
      const file = join(daemonDir, name);
      try {
        const info = await stat(file);
        if (!info.isFile() || info.size > MAX_HUB_FILE_BYTES) continue;
        candidates.push({ file, mtimeMs: info.mtimeMs });
      } catch {
        /* vanished between readdir and stat, or unreadable: skip it */
      }
    }
    if (scannedDaemonDirs >= MAX_APP_DATA_DIRS) break;
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const found: AntigravityHub[] = [];
  for (const { file } of candidates) {
    try {
      const hub = parseHubFile(await readFile(file, 'utf8'));
      if (hub && isAlive(hub.pid)) {
        found.push(hub);
        if (found.length >= MAX_HUBS_TRIED) break;
      }
    } catch {
      /* vanished between stat and read, or unreadable: skip it */
    }
  }
  return found;
}

export interface ReadAntigravityPlanUsageOptions {
  /** Injectable for tests. */
  fetchFn?: typeof fetch;
}

/** The quota summary from the first hub that answers, or null when none does. */
export async function readAntigravityPlanUsage(
  hubs: AntigravityHub[],
  opts: ReadAntigravityPlanUsageOptions = {}
): Promise<AntigravityPlanUsage | null> {
  const doFetch = opts.fetchFn ?? fetch;
  for (const hub of hubs.slice(0, MAX_HUBS_TRIED)) {
    try {
      const response = await doFetch(`http://127.0.0.1:${hub.httpPort}${ANTIGRAVITY_QUOTA_RPC_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'X-Codeium-Csrf-Token': hub.csrfToken,
        },
        body: '{}',
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) continue;
      const usage = parseAntigravityQuotaSummary(await response.json());
      if (usage) return usage;
    } catch {
      /* refused (a stale file whose pid was reused), timed out, or not JSON: try the next hub */
    }
  }
  return null;
}

export interface AntigravityPlanUsageGates {
  /** `showPlanUsageLimits` as the server reads it (`readPlanUsageTelemetryEnabled()`: absent = on). */
  planUsageEnabled: () => Promise<boolean>;
  /** `findAntigravityHubs()`: a directory scan, nothing spawned. */
  findHubs: () => Promise<AntigravityHub[]>;
  read: (hubs: AntigravityHub[]) => Promise<AntigravityPlanUsage | null>;
}

/**
 * The server's poll: Antigravity's plan usage, or null when Plan Usage Limits is off or no
 * Antigravity hub is running. Cheapest gate first, and nothing at all is read while the setting is off.
 */
export async function readAntigravityPlanUsageIfEnabled(
  gates: AntigravityPlanUsageGates
): Promise<AntigravityPlanUsage | null> {
  if (!(await gates.planUsageEnabled())) return null;
  const hubs = await gates.findHubs();
  if (!hubs.length) return null;
  return gates.read(hubs);
}
