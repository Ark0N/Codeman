/**
 * @fileoverview The LibreOffice converter check behind `codeman doctor`.
 *
 * The load-bearing property: "usable" is decided by a PDF appearing in the
 * output directory, never by the exit code. LibreOffice exits 0 while printing
 * `Error: source file could not be loaded` and writing nothing, and its
 * `--version` succeeds on installs that cannot convert anything.
 *
 * The runner's timeout must take the whole PROCESS GROUP with it (a real
 * install's `soffice` script execs `oosplash`, which forks `soffice.bin`), so it
 * is pinned twice: with `spawn` faked and `process.kill` stubbed (the exact
 * signals, nothing reaches a real process), and on Linux against a real stand-in
 * tree whose forked child ignores SIGTERM, which only the SIGKILL escalation ends.
 *
 * Every temp directory lives under a private TMPDIR made for this file: the probe
 * names its work directory `codeman-office-probe-*` in `os.tmpdir()`, and a
 * Codeman on this machine running a Diagnostics check at the same moment must
 * never have its live work directory listed or removed by this suite.
 *
 * Port: N/A (no server needed)
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { PassThrough } from 'node:stream';
import { OFFICE_CONVERTER_BINS, OFFICE_PROBE_TIMEOUT_MS } from '../src/config/office-converter.js';
import { dependencyRegistry } from '../src/config/dependency-registry.js';
import {
  OFFICE_KILL_ESCALATION_MS,
  probeOfficeConverter,
  resolveOfficeConverterBin,
  runOfficeConverter,
  stderrDetail,
  type OfficeConverterIo,
  type OfficeConverterRunResult,
} from '../src/office-converter-runtime.js';

// The real spawn by default; the process-group tests hand one call a fake child instead.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
const mockedSpawn = vi.mocked(spawn);

// A private TMPDIR for the whole file (os.tmpdir() reads it on every call), so nothing here can see or
// remove a real probe's `codeman-office-probe-*` directory in the system tmpdir.
const savedTmpdir = process.env.TMPDIR;
let tmpRoot = '';
beforeAll(async () => {
  tmpRoot = await fs.mkdtemp(join(tmpdir(), 'codeman-office-runtime-test-'));
  process.env.TMPDIR = tmpRoot;
  expect(tmpdir()).toBe(tmpRoot);
});
afterAll(async () => {
  if (savedTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmpdir;
  if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
});

const NOT_LOADED = 'Warning: failed to launch javaldx\nError: source file could not be loaded\n';

interface FakeIo extends OfficeConverterIo {
  runs: Array<{ bin: string; args: string[]; timeoutMs: number }>;
  whichCalls: string[];
  depth: number[];
}

function outDirOf(args: readonly string[]): string {
  return args[args.indexOf('--outdir') + 1] ?? '';
}

/** A fake converter that behaves like the real one: it never rejects, and only writes a PDF when told to. */
function makeIo(opts: { produce?: boolean; result?: OfficeConverterRunResult; onPath?: string[] } = {}): FakeIo {
  const onPath = opts.onPath ?? ['soffice'];
  let held = 0;
  const io: FakeIo = {
    runs: [],
    whichCalls: [],
    depth: [],
    async which(bin) {
      io.whichCalls.push(bin);
      return onPath.includes(bin) ? `/usr/bin/${bin}` : null;
    },
    async run(bin, args, timeoutMs) {
      io.runs.push({ bin, args: [...args], timeoutMs });
      if (opts.produce !== false) await fs.writeFile(join(outDirOf(args), 'probe.pdf'), '%PDF-1.4\n');
      return opts.result ?? { stderr: '' };
    },
    async withLimit(task) {
      held++;
      io.depth.push(held);
      try {
        return await task();
      } finally {
        held--;
      }
    },
  };
  return io;
}

/** Probe work directories left in this file's private TMPDIR (never the system one). */
async function probeDirsLeft(): Promise<string[]> {
  return (await fs.readdir(tmpRoot)).filter((name) => name.startsWith('codeman-office-probe-'));
}

describe('office converter binary list', () => {
  it('is the list the doctor registry checks, in the same order', () => {
    const entry = dependencyRegistry().find((t) => t.id === 'libreoffice');
    const resolver = entry?.resolvers[0]?.resolver;
    expect(resolver?.kind).toBe('path');
    expect(resolver && 'bins' in resolver ? resolver.bins : []).toEqual([...OFFICE_CONVERTER_BINS]);
  });

  it('resolves the first candidate on the PATH, libreoffice before soffice', async () => {
    const both = makeIo({ onPath: ['libreoffice', 'soffice'] });
    await expect(resolveOfficeConverterBin(both)).resolves.toBe('/usr/bin/libreoffice');

    const sofficeOnly = makeIo({ onPath: ['soffice'] });
    await expect(resolveOfficeConverterBin(sofficeOnly)).resolves.toBe('/usr/bin/soffice');
    expect(sofficeOnly.whichCalls).toEqual(['libreoffice', 'soffice']);
  });

  it('resolves null when nothing is on the PATH', async () => {
    await expect(resolveOfficeConverterBin(makeIo({ onPath: [] }))).resolves.toBeNull();
  });

  it('looks the candidates up in-process, in order, when there is no `which` to ask', async () => {
    // A minimal container: spawning `which` itself fails with ENOENT. Previews must not stop there, and a host
    // with only the second candidate (`soffice`) must still find it, as the old bare `soffice` spawn did.
    const io = makeIo();
    io.which = async (bin) => {
      io.whichCalls.push(bin);
      throw Object.assign(new Error('spawn which ENOENT'), { code: 'ENOENT' });
    };
    const looked: string[] = [];
    io.findOnPath = async (bin) => {
      looked.push(bin);
      return bin === OFFICE_CONVERTER_BINS[1] ? `/opt/lo/${bin}` : null;
    };
    await expect(resolveOfficeConverterBin(io)).resolves.toBe(`/opt/lo/${OFFICE_CONVERTER_BINS[1]}`);
    expect(io.whichCalls).toEqual([OFFICE_CONVERTER_BINS[0]]);
    expect(looked).toEqual([...OFFICE_CONVERTER_BINS]);
    io.findOnPath = async () => null;
    await expect(resolveOfficeConverterBin(io)).resolves.toBeNull();
  });

  it('reads any other lookup failure as not found, never as a throw', async () => {
    const io = makeIo();
    io.which = async () => {
      throw Object.assign(new Error('spawn which EACCES'), { code: 'EACCES' });
    };
    await expect(resolveOfficeConverterBin(io)).resolves.toBeNull();
  });
});

describe('stderrDetail', () => {
  it("quotes LibreOffice's last Error: line, else its last non-empty line", () => {
    expect(stderrDetail(NOT_LOADED)).toBe('Error: source file could not be loaded');
    expect(stderrDetail('Error: first\nError: second\ntrailing noise\n')).toBe('Error: second');
    expect(stderrDetail('Warning: failed to launch javaldx\n\n')).toBe('Warning: failed to launch javaldx');
    expect(stderrDetail(' \n')).toBeUndefined();
  });
});

describe('probeOfficeConverter', () => {
  afterEach(async () => {
    for (const name of await probeDirsLeft()) await fs.rm(join(tmpRoot, name), { recursive: true, force: true });
  });

  it('is usable when the resolved binary writes a PDF', async () => {
    const io = makeIo();
    await expect(probeOfficeConverter(io)).resolves.toEqual({ usable: true, bin: '/usr/bin/soffice' });
    expect(io.runs).toHaveLength(1);
    const { bin, args, timeoutMs } = io.runs[0]!;
    expect(bin).toBe('/usr/bin/soffice');
    expect(timeoutMs).toBe(OFFICE_PROBE_TIMEOUT_MS);
    expect(args.slice(0, 3)).toEqual(['--headless', '--nologo', '--nofirststartwizard']);
    expect(args.some((a) => a.startsWith('-env:UserInstallation=file://'))).toBe(true);
    expect(args).toEqual(expect.arrayContaining(['--convert-to', 'pdf', '--outdir']));
  });

  it('is NOT usable when the converter exits 0 but writes no PDF', async () => {
    const io = makeIo({ produce: false, result: { stderr: NOT_LOADED } });
    const verdict = await probeOfficeConverter(io);
    expect(verdict.usable).toBe(false);
    if (verdict.usable) throw new Error('unreachable');
    expect(verdict.bin).toBe('/usr/bin/soffice');
    expect(verdict.reason).toContain('/usr/bin/soffice');
    expect(verdict.reason).toContain('Error: source file could not be loaded');
  });

  it('is usable when a PDF appeared even though the run reported an error', async () => {
    const io = makeIo({ result: { stderr: '', error: 'Command failed: exit 81' } });
    await expect(probeOfficeConverter(io)).resolves.toMatchObject({ usable: true });
  });

  it('reports a timeout as such', async () => {
    const io = makeIo({ produce: false, result: { stderr: '', timedOut: true, error: 'killed' } });
    const verdict = await probeOfficeConverter(io);
    expect(verdict.usable).toBe(false);
    if (verdict.usable) throw new Error('unreachable');
    expect(verdict.reason).toContain(`timed out after ${OFFICE_PROBE_TIMEOUT_MS / 1000} s`);
  });

  it('runs nothing and names the candidates when no binary resolves', async () => {
    const io = makeIo({ onPath: [] });
    const verdict = await probeOfficeConverter(io);
    expect(verdict.usable).toBe(false);
    if (verdict.usable) throw new Error('unreachable');
    expect(verdict.bin).toBeNull();
    expect(verdict.reason).toContain('libreoffice, soffice');
    expect(io.runs).toHaveLength(0);
  });

  it('removes its private work directory, after success and after failure', async () => {
    for (const produce of [true, false]) {
      const io = makeIo({ produce });
      await probeOfficeConverter(io);
      // Under this file's TMPDIR, or the listing below would prove nothing.
      expect(outDirOf(io.runs[0]!.args).startsWith(tmpRoot + sep)).toBe(true);
      await expect(fs.stat(outDirOf(io.runs[0]!.args))).rejects.toThrow();
    }
    expect(await probeDirsLeft()).toEqual([]);
  });

  it('takes exactly one conversion-limiter slot, never nested', async () => {
    const io = makeIo();
    await probeOfficeConverter(io);
    expect(io.depth).toEqual([1]);
  });
});

// The real spawn path, against fake binaries that behave like LibreOffice: exit 0 either way.
describe.skipIf(process.platform === 'win32')('probeOfficeConverter with a real spawn', () => {
  const savedPath = process.env.PATH;
  let binDir: string | undefined;

  afterEach(async () => {
    process.env.PATH = savedPath;
    if (binDir) await fs.rm(binDir, { recursive: true, force: true });
    binDir = undefined;
  });

  async function installFake(name: string, script: string): Promise<string> {
    binDir = await fs.mkdtemp(join(tmpdir(), 'codeman-fake-lo-'));
    const path = join(binDir, name);
    await fs.writeFile(path, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    process.env.PATH = `${binDir}:/usr/bin:/bin`;
    return path;
  }

  it('reports a converter that exits 0 without a PDF as not usable', async () => {
    const bin = await installFake('libreoffice', 'echo "Error: source file could not be loaded" >&2\nexit 0');
    const verdict = await probeOfficeConverter();
    expect(verdict).toMatchObject({ usable: false, bin });
    if (verdict.usable) throw new Error('unreachable');
    expect(verdict.reason).toContain('source file could not be loaded');
  });

  it('reports a converter that writes the PDF as usable', async () => {
    // Write <outdir>/<input stem>.pdf, as LibreOffice does.
    const bin = await installFake(
      'libreoffice',
      [
        'out=""; prev=""; last=""',
        'for a in "$@"; do [ "$prev" = "--outdir" ] && out="$a"; prev="$a"; last="$a"; done',
        'stem=$(basename "$last"); stem="${stem%.*}"',
        'printf "%%PDF-1.4\\n" > "$out/$stem.pdf"',
        'exit 0',
      ].join('\n')
    );
    await expect(probeOfficeConverter()).resolves.toEqual({ usable: true, bin });
  });

  it('finds a lone soffice when there is no `which` on the PATH (the old bare spawn worked there)', async () => {
    await installFake('soffice', 'exit 0');
    process.env.PATH = binDir!;
    await expect(resolveOfficeConverterBin()).resolves.toBe(join(binDir!, 'soffice'));
  });

  it('finds the converter itself when there is no `which` on the PATH', async () => {
    await installFake('libreoffice', 'echo "Error: source file could not be loaded" >&2\nexit 0');
    process.env.PATH = binDir!; // no `which` in here: the lookup itself cannot be spawned
    await expect(resolveOfficeConverterBin()).resolves.toBe(join(binDir!, 'libreoffice'));
    const verdict = await probeOfficeConverter();
    expect(verdict).toMatchObject({ usable: false, bin: join(binDir!, 'libreoffice') });
    if (verdict.usable) throw new Error('unreachable');
    // The fake's own message: the bare spawn found it through the PATH.
    expect(verdict.reason).toContain('source file could not be loaded');
  });
});

// ─── The timeout takes the whole process group ───────────────────────────────

/** A child process as `runOfficeConverter` uses it: a pid, a stderr stream and the events. */
function fakeChild(pid: number | undefined) {
  return Object.assign(new EventEmitter(), {
    pid,
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
  });
}

const flushIo = () => new Promise<void>((resolve) => setImmediate(resolve));

describe.skipIf(process.platform === 'win32')('runOfficeConverter (process.kill stubbed, spawn faked)', () => {
  let killSpy: MockInstance<typeof process.kill>;

  beforeEach(() => {
    mockedSpawn.mockClear();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Nothing here may reach a real process.
    killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
  });

  afterEach(() => {
    killSpy.mockRestore();
    vi.useRealTimers();
  });

  it('signals the negative pid at the timeout, answers then, and sends SIGKILL after the escalation', async () => {
    const child = fakeChild(4242);
    mockedSpawn.mockImplementationOnce(() => child as never);
    let answer: OfficeConverterRunResult | undefined;
    const run = runOfficeConverter('/opt/lo/soffice', ['--headless'], 1_000).then((r) => (answer = r));

    // Its own process group, so the negative pid reaches oosplash and soffice.bin too.
    expect(mockedSpawn).toHaveBeenCalledWith(
      '/opt/lo/soffice',
      ['--headless'],
      expect.objectContaining({ detached: true })
    );

    await vi.advanceTimersByTimeAsync(999);
    expect(killSpy).not.toHaveBeenCalled();
    expect(answer).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1);
    await run;
    // Answered AT the timeout, with only the SIGTERM sent so far.
    expect(answer).toMatchObject({ timedOut: true });
    expect(killSpy.mock.calls).toEqual([[-4242, 'SIGTERM']]);

    await vi.advanceTimersByTimeAsync(OFFICE_KILL_ESCALATION_MS - 1);
    expect(killSpy.mock.calls).toEqual([[-4242, 'SIGTERM']]);
    await vi.advanceTimersByTimeAsync(1);
    expect(killSpy.mock.calls).toEqual([
      [-4242, 'SIGTERM'],
      [-4242, 'SIGKILL'],
    ]);
    // Never the direct child alone: that is what left soffice.bin running.
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('sends the SIGKILL at once when this process exits before the escalation fires', async () => {
    // The doctor calls process.exit right after its report, which would cancel a pending timer.
    const before = new Set(process.listeners('exit'));
    const child = fakeChild(4242);
    mockedSpawn.mockImplementationOnce(() => child as never);
    const run = runOfficeConverter('/opt/lo/soffice', [], 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await run;

    const added = process.listeners('exit').filter((listener) => !before.has(listener));
    expect(added).toHaveLength(1);
    added[0]!(0); // what process.exit runs
    expect(killSpy.mock.calls).toEqual([
      [-4242, 'SIGTERM'],
      [-4242, 'SIGKILL'],
    ]);

    // The escalation takes its listener away again, so a long-lived process collects none.
    await vi.advanceTimersByTimeAsync(OFFICE_KILL_ESCALATION_MS);
    expect(process.listeners('exit').filter((listener) => !before.has(listener))).toEqual([]);
  });

  it.each([undefined, 0, 1])('never signals a pid that is not a real process (%s)', async (pid) => {
    // kill(-1) is every process of the account, kill(0) this test's own group.
    const child = fakeChild(pid);
    mockedSpawn.mockImplementationOnce(() => child as never);
    const run = runOfficeConverter('/opt/lo/soffice', [], 100);
    await vi.advanceTimersByTimeAsync(100 + OFFICE_KILL_ESCALATION_MS);
    await expect(run).resolves.toMatchObject({ timedOut: true });
    expect(killSpy).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('reports a non-zero exit as an error, as execFile would, and a clean exit as none', async () => {
    const failing = fakeChild(4243);
    mockedSpawn.mockImplementationOnce(() => failing as never);
    const failed = runOfficeConverter('/opt/lo/soffice', [], 1_000);
    failing.stderr.write('Error: source file could not be loaded\n');
    await flushIo();
    failing.emit('close', 81, null);
    await expect(failed).resolves.toEqual({
      stderr: 'Error: source file could not be loaded\n',
      error: 'exited with code 81',
    });

    const clean = fakeChild(4244);
    mockedSpawn.mockImplementationOnce(() => clean as never);
    const ok = runOfficeConverter('/opt/lo/soffice', [], 1_000);
    clean.emit('close', 0, null);
    await expect(ok).resolves.toEqual({ stderr: '' });

    const missing = fakeChild(undefined);
    mockedSpawn.mockImplementationOnce(() => missing as never);
    const notThere = runOfficeConverter('/opt/lo/soffice', [], 1_000);
    missing.emit('error', Object.assign(new Error('spawn /opt/lo/soffice ENOENT'), { code: 'ENOENT' }));
    await expect(notThere).resolves.toEqual({ stderr: '', error: 'spawn /opt/lo/soffice ENOENT' });

    expect(killSpy).not.toHaveBeenCalled();
  });
});

/** One process as /proc reports it. */
interface Proc {
  pid: number;
  comm: string;
  state: string;
  ppid: number;
  /** The PROCESS GROUP: `detached: true` puts the converter in its own. */
  pgrp: number;
  cmdline: string;
}

/** Every live process, from /proc (Linux only). A zombie counts as gone: it is dead, only not yet reaped. */
function scanProc(): Proc[] {
  const out: Proc[] = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(join('/proc', entry, 'stat'), 'utf8');
      // Counted from the closing parenthesis, because `comm` can hold spaces.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const proc: Proc = {
        pid: Number(entry),
        comm: readFileSync(join('/proc', entry, 'comm'), 'utf8').trim(),
        state: fields[0] ?? '',
        ppid: Number(fields[1]),
        pgrp: Number(fields[2]),
        cmdline: readFileSync(join('/proc', entry, 'cmdline'), 'utf8')
          .replace(/\0/g, ' ')
          .trim(),
      };
      if (proc.state !== 'Z') out.push(proc);
    } catch {
      /* gone between the listing and the read */
    }
  }
  return out;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(process.platform !== 'linux' || !existsSync('/proc/self/stat'))(
  'runOfficeConverter with a real process tree',
  () => {
    it('takes the forked child with it at the timeout, even one that ignores SIGTERM', async () => {
      // A stand-in for the real chain (the `soffice` script execs oosplash, which forks soffice.bin): a script
      // that forks a child ignoring SIGTERM, then waits. Only the group's SIGKILL can end that child.
      const dir = await fs.mkdtemp(join(tmpdir(), 'codeman-fake-lo-'));
      const bin = join(dir, 'soffice');
      await fs.writeFile(bin, '#!/bin/sh\n(trap "" TERM; exec sleep 20) &\nwait\n', { mode: 0o755 });
      try {
        const started = Date.now();
        const answered = runOfficeConverter(bin, ['--headless'], 1_000);

        // The tree has to be a tree before the timeout, or nothing is being proven. Each process is kept once
        // found: after the kill the group is empty.
        let leader: Proc | null = null;
        let forked: Proc | null = null;
        for (let i = 0; i < 40 && !(leader && forked); i++) {
          const live = scanProc();
          leader = leader ?? live.find((p) => p.ppid === process.pid && p.cmdline.includes(bin)) ?? null;
          forked =
            forked ??
            (leader
              ? live.find((p) => p.pgrp === leader!.pgrp && p.pid !== leader!.pid && p.comm === 'sleep')
              : null) ??
            null;
          if (!forked) await sleep(25);
        }
        expect(leader, 'the converter was never running').not.toBeNull();
        expect(forked, 'nothing forked in the converter group, so there was no tree to kill').not.toBeNull();
        expect(leader!.pgrp).toBe(leader!.pid);
        expect(forked!.pgrp).toBe(leader!.pgrp);

        const result = await answered;
        expect(result.timedOut).toBe(true);
        // Answered at the timeout, not when the group finally died.
        expect(Date.now() - started).toBeLessThan(1_000 + OFFICE_KILL_ESCALATION_MS);
        // The SIGTERM did not end the child that ignores it ...
        expect(scanProc().some((p) => p.pid === forked!.pid)).toBe(true);

        // ... the escalation's SIGKILL to the group does.
        const deadline = Date.now() + OFFICE_KILL_ESCALATION_MS + 2_000;
        while (Date.now() < deadline && scanProc().some((p) => p.pgrp === leader!.pgrp)) await sleep(50);
        expect(scanProc().filter((p) => p.pgrp === leader!.pgrp)).toEqual([]);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }, 15_000);
  }
);
