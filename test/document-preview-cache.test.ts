import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { clearDocumentPreviewCache, getOfficePreviewPdfPath } from '../src/document-preview-cache.js';
import { resolveOfficeConverterBin, runOfficeConverter } from '../src/office-converter-runtime.js';

// The converter runs the binary the shared resolver picks (the one `codeman doctor` checks), through the
// runner the doctor uses (its timeout takes the whole process group; pinned in
// document-preview-libreoffice-group-kill.test.ts).
vi.mock('../src/office-converter-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/office-converter-runtime.js')>()),
  resolveOfficeConverterBin: vi.fn(async () => '/usr/bin/libreoffice'),
  runOfficeConverter: vi.fn(async () => ({ stderr: '' })),
}));

vi.mock('node:child_process', () => ({
  execFile: vi.fn((_cmd, _args, _options, callback) => {
    setTimeout(() => callback(null, { stdout: '', stderr: '' }), 1);
    return {};
  }),
}));

vi.mock('node:fs/promises', () => ({
  default: {
    stat: vi.fn(),
    mkdir: vi.fn(async () => undefined),
    copyFile: vi.fn(async () => undefined),
    mkdtemp: vi.fn(async () => '/tmp/codeman-document-preview-cache/work-test'),
    readdir: vi.fn(async () => ['deck.pdf']),
    rename: vi.fn(async () => undefined),
    rm: vi.fn(async () => undefined),
  },
}));

const mockedExecFile = vi.mocked(execFile);
const mockedStat = vi.mocked(fs.stat);
const mockedRename = vi.mocked(fs.rename);
const mockedReaddir = vi.mocked(fs.readdir);
const mockedResolveBin = vi.mocked(resolveOfficeConverterBin);
const mockedRun = vi.mocked(runOfficeConverter);

describe('document-preview-cache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearDocumentPreviewCache();
    mockedResolveBin.mockImplementation(async () => '/usr/bin/libreoffice');
    mockedReaddir.mockImplementation((async () => ['deck.pdf']) as never);
    mockedRun.mockImplementation(async () => ({ stderr: '' }));

    let cachedPdfExists = false;
    mockedStat.mockImplementation(async (path) => {
      const pathText = String(path);
      if (pathText.includes('codeman-document-preview-cache') && pathText.endsWith('.pdf')) {
        if (!cachedPdfExists) throw new Error('ENOENT');
        return { size: 4096, isFile: () => true } as never;
      }

      return { size: 1845494, mtimeMs: 12345, isFile: () => true } as never;
    });
    mockedRename.mockImplementation(async () => {
      cachedPdfExists = true;
    });
    mockedExecFile.mockImplementation((cmd, _args, _options, callback) => {
      if (cmd === 'powershell.exe') {
        cachedPdfExists = true;
      }

      setTimeout(() => callback(null, { stdout: '', stderr: '' }), 1);
      return {} as never;
    });
  });

  it('deduplicates concurrent Office preview conversions and reuses the cached PDF', async () => {
    const [firstPath, secondPath] = await Promise.all([
      getOfficePreviewPdfPath('/tmp/deck.pptx', 'pptx'),
      getOfficePreviewPdfPath('/tmp/deck.pptx', 'pptx'),
    ]);
    const thirdPath = await getOfficePreviewPdfPath('/tmp/deck.pptx', 'pptx');

    expect(firstPath).toBeTruthy();
    expect(secondPath).toBe(firstPath);
    expect(thirdPath).toBe(firstPath);
    expect(mockedRun).toHaveBeenCalledTimes(1);
    expect(mockedRun).toHaveBeenCalledWith(
      '/usr/bin/libreoffice',
      expect.arrayContaining([
        '--headless',
        '--convert-to',
        'pdf',
        expect.stringMatching(/^-env:UserInstallation=file:/),
      ]),
      5 * 60_000
    );
    expect(mockedExecFile).not.toHaveBeenCalled();
  });

  it('prefers Microsoft Word for DOCX files on Windows-mounted paths', async () => {
    const result = await getOfficePreviewPdfPath(
      '/mnt/c/Users/aakhter/Documents/codeman-inline-viewer-test.docx',
      'docx'
    );

    expect(result).toContain('/mnt/c/Users/aakhter/AppData/Local/Temp/codeman-document-preview-cache/');
    expect(mockedExecFile).toHaveBeenCalledWith(
      'powershell.exe',
      expect.arrayContaining(['-NoProfile', '-NonInteractive', '-EncodedCommand']),
      expect.any(Object),
      expect.any(Function)
    );
    const powerShellCall = mockedExecFile.mock.calls.find(([cmd]) => cmd === 'powershell.exe');
    const encodedCommand = powerShellCall?.[1]?.at(-1);
    const decodedCommand = Buffer.from(String(encodedCommand), 'base64').toString('utf16le');
    expect(decodedCommand).toContain('$source = ');
    expect(decodedCommand).toContain('C:\\Users\\aakhter\\AppData\\Local\\Temp\\codeman-document-preview-cache\\');
    expect(decodedCommand).toContain('.docx');
    expect(decodedCommand).toContain('$output = ');
    expect(decodedCommand).toContain('.pdf');
    expect(mockedRun).not.toHaveBeenCalled();
  });

  it('returns no preview when LibreOffice exits 0 but writes no PDF', async () => {
    // The real binary does exactly this: "Error: source file could not be loaded", exit 0.
    mockedReaddir.mockImplementation((async () => ['profile']) as never);
    mockedRun.mockImplementation(async () => ({ stderr: 'Error: source file could not be loaded\n' }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(getOfficePreviewPdfPath('/tmp/broken.pptx', 'pptx')).resolves.toBeNull();
    expect(mockedRename).not.toHaveBeenCalled();
    expect(warn.mock.calls.flat().join(' ')).toContain('source file could not be loaded');
    warn.mockRestore();
  });

  it('spawns nothing when no LibreOffice binary resolves', async () => {
    mockedResolveBin.mockImplementation(async () => null);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(getOfficePreviewPdfPath('/tmp/deck.pptx', 'pptx')).resolves.toBeNull();
    expect(mockedRun).not.toHaveBeenCalled();
    expect(mockedExecFile).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it.each([
    ['a timeout', { stderr: '', timedOut: true, error: 'timed out after 300000 ms' }, 'timed out after 300000 ms'],
    ['a non-zero exit', { stderr: 'Error: boom\n', error: 'exited with code 81' }, 'Error: boom'],
    ['a spawn failure', { stderr: '', error: 'spawn /usr/bin/libreoffice ENOENT' }, 'ENOENT'],
  ])('returns no preview after %s, even with a PDF in the work directory', async (_label, result, said) => {
    // A PDF half written when the timeout hit, or left by a run that then failed, is never served.
    mockedRun.mockImplementation(async () => result);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(getOfficePreviewPdfPath('/tmp/deck.pptx', 'pptx')).resolves.toBeNull();
    expect(mockedRename).not.toHaveBeenCalled();
    expect(warn.mock.calls.flat().join(' ')).toContain(said);
    warn.mockRestore();
  });
});
