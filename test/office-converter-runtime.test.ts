/**
 * @fileoverview The LibreOffice converter check behind `codeman doctor`.
 *
 * The load-bearing property: "usable" is decided by a PDF appearing in the
 * output directory, never by the exit code. LibreOffice exits 0 while printing
 * `Error: source file could not be loaded` and writing nothing, and its
 * `--version` succeeds on installs that cannot convert anything.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OFFICE_CONVERTER_BINS, OFFICE_PROBE_TIMEOUT_MS } from '../src/config/office-converter.js';
import { dependencyRegistry } from '../src/config/dependency-registry.js';
import {
  probeOfficeConverter,
  resolveOfficeConverterBin,
  type OfficeConverterIo,
  type OfficeConverterRunResult,
} from '../src/office-converter-runtime.js';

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

async function probeDirsLeft(): Promise<string[]> {
  return (await fs.readdir(tmpdir())).filter((name) => name.startsWith('codeman-office-probe-'));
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
});

describe('probeOfficeConverter', () => {
  afterEach(async () => {
    for (const name of await probeDirsLeft()) await fs.rm(join(tmpdir(), name), { recursive: true, force: true });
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
});
