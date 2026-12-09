/**
 * @fileoverview Read My Mind predictor: a tmux that cannot be spawned (ENOENT)
 * must reject the prediction instead of crashing on an unhandled 'error' event.
 * child_process is mocked, so no real tmux is touched.
 */
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';

vi.mock('node:child_process', () => ({
  execSync: vi.fn(),
  spawn: vi.fn(() => {
    const child = new EventEmitter() as EventEmitter & { unref: () => void };
    child.unref = () => {};
    setImmediate(() => child.emit('error', Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT' })));
    return child;
  }),
}));

import { readMyMindPredictor } from '../src/readmymind-predictor.js';

describe('readMyMindPredictor.predict when tmux cannot be spawned', () => {
  it('rejects with the spawn error rather than waiting for the timeout', async () => {
    await expect(
      readMyMindPredictor.predict({ sessionId: 'abc12345', prompt: 'hi', model: 'sonnet', timeoutMs: 5_000 })
    ).rejects.toThrow(/^Failed to spawn prediction tmux session: .*ENOENT/);
  });
});
