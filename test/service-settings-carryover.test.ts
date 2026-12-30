/**
 * Re-running `codeman service install` keeps the settings an existing
 * unit or LaunchAgent holds that the command does not decide itself.
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: vi.fn(() => ''),
}));
vi.mock('../src/daemon-control.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/daemon-control.js')>()),
  probeServer: vi.fn(),
  readLivePid: vi.fn(),
}));
vi.mock('../src/server-lock.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/server-lock.js')>()),
  findServerLockHolder: vi.fn(),
}));

import { probeServer, readLivePid } from '../src/daemon-control.js';
import { findServerLockHolder } from '../src/server-lock.js';
import { installService, unitPathFor } from '../src/service-installer.js';
import {
  backupServiceFile,
  readKeptLaunchdSettings,
  readKeptSystemdSettings,
  SERVICE_BACKUP_MAX,
} from '../src/service-settings-carryover.js';

const none = new Set<string>();
const systemdLines = (text: string, decided: ReadonlySet<string> = none) =>
  readKeptSystemdSettings(text, decided).lines;

describe('readKeptSystemdSettings', () => {
  it('keeps variables the command does not decide, and drops the ones it does', () => {
    const unit = '[Service]\nEnvironment=PATH=/old CODEMAN_USERNAME=me\nEnvironment="CODEMAN_PASSWORD=a b"\n';
    const kept = readKeptSystemdSettings(unit, new Set(['PATH']));
    expect(kept.lines).toEqual(['Environment="CODEMAN_USERNAME=me"', 'Environment="CODEMAN_PASSWORD=a b"']);
    expect(kept.names).toEqual(['CODEMAN_USERNAME', 'CODEMAN_PASSWORD']);
    expect(kept.hasPassword).toBe(true);
  });

  it('keeps escapes and specifiers as written, and quotes a bare double quote', () => {
    expect(
      systemdLines(String.raw`[Service]
Environment="A=x\"y\\z\x20%h" 'B=say "hi"'`)
    ).toEqual([String.raw`Environment="A=x\"y\\z\x20%h"`, String.raw`Environment="B=say \"hi\""`]);
  });

  it('follows systemd: the last assignment wins and an empty Environment= resets', () => {
    expect(systemdLines('[Service]\nEnvironment=A=1\nEnvironment=\nEnvironment=B=1\nEnvironment=B=2\n')).toEqual([
      'Environment="B=2"',
    ]);
  });

  it('ignores a word whose quote never closes and a name that is not a variable', () => {
    expect(systemdLines('[Service]\nEnvironment="A=1\nEnvironment=1B=2 =3 plain\n')).toEqual([]);
  });

  it('joins continued lines, skipping comments inside them, and handles CRLF', () => {
    expect(systemdLines('[Service]\r\nEnvironment=A=1 \\\r\n# note\r\n  B=2\r\n')).toEqual([
      'Environment="A=1"',
      'Environment="B=2"',
    ]);
  });

  it('keeps extra [Service] directives and none from other sections or its own list', () => {
    const unit = `[Unit]
After=foo.target
Environment=NOPE=1
[Service]
Type=simple
ExecStart=/old
KillMode=process
LimitNOFILE=1
# EnvironmentFile=/commented
EnvironmentFile=-%h/.codeman/.env
TimeoutStopSec = 5
garbage
[Install]
WantedBy=default.target
`;
    const kept = readKeptSystemdSettings(unit, none);
    expect(kept.lines).toEqual(['EnvironmentFile=-%h/.codeman/.env', 'TimeoutStopSec = 5']);
    expect(kept.names).toEqual(['EnvironmentFile', 'TimeoutStopSec']);
  });

  it('does not count an empty password as one', () => {
    expect(readKeptSystemdSettings('[Service]\nEnvironment=CODEMAN_PASSWORD=\n', none).hasPassword).toBe(false);
  });
});

describe('readKeptLaunchdSettings', () => {
  const plist = (body: string) =>
    `<plist><dict><key>EnvironmentVariables</key>\n<dict>${body}</dict><key>Label</key><string>x</string></dict></plist>`;

  it('keeps other variables still XML-escaped and skips commented-out ones', () => {
    const kept = readKeptLaunchdSettings(
      plist(
        '<key>PATH</key><string>/old</string><!-- <key>GONE</key><string>1</string> -->' +
          '<key>CODEMAN_PASSWORD</key>\n <string>a&amp;b\tc</string><key>EMPTY</key><string/>'
      ),
      new Set(['PATH'])
    );
    expect(kept.lines).toEqual([
      '    <key>CODEMAN_PASSWORD</key>\n    <string>a&amp;b\tc</string>',
      '    <key>EMPTY</key>\n    <string></string>',
    ]);
    expect(kept.hasPassword).toBe(true);
  });

  it('keeps nothing when there is no EnvironmentVariables dict', () => {
    expect(readKeptLaunchdSettings('<plist><dict/></plist>', none).lines).toEqual([]);
  });
});

describe('backupServiceFile', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'svc-backup-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('makes private copies and keeps only the newest ones of that file', () => {
    const backups = join(dir, 'service-backup');
    const source = join(dir, 'codeman-web.service');
    backupServiceFile(source, Buffer.from('other'), backups);
    writeFileSync(join(backups, 'someone-else.txt'), 'x');
    for (let i = 0; i < SERVICE_BACKUP_MAX + 3; i++) {
      backupServiceFile(source, Buffer.from(`v${i}`), backups, new Date(2026, 0, 1, 0, 0, i >> 1));
    }
    // Not text in any encoding: a copy that was decoded and written again would differ.
    const bytes = Buffer.from([0x62, 0xff, 0xfe, 0x00, 0xc3, 0x28]);
    expect(readFileSync(backupServiceFile(source, bytes, backups, new Date(2027, 0, 1)))).toEqual(bytes);
    const names = readdirSync(backups)
      .filter((n) => n.startsWith('codeman-web.service.'))
      .sort();
    expect(names).toHaveLength(SERVICE_BACKUP_MAX);
    expect(existsSync(join(backups, 'someone-else.txt'))).toBe(true);
    expect(statSync(backups).mode & 0o777).toBe(0o700);
    expect(statSync(join(backups, names[0])).mode & 0o777).toBe(0o600);
  });
});

describe.each(['linux', 'darwin'] as const)('installService over an existing service (%s)', (platform) => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const launch = { host: '127.0.0.1', port: 3999, https: false };
  const kind = platform === 'linux' ? 'systemd' : 'launchd';
  const env = (key: string, value: string) =>
    kind === 'systemd' ? `Environment="${key}=${value}"` : `<key>${key}</key>\n    <string>${value}</string>`;
  // Free before the install, answering after it.
  const nothingRunning = () =>
    vi.mocked(probeServer).mockReset().mockResolvedValueOnce({ up: false }).mockResolvedValue({ up: true });
  let unitPath: string;
  let backups: string;

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { ...original, value: platform });
    unitPath = unitPathFor(kind);
    backups = join(homedir(), '.codeman', 'service-backup');
    mkdirSync(dirname(unitPath), { recursive: true });
    vi.mocked(execFileSync).mockReset().mockReturnValue('');
    vi.mocked(readLivePid).mockReset().mockReturnValue(null);
    vi.mocked(findServerLockHolder).mockReset().mockResolvedValue(null);
    nothingRunning();
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', original);
    delete process.env.CODEMAN_PASSWORD;
    rmSync(unitPath, { force: true, recursive: true });
    rmSync(backups, { force: true, recursive: true });
  });

  const oldFile = () => {
    const vars = [
      env('PATH', '/old'),
      env('CODEMAN_HOST', '0.0.0.0'),
      env('CODEMAN_PASSWORD', 'old-secret'),
      env('CODEMAN_ALLOWED_HOSTS', 'example.test'),
      env('CODEMAN_BASE_URL', '/old-base'),
    ].join('\n');
    return kind === 'systemd'
      ? `[Service]\n${vars}\nTimeoutStopSec=5\n`
      : `<plist><dict><key>EnvironmentVariables</key><dict>${vars}</dict></dict></plist>`;
  };

  it('keeps the password and other settings, once, and backs the old file up', async () => {
    writeFileSync(unitPath, oldFile(), { mode: 0o644 });
    process.env.CODEMAN_PASSWORD = 'shell-secret';
    const result = await installService(launch);
    expect(result.ok).toBe(true);
    const text = readFileSync(unitPath, 'utf-8');
    expect(text).toContain(env('CODEMAN_PASSWORD', 'old-secret'));
    expect(text).toContain(env('CODEMAN_ALLOWED_HOSTS', 'example.test'));
    expect(text).toContain(env('CODEMAN_BASE_URL', '/old-base'));
    expect(text).not.toContain('shell-secret');
    expect(text).not.toContain('CODEMAN_HOST');
    expect(text).not.toContain('"PATH=/old"');
    expect(text).not.toContain('<string>/old</string>');
    if (kind === 'systemd') expect(text.split('[Install]')[0]).toContain('TimeoutStopSec=5');
    expect(statSync(unitPath).mode & 0o777).toBe(0o600);
    expect(result.keptSettings).toContain('CODEMAN_PASSWORD');
    const [copy] = readdirSync(backups);
    expect(result.backupPath).toBe(join(backups, copy));
    expect(readFileSync(join(backups, copy), 'utf-8')).toBe(oldFile());

    // A second run keeps the same settings instead of doubling or losing them.
    nothingRunning();
    expect((await installService(launch)).ok).toBe(true);
    expect(readFileSync(unitPath, 'utf-8')).toBe(text);
  });

  // Two servers on one data dir attach to each other's live sessions.
  it.each([
    ['the service itself, on any port', kind === 'systemd' ? 'systemctl --user stop' : 'launchctl bootout'],
    ['a detached server', 'codeman web --stop'],
    ['something at the requested address', 'http://127.0.0.1:3999'],
    ['a foreground server on another port', 'pid 77, http://127.0.0.1:4111'],
  ])('refuses and changes nothing while %s is running', async (what, hint) => {
    writeFileSync(unitPath, oldFile());
    if (what.startsWith('the service')) {
      vi.mocked(execFileSync).mockReturnValue(kind === 'systemd' ? 'active\n' : '{\n\t"PID" = 4242;\n};');
    } else if (what.startsWith('a detached')) {
      vi.mocked(readLivePid).mockReturnValue(4242);
    } else if (what.startsWith('a foreground')) {
      vi.mocked(findServerLockHolder).mockResolvedValue({ holder: { pid: 77, url: 'http://127.0.0.1:4111' } });
    } else {
      vi.mocked(probeServer).mockReset().mockResolvedValue({ up: true });
    }
    const result = await installService(launch);
    expect(result.ok).toBe(false);
    expect(result.message).toContain(hint);
    expect(result.message).not.toContain('uninstall');
    expect(readFileSync(unitPath, 'utf-8')).toBe(oldFile());
    expect(existsSync(backups)).toBe(false);
    const calls = vi.mocked(execFileSync).mock.calls.map(([cmd, args]) => [cmd, ...(args as string[])].join(' '));
    expect(calls.filter((c) => !/ is-active | list /.test(c))).toEqual([]);
  });

  it('still repairs a service that is loaded but not running', async () => {
    writeFileSync(unitPath, oldFile());
    vi.mocked(execFileSync).mockReturnValue(kind === 'systemd' ? 'activating' : '{\n\t"LastExitStatus" = 256;\n};');
    expect((await installService(launch)).ok).toBe(true);
  });

  it('lets --base-url replace the old sub-path', async () => {
    writeFileSync(unitPath, oldFile());
    await installService({ ...launch, basePath: '/new-base' });
    expect(readFileSync(unitPath, 'utf-8')).not.toContain('/old-base');
  });

  it('lets an explicit --base-url / drop the old sub-path', async () => {
    writeFileSync(unitPath, oldFile());
    await installService({ ...launch, basePath: '', basePathExplicit: true });
    const text = readFileSync(unitPath, 'utf-8');
    expect(text).not.toContain('/old-base');
    expect(text).toContain('--base-url');
  });

  // Its settings cannot be read, so rewriting it would lose them, the password included.
  it('refuses a binary plist before the backup and before any write', async () => {
    const binary = Buffer.concat([Buffer.from('bplist00'), Buffer.from([0xd1, 0x01, 0xff, 0xfe, 0x00, 0x80])]);
    writeFileSync(unitPath, binary);
    const result = await installService(launch);
    expect(result.ok).toBe(false);
    expect(result.message).toContain(`plutil -convert xml1 "${unitPath}"`);
    expect(readFileSync(unitPath)).toEqual(binary);
    expect(existsSync(backups)).toBe(false);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it('still reports the backup, the warnings and what was kept when the service does not load', async () => {
    writeFileSync(unitPath, oldFile());
    vi.mocked(execFileSync).mockImplementation((_cmd, args) => {
      if (/enable|bootstrap|^load/.test((args as string[]).join(' '))) throw new Error('refused to load');
      return '';
    });
    const result = await installService(launch);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('refused to load');
    expect(readFileSync(result.backupPath!, 'utf-8')).toBe(oldFile());
    expect(result.keptSettings).toContain('CODEMAN_PASSWORD');
    expect(result.warnings).toEqual([]);
  });

  it('never copies the shell password in, and makes no backup on a first install', async () => {
    process.env.CODEMAN_PASSWORD = 'shell-secret';
    const result = await installService(launch);
    expect(readFileSync(unitPath, 'utf-8')).not.toContain('CODEMAN_PASSWORD');
    expect(result.keptSettings).toEqual([]);
    expect(existsSync(backups)).toBe(false);
  });

  it('changes nothing when the old file cannot be read', async () => {
    mkdirSync(unitPath); // readFileSync fails with EISDIR, also for root
    const result = await installService(launch);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('could not read');
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it('still installs, with a warning, when the backup fails', async () => {
    writeFileSync(unitPath, oldFile());
    mkdirSync(dirname(backups), { recursive: true });
    writeFileSync(backups, 'in the way');
    chmodSync(backups, 0o600);
    const result = await installService(launch);
    expect(result.ok).toBe(true);
    expect(result.warnings?.join()).toContain('could not back up');
  });
});
