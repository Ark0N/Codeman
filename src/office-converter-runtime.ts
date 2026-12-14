/**
 * @fileoverview IO half of the LibreOffice converter check.
 *
 * `resolveOfficeConverterBin()` resolves the ONE binary both the preview
 * converter (`document-preview-cache.ts`) and `codeman doctor` mean, from the
 * shared list in `config/office-converter.ts`.
 *
 * `probeOfficeConverter()` answers whether that binary can actually convert
 * anything, by converting a one-line text file. LibreOffice EXITS 0 WHEN IT
 * FAILS (it prints `Error: source file could not be loaded` and writes
 * nothing), and `--version` succeeds on installs that cannot convert, so
 * "usable" is decided only by a PDF appearing in the output directory, never
 * by an exit code.
 *
 * The probe is async, bounded by `OFFICE_PROBE_TIMEOUT_MS`, takes one slot of
 * the conversion limiter (never call it from inside a held slot: the limiter
 * is not re-entrant), and works in a private `mkdtemp` directory that is
 * always removed. It is only run by the `doctor` command, which the server
 * runs in a child process, never on a request path.
 *
 * @module office-converter-runtime
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  OFFICE_CONVERTER_BINS,
  OFFICE_PROBE_TIMEOUT_MS,
  officeConverterMissingReason,
  officeConverterUnusableReason,
} from './config/office-converter.js';
import { runWithConversionLimit } from './document-conversion-limiter.js';

const WHICH_TIMEOUT_MS = 5_000;
const PROBE_FIXTURE_NAME = 'codeman-office-probe.txt';
const PROBE_FIXTURE_BODY = 'Codeman office converter probe.\n';

export type OfficeConverterVerdict =
  | { usable: true; bin: string }
  | { usable: false; bin: string | null; reason: string };

/** Result of one converter run. `timedOut` and `error` are detail only, never the verdict. */
export interface OfficeConverterRunResult {
  stderr: string;
  timedOut?: boolean;
  error?: string;
}

/** Everything that spawns or touches the PATH, injectable for tests. */
export interface OfficeConverterIo {
  /** Resolve a bare name on the PATH to an absolute path, or null. */
  which(bin: string): Promise<string | null>;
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
  return new Promise((resolve) => {
    execFile(
      process.platform === 'win32' ? 'where' : 'which',
      [bin],
      { encoding: 'utf-8', timeout: WHICH_TIMEOUT_MS, killSignal: 'SIGKILL' },
      (err, stdout) => {
        if (err) return resolve(null);
        const first = stdout.split(/\r?\n/)[0]?.trim();
        if (!first || !isAbsolute(first)) return resolve(null);
        void fileExists(first).then((exists) => resolve(exists ? first : null));
      }
    );
  });
}

function runConverter(bin: string, args: readonly string[], timeoutMs: number): Promise<OfficeConverterRunResult> {
  return new Promise((resolve) => {
    // SIGKILL: a converter that ignores SIGTERM would otherwise hold the probe past its budget.
    execFile(
      bin,
      [...args],
      { encoding: 'utf-8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 },
      (err, _stdout, stderr) => {
        if (!err) return resolve({ stderr });
        const timedOut = (err as { killed?: boolean }).killed === true;
        resolve({ stderr: stderr ?? '', timedOut, error: err.message });
      }
    );
  });
}

const realIo: OfficeConverterIo = {
  which: whichAsync,
  run: runConverter,
  withLimit: runWithConversionLimit,
};

/** The first candidate on the PATH, as an absolute path, or null. */
export async function resolveOfficeConverterBin(io: OfficeConverterIo = realIo): Promise<string | null> {
  for (const candidate of OFFICE_CONVERTER_BINS) {
    const resolved = await io.which(candidate);
    if (resolved) return resolved;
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

/** The last `Error:` line LibreOffice printed, which is all it says when it fails. */
function stderrDetail(stderr: string): string | undefined {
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
