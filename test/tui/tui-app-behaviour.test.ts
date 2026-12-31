import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import timers from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UnifiedSessionItem } from '../../src/services/unified-session-service.js';
import { runTui, runTuiAttach, runTuiList } from '../../src/tui/tui-app.js';
import {
  TuiClient,
  type TuiApprovalAnswer,
  type TuiAnswerResult,
  type TuiEventHandlers,
  type TuiQuickStartOptions,
  type TuiResumeOptions,
  type TuiServerInfo,
  type TuiTmuxSession,
} from '../../src/tui/tui-client.js';
import type { CaseInfo } from '../../src/types/api.js';
import type { SearchResponseData } from '../../src/types/search.js';
import type { ApprovalItem } from '../../src/web/approval-inbox.js';
import type { AwayDigestResponse } from '../../src/web/away-digest.js';

vi.mock(import('../../src/tui/tui-client.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  readControllingTty: () => null,
}));

const alpha = 'aaaa1111-0000-0000-0000-000000000000';
const beta = 'bbbb2222-0000-0000-0000-000000000000';
const past = 'cccc3333-0000-0000-0000-000000000000';
const fresh = 'dddd4444-0000-0000-0000-000000000000';
const up = '\x1b[A';
const down = '\x1b[B';
const end = '\x1b[F';
const home = '\x1b[H';
const esc = '\x1b';
const enter = '\r';
const restored = '\x1b[?25h\x1b[?1049l';
const socket = 'tui-behaviour-test';

function session(sessionId: string, name: string, lastActivityAt = Date.now()): UnifiedSessionItem {
  return { sessionId, name, lastActivityAt, sources: ['live'], workingDir: '/tmp/demo' };
}

function pane(sessionId: string, name: string): TuiTmuxSession {
  const prefix = sessionId.slice(0, 8);
  return { sessionId, sessionIdPrefix: prefix, muxName: `codeman-${prefix}`, name, attached: false };
}

function approval(sessionId: string, id: string, toolSummary: string): ApprovalItem {
  return {
    id,
    sessionId,
    sessionName: sessionId === alpha ? 'alpha' : 'beta',
    kind: 'permission',
    createdAt: Date.now(),
    toolSummary,
    options: [{ n: 2, label: 'Allow once' }],
  };
}

function searchResult(sessionId: string, name: string): SearchResponseData {
  return {
    query: name,
    groups: [
      {
        type: 'session',
        results: [
          {
            type: 'session',
            sessionId,
            sessionName: name,
            timestamp: Date.now(),
            snippet: name,
            exactMatch: true,
            jumpTo: { kind: 'session', sessionId },
          },
        ],
      },
    ],
    totalResults: 1,
    truncated: false,
  };
}

function digest(label: string): AwayDigestResponse {
  const now = Date.now();
  return {
    range: { range: '24h', since: now - 86_400_000, until: now },
    generatedAt: now,
    dataFreshness: {
      lifecyclePersisted: true,
      tokenStatsPersisted: true,
      runSummariesLiveOnly: true,
      subagentsLiveOnly: true,
    },
    totals: {
      sessionsCreated: 0,
      sessionsExited: 0,
      activeSessions: 0,
      needsAttention: 30,
      completed: 0,
      errors: 0,
      warnings: 30,
      tokenWindowPrecision: 'day',
    },
    sections: {
      needsAttention: Array.from({ length: 30 }, (_, index) => ({
        id: String(index),
        sessionId: alpha,
        sessionName: 'alpha',
        timestamp: now,
        category: 'needs_attention',
        severity: 'warning',
        title: `${label} ${String(index + 1).padStart(2, '0')}`,
        source: 'lifecycle',
      })),
      completed: [],
      stillRunning: [],
      idle: [],
      informational: [],
    },
  };
}

class FakeClient extends TuiClient {
  serverStatus: TuiServerInfo | null = {
    baseUrl: 'http://127.0.0.1:39999',
    instance: '',
    hostname: 'test-host',
    version: '1.2.3',
  };
  sessions = [session(alpha, 'alpha'), session(beta, 'beta', Date.now() - 1)];
  panes = [pane(alpha, 'alpha'), pane(beta, 'beta')];
  approvals: ApprovalItem[] = [];
  events?: TuiEventHandlers;
  readonly closeStream = vi.fn();
  readonly muxCommand = vi.fn(async (_file: string, args: readonly string[]) => ({
    stdout: args.includes('show-options') ? 'status off\n' : '',
    stderr: '',
  }));

  constructor(dir: string) {
    super({
      baseUrl: 'http://127.0.0.1:39999',
      socket,
      envFilePath: join(dir, 'env'),
      statePath: join(dir, 'state.json'),
      exec: (file, args) => this.muxCommand(file, args),
    });
  }

  override connect = vi.fn(async () => this.serverStatus);
  override fetchUnifiedSessions = vi.fn(async () => {
    if (!this.serverStatus) throw new Error('server offline');
    return this.sessions;
  });
  override fetchApprovals = vi.fn(async () => this.approvals);
  override fetchLiveSessionMetrics = vi.fn(async () => []);
  override enumerateTmuxSessions = vi.fn(async () => this.panes);
  override fetchTerminalTail = vi.fn(async (_sessionId: string, _bytes: number) => 'pane ready');
  override fetchCases = vi.fn(
    async (): Promise<CaseInfo[]> => [
      { name: 'archive', path: '/tmp/archive' },
      { name: 'demo', path: '/tmp/demo' },
    ]
  );
  override search = vi.fn(async (_query: string, _limit?: number) => searchResult(alpha, 'alpha hit'));
  override fetchAwayDigest = vi.fn(async () => digest('review'));
  override answerApproval = vi.fn(
    async (_id: string, _answer: TuiApprovalAnswer): Promise<TuiAnswerResult> => ({
      ok: false,
      reason: 'gone',
      message: 'stale dialog',
    })
  );
  override sendInput = vi.fn(async (_sessionId: string, _text: string) => {});
  override deleteSession = vi.fn(async (_sessionId: string) => {});
  override resumeSession = vi.fn(async (_options: TuiResumeOptions) => fresh);
  override quickStart = vi.fn(async (_options: TuiQuickStartOptions) => ({ sessionId: fresh }));
  override clearLeakedAttachBanners = vi.fn(async () => 0);
  override clearLeakedFollowTyping = vi.fn(async () => 0);
  override close = vi.fn();

  override subscribeEvents = vi.fn((handlers: TuiEventHandlers) => {
    this.events = handlers;
    return { close: this.closeStream, status: 'connected' as const, recommendPolling: false };
  });
}

function terminal() {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn<(mode: boolean) => void>() });
  const chunks: string[] = [];
  const stdout = Object.assign(
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        chunks.push(chunk.toString());
        done();
      },
    }),
    { isTTY: true, columns: 120, rows: 30 }
  );
  return {
    stdin,
    stdout,
    chunks,
    key: (keys: string) => stdin.write(keys),
    frame: () =>
      (chunks.findLast((chunk) => chunk.includes('\x1b[1;1H')) ?? '')
        .replace(/\x1b\[\d+;1H/g, '\n')
        .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''),
  };
}

let tty: ReturnType<typeof terminal>;
let client: FakeClient;
let dir: string;
let executable: string;
let log: string;
let stderr: string;
let originalListeners: Map<string, Set<Function>>;
const events = ['SIGINT', 'SIGTERM', 'exit', 'uncaughtException', 'unhandledRejection'] as const;

function tuiListeners(event: (typeof events)[number]) {
  return process.rawListeners(event).filter((listener) => !originalListeners.get(event)?.has(listener));
}

function options() {
  return { client, stdin: tty.stdin, stdout: tty.stdout, env: { CODEMAN_TUI_GLYPHS: 'ascii' }, color: false };
}

function setAttachExit(code: number) {
  writeFileSync(executable, `#!/bin/sh\nprintf '%s\\n' "$@" >> "$TUI_FAKE_TMUX_LOG"\nexit ${code}\n`, { mode: 0o700 });
}

function attachCalls() {
  return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
}

function waitForFrame(text: string) {
  return vi.waitFor(() => expect(tty.frame()).toContain(text));
}

async function start(ready = 'alpha') {
  const exited = runTui(options());
  await waitForFrame(ready);
  return { exited };
}

function resync() {
  client.events?.onResync?.('session:updated');
}

function showFresh(name: string) {
  client.sessions = [session(fresh, name), ...client.sessions];
  client.panes = [pane(fresh, name), ...client.panes];
}

beforeEach(() => {
  vi.useFakeTimers();
  dir = mkdtempSync(join(tmpdir(), 'tui-behaviour-'));
  executable = join(dir, 'tmux');
  log = join(dir, 'tmux.log');
  writeFileSync(log, '');
  vi.stubEnv('PATH', dir);
  vi.stubEnv('CODEMAN_TMUX_SOCKET', socket);
  vi.stubEnv('TUI_FAKE_TMUX_LOG', log);
  setAttachExit(0);
  tty = terminal();
  client = new FakeClient(dir);
  stderr = '';
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  originalListeners = new Map(events.map((event) => [event, new Set(process.rawListeners(event))]));
});

afterEach(() => {
  for (const listener of tuiListeners('SIGTERM')) listener('SIGTERM');
  tty.stdin.destroy();
  tty.stdout.destroy();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('dashboard refresh and actions', () => {
  it('coalesces resyncs during a refresh and paints the queued snapshot', async () => {
    await start();
    const first = Promise.withResolvers<UnifiedSessionItem[]>();
    client.fetchUnifiedSessions.mockReturnValueOnce(first.promise);
    resync();
    resync();
    await vi.advanceTimersByTimeAsync(3000);
    expect(client.fetchUnifiedSessions).toHaveBeenCalledTimes(2);
    client.events?.onStatus?.('reconnecting', { attempt: 3, recommendPolling: true });
    await vi.advanceTimersByTimeAsync(2000);
    expect(client.fetchUnifiedSessions).toHaveBeenCalledTimes(2);
    client.events?.onStatus?.('reconnecting', { attempt: 3, recommendPolling: false });

    client.sessions = [session(beta, 'queued-row')];
    first.resolve([session(alpha, 'intermediate-row')]);
    await waitForFrame('intermediate-row');
    await vi.advanceTimersByTimeAsync(3000);
    expect(tty.frame()).toContain('queued-row');
    expect(tty.frame()).not.toContain('intermediate-row');
  });

  it('keeps the server rows through a restart shorter than the grace period', async () => {
    await start();
    client.serverStatus = null;
    client.panes = [pane(beta, 'local-pane')];
    client.fetchUnifiedSessions.mockRejectedValueOnce(new Error('connection refused'));
    resync();
    await vi.advanceTimersByTimeAsync(3000);
    expect(client.fetchUnifiedSessions).toHaveBeenCalledTimes(2);
    expect(tty.frame()).toContain('alpha');
    expect(tty.frame()).not.toContain('attach only');
    expect(tty.frame()).not.toContain('local-pane');

    client.serverStatus = { baseUrl: 'http://127.0.0.1:39999', instance: '', version: '2.0.0' };
    client.sessions = [session(beta, 'after-restart')];
    await vi.advanceTimersByTimeAsync(3500);
    expect(tty.frame()).toContain('after-restart');
    expect(client.closeStream).not.toHaveBeenCalled();
  });

  it('falls back to attach-only after server loss and subscribes again on recovery', async () => {
    client.approvals = [approval(alpha, 'pending-alpha', 'approval before outage')];
    await start('approval before outage');
    client.serverStatus = null;
    client.panes = [pane(beta, 'local-pane')];
    client.events?.onStatus?.('reconnecting', { attempt: 3, recommendPolling: true });
    await vi.advanceTimersByTimeAsync(4000);
    expect(tty.frame()).not.toContain('attach only');
    await vi.advanceTimersByTimeAsync(10_000);

    expect(tty.frame()).toContain('server not running: attach only');
    expect(tty.frame()).toContain('local-pane');
    expect(tty.frame()).not.toContain('approval before outage');
    expect(client.closeStream).toHaveBeenCalledTimes(1);
    tty.key('p');
    expect(tty.frame()).toContain('sending a prompt needs the server');
    tty.key(' ');

    client.serverStatus = { baseUrl: 'http://127.0.0.1:39999', instance: '', version: '2.0.0' };
    client.sessions = [session(beta, 'server-back')];
    client.approvals = [];
    await vi.advanceTimersByTimeAsync(10_000);
    expect(tty.frame()).toContain('server-back');
    expect(tty.frame()).toContain('v2.0.0');
    expect(tty.frame()).not.toContain('attach only');
    expect(client.subscribeEvents).toHaveBeenCalledTimes(2);
  });

  it('closes only the confirmed session after a refresh removes its row', async () => {
    await start();
    tty.key(`${esc}2x`);
    expect(tty.frame()).toContain('Kill session');
    expect(tty.frame()).toMatch(/Kill session[\s\S]*beta[\s\S]*press y to kill/);
    expect(client.deleteSession).not.toHaveBeenCalled();

    client.sessions = [session(alpha, 'remaining-row')];
    const deleted = Promise.withResolvers<void>();
    client.deleteSession.mockReturnValueOnce(deleted.promise);
    resync();
    await vi.advanceTimersByTimeAsync(3000);
    expect(tty.frame()).toContain('remaining-row');
    expect(client.deleteSession).not.toHaveBeenCalled();

    tty.key('y');
    expect(client.deleteSession.mock.calls).toEqual([[beta]]);
    deleted.reject(new Error('session already closed'));
    await waitForFrame('could not kill beta: session already closed');
  });

  it('reports a successful close only after deletion and refresh', async () => {
    await start();
    client.deleteSession.mockImplementationOnce(async () => {
      client.sessions = [session(beta, 'beta')];
    });
    tty.key('xy');
    await waitForFrame('killed alpha');
    expect(client.deleteSession.mock.calls).toEqual([[alpha]]);
    expect(tty.frame()).toMatch(/^>.*beta/m);
  });

  it('keeps the prompt target when the list changes and shows a delivery failure', async () => {
    await start();
    tty.key('p');
    expect(tty.frame().split('\n').at(-1)).toMatch(/^ *>/);
    tty.key(`  check statuz\x7fs  `);
    client.sessions = [session(beta, 'remaining-row')];
    resync();
    await vi.advanceTimersByTimeAsync(3000);
    expect(tty.frame()).toContain('remaining-row');

    client.sendInput.mockRejectedValueOnce(new Error('pane closed'));
    tty.key(enter);
    expect(client.sendInput.mock.calls).toEqual([[alpha, 'check status']]);
    await waitForFrame('could not send that prompt: pane closed');
    expect(tty.frame()).not.toMatch(/\bsent\b/);
  });

  it('answers the selected approval and leaves its replacement intact on a stale response', async () => {
    client.approvals = [approval(alpha, 'alpha-dialog', 'alpha action'), approval(beta, 'old-beta', 'beta action')];
    await start();
    tty.key(down);
    expect(tty.frame()).toContain('beta action');
    const answer = Promise.withResolvers<TuiAnswerResult>();
    client.answerApproval.mockReturnValueOnce(answer.promise);
    tty.key('2');
    expect(client.answerApproval.mock.calls).toEqual([['old-beta', { action: 'option', option: 2 }]]);

    client.approvals = [approval(beta, 'new-beta', 'replacement action')];
    answer.resolve({ ok: false, reason: 'gone', message: 'stale dialog' });
    await waitForFrame('that dialog is no longer on screen');
    tty.key(' ');
    expect(tty.frame()).toContain('replacement action');
    expect(tty.frame()).not.toMatch(/requests: beta action/);
    expect(client.answerApproval).toHaveBeenCalledTimes(1);
  });

  it.each(['success', 'error'] as const)('keeps a new prompt open after an older approval %s', async (outcome) => {
    client.approvals = [approval(alpha, 'alpha-dialog', 'alpha action')];
    await start();
    const answer = Promise.withResolvers<TuiAnswerResult>();
    client.answerApproval.mockReturnValueOnce(answer.promise);
    tty.key('y');
    expect(client.answerApproval.mock.calls).toEqual([['alpha-dialog', { action: 'approve' }]]);
    tty.key('pkeep this draft');
    expect(tty.frame()).toContain('keep this draft');

    client.approvals = [];
    if (outcome === 'success') answer.resolve({ ok: true, id: 'alpha-dialog', sessionId: alpha, action: 'approve' });
    else answer.reject(new Error('old approval request failed'));
    await vi.advanceTimersByTimeAsync(0);
    expect(tty.frame()).toContain('keep this draft');
    tty.key(enter);
    expect(client.sendInput.mock.calls).toEqual([[alpha, 'keep this draft']]);
  });

  it('drops an older approval response after a newer answer has already been shown', async () => {
    client.approvals = [approval(alpha, 'alpha-dialog', 'alpha action'), approval(beta, 'beta-dialog', 'beta action')];
    await start();
    const old = Promise.withResolvers<TuiAnswerResult>();
    client.answerApproval.mockReturnValueOnce(old.promise);
    client.answerApproval.mockResolvedValueOnce({ ok: true, id: 'beta-dialog', sessionId: beta, action: 'approve' });
    tty.key(`y${down}y`);
    expect(client.answerApproval.mock.calls).toEqual([
      ['alpha-dialog', { action: 'approve' }],
      ['beta-dialog', { action: 'approve' }],
    ]);
    await waitForFrame('answered beta');
    tty.key(' ');
    old.reject(new Error('old approval request failed'));
    await vi.advanceTimersByTimeAsync(0);
    expect(tty.frame()).toContain('beta action');
    expect(tty.frame()).not.toContain('old approval request failed');
  });
});

describe('dashboard overlays and attach', () => {
  it('ignores old search replies while a new query is still debouncing', async () => {
    const first = Promise.withResolvers<SearchResponseData>();
    client.search.mockReturnValueOnce(first.promise).mockResolvedValueOnce(searchResult(beta, 'new hit'));
    await start();
    tty.key('/a');
    await vi.waitFor(() => expect(client.search).toHaveBeenCalledTimes(1));
    tty.key('b');
    first.resolve(searchResult(alpha, 'obsolete hit'));
    await vi.advanceTimersByTimeAsync(0);
    expect(tty.frame()).not.toContain('obsolete hit');
    await waitForFrame('new hit');
    expect(client.search.mock.calls.map(([query]) => query)).toEqual(['a', 'ab']);
    tty.key(enter);
    expect(tty.frame()).toMatch(/^>.*beta/m);
  });

  it('moves through search results and keeps Enter from choosing results for an edited query', async () => {
    const results = searchResult(alpha, 'alpha hit');
    results.groups[0].results.push(...searchResult(beta, 'beta hit').groups[0].results);
    results.totalResults = 2;
    client.search.mockResolvedValueOnce(results);
    await start();
    tty.key('/a');
    await waitForFrame('2 results');
    tty.key(down);
    expect(tty.frame()).toMatch(/> beta hit/);
    tty.key(up);
    expect(tty.frame()).toMatch(/> alpha hit/);
    tty.key(`b${enter}`);
    expect(tty.frame()).toContain('Search');
    expect(tty.frame()).not.toContain('alpha hit');
  });

  it('scrolls the digest with End and Home and closes it with q', async () => {
    tty.stdout.rows = 10;
    await start();
    tty.key('g');
    await waitForFrame('review 01');
    tty.key(end);
    expect(tty.frame()).toContain('24 more');
    expect(tty.frame()).not.toContain('review 01');
    tty.key(home);
    expect(tty.frame()).toContain('review 01');
    expect(tty.frame()).not.toContain('24 more');
    tty.key('q');
    expect(tty.frame()).not.toContain('Away digest');
    expect(client.close).not.toHaveBeenCalled();
  });

  it('keeps a reopened digest when an older request completes', async () => {
    const old = Promise.withResolvers<AwayDigestResponse>();
    client.fetchAwayDigest.mockReturnValueOnce(old.promise).mockResolvedValueOnce(digest('current review'));
    await start();
    tty.key('g');
    expect(tty.frame()).toContain('loading...');
    tty.key('qg');
    await waitForFrame('current review 01');
    old.resolve(digest('obsolete review'));
    await vi.advanceTimersByTimeAsync(0);
    expect(tty.frame()).toContain('current review 01');
    expect(tty.frame()).not.toContain('obsolete review');
  });

  it('filters the case and CLI pickers, then starts and attaches to the returned session', async () => {
    client.sessions[0].name = 'w3-demo';
    client.quickStart.mockImplementationOnce(async () => {
      showFresh('w4-demo');
      return { sessionId: fresh };
    });
    await start('w3-demo');
    tty.key('n');
    await waitForFrame('Pick a case');
    tty.key('demx');
    expect(tty.frame()).toContain('nothing to choose');
    tty.key(`\x7f${enter}`);
    expect(tty.frame()).toContain('new session in demo');
    tty.key('shell');
    expect(tty.frame()).toContain('plain shell');
    tty.key(enter);
    await waitForFrame('detached from w4-demo');
    expect(client.quickStart.mock.calls).toEqual([[{ caseName: 'demo', mode: 'shell', sessionName: 'w4-demo' }]]);
    expect(attachCalls()).toEqual(['-L', socket, 'attach-session', '-t', 'codeman-dddd4444']);
    expect(tty.stdin.setRawMode.mock.calls).toEqual([[true], [false], [true]]);
  });

  it.each(['success', 'error'] as const)(
    'keeps a reopened picker after a canceled case request returns %s',
    async (outcome) => {
      const old = Promise.withResolvers<CaseInfo[]>();
      client.fetchCases.mockReturnValueOnce(old.promise);
      await start();
      tty.key('n');
      expect(tty.frame()).toContain('loading cases');
      tty.key(esc);
      await vi.advanceTimersByTimeAsync(50);
      tty.key('n');
      await waitForFrame('Pick a case');
      if (outcome === 'success') old.resolve([{ name: 'obsolete', path: '/tmp/obsolete' }]);
      else old.reject(new Error('old case request failed'));
      await vi.advanceTimersByTimeAsync(0);
      expect(tty.frame()).toContain('Pick a case');
      tty.key(down);
      expect(tty.frame()).toMatch(/> demo/);
    }
  );

  it('resumes a past conversation and attaches to the new pane', async () => {
    client.sessions.push({
      ...session(past, 'past-work'),
      sources: ['transcript'],
    });
    client.resumeSession.mockImplementationOnce(async () => {
      showFresh('resumed-work');
      return fresh;
    });
    await start();
    tty.key(`3${enter}`);
    await waitForFrame('detached from resumed-work');
    expect(client.resumeSession.mock.calls).toEqual([
      [{ workingDir: '/tmp/demo', resumeSessionId: past, sessionName: 'past-work' }],
    ]);
    expect(attachCalls()).toEqual(['-L', socket, 'attach-session', '-t', 'codeman-dddd4444']);
  });

  it('restores the terminal and exits with failure if a nested switch is interrupted', async () => {
    writeFileSync(executable, '#!/bin/sh\nprintf "%s\\n" "$@" >> "$TUI_FAKE_TMUX_LOG"\nkill -s TERM "$$"\n', {
      mode: 0o700,
    });
    const runOptions = options();
    const exited = runTui({ ...runOptions, env: { ...runOptions.env, TMUX: `/tmp/${socket},1,0` } });
    await waitForFrame('alpha');
    tty.key(enter);
    await expect(exited).resolves.toBe(1);
    expect(stderr).toContain('tmux attach failed: SIGTERM');
    expect(attachCalls()).toEqual(['-L', socket, 'switch-client', '-t', 'codeman-aaaa1111']);
    expect(tty.chunks.at(-1)).toBe(restored);
    expect(tty.stdin.setRawMode.mock.calls).toEqual([[true], [false]]);
  });

  it('reports a nonzero attach exit as an error after restoring the dashboard and tmux options', async () => {
    setAttachExit(7);
    await start();
    tty.key(enter);
    await waitForFrame('tmux attach failed');
    expect(tty.frame()).toContain('7');
    expect(tty.frame()).not.toContain('detached from alpha');
    expect(tty.chunks).toContain(restored);
    expect(tty.stdin.setRawMode.mock.calls).toEqual([[true], [false], [true]]);
    expect(client.muxCommand.mock.calls.some(([, args]) => args.slice(-2).join(' ') === 'status off')).toBe(true);
  });

  it('filters terminal controls in the dashboard name and preview tail', async () => {
    const title = '\x1b]0;hidden-title\x07';
    const clear = '\x1b[2J';
    client.sessions[0].name = `al${title}pha`;
    client.fetchTerminalTail.mockResolvedValue(`pane gone\rpane ${clear}${title}ready`);
    await start('pane ready');
    expect(tty.frame()).toContain('alpha');
    expect(tty.chunks.join('')).not.toMatch(/pane gone|hidden-title|\x1b\[2J/);
    tty.key(enter);
    await waitForFrame('detached from alpha');
    const banners = client.muxCommand.mock.calls
      .filter(([, args]) => args.includes('set-option') && args.includes('status-format[0]'))
      .map(([, args]) => args.at(-1));
    expect(banners.join(' ')).toContain('alpha');
    expect(banners.join(' ')).not.toContain('hidden-title');
  });
});

describe('terminal lifetime', () => {
  it.each(['q', 'SIGINT', 'SIGTERM'] as const)('restores terminal and cancels live work on %s', async (exit) => {
    client.sessions[0].isWorking = true;
    const { exited } = await start('pane ready');
    client.events?.onStatus?.('reconnecting', { attempt: 3, recommendPolling: true });
    resync();
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(3);

    if (exit === 'q') tty.key(exit);
    else tuiListeners(exit)[0]?.(exit);
    await expect(exited).resolves.toBe(0);
    expect(tty.chunks.at(-1)).toBe(restored);
    expect(tty.stdin.setRawMode.mock.calls).toEqual([[true], [false]]);
    expect(tty.stdin.isPaused()).toBe(true);
    expect(tty.stdin.listenerCount('data')).toBe(0);
    expect(tty.stdout.listenerCount('resize')).toBe(0);
    expect(client.closeStream).toHaveBeenCalledTimes(1);
    expect(client.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    for (const event of events) expect(tuiListeners(event)).toHaveLength(0);
  });

  it('can exit while the first refresh is still pending', async () => {
    const pending = Promise.withResolvers<UnifiedSessionItem[]>();
    client.fetchUnifiedSessions.mockReturnValueOnce(pending.promise);
    const { exited } = await start('test-host');
    let code: number | undefined;
    void exited.then((result) => {
      code = result;
    });
    tty.key('q');
    expect(tty.chunks.at(-1)).toBe(restored);
    await vi.advanceTimersByTimeAsync(0);
    expect(code).toBe(0);
    pending.resolve(client.sessions);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.subscribeEvents).not.toHaveBeenCalled();
    await expect(exited).resolves.toBe(0);
  });

  it('restores the terminal and closes the stream before a fatal exit', async () => {
    await start();
    const sentinel = new Error('intercepted exit');
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw sentinel;
    });
    const failure = new Error('fatal test error');
    expect(() => tuiListeners('uncaughtException')[0]?.(failure, 'uncaughtException')).toThrow(sentinel);
    expect(exit).toHaveBeenCalledWith(1);
    expect(tty.chunks.at(-1)).toBe(restored);
    expect(tty.stdin.setRawMode.mock.calls).toEqual([[true], [false]]);
    expect(stderr).toContain('codeman tui: fatal test error');
    expect(client.closeStream).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('restores tmux options without attaching when a signal arrives during handoff', async () => {
    await start();
    const prepared = Promise.withResolvers<Record<string, string>>();
    const snapshot = vi.spyOn(client, 'readSessionOptions').mockReturnValueOnce(prepared.promise);
    const restore = vi.spyOn(client, 'restoreSessionOptions');
    tty.key(enter);
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalled());
    tuiListeners('SIGTERM')[0]?.('SIGTERM');
    prepared.resolve({ status: 'off' });
    await vi.waitFor(() => expect(restore).toHaveBeenCalledWith('codeman-aaaa1111', { status: 'off' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(attachCalls()).toEqual([]);
    expect(tty.chunks.at(-1)).toBe(restored);
    expect(tty.stdin.setRawMode.mock.calls).toEqual([[true], [false]]);
  });

  it('cancels the pending pane poll when quitting during resume', async () => {
    client.sessions = [{ ...session(past, 'past-work'), sources: ['transcript'] }];
    await start('past-work');
    const delays = vi.spyOn(timers, 'setTimeout');
    tty.key(enter);
    await vi.waitFor(() => expect(delays).toHaveBeenCalledTimes(1));
    expect(client.enumerateTmuxSessions).toHaveBeenCalledTimes(2);
    const completed = vi.fn();
    void delays.mock.results[0]?.value.then(() => completed('elapsed'), completed);
    tuiListeners('SIGTERM')[0]?.('SIGTERM');
    await vi.advanceTimersByTimeAsync(0);
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ name: 'AbortError' }));
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.enumerateTmuxSessions).toHaveBeenCalledTimes(2);
    expect(attachCalls()).toEqual([]);
  });

  it('does not arm an Escape timer for bytes buffered after quit', async () => {
    const { exited } = await start();
    tty.key(`q${esc}`);
    await expect(exited).resolves.toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not subscribe after a pending reconnect completes following exit', async () => {
    client.serverStatus = null;
    const { exited } = await start('alpha');
    const probe = Promise.withResolvers<TuiServerInfo | null>();
    client.connect.mockReturnValueOnce(probe.promise);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.connect).toHaveBeenCalledTimes(2);
    tty.key('q');
    await expect(exited).resolves.toBe(0);
    probe.resolve({ baseUrl: 'http://127.0.0.1:39999', instance: '' });
    await vi.advanceTimersByTimeAsync(0);
    expect(client.subscribeEvents).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('noninteractive TUI entry points', () => {
  it('lists local panes with numbered plain text and an attach-only warning', async () => {
    client.serverStatus = null;
    client.panes = [pane(alpha, 'local-alpha')];
    tty.stdout.isTTY = false;
    expect(await runTuiList(options())).toBe(0);
    expect(tty.chunks.join('')).toMatch(/^\s*1\s+\S+\s+local-alpha/m);
    expect(stderr).toContain('server not running: listing tmux sessions only');
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it('cleans names, paths and target errors before writing plain output', async () => {
    const title = '\x1b]0;hidden-title\x07';
    client.sessions = [{ ...session(alpha, `alpha${title}`), workingDir: `/tmp/alpha\x1b[2J/` }];
    expect(await runTuiList(options())).toBe(0);
    const output = tty.chunks.join('');
    expect(output).toMatch(/^\s*1\s+idle\s+alpha\s+\/tmp\/alpha\//m);
    expect(output).not.toMatch(/hidden-title|\x1b\[2J/);

    expect(await runTuiAttach(`absent${title}`, options())).toBe(1);
    expect(stderr).toContain('there is no session named absent');
    expect(stderr).not.toContain('hidden-title');
  });

  it.each([
    ['2', beta, 0],
    ['alpha', alpha, 7],
  ] as const)('attaches to %s and returns the child exit status', async (target, id, code) => {
    setAttachExit(code);
    expect(await runTuiAttach(target, options())).toBe(code);
    expect(stderr).toBe(code === 0 ? '' : 'tmux attach failed: exit status 7\n');
    expect(attachCalls()).toEqual(['-L', socket, 'attach-session', '-t', `codeman-${id.slice(0, 8)}`]);
    expect(tty.chunks.join('')).toContain('detaches and leaves the session running');
    expect(tty.stdin.setRawMode).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it('returns failure when the attach child is terminated by a signal', async () => {
    writeFileSync(executable, '#!/bin/sh\nkill -s TERM "$$"\n', { mode: 0o700 });
    expect(await runTuiAttach('alpha', options())).toBe(1);
    expect(stderr).toContain('tmux attach failed: SIGTERM');
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it('reports a missing attach executable and returns 1', async () => {
    unlinkSync(executable);
    expect(await runTuiAttach(1, options())).toBe(1);
    expect(stderr).toContain('ENOENT');
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it('returns 1 for rejected credentials in either fast path', async () => {
    if (client.serverStatus) client.serverStatus.authRequired = true;
    expect(await runTuiList(options())).toBe(1);
    expect(await runTuiAttach(1, options())).toBe(1);
    expect(stderr).toContain('rejected these credentials');
    expect(tty.chunks).toEqual([]);
    expect(attachCalls()).toEqual([]);
    expect(client.close).toHaveBeenCalledTimes(2);
  });
});
