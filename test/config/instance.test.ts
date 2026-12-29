/**
 * Per-instance isolation (src/config/instance.ts): the data dir + tmux socket
 * derive from CODEMAN_INSTANCE, defaulting to the production layout so the
 * feature branch is safe to merge to master.
 *
 * instance.ts reads env at module load, so each case re-imports it via
 * vi.resetModules() under a controlled env. node:fs mkdirSync is mocked so
 * getDataDir() never creates real directories on the test machine.
 *
 * Port: N/A (no server).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { homedir } from 'node:os';
import { join } from 'node:path';

vi.mock('node:fs', async (orig) => {
  const actual = await orig<typeof import('node:fs')>();
  return { ...actual, mkdirSync: vi.fn() };
});

const ENV_KEYS = [
  'CODEMAN_INSTANCE',
  'CODEMAN_DATA_DIR',
  'CODEMAN_TMUX_SOCKET',
  'CODEMAN_MUX',
  'CODEMAN_HOOK_SECRET_FILE',
  'TMUX',
] as const;
const ORIG: Record<string, string | undefined> = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

async function load(env: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}) {
  vi.resetModules();
  for (const k of ENV_KEYS) {
    const v = env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return import('../../src/config/instance.js');
}

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (ORIG[k] === undefined) delete process.env[k];
    else process.env[k] = ORIG[k];
  }
  vi.resetModules();
});

describe('config/instance', () => {
  it('defaults to the production layout when CODEMAN_INSTANCE is unset', async () => {
    const m = await load({ CODEMAN_INSTANCE: undefined, CODEMAN_DATA_DIR: undefined });
    expect(m.CODEMAN_INSTANCE).toBe('');
    expect(m.DEFAULT_TMUX_SOCKET).toBe('codeman');
    expect(m.getDataDir()).toBe(join(homedir(), '.codeman'));
    expect(m.dataPath('state.json')).toBe(join(homedir(), '.codeman', 'state.json'));
  });

  it('treats an explicitly-empty CODEMAN_INSTANCE as the production layout', async () => {
    const m = await load({ CODEMAN_INSTANCE: '', CODEMAN_DATA_DIR: undefined });
    expect(m.CODEMAN_INSTANCE).toBe('');
    expect(m.DEFAULT_TMUX_SOCKET).toBe('codeman');
    expect(m.getDataDir()).toBe(join(homedir(), '.codeman'));
  });

  it('scopes BOTH the data dir and the tmux socket for a named instance', async () => {
    const m = await load({ CODEMAN_INSTANCE: 'beta', CODEMAN_DATA_DIR: undefined });
    expect(m.CODEMAN_INSTANCE).toBe('beta');
    expect(m.DEFAULT_TMUX_SOCKET).toBe('codeman-beta');
    expect(m.getDataDir()).toBe(join(homedir(), '.codeman-beta'));
    expect(m.dataPath('mux-sessions.json')).toBe(join(homedir(), '.codeman-beta', 'mux-sessions.json'));
  });

  it('supports an arbitrary instance name', async () => {
    const m = await load({ CODEMAN_INSTANCE: 'foo', CODEMAN_DATA_DIR: undefined });
    expect(m.DEFAULT_TMUX_SOCKET).toBe('codeman-foo');
    expect(m.getDataDir()).toBe(join(homedir(), '.codeman-foo'));
  });

  it('CODEMAN_DATA_DIR overrides the derived data dir (socket still instance-scoped)', async () => {
    const m = await load({ CODEMAN_INSTANCE: 'beta', CODEMAN_DATA_DIR: '/tmp/codeman-test-xyz' });
    expect(m.getDataDir()).toBe('/tmp/codeman-test-xyz');
    expect(m.dataPath('a', 'b')).toBe(join('/tmp/codeman-test-xyz', 'a', 'b'));
    // Socket is derived from the instance name, not the data dir override.
    expect(m.DEFAULT_TMUX_SOCKET).toBe('codeman-beta');
  });
});

describe('resolveTmuxSocketName', () => {
  it('is the instance socket when no override is set', async () => {
    const m = await load({ CODEMAN_INSTANCE: 'beta', CODEMAN_TMUX_SOCKET: undefined });
    expect(m.resolveTmuxSocketName()).toBe('codeman-beta');
  });

  it('honours a safe CODEMAN_TMUX_SOCKET override', async () => {
    const m = await load({ CODEMAN_INSTANCE: undefined, CODEMAN_TMUX_SOCKET: 'codeman-test.1' });
    expect(m.resolveTmuxSocketName()).toBe('codeman-test.1');
  });

  it('ignores an override that could not be passed to `tmux -L` safely', async () => {
    // A socket name reaches a command line, so anything outside the pattern
    // falls back to the instance default rather than being escaped.
    const m = await load({ CODEMAN_INSTANCE: undefined, CODEMAN_TMUX_SOCKET: 'bad; rm -rf /' });
    expect(m.resolveTmuxSocketName()).toBe('codeman');
  });
});

// Every managed pane exports CODEMAN_TMUX_SOCKET, so a server started inside one
// inherits the socket of the server that owns the pane.
describe('a process started inside a managed pane of another Codeman', () => {
  const prodPane = {
    CODEMAN_MUX: '1',
    CODEMAN_TMUX_SOCKET: 'codeman',
    CODEMAN_HOOK_SECRET_FILE: join(homedir(), '.codeman', 'hook-secret'),
    TMUX: '/tmp/tmux-1000/codeman,123,0',
  };

  it('gives a named instance its own socket, not the inherited one', async () => {
    const m = await load({ ...prodPane, CODEMAN_INSTANCE: 'beta' });
    expect(m.resolveTmuxSocketName()).toBe('codeman-beta');
    expect(m.foreignSocketRefusal()).toBeNull();
  });

  it('does so with TMUX removed from the environment too', async () => {
    const m = await load({ ...prodPane, TMUX: undefined, CODEMAN_INSTANCE: 'beta' });
    expect(m.resolveTmuxSocketName()).toBe('codeman-beta');
  });

  it('recognises a pane whose server runs on a migrated or renamed socket', async () => {
    const pane = { ...prodPane, CODEMAN_TMUX_SOCKET: 'codeman-v38', TMUX: '/tmp/tmux-1000/codeman-v38,123,0' };
    const m = await load({ ...pane, CODEMAN_INSTANCE: 'beta' });
    expect(m.resolveTmuxSocketName()).toBe('codeman-beta');
  });

  it('keeps a socket that was chosen explicitly', async () => {
    const m = await load({ ...prodPane, CODEMAN_INSTANCE: 'beta', CODEMAN_TMUX_SOCKET: 'my-socket' });
    expect(m.resolveTmuxSocketName()).toBe('my-socket');
    expect(m.foreignSocketRefusal()).toBeNull();
  });

  it('keeps the socket inside the instance that owns the pane', async () => {
    const own = {
      ...prodPane,
      CODEMAN_INSTANCE: 'beta',
      CODEMAN_TMUX_SOCKET: 'custom',
      CODEMAN_HOOK_SECRET_FILE: join(homedir(), '.codeman-beta', 'hook-secret'),
      TMUX: '/tmp/tmux-1000/custom,123,0',
    };
    const m = await load(own);
    expect(m.resolveTmuxSocketName()).toBe('custom');
    expect(m.foreignSocketRefusal()).toBeNull();
  });

  it('refuses a server with its own data folder but no name of its own', async () => {
    const m = await load({ ...prodPane, CODEMAN_DATA_DIR: '/tmp/codeman-test-xyz' });
    expect(m.resolveTmuxSocketName()).toBe('codeman');
    expect(m.foreignSocketRefusal()).toContain('CODEMAN_INSTANCE=');
  });

  it('lets the owning server itself be started from one of its panes', async () => {
    const m = await load(prodPane);
    expect(m.resolveTmuxSocketName()).toBe('codeman');
    expect(m.foreignSocketRefusal()).toBeNull();
  });

  it('judges nothing outside a managed pane', async () => {
    const m = await load({ CODEMAN_DATA_DIR: '/tmp/codeman-test-xyz', CODEMAN_TMUX_SOCKET: 'codeman' });
    expect(m.resolveTmuxSocketName()).toBe('codeman');
    expect(m.foreignSocketRefusal()).toBeNull();
  });
});
