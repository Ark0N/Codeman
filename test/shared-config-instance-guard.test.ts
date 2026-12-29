/**
 * A named instance must leave shared machine-level config files (such as the
 * global user agent skill under ~/.claude/skills/codeman) alone unless
 * CODEMAN_SHARED_CONFIG=1 is set explicitly.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('shared user agent skill ownership', () => {
  let home: string;
  let skillPath: string;
  let oldSkill: string;

  beforeEach(() => {
    oldSkill = '<!-- codeman-managed-agent-skill old -->';
    home = mkdtempSync(join(tmpdir(), 'shared-cfg-home-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('CODEMAN_DATA_DIR', join(home, 'data'));
    if (homedir() !== home) throw new Error('the test home folder is not in use');
    skillPath = join(home, '.claude', 'skills', 'codeman', 'SKILL.md');
    mkdirSync(dirname(skillPath), { recursive: true });
    mkdirSync(join(home, 'data'), { recursive: true });
    writeFileSync(skillPath, oldSkill);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    rmSync(home, { recursive: true, force: true });
  });

  async function runRefresh(instanceName: string, sharedConfig: string) {
    vi.resetModules(); // instance name is captured on first import
    vi.stubEnv('CODEMAN_INSTANCE', instanceName);
    vi.stubEnv('CODEMAN_SHARED_CONFIG', sharedConfig);
    const { refreshUserAgentSkill } = await import('../src/hooks-config.js');
    return refreshUserAgentSkill();
  }

  it('leaves ~/.claude/skills/codeman untouched for a named instance', async () => {
    const result = await runRefresh('beta', '');
    expect(result).toBe('not-owner');
    expect(readFileSync(skillPath, 'utf8')).toBe(oldSkill);
  });

  it.each([
    ['the default instance', '', ''],
    ['a named instance with CODEMAN_SHARED_CONFIG=1', 'beta', '1'],
  ])('refreshes ~/.claude/skills/codeman for %s', async (_, instanceName, sharedConfig) => {
    const result = await runRefresh(instanceName, sharedConfig);
    expect(result).not.toBe('not-owner');
    expect(readFileSync(skillPath, 'utf8')).not.toBe(oldSkill);
  });
});
