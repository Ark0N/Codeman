/**
 * @fileoverview Read My Mind for Codex sessions: the rollout line parse
 * (`parseCodexRolloutSignals`), the forward prompt reader
 * (`CodexRolloutPromptReader`), the capture into the intent store
 * (`captureCodexRolloutPrompts` + `IntentStore.recordRolloutPrompts`), its two
 * floors (the session's start and the moment capture turned on) and per-session
 * mark, the turn-end guards (`CodexTurnEndCapture`) and the idle wiring that
 * runs it when a turn ends.
 *
 * Fixtures copy only the STRUCTURE of real rollouts (codex 0.152 to 0.175: the
 * line types, their order, a ~19 KB `session_meta`); every text is synthetic.
 * Files live under this test file's temp HOME (test/setup.ts), which the setup
 * file removes after the run: nothing is left in the system temp folder.
 */
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { appendFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCodexRolloutSignals, readCodexRolloutSignals } from '../src/readmymind-collectors.js';
import {
  CodexRolloutPromptReader,
  CodexTurnEndCapture,
  captureCodexRolloutPrompts,
  codexTurnEndSkipReason,
  type CodexTurnEndSession,
} from '../src/readmymind-codex-capture.js';
import { appendPrompt, intentStore } from '../src/intent-store.js';
import { dataPath } from '../src/config/instance.js';
import { KEEP_WARM_NUDGE } from '../src/prompt-cache-keepwarm.js';
import { createSessionListeners } from '../src/web/session-listener-wiring.js';

// ========== Synthetic rollout lines (structure of real ones, no real text) ==========

const iso = (ms: number) => new Date(ms).toISOString();

function sessionMeta(ts: number): string {
  return JSON.stringify({
    timestamp: iso(ts),
    type: 'session_meta',
    payload: {
      id: '00000000-0000-4000-8000-000000000000',
      timestamp: iso(ts),
      cwd: '/work/case',
      originator: 'codeman_test',
      cli_version: '0.175.0',
      // Real session_meta lines run ~19 KB because they embed the base instructions.
      base_instructions: { text: 'i'.repeat(19_000) },
    },
  });
}
/** A typed prompt as codex 0.152+ writes it: a response_item row and its item_completed twin. */
function promptTwins(ts: number, text: string): string[] {
  return [
    JSON.stringify({
      timestamp: iso(ts),
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
    }),
    JSON.stringify({
      timestamp: iso(ts),
      type: 'event_msg',
      payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'u', content: [{ type: 'text', text }] } },
    }),
  ];
}
/** An older codex's event shape for a prompt. */
function userMessageEvent(ts: number, text: string): string {
  return JSON.stringify({ timestamp: iso(ts), type: 'event_msg', payload: { type: 'user_message', message: text } });
}
function injectedContext(ts: number, text: string): string {
  return JSON.stringify({
    timestamp: iso(ts),
    type: 'response_item',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
  });
}
function assistant(ts: number, text: string): string[] {
  return [
    JSON.stringify({
      timestamp: iso(ts),
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
    }),
    JSON.stringify({
      timestamp: iso(ts),
      type: 'event_msg',
      payload: { type: 'agent_message', message: text, phase: 'final_answer' },
    }),
  ];
}
function functionCall(ts: number, name: string, args: Record<string, unknown>): string {
  return JSON.stringify({
    timestamp: iso(ts),
    type: 'response_item',
    payload: { type: 'function_call', name, arguments: JSON.stringify(args), call_id: 'c' },
  });
}
function customToolCall(ts: number, name: string, input: string): string {
  return JSON.stringify({
    timestamp: iso(ts),
    type: 'response_item',
    payload: { type: 'custom_tool_call', name, input, call_id: 'c' },
  });
}
/** A large tool result: what pushes a turn's prompt far from the end of the file. */
function bigToolOutput(ts: number, bytes: number): string {
  return JSON.stringify({
    timestamp: iso(ts),
    type: 'event_msg',
    payload: { type: 'item_completed', item: { type: 'CommandExecution', aggregated_output: 'o'.repeat(bytes) } },
  });
}

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
let dirCounter = 0;
/** The temp HOME test/setup.ts gives this file (removed after the run), never the system temp folder. */
const testHome = (): string => {
  const home = process.env.HOME;
  if (!home) throw new Error('test/setup.ts did not set a temp HOME');
  return home;
};
function tempRollout(lines: string[]): string {
  const dir = mkdtempSync(join(testHome(), `rmm-codex-${++dirCounter}-`));
  const file = join(dir, 'rollout-2026-12-01T12-00-00-00000000-0000-4000-8000-000000000000.jsonl');
  writeFileSync(file, lines.map((l) => `${l}\n`).join(''));
  return file;
}

// ========== parseCodexRolloutSignals ==========

describe('parseCodexRolloutSignals', () => {
  it('takes one prompt per typed input, not one per shape', () => {
    const lines = [
      sessionMeta(T0),
      injectedContext(T0 + 1, '# AGENTS.md instructions for /work/case'),
      injectedContext(T0 + 2, '<environment_context>cwd</environment_context>'),
      ...promptTwins(T0 + 10, 'PROMPT_ONE fix the parser'),
      ...assistant(T0 + 20, 'done with one'),
      userMessageEvent(T0 + 30, 'PROMPT_TWO legacy shape'),
      ...assistant(T0 + 40, 'LAST_ANSWER want me to run the tests?'),
    ];
    const signals = parseCodexRolloutSignals(lines);
    expect(signals.prompts).toEqual([
      { ts: T0 + 10, text: 'PROMPT_ONE fix the parser' },
      { ts: T0 + 30, text: 'PROMPT_TWO legacy shape' },
    ]);
    expect(signals.lastAssistantText).toBe('LAST_ANSWER want me to run the tests?');
  });

  it('keeps the same prompt typed in two turns as two prompts', () => {
    const lines = [...promptTwins(T0 + 1, 'continue'), ...assistant(T0 + 2, 'ok'), ...promptTwins(T0 + 3, 'continue')];
    expect(parseCodexRolloutSignals(lines).prompts.map((p) => p.ts)).toEqual([T0 + 1, T0 + 3]);
  });

  it('summarizes function and custom tool calls, newest ten', () => {
    const lines = [
      functionCall(T0, 'shell', { command: 'npm   test' }),
      customToolCall(T0 + 1, 'exec', 'git status --short'),
      functionCall(T0 + 2, 'list_agents', {}),
    ];
    expect(parseCodexRolloutSignals(lines).recentTools).toEqual([
      { name: 'shell', detail: 'npm test' },
      { name: 'exec', detail: 'git status --short' },
      { name: 'list_agents', detail: undefined },
    ]);
    const many = Array.from({ length: 15 }, (_, i) => functionCall(T0 + i, 'shell', { command: `c${i}` }));
    const tools = parseCodexRolloutSignals(many).recentTools;
    expect(tools).toHaveLength(10);
    expect(tools[0].detail).toBe('c5');
  });

  it('skips malformed lines and prompts without a timestamp', () => {
    const noTs = JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'no time' } });
    const signals = parseCodexRolloutSignals(['{"type": "response_item", TRUNC', '', noTs]);
    expect(signals.prompts).toEqual([]);
    expect(signals.lastAssistantText).toBeNull();
  });

  it('reads a rollout file for prediction context, null when missing', async () => {
    const file = tempRollout([sessionMeta(T0), ...promptTwins(T0 + 1, 'hello there'), ...assistant(T0 + 2, 'hi')]);
    const signals = await readCodexRolloutSignals(file);
    expect(signals?.lastAssistantText).toBe('hi');
    expect(await readCodexRolloutSignals(join(testHome(), 'nope-rollout.jsonl'))).toBeNull();
  });
});

// ========== CodexRolloutPromptReader ==========

describe('CodexRolloutPromptReader', () => {
  it('captures a prompt whose turn ran far past any tail window', async () => {
    // Measured: one turn in eight runs past 256 KiB from its prompt to its end.
    const file = tempRollout([
      sessionMeta(T0),
      ...promptTwins(T0 + 1, 'BIG_TURN_PROMPT run the full suite'),
      bigToolOutput(T0 + 2, 2 * 1024 * 1024),
      ...assistant(T0 + 3, 'suite done'),
    ]);
    const prompts = await new CodexRolloutPromptReader().readNewPrompts('s-big', file);
    expect(prompts?.map((p) => p.text)).toEqual(['BIG_TURN_PROMPT run the full suite']);
  });

  it('reads only what was appended since the last read, and holds a partial line', async () => {
    const reader = new CodexRolloutPromptReader();
    const file = tempRollout([sessionMeta(T0), ...promptTwins(T0 + 1, 'first prompt')]);
    expect((await reader.readNewPrompts('s-inc', file))?.map((p) => p.text)).toEqual(['first prompt']);
    expect(await reader.readNewPrompts('s-inc', file)).toEqual([]);

    // Codex mid-append: the second line is not finished yet.
    const [rowA, rowB] = promptTwins(T0 + 5, 'second prompt');
    appendFileSync(file, `${rowA}\n${rowB.slice(0, 40)}`);
    expect((await reader.readNewPrompts('s-inc', file))?.map((p) => p.text)).toEqual(['second prompt']);
    appendFileSync(file, `${rowB.slice(40)}\n`);
    // The finished twin is the same prompt: it adds nothing new to the store, and
    // the reader returns it at most once more (the store's floor drops it).
    const again = await reader.readNewPrompts('s-inc', file);
    expect(again?.length).toBeLessThanOrEqual(1);
  });

  it('reads at most its window, dropping the partial first line', async () => {
    const lines = [
      sessionMeta(T0),
      ...promptTwins(T0 + 1, 'OLD_PROMPT before the window'),
      bigToolOutput(T0 + 2, 64 * 1024),
      ...promptTwins(T0 + 3, 'NEW_PROMPT inside the window'),
    ];
    const file = tempRollout(lines);
    const reader = new CodexRolloutPromptReader(16 * 1024);
    const prompts = await reader.readNewPrompts('s-win', file);
    expect(prompts?.map((p) => p.text)).toEqual(['NEW_PROMPT inside the window']);
  });

  it('starts over on another file or a shorter one', async () => {
    const reader = new CodexRolloutPromptReader();
    const a = tempRollout([...promptTwins(T0 + 1, 'in file a')]);
    const b = tempRollout([...promptTwins(T0 + 2, 'in file b')]);
    await reader.readNewPrompts('s-swap', a);
    expect((await reader.readNewPrompts('s-swap', b))?.map((p) => p.text)).toEqual(['in file b']);
    writeFileSync(b, `${promptTwins(T0 + 3, 'rewritten')[0]}\n`);
    expect((await reader.readNewPrompts('s-swap', b))?.map((p) => p.text)).toEqual(['rewritten']);
    expect(await reader.readNewPrompts('s-swap', join(testHome(), 'gone.jsonl'))).toBeNull();
  });

  it('reads a 20 MB rollout within its bound', async () => {
    const lines = [sessionMeta(T0)];
    for (let i = 0; i < 40; i++) {
      lines.push(...promptTwins(T0 + i * 10, `turn ${i} prompt`), bigToolOutput(T0 + i * 10 + 1, 500 * 1024));
    }
    const file = tempRollout(lines);
    expect(statSync(file).size).toBeGreaterThan(20_000_000);
    const started = Date.now();
    const prompts = await new CodexRolloutPromptReader().readNewPrompts('s-scale', file);
    // No cursor: the last 8 MiB only, so the newest turns and never the whole file.
    expect(prompts!.length).toBeGreaterThan(10);
    expect(prompts!.length).toBeLessThan(40);
    expect(prompts!.at(-1)!.text).toBe('turn 39 prompt');
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

// ========== Capture into the intent store ==========

describe('captureCodexRolloutPrompts', () => {
  let caseN = 0;
  const session = (createdAt: number) => ({
    id: `codex-${++caseN}`,
    owner: undefined,
    workingDir: `/nonexistent/rmm-codex-case-${caseN}`,
    createdAt,
  });

  // Read My Mind on since before every fixture prompt, unless a test says otherwise.
  beforeEach(() => {
    intentStore.noteCaptureSetting(false);
    intentStore.noteCaptureSetting(true, false, T0 - 1000);
  });

  it('records the session own prompts once, newer than the session, in a 0600 file', async () => {
    const s = session(T0 + 5);
    const file = tempRollout([
      sessionMeta(T0),
      ...promptTwins(T0 + 1, 'from a resumed conversation, before the session'),
      ...promptTwins(T0 + 10, 'first typed prompt'),
      ...assistant(T0 + 11, 'answer'),
      ...promptTwins(T0 + 20, 'second typed prompt'),
    ]);
    const reader = new CodexRolloutPromptReader();
    expect(await captureCodexRolloutPrompts(s, file, reader)).toBe(2);
    const profile = intentStore.getProfile(s.owner, s.workingDir);
    expect(profile.recentPrompts).toEqual([
      { ts: T0 + 10, sessionId: s.id, text: 'first typed prompt' },
      { ts: T0 + 20, sessionId: s.id, text: 'second typed prompt' },
    ]);
    expect(statSync(dataPath('intents.json')).mode & 0o777).toBe(0o600);

    // A second reader (a restart, or the predict route racing the idle capture)
    // re-reads the whole window: nothing is recorded twice.
    expect(await captureCodexRolloutPrompts(s, file, new CodexRolloutPromptReader())).toBe(0);
    expect(intentStore.getProfile(s.owner, s.workingDir).recentPrompts).toHaveLength(2);
  });

  it('drops what Claude capture drops: short artifacts and the keep-alive', async () => {
    const s = session(T0);
    const file = tempRollout([
      ...promptTwins(T0 + 1, '1'),
      ...promptTwins(T0 + 2, KEEP_WARM_NUDGE),
      ...promptTwins(T0 + 3, 'a real prompt'),
    ]);
    expect(await captureCodexRolloutPrompts(s, file, new CodexRolloutPromptReader())).toBe(1);
    expect(intentStore.getProfile(s.owner, s.workingDir).recentPrompts.map((p) => p.text)).toEqual(['a real prompt']);
  });

  it('is not retroactive: prompts typed while Read My Mind was off stay out', async () => {
    const s = session(T0);
    // Off, then two prompts, then on, then one prompt, then the turn ends: one capture reads all three.
    intentStore.noteCaptureSetting(false);
    const file = tempRollout([
      sessionMeta(T0),
      ...promptTwins(T0 + 10, 'typed while off one'),
      ...assistant(T0 + 11, 'answer'),
      ...promptTwins(T0 + 20, 'typed while off two'),
      ...assistant(T0 + 21, 'answer'),
    ]);
    intentStore.noteCaptureSetting(true, false, T0 + 25);
    appendFileSync(file, promptTwins(T0 + 30, 'typed while on').join('\n') + '\n');
    expect(await captureCodexRolloutPrompts(s, file, new CodexRolloutPromptReader())).toBe(1);
    expect(intentStore.getProfile(s.owner, s.workingDir).recentPrompts.map((p) => p.text)).toEqual(['typed while on']);
  });

  it('keeps the capture stamp through a restart, restamps on off then on, and stamps a missing one', () => {
    intentStore.noteCaptureSetting(false);
    intentStore.noteCaptureSetting(true, false, T0 + 100);
    // Still on (a PUT that did not change it, or a boot): the stamp stays.
    intentStore.noteCaptureSetting(true, true, T0 + 200);
    expect(intentStore.getCaptureOnSince()).toBe(T0 + 100);
    // A restart reads it back from intents.json.
    intentStore.reload();
    expect(intentStore.getCaptureOnSince()).toBe(T0 + 100);
    expect(JSON.parse(readFileSync(dataPath('intents.json'), 'utf-8')).captureOnSince).toBe(T0 + 100);
    // Off clears it, on stamps the new moment.
    intentStore.noteCaptureSetting(false, true);
    expect(intentStore.getCaptureOnSince()).toBeNull();
    intentStore.noteCaptureSetting(true, false, T0 + 300);
    expect(intentStore.getCaptureOnSince()).toBe(T0 + 300);
    // An install that already had it on but no stamp (boot): stamped once.
    intentStore.noteCaptureSetting(false);
    intentStore.noteCaptureSetting(true, true, T0 + 400);
    expect(intentStore.getCaptureOnSince()).toBe(T0 + 400);
    // Capture on with no stamp at all (a lost file): the floor is now, never "since forever".
    intentStore.noteCaptureSetting(false);
    expect(intentStore.captureFloor(T0 + 500)).toBe(T0 + 500);
    expect(intentStore.getCaptureOnSince()).toBe(T0 + 500);
  });

  it('never records again once the session prompts left the 50-prompt profile', async () => {
    const s = session(T0);
    const file = tempRollout([
      sessionMeta(T0),
      ...promptTwins(T0 + 10, 'codex prompt one'),
      ...assistant(T0 + 11, 'answer'),
      ...promptTwins(T0 + 20, 'codex prompt two'),
    ]);
    expect(await captureCodexRolloutPrompts(s, file, new CodexRolloutPromptReader())).toBe(2);
    // Another session in the same folder pushes them out of the FIFO.
    for (let i = 0; i < 50; i++) {
      intentStore.recordPrompt(s.owner, s.workingDir, 'claude-other', `other session prompt ${i}`, T0 + 1000 + i);
    }
    const before = intentStore.getProfile(s.owner, s.workingDir).recentPrompts;
    expect(before.some((p) => p.sessionId === s.id)).toBe(false);
    // A fresh reader (a restart, or a detach that dropped the cursor), after a reload of the store.
    intentStore.reload();
    expect(await captureCodexRolloutPrompts(s, file, new CodexRolloutPromptReader())).toBe(0);
    expect(intentStore.getProfile(s.owner, s.workingDir).recentPrompts).toEqual(before);

    // Deleting the session drops its mark.
    intentStore.forgetRolloutMark(s.id);
    expect(JSON.parse(readFileSync(dataPath('intents.json'), 'utf-8')).rolloutMarks?.[s.id]).toBeUndefined();
  });

  it('prunes the marks of sessions that are gone', async () => {
    const keep = session(T0);
    const gone = session(T0);
    const file = tempRollout([sessionMeta(T0), ...promptTwins(T0 + 10, 'a prompt for both')]);
    await captureCodexRolloutPrompts(keep, file, new CodexRolloutPromptReader());
    await captureCodexRolloutPrompts(gone, file, new CodexRolloutPromptReader());
    intentStore.pruneRolloutMarks([keep.id]);
    const marks = JSON.parse(readFileSync(dataPath('intents.json'), 'utf-8')).rolloutMarks;
    expect(marks[keep.id]).toBe(T0 + 10);
    expect(marks[gone.id]).toBeUndefined();
  });
});

describe('appendPrompt', () => {
  it('never moves a profile updatedAt backwards', () => {
    const profile = { key: 'k', workingDir: '/w', updatedAt: T0 + 100, goals: '', recentPrompts: [] };
    // A rollout prompt captured at its turn end is older than one another session recorded meanwhile.
    const next = appendPrompt(profile, { ts: T0 + 10, sessionId: 's', text: 'older rollout prompt' });
    expect(next.updatedAt).toBe(T0 + 100);
    expect(appendPrompt(next, { ts: T0 + 10, sessionId: 's', text: 'older rollout prompt' }).updatedAt).toBe(T0 + 100);
    expect(appendPrompt(next, { ts: T0 + 200, sessionId: 's', text: 'newer' }).updatedAt).toBe(T0 + 200);
  });
});

// ========== Turn-end guards ==========

describe('CodexTurnEndCapture', () => {
  const codexSession = (extra: Partial<CodexTurnEndSession> = {}): CodexTurnEndSession => ({
    id: `turn-end-${Math.random()}`,
    owner: undefined,
    workingDir: '/nonexistent/rmm-turn-end',
    createdAt: T0,
    mode: 'codex',
    ...extra,
  });

  it('walks no rollout store while the setting is off', async () => {
    const rolloutPathFor = vi.fn(async () => '/never');
    const capture = vi.fn(async () => 1);
    const runner = new CodexTurnEndCapture({ readEnabled: async () => false, rolloutPathFor, capture });
    expect(await runner.run(codexSession())).toBe('disabled');
    expect(rolloutPathFor).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it('skips adopted, remote and Docker sessions and other CLIs before reading the setting', async () => {
    const readEnabled = vi.fn(async () => true);
    const rolloutPathFor = vi.fn(async () => '/never');
    const runner = new CodexTurnEndCapture({ readEnabled, rolloutPathFor, capture: vi.fn(async () => 1) });
    expect(await runner.run(codexSession({ isAdopted: true }))).toBe('adopted');
    expect(await runner.run(codexSession({ remote: { host: 'h' } }))).toBe('remote');
    expect(await runner.run(codexSession({ docker: { container: 'c' } }))).toBe('docker');
    expect(await runner.run(codexSession({ mode: 'claude' }))).toBe('not-codex-rollout');
    expect(await runner.run(undefined)).toBe('no-session');
    expect(readEnabled).not.toHaveBeenCalled();
    expect(rolloutPathFor).not.toHaveBeenCalled();
    expect(codexTurnEndSkipReason(codexSession())).toBeNull();
  });

  it('captures nothing for a session deleted during the lookup', async () => {
    let live = true;
    const capture = vi.fn(async () => 1);
    const runner = new CodexTurnEndCapture({
      readEnabled: async () => true,
      rolloutPathFor: async () => {
        live = false;
        return '/rollout.jsonl';
      },
      isLive: () => live,
      capture,
    });
    expect(await runner.run(codexSession())).toBe('no-session');
    expect(capture).not.toHaveBeenCalled();
  });

  it('runs one capture per session at a time', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const s = codexSession();
    let held = true;
    const capture = vi.fn(async (target: CodexTurnEndSession) => {
      if (target === s && held) {
        held = false;
        await gate;
      }
      return 1;
    });
    const rolloutPathFor = vi.fn(async () => '/rollout.jsonl');
    const runner = new CodexTurnEndCapture({ readEnabled: async () => true, rolloutPathFor, capture });
    const first = runner.run(s);
    // A flapping idle while the first is still reading.
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1));
    expect(await runner.run(s)).toBe('in-flight');
    // Another session is not held up.
    expect(await runner.run(codexSession())).toBe('captured');
    release();
    expect(await first).toBe('captured');
    // Done: the next turn end captures again.
    expect(await runner.run(s)).toBe('captured');
    // The lookup is bounded by the session's start.
    expect(rolloutPathFor).toHaveBeenCalledWith(s, T0);
  });
});

describe('idle wiring', () => {
  it('asks the server for a rollout capture when a session goes idle', () => {
    const captureRolloutIntent = vi.fn();
    const deps = {
      broadcast: vi.fn(),
      broadcastSessionStateDebounced: vi.fn(),
      getRunSummaryTracker: vi.fn(() => undefined),
      captureRolloutIntent,
    };
    const session = { id: 'idle-1', keepAliveTurnActive: false } as never;
    const refs = createSessionListeners(session, deps as never);
    refs.idle();
    expect(captureRolloutIntent).toHaveBeenCalledWith('idle-1');
  });
});
