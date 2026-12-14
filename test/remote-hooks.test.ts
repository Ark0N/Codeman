/**
 * @fileoverview Pure parts of the remote-SSH hook tunnel (src/remote-hooks.ts and its
 * use in tmux-manager.ts and the wait registry). No ssh is opened.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateHooksConfig } from '../src/hooks-config.js';
import {
  buildRemoteHooksCleanupCommand,
  buildRemoteHooksPingScript,
  buildRemoteHooksPrepareScript,
  buildRemoteShellStdinCommand,
  generateRemoteHooksConfig,
  isForwardableSocketPath,
  parseRemoteHooksVerdict,
  prepareRemoteHooks,
  remoteHookToken,
  setRemoteHooksListening,
} from '../src/remote-hooks.js';
import { buildRemoteKillCommand, buildRemoteLaunchCommand, wantsRemoteHooks } from '../src/tmux-manager.js';
import { hooksAvailableForMode, resolveWaitSignals, sessionHookOptions } from '../src/web/session-wait-registry.js';
import type { SessionRemote } from '../src/types/session.js';

const SESSION_ID = '0a1b2c3d-1111-4222-8333-444455556666';
const remote: SessionRemote = { hostId: 'vm', username: 'dev', host: 'vm.local', remotePath: '/home/dev/proj' };

describe('remote hook token', () => {
  it('is bound to the session and to the instance secret', () => {
    const token = remoteHookToken(SESSION_ID, 'secret-a');
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(token).toBe(remoteHookToken(SESSION_ID, 'secret-a'));
    expect(token).not.toBe(remoteHookToken(SESSION_ID, 'secret-b'));
    expect(token).not.toBe(remoteHookToken('another-session-id', 'secret-a'));
    expect(token).not.toContain('secret-a');
  });
});

describe('remote hooks config', () => {
  const config = generateRemoteHooksConfig(SESSION_ID);

  it('keeps the same events and matchers as the local hooks block', () => {
    const local = generateHooksConfig().hooks as Record<string, Array<{ matcher?: string }>>;
    for (const [event, entries] of Object.entries(config.hooks) as Array<[string, Array<{ matcher?: string }>]>) {
      expect(local[event]).toBeDefined();
      expect(entries.map((e) => e.matcher)).toEqual(local[event].map((e) => e.matcher));
    }
    expect(Object.keys(config.hooks).sort()).toEqual(['Notification', 'Stop', 'UserPromptSubmit']);
  });

  it('keeps the token and the instance secret off the command line', () => {
    const text = JSON.stringify(config);
    expect(text).toContain('-H @');
    expect(text).not.toContain('X-Codeman-Hook-Secret');
    expect(text).not.toContain('CODEMAN_HOOK_SECRET_FILE');
  });
});

describe('forwardable socket paths', () => {
  it('rejects relative, colon and over-long paths', () => {
    expect(isForwardableSocketPath('/home/dev/.x.sock')).toBe(true);
    expect(isForwardableSocketPath('relative.sock')).toBe(false);
    for (const path of ['/home/a:b/x.sock', '/home/%h/x.sock', '/home/${HOME}/x.sock']) {
      expect(isForwardableSocketPath(path)).toBe(false);
    }
    expect(isForwardableSocketPath(`/${'x'.repeat(120)}`)).toBe(false);
  });
});

describe('prepare verdict', () => {
  it('reads the last verdict line past login noise', () => {
    expect(parseRemoteHooksVerdict('Welcome!\ncodeman-hooks:ok /home/dev\n')).toEqual({ ok: true, home: '/home/dev' });
    for (const out of ['', 'codeman-hooks:unhooked', 'codeman-hooks:no-curl', 'codeman-hooks:ok relative']) {
      expect(parseRemoteHooksVerdict(out).ok).toBe(false);
    }
    // The answer ends up in the server log: a hostile host cannot put escapes there.
    const verdict = parseRemoteHooksVerdict('codeman-hooks:\u001b[2Jboo');
    expect(!verdict.ok && verdict.reason).toBe('unexpected answer: ?[2Jboo');
  });
});

// The script is what runs on the remote host, so run it for real against a temp HOME,
// with stub `tmux` and `curl` on PATH.
describe('prepare script', () => {
  let home: string | null = null;

  afterEach(() => {
    if (home) rmSync(home, { recursive: true, force: true });
    home = null;
  });

  function run(tmuxStub: string): string {
    home = mkdtempSync(join(tmpdir(), 'codeman-rh-'));
    mkdirSync(join(home, 'bin'));
    writeFileSync(join(home, 'bin', 'tmux'), `#!/bin/sh\n${tmuxStub}\n`, { mode: 0o755 });
    writeFileSync(join(home, 'bin', 'curl'), '#!/bin/sh\n', { mode: 0o755 });
    const script = buildRemoteHooksPrepareScript({
      sessionId: SESSION_ID,
      token: 'tok-123',
      nonce: 'abcd1234',
      tmuxSocket: 'codeman-remote',
      tmuxSessionName: 'codeman-ssh-0a1b2c3d',
    });
    return execFileSync('/bin/sh', ['-s'], { input: script, env: { HOME: home, PATH: '/usr/bin:/bin' } }).toString();
  }

  it('writes owner-only files when the remote session is not running yet', () => {
    const out = run('exit 1');
    expect(parseRemoteHooksVerdict(out)).toEqual({ ok: true, home });
    const dir = join(home!, '.codeman-remote-hooks', SESSION_ID);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'header')).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, 'header'), 'utf-8')).toBe(
      `X-Codeman-Remote-Session: ${SESSION_ID}\nX-Codeman-Remote-Hook-Token: tok-123\n`
    );
    expect(readFileSync(join(dir, 'sock'), 'utf-8')).toBe(`${home}/.codeman-remote-hooks/s/0a1b2c3d-abcd1234.sock`);
    expect(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf-8'))).toEqual(
      generateRemoteHooksConfig(SESSION_ID)
    );
  });

  it('re-arms a running agent that was started with our settings', () => {
    const out = run(
      `case "$*" in *list-panes*) echo '"claude --settings /x/.codeman-remote-hooks/${SESSION_ID}/settings.json"';; esac`
    );
    expect(parseRemoteHooksVerdict(out).ok).toBe(true);
  });

  it('refuses to arm a running agent that was started without them', () => {
    const out = run(`case "$*" in *list-panes*) echo '"claude --session-id x"';; esac`);
    expect(out.trim()).toBe('codeman-hooks:unhooked');
  });

  it('pings with the written header and the current socket, never a token in the arguments', () => {
    run('exit 1');
    const dir = join(home!, '.codeman-remote-hooks', SESSION_ID);
    writeFileSync(join(home!, 'bin', 'curl'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
    const out = execFileSync('/bin/sh', ['-s'], {
      input: buildRemoteHooksPingScript(SESSION_ID),
      env: { HOME: home!, PATH: `${join(home!, 'bin')}:/usr/bin:/bin` },
    }).toString();
    expect(out).toContain(`--unix-socket\n${readFileSync(join(dir, 'sock'), 'utf-8')}\n`);
    expect(out).toContain(`-H\n@${dir}/header\n`);
    expect(out).not.toContain('tok-123');
  });

  it('refuses an id that could leave the script', () => {
    expect(() =>
      buildRemoteHooksPrepareScript({
        sessionId: "x'; rm -rf ~",
        token: 't',
        nonce: 'n',
        tmuxSocket: 's',
        tmuxSessionName: 'n',
      })
    ).toThrow();
    expect(buildRemoteHooksCleanupCommand('../..')).toBeNull();
  });
});

describe('ssh commands', () => {
  const hooks = {
    remoteSocket: '/home/dev/.codeman-remote-hooks/s/0a1b2c3d-n.sock',
    localSocket: '/Users/me/.codeman/remote-hooks.sock',
    settingsPath: `/home/dev/.codeman-remote-hooks/${SESSION_ID}/settings.json`,
  };

  it('adds the forward and the settings file to the launch only when armed', () => {
    const plain = buildRemoteLaunchCommand({ mode: 'claude', remote, sessionId: SESSION_ID });
    const armed = buildRemoteLaunchCommand({ mode: 'claude', remote, sessionId: SESSION_ID, hooks });
    expect(plain).not.toContain(' -R ');
    expect(plain).not.toContain('--settings');
    expect(armed).toContain(`-o ExitOnForwardFailure=no -R '${hooks.remoteSocket}:${hooks.localSocket}'`);
    expect(armed.match(/--settings/g)).toHaveLength(2); // both arms of `--session-id || --resume`
    expect(armed).toContain(`${SESSION_ID}/settings.json`);
  });

  it('pipes the prepare script over stdin through the shared connection args', () => {
    const cmd = buildRemoteShellStdinCommand({ ...remote, port: 2222, jumpHost: 'bastion' });
    expect(cmd).toBe("exec ssh -o BatchMode=yes -o ConnectTimeout=10 -p 2222 -J 'bastion' dev@vm.local '/bin/sh -s'");
  });

  it('removes the hook files with the kill only when asked', () => {
    expect(buildRemoteKillCommand({ remote, sessionId: SESSION_ID })).not.toContain('codeman-remote-hooks');
    expect(buildRemoteKillCommand({ remote, sessionId: SESSION_ID, removeHooks: true })).toContain(
      `.codeman-remote-hooks/${SESSION_ID}`
    );
  });

  it('arms only an owned claude running the stock command', () => {
    expect(wantsRemoteHooks('claude', remote)).toBe(true);
    expect(wantsRemoteHooks('shell', remote)).toBe(false);
    expect(wantsRemoteHooks('claude', { ...remote, owned: false })).toBe(false);
    expect(wantsRemoteHooks('claude', { ...remote, commands: { claude: 'my-claude' } })).toBe(false);
  });

  it('never opens ssh under test', async () => {
    setRemoteHooksListening('/tmp/x.sock');
    try {
      const result = await prepareRemoteHooks({
        remote,
        sessionId: SESSION_ID,
        tmuxSocket: 'codeman-remote',
        tmuxSessionName: 'codeman-ssh-0a1b2c3d',
      });
      expect(result).toEqual({ reason: 'remote ssh is disabled under test' });
    } finally {
      setRemoteHooksListening(null);
    }
  });
});

describe('hook capability of a remote session', () => {
  it('has stop and blocked only when armed', () => {
    const unarmed = sessionHookOptions({ remote });
    const armed = sessionHookOptions({ remote, remoteHooksArmed: true });
    expect(hooksAvailableForMode('claude', unarmed)).toBe(false);
    expect(hooksAvailableForMode('claude', armed)).toBe(true);
    expect(hooksAvailableForMode('claude', sessionHookOptions({}))).toBe(true);
  });

  it('says why an explicit stop is refused', () => {
    const { error } = resolveWaitSignals('stop', { mode: 'claude', ...sessionHookOptions({ remote }) });
    expect(error).toContain('remote session');
    expect(resolveWaitSignals(undefined, { mode: 'claude', ...sessionHookOptions({ remote }) }).error).toBeNull();
  });
});
