/**
 * `codeman web` started inside another Codeman's pane, through the real entry point.
 * `src/index.ts` deletes TMUX in web mode, so a check that reads it late passes in a
 * unit test and does nothing in the real command.
 *
 * Port: 3298 is only passed on; the refusal comes before anything listens. The bind address
 * belongs to no machine (TEST-NET-1), so a server that got past the refusal cannot stay up.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const PORT = 3298;
const SOCKET = `foreign-sock-test-${process.pid}`;
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'foreign-sock-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('codeman web in a pane of another Codeman', () => {
  it.each([[[]], [['-d']]])("refuses to share that pane's renamed socket (%j)", (flags) => {
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', resolve('src/index.ts'), 'web', '--host', '192.0.2.1', '--port', String(PORT), ...flags],
      {
        encoding: 'utf8',
        timeout: 20_000,
        env: {
          ...process.env,
          CODEMAN_MUX: '1',
          CODEMAN_DATA_DIR: join(root, 'mine'),
          CODEMAN_HOOK_SECRET_FILE: join(root, 'theirs', 'hook-secret'),
          CODEMAN_TMUX_SOCKET: SOCKET,
          TMUX: `/tmp/tmux-1000/${SOCKET},1,0`,
        },
      }
    );
    expect(result.stderr).toContain(`would use its tmux socket (${SOCKET})`);
    expect(result.status).toBe(1);
  });
});
