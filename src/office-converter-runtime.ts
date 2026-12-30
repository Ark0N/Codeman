/**
 * @fileoverview IO half of the LibreOffice converter check.
 *
 * `resolveOfficeConverterBin()` resolves the ONE binary both the preview
 * converter (`document-preview-cache.ts`) and `codeman doctor` mean, from the
 * shared list in `config/office-converter.ts`. On a host with no `which` to
 * ask (a minimal container) it looks the candidates up on the PATH itself, so
 * a host with only `soffice` keeps the previews its bare spawn always gave.
 *
 * `probeOfficeConverter()` answers whether that binary can actually convert
 * anything, by converting a one-line text file (so it exercises Writer, which
 * the `.docx` previews need). LibreOffice EXITS 0 WHEN IT FAILS (it prints
 * `Error: source file could not be loaded` and writes nothing), and
 * `--version` succeeds on installs that cannot convert, so "usable" is decided
 * only by a PDF appearing in the output directory, never by an exit code.
 *
 * The probe is async, bounded by `OFFICE_PROBE_TIMEOUT_MS`, and works in a
 * private `mkdtemp` directory that is always removed. It is only run by the
 * `doctor` command, which the server runs in a child process, never on a
 * request path. It takes one slot of the conversion limiter, but the limiter
 * is per process, so in that child the slot never counts against the server's
 * preview cap (and never call it from inside a held slot: the limiter is not
 * re-entrant).
 *
 * The timeout kills the PROCESS GROUP, not just the direct child
 * (`runOfficeConverter()`). A real install's direct child is the `soffice`
 * script, which execs `oosplash`, which forks `soffice.bin`; `execFile`'s
 * timeout signals the direct child only, so a hung install left `soffice.bin`
 * running after every Diagnostics click. The converter is spawned
 * `detached: true` (its own group) and the negative pid gets SIGTERM at the
 * timeout, then SIGKILL `OFFICE_KILL_ESCALATION_MS` later, or at once if this
 * process exits first (the doctor calls `process.exit` right after its
 * report). The caller is answered AT the timeout. Same shape as `runFetch` in
 * git-fetch.ts. The preview converter (`document-preview-cache.ts`) runs its
 * conversions through the same runner, with its own longer timeout.
 *
 * @module office-converter-runtime
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  OFFICE_CONVERTER_BINS,
  OFFICE_PROBE_TIMEOUT_MS,
  officeConverterMissingReason,
  officeConverterUnusableReason,
} from './config/office-converter.js';
import { runWithConversionLimit } from './document-conversion-limiter.js';
import { isSignalablePid } from './proc-tree.js';

const WHICH_TIMEOUT_MS = 5_000;
const PROBE_FIXTURE_NAME = 'codeman-office-probe.txt';
const PROBE_FIXTURE_BODY = 'Codeman office converter probe.\n';
/** The tail of the converter's stderr kept for the reason line: enough for its last `Error:`, not the stream. */
const MAX_CONVERTER_STDERR_CHARS = 16_384;
/**
 * How long the converter's process group gets to answer SIGTERM before it gets SIGKILL. Exported so a test
 * can say how long it is willing to wait for the group to actually die.
 */
export const OFFICE_KILL_ESCALATION_MS = 2_000;

export type OfficeConverterVerdict =
  | { usable: true; bin: string }
  | { usable: false; bin: string | null; reason: string };

/**
 * Result of one converter run. For the doctor's probe `timedOut` and `error` are detail only, never the
 * verdict; the document preview refuses on either one.
 */
export interface OfficeConverterRunResult {
  stderr: string;
  timedOut?: boolean;
  error?: string;
}

/** Everything that spawns or touches the PATH, injectable for tests. */
export interface OfficeConverterIo {
  /**
   * Resolve a bare name on the PATH to an absolute path, or null. Rejects with an `ENOENT` error only
   * when the lookup tool itself (`which`, `where`) cannot be spawned.
   */
  which(bin: string): Promise<string | null>;
  /** The same lookup done in-process, for a host with no `which` to spawn. Defaults to {@link findOnPath}. */
  findOnPath?(bin: string): Promise<string | null>;
  /** Run the converter. Must not reject: a failure is reported in the result. */
  run(bin: string, args: readonly string[], timeoutMs: number): Promise<OfficeConverterRunResult>;
  withLimit<T>(task: () => Promise<T>): Promise<T>;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await fs.access(path);
    return true;
  } catch {
    return false;
  }
}

function whichAsync(bin: string): Promise<string | null> {
  return new Promise((resolve, reject) => {
    execFile(
      process.platform === 'win32' ? 'where' : 'which',
      [bin],
      { encoding: 'utf-8', timeout: WHICH_TIMEOUT_MS, killSignal: 'SIGKILL' },
      (err, stdout) => {
        // No `which` at all (a minimal container): say so, so the caller can fall back to a bare spawn.
        if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') return reject(err);
        if (err) return resolve(null);
        const first = stdout.split(/\r?\n/)[0]?.trim();
        if (!first || !isAbsolute(first)) return resolve(null);
        void fileExists(first).then((exists) => resolve(exists ? first : null));
      }
    );
  });
}

/**
 * Run the converter once and report what happened. Never rejects: a spawn failure, a non-zero exit (which
 * `execFile` would reject for) and a timeout are all reported in the result.
 *
 * The converter is spawned in a process group of its own (`detached: true`), and the timeout signals the
 * GROUP (the negative pid): SIGTERM at the timeout, SIGKILL `OFFICE_KILL_ESCALATION_MS` later. The answer
 * goes out at the timeout and the escalation is deliberately not cancelled then, because the group still has
 * to die. If this process exits before the escalation fires (the doctor calls `process.exit` right after its
 * report), an `exit` listener sends the SIGKILL synchronously instead. A pid that is not a real process
 * (missing, 0 or 1, `isSignalablePid`) is never signalled: `kill(-1)` is every process of the account.
 */
export function runOfficeConverter(
  bin: string,
  args: readonly string[],
  timeoutMs: number
): Promise<OfficeConverterRunResult> {
  return new Promise((resolve) => {
    // A process group needs POSIX; on Windows `detached` would only open a console window.
    const ownGroup = process.platform !== 'win32';
    let child: ChildProcess;
    try {
      child = spawn(bin, [...args], {
        stdio: ['ignore', 'ignore', 'pipe'],
        detached: ownGroup,
        // Opening a .docx makes LibreOffice ask CUPS for printers, which a PDF conversion does not need.
        // Where nothing answers port 631 and nothing refuses it either (WSL2), that wait is 30 s per file.
        // SAL_DISABLE_CUPS is worse when lpstat is installed because LibreOffice falls back to `lpstat -s`
        // (92 s). Pointing CUPS_SERVER at a nonexistent socket fails both lookups at once, and it overrides
        // any operator CUPS_SERVER because a print server setting says nothing about headless previews.
        env: { ...process.env, CUPS_SERVER: '/nonexistent/cups.sock' },
      });
    } catch (err) {
      resolve({ stderr: '', error: err instanceof Error ? err.message : String(err) });
      return;
    }

    let stderr = '';
    let settled = false;

    const killGroup = (signal: NodeJS.Signals) => {
      const pid = child.pid;
      if (!isSignalablePid(pid)) return;
      if (ownGroup) {
        try {
          process.kill(-pid, signal);
          return;
        } catch {
          /* the group is gone (ESRCH): the child itself is the last thing to try */
        }
      }
      try {
        child.kill(signal);
      } catch {
        /* already gone */
      }
    };

    const settle = (result: OfficeConverterRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      resolve(result);
    };

    const timeoutTimer = setTimeout(() => {
      killGroup('SIGTERM');
      const killNow = () => killGroup('SIGKILL');
      process.once('exit', killNow);
      setTimeout(() => {
        process.removeListener('exit', killNow);
        killNow();
      }, OFFICE_KILL_ESCALATION_MS);
      settle({ stderr, timedOut: true, error: `timed out after ${timeoutMs} ms` });
    }, timeoutMs);

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf-8');
      if (stderr.length > MAX_CONVERTER_STDERR_CHARS * 2) stderr = stderr.slice(-MAX_CONVERTER_STDERR_CHARS);
    });
    child.on('error', (err) => settle({ stderr, error: err.message }));
    child.on('close', (code, signal) => {
      if (code === 0) return settle({ stderr });
      settle({ stderr, error: signal ? `killed by ${signal}` : `exited with code ${code}` });
    });
  });
}

const realIo: OfficeConverterIo = {
  which: whichAsync,
  run: runOfficeConverter,
  withLimit: runWithConversionLimit,
};

/**
 * An executable `bin` in a directory of this process's PATH, as an absolute path, or null. The in-process
 * stand-in for `which` on a host that has none; PATH comes from the server's own environment.
 */
export async function findOnPath(bin: string): Promise<string | null> {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const full = join(dir, bin);
    try {
      await fs.access(full, fsConstants.X_OK);
      if ((await fs.stat(full)).isFile()) return full;
    } catch {
      // Not here, or not executable: keep looking.
    }
  }
  return null;
}

/**
 * The first candidate on the PATH, as an absolute path, or null. On a host with no `which` to ask (a minimal
 * container) the candidates are looked up in-process instead ({@link findOnPath}), in the same order, so a
 * host with only `soffice` resolves it as the preview converter's bare `soffice` spawn always did.
 */
export async function resolveOfficeConverterBin(io: OfficeConverterIo = realIo): Promise<string | null> {
  for (const candidate of OFFICE_CONVERTER_BINS) {
    try {
      const resolved = await io.which(candidate);
      if (resolved) return resolved;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        const lookup = io.findOnPath ?? findOnPath;
        for (const name of OFFICE_CONVERTER_BINS) {
          const found = await lookup(name);
          if (found) return found;
        }
        return null;
      }
      // Any other failure reads as "not here": both callers resolve outside their own error handling.
    }
  }
  return null;
}

/** Arguments for one headless conversion to PDF, with a throwaway profile. */
export function officeConvertArgs(profileDir: string, outDir: string, inputPath: string): string[] {
  return [
    '--headless',
    '--nologo',
    '--nofirststartwizard',
    `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
    '--convert-to',
    'pdf',
    '--outdir',
    outDir,
    inputPath,
  ];
}

/**
 * The last `Error:` line LibreOffice printed, which is all it says when it fails, else its last non-empty
 * line. Shared with the preview converter's log, so both quote LibreOffice the same way.
 */
export function stderrDetail(stderr: string): string | undefined {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return [...lines].reverse().find((line) => /^error\b/i.test(line)) ?? lines[lines.length - 1];
}

/**
 * Convert a one-line text file with the resolved binary and report whether a
 * PDF appeared. Never throws.
 */
export async function probeOfficeConverter(io: OfficeConverterIo = realIo): Promise<OfficeConverterVerdict> {
  const bin = await resolveOfficeConverterBin(io);
  if (!bin) return { usable: false, bin: null, reason: officeConverterMissingReason() };

  let workDir: string | undefined;
  try {
    workDir = await fs.mkdtemp(join(tmpdir(), 'codeman-office-probe-'));
    const profileDir = join(workDir, 'profile');
    const outDir = join(workDir, 'out');
    await fs.mkdir(profileDir);
    await fs.mkdir(outDir);
    const fixturePath = join(workDir, PROBE_FIXTURE_NAME);
    await fs.writeFile(fixturePath, PROBE_FIXTURE_BODY, 'utf-8');

    const result = await io.withLimit(() =>
      io.run(bin, officeConvertArgs(profileDir, outDir, fixturePath), OFFICE_PROBE_TIMEOUT_MS)
    );

    // The verdict: did a PDF appear? The exit code says nothing (0 on failure).
    const produced = (await fs.readdir(outDir)).some((name) => name.toLowerCase().endsWith('.pdf'));
    if (produced) return { usable: true, bin };

    const detail = result.timedOut
      ? `timed out after ${OFFICE_PROBE_TIMEOUT_MS / 1000} s`
      : (stderrDetail(result.stderr) ?? result.error);
    return { usable: false, bin, reason: officeConverterUnusableReason(bin, detail) };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { usable: false, bin, reason: officeConverterUnusableReason(bin, detail) };
  } finally {
    if (workDir) await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
