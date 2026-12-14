import { describe, it, expect } from 'vitest';
import { renderTable, renderJson, computeExitCode, applyOfficeConverterProbe } from '../src/utils/dependency-report.js';
import { VERSION_UNPARSED_REASON, type ToolResult } from '../src/utils/dependency-checker.js';

const results: ToolResult[] = [
  {
    id: 'node',
    label: 'Node.js',
    category: 'core',
    required: true,
    usedBy: [],
    status: 'ok',
    version: '22.22.1',
    path: '/n',
  },
  {
    id: 'tmux',
    label: 'tmux',
    category: 'core',
    required: true,
    usedBy: [],
    status: 'missing',
    installHint: 'sudo apt install tmux',
  },
  {
    id: 'libreoffice',
    label: 'LibreOffice',
    category: 'office',
    required: false,
    usedBy: ['document preview', 'thumbnails'],
    status: 'missing',
  },
  {
    id: 'msoffice',
    label: 'MS Office',
    category: 'office',
    required: false,
    usedBy: ['document preview', 'thumbnails'],
    status: 'skipped',
    reason: 'not applicable on linux',
  },
];

describe('computeExitCode', () => {
  it('non-zero when a required tool is missing/outdated/error', () => {
    expect(computeExitCode(results)).toBe(1);
  });
  it('zero when only optional tools are missing', () => {
    const ok = results.filter((r) => r.id !== 'tmux');
    expect(computeExitCode(ok)).toBe(0);
  });
});

describe('renderTable', () => {
  it('groups by category and shows status, version, and install hints', () => {
    const out = renderTable(results, 'linux');
    expect(out).toContain('CORE');
    expect(out).toContain('Node.js');
    expect(out).toContain('22.22.1');
    expect(out).toContain('OFFICE');
    expect(out).toContain('document preview');
    expect(out).toContain('sudo apt install tmux');
  });

  it('stays color-free unless the caller passes a style', () => {
    // eslint-disable-next-line no-control-regex
    expect(renderTable(results, 'linux')).not.toMatch(/\x1b\[/);
  });

  it('aligns the status column past a label wider than the old padEnd(14)', () => {
    const wide: ToolResult[] = [
      ...results,
      { id: 'agy', label: 'Antigravity CLI', category: 'core', required: false, usedBy: [], status: 'missing' },
    ];
    const lines = renderTable(wide, 'linux').split('\n');
    const nodeLine = lines.find((l) => l.includes('Node.js'))!;
    const agyLine = lines.find((l) => l.includes('Antigravity CLI'))!;
    expect(nodeLine.indexOf('22.22.1')).toBe(agyLine.indexOf('not found'));
  });

  it('applies the caller-supplied paint hooks without shifting the columns', () => {
    const plain = renderTable(results, 'linux').split('\n');
    const styled = renderTable(results, 'linux', {
      title: (t) => `T{${t}}`,
      heading: (t) => `H{${t}}`,
      glyph: (_r, g) => `G{${g}}`,
      label: (t) => `L{${t}}`,
      status: (_r, t) => `S{${t}}`,
      path: (t) => `P{${t}}`,
      meta: (t) => `M{${t}}`,
      summary: (t) => `Z{${t}}`,
    }).split('\n');
    expect(styled[0]).toBe(`T{${plain[0]}}`);
    expect(styled.find((l) => l.includes('CORE'))).toBe('H{CORE}');
    const nodeLine = styled.find((l) => l.includes('Node.js'))!;
    expect(nodeLine).toContain('G{✓}');
    expect(nodeLine).toContain('L{Node.js}');
    expect(nodeLine).toContain('S{22.22.1}');
    expect(nodeLine).toContain('P{/n}');
    expect(styled.some((l) => l.startsWith('M{        used by:'))).toBe(true);
    expect(styled[styled.length - 1]).toBe(`Z{${plain[plain.length - 1]}}`);
    // Padding lives outside the paint, so a row with no path detail ends at its
    // status text rather than trailing invisible spaces inside a color run.
    expect(styled.find((l) => l.includes('S{n/a}'))!.endsWith('S{n/a}')).toBe(true);
  });
});

describe('renderJson', () => {
  it('includes environment, summary, and per-tool data', () => {
    const json = renderJson(results, 'linux');
    expect(json.platform.environment).toBe('linux');
    expect(json.summary.exitCode).toBe(1);
    expect(json.summary.ok).toBe(1);
    expect(json.tools).toHaveLength(4);
  });
});

describe('applyOfficeConverterProbe', () => {
  const greenOffice: ToolResult = {
    id: 'libreoffice',
    label: 'LibreOffice',
    category: 'office',
    required: false,
    usedBy: ['document preview', 'thumbnails'],
    status: 'ok',
    version: '24.2.7',
    path: '/usr/bin/libreoffice',
  };
  const withGreen = results.map((r) => (r.id === 'libreoffice' ? greenOffice : r));
  const broken = {
    usable: false as const,
    bin: '/usr/bin/libreoffice',
    reason:
      'LibreOffice at /usr/bin/libreoffice could not convert a test text document (Error: source file could not be loaded)',
  };

  it('turns a green LibreOffice row into an error when the test conversion produced no PDF', () => {
    const out = applyOfficeConverterProbe(withGreen, broken);
    const row = out.find((r) => r.id === 'libreoffice');
    expect(row).toMatchObject({ status: 'error', reason: broken.reason, path: '/usr/bin/libreoffice' });
    expect(out.filter((r) => r.id !== 'libreoffice')).toEqual(withGreen.filter((r) => r.id !== 'libreoffice'));
    // LibreOffice is optional, so the exit code does not change.
    expect(computeExitCode(out)).toBe(computeExitCode(withGreen));
    const table = renderTable(out, 'linux');
    expect(table).toContain('24.2.7 (not usable)');
    expect(table).toContain(`problem: ${broken.reason}`);
  });

  it('reads `not usable`, not `version error`, when the conversion failed on a row with no parsed version', () => {
    const noVersion = withGreen.map((r) => (r.id === 'libreoffice' ? { ...greenOffice, version: undefined } : r));
    const table = renderTable(applyOfficeConverterProbe(noVersion, broken), 'linux');
    const row = table.split('\n').find((line) => line.includes('LibreOffice'));
    expect(row).toContain('not usable');
    expect(row).not.toContain('version error');
    expect(table).toContain(`problem: ${broken.reason}`);
  });

  it("still reads `version error` for the checker's own unparsed-version row", () => {
    const unparsed: ToolResult = {
      id: 'tmux',
      label: 'tmux',
      category: 'core',
      required: true,
      usedBy: [],
      status: 'error',
      path: '/usr/bin/tmux',
      reason: VERSION_UNPARSED_REASON,
    };
    const row = renderTable([unparsed], 'linux')
      .split('\n')
      .find((line) => line.includes('tmux'));
    expect(row).toContain('version error');
    expect(row).not.toContain('not usable');
  });

  it('leaves the row alone when the converter works or was not probed', () => {
    expect(applyOfficeConverterProbe(withGreen, { usable: true, bin: '/usr/bin/libreoffice' })).toBe(withGreen);
    expect(applyOfficeConverterProbe(withGreen, null)).toBe(withGreen);
  });

  it('never turns a missing LibreOffice into an error row', () => {
    const out = applyOfficeConverterProbe(results, { usable: false, bin: null, reason: 'none' });
    expect(out.find((r) => r.id === 'libreoffice')?.status).toBe('missing');
  });
});
