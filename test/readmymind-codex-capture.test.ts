/**
 * @fileoverview Read My Mind for Codex sessions: the rollout line parse
 * (`parseCodexRolloutSignals`), the forward prompt reader
 * (`CodexRolloutPromptReader`), the capture into the intent store
 * (`captureCodexRolloutPrompts` + `IntentStore.recordRolloutPrompts`) and the
 * idle wiring that runs it when a turn ends.
 *
 * Fixtures copy only the STRUCTURE of real rollouts (codex 0.152 to 0.175: the
 * line types, their order, a ~19 KB `session_meta`); every text is synthetic.
 * Files live under this test file's temp HOME (test/setup.ts).
 */
import { describe, it, expect, vi } from 'vitest';
import { appendFileSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCodexRolloutSignals, readCodexRolloutSignals } from '../src/readmymind-collectors.js';
import { CodexRolloutPromptReader, captureCodexRolloutPrompts } from '../src/readmymind-codex-capture.js';
import { intentStore } from '../src/intent-store.js';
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
function tempRollout(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), `rmm-codex-${++dirCounter}-`));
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
    expect(await readCodexRolloutSignals(join(tmpdir(), 'nope-rollout.jsonl'))).toBeNull();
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
    expect(await reader.readNewPrompts('s-swap', join(tmpdir(), 'gone.jsonl'))).toBeNull();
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
