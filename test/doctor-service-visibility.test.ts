/**
 * `codeman doctor` tells "installed, but the Codeman service cannot find it" apart
 * from "not installed", judged by the SERVICE's PATH rather than doctor's own shell.
 * Everything runs through injected hosts: no real files, processes or login shells.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { dependencyRegistry } from '../src/config/dependency-registry.js';
import type { ToolDependency } from '../src/config/dependency-registry.js';
import type { CliResolverHost } from '../src/utils/cli-executable-resolver.js';
import { checkTool, createRealHost, type ProbeHost } from '../src/utils/dependency-checker.js';
import { renderJson, renderTable } from '../src/utils/dependency-report.js';
import {
  createServiceCliHost,
  LOGIN_SHELL_BUDGET_MS,
  readServiceEnv,
  type ServiceEnvIo,
} from '../src/utils/service-cli-host.js';

const NVM_BIN = '/home/u/.nvm/versions/node/v24.13.1/bin';
const CODEX = `${NVM_BIN}/codex`;

const codexTool: ToolDependency = {
  id: 'codex',
  label: 'Codex CLI',
  category: 'core',
  required: false,
  usedBy: ['Codex sessions'],
  resolvers: [
    {
      match: ['linux'],
      resolver: { kind: 'path', bins: ['codex'], searchDirs: ['/home/u/.local/bin'], launchedByServer: true },
    },
  ],
  installHint: { linux: 'npm install -g @openai/codex' },
};

function serviceHost(files: string[], over: Partial<CliResolverHost> = {}): CliResolverHost {
  return {
    processPath: '/usr/bin',
    shellPath: '/bin/bash',
    shellArgs: [],
    findOnProcessPath: (bin) => (files.includes(`/usr/bin/${bin}`) ? `/usr/bin/${bin}` : null),
    findInLoginShell: () => null,
    exists: (path) => files.includes(path),
    ...over,
  };
}

/** A machine holding `files`; `shell` is what `which` answers in doctor's own shell. */
function host(files: string[], service: CliResolverHost | null, shell: string | null = null): ProbeHost {
  return {
    environment: 'linux',
    which: () => shell,
    fileExists: () => false,
    isExecutableFile: (path) => files.includes(path),
    runVersion: (path) => (files.includes(path) ? 'codex-cli 0.179.0' : null),
    windowsProgramRoots: () => [],
    windowsFileVersion: () => null,
    nodeVersionBinDirs: () => [NVM_BIN],
    service: () => service,
  };
}

describe('checkTool judged by what the service can find', () => {
  const unreachable = {
    status: 'error',
    path: CODEX,
    version: '0.179.0',
    reason: `installed at ${CODEX}, but the Codeman service cannot find it there`,
    installHint: `link it into /home/u/.local/bin (ln -s '${CODEX}' '/home/u/.local/bin/codex'), or install it under the default Node version`,
  };

  it('reports a CLI under a non-default Node version that the service cannot find', () => {
    expect(checkTool(codexTool, host([CODEX], serviceHost([CODEX])))).toMatchObject(unreachable);
  });

  it('still reports it when doctor runs in a shell that has it on the PATH', () => {
    expect(checkTool(codexTool, host([CODEX], serviceHost([CODEX]), CODEX))).toMatchObject(unreachable);
  });

  it('suggests only the link for a CLI outside a Node version folder', () => {
    const path = '/home/u/my tools/codex';
    const result = checkTool(codexTool, host([path], serviceHost([path]), path));
    expect(result.installHint).toBe(`link it into /home/u/.local/bin (ln -s '${path}' '/home/u/.local/bin/codex')`);
  });

  it('names a link folder that the lookup of this CLI covers', () => {
    const hintFor = (searchDirs: string[], processPath: string) => {
      const spec = codexTool.resolvers[0];
      const tool = { ...codexTool, resolvers: [{ ...spec, resolver: { ...spec.resolver, searchDirs } }] };
      return checkTool(tool as ToolDependency, host([CODEX], serviceHost([CODEX], { processPath }))).installHint;
    };
    const local = join(homedir(), '.local/bin');
    const own = join(homedir(), 'tools/bin');
    expect(hintFor(['/opt/x/bin', own, local], '/usr/bin')).toContain(`link it into ${local} (`);
    expect(hintFor(['/opt/x/bin'], `/usr/bin:${local}`)).toContain(`link it into ${local} (`);
    // A custom clis.json entry that searches neither: linking into ~/.local/bin would change nothing.
    expect(hintFor(['/opt/x/bin', own], '/usr/bin')).toContain(`link it into ${own} (ln -s '${CODEX}' '${own}/codex')`);
    expect(hintFor(['relative/bin', '/opt/x/bin'], '/usr/bin')).toContain('link it into /opt/x/bin (');
    expect(hintFor([], '')).toContain(`add ${NVM_BIN} to the PATH of the Codeman service`);
  });

  it('is ok when the login shell of the service finds it', () => {
    const service = serviceHost([CODEX], { findInLoginShell: () => CODEX });
    expect(checkTool(codexTool, host([CODEX], service))).toMatchObject({ status: 'ok', path: CODEX });
  });

  it('is ok when the same CLI is on both PATHs', () => {
    const path = '/usr/bin/codex';
    expect(checkTool(codexTool, host([path], serviceHost([path]), path))).toMatchObject({ status: 'ok', path });
  });

  it('is ok, at the path the service uses, when only the service PATH has it', () => {
    const files = ['/usr/bin/codex'];
    expect(checkTool(codexTool, host(files, serviceHost(files)))).toMatchObject({
      status: 'ok',
      path: '/usr/bin/codex',
    });
  });

  it('is ok through a link in a search dir, without asking the login shell', () => {
    const files = [CODEX, '/home/u/.local/bin/codex'];
    const findInLoginShell = vi.fn(() => null);
    const result = checkTool(codexTool, host(files, serviceHost(files, { findInLoginShell })));
    expect(result).toMatchObject({ status: 'ok', path: '/home/u/.local/bin/codex' });
    expect(findInLoginShell).not.toHaveBeenCalled();
  });

  it('stays missing, without asking the login shell, when it is installed nowhere', () => {
    const findInLoginShell = vi.fn(() => null);
    const result = checkTool(codexTool, host([], serviceHost([], { findInLoginShell })));
    expect(result).toMatchObject({ status: 'missing', installHint: 'npm install -g @openai/codex' });
    expect(findInLoginShell).not.toHaveBeenCalled();
  });

  it('claims no problem when the service or its login shell is unknown', () => {
    expect(checkTool(codexTool, host([CODEX], null)).status).toBe('missing');
    expect(checkTool(codexTool, host([CODEX], null, CODEX)).status).toBe('ok');
    const failing = serviceHost([CODEX], {
      findInLoginShell: () => {
        throw new Error('timed out');
      },
    });
    expect(checkTool(codexTool, host([CODEX], failing, CODEX)).status).toBe('ok');
    expect(checkTool(codexTool, host([CODEX], failing)).status).toBe('missing');
  });

  it('does not accept a different program of the same name as the one the service finds', () => {
    const spec = codexTool.resolvers[0];
    const strict = {
      ...codexTool,
      resolvers: [
        { ...spec, resolver: { ...spec.resolver, versionRegex: /codex-cli (\S+)/, requireVersionMatch: true } },
      ],
    } as ToolDependency;
    const files = [CODEX, '/usr/bin/codex'];
    const h = host(files, serviceHost(files), CODEX);
    h.runVersion = (path) => (path === CODEX ? 'codex-cli 0.179.0' : 'something else 9');
    expect(checkTool(strict, h)).toMatchObject({ status: 'error', path: CODEX });
  });

  it('is asked for every CLI row and for nothing else', () => {
    const flagged = dependencyRegistry()
      .filter((t) => t.resolvers.some((r) => r.resolver.kind === 'path' && r.resolver.launchedByServer))
      .map((t) => t.id);
    expect(flagged).toEqual(expect.arrayContaining(['claude', 'codex', 'gemini', 'dsh']));
    expect(flagged).not.toEqual(expect.arrayContaining(['node']));
    expect(flagged).not.toEqual(expect.arrayContaining(['tmux']));
  });

  it('reads differently from "not found" in the table and in JSON', () => {
    const result = checkTool(codexTool, host([CODEX], serviceHost([CODEX])));
    const table = renderTable([result], 'linux');
    expect(table).toContain(`Codex CLI 0.179.0 (not usable)  ${CODEX}`);
    expect(table).toContain(`problem: ${unreachable.reason}`);
    expect(table).toContain(`install: ${unreachable.installHint}`);
    expect(table).not.toContain('not found');
    expect(renderJson([result], 'linux')).toMatchObject({ summary: { optionalMissing: 0, exitCode: 0 } });
  });
});

describe('readServiceEnv', () => {
  const io = (over: Partial<ServiceEnvIo>): ServiceEnvIo => ({
    platform: 'linux',
    mainPid: () => '4242\n',
    readFile: () => 'PATH=/usr/bin:/bin\0HOME=/home/u\0EMPTY=\0EQ=a=b\0',
    exeOf: () => '/usr/bin/node',
    ownEnv: {},
    ...over,
  });
  const throws = (): never => {
    throw new Error('no');
  };

  it('reads the environment of the running systemd service', () => {
    const readFile = vi.fn(io({}).readFile);
    expect(readServiceEnv(io({ readFile }))).toEqual({ PATH: '/usr/bin:/bin', HOME: '/home/u', EMPTY: '', EQ: 'a=b' });
    expect(readFile).toHaveBeenCalledWith('/proc/4242/environ');
  });

  it.each([
    ['systemctl fails', { mainPid: throws }],
    ['the service is not running', { mainPid: () => '0\n' }],
    ['its environment cannot be read', { readFile: throws }],
    ['it has no PATH', { readFile: () => 'HOME=/home/u\0' }],
    ['the main process is a wrapper, not node', { exeOf: () => '/usr/bin/node-wrapper' }],
    ['the platform has no supervisor', { platform: 'win32' as const }],
  ])('is unknown when %s', (_why, over) => {
    expect(readServiceEnv(io(over))).toBeNull();
  });

  const plist = (body: string) => `<plist version="1.0"><dict><key>Label</key><string>x</string>${body}</dict></plist>`;
  const ownEnv = { HOME: '/Users/u', SHELL: '/bin/zsh', PATH: '/interactive', NVM_BIN: '/interactive/nvm' };

  it('reads the LaunchAgent on macOS, stripping XML comments and decoding entities once', () => {
    const body = `
      <!-- <key>EnvironmentVariables</key><dict><key>PATH</key><string>/stale</string></dict> -->
      <key>EnvironmentVariables</key><!-- current settings --><dict>
        <key>PATH</key><string>/opt/a&amp;b:/usr/bin</string>
        <key>EXAMPLE</key><string>&lt;x&gt;&quot;&apos;&amp;lt;</string>
        <key>EMPTY</key><string />
        <!-- <key>PATH</key><string>/ignored</string> -->
      </dict>`;
    expect(readServiceEnv(io({ platform: 'darwin', readFile: () => plist(body), ownEnv }))).toEqual({
      HOME: '/Users/u',
      SHELL: '/bin/zsh',
      PATH: '/opt/a&b:/usr/bin',
      EXAMPLE: '<x>"\'&lt;',
      EMPTY: '',
    });
  });

  it('uses the launchd default PATH when the LaunchAgent sets none', () => {
    expect(readServiceEnv(io({ platform: 'darwin', readFile: () => plist(''), ownEnv }))?.PATH).toBe(
      '/usr/bin:/bin:/usr/sbin:/sbin'
    );
  });

  it('is unknown on macOS without a readable XML LaunchAgent', () => {
    expect(readServiceEnv(io({ platform: 'darwin', readFile: throws }))).toBeNull();
    expect(readServiceEnv(io({ platform: 'darwin', readFile: () => 'unrecognized format' }))).toBeNull();
  });

  it('refuses a binary plist even when it contains XML-looking text', () => {
    expect(readServiceEnv(io({ platform: 'darwin', readFile: () => `bplist00\0${plist('')}` }))).toBeNull();
  });

  it('lists the Node versions newest first, compared as numbers', () => {
    const versions = join(homedir(), '.nvm/versions/node');
    try {
      for (const v of ['v9.11.2', 'v24.2.0', 'v24.13.1', 'v18.0.0']) mkdirSync(join(versions, v), { recursive: true });
      const dirs = createRealHost().nodeVersionBinDirs?.() ?? [];
      expect(dirs.filter((dir) => dir.startsWith(versions))).toEqual(
        ['v24.13.1', 'v24.2.0', 'v18.0.0', 'v9.11.2'].map((v) => join(versions, v, 'bin'))
      );
    } finally {
      rmSync(versions, { recursive: true, force: true });
    }
  });

  it('is inert under vitest in the real host', () => {
    expect(createRealHost().service?.()).toBeNull();
  });
});

describe('createServiceCliHost', () => {
  const env = { PATH: '/svc/bin', SHELL: '/bin/sh', HOME: '/home/u' };

  it('searches the service PATH and runs the login shell in the service environment', () => {
    const runCommand = vi.fn(() => `__CODEMAN_CLI_RESOLVE_BEGIN__\n${CODEX}\n__CODEMAN_CLI_RESOLVE_END__\n`);
    const service = createServiceCliHost(env, {
      runCommand,
      isExecutableFile: (p) => p === '/svc/bin/a' || p === CODEX,
    });
    expect(service.findOnProcessPath('a')).toBe('/svc/bin/a');
    expect(service.findInLoginShell('codex')).toBe(CODEX);
    // `detached`: with a terminal, an interactive shell takes over doctor's own.
    expect(runCommand).toHaveBeenCalledWith(
      '/bin/sh',
      expect.any(Array),
      expect.objectContaining({ env, cwd: '/home/u', detached: true })
    );
  });

  it('gives all login shell lookups of one run a single time budget', () => {
    let clock = 0;
    const timeouts: number[] = [];
    const runCommand = vi.fn((_file: string, _args: string[], options: { timeout: number }) => {
      timeouts.push(options.timeout);
      clock += LOGIN_SHELL_BUDGET_MS * 0.4; // a slow profile that succeeds
      return '';
    });
    const service = createServiceCliHost(env, { runCommand, isExecutableFile: () => false, now: () => clock });
    for (const bin of ['a', 'b', 'c']) expect(service.findInLoginShell(bin)).toBeNull();
    // Used up: unknown from here on, without starting another shell.
    expect(() => service.findInLoginShell('d')).toThrow();
    expect(() => service.findInLoginShell('e')).toThrow();
    expect(timeouts).toEqual([1, 0.6, 0.2].map((part) => Math.ceil(LOGIN_SHELL_BUDGET_MS * part)));
  });

  it('throws, and does not try again, once the login shell has failed', () => {
    const runCommand = vi.fn(() => {
      throw new Error('ETIMEDOUT');
    });
    const service = createServiceCliHost(env, { runCommand, isExecutableFile: () => false });
    expect(() => service.findInLoginShell('codex')).toThrow();
    expect(() => service.findInLoginShell('gemini')).toThrow();
    expect(runCommand).toHaveBeenCalledTimes(1);
  });
});
