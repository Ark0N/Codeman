/**
 * @fileoverview The env clamp's key list, read from the registry. A key stays clamped while
 * its CLI is disabled: a session can outlive the switch (the reboot-restore route and the
 * custom-model recovery both clamp for one that already exists), and neither the clear
 * branch of the custom-model route nor `restartCli()` checks `enabled`.
 *
 * Port: N/A (the on-disk `clis.json` uses the per-file temp HOME from test/setup.ts).
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reloadCliRegistry, registryFilePath } from '../src/config/cli-registry/registry.js';
import { clampEnvOverridesForOwner } from '../src/session-env-clamp.js';

describe('clampEnvOverridesForOwner: a disabled CLI', () => {
  const ORIGINAL = process.env.CODEMAN_MULTIUSER;

  beforeEach(() => {
    process.env.CODEMAN_MULTIUSER = '1';
    mkdirSync(dirname(registryFilePath()), { recursive: true });
    writeFileSync(registryFilePath(), JSON.stringify({ clis: { deepseek: { enabled: false } } }), { mode: 0o600 });
    reloadCliRegistry();
  });

  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.CODEMAN_MULTIUSER;
    else process.env.CODEMAN_MULTIUSER = ORIGINAL;
    rmSync(registryFilePath(), { force: true });
    reloadCliRegistry();
  });

  it('still strips its privileged keys for a non-granted owner', async () => {
    expect(await clampEnvOverridesForOwner('nobody', { DSH_HOME: '/own' })).toEqual({});
  });
});

describe('clampEnvOverridesForOwner: Claude Code root guard', () => {
  const ORIGINAL = process.env.CODEMAN_MULTIUSER;

  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.CODEMAN_MULTIUSER;
    else process.env.CODEMAN_MULTIUSER = ORIGINAL;
  });

  // CLAUDE_CODE_BUBBLEWRAP lifts Claude Code's refusal of the bypass flag under root, and
  // the CLAUDE_CODE_* prefix admits it, so a non-granted owner could switch the guard off
  // for their own session.
  it('strips CLAUDE_CODE_BUBBLEWRAP for a non-granted owner and keeps the rest', async () => {
    process.env.CODEMAN_MULTIUSER = '1';
    expect(
      await clampEnvOverridesForOwner('nobody', {
        CLAUDE_CODE_BUBBLEWRAP: '1',
        CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
      })
    ).toEqual({ CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1' });
  });

  it('leaves it alone in single-user mode', async () => {
    delete process.env.CODEMAN_MULTIUSER;
    const input = { CLAUDE_CODE_BUBBLEWRAP: '1' };
    expect(await clampEnvOverridesForOwner(undefined, input)).toBe(input);
  });
});
