/**
 * @fileoverview The WebServer side of Read My Mind's Codex capture: the turn-end
 * capture reads the setting before it asks for the session's rollout, and a
 * session whose record is gone loses its rollout mark with its edit history.
 *
 * The server is constructed but never started (no port, no tmux); the session
 * map holds plain objects with the fields the capture reads.
 * Port: N/A
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { WebServer } from '../src/web/server.js';
import { intentStore } from '../src/intent-store.js';
import { dataPath } from '../src/config/instance.js';

type Internals = {
  sessions: Map<string, Record<string, unknown>>;
  readSettings: () => Promise<Record<string, unknown>>;
  codexRolloutPathFor?: (session: unknown, sinceMs?: number) => Promise<string | null>;
  captureCodexIntentPrompts: (id: string) => Promise<void>;
  forgetEditHistory: (id: string) => void;
};

describe('WebServer Codex intent capture wiring', () => {
  let server: WebServer;
  let internals: Internals;
  let settings: Record<string, unknown>;

  beforeEach(() => {
    server = new WebServer(0);
    internals = server as unknown as Internals;
    settings = {};
    internals.readSettings = async () => settings;
  });
  afterEach(async () => {
    await server.stop().catch(() => {});
  });

  it('asks for no rollout while Read My Mind is off, and bounds the lookup by the session start', async () => {
    const lookup = vi.fn(async () => null);
    internals.codexRolloutPathFor = lookup;
    internals.sessions.set('cx', { id: 'cx', mode: 'codex', workingDir: '/nonexistent/wiring', createdAt: 1234 });

    await internals.captureCodexIntentPrompts('cx');
    expect(lookup).not.toHaveBeenCalled();

    settings = { readMyMindEnabled: true };
    await internals.captureCodexIntentPrompts('cx');
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith(expect.objectContaining({ id: 'cx' }), 1234);
  });

  it('drops the rollout mark of a session whose record is gone', () => {
    intentStore.noteCaptureSetting(true, false, 0);
    intentStore.recordRolloutPrompts(
      undefined,
      '/nonexistent/wiring-mark',
      'gone-1',
      [{ ts: 10, text: 'a prompt' }],
      0
    );
    const marks = () => JSON.parse(readFileSync(dataPath('intents.json'), 'utf-8')).rolloutMarks ?? {};
    expect(marks()['gone-1']).toBe(10);
    internals.forgetEditHistory('gone-1');
    expect(marks()['gone-1']).toBeUndefined();
  });
});
