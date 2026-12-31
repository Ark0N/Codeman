/**
 * @fileoverview The chat view (chat-view.js): a session's conversation as its main view.
 *
 * What is pinned, and why:
 * - The pure helpers (`CodemanChatView` in constants.js): keep-warm turns are never drawn, a
 *   growing thread appends instead of redrawing, long prompts fold, and Enter sends only where
 *   the plan says it does.
 * - Which sessions can show it comes from `window.__codemanChatViewModes` (the transcript
 *   capability), and remote and adopted sessions never do.
 * - The chat view covers the terminal without removing it, and a session remembers its view.
 * - A send goes through `POST /api/sessions/:id/input` with `useMux: true`: the WebSocket path
 *   writes raw bytes and never arms the server's Enter re-press. A retried request carries the
 *   same `clientId` and `seq`, so the server applies it once, and a refused one keeps the text.
 * - A dialog in the pane shows the "waiting in the terminal" notice, and nothing is sent while
 *   it waits: the text and the Enter would go into the dialog.
 * - Codeman's own keep-alive turn shows no status line and no Stop button.
 * - The toggle chord is swallowed by the xterm key handler, so it never types into the session.
 *
 * The real constants.js and chat-view.js run inside a JSDOM window.
 *
 * Port: none.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { CLAUDE_BUILTIN_COMMANDS } from '../src/claude-slash-commands.js';
import { parseDialogOptions } from '../src/web/approval-inbox.js';
import {
  ASK_USER_EDITING_FRAME,
  ASK_USER_MULTI_SELECT_FRAME,
  ASK_USER_QUESTION_FRAME,
  ASK_USER_SINGLE_FRAME,
  ASK_USER_WIZARD_FRAME,
  LIVE_DIALOG_FRAME,
  PLAN_APPROVAL_EDITING_FRAME,
  PLAN_APPROVAL_FRAME,
} from './fixtures/claude-approval-frames.js';

const read = (name: string) => readFileSync(resolve(import.meta.dirname, '../src/web/public', name), 'utf8');

type Msg = { role: string; text: string; turn?: number; keepAlive?: boolean; queued?: boolean; kind?: string };

interface ChatHelpers {
  visibleMessages: (m: unknown) => Msg[];
  messageKey: (m: Msg) => string;
  renderPlan: (a: string[], b: string[]) => { mode: string; from?: number };
  promptFold: (t: string) => { folded: boolean; head: string; totalLines: number };
  promptText: (t: string) => string;
  promptCount: (m: Msg[], t: string) => number;
  pendingConfirmed: (p: { text: string; baseline: number }, m: Msg[]) => boolean;
  elapsed: (ms: number) => string;
  enterSends: (ev: Record<string, unknown>, touch: boolean) => boolean;
  sendPayload: (v: string) => string | null;
  slashQuery: (value: string, caret?: number) => string | null;
  slashMatches: (commands: { name: string; description?: string }[], query: string) => { name: string }[];
  slashTypedWhole: (commands: { name: string }[], query: string) => boolean;
  slashIntent: (value: string, commands?: { name: string }[]) => { kind: string; name: string; bare: boolean } | null;
  opensTerminal: (commands: unknown, intent: { name: string; bare: boolean } | null) => boolean;
}

function loadHelpers(): ChatHelpers {
  const context = vm.createContext({ window: {}, globalThis: {} });
  vm.runInContext(read('constants.js'), context, { filename: 'constants.js' });
  return (context.window as { CodemanChatView: ChatHelpers }).CodemanChatView;
}

describe('CodemanChatView helpers', () => {
  const h = loadHelpers();

  it('leaves out keep-warm turns and messages without text', () => {
    const shown = h.visibleMessages([
      { role: 'user', text: 'Fix it', turn: 1 },
      { role: 'assistant', text: 'Done.', turn: 1 },
      { role: 'user', text: 'nudge', turn: 2, keepAlive: true },
      { role: 'assistant', text: 'ok', turn: 2, keepAlive: true },
      { role: 'assistant', text: '   ', turn: 3 },
      null,
    ]);
    expect(shown.map((m) => m.text)).toEqual(['Fix it', 'Done.']);
    expect(h.visibleMessages(undefined)).toEqual([]);
  });

  it('appends when the thread only grew, and redraws when it changed', () => {
    expect(h.renderPlan(['a', 'b'], ['a', 'b'])).toEqual({ mode: 'none' });
    expect(h.renderPlan(['a', 'b'], ['a', 'b', 'c'])).toEqual({ mode: 'append', from: 2 });
    expect(h.renderPlan([], ['a'])).toEqual({ mode: 'append', from: 0 });
    expect(h.renderPlan(['a', 'b'], ['a', 'x', 'c'])).toEqual({ mode: 'replace' });
    expect(h.renderPlan(['a', 'b'], ['a'])).toEqual({ mode: 'replace' });
  });

  it('keys a message by role, turn and text', () => {
    const a = h.messageKey({ role: 'user', text: 'hi', turn: 1 });
    expect(h.messageKey({ role: 'user', text: 'hi', turn: 1 })).toBe(a);
    expect(h.messageKey({ role: 'user', text: 'hi', turn: 2 })).not.toBe(a);
    expect(h.messageKey({ role: 'assistant', text: 'hi', turn: 1 })).not.toBe(a);
  });

  it('folds a prompt over 12 lines to its first 6, and one enormous line too', () => {
    const short = Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n');
    expect(h.promptFold(short).folded).toBe(false);
    const long = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
    const fold = h.promptFold(long);
    expect(fold.folded).toBe(true);
    expect(fold.totalLines).toBe(30);
    expect(fold.head.split('\n')).toHaveLength(6);
    const wide = h.promptFold('x'.repeat(5000));
    expect(wide.folded).toBe(true);
    expect(wide.head.length).toBeLessThanOrEqual(801);
  });

  it('sends on Enter on a desktop, never during an IME composition or with Shift', () => {
    expect(h.enterSends({ key: 'Enter' }, false)).toBe(true);
    expect(h.enterSends({ key: 'Enter', shiftKey: true }, false)).toBe(false);
    expect(h.enterSends({ key: 'Enter', altKey: true }, false)).toBe(false);
    expect(h.enterSends({ key: 'Enter', isComposing: true }, false)).toBe(false);
    expect(h.enterSends({ key: 'Enter', keyCode: 229 }, false)).toBe(false);
    expect(h.enterSends({ key: 'a' }, false)).toBe(false);
  });

  it('adds a line on Enter on a touch device, where only Send or Ctrl+Enter sends', () => {
    expect(h.enterSends({ key: 'Enter' }, true)).toBe(false);
    expect(h.enterSends({ key: 'Enter', ctrlKey: true }, true)).toBe(true);
    expect(h.enterSends({ key: 'Enter', metaKey: true }, true)).toBe(true);
  });

  it("unwraps Claude Code's pasted_content tag so a pasted prompt keeps its lines", () => {
    expect(h.promptText('<pasted_content id="a9da">\nline 1\nline 2\n</pasted_content>')).toBe('line 1\nline 2');
    expect(h.promptText('before <pasted_content>x</pasted_content> after')).toBe('before x after');
    // Claude Code 2.1.331 repeats the id on the closing tag.
    expect(h.promptText('<pasted_content id="a9da">\nA\nB\n</pasted_content id="a9da">')).toBe('A\nB');
    expect(h.promptText('a <pasted_content id="1"> left open')).toBe('a <pasted_content id="1"> left open');
    expect(h.promptText('plain')).toBe('plain');
  });

  it('confirms a pending prompt only once a NEW copy of it is in the transcript', () => {
    const msgs: Msg[] = [
      { role: 'user', text: 'again', turn: 1 },
      { role: 'assistant', text: 'again', turn: 1 },
      { role: 'user', text: '<pasted_content id="1">\nline a\nline b\n</pasted_content id="1">', turn: 2 },
    ];
    expect(h.promptCount(msgs, 'again')).toBe(1);
    expect(h.promptCount(msgs, 'line a\r\nline b  ')).toBe(1);
    // A `!` command's transcript copy has no space after the `!`; any other text keeps its spaces.
    expect(h.promptCount([{ role: 'user', text: '!git status' }], '!  git status')).toBe(1);
    expect(h.promptCount([{ role: 'user', text: 'a ! b' }], 'a !b')).toBe(0);
    expect(h.promptCount([{ role: 'user', text: '<b>bold</b>' }], '<b>bold</b>')).toBe(1);
    expect(h.pendingConfirmed({ text: 'again', baseline: 1 }, msgs)).toBe(false);
    expect(h.pendingConfirmed({ text: 'again', baseline: 0 }, msgs)).toBe(true);
    expect(h.pendingConfirmed({ text: 'missing', baseline: 0 }, msgs)).toBe(false);
  });

  it('formats the running time like the CLI', () => {
    expect(h.elapsed(0)).toBe('0s');
    expect(h.elapsed(14_900)).toBe('14s');
    expect(h.elapsed(125_000)).toBe('2m 05s');
    expect(h.elapsed(3_780_000)).toBe('1h 03m');
    expect(h.elapsed(-5)).toBe('0s');
  });

  it('builds the pane payload: newlines kept, trailing space dropped, one submitting CR', () => {
    expect(h.sendPayload('hello')).toBe('hello\r');
    expect(h.sendPayload('a\r\nb\n\n  ')).toBe('a\nb\r');
    expect(h.sendPayload('  \n ')).toBeNull();
    expect(h.sendPayload('')).toBeNull();
  });

  it('strips bracketed-paste markers, so a pasted end marker cannot end the paste early', () => {
    expect(h.sendPayload('a\x1b[201~b')).toBe('ab\r');
    expect(h.sendPayload('a\x1b[200~b')).toBe('ab\r');
    // One pass over this leaves an end marker behind: the strip repeats until none is left.
    expect(h.sendPayload('x\x1b[20\x1b[201~1~y')).toBe('xy\r');
  });
});

describe('slash command helpers', () => {
  const h = loadHelpers();

  it('reads the word after / only while the caret is still in the first word', () => {
    expect(h.slashQuery('/', 1)).toBe('');
    expect(h.slashQuery('/rev', 4)).toBe('rev');
    expect(h.slashQuery('/review the diff', 3)).toBe('review');
    expect(h.slashQuery('/review the diff', 10)).toBeNull();
    expect(h.slashQuery('hello /rev', 10)).toBeNull();
    expect(h.slashQuery(' /rev', 4)).toBeNull();
  });

  it('takes a query for a whole command name when a command has it, hidden or not, or it ends a conversation', () => {
    const list = [{ name: 'diff', hidden: true }, { name: 'Compact' }];
    expect(h.slashTypedWhole(list, 'diff')).toBe(true);
    expect(h.slashTypedWhole(list, 'COMPACT')).toBe(true);
    for (const name of ['quit', 'exit', 'new', 'reset']) expect(h.slashTypedWhole([], name)).toBe(true);
    expect(h.slashTypedWhole(list, 'dif')).toBe(false);
    expect(h.slashTypedWhole(list, '')).toBe(false);
    expect(h.slashTypedWhole(null as never, 'x')).toBe(false);
  });

  it('confirms a pending slash command by its transcript copy whatever whitespace follows its name', () => {
    const copy = [{ role: 'user', text: '/review-loop PR 12' }];
    expect(h.promptCount(copy, '/review-loop  PR 12')).toBe(1);
    expect(h.promptCount(copy, '/review-loop\nPR 12')).toBe(1);
    expect(h.promptCount(copy, '/review-loop\tPR 12')).toBe(1);
    expect(h.promptCount([{ role: 'user', text: '/review-loop a  b' }], '/review-loop a  b')).toBe(1);
    expect(h.promptCount(copy, '/review-loop PR  12')).toBe(0);
  });

  it('ranks an exact name, then name prefixes, word prefixes, substrings and descriptions', () => {
    const commands = [
      { name: 'anthropic-skills:pdf', description: 'PDF files' },
      { name: 'code-review', description: 'Review the diff' },
      { name: 'compact', description: 'Summarize the conversation' },
      { name: 'dual-review', description: 'Two reviewers' },
      { name: 'preview', description: '' },
      { name: 'review', description: '' },
      { name: 'reviewer-notes', description: '' },
      { name: 'skills', description: 'List available skills' },
    ];
    expect(h.slashMatches(commands, 'review').map((c) => c.name)).toEqual([
      'review',
      'reviewer-notes',
      'code-review',
      'dual-review',
      'preview',
    ]);
    expect(h.slashMatches(commands, 'PDF').map((c) => c.name)).toEqual(['anthropic-skills:pdf']);
    expect(h.slashMatches(commands, 'conversation').map((c) => c.name)).toEqual(['compact']);
    // A description counts only where one of its words starts with the query.
    expect(h.slashMatches(commands, 'ers')).toEqual([]);
    expect(h.slashMatches(commands, 'two').map((c) => c.name)).toEqual(['dual-review']);
    expect(h.slashMatches(commands, 'iew').map((c) => c.name)).toEqual([
      'code-review',
      'dual-review',
      'preview',
      'review',
      'reviewer-notes',
    ]);
    expect(h.slashMatches(commands, '')).toHaveLength(commands.length);
    expect(h.slashMatches(commands, 'zzz')).toEqual([]);
    const hidden = { name: 'theme', description: '', hidden: true };
    expect(h.slashMatches([...commands, hidden], 'theme')).toEqual([]);
    expect(h.slashMatches([...commands, hidden], '')).toHaveLength(commands.length);
  });
});

// ─── The module in a DOM ──────────────────────────────────────────────────────

type Api = ReturnType<typeof vi.fn>;

interface ChatApp {
  activeSessionId: string | null;
  sessions: Map<string, Record<string, unknown>>;
  pendingHooks: Map<string, Set<string>>;
  _api: Api;
  _apiJson: Api;
  showToast: Api;
  _sendInputAsync: Api;
  loadAppSettingsFromStorage: () => Record<string, unknown>;
  _admitPromptAttachments?: Api;
  _uploadAndInsertImages?: Api;
  _chatViewAttach: (files: File[]) => Promise<void>;
  _chatViewReload: () => void;
  onChatViewTurnEvent: (id: string, idle: boolean, keepAlive?: boolean) => void;
  chatViewEligible: (id: string) => boolean;
  chatViewModeFor: (id: string) => string;
  setChatViewMode: (id: string, mode: string) => void;
  onChatViewActiveSession: (id: string) => void;
  onChatViewHooksChanged: (id: string) => void;
  _onChatViewTranscriptUpdate: (d: { sessionId: string }) => void;
  _chatViewFetch: () => Promise<void>;
  _chatViewSend: () => Promise<void>;
  _chatViewForget: (id: string) => void;
  _chatViewPruneModes: (ids: Set<string>) => void;
  _chatViewHide: () => void;
  _chatViewRenderStatus: () => void;
  shouldToggleChatViewFromShortcut: (e: Partial<KeyboardEvent>) => boolean;
  _chatViewSlashUpdate: () => void;
  _chatView: {
    slashMenu: HTMLElement;
    root: HTMLElement;
    toggle: HTMLElement;
    scroller: HTMLElement;
    thread: HTMLElement;
    dialog: HTMLElement;
    input: HTMLTextAreaElement;
    jumpBtn: HTMLButtonElement;
    sendBtn: HTMLButtonElement;
    stopBtn: HTMLButtonElement;
    status: HTMLElement;
    statusText: HTMLElement;
    statusTimer: unknown;
    stuck: boolean;
    readerScrollUntil: number;
  };
}

/** `realApp` puts the module on the shipped CodemanApp (app.js) in place of an empty class. */
function loadModule(opts: { messages?: Msg[][]; realApp?: boolean } = {}) {
  const dom = new JSDOM(
    `<!doctype html><body><input type="file" id="attachFileInput" accept="image/*,.pdf">
     <div class="terminal-wrap"><div id="terminalContainer"></div><textarea id="cjkInput"></textarea></div></body>`,
    { runScripts: 'outside-only', pretendToBeVisual: true, url: 'http://localhost/' }
  );
  const win = dom.window as unknown as Window & { eval: (s: string) => unknown; [k: string]: unknown };
  win.__codemanChatViewModes = ['claude'];
  // The window has a Date of its own. Tie it to the test's clock, so vi.setSystemTime reaches
  // the module's elapsed times.
  (win.Date as DateConstructor).now = () => Date.now();
  const appSource = opts.realApp ? read('app.js') : 'class CodemanApp {}';
  if (opts.realApp) {
    win.MobileDetection = {
      isHandheldDevice: () => false,
      isTouchDevice: () => false,
      getDeviceType: () => 'desktop',
    };
  }
  // app.js starts the whole page on DOMContentLoaded, which a test of one handler must not do.
  const { addEventListener } = win.document;
  win.document.addEventListener = () => {};
  win.eval(`${read('constants.js')}\n${appSource}\nwindow.CodemanApp = CodemanApp;`);
  win.document.addEventListener = addEventListener;
  win.eval(read('chat-view.js'));
  const proto = (win.CodemanApp as { prototype: object }).prototype;

  const pages = [...(opts.messages ?? [[]])];
  const app = Object.assign(Object.create(proto), {
    activeSessionId: 's1',
    sessions: new Map<string, Record<string, unknown>>([
      ['s1', { id: 's1', mode: 'claude', status: 'idle' }],
      ['s2', { id: 's2', mode: 'claude', status: 'idle', remote: { hostId: 'h' } }],
      ['s3', { id: 's3', mode: 'claude', status: 'idle', adopt: { target: 'x' } }],
      ['s4', { id: 's4', mode: 'codex', status: 'idle' }],
      ['s5', { id: 's5', mode: 'claude', status: 'idle', docker: { caseName: 'box' } }],
    ]),
    pendingHooks: new Map<string, Set<string>>(),
    loadAppSettingsFromStorage: () => ({}),
    _getResponseViewerAgentLabel: () => 'Claude',
    _buildResponseViewerMessage: (text: string, role: string, _label: string, meta?: { continuation?: boolean }) => {
      const div = win.document.createElement('div');
      div.className = `rv-message rv-msg-${role}`;
      if (meta?.continuation) div.classList.add('rv-msg-cont');
      const body = win.document.createElement('div');
      body.className = 'rv-text';
      body.textContent = text;
      div.appendChild(body);
      return div;
    },
    _bindResponseViewerInteractions: () => {},
    _api: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true }) })),
    _apiJson: vi.fn(async () => ({ messages: pages.length > 1 ? pages.shift() : pages[0] })),
    showToast: vi.fn(),
    _sendInputAsync: vi.fn(),
    terminal: { focus: vi.fn() },
  }) as ChatApp;
  return { dom, win, app };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('inline Chat approvals', () => {
  type Approval = {
    id: string;
    sessionId: string;
    kind: 'permission' | 'question' | 'idle';
    toolName?: string;
    toolSummary?: string;
    message?: string;
    context?: string;
    answerInTerminal?: boolean;
    options?: { n: number; label: string }[];
  };

  const permission: Approval = {
    id: 's1:2',
    sessionId: 's1',
    kind: 'permission',
    toolName: 'Read',
    toolSummary: 'Open project notes',
    context: 'Read project notes?\n1. Allow this read only\n2. Deny',
    options: [
      { n: 1, label: 'Allow this read only' },
      { n: 2, label: 'Deny' },
    ],
  };

  const notification: Approval = {
    id: 's1:3',
    sessionId: 's1',
    kind: 'permission',
    message: 'Claude needs your permission',
  };

  function loadApprovalChat(approvalsInboxEnabled?: boolean) {
    const { app, win } = loadModule();
    win.eval(read('approvals-ui.js'));
    win.eval(read('mobile-overview.js'));
    const settings = { approvalsInboxEnabled };
    const events = app as ChatApp & {
      _onApprovalPending: (item: Approval) => void;
      _onApprovalUpdated: (item: Approval) => void;
      _onApprovalResolved: (item: Approval) => void;
      answerApproval: (id: string, action: string, option: number) => Promise<void>;
      _approvalCardHtml: (item: Approval) => string;
      handleNotificationAction: (action: string, approvalId: string, sessionId: string) => void;
      renderApprovals: () => void;
      seedApprovals: () => Promise<void>;
    };
    Object.assign(events, {
      approvals: new Map(),
      loadAppSettingsFromStorage: () => settings,
      setPendingHook(sessionId: string, hook: string) {
        const hooks = app.pendingHooks.get(sessionId) || new Set<string>();
        hooks.add(hook);
        app.pendingHooks.set(sessionId, hooks);
        app.onChatViewHooksChanged(sessionId);
      },
      clearPendingHooks(sessionId: string, hook: string) {
        app.pendingHooks.get(sessionId)?.delete(hook);
        app.onChatViewHooksChanged(sessionId);
      },
    });
    app.setChatViewMode('s1', 'chat');
    return { app: events, win, settings };
  }

  it('keeps the hook fallback when the setting is absent or disabled, even with a cached approval', () => {
    const { app, settings } = loadApprovalChat();
    const { dialog } = app._chatView;
    app.pendingHooks.set('s1', new Set(['permission_prompt']));
    app._onApprovalPending(permission);
    expect(dialog.hidden).toBe(false);
    expect(dialog.querySelector('.chat-view-dialog-text')?.textContent).toBe(
      'Claude is waiting for your answer in the terminal.'
    );
    expect(dialog.querySelector('.chat-view-approval-answers')).toBeNull();
    expect(dialog.querySelector('details')?.hidden).toBe(true);

    settings.approvalsInboxEnabled = true;
    app.renderApprovals();
    const oldChoice = dialog.querySelector<HTMLButtonElement>('.chat-view-approval-answers button')!;
    expect(oldChoice.textContent).toBe('1. Allow this read only');
    settings.approvalsInboxEnabled = false;
    app.renderApprovals();
    expect(dialog.querySelector('.chat-view-approval-answers')).toBeNull();
    expect(dialog.querySelector('pre')?.textContent).toBe('');
    app._apiJson.mockClear();
    oldChoice.click();
    expect(app._apiJson).not.toHaveBeenCalled();

    const terminal = dialog.querySelector<HTMLButtonElement>('.chat-view-dialog-actions button')!;
    expect(terminal.textContent).toBe('Open terminal');
    terminal.click();
    expect(app.chatViewModeFor('s1')).toBe('terminal');
  });

  it('shows only the active session dialog and retains the hook fallback until choices are parsed', async () => {
    const { app } = loadApprovalChat(true);
    const { dialog } = app._chatView;
    await settle();
    app._apiJson.mockResolvedValueOnce({ approvals: [{ ...permission, id: 'other:1', sessionId: 's5' }] });
    await app.seedApprovals();
    expect(dialog.hidden).toBe(true);
    app._onApprovalPending({ ...permission, kind: 'idle' });
    expect(dialog.hidden).toBe(true);

    app.pendingHooks.set('s1', new Set(['permission_prompt']));
    app._onApprovalPending({ ...permission, options: undefined });
    expect(dialog.hidden).toBe(false);
    expect(dialog.querySelector('.chat-view-dialog-text')?.textContent).toContain('waiting for your answer');
    expect(dialog.querySelector('.chat-view-approval-answers')).toBeNull();
    app._onApprovalUpdated(permission);
    expect(dialog.querySelector('.chat-view-dialog-text')?.textContent).toBe('Read: Open project notes');
    expect(dialog.querySelector('.chat-view-approval-answers button')?.textContent).toBe('1. Allow this read only');
  });

  it('loads existing choices when the inbox is enabled after a hook-only seed', async () => {
    const { app, settings } = loadApprovalChat(false);
    const { dialog } = app._chatView;
    app._apiJson.mockResolvedValueOnce({ approvals: [permission] });
    await app.seedApprovals();
    expect(dialog.hidden).toBe(false);
    expect(dialog.querySelector('.chat-view-approval-answers')).toBeNull();

    app._apiJson.mockClear();
    app._apiJson.mockResolvedValueOnce({ approvals: [permission] });
    settings.approvalsInboxEnabled = true;
    app.renderApprovals();
    await settle();
    expect(app._apiJson).toHaveBeenCalledExactlyOnceWith('/api/approvals');
    expect(dialog.querySelectorAll('.chat-view-approval-answers button')).toHaveLength(2);
  });

  it('deduplicates answers and keeps Send locked when resolution arrives before the answer response', async () => {
    const { app, win } = loadApprovalChat(true);
    const { dialog, input, sendBtn } = app._chatView;
    input.value = 'A draft for after the answer';
    input.dispatchEvent(new win.Event('input'));
    app._onApprovalPending(permission);
    const button = dialog.querySelector<HTMLButtonElement>('.chat-view-approval-answers button')!;

    let finish!: (value: unknown) => void;
    app._apiJson.mockClear();
    app._apiJson.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    button.click();
    // The drawer or a notification can call this method while the Chat answer is pending.
    void app.answerApproval(permission.id, 'option', 2);
    expect(app._apiJson).toHaveBeenCalledExactlyOnceWith('/api/approvals/s1%3A2/answer', {
      method: 'POST',
      body: { action: 'option', option: 1 },
    });
    expect(dialog.querySelector('.chat-view-dialog-text')?.textContent).toBe('Sending answer...');
    expect(dialog.querySelectorAll('.chat-view-approval-answers button:disabled')).toHaveLength(2);
    app._onApprovalResolved(permission);
    expect(sendBtn.disabled).toBe(true);
    finish({ id: permission.id, sessionId: 's1', action: 'option' });
    await settle();
    expect(dialog.hidden).toBe(true);
    expect(sendBtn.disabled).toBe(false);
    expect(input.value).toBe('A draft for after the answer');
  });

  it('keeps choices locked during a failed answer refresh and lets the user retry the restored prompt', async () => {
    const { app } = loadApprovalChat(true);
    const { dialog } = app._chatView;
    app._onApprovalPending(permission);
    app._apiJson.mockResolvedValueOnce(null);
    let finishRefresh!: (value: unknown) => void;
    app._apiJson.mockImplementationOnce(() => new Promise((resolve) => (finishRefresh = resolve)));
    const answer = app.answerApproval(permission.id, 'option', 1);
    await settle();
    expect(dialog.querySelector('.chat-view-dialog-text')?.textContent).toBe('Sending answer...');
    finishRefresh({ approvals: [permission] });
    await answer;
    expect(dialog.querySelectorAll('.chat-view-approval-answers button:enabled')).toHaveLength(2);

    app._apiJson.mockResolvedValueOnce({ id: permission.id, sessionId: 's1', action: 'option' });
    await app.answerApproval(permission.id, 'option', 2);
    expect(dialog.hidden).toBe(true);
  });

  it('opens the terminal while an answer request is still pending', async () => {
    const { app } = loadApprovalChat(true);
    const { dialog } = app._chatView;
    app._onApprovalPending(permission);
    let finish!: (value: unknown) => void;
    app._apiJson.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const answer = app.answerApproval(permission.id, 'option', 1);
    expect(dialog.querySelectorAll('.chat-view-approval-answers button:disabled')).toHaveLength(2);

    const terminal = dialog.querySelector<HTMLButtonElement>('.chat-view-dialog-actions > button')!;
    expect(terminal.disabled).toBe(false);
    terminal.click();
    expect(app.chatViewModeFor('s1')).toBe('terminal');
    finish({ id: permission.id });
    await answer;
  });

  it('renders captured text and choice labels literally in a collapsible prompt', () => {
    const { app } = loadApprovalChat(true);
    const { dialog } = app._chatView;
    const markup = '<img src=x onerror="window.promptMarkupRan=true">';
    const context = `Choose a build\n1. ${markup}`;
    app._onApprovalPending({
      id: 's1:4',
      sessionId: 's1',
      kind: 'question',
      message: markup,
      context,
      options: [{ n: 1, label: markup }],
    });
    const details = dialog.querySelector('details')!;
    expect(details.hidden).toBe(false);
    expect(details.open).toBe(false);
    expect(details.querySelector('summary')?.textContent).toBe('Terminal prompt details');
    details.querySelector('summary')!.click();
    expect(details.open).toBe(true);
    expect(details.querySelector('pre[data-i18n-skip]')?.textContent).toBe(context);
    expect(dialog.querySelector('.chat-view-dialog-text')?.textContent).toBe(markup);
    expect(Array.from(dialog.querySelectorAll('.chat-view-approval-answers button'), (b) => b.textContent)).toEqual([
      `1. ${markup}`,
    ]);
    expect(dialog.querySelector('img, [onerror]')).toBeNull();
    app._onApprovalPending(permission);
    expect(details.open).toBe(false);
  });

  it.each([
    { context: 'Space to toggle selections' },
    { options: [{ n: 1, label: '[ ] Staging' }] },
    { answerInTerminal: true },
  ])('keeps unsupported question choices in the terminal (%j)', (terminalOnly) => {
    const { app } = loadApprovalChat(true);
    const { dialog } = app._chatView;
    app._onApprovalPending({ ...permission, kind: 'question', ...terminalOnly });
    expect(dialog.hidden).toBe(false);
    expect(dialog.querySelector('.chat-view-approval-answers')).toBeNull();
    expect(dialog.querySelector<HTMLButtonElement>('.chat-view-dialog-actions button')?.textContent).toBe(
      'Open terminal'
    );
  });

  function answerLabels(root: HTMLElement, selector: string) {
    return Array.from(root.querySelectorAll(selector), (button) => button.textContent);
  }

  it.each([
    ['color question', ASK_USER_QUESTION_FRAME, ['1. Red', '2. Blue', '3. Green'], 'Question for you'],
    ['Yes/No question', LIVE_DIALOG_FRAME, ['1. Yes', '2. No'], 'Question for you'],
    ['newer color question', ASK_USER_SINGLE_FRAME, ['1. Red', '2. Blue'], 'Question for you'],
    [
      'color question with a second question mark in its body',
      ASK_USER_QUESTION_FRAME.replace('Which color do you prefer?', 'Which color do you prefer?\nWhat looks best?'),
      ['1. Red', '2. Blue', '3. Green'],
      'Question for you',
    ],
    [
      'plan approval',
      PLAN_APPROVAL_FRAME,
      ['1. Yes, and use auto mode', '2. Yes, manually approve edits'],
      'Claude needs your permission',
    ],
    [
      'plan approval with filled feedback',
      PLAN_APPROVAL_FRAME.replace('Tell Claude what to change', 'Keep the labels unchanged'),
      ['1. Yes, and use auto mode', '2. Yes, manually approve edits'],
      'Claude needs your permission',
    ],
    [
      'plan approval with only a feedback label',
      PLAN_APPROVAL_FRAME.replace(/\n\s*shift\+tab to approve with this feedback/, ''),
      ['1. Yes, and use auto mode', '2. Yes, manually approve edits'],
      'Claude needs your permission',
    ],
    [
      'plan approval with an alternate feedback label',
      PLAN_APPROVAL_FRAME.replace(
        'Tell Claude what to change',
        'Tell Claude what to change and auto-accept edits'
      ).replace(/\n\s*shift\+tab to approve with this feedback/, ''),
      ['1. Yes, and use auto mode', '2. Yes, manually approve edits'],
      'Claude needs your permission',
    ],
    [
      'free-text entry before another option',
      'Which environment?\n1. Staging\n2. Enter your own answer\n3. Production',
      ['1. Staging', '3. Production'],
      'Question for you',
    ],
  ])(
    'renders only the selectable choices for the %s in Chat and the drawer',
    async (_name, context, labels, heading) => {
      const { app, win } = loadApprovalChat(true);
      const item = { ...notification, context, options: parseDialogOptions(context) };
      app._onApprovalPending(item);
      const { dialog } = app._chatView;
      expect(dialog.querySelector('.chat-view-dialog-text')?.textContent).toBe(heading);
      expect(dialog.querySelector('pre')?.textContent).toBe(context);
      expect(answerLabels(dialog, '.chat-view-approval-answers button')).toEqual(labels);

      const drawer = win.document.createElement('div');
      drawer.innerHTML = app._approvalCardHtml(item);
      expect(
        Array.from(drawer.querySelectorAll('.approval-actions button'), (button) => button.getAttribute('title'))
      ).toEqual(labels.map((label) => label.slice(3)));

      app._apiJson.mockClear();
      for (const option of item.options || []) {
        if (!labels.includes(`${option.n}. ${option.label}`)) await app.answerApproval(item.id, 'option', option.n);
      }
      expect(app._apiJson).not.toHaveBeenCalled();
      const last = labels.at(-1)!;
      dialog.querySelectorAll<HTMLButtonElement>('.chat-view-approval-answers button')[labels.length - 1].click();
      expect(app._apiJson).toHaveBeenCalledExactlyOnceWith('/api/approvals/s1%3A3/answer', {
        method: 'POST',
        body: { action: 'option', option: Number(last[0]) },
      });
      await settle();
    }
  );

  const misleadingRows = [
    'Step 1 done',
    '3/3',
    'Submit',
    'Step 1: Prepare the change',
    'Is the previous output complete?',
    'What should be summarized?',
    'Space to toggle selections',
    'Type something.',
    'Chat about this',
    '1. [ ] Previous numbered list',
    '2. [x] Another previous row',
  ];

  it.each(['Bash', 'Edit', 'Write'])('keeps %s permission choices with misleading output and body rows', (toolName) => {
    const { app, win } = loadApprovalChat(true);
    const context = [
      ...misleadingRows,
      '────────────────────',
      '3/3',
      'Is this the intended operation?',
      'Would you like a summary?',
      ...misleadingRows.slice(0, 6),
      'Proceed with the operation?',
      '❯ 1. Yes',
      '  2. Yes, allow during this session',
      '  3. No',
      'Esc to cancel',
    ].join('\n');
    const item = { ...notification, toolName, context, options: parseDialogOptions(context) };
    app._onApprovalPending(item);
    expect(answerLabels(app._chatView.dialog, '.chat-view-approval-answers button')).toEqual([
      '1. Yes',
      '2. Yes, allow during this session',
      '3. No',
    ]);
    const drawer = win.document.createElement('div');
    drawer.innerHTML = app._approvalCardHtml(item);
    expect(answerLabels(drawer, '.approval-actions button')).toEqual([
      '1. Yes',
      '2. Yes, allow during this session',
      '3. No',
    ]);
  });

  it.each(['────────────────────', ''])('ignores wizard and toggle rows before the question tab (%j)', (divider) => {
    const { app } = loadApprovalChat(true);
    const context = ['3/3', ...misleadingRows, divider, ASK_USER_QUESTION_FRAME].join('\n');
    app._onApprovalPending({ ...notification, context, options: parseDialogOptions(context) });
    expect(answerLabels(app._chatView.dialog, '.chat-view-approval-answers button')).toEqual([
      '1. Red',
      '2. Blue',
      '3. Green',
    ]);
  });

  // Synthetic pane rows use the numbered-choice format from approval-inbox.test.ts.
  // Wizard signals are isolated so each case can catch a missing guard.
  it.each([
    ['an empty checkbox', ['Pick environments:', '\u276f 1. [ ] Staging', '  2. [ ] Production']],
    ['a checked box', ['Pick environments:', '\u276f 1. [x] Staging', '  2. Production']],
    ['Unicode checkbox choices', ['Pick environments:', '\u276f 1. \u2610 Staging', '  2. \u2611 Production']],
    ['toggle instructions', ['Environment', '1. Staging', '2. Production', 'Space to select']],
    ['only editor entries', ['Environment', '1. Type something.', '2. Chat about this']],
    ['a tab header', ['\u2190 [ ] Env [ ] Scope \u2192', 'Environment', '1. Staging', '2. Production']],
    [
      'tab navigation',
      ['Environment', '1. Staging', '2. Production', 'Enter to select \u00b7 Tab/Arrow keys to navigate'],
    ],
    ['step progress', ['1/2', 'Environment', '1. Staging', '2. Production']],
    ['a question number', ['Question 1', 'Environment', '1. Staging', '2. Production']],
    ['multiple boxed tabs', ['☐ Env ☐ Scope', 'Choose an environment?', '1. Staging', '2. Production']],
    ['a wizard submit row', ['Environment', '1. Staging', '2. Production', 'Submit']],
    ['the measured wizard', ASK_USER_WIZARD_FRAME.split('\n')],
    ['the measured multi-select', ASK_USER_MULTI_SELECT_FRAME.split('\n')],
    ['the measured question editor with focus', ASK_USER_EDITING_FRAME.split('\n')],
    ['the measured plan editor with focus', PLAN_APPROVAL_EDITING_FRAME.split('\n')],
  ])('keeps a Notification prompt with %s in the terminal and Send locked', async (_name, rows) => {
    const { app, win } = loadApprovalChat(true);
    const { dialog, input, sendBtn } = app._chatView;
    const context = rows.join('\n');
    const options = parseDialogOptions(context);
    expect(options?.length).toBeGreaterThanOrEqual(2);
    const item = { ...notification, context, options };
    input.value = 'A draft for after the prompt';
    input.dispatchEvent(new win.Event('input'));
    app.pendingHooks.set('s1', new Set(['permission_prompt']));
    app._onApprovalPending(item);
    expect(dialog.hidden).toBe(false);
    expect(dialog.querySelector('.chat-view-approval-answers')).toBeNull();
    expect(dialog.querySelector('.chat-view-dialog-text')?.textContent).toBe(
      'Claude is waiting for your answer in the terminal.'
    );
    expect(dialog.querySelector('.chat-view-dialog-actions > button:enabled')?.textContent).toBe('Open terminal');
    expect(dialog.querySelector('pre')?.textContent).toBe(context);
    expect(app._approvalCardHtml(item)).toContain('Answer in the terminal');
    expect(app._approvalCardHtml(item)).not.toContain('answerApproval(');
    expect(sendBtn.disabled).toBe(true);
    await app._chatViewSend();
    expect(app._api).not.toHaveBeenCalled();
    expect(input.value).toBe('A draft for after the prompt');
    app._onApprovalResolved(item);
    expect(sendBtn.disabled).toBe(false);
  });

  it('opens the session from the page notification fallback for a multi-question dialog', async () => {
    const { app } = loadApprovalChat(true);
    const context = 'Question 1 of 2\n1. Staging\n2. Production';
    const item = { ...notification, context, options: parseDialogOptions(context) };
    const selectSession = vi.fn();
    Object.assign(app, { selectSession });
    app._onApprovalPending(item);
    expect(app._approvalCardHtml(item)).toContain('Answer in the terminal');
    expect(app._approvalCardHtml(item)).not.toContain('answerApproval(');
    app._apiJson.mockClear();
    app.handleNotificationAction('approve', item.id, item.sessionId);
    await app.answerApproval(item.id, 'option', 1);
    expect(selectSession).toHaveBeenCalledExactlyOnceWith(item.sessionId);
    expect(app._apiJson).not.toHaveBeenCalled();
    expect(app._chatView.dialog.hidden).toBe(false);
  });
});

describe('chat view module', () => {
  it('is offered only for sessions whose run mode has a Claude transcript, local or Docker', () => {
    const { app } = loadModule();
    expect(app.chatViewEligible('s1')).toBe(true);
    expect(app.chatViewEligible('s5')).toBe(true); // Docker
    expect(app.chatViewEligible('s2')).toBe(false); // remote
    expect(app.chatViewEligible('s3')).toBe(false); // adopted
    expect(app.chatViewEligible('s4')).toBe(false); // not in __codemanChatViewModes
    expect(app.chatViewEligible('missing')).toBe(false);
  });

  it('is not offered on a phone, even one turned to landscape', () => {
    const { win, app } = loadModule();
    // A phone in landscape is wider than the phone breakpoint, so its width says "desktop".
    win.MobileDetection = { isHandheldDevice: () => true, getDeviceType: () => 'desktop' };
    expect(app.chatViewEligible('s1')).toBe(false);
    win.MobileDetection = { isHandheldDevice: () => false, getDeviceType: () => 'desktop' };
    expect(app.chatViewEligible('s1')).toBe(true);
  });

  it('opens in Chat when the device setting says so, unless the session remembers Terminal', () => {
    const { win, app } = loadModule();
    app.loadAppSettingsFromStorage = () => ({ chatViewDefault: true });
    expect(app.chatViewModeFor('s1')).toBe('chat');
    win.localStorage.setItem('codeman:chatViewModes', JSON.stringify({ s1: 'terminal' }));
    expect(app.chatViewModeFor('s1')).toBe('terminal');
  });

  it('marks the body while Chat shows, so the keyboard accessory bar stays hidden', () => {
    const { win, app } = loadModule();
    app.onChatViewActiveSession('s1');
    expect(win.document.body.classList.contains('chat-view-showing')).toBe(false);
    app.setChatViewMode('s1', 'chat');
    expect(win.document.body.classList.contains('chat-view-showing')).toBe(true);
    app.setChatViewMode('s1', 'terminal');
    expect(win.document.body.classList.contains('chat-view-showing')).toBe(false);
  });

  it('moves a focus that lands in the hidden terminal to the message box', () => {
    const { win, app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    const inner = win.document.createElement('textarea');
    win.document.getElementById('terminalContainer')!.appendChild(inner);
    inner.focus();
    expect(win.document.activeElement).toBe(app._chatView.input);
  });

  it('moves a focus that lands on the CJK input field to the message box', () => {
    // With CJK input on, terminal.focus() lands on #cjkInput, outside #terminalContainer.
    const { win, app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    (win.document.getElementById('cjkInput') as HTMLTextAreaElement).focus();
    expect(win.document.activeElement).toBe(app._chatView.input);
  });

  it('keeps a file dropped on the Chat / Terminal switch from opening in the browser', () => {
    const { win, app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    // The switch is a sibling of the chat view root, whose own drop handler attaches the files.
    for (const type of ['dragover', 'drop']) {
      const ev = new win.Event(type, { bubbles: true, cancelable: true });
      app._chatView.toggle.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);
    }
  });

  it('takes a file dropped on the conversation as an attachment, never letting the browser open it', () => {
    const { win, app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    const attach = vi.spyOn(app, '_chatViewAttach').mockResolvedValue(undefined);
    const file = new win.File(['x'], 'a.png', { type: 'image/png' });
    for (const type of ['dragover', 'drop']) {
      const ev = new win.Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'dataTransfer', { value: { types: ['Files'], files: [file] } });
      app._chatView.root.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);
    }
    expect(attach).toHaveBeenCalledWith([file], 's1');
  });

  it('refuses a dragged link let go on the conversation, and leaves dropped text to the message box', () => {
    const { win, app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    const attach = vi.spyOn(app, '_chatViewAttach').mockResolvedValue(undefined);
    const drag = (type: string, target: HTMLElement) => {
      const ev = new win.Event(type, { bubbles: true, cancelable: true });
      const dataTransfer = { types: ['text/uri-list', 'text/plain'], files: [], dropEffect: 'copy' };
      Object.defineProperty(ev, 'dataTransfer', { value: dataTransfer });
      target.dispatchEvent(ev);
      return { ev, dataTransfer };
    };

    // A link let go on the conversation would load in the tab and leave Codeman.
    for (const type of ['dragover', 'drop']) {
      const { ev, dataTransfer } = drag(type, app._chatView.thread);
      expect(ev.defaultPrevented).toBe(true);
      if (type === 'dragover') expect(dataTransfer.dropEffect).toBe('none');
    }

    // The message box takes dropped text natively.
    for (const type of ['dragover', 'drop']) {
      expect(drag(type, app._chatView.input).ev.defaultPrevented).toBe(false);
    }
    expect(attach).not.toHaveBeenCalled();
  });

  it('hides the chat view, its switch and the body mark when the home screen shows', () => {
    const { win, app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    expect(app._chatView.root.hidden).toBe(false);
    app._chatViewHide();
    expect(app._chatView.root.hidden).toBe(true);
    expect(app._chatView.toggle.hidden).toBe(true);
    expect(win.document.body.classList.contains('chat-view-showing')).toBe(false);
  });

  it('starts in Terminal, covers the terminal once Chat is picked, and remembers the choice', async () => {
    const { win, app } = loadModule({ messages: [[{ role: 'user', text: 'Hi', turn: 1 }]] });
    app.onChatViewActiveSession('s1');
    expect(app.chatViewModeFor('s1')).toBe('terminal');
    // The switch is off by default (no showChatViewSwitch on this device); its own tests are below.
    expect(app._chatView.toggle.hidden).toBe(true);
    expect(app._chatView.root.hidden).toBe(true);

    app.setChatViewMode('s1', 'chat');
    await settle();
    expect(app._chatView.root.hidden).toBe(false);
    // The terminal stays in the DOM underneath: nothing is removed or resized.
    expect(win.document.getElementById('terminalContainer')).not.toBeNull();
    expect(win.document.querySelector('.terminal-wrap')!.classList.contains('chat-view-active')).toBe(true);
    expect(app._apiJson).toHaveBeenCalledWith('/api/sessions/s1/last-response?context=full');
    expect(JSON.parse(win.localStorage.getItem('codeman:chatViewModes')!)).toEqual({ s1: 'chat' });

    // The per-session turn and command-menu state goes with the session too.
    const state = app as unknown as Record<string, Map<string, unknown> | Set<string>>;
    state._chatViewTurnStarts = new Map([['s1', 1]]);
    state._chatViewIdleSeen = new Set(['s1']);
    state._chatViewKeepAliveTurns = new Set(['s1']);
    state._chatViewSlashCache = new Map([['s1', { commands: [] }]]);
    state._chatViewPickerSessions = new Set(['s1']);
    state._chatViewClearedAfter = new Map([['s1', 1]]);

    // A detach sends the same event as a delete, so the view choice outlives it.
    app._chatViewForget('s1');
    expect(JSON.parse(win.localStorage.getItem('codeman:chatViewModes')!)).toEqual({ s1: 'chat' });
    for (const key of [
      '_chatViewTurnStarts',
      '_chatViewIdleSeen',
      '_chatViewKeepAliveTurns',
      '_chatViewSlashCache',
      '_chatViewPickerSessions',
      '_chatViewClearedAfter',
    ]) {
      expect(state[key].has('s1')).toBe(false);
    }
  });

  it("drops the view choices of sessions that are not in the init's session list", () => {
    const { app, win } = loadModule();
    win.localStorage.setItem('codeman:chatViewModes', JSON.stringify({ s1: 'chat', gone: 'terminal' }));
    app.setChatViewMode('s1', 'chat');
    app.setChatViewMode('gone', 'terminal');
    app._chatViewPruneModes(new Set(['s1', 's2']));
    expect(JSON.parse(win.localStorage.getItem('codeman:chatViewModes')!)).toEqual({ s1: 'chat' });
    win.localStorage.clear();
    expect(app.chatViewModeFor('gone')).toBe('terminal');
    expect(app.chatViewModeFor('s1')).toBe('chat');
  });

  it('prunes the view choices from handleInit in app.js', () => {
    const appJs = read('app.js');
    const start = appJs.indexOf('  handleInit(data) {');
    const init = appJs.slice(start, appJs.indexOf('\n  }\n', start));
    expect(init).toContain('this._chatViewPruneModes?.(new Set(data.sessions.map((s) => s.id)));');
  });

  it('hides the Chat / Terminal switch when the device has no showChatViewSwitch setting (off by default)', () => {
    const { app } = loadModule();
    app.loadAppSettingsFromStorage = () => ({});
    app.onChatViewActiveSession('s1');
    expect(app._chatView.toggle.hidden).toBe(true);
    app.loadAppSettingsFromStorage = () => ({ showChatViewSwitch: true });
    app._chatViewSync();
    expect(app._chatView.toggle.hidden).toBe(false);
  });

  it('hides the switch when the setting is off, while Alt+Shift+C still switches views', async () => {
    const { win, app } = loadModule({ messages: [[{ role: 'user', text: 'Hi', turn: 1 }]] });
    app.loadAppSettingsFromStorage = () => ({ showChatViewSwitch: false });
    app.onChatViewActiveSession('s1');
    expect(app._chatView.toggle.hidden).toBe(true);

    app.toggleChatView();
    await settle();
    expect(app.chatViewModeFor('s1')).toBe('chat');
    expect(app._chatView.root.hidden).toBe(false);
    expect(app._chatView.toggle.hidden).toBe(true);
    expect(win.document.body.classList.contains('chat-view-showing')).toBe(true);

    app.toggleChatView();
    expect(app.chatViewModeFor('s1')).toBe('terminal');
    expect(app._chatView.root.hidden).toBe(true);

    // A settings save re-syncs: turning the setting back on shows the switch again.
    app.loadAppSettingsFromStorage = () => ({ showChatViewSwitch: true });
    app._chatViewSync();
    expect(app._chatView.toggle.hidden).toBe(false);
  });

  it('hides the toggle for a session that cannot show the chat view', () => {
    const { app } = loadModule();
    app.onChatViewActiveSession('s1');
    app.activeSessionId = 's4';
    app.onChatViewActiveSession('s4');
    expect(app._chatView.toggle.hidden).toBe(true);
    expect(app._chatView.root.hidden).toBe(true);
  });

  it('draws the conversation without keep-warm turns, folds long prompts and appends new messages', async () => {
    const long = Array.from({ length: 20 }, (_, i) => `log ${i}`).join('\n');
    const first: Msg[] = [
      { role: 'user', text: long, turn: 1 },
      { role: 'assistant', text: 'Looked at it.', turn: 1 },
      { role: 'assistant', text: 'Checked the tests too.', turn: 1 },
      { role: 'user', text: 'keep-warm nudge', turn: 2, keepAlive: true },
      { role: 'assistant', text: 'keep-warm reply', turn: 2, keepAlive: true },
    ];
    const second: Msg[] = [...first, { role: 'user', text: 'Next', turn: 3 }];
    const { app } = loadModule({ messages: [first, second] });
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();

    const nodes = Array.from(app._chatView.thread.children) as HTMLElement[];
    expect(nodes).toHaveLength(3);
    expect(nodes[0].querySelector('.chat-view-show-all')!.textContent).toBe('Show all (20 lines)');
    expect(nodes[0].textContent).not.toContain('log 10');
    expect(app._chatView.thread.textContent).not.toContain('keep-warm');
    // One badge per speaker per turn: Claude's second message in the turn continues the first.
    expect(nodes[1].classList.contains('rv-msg-cont')).toBe(false);
    expect(nodes[2].classList.contains('rv-msg-cont')).toBe(true);

    await app._chatViewFetch();
    const after = Array.from(app._chatView.thread.children);
    expect(after).toHaveLength(4);
    expect(after[0]).toBe(nodes[0]); // appended, not redrawn

    (nodes[0].querySelector('.chat-view-show-all') as HTMLButtonElement).click();
    expect(app._chatView.thread.children[0].textContent).toContain('log 19');
  });

  it("keeps Claude's badge on a reply that follows a `!` command's output in the same turn", async () => {
    const messages: (Msg & { shellOutput?: boolean })[] = [
      { role: 'user', text: 'Look at the build', turn: 1 },
      { role: 'user', text: '!ls', turn: 1 },
      { role: 'assistant', text: '```\nsrc\n```', turn: 1, shellOutput: true },
      { role: 'assistant', text: 'The build is fine.', turn: 1 },
    ];
    const { app } = loadModule({ messages: [messages] });
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();
    const nodes = Array.from(app._chatView.thread.children) as HTMLElement[];
    expect(nodes).toHaveLength(4);
    expect(nodes[2].classList.contains('rv-msg-cont')).toBe(true);
    expect(nodes[3].classList.contains('rv-msg-cont')).toBe(false);
  });

  it('sends through the HTTP input route with useMux, so the server presses and verifies Enter', async () => {
    const { app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    app._chatView.input.value = 'line one\nline two  ';
    await app._chatViewSend();
    expect(app._api).toHaveBeenCalledTimes(1);
    const [url, init] = app._api.mock.calls[0] as [string, { method: string; body: Record<string, unknown> }];
    expect(url).toBe('/api/sessions/s1/input');
    expect(init.method).toBe('POST');
    expect(init.body).toMatchObject({ input: 'line one\nline two\r', useMux: true, seq: 1 });
    expect(typeof init.body.clientId).toBe('string');
    expect(app._chatView.input.value).toBe('');
    expect(app._sendInputAsync).not.toHaveBeenCalled();
  });

  it('retries a failed request with the same clientId and seq, so the server applies it once', async () => {
    vi.useFakeTimers();
    try {
      const { app } = loadModule();
      app.setChatViewMode('s1', 'chat');
      app.onChatViewActiveSession('s1');
      app._api
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: true }) });
      app._chatView.input.value = 'hello';
      const sending = app._chatViewSend();
      // The backoff before the second attempt.
      await vi.advanceTimersByTimeAsync(600);
      await sending;
      expect(app._api).toHaveBeenCalledTimes(2);
      const bodies = app._api.mock.calls.map((c) => (c[1] as { body: { clientId: string; seq: number } }).body);
      expect(bodies[1].clientId).toBe(bodies[0].clientId);
      expect(bodies[1].seq).toBe(bodies[0].seq);
      expect(app._chatView.input.value).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives each new prompt a new seq under the same clientId', async () => {
    const { app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    app._chatView.input.value = 'first';
    await app._chatViewSend();
    app._chatView.input.value = 'second';
    await app._chatViewSend();
    const bodies = app._api.mock.calls.map((c) => (c[1] as { body: { clientId: string; seq: number } }).body);
    expect(bodies).toHaveLength(2);
    expect(bodies[0].seq).toBe(1);
    expect(bodies[1].seq).toBe(2);
    expect(bodies[1].clientId).toBe(bodies[0].clientId);
  });

  it('sends on a bare Enter in the message box on a desktop', async () => {
    const { win, app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    app._chatView.input.value = 'from the keyboard';
    const ev = new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    app._chatView.input.dispatchEvent(ev);
    await settle();
    expect(ev.defaultPrevented).toBe(true);
    expect(app._api).toHaveBeenCalledTimes(1);
    expect(app._api).toHaveBeenCalledWith('/api/sessions/s1/input', expect.anything());
  });

  it('adds a line at the caret on Alt+Enter in the message box', async () => {
    const { win, app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    const input = app._chatView.input;
    input.value = 'ab';
    input.setSelectionRange(1, 1);
    const ev = new win.KeyboardEvent('keydown', { key: 'Enter', altKey: true, bubbles: true, cancelable: true });
    input.dispatchEvent(ev);
    await settle();
    expect(ev.defaultPrevented).toBe(true);
    expect(input.value).toBe('a\nb');
    const drafts = (app as unknown as { _chatViewDrafts: () => Map<string, string> })._chatViewDrafts();
    expect(drafts.get('s1')).toBe('a\nb');
    expect(app._api).not.toHaveBeenCalled();
  });

  it('lets the primary pointer decide what a bare Enter does, not a touchscreen alone', async () => {
    const { win, app } = loadModule();
    // A touchscreen laptop: it has touch points, but its main pointer is fine.
    win.MobileDetection = {
      isHandheldDevice: () => false,
      getDeviceType: () => 'desktop',
      isTouchDevice: () => true,
    };
    let coarse = false;
    win.matchMedia = ((query: string) => ({ matches: coarse && query === '(pointer: coarse)' })) as never;
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    expect(app._chatView.input.placeholder).toBe('Message Claude (Enter to send, Shift+Enter for a new line)');
    app._chatView.input.value = 'from the laptop';
    const enter = () => {
      const ev = new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      app._chatView.input.dispatchEvent(ev);
      return ev;
    };
    expect(enter().defaultPrevented).toBe(true);
    await settle();
    expect(app._api).toHaveBeenCalledTimes(1);

    // A tablet: the main pointer is touch, so a bare Enter adds a line.
    coarse = true;
    (app as unknown as { _chatViewSync: () => void })._chatViewSync();
    expect(app._chatView.input.placeholder).toBe('Message Claude');
    app._chatView.input.value = 'from the tablet';
    expect(enter().defaultPrevented).toBe(false);
    await settle();
    expect(app._api).toHaveBeenCalledTimes(1);
  });

  it('shows a sent prompt at once, below the conversation, until the transcript has it', async () => {
    const before: Msg[] = [{ role: 'user', text: 'Hi', turn: 1 }];
    const working: Msg[] = [...before, { role: 'assistant', text: 'Hello.', turn: 1 }];
    const after: Msg[] = [...working, { role: 'user', text: 'Next question', turn: 2 }];
    const { app } = loadModule({ messages: [before, working, after] });
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();

    let resolvePost: (v: unknown) => void = () => {};
    app._api.mockImplementationOnce(() => new Promise((r) => (resolvePost = r)));
    app._chatView.input.value = 'Next question';
    const sending = app._chatViewSend();
    // Drawn before the request has even answered, and the box is already empty.
    const pending = app._chatView.thread.querySelector('.chat-view-msg-pending') as HTMLElement;
    // Drawn exactly as the transcript will draw it: no "sending" marker of any kind.
    expect(pending.textContent).toBe('Next question');
    expect(app._chatView.input.value).toBe('');
    resolvePost({ ok: true, status: 200, json: async () => ({ success: true }) });
    await sending;
    expect(pending.textContent).toBe('Next question');

    // An answer that lands first is drawn ABOVE the pending prompt.
    await app._chatViewFetch();
    const kids = Array.from(app._chatView.thread.children);
    expect(kids[kids.length - 1]).toBe(pending);
    expect(kids[kids.length - 2].textContent).toBe('Hello.');

    // It was sent while "Hi" had no answer yet, so it was drawn as a continuation (no badge);
    // the answer then landed first, which gives it a turn and a badge of its own.
    expect(pending.classList.contains('rv-msg-cont')).toBe(true);

    // Once the transcript has the prompt, the drawn element BECOMES the real message: the same
    // node stays where it is, and only its badge is corrected.
    await app._chatViewFetch();
    expect(pending.classList.contains('rv-msg-cont')).toBe(false);
    expect(pending.querySelector('.rv-role')!.textContent).toBe('You');
    expect(app._chatView.thread.querySelector('.chat-view-msg-pending')).toBeNull();
    const after2 = Array.from(app._chatView.thread.children);
    expect(after2[after2.length - 1]).toBe(pending);
    expect(
      after2.map((el) => el.querySelector('.rv-text')?.textContent).filter((t) => t === 'Next question')
    ).toHaveLength(1);
  });

  it('lets an unconfirmed pending prompt go after its turn ends', async () => {
    const { app } = loadModule({ messages: [[{ role: 'user', text: 'Hi', turn: 1 }]] });
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();
    app._chatView.input.value = 'something Claude never records';
    await app._chatViewSend();
    const view = app._chatView as unknown as { pending: { postedAt: number }[] };
    expect(view.pending).toHaveLength(1);
    view.pending[0].postedAt -= 5000;
    (app as unknown as { onChatViewTurnEvent: (id: string, idle: boolean) => void }).onChatViewTurnEvent('s1', true);
    await app._chatViewFetch();
    expect(app._chatView.thread.querySelector('.chat-view-msg-pending')).toBeNull();
  });

  it('keeps a sent prompt that starts with / once the transcript records it as a prompt', async () => {
    vi.useFakeTimers();
    try {
      const text = '/home/me/app.log why';
      const before: Msg[] = [
        { role: 'user', text: 'Hi', turn: 1 },
        { role: 'assistant', text: 'Hello.', turn: 1 },
      ];
      const { app } = loadModule({ messages: [before, [...before, { role: 'user', text, turn: 2 }]] });
      app.setChatViewMode('s1', 'chat');
      app.onChatViewActiveSession('s1');
      await vi.advanceTimersByTimeAsync(0);
      app._chatView.input.value = text;
      await app._chatViewSend();
      // The re-read after the send finds the prompt in the transcript and keeps the drawn element.
      await vi.advanceTimersByTimeAsync(300);
      const el = app._chatView.thread.lastElementChild as HTMLElement;
      expect(el.textContent).toBe(text);
      expect(el.classList.contains('chat-view-msg-pending')).toBe(false);
      // The timer that lets an unrecorded slash command go must leave the real message alone.
      await vi.advanceTimersByTimeAsync(4000);
      expect(el.parentElement).toBe(app._chatView.thread);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a sent /compact drawn for as long as its turn runs, until the transcript records it', async () => {
    vi.useFakeTimers();
    try {
      const before: Msg[] = [
        { role: 'user', text: 'Hi', turn: 1 },
        { role: 'assistant', text: 'Hello.', turn: 1 },
      ];
      const { app } = loadModule({ messages: [before] });
      app.setChatViewMode('s1', 'chat');
      app.onChatViewActiveSession('s1');
      await vi.advanceTimersByTimeAsync(0);
      app._chatView.input.value = '/compact';
      await app._chatViewSend();
      app.sessions.get('s1')!.status = 'busy';
      await vi.advanceTimersByTimeAsync(60_000);
      const pending = app._chatView.thread.querySelector('.chat-view-msg-pending') as HTMLElement;
      expect(pending?.textContent).toBe('/compact');

      // Claude writes the command row only when the compaction ends, a minute or more later.
      const after = [...before, { role: 'user', text: '/compact', turn: 2 }];
      (app as unknown as { _apiJson: unknown })._apiJson = vi.fn(async () => ({ messages: after }));
      app.sessions.get('s1')!.status = 'idle';
      (app as unknown as { onChatViewTurnEvent: (id: string, idle: boolean) => void }).onChatViewTurnEvent('s1', true);
      await vi.advanceTimersByTimeAsync(300);
      expect(pending.parentElement).toBe(app._chatView.thread);
      expect(pending.classList.contains('chat-view-msg-pending')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets a sent slash command go after a few seconds when it started no turn and was not recorded', async () => {
    vi.useFakeTimers();
    try {
      const { app } = loadModule();
      app.setChatViewMode('s1', 'chat');
      app.onChatViewActiveSession('s1');
      await vi.advanceTimersByTimeAsync(0);
      app._chatView.input.value = '/btw is the build green?';
      await app._chatViewSend();
      expect(app._chatView.thread.querySelector('.chat-view-msg-pending')).not.toBeNull();
      await vi.advanceTimersByTimeAsync(4000);
      expect(app._chatView.thread.querySelector('.chat-view-msg-pending')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a reader at the bottom there when the layout changes height, and leaves one who scrolled up', () => {
    const { win, app } = loadModule();
    const observers: Array<() => void> = [];
    win.ResizeObserver = class {
      constructor(cb: () => void) {
        observers.push(cb);
      }
      observe() {}
    };
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    const scroller = app._chatView.scroller as HTMLElement;
    const box = { height: 1000, client: 400 };
    Object.defineProperty(scroller, 'scrollHeight', { get: () => box.height });
    Object.defineProperty(scroller, 'clientHeight', { get: () => box.client });
    const resize = () => observers.forEach((cb) => cb());

    scroller.scrollTop = 600;
    scroller.dispatchEvent(new win.Event('scroll'));
    // The message box grows under the conversation: its box gets shorter, with no scroll event.
    box.client = 340;
    resize();
    expect(scroller.scrollTop).toBe(1000);

    // A reader who scrolled up stays where they are.
    scroller.scrollTop = 200;
    scroller.dispatchEvent(new win.Event('scroll'));
    box.height = 1040;
    resize();
    expect(scroller.scrollTop).toBe(200);

    // Hidden (the Terminal view), the scroller has no box, and a scroll event fired there would
    // read as the bottom. The reader who scrolled up is still not pinned when the view shows.
    box.client = 0;
    scroller.dispatchEvent(new win.Event('scroll'));
    box.client = 340;
    box.height = 1080;
    resize();
    expect(scroller.scrollTop).toBe(200);
    app.setChatViewMode('s1', 'terminal');
  });

  /** A chat view whose scroller has a box and clamps its position as a browser does. */
  function scrollableChatView() {
    const { win, app } = loadModule();
    const observers: Array<() => void> = [];
    win.ResizeObserver = class {
      constructor(cb: () => void) {
        observers.push(cb);
      }
      observe() {}
    };
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    const scroller = app._chatView.scroller;
    const box = { height: 1000, client: 400, top: 0 };
    const clamp = () => {
      box.top = Math.max(0, Math.min(box.top, box.height - box.client));
    };
    Object.defineProperty(scroller, 'scrollHeight', { get: () => box.height });
    Object.defineProperty(scroller, 'clientHeight', { get: () => box.client });
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => box.top,
      set: (v: number) => {
        box.top = v;
        clamp();
      },
    });
    const scroll = (top?: number) => {
      if (top !== undefined) box.top = top;
      clamp();
      scroller.dispatchEvent(new win.Event('scroll'));
    };
    const wheel = (deltaY: number) => scroller.dispatchEvent(new win.WheelEvent('wheel', { deltaY }));
    const resize = () => observers.forEach((cb) => cb());
    return { app, box, scroller, scroll, wheel, resize };
  }

  it('lets the reader leave the bottom with the first small step up, and follows again at the bottom', () => {
    const { app, box, scroller, scroll, wheel, resize } = scrollableChatView();
    resize();
    expect(scroller.scrollTop).toBe(600);
    scroll();

    // A touchpad's first step up is a few pixels, well inside the bottom slack. The next status
    // tick or redraw used to pin the reader back, so they could never get away.
    wheel(-6);
    scroll(594);
    box.height = 1040;
    resize();
    expect(scroller.scrollTop).toBe(594);

    // Back at the bottom, the conversation is followed again.
    wheel(100);
    scroll(640);
    box.height = 1100;
    resize();
    expect(scroller.scrollTop).toBe(700);
    app.setChatViewMode('s1', 'terminal');
  });

  it('shows Jump to latest at the bottom slack boundary only while reading a visible conversation', () => {
    const { app, box, scroll, wheel, resize } = scrollableChatView();
    const { jumpBtn, scroller } = app._chatView;
    expect(jumpBtn.parentElement).toBe(scroller.parentElement);
    expect(jumpBtn.parentElement?.className).toBe('chat-view-conversation');
    expect(jumpBtn.hidden).toBe(true);
    resize();
    expect(jumpBtn.hidden).toBe(true);

    wheel(-47);
    scroll(553);
    expect(jumpBtn.hidden).toBe(true);
    scroll(552);
    expect(jumpBtn.hidden).toBe(false);

    box.client = 0;
    resize();
    expect(jumpBtn.hidden).toBe(true);
    box.client = 400;
    resize();
    expect(jumpBtn.hidden).toBe(false);

    scroll(600);
    expect(jumpBtn.hidden).toBe(true);
    app.setChatViewMode('s1', 'terminal');
  });

  it('jumps to the latest message, focuses the scroller and resumes following new messages', () => {
    const { app, box, scroller, scroll, wheel, resize } = scrollableChatView();
    const view = app._chatView;
    view.input.value = 'Unsent follow-up';
    resize();
    wheel(-200);
    scroll(400);
    expect(view.stuck).toBe(false);
    expect(view.readerScrollUntil).toBeGreaterThan(0);
    box.height = 1100;
    resize();
    expect(scroller.scrollTop).toBe(400);

    const focus = vi.spyOn(scroller, 'focus');
    view.jumpBtn.focus();
    view.jumpBtn.click();
    expect(view.stuck).toBe(true);
    expect(view.readerScrollUntil).toBe(0);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(scroller.ownerDocument.activeElement).toBe(scroller);
    expect(scroller.scrollTop).toBe(700);
    expect(view.jumpBtn.hidden).toBe(true);
    expect(view.input.value).toBe('Unsent follow-up');

    box.height = 1200;
    resize();
    expect(scroller.scrollTop).toBe(800);
    expect(view.jumpBtn.hidden).toBe(true);
    app.setChatViewMode('s1', 'terminal');
  });

  it('scrolls the conversation with a wheel turned over the Jump to latest button', () => {
    const { app, box, scroller, scroll, wheel, resize } = scrollableChatView();
    const view = app._chatView;
    const win = scroller.ownerDocument.defaultView!;
    scroller.scrollBy = ((opts: ScrollToOptions) => scroll(box.top + (opts.top ?? 0))) as typeof scroller.scrollBy;
    const wheelOnButton = (deltaY: number, ctrlKey = false) =>
      view.jumpBtn.dispatchEvent(new win.WheelEvent('wheel', { deltaY, ctrlKey, bubbles: true }));
    resize();
    wheel(-100);
    scroll(500);
    expect(view.jumpBtn.hidden).toBe(false);

    wheelOnButton(-100);
    wheelOnButton(-100);
    expect(scroller.scrollTop).toBe(300);
    expect(view.stuck).toBe(false);
    // Ctrl+wheel zooms the page.
    wheelOnButton(-100, true);
    expect(scroller.scrollTop).toBe(300);

    // Down to the bottom the same way: the button goes and new messages are followed again.
    wheelOnButton(300);
    expect(scroller.scrollTop).toBe(600);
    expect(view.jumpBtn.hidden).toBe(true);
    box.height = 1100;
    resize();
    expect(scroller.scrollTop).toBe(700);
    app.setChatViewMode('s1', 'terminal');
  });

  it('translates the Jump to latest label in zh-CN, and back with the language alone', async () => {
    const { dom, win, app } = loadModule();
    win.eval(read('i18n.js'));
    const i18n = win.CodemanI18n as { configure: (options: { language: string }) => void; start: () => void };
    i18n.configure({ language: 'zh-CN' });
    i18n.start();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();
    expect(app._chatView.jumpBtn.textContent).toBe('\u8df3\u5230\u6700\u65b0\u6d88\u606f');

    // No chat view sync in between: the button must not wait for one.
    i18n.configure({ language: 'en' });
    expect(app._chatView.jumpBtn.textContent).toBe('Jump to latest');
    i18n.configure({ language: 'zh-CN' });
    expect(app._chatView.jumpBtn.textContent).toBe('\u8df3\u5230\u6700\u65b0\u6d88\u606f');
    app.setChatViewMode('s1', 'terminal');
    dom.window.close();
  });

  it('keeps following when a scroll event comes from the layout, not the reader', () => {
    const { app, box, scroller, scroll, wheel, resize } = scrollableChatView();
    resize();
    expect(scroller.scrollTop).toBe(600);

    // The scroll event of the last pin arrives after more of the conversation came in, and
    // before the resize observer runs: the reader is 200 px above the new bottom, and did nothing.
    box.height = 1200;
    scroll();
    expect(scroller.scrollTop).toBe(800);

    // The browser clamps the position when the content shrinks, while the reader's own scroll
    // to the bottom is still settling. That is not the reader leaving.
    wheel(100);
    box.height = 1150;
    scroll();
    expect(scroller.scrollTop).toBe(750);
    box.height = 1300;
    resize();
    expect(scroller.scrollTop).toBe(900);

    // A scroll with no input and no layout change (find in page, a link) moves the reader.
    scroll(300);
    box.client = 380;
    resize();
    expect(scroller.scrollTop).toBe(300);
    app.setChatViewMode('s1', 'terminal');
  });

  it('puts a followed view back when it moves a little off the bottom by itself', () => {
    const { app, scroller, scroll, wheel, resize } = scrollableChatView();
    resize();
    expect(scroller.scrollTop).toBe(600);

    // Firefox moved a followed view 34 px up a moment after a pin, with no input and no change
    // in size. The next status tick pinned it back, so the view flipped between the two places.
    scroll(566);
    expect(scroller.scrollTop).toBe(600);
    expect(app._chatView.stuck).toBe(true);

    // The reader's own small step down toward the bottom is left alone.
    wheel(-100);
    scroll(500);
    expect(app._chatView.stuck).toBe(false);
    wheel(60);
    scroll(560);
    expect(scroller.scrollTop).toBe(560);
    expect(app._chatView.stuck).toBe(true);
    app.setChatViewMode('s1', 'terminal');
  });

  it('lets a text selection dragged past the top scroll the view up from the bottom', () => {
    const { app, box, scroller, scroll, resize } = scrollableChatView();
    const win = scroller.ownerDocument.defaultView!;
    resize();
    expect(scroller.scrollTop).toBe(600);
    scroll();

    // The press is on a message, not on the scrollbar. The browser then autoscrolls the selection
    // a few pixels at a time, each step inside the bottom slack.
    const message = scroller.ownerDocument.createElement('p');
    scroller.appendChild(message);
    message.dispatchEvent(new win.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    scroll(592);
    expect(scroller.scrollTop).toBe(592);
    scroll(584);
    expect(scroller.scrollTop).toBe(584);
    expect(app._chatView.stuck).toBe(false);
    box.height = 1040;
    resize();
    expect(scroller.scrollTop).toBe(584);

    // Once the button is let go, a small move the reader did not make is undone again.
    win.dispatchEvent(new win.MouseEvent('pointerup', { button: 0 }));
    scroll(640);
    expect(app._chatView.stuck).toBe(true);
    scroll(610);
    expect(scroller.scrollTop).toBe(640);
    app.setChatViewMode('s1', 'terminal');
  });

  it("keeps a middle-click autoscroll the reader's after the button is let go, until the next key", () => {
    const { app, scroller, scroll, resize } = scrollableChatView();
    const win = scroller.ownerDocument.defaultView!;
    resize();
    scroll();

    // Windows (and Firefox where it is on) keeps autoscrolling after a middle click is let go.
    scroller.dispatchEvent(new win.MouseEvent('pointerdown', { bubbles: true, button: 1 }));
    win.dispatchEvent(new win.MouseEvent('pointerup', { button: 1 }));
    scroll(590);
    expect(scroller.scrollTop).toBe(590);
    expect(app._chatView.stuck).toBe(false);

    // A key ends the autoscroll, and with it the reader's hold.
    win.document.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    scroll(600);
    expect(app._chatView.stuck).toBe(true);
    scroll(570);
    expect(scroller.scrollTop).toBe(600);
    app.setChatViewMode('s1', 'terminal');
  });

  it('sends nothing while a dialog waits in the pane, and keeps the text', async () => {
    const { win, app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    app.pendingHooks.set('s1', new Set(['permission_prompt']));
    app.onChatViewHooksChanged('s1');
    const input = app._chatView.input;
    input.value = 'yes, do it';
    input.dispatchEvent(new win.Event('input'));
    expect(app._chatView.sendBtn.disabled).toBe(true);

    await app._chatViewSend();
    input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await settle();
    expect(app._api).not.toHaveBeenCalled();
    expect(input.value).toBe('yes, do it');
    expect(app._chatView.thread.querySelector('.chat-view-msg-pending')).toBeNull();
    expect(app.showToast).toHaveBeenCalledWith('Respond to the pending prompt before sending a message', 'warning');

    // The dialog was answered: Send works again.
    app.pendingHooks.delete('s1');
    app.onChatViewHooksChanged('s1');
    expect(app._chatView.sendBtn.disabled).toBe(false);
    await app._chatViewSend();
    expect(app._api).toHaveBeenCalledWith('/api/sessions/s1/input', expect.anything());
  });

  it('sends nothing while the agent has exited, and keeps the text', async () => {
    const { win, app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    const input = app._chatView.input;
    input.value = 'are you there?';
    input.dispatchEvent(new win.Event('input'));
    expect(app._chatView.sendBtn.disabled).toBe(false);

    // The pane stays after the agent exits, and session:updated re-syncs the view.
    (app.sessions.get('s1') as Record<string, unknown>).paneExit = { status: 1 };
    app._chatViewSync();
    expect(app._chatView.sendBtn.disabled).toBe(true);

    await app._chatViewSend();
    input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await settle();
    expect(app._api).not.toHaveBeenCalled();
    expect(input.value).toBe('are you there?');
    expect(app._chatView.thread.querySelector('.chat-view-msg-pending')).toBeNull();
    expect(app.showToast).toHaveBeenCalledWith('Claude has exited. The terminal shows how it ended.', 'warning');

    // A fresh agent in the pane clears the record: Send works again.
    delete (app.sessions.get('s1') as Record<string, unknown>).paneExit;
    app._chatViewSync();
    expect(app._chatView.sendBtn.disabled).toBe(false);
    await app._chatViewSend();
    expect(app._api).toHaveBeenCalledWith('/api/sessions/s1/input', expect.anything());
  });

  it('measures the message box again when Chat shows again for the same session', () => {
    const { app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    const view = app._chatView;
    // A hidden box measures 0, as in a browser.
    Object.defineProperty(view.input, 'scrollHeight', { configurable: true, get: () => (view.root.hidden ? 0 : 96) });
    app.setChatViewMode('s1', 'terminal');
    // A failed send restores a multi-line message while Terminal shows.
    view.input.value = 'line one\nline two\nline three';
    app._chatViewAutosize();
    expect(view.input.style.height).toBe('0px');

    app.setChatViewMode('s1', 'chat');
    expect(view.input.style.height).toBe('96px');
  });

  it('keeps the text and says why when the server refuses the message', async () => {
    const { app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    app._api.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: 'Input too long' }) });
    app._chatView.input.value = 'hello';
    await app._chatViewSend();
    expect(app._api).toHaveBeenCalledTimes(1);
    expect(app._chatView.input.value).toBe('hello');
    expect(app._chatView.thread.querySelector('.chat-view-msg-pending')).toBeNull();
    expect(app.showToast).toHaveBeenCalledWith('Message not sent: Input too long', 'error');
  });

  it('puts the text back and says to check the connection when every attempt fails', async () => {
    vi.useFakeTimers();
    try {
      const { app } = loadModule();
      app.setChatViewMode('s1', 'chat');
      app.onChatViewActiveSession('s1');
      app._api.mockResolvedValue(null);
      app._chatView.input.value = 'hello';
      const sending = app._chatViewSend();
      expect(app._chatView.thread.querySelector('.chat-view-msg-pending')).not.toBeNull();
      await vi.advanceTimersByTimeAsync(2000);
      await sending;
      expect(app._api).toHaveBeenCalledTimes(3);
      expect(app._chatView.thread.querySelector('.chat-view-msg-pending')).toBeNull();
      expect(app._chatView.input.value).toBe('hello');
      expect(app.showToast).toHaveBeenCalledWith(
        'Message may not have been sent. Check the connection and the conversation before sending it again.',
        'error'
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps both a failed message and what was typed while it was being sent', async () => {
    vi.useFakeTimers();
    try {
      const { app } = loadModule();
      app.setChatViewMode('s1', 'chat');
      app.onChatViewActiveSession('s1');
      app._api.mockResolvedValue(null);
      app._chatView.input.value = 'the failed one';
      const sending = app._chatViewSend();
      app._chatView.input.value = 'next';
      await vi.advanceTimersByTimeAsync(2000);
      await sending;
      expect(app._chatView.input.value).toBe('the failed one\n\nnext');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a failed message across a view switch that bypasses the session change (the tile grid)', async () => {
    vi.useFakeTimers();
    try {
      const { app } = loadModule();
      const sync = (app as unknown as { _chatViewSync: () => void })._chatViewSync.bind(app);
      app.setChatViewMode('s1', 'chat');
      app.setChatViewMode('s5', 'chat');
      app.onChatViewActiveSession('s1');
      app._api.mockResolvedValue(null);
      app._chatView.input.value = 'hello';
      const sending = app._chatViewSend();
      await vi.advanceTimersByTimeAsync(2000);
      await sending;
      expect(app._chatView.input.value).toBe('hello');

      // tile-grid.js syncs the chat view directly, without onChatViewActiveSession.
      app.activeSessionId = 's5';
      sync();
      expect(app._chatView.input.value).toBe('');
      app.activeSessionId = 's1';
      sync();
      expect(app._chatView.input.value).toBe('hello');
    } finally {
      vi.useRealTimers();
    }
  });

  it('writes no draft for a session deleted while its failed send ran', async () => {
    vi.useFakeTimers();
    try {
      const { app } = loadModule();
      app.setChatViewMode('s1', 'chat');
      app.setChatViewMode('s5', 'chat');
      app.onChatViewActiveSession('s1');
      app._api.mockResolvedValue(null);
      app._chatView.input.value = 'hello';
      const sending = app._chatViewSend();
      // The user moves to s5 and s1 is deleted while the attempts fail.
      app.activeSessionId = 's5';
      app.onChatViewActiveSession('s5');
      // app.js's delete handler drops the session and forgets its chat view state.
      app.sessions.delete('s1');
      (app as unknown as { _chatViewForget: (id: string) => void })._chatViewForget('s1');
      await vi.advanceTimersByTimeAsync(2000);
      await sending;
      const drafts = (app as unknown as { _chatViewDrafts: () => Map<string, string> })._chatViewDrafts();
      expect(drafts.has('s1')).toBe(false);
      expect(app._chatView.input.value).toBe('');
      expect(app.showToast).toHaveBeenCalledWith(
        'Message may not have been sent. Check the connection and the conversation before sending it again.',
        'error'
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts a send attempt that never answers, so the message box never stays locked', async () => {
    vi.useFakeTimers();
    try {
      const { app } = loadModule();
      app.setChatViewMode('s1', 'chat');
      app.onChatViewActiveSession('s1');
      // A request that settles only when its signal aborts, as fetch does.
      app._api.mockImplementation(
        (_path: string, opts: { signal: AbortSignal }) =>
          new Promise((resolve) => opts.signal.addEventListener('abort', () => resolve(null)))
      );
      app._chatView.input.value = 'hello';
      const sending = app._chatViewSend();
      // Three attempts of 15 s each, with 0.6 s and 1.2 s of backoff between them.
      await vi.advanceTimersByTimeAsync(3 * 15_000 + 600 + 1200);
      await sending;
      expect(app._api).toHaveBeenCalledTimes(3);
      expect((app._chatView as unknown as { sending: Set<string> }).sending.size).toBe(0);
      expect(app._chatView.input.value).toBe('hello');
      expect(app.showToast).toHaveBeenCalledWith(
        'Message may not have been sent. Check the connection and the conversation before sending it again.',
        'error'
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps Send free on another session while a send retries on one', async () => {
    vi.useFakeTimers();
    try {
      const { win, app } = loadModule();
      app.sessions.set('s2', { id: 's2', mode: 'claude', status: 'idle' });
      app.setChatViewMode('s1', 'chat');
      app.setChatViewMode('s2', 'chat');
      app.activeSessionId = 's1';
      app.onChatViewActiveSession('s1');
      app._api.mockImplementation(
        (_path: string, opts: { signal: AbortSignal }) =>
          new Promise((resolve) => opts.signal.addEventListener('abort', () => resolve(null)))
      );
      app._chatView.input.value = 'hello';
      const sending = app._chatViewSend();
      await vi.advanceTimersByTimeAsync(0);

      // s1 still retries. s2 shows with a message typed, and its Send is free and works.
      app.activeSessionId = 's2';
      app.onChatViewActiveSession('s2');
      const input = app._chatView.input;
      input.value = 'other';
      input.dispatchEvent(new win.Event('input'));
      expect(app._chatView.sendBtn.disabled).toBe(false);
      app._api.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: true }) });
      await app._chatViewSend();
      expect(app._api).toHaveBeenCalledWith('/api/sessions/s2/input', expect.anything());

      // Back on s1, Send stays disabled until its own send ends.
      app.activeSessionId = 's1';
      app.onChatViewActiveSession('s1');
      app._chatView.input.value = 'more';
      app._chatView.input.dispatchEvent(new win.Event('input'));
      expect(app._chatView.sendBtn.disabled).toBe(true);
      await vi.advanceTimersByTimeAsync(3 * 15_000 + 600 + 1200);
      await sending;
      expect(app._chatView.sendBtn.disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a message over the input frame limit, and keeps it', async () => {
    const { win, app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    const limit = (win as unknown as { CodemanInputLimit: { FRAME_MAX_CHARS: number } }).CodemanInputLimit
      .FRAME_MAX_CHARS;
    const long = 'x'.repeat(limit + 1);
    app._chatView.input.value = long;
    await app._chatViewSend();
    expect(app._api).not.toHaveBeenCalled();
    expect(app.showToast).toHaveBeenCalledWith(expect.stringContaining('Message too long to send'), 'error');
    expect(app._chatView.input.value).toBe(long);
    expect(app._chatView.thread.querySelector('.chat-view-msg-pending')).toBeNull();
  });

  it('keeps each of two identical prompts drawn until the transcript has a copy for each', async () => {
    vi.useFakeTimers();
    try {
      const before: Msg[] = [
        { role: 'user', text: 'Hi', turn: 1 },
        { role: 'assistant', text: 'Hello.', turn: 1 },
      ];
      const one: Msg[] = [...before, { role: 'user', text: 'same', turn: 2 }];
      const two: Msg[] = [...one, { role: 'user', text: 'same', turn: 2 }];
      const { app } = loadModule({ messages: [before, one, two] });
      app.setChatViewMode('s1', 'chat');
      app.onChatViewActiveSession('s1');
      await vi.advanceTimersByTimeAsync(0);
      app._chatView.input.value = 'same';
      await app._chatViewSend();
      app._chatView.input.value = 'same';
      await app._chatViewSend();
      const [first, second] = Array.from(app._chatView.thread.querySelectorAll('.chat-view-msg-pending'));
      expect(second).toBeDefined();

      // The transcript holds one copy: it is the first prompt's, and the second stays pending.
      await vi.advanceTimersByTimeAsync(300);
      expect(first.classList.contains('chat-view-msg-pending')).toBe(false);
      expect(second.classList.contains('chat-view-msg-pending')).toBe(true);
      expect(second.parentElement).toBe(app._chatView.thread);

      // Then two copies: the second is adopted too.
      await app._chatViewFetch();
      expect(second.classList.contains('chat-view-msg-pending')).toBe(false);
      expect(second.parentElement).toBe(app._chatView.thread);
      const texts = Array.from(app._chatView.thread.querySelectorAll('.rv-text')).map((el) => el.textContent);
      expect(texts.filter((t) => t === 'same')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives an adopted prompt the transcript row's queued marker", async () => {
    const before: Msg[] = [{ role: 'user', text: 'Hi', turn: 1 }];
    const after: Msg[] = [...before, { role: 'user', text: 'and this too', turn: 1, queued: true }];
    const { app } = loadModule({ messages: [before, after] });
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();
    app._chatView.input.value = 'and this too';
    await app._chatViewSend();
    const pending = app._chatView.thread.querySelector('.chat-view-msg-pending') as HTMLElement;
    expect(pending.dataset.queued).toBeUndefined();
    await app._chatViewFetch();
    expect(pending.classList.contains('chat-view-msg-pending')).toBe(false);
    expect(pending.dataset.queued).toBe('1');
  });

  it('marks a prompt sent while Claude works as queued until the transcript records it', async () => {
    const before: Msg[] = [{ role: 'user', text: 'Hi', turn: 1 }];
    const after: Msg[] = [...before, { role: 'user', text: 'and this too', turn: 1, queued: true }];
    const { app } = loadModule({ messages: [before, before, after] });
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();
    app.sessions.get('s1')!.status = 'busy';
    app._chatView.input.value = 'and this too';
    await app._chatViewSend();
    const pending = app._chatView.thread.querySelector('.chat-view-msg-pending') as HTMLElement;
    expect(pending.classList.contains('chat-view-msg-queued')).toBe(true);
    expect(pending.dataset.queuedLabel).toBe('Queued');
    // The note is drawn by CSS, so the prompt's text is still exactly what was sent.
    expect(pending.querySelector('.rv-text')!.textContent).toBe('and this too');
    // Still waiting: a draw without it in the transcript keeps the mark.
    await app._chatViewFetch();
    expect(pending.classList.contains('chat-view-msg-queued')).toBe(true);
    // Claude took it in: the transcript's own queued marker takes over.
    await app._chatViewFetch();
    expect(pending.classList.contains('chat-view-msg-queued')).toBe(false);
    expect(pending.dataset.queuedLabel).toBeUndefined();
    expect(pending.dataset.queued).toBe('1');
  });

  it('marks a prompt sent during a keep-alive turn as queued, since Claude queues it too', async () => {
    const before: Msg[] = [{ role: 'user', text: 'Hi', turn: 1 }];
    const { app } = loadModule({ messages: [before] });
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();
    app.sessions.get('s1')!.status = 'busy';
    app._chatViewKeepAliveTurns = new Set(['s1']);
    app._chatView.input.value = 'next';
    await app._chatViewSend();
    const pending = app._chatView.thread.querySelector('.chat-view-msg-pending') as HTMLElement;
    expect(pending.classList.contains('chat-view-msg-queued')).toBe(true);
  });

  it('marks a second prompt as queued while the first is not recorded yet, and not the first', async () => {
    const before: Msg[] = [
      { role: 'user', text: 'Hi', turn: 1 },
      { role: 'assistant', text: 'Hello.', turn: 1 },
    ];
    const { app } = loadModule({ messages: [before] });
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();
    app._chatView.input.value = 'first';
    await app._chatViewSend();
    app._chatView.input.value = 'second';
    await app._chatViewSend();
    const [first, second] = Array.from(
      app._chatView.thread.querySelectorAll('.chat-view-msg-pending')
    ) as HTMLElement[];
    expect(first.classList.contains('chat-view-msg-queued')).toBe(false);
    expect(first.dataset.queuedLabel).toBeUndefined();
    expect(second.classList.contains('chat-view-msg-queued')).toBe(true);
  });

  it('keeps the queued mark when a long queued prompt is unfolded', async () => {
    const before: Msg[] = [{ role: 'user', text: 'Hi', turn: 1 }];
    const { app } = loadModule({ messages: [before] });
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();
    app.sessions.get('s1')!.status = 'busy';
    app._chatView.input.value = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n');
    await app._chatViewSend();
    const pending = app._chatView.thread.querySelector('.chat-view-msg-pending') as HTMLElement;
    (pending.querySelector('.chat-view-show-all') as HTMLButtonElement).click();
    expect(pending.classList.contains('chat-view-msg-folded')).toBe(false);
    expect(pending.classList.contains('chat-view-msg-queued')).toBe(true);
    expect(pending.dataset.queuedLabel).toBe('Queued');
  });

  it("gives an adopted prompt the transcript row's kind", async () => {
    const before: Msg[] = [{ role: 'user', text: 'Hi', turn: 1 }];
    const after: Msg[] = [...before, { role: 'user', text: 'what next', turn: 2, kind: 'prompt' }];
    const { app } = loadModule({ messages: [before, after] });
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();
    app._chatView.input.value = 'what next';
    await app._chatViewSend();
    const pending = app._chatView.thread.querySelector('.chat-view-msg-pending') as HTMLElement;
    expect(pending.dataset.kind).toBeUndefined();
    await app._chatViewFetch();
    expect(pending.classList.contains('chat-view-msg-pending')).toBe(false);
    expect(pending.dataset.kind).toBe('prompt');
  });

  it('shows the text it sends in the pending prompt, without paste markers, CRs or trailing space', async () => {
    const before: Msg[] = [{ role: 'user', text: 'Hi', turn: 1 }];
    const after: Msg[] = [...before, { role: 'user', text: 'line one\nline two', turn: 2 }];
    const { app } = loadModule({ messages: [before, after] });
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();
    app._chatView.input.value = 'line one\r\nline\x1b[201~ two  ';
    await app._chatViewSend();
    const pending = app._chatView.thread.querySelector('.chat-view-msg-pending') as HTMLElement;
    expect(pending.querySelector('.rv-text')?.textContent).toBe('line one\nline two');
    const posts = app._api.mock.calls as unknown as [string, { body?: { input?: string } }][];
    const post = posts.find(([url]) => url.endsWith('/input'));
    expect(post?.[1].body?.input).toBe('line one\nline two\r');
    // The transcript records the same text, so the pending copy is adopted as the real message.
    await app._chatViewFetch();
    expect(pending.classList.contains('chat-view-msg-pending')).toBe(false);
    expect(pending.parentElement).toBe(app._chatView.thread);
  });

  it('draws a `!` command once: its transcript copy, without the space after `!`, takes the pending one', async () => {
    // Claude Code records `! gh pr view` as `<bash-input> gh pr view</bash-input>`, which the
    // transcript read turns into `!gh pr view`, followed by the command's output.
    const before: Msg[] = [{ role: 'user', text: 'Hi', turn: 1 }];
    const after: (Msg & { shellOutput?: boolean })[] = [
      ...before,
      { role: 'user', text: '!gh pr view', turn: 2 },
      { role: 'assistant', text: '```\n(Bash completed with no output)\n```', turn: 2, shellOutput: true },
    ];
    const { app } = loadModule({ messages: [before, after] });
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();
    app._chatView.input.value = '! gh pr view';
    await app._chatViewSend();
    const pending = app._chatView.thread.querySelector('.chat-view-msg-pending') as HTMLElement;
    await app._chatViewFetch();
    const users = [...app._chatView.thread.querySelectorAll('.rv-msg-user .rv-text')].map((n) => n.textContent);
    expect(users).toEqual(['Hi', '! gh pr view']);
    expect(pending.classList.contains('chat-view-msg-pending')).toBe(false);
    // The output stays under the command.
    expect(pending.nextElementSibling?.textContent).toContain('(Bash completed with no output)');
  });

  it('keeps a pending prompt through an idle event that came during its send or just after it', async () => {
    const { app } = loadModule({ messages: [[{ role: 'user', text: 'Hi', turn: 1 }]] });
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();

    // An idle event just after the send, well inside CHAT_VIEW_IDLE_GRACE_MS.
    app._chatView.input.value = 'just sent';
    await app._chatViewSend();
    app.onChatViewTurnEvent('s1', true);
    await app._chatViewFetch();
    expect(app._chatView.thread.querySelector('.chat-view-msg-pending')?.textContent).toBe('just sent');

    // An idle event while the request is still in flight (postedAt 0).
    let resolvePost: (v: unknown) => void = () => {};
    app._api.mockImplementationOnce(() => new Promise((r) => (resolvePost = r)));
    app._chatView.input.value = 'in flight';
    const sending = app._chatViewSend();
    app.onChatViewTurnEvent('s1', true);
    resolvePost({ ok: true, status: 200, json: async () => ({ success: true }) });
    await sending;
    await app._chatViewFetch();
    const texts = Array.from(app._chatView.thread.querySelectorAll('.chat-view-msg-pending')).map(
      (el) => el.textContent
    );
    expect(texts).toContain('in flight');
  });

  it('lets an idle event drop a pending prompt only once CHAT_VIEW_IDLE_GRACE_MS has passed since its send', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-24T12:00:00Z'));
    try {
      const { app } = loadModule({ messages: [[{ role: 'user', text: 'Hi', turn: 1 }]] });
      app.setChatViewMode('s1', 'chat');
      app.onChatViewActiveSession('s1');
      await vi.advanceTimersByTimeAsync(0);
      const pendingTexts = () =>
        Array.from(app._chatView.thread.querySelectorAll('.chat-view-msg-pending')).map((el) => el.textContent);

      // 1999 ms after the send, the prompt may still be on its way into the transcript.
      app._chatView.input.value = 'kept';
      await app._chatViewSend();
      vi.setSystemTime(Date.now() + 1999);
      app.onChatViewTurnEvent('s1', true);
      await app._chatViewFetch();
      expect(pendingTexts()).toContain('kept');

      // 2000 ms after the send, a finished turn that did not record it lets it go.
      app._chatView.input.value = 'expired';
      await app._chatViewSend();
      vi.setSystemTime(Date.now() + 2000);
      app.onChatViewTurnEvent('s1', true);
      await app._chatViewFetch();
      expect(pendingTexts()).not.toContain('expired');
      // Stop the status line's ticking before the real clock comes back.
      app.setChatViewMode('s1', 'terminal');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an unsent draft per session, and forgets it with the session', () => {
    const { app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.setChatViewMode('s5', 'chat');
    app.onChatViewActiveSession('s1');
    const input = app._chatView.input;
    input.value = 'draft A';
    input.dispatchEvent(new input.ownerDocument.defaultView!.Event('input'));

    app.activeSessionId = 's5';
    app.onChatViewActiveSession('s5');
    expect(input.value).toBe('');
    app.activeSessionId = 's1';
    app.onChatViewActiveSession('s1');
    expect(input.value).toBe('draft A');

    app._chatViewForget('s1');
    const drafts = (app as unknown as { _chatViewDrafts: () => Map<string, string> })._chatViewDrafts();
    expect(drafts.has('s1')).toBe(false);
  });

  it('adds dictated text to the message box, after a space', () => {
    const { win, app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    const a = app as unknown as {
      _chatViewInsertText: (t: string) => void;
      _chatViewDrafts: () => Map<string, string>;
    };
    // An empty box has nothing to send, and the box does not hold the focus yet.
    app._chatView.input.blur();
    expect(win.document.activeElement).not.toBe(app._chatView.input);
    expect(app._chatView.sendBtn.disabled).toBe(true);
    a._chatViewInsertText('hello');
    expect(app._chatView.input.value).toBe('hello');
    // A value set by script fires no input event, so the insert itself turns Send on and
    // focuses the box.
    expect(app._chatView.sendBtn.disabled).toBe(false);
    expect(win.document.activeElement).toBe(app._chatView.input);
    a._chatViewInsertText('world');
    expect(app._chatView.input.value).toBe('hello world');
    expect(a._chatViewDrafts().get('s1')).toBe('hello world');
    expect(app._api).not.toHaveBeenCalled();
    expect(app._sendInputAsync).not.toHaveBeenCalled();
  });

  it('puts the Working line right under the last message, inside the scrolling list', () => {
    const { app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    const view = app._chatView as unknown as { status: HTMLElement; thread: HTMLElement; scroller: HTMLElement };
    expect(view.status.parentElement).toBe(view.scroller);
    expect(view.thread.nextElementSibling).toBe(view.status);
  });

  it('counts a turn already running when the page loaded from the last Enter, not from the page load', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-24T12:00:00Z'));
    const { app } = loadModule();
    app.sessions.set('s1', {
      id: 's1',
      mode: 'claude',
      status: 'busy',
      workingDir: '/work',
      lastSubmitAt: Date.now() - 73_000,
    });
    app.setChatViewMode('s1', 'chat');
    const a = app as unknown as {
      onChatViewTurnEvent: (id: string, idle: boolean) => void;
      _chatView: { statusText: HTMLElement };
    };
    // A working event for a session this page never saw idle says nothing about the turn's start.
    a.onChatViewTurnEvent('s1', false);
    app.onChatViewActiveSession('s1');
    expect(a._chatView.statusText.textContent).toBe('Working · 1m 13s');
    // Stop the status line's ticking before the real clock comes back.
    app.setChatViewMode('s1', 'terminal');
    vi.useRealTimers();
  });

  it('counts a turn this page saw start from its session:working event', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-24T12:00:00Z'));
    try {
      const { app } = loadModule();
      app.setChatViewMode('s1', 'chat');
      app.onChatViewActiveSession('s1');
      app.onChatViewTurnEvent('s1', true);
      vi.setSystemTime(Date.now() + 30_000);
      const session = app.sessions.get('s1')!;
      session.status = 'busy';
      // An older Enter, which must not be the start of the turn the page saw begin.
      session.lastSubmitAt = Date.now() - 60_000;
      app.onChatViewTurnEvent('s1', false);
      vi.setSystemTime(Date.now() + 5_000);
      app._chatViewRenderStatus();
      expect(app._chatView.statusText.textContent).toBe('Working · 5s');
      app.setChatViewMode('s1', 'terminal');
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows no status line and no Stop button during Codeman's keep-alive turn", () => {
    const { app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    const session = app.sessions.get('s1')!;
    session.status = 'busy';
    app.onChatViewTurnEvent('s1', false, true);
    expect(app._chatView.status.hidden).toBe(true);
    expect(app._chatView.stopBtn.hidden).toBe(true);

    session.status = 'idle';
    app.onChatViewTurnEvent('s1', true, true);
    // A real turn shows both again.
    session.status = 'busy';
    app.onChatViewTurnEvent('s1', false);
    expect(app._chatView.status.hidden).toBe(false);
    expect(app._chatView.stopBtn.hidden).toBe(false);
    session.status = 'idle';
    app.onChatViewTurnEvent('s1', true);
  });

  it("makes a running keep-alive turn the user's once a prompt is sent into it", async () => {
    const { app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    const session = app.sessions.get('s1')!;
    session.status = 'busy';
    app.onChatViewTurnEvent('s1', false, true);
    expect(app._chatView.stopBtn.hidden).toBe(true);

    app._chatView.input.value = 'my own prompt';
    await app._chatViewSend();
    const a = app as unknown as { _chatViewBusy: (id: string) => boolean };
    expect(a._chatViewBusy('s1')).toBe(true);
    expect(app._chatView.stopBtn.hidden).toBe(false);
    expect(app._chatView.status.hidden).toBe(false);
    session.status = 'idle';
    app.onChatViewTurnEvent('s1', true);
  });

  it('interrupts the running turn with Esc from the Stop button', () => {
    const { app } = loadModule();
    app.sessions.get('s1')!.status = 'busy';
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    expect(app._chatView.stopBtn.hidden).toBe(false);
    app._chatView.stopBtn.click();
    expect(app._sendInputAsync).toHaveBeenCalledWith('s1', '\x1b');
    app.setChatViewMode('s1', 'terminal');
  });

  /** A Chat session that is busy, on a device that is touch or not, with app.js's focus rule. */
  function loadForFocus(touch: boolean) {
    const loaded = loadModule();
    const { win, app } = loaded;
    // The rule the app applies to a tab switch (app.js), run as written.
    const appJs = read('app.js');
    const method = appJs.match(/\n {2}_shouldFocusTerminalForTabSwitch\(\) \{[\s\S]*?\n {2}\}\n/)![0];
    Object.assign(app, win.eval(`({${method}})`) as object);
    win.MobileDetection = {
      isHandheldDevice: () => false,
      getDeviceType: () => (touch ? 'tablet' : 'desktop'),
      isTouchDevice: () => touch,
    };
    // The message box reads the primary pointer; a tablet's is coarse.
    win.matchMedia = ((query: string) => ({ matches: touch && query === '(pointer: coarse)' })) as never;
    win.KeyboardHandler = { keyboardVisible: false };
    app.sessions.get('s1')!.status = 'busy';
    app.setChatViewMode('s1', 'terminal');
    return loaded;
  }
  const nextFrame = (win: Window) => new Promise<void>((r) => win.requestAnimationFrame(() => r()));

  it('keeps the on-screen keyboard down on a touch device: no focus on a switch to Chat or on Stop', async () => {
    const { win, app } = loadForFocus(true);
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await nextFrame(win);
    expect(win.document.activeElement).not.toBe(app._chatView.input);
    app._chatView.stopBtn.click();
    expect(app._sendInputAsync).toHaveBeenCalledWith('s1', '\x1b');
    expect(win.document.activeElement).not.toBe(app._chatView.input);
  });

  it('moves a focus left in the terminal to the conversation on a switch to Chat, on a touch device', async () => {
    const { win, app } = loadForFocus(true);
    const inner = win.document.createElement('textarea');
    win.document.getElementById('terminalContainer')!.appendChild(inner);
    inner.focus();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await nextFrame(win);
    expect(win.document.activeElement).toBe(app._chatView.scroller);
  });

  it('moves a focus left on the CJK input field to the conversation on a switch to Chat, on a touch device', async () => {
    const { win, app } = loadForFocus(true);
    (win.document.getElementById('cjkInput') as HTMLTextAreaElement).focus();
    expect(win.document.activeElement?.id).toBe('cjkInput');
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await nextFrame(win);
    expect(win.document.activeElement).toBe(app._chatView.scroller);
  });

  it('focuses the message box on a desktop, on a switch to Chat and after Stop', async () => {
    const { win, app } = loadForFocus(false);
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await nextFrame(win);
    expect(win.document.activeElement).toBe(app._chatView.input);
    app._chatView.input.blur();
    app._chatView.stopBtn.click();
    expect(win.document.activeElement).toBe(app._chatView.input);
  });

  it('unfolds a long prompt with the badge it shows now, not the one it was drawn with', () => {
    const { win, app } = loadModule();
    const a = app as unknown as {
      _buildResponseViewerMessage: (t: string, r: string, l: string, m?: { continuation?: boolean }) => HTMLElement;
      _chatViewBuildMessage: (m: Msg, label: string, continuation: boolean) => HTMLElement;
      _chatViewSetUserBadge: (el: HTMLElement, badge: boolean) => void;
    };
    // As the real builder does: a prompt that is not a continuation carries its "You" badge.
    const build = a._buildResponseViewerMessage;
    a._buildResponseViewerMessage = (text, role, label, meta) => {
      const el = build(text, role, label, meta);
      if (!meta?.continuation) {
        const badge = win.document.createElement('div');
        badge.className = 'rv-role rv-role-user';
        el.prepend(badge);
      }
      return el;
    };
    const long = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
    const el = a._chatViewBuildMessage({ role: 'user', text: long, turn: 1 }, 'Claude', true);
    expect(el.classList.contains('rv-msg-cont')).toBe(true);
    a._chatViewSetUserBadge(el, true);
    (el.querySelector('.chat-view-show-all') as HTMLButtonElement).click();
    expect(el.querySelector(':scope > .rv-role')).not.toBeNull();
    expect(el.classList.contains('rv-msg-cont')).toBe(false);

    // A continuation prompt drawn without a badge stays without one once unfolded.
    const cont = a._chatViewBuildMessage({ role: 'user', text: long, turn: 1 }, 'Claude', true);
    (cont.querySelector('.chat-view-show-all') as HTMLButtonElement).click();
    expect(cont.classList.contains('rv-msg-cont')).toBe(true);
    expect(cont.querySelector(':scope > .rv-role')).toBeNull();
    expect(cont.textContent).toContain('line 29');
  });

  it("draws a `!` command's output without Claude's badge", () => {
    const { app } = loadModule();
    const a = app as unknown as {
      _buildResponseViewerMessage: (t: string, r: string, l: string, m?: { continuation?: boolean }) => HTMLElement;
      _chatViewBuildMessage: (m: Msg & { shellOutput?: boolean }, label: string, continuation: boolean) => HTMLElement;
    };
    const seen: (boolean | undefined)[] = [];
    const build = a._buildResponseViewerMessage;
    a._buildResponseViewerMessage = (text, role, label, meta) => {
      seen.push(meta?.continuation);
      return build(text, role, label, meta);
    };
    a._chatViewBuildMessage({ role: 'assistant', text: '```\nok\n```', turn: 1, shellOutput: true }, 'Claude', false);
    a._chatViewBuildMessage({ role: 'assistant', text: 'A reply.', turn: 2 }, 'Claude', false);
    expect(seen).toEqual([true, false]);
  });

  it('uploads attached files and puts their paths in the message box, never in the pane', async () => {
    const { win, app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    const file = new win.File(['x'], 'a.png', { type: 'image/png' });
    app._admitPromptAttachments = vi.fn((files: File[]) => files);
    app._uploadAndInsertImages = vi.fn(async () => ['/w/.codeman-uploads/a.png']);
    app._chatView.input.value = 'look at';
    await app._chatViewAttach([file], 's1');
    expect(app._uploadAndInsertImages).toHaveBeenCalledWith([file], { insert: false, sessionId: 's1' });
    expect(app._chatView.input.value).toBe('look at /w/.codeman-uploads/a.png ');
  });

  it('attaches a pick to the session that showed when the picker opened, and drops it once that session is gone', async () => {
    const { win, app } = loadModule();
    app.sessions.set('s2', { id: 's2', mode: 'claude', status: 'idle' });
    app.setChatViewMode('s1', 'chat');
    app.setChatViewMode('s2', 'chat');
    app.activeSessionId = 's1';
    app.onChatViewActiveSession('s1');
    const file = new win.File(['x'], 'a.png', { type: 'image/png' });
    app._admitPromptAttachments = vi.fn((files: File[]) => files);
    app._uploadAndInsertImages = vi.fn(async () => ['/w/.codeman-uploads/a.png']);
    const root = app._chatView.root as HTMLElement;
    const attachBtn = root.querySelector('button[aria-label="Attach files"]') as HTMLButtonElement;
    const fileInput = root.querySelector('input[type="file"]') as HTMLInputElement;
    fileInput.click = vi.fn();
    const pick = async () => {
      Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
      fileInput.dispatchEvent(new win.Event('change'));
      await settle();
    };

    // s1 is closed while the picker is up, and s2 shows in Chat: nothing is uploaded anywhere.
    attachBtn.click();
    expect(fileInput.click).toHaveBeenCalled();
    app.sessions.delete('s1');
    app.activeSessionId = 's2';
    app.onChatViewActiveSession('s2');
    await pick();
    expect(app._uploadAndInsertImages).not.toHaveBeenCalled();
    expect(app._chatView.input.value).toBe('');

    // s2 is still open when the user moves away from it: its pick goes into s2's draft.
    attachBtn.click();
    app.sessions.set('s3', { id: 's3', mode: 'claude', status: 'idle' });
    app.setChatViewMode('s3', 'chat');
    app.activeSessionId = 's3';
    app.onChatViewActiveSession('s3');
    await pick();
    expect(app._uploadAndInsertImages).toHaveBeenCalledWith([file], { insert: false, sessionId: 's2' });
    expect(app._chatView.input.value).toBe('');
    const drafts = (app as unknown as { _chatViewDrafts: () => Map<string, string> })._chatViewDrafts();
    expect(drafts.get('s2')).toBe('/w/.codeman-uploads/a.png ');
  });

  it('writes no draft for a session deleted while its upload ran', async () => {
    const { win, app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.setChatViewMode('s5', 'chat');
    app.onChatViewActiveSession('s1');
    const file = new win.File(['x'], 'a.png', { type: 'image/png' });
    app._uploadAndInsertImages = vi.fn(async () => {
      app.sessions.delete('s5');
      (app as unknown as { _chatViewForget: (id: string) => void })._chatViewForget('s5');
      return ['/w/.codeman-uploads/a.png'];
    });
    await (app as unknown as { _chatViewUpload: (m: File[], id: string) => Promise<void> })._chatViewUpload(
      [file],
      's5'
    );
    const drafts = (app as unknown as { _chatViewDrafts: () => Map<string, string> })._chatViewDrafts();
    expect(drafts.has('s5')).toBe(false);
    expect(app._chatView.input.value).toBe('');
  });

  it('uploads a pasted screenshot like an attached file, and leaves a plain text paste to the browser', async () => {
    const { win, app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    const file = new win.File(['x'], 'image.png', { type: 'image/png' });
    app._admitPromptAttachments = vi.fn((files: File[]) => files);
    app._uploadAndInsertImages = vi.fn(async () => ['/w/.codeman-uploads/image.png']);
    const paste = (items: { getAsFile: () => File | null }[], text: string) => {
      const ev = new win.Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'clipboardData', { value: { items, getData: () => text } });
      app._chatView.input.dispatchEvent(ev);
      return ev;
    };

    const textOnly = paste([{ getAsFile: () => null }], 'just text');
    expect(textOnly.defaultPrevented).toBe(false);
    expect(app._uploadAndInsertImages).not.toHaveBeenCalled();

    const shot = paste([{ getAsFile: () => file }], '');
    expect(shot.defaultPrevented).toBe(true);
    expect(app._admitPromptAttachments).toHaveBeenCalledWith([file], { textPasted: false });
    await settle();
    expect(app._uploadAndInsertImages).toHaveBeenCalledWith([file], { insert: false, sessionId: 's1' });
    expect(app._chatView.input.value).toBe('/w/.codeman-uploads/image.png ');

    // A file the attach rules refuse is not uploaded, and the paste goes on as text.
    app._admitPromptAttachments = vi.fn(() => []);
    const refused = paste([{ getAsFile: () => file }], 'name.exe');
    expect(refused.defaultPrevented).toBe(false);
    expect(app._uploadAndInsertImages).toHaveBeenCalledTimes(1);
  });

  it('shows the waiting notice while a permission prompt or question is pending', () => {
    const { app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    expect(app._chatView.dialog.hidden).toBe(true);
    app.pendingHooks.set('s1', new Set(['elicitation_dialog']));
    app.onChatViewHooksChanged('s1');
    expect(app._chatView.dialog.hidden).toBe(false);
    app.pendingHooks.set('s1', new Set(['idle_prompt']));
    app.onChatViewHooksChanged('s1');
    expect(app._chatView.dialog.hidden).toBe(true);
    // Claude's AskUserQuestion, plan approval and permission dialogs arrive as permission_prompt.
    app.pendingHooks.set('s1', new Set(['permission_prompt']));
    app.onChatViewHooksChanged('s1');
    expect(app._chatView.dialog.hidden).toBe(false);
  });

  it('re-reads on transcript:update only for its own session and only while showing', () => {
    const { app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    const reload = vi.spyOn(app, '_chatViewReload').mockImplementation(() => {});
    app._onChatViewTranscriptUpdate({ sessionId: 's1' });
    expect(reload).toHaveBeenCalledTimes(1);
    app._onChatViewTranscriptUpdate({ sessionId: 's2' });
    expect(reload).toHaveBeenCalledTimes(1);
    app.setChatViewMode('s1', 'terminal');
    app._onChatViewTranscriptUpdate({ sessionId: 's1' });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('reads nothing once hidden, even for a re-read armed while Chat showed', async () => {
    vi.useFakeTimers();
    try {
      const { app } = loadModule();
      app.setChatViewMode('s1', 'chat');
      app.onChatViewActiveSession('s1');
      await vi.advanceTimersByTimeAsync(0);
      const reads = app._apiJson.mock.calls.length;
      app._onChatViewTranscriptUpdate({ sessionId: 's1' });
      app.setChatViewMode('s1', 'terminal');
      await vi.advanceTimersByTimeAsync(300);
      expect(app._apiJson.mock.calls.length).toBe(reads);
    } finally {
      vi.useRealTimers();
    }
  });

  /** A read of the conversation that stays pending until the test resolves it. */
  function deferredRead() {
    let resolve!: (v: { messages: Msg[] }) => void;
    const promise = new Promise<{ messages: Msg[] }>((r) => (resolve = r));
    return { promise, resolve };
  }

  it('reads once more when an update arrived while a read was in flight', async () => {
    vi.useFakeTimers();
    try {
      const { app } = loadModule();
      const first = deferredRead();
      app._apiJson.mockImplementationOnce(() => first.promise);
      app.setChatViewMode('s1', 'chat');
      expect(app._apiJson).toHaveBeenCalledTimes(1);

      // The update's debounced read finds the first one still in flight.
      app._onChatViewTranscriptUpdate({ sessionId: 's1' });
      await vi.advanceTimersByTimeAsync(300);
      expect(app._apiJson).toHaveBeenCalledTimes(1);

      first.resolve({ messages: [{ role: 'user', text: 'Hi', turn: 1 }] });
      await vi.advanceTimersByTimeAsync(300);
      expect(app._apiJson).toHaveBeenCalledTimes(2);
      app.setChatViewMode('s1', 'terminal');
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a read that finishes after the user switched to another session', async () => {
    vi.useFakeTimers();
    try {
      const { app } = loadModule();
      const s1Read = deferredRead();
      app._apiJson.mockImplementationOnce(() => s1Read.promise);
      app.setChatViewMode('s1', 'chat');
      app.setChatViewMode('s5', 'chat');
      app.activeSessionId = 's5';
      app.onChatViewActiveSession('s5');

      s1Read.resolve({ messages: [{ role: 'assistant', text: 'Answer for s1 only', turn: 1 }] });
      // Checked before the debounced read for s5 runs, which would redraw the thread anyway.
      await vi.advanceTimersByTimeAsync(0);
      expect(app._chatView.thread.textContent).not.toContain('Answer for s1 only');
      await vi.advanceTimersByTimeAsync(300);
      expect(app._chatView.thread.textContent).not.toContain('Answer for s1 only');
      app.setChatViewMode('s5', 'terminal');
    } finally {
      vi.useRealTimers();
    }
  });

  describe('the Alt+Shift+C chord', () => {
    const chord = { altKey: true, shiftKey: true, key: 'C', code: 'KeyC' };

    /** The module with app.js's shortcut matcher, run as written, and a registry holding the chord. */
    function loadForChord(disabled = false) {
      const loaded = loadModule();
      const { win, app } = loaded;
      const method = read('app.js').match(/\n {2}matchesShortcutEvent\(e, shortcut\) \{[\s\S]*?\n {2}\}\n/)![0];
      Object.assign(app, win.eval(`({${method}})`) as object, {
        getShortcutRegistry: () => [
          { id: 'toggle-chat-view', bindings: [{ modifiers: ['alt', 'shift'], key: 'C', code: 'KeyC' }], disabled },
        ],
      });
      return loaded;
    }

    it('applies to an active session that can show the chat view', () => {
      const { app } = loadForChord();
      expect(app.shouldToggleChatViewFromShortcut(chord)).toBe(true);
    });

    it('reaches the terminal in a session that cannot show the chat view', () => {
      const { app } = loadForChord();
      app.sessions.set('s6', { id: 's6', mode: 'shell', status: 'idle' });
      app.activeSessionId = 's6';
      expect(app.shouldToggleChatViewFromShortcut(chord)).toBe(false);
    });

    it('reaches the tiles while the tile grid owns the terminal', () => {
      const { app } = loadForChord();
      (app as unknown as { _tilesOwnTerminal: () => boolean })._tilesOwnTerminal = () => true;
      expect(app.shouldToggleChatViewFromShortcut(chord)).toBe(false);
    });

    it('needs a modifier', () => {
      const { app } = loadForChord();
      expect(app.shouldToggleChatViewFromShortcut({ key: 'C', code: 'KeyC' })).toBe(false);
    });

    it('does nothing when the user disabled the shortcut', () => {
      const { app } = loadForChord(true);
      expect(app.shouldToggleChatViewFromShortcut(chord)).toBe(false);
    });
  });

  it('stays hidden while the tile grid owns the terminal, so the keyboard bar shows for the tiles', () => {
    const { win, app } = loadModule();
    const a = app as unknown as {
      _tileGrid?: { open: boolean };
      _tilesOwnTerminal: () => boolean;
      _chatViewSync: () => void;
    };
    a._tilesOwnTerminal = () => !!a._tileGrid?.open;
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    expect(win.document.body.classList.contains('chat-view-showing')).toBe(true);

    a._tileGrid = { open: true };
    a._chatViewSync();
    expect(win.document.body.classList.contains('chat-view-showing')).toBe(false);
    expect(app._chatView.root.hidden).toBe(true);

    a._tileGrid = { open: false };
    a._chatViewSync();
    expect(win.document.body.classList.contains('chat-view-showing')).toBe(true);
    expect(app._chatView.root.hidden).toBe(false);
  });
});

describe('chat view slash menu', () => {
  const commands = [
    { name: 'clear', description: 'Start a new session', kind: 'builtin' },
    { name: 'code-review', description: 'Review the current diff', kind: 'skill' },
    { name: 'compact', description: 'Free up context', kind: 'builtin' },
  ];

  async function openMenu(value: string, opts: { commands?: unknown[]; caret?: number } = {}) {
    const loaded = loadModule();
    const { app, win } = loaded;
    const list = opts.commands ?? commands;
    app._apiJson.mockImplementation(async (url: string) =>
      url.endsWith('/slash-commands') ? { commands: list } : { messages: [] }
    );
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();
    const input = app._chatView.input;
    input.focus();
    input.value = value;
    const caret = opts.caret ?? value.length;
    input.setSelectionRange(caret, caret);
    input.dispatchEvent(new win.Event('input'));
    await settle();
    await settle();
    return loaded;
  }

  const key = (win: Window, input: HTMLElement, k: string, extra: Record<string, unknown> = {}) => {
    const ev = new (win as unknown as { KeyboardEvent: typeof KeyboardEvent }).KeyboardEvent('keydown', {
      key: k,
      bubbles: true,
      cancelable: true,
      ...extra,
    });
    input.dispatchEvent(ev);
    return ev;
  };

  const rows = (app: ChatApp) =>
    Array.from(app._chatView.slashMenu.querySelectorAll('.chat-view-slash-item')).map(
      (row) => row.querySelector('.chat-view-slash-name')!.textContent
    );

  it("reads the session's commands once and lists the ones matching what follows /", async () => {
    const { app, win } = await openMenu('/c');
    expect(app._apiJson).toHaveBeenCalledWith('/api/sessions/s1/slash-commands');
    expect(app._chatView.slashMenu.hidden).toBe(false);
    expect(rows(app)).toEqual(['/clear', '/code-review', '/compact']);
    expect(app._chatView.input.getAttribute('aria-expanded')).toBe('true');

    // Typing on reuses the cached list: the read happened once.
    app._chatView.input.value = '/co';
    app._chatView.input.setSelectionRange(3, 3);
    app._chatView.input.dispatchEvent(new win.Event('input'));
    await settle();
    expect(rows(app)).toEqual(['/code-review', '/compact']);
    const reads = app._apiJson.mock.calls.filter(([url]) => url === '/api/sessions/s1/slash-commands');
    expect(reads).toHaveLength(1);
  });

  it("draws a built-in's description in the page's language and a skill's as written", async () => {
    const { app, win } = await openMenu('/c');
    (win as unknown as { CodemanI18n: { t(s: string): string } }).CodemanI18n = { t: (s) => `zh:${s}` };
    app._chatView.input.dispatchEvent(new win.Event('input'));
    await settle();
    const descriptions = Array.from(app._chatView.slashMenu.querySelectorAll('.chat-view-slash-desc')).map(
      (el) => el.textContent
    );
    expect(descriptions).toEqual(['zh:Start a new session', 'Review the current diff', 'zh:Free up context']);
  });

  it('moves with the arrows and completes with Tab, keeping the rest of the message', async () => {
    const { app, win } = await openMenu('/co the notes', { caret: 3 });
    expect(rows(app)).toEqual(['/code-review', '/compact']);
    key(win, app._chatView.input, 'ArrowDown');
    expect(app._chatView.slashMenu.querySelector('[aria-selected="true"]')!.textContent).toContain('/compact');
    const ev = key(win, app._chatView.input, 'Tab');
    expect(ev.defaultPrevented).toBe(true);
    expect(app._chatView.input.value).toBe('/compact the notes');
    expect(app._chatView.input.selectionStart).toBe('/compact '.length);
    expect(app._chatView.slashMenu.hidden).toBe(true);
  });

  it('completes on Enter instead of sending, and sends once the word is a whole command name', async () => {
    const { app, win } = await openMenu('/cle');
    key(win, app._chatView.input, 'Enter');
    expect(app._chatView.input.value).toBe('/clear ');
    expect(app._api).not.toHaveBeenCalled();

    const second = await openMenu('/clear');
    expect(rows(second.app)[0]).toBe('/clear');
    key(second.win, second.app._chatView.input, 'Enter');
    await settle();
    expect(second.app._api).toHaveBeenCalledWith('/api/sessions/s1/input', expect.anything());
  });

  it('closes on Esc, on a caret past the first word, and when nothing matches', async () => {
    const { app, win } = await openMenu('/c');
    expect(app._chatView.slashMenu.hidden).toBe(false);
    key(win, app._chatView.input, 'Escape');
    expect(app._chatView.slashMenu.hidden).toBe(true);

    const typed = await openMenu('/c');
    expect(typed.app._chatView.slashMenu.hidden).toBe(false);
    typed.app._chatView.input.value = '/zzz';
    typed.app._chatView.input.setSelectionRange(4, 4);
    typed.app._chatView.input.dispatchEvent(new typed.win.Event('input'));
    expect(typed.app._chatView.slashMenu.hidden).toBe(true);

    const past = await openMenu('/c now', { caret: 2 });
    expect(past.app._chatView.slashMenu.hidden).toBe(false);
    past.app._chatView.input.setSelectionRange(6, 6);
    past.app._chatView.input.dispatchEvent(
      new (past.win as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent('click', { bubbles: true })
    );
    expect(past.app._chatView.slashMenu.hidden).toBe(true);
  });

  it('keeps the picked command highlighted when a refreshed list moves its row', async () => {
    const { app, win } = await openMenu('/c');
    const input = app._chatView.input;
    key(win, input, 'ArrowDown');
    const selected = () => app._chatView.slashMenu.querySelector('[aria-selected="true"]')!.textContent;
    expect(selected()).toContain('/code-review');

    (app as unknown as { _chatViewSlashCache: Map<string, { at: number }> })._chatViewSlashCache.get('s1')!.at = 0;
    app._apiJson.mockImplementation(async (url: string) =>
      url.endsWith('/slash-commands')
        ? { commands: [{ name: 'cat', description: 'x', kind: 'skill' }, ...commands] }
        : { messages: [] }
    );
    input.dispatchEvent(new win.Event('input'));
    await settle();
    await settle();
    expect(rows(app)).toContain('/cat');
    key(win, input, 'Tab');
    expect(input.value).toBe('/code-review ');
  });

  it('closes when the box loses focus, the session changes or Chat hides', async () => {
    const closed = (app: ChatApp) => {
      expect(app._chatView.slashMenu.hidden).toBe(true);
      expect((app._chatView as unknown as { slash: unknown }).slash).toBeNull();
      expect(app._chatView.input.getAttribute('aria-expanded')).toBe('false');
    };
    const blurred = await openMenu('/c');
    expect(blurred.app._chatView.slashMenu.hidden).toBe(false);
    blurred.app._chatView.input.dispatchEvent(new blurred.win.Event('blur'));
    closed(blurred.app);

    const switched = await openMenu('/c');
    expect(switched.app._chatView.slashMenu.hidden).toBe(false);
    switched.app.setChatViewMode('s5', 'chat');
    switched.app.activeSessionId = 's5';
    switched.app.onChatViewActiveSession('s5');
    closed(switched.app);

    const hidden = await openMenu('/c');
    expect(hidden.app._chatView.slashMenu.hidden).toBe(false);
    (hidden.app as unknown as { _chatViewHide: () => void })._chatViewHide();
    closed(hidden.app);
  });

  it('leaves Enter, Tab and the arrows to an IME composition', async () => {
    const { app, win } = await openMenu('/c');
    const before = app._chatView.slashMenu.querySelector('[aria-selected="true"]')!.textContent;
    for (const k of ['Enter', 'Tab', 'ArrowDown']) {
      const ev = key(win, app._chatView.input, k, { isComposing: true });
      expect(ev.defaultPrevented, k).toBe(false);
    }
    expect(app._chatView.input.value).toBe('/c');
    expect(app._chatView.slashMenu.querySelector('[aria-selected="true"]')!.textContent).toBe(before);
    expect(app._chatView.slashMenu.hidden).toBe(false);
    expect(app._api).not.toHaveBeenCalled();
  });

  describe('Enter on a command typed in full', () => {
    const hiddenDiff = { name: 'diff', description: '', kind: 'builtin', hidden: true };
    const skills = [
      { name: 'code-review', description: 'Review the current diff', kind: 'skill' },
      { name: 'stopper', description: 'Quit the loop', kind: 'skill' },
      { name: 'skill-creator', description: 'Create new skills', kind: 'skill' },
    ];
    const list = [hiddenDiff, ...skills];
    const sentInput = (app: ChatApp) =>
      (app._api.mock.calls[0]?.[1] as { body: { input: string } } | undefined)?.body.input;

    it('sends a hidden command instead of completing a skill that matches its description', async () => {
      const { app, win } = await openMenu('/diff', { commands: list });
      expect(rows(app)).toEqual(['/code-review']);
      key(win, app._chatView.input, 'Enter');
      await settle();
      expect(sentInput(app)).toBe('/diff\r');
      expect(app._chatView.input.value).toBe('');
    });

    it('closes the session for /quit although a skill is described with a word that starts with quit', async () => {
      const { app, win } = await openMenu('/quit', { commands: list });
      expect(rows(app)).toEqual(['/stopper']);
      const close = vi.fn(async () => true);
      (app as unknown as { closeSession: typeof close }).closeSession = close;
      key(win, app._chatView.input, 'Enter');
      await settle();
      expect(close).toHaveBeenCalledWith('s1', true);
      expect(app._api).not.toHaveBeenCalled();
    });

    it('sends /new although a skill is described as creating new things', async () => {
      const { app, win } = await openMenu('/new', { commands: list });
      expect(rows(app)).toEqual(['/skill-creator']);
      key(win, app._chatView.input, 'Enter');
      await settle();
      expect(sentInput(app)).toBe('/new\r');
    });

    it('completes a command whose name continues the typed word, so /new never ends the conversation there', async () => {
      const ticket = { name: 'new-ticket', description: 'Write a ticket', kind: 'skill' };
      const { app, win } = await openMenu('/new', { commands: [...list, ticket] });
      expect(rows(app)[0]).toBe('/new-ticket');
      key(win, app._chatView.input, 'Enter');
      await settle();
      expect(app._chatView.input.value).toBe('/new-ticket ');
      expect(app._api).not.toHaveBeenCalled();
    });

    it('still completes the highlighted row once the arrows moved it', async () => {
      const { app, win } = await openMenu('/diff', { commands: list });
      key(win, app._chatView.input, 'ArrowDown');
      key(win, app._chatView.input, 'Enter');
      expect(app._chatView.input.value).toBe('/code-review ');
      expect(app._api).not.toHaveBeenCalled();
    });
  });

  it('completes the row a press lands on, without taking focus from the box', async () => {
    const { app, win } = await openMenu('/c');
    const second = app._chatView.slashMenu.querySelectorAll('.chat-view-slash-item')[1];
    const ev = new (win as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    second.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(app._chatView.input.value).toBe('/code-review ');
    expect(app._chatView.slashMenu.hidden).toBe(true);
  });

  it('leaves the menu alone for a right or middle press on a row', async () => {
    const { app, win } = await openMenu('/c');
    const second = app._chatView.slashMenu.querySelectorAll('.chat-view-slash-item')[1];
    for (const button of [1, 2]) {
      const ev = new (win as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
        button,
      });
      second.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);
    }
    expect(app._chatView.input.value).toBe('/c');
    expect(app._chatView.slashMenu.hidden).toBe(false);
  });

  it('closes the menu when Ctrl+Enter sends, so the next Enter does not complete into the empty box', async () => {
    const { app, win } = await openMenu('/comp');
    expect(app._chatView.slashMenu.hidden).toBe(false);
    key(win, app._chatView.input, 'Enter', { ctrlKey: true });
    await settle();
    expect(app._api).toHaveBeenCalledWith('/api/sessions/s1/input', expect.anything());
    expect(app._chatView.input.value).toBe('');
    expect(app._chatView.slashMenu.hidden).toBe(true);
    expect((app._chatView as unknown as { slash: unknown }).slash).toBeNull();

    key(win, app._chatView.input, 'Enter');
    await settle();
    expect(app._chatView.input.value).toBe('');
  });

  it('keeps a menu closed with Esc closed when a command read already in flight lands', async () => {
    const { app, win } = await openMenu('/co');
    const cache = (app as unknown as { _chatViewSlashCache: Map<string, { at: number }> })._chatViewSlashCache;
    cache.get('s1')!.at = 0;
    let resolveRead: (value: unknown) => void = () => {};
    app._apiJson.mockImplementation((url: string) =>
      url.endsWith('/slash-commands')
        ? new Promise((resolve) => {
            resolveRead = resolve;
          })
        : Promise.resolve({ messages: [] })
    );

    const input = app._chatView.input;
    input.dispatchEvent(new win.Event('input'));
    // The stale list draws at once while the new read is pending.
    expect(app._chatView.slashMenu.hidden).toBe(false);
    key(win, input, 'Escape');
    expect(app._chatView.slashMenu.hidden).toBe(true);

    resolveRead({ commands });
    await settle();
    await settle();
    expect(app._chatView.slashMenu.hidden).toBe(true);
  });

  it("keeps it closed when app.js's own capture-phase Escape handler runs first", async () => {
    const { app, win } = loadModule({ realApp: true });
    const real = app as unknown as Record<string, unknown>;
    real._elemCache = {};
    real.setupColorPicker = () => {};
    const closeAllPanels = vi.fn();
    real.closeAllPanels = closeAllPanels;
    (real.setupEventListeners as () => void).call(app);
    let resolveRead: (value: unknown) => void = () => {};
    app._apiJson.mockImplementation(async (url: string) =>
      url.endsWith('/slash-commands') ? { commands } : { messages: [] }
    );
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();
    const input = app._chatView.input;
    input.focus();
    input.value = '/co';
    input.setSelectionRange(3, 3);
    input.dispatchEvent(new win.Event('input'));
    await settle();
    await settle();
    expect(app._chatView.slashMenu.hidden).toBe(false);

    // The cached list is old now, so the next keystroke starts a read that Esc overtakes.
    (app as unknown as { _chatViewSlashCache: Map<string, { at: number }> })._chatViewSlashCache.get('s1')!.at = 0;
    app._apiJson.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        })
    );
    input.dispatchEvent(new win.Event('input'));
    key(win, input, 'Escape');
    expect(app._chatView.slashMenu.hidden).toBe(true);
    expect(closeAllPanels).not.toHaveBeenCalled();

    resolveRead({ commands });
    await settle();
    await settle();
    expect(app._chatView.slashMenu.hidden).toBe(true);
  });

  it('keeps the first lookup from opening a menu after Esc, through the real app handler', async () => {
    const { app, win } = loadModule({ realApp: true });
    const real = app as unknown as Record<string, unknown>;
    real._elemCache = {};
    real.setupColorPicker = () => {};
    real.closeAllPanels = vi.fn();
    (real.setupEventListeners as () => void).call(app);
    let resolveRead: (value: unknown) => void = () => {};
    app._apiJson.mockImplementation((url: string) =>
      url.endsWith('/slash-commands')
        ? new Promise((resolve) => {
            resolveRead = resolve;
          })
        : Promise.resolve({ messages: [] })
    );
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();
    const input = app._chatView.input;
    input.focus();
    input.value = '/';
    input.setSelectionRange(1, 1);
    input.dispatchEvent(new win.Event('input'));
    // Cold cache: no menu is open yet, so Esc has nothing to close.
    expect(app._chatView.slashMenu.hidden).toBe(true);
    key(win, input, 'Escape');

    resolveRead({ commands });
    await settle();
    await settle();
    expect(app._chatView.slashMenu.hidden).toBe(true);
  });

  it('draws the menu again when a command read lands after the user typed past an Esc', async () => {
    const { app, win } = await openMenu('/co');
    const input = app._chatView.input;
    key(win, input, 'Escape');
    expect(app._chatView.slashMenu.hidden).toBe(true);
    // Nothing cached: the menu waits for the read the next keystroke starts.
    (app as unknown as { _chatViewSlashCache: Map<string, unknown> })._chatViewSlashCache.delete('s1');
    let resolveRead: (value: unknown) => void = () => {};
    app._apiJson.mockImplementation((url: string) =>
      url.endsWith('/slash-commands')
        ? new Promise((resolve) => {
            resolveRead = resolve;
          })
        : Promise.resolve({ messages: [] })
    );

    input.value = '/c';
    input.setSelectionRange(2, 2);
    input.dispatchEvent(new win.Event('input'));
    expect(app._chatView.slashMenu.hidden).toBe(true);

    resolveRead({ commands });
    await settle();
    await settle();
    expect(app._chatView.slashMenu.hidden).toBe(false);
    expect((app._chatView as unknown as { slash: unknown }).slash).not.toBeNull();
  });

  it("ends an Esc dismissal at a session switch, so the other session's menu draws when its read lands", async () => {
    const { app, win } = await openMenu('/co');
    key(win, app._chatView.input, 'Escape');
    expect(app._chatView.slashMenu.hidden).toBe(true);
    let resolveRead: (value: unknown) => void = () => {};
    app._apiJson.mockImplementation((url: string) =>
      url.endsWith('/slash-commands')
        ? new Promise((resolve) => {
            resolveRead = resolve;
          })
        : Promise.resolve({ messages: [] })
    );

    // s5 has no cached list, and its draft comes back without an input event.
    (app as unknown as { _chatViewDrafts: () => Map<string, string> })._chatViewDrafts().set('s5', '/co');
    app.setChatViewMode('s5', 'chat');
    app.activeSessionId = 's5';
    app.onChatViewActiveSession('s5');
    const input = app._chatView.input;
    expect(input.value).toBe('/co');
    input.focus();
    input.setSelectionRange(3, 3);
    // A click on the restored draft starts the read.
    input.dispatchEvent(
      new (win as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent('click', { bubbles: true })
    );
    expect(app._apiJson).toHaveBeenCalledWith('/api/sessions/s5/slash-commands');
    expect(app._chatView.slashMenu.hidden).toBe(true);

    resolveRead({ commands });
    await settle();
    await settle();
    expect(app._chatView.slashMenu.hidden).toBe(false);
    expect(rows(app)).toEqual(['/code-review', '/compact']);
  });
});

describe('chat view slash commands that do more than send', () => {
  const h = loadHelpers();
  const slashReads = (app: ChatApp) =>
    app._apiJson.mock.calls.filter(([url]) => String(url).endsWith('/slash-commands')).length;
  const pickerSessions = (app: ChatApp) =>
    (app as unknown as { _chatViewPickerSessions?: Set<string> })._chatViewPickerSessions;

  it('tells /quit, /exit, /clear and other commands apart, and whether anything follows the name', () => {
    expect(h.slashIntent(' /quit ')).toEqual({ kind: 'close', name: 'quit', bare: true });
    expect(h.slashIntent('/exit')).toEqual({ kind: 'close', name: 'exit', bare: true });
    expect(h.slashIntent('/clear')).toEqual({ kind: 'clear', name: 'clear', bare: true });
    expect(h.slashIntent('/clear my name')).toEqual({ kind: 'clear', name: 'clear', bare: false });
    expect(h.slashIntent('/model')).toEqual({ kind: 'command', name: 'model', bare: true });
    expect(h.slashIntent('/btw one\ntwo')).toEqual({ kind: 'command', name: 'btw', bare: false });
    expect(h.slashIntent('quit')).toBeNull();
    expect(h.slashIntent('/quit now')?.kind).toBe('command');
    expect(h.slashIntent('/home/me/file.txt is broken')).toBeNull();
  });

  it('takes /new and /reset as /clear, unless the user has a command of that name', () => {
    for (const name of ['new', 'reset']) {
      expect(h.slashIntent(`/${name}`)?.kind).toBe('clear');
      expect(h.slashIntent(`/${name}`, [{ name: 'clear' }])?.kind).toBe('clear');
      expect(h.slashIntent(`/${name}`, [{ name }])?.kind).toBe('command');
    }
  });

  it('opens the terminal for an `always` command whatever follows, and for a `bare` one only bare', () => {
    const list = [
      { name: 'btw', opensTerminal: 'always' },
      { name: 'model', opensTerminal: 'bare' },
      { name: 'compact' },
    ];
    const opens = (value: string) => h.opensTerminal(list, h.slashIntent(value));
    expect(opens('/btw')).toBe(true);
    expect(opens('/btw what is this?')).toBe(true);
    expect(opens('/model')).toBe(true);
    expect(opens('/model opus')).toBe(false);
    expect(opens('/compact')).toBe(false);
    expect(opens('/unknown')).toBe(false);
    expect(h.opensTerminal(null, { name: 'btw', bare: true })).toBe(false);
  });

  it.each(['/btw what is this?', '/add-dir /tmp', '/theme', '/settings'])(
    'shows the terminal after %s, by the list the server really answers with',
    async (value) => {
      const { app } = loadModule();
      app._apiJson.mockImplementation(async (url: string) =>
        url.endsWith('/slash-commands') ? { commands: CLAUDE_BUILTIN_COMMANDS } : { messages: [] }
      );
      app.setChatViewMode('s1', 'chat');
      app.onChatViewActiveSession('s1');
      await settle();
      app._chatView.input.value = value;
      await app._chatViewSend();
      await settle();
      expect(app._api).toHaveBeenCalledWith('/api/sessions/s1/input', expect.anything());
      expect(app.chatViewModeFor('s1')).toBe('terminal');
      expect(app._chatView.root.hidden).toBe(true);
    }
  );

  it('keeps Chat in front after /model opus', async () => {
    const { app } = loadModule();
    app._apiJson.mockImplementation(async (url: string) =>
      url.endsWith('/slash-commands') ? { commands: CLAUDE_BUILTIN_COMMANDS } : { messages: [] }
    );
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();
    app._chatView.input.value = '/model opus';
    await app._chatViewSend();
    await settle();
    expect(app._api).toHaveBeenCalledWith('/api/sessions/s1/input', expect.anything());
    expect(app.chatViewModeFor('s1')).toBe('chat');
  });

  it('closes the session at once for /quit, the way the close button does, and sends nothing', async () => {
    const { app } = loadModule();
    const close = vi.fn(async () => true);
    (app as unknown as { closeSession: typeof close }).closeSession = close;
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    app._chatView.input.value = '/quit';
    await app._chatViewSend();
    expect(close).toHaveBeenCalledWith('s1', true);
    expect(app._api).not.toHaveBeenCalled();
    expect(app._chatView.input.value).toBe('');
  });

  it.each(['/resume abc', '/continue abc'])('shows the older conversation %s opens after a /clear', async (value) => {
    const old: Msg[] = [
      { role: 'user', text: 'old prompt', turn: 1, timestamp: '2026-11-25T08:00:00Z' } as Msg,
      { role: 'assistant', text: 'old answer', turn: 1, timestamp: '2026-11-25T08:00:05Z' } as Msg,
    ];
    const { app } = loadModule({ messages: [old, old, old] });
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();
    app._chatView.input.value = '/clear';
    await app._chatViewSend();
    expect(app._chatView.thread.textContent).toBe('');

    app._chatView.input.value = value;
    await app._chatViewSend();
    await settle();
    await app._chatViewFetch();
    expect(app._chatView.thread.textContent).toContain('old answer');
  });

  it('keeps the thread and the text when a /clear is refused', async () => {
    const old: Msg[] = [
      { role: 'user', text: 'old prompt', turn: 1, timestamp: '2026-11-25T08:00:00Z' } as Msg,
      { role: 'assistant', text: 'old answer', turn: 1, timestamp: '2026-11-25T08:00:05Z' } as Msg,
    ];
    const { app } = loadModule({ messages: [old] });
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();
    app._api.mockResolvedValue({ ok: false, status: 400, json: async () => ({ error: 'refused' }) });
    app._chatView.input.value = '/clear';
    await app._chatViewSend();
    expect(app._chatView.thread.textContent).toContain('old answer');
    expect(app._chatView.input.value).toBe('/clear');
    await app._chatViewFetch();
    expect(app._chatView.thread.textContent).toContain('old answer');
  });

  it('cuts at the browser clock after /clear when no message has a timestamp', async () => {
    const bare: Msg[] = [{ role: 'user', text: 'no stamp', turn: 1 }];
    const mixed: Msg[] = [
      { role: 'user', text: 'older one', turn: 1, timestamp: '2026-11-25T08:00:00Z' } as Msg,
      { role: 'assistant', text: 'newer one', turn: 1, timestamp: '2026-11-25T09:00:05Z' } as Msg,
    ];
    const { app } = loadModule({ messages: [bare, mixed] });
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-25T09:00:00Z'));
    try {
      app.setChatViewMode('s1', 'chat');
      app.onChatViewActiveSession('s1');
      await settle();
      app._chatView.input.value = '/clear';
      await app._chatViewSend();
      await app._chatViewFetch();
      expect(app._chatView.thread.textContent).toContain('newer one');
      expect(app._chatView.thread.textContent).not.toContain('older one');
    } finally {
      now.mockRestore();
    }
  });

  it('keeps the first cut when a second /clear goes out before the server has moved', async () => {
    const old: Msg[] = [
      { role: 'user', text: 'old prompt', turn: 1, timestamp: '2026-11-25T08:00:00Z' } as Msg,
      { role: 'assistant', text: 'old answer', turn: 1, timestamp: '2026-11-25T08:00:05Z' } as Msg,
    ];
    const { app } = loadModule({ messages: [old, old, old] });
    // The browser's clock runs behind the server's.
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-25T07:59:00Z'));
    try {
      app.setChatViewMode('s1', 'chat');
      app.onChatViewActiveSession('s1');
      await settle();
      for (const value of ['/clear', '/clear my-task']) {
        app._chatView.input.value = value;
        await app._chatViewSend();
        await app._chatViewFetch();
        expect(app._chatView.thread.textContent, value).toBe('');
      }
      expect(app._api).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('ends the /clear cut once the server reads the new conversation', async () => {
    const old: Msg[] = [
      { role: 'user', text: 'old prompt', turn: 1, timestamp: '2026-11-25T08:00:00Z' } as Msg,
      { role: 'assistant', text: 'old answer', turn: 1, timestamp: '2026-11-25T08:00:05Z' } as Msg,
    ];
    const fresh: Msg[] = [{ role: 'user', text: 'new prompt', turn: 1, timestamp: '2026-11-25T08:01:00Z' } as Msg];
    const { app } = loadModule({ messages: [old, old, fresh, old] });
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();
    app._chatView.input.value = '/clear';
    await app._chatViewSend();
    await app._chatViewFetch();
    expect(app._chatView.thread.textContent).toBe('');
    await app._chatViewFetch();
    expect(app._chatView.thread.textContent).toContain('new prompt');

    // A conversation resumed from the terminal is an older one, and it shows.
    await app._chatViewFetch();
    expect(app._chatView.thread.textContent).toContain('old answer');
  });

  it.each(['/clear', '/clear my name', '/new'])('empties the thread on %s until the server moves on', async (value) => {
    const old: Msg[] = [
      { role: 'user', text: 'old prompt', turn: 1, timestamp: '2026-11-25T08:00:00Z' } as Msg,
      { role: 'assistant', text: 'old answer', turn: 1, timestamp: '2026-11-25T08:00:05Z' } as Msg,
    ];
    const fresh: Msg[] = [{ role: 'user', text: 'new prompt', turn: 1, timestamp: '2026-11-25T08:01:00Z' } as Msg];
    const { app } = loadModule({ messages: [old, old, fresh] });
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();
    expect(app._chatView.thread.textContent).toContain('old answer');

    app._chatView.input.value = value;
    await app._chatViewSend();
    expect(app._api).toHaveBeenCalledWith('/api/sessions/s1/input', expect.anything());
    expect(app._chatView.thread.textContent).toBe('');

    // The server still reads the old conversation: nothing of it comes back.
    await app._chatViewFetch();
    expect(app._chatView.thread.textContent).toBe('');
    // The next prompt is the new conversation's, and it shows.
    await app._chatViewFetch();
    expect(app._chatView.thread.textContent).toContain('new prompt');
  });

  it('keeps the box locked while a picker command waits for the command list, then lets the terminal take it', async () => {
    const { app } = loadModule();
    let resolveRead: (value: unknown) => void = () => {};
    app._apiJson.mockImplementation((url: string) =>
      url.endsWith('/slash-commands')
        ? new Promise((resolve) => {
            resolveRead = resolve;
          })
        : Promise.resolve({ messages: [] })
    );
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();
    app._chatView.input.value = '/model';
    await app._chatViewSend();
    expect(app._api).toHaveBeenCalledTimes(1);

    app._chatView.input.value = 'hello';
    await app._chatViewSend();
    expect(app._api).toHaveBeenCalledTimes(1);
    expect(app._chatView.input.value).toBe('hello');

    resolveRead({ commands: [{ name: 'model', description: '', kind: 'builtin', opensTerminal: 'bare' }] });
    await settle();
    await settle();
    expect(app._chatView.root.hidden).toBe(true);
    await app._chatViewSend();
    expect(app._api).toHaveBeenCalledTimes(2);
  });

  it('lets the box send again after a bound when the command list never arrives', async () => {
    vi.useFakeTimers();
    try {
      const { app } = loadModule();
      app._apiJson.mockImplementation((url: string) =>
        url.endsWith('/slash-commands') ? new Promise(() => {}) : Promise.resolve({ messages: [] })
      );
      app.setChatViewMode('s1', 'chat');
      app.onChatViewActiveSession('s1');
      await vi.advanceTimersByTimeAsync(0);
      app._chatView.input.value = '/model';
      await app._chatViewSend();
      app._chatView.input.value = 'hello';
      await app._chatViewSend();
      expect(app._api).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5000);
      await app._chatViewSend();
      expect(app._api).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the terminal for a bare picker command without changing the remembered choice', async () => {
    const { app, win } = loadModule();
    app._apiJson.mockImplementation(async (url: string) =>
      url.endsWith('/slash-commands')
        ? {
            commands: [
              { name: 'model', description: '', kind: 'builtin', opensTerminal: 'bare' },
              { name: 'rename', description: '', kind: 'builtin' },
            ],
          }
        : { messages: [] }
    );
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();

    app._chatView.input.value = '/rename';
    await app._chatViewSend();
    await settle();
    expect(app.chatViewModeFor('s1')).toBe('chat');
    // The picker waits for the cache's own read and issues none of its own.
    const reads = () => app._apiJson.mock.calls.filter(([url]) => String(url).endsWith('/slash-commands')).length;
    expect(reads()).toBe(1);

    app._chatView.input.value = '/model';
    await app._chatViewSend();
    await settle();
    expect(app.chatViewModeFor('s1')).toBe('terminal');
    expect(reads()).toBe(1);
    expect(app._chatView.root.hidden).toBe(true);
    expect(JSON.parse(win.localStorage.getItem('codeman:chatViewModes')!)).toEqual({ s1: 'chat' });
    expect(app.showToast).toHaveBeenCalledWith(expect.stringContaining('/model opens in the terminal'), 'info');

    // Switching back ends it.
    app.setChatViewMode('s1', 'chat');
    expect(app.chatViewModeFor('s1')).toBe('chat');
  });

  it('waits for the command read in flight before a first bare picker command decides', async () => {
    const { app } = loadModule();
    let resolveRead: (value: unknown) => void = () => {};
    app._apiJson.mockImplementation((url: string) =>
      url.endsWith('/slash-commands')
        ? new Promise((resolve) => {
            resolveRead = resolve;
          })
        : Promise.resolve({ messages: [] })
    );
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();

    app._chatView.input.value = '/model';
    await app._chatViewSend();
    await settle();
    // The prompt went out, and the picker still waits for the list.
    expect(app._api).toHaveBeenCalledWith('/api/sessions/s1/input', expect.anything());
    expect(app._chatView.root.hidden).toBe(false);

    resolveRead({ commands: [{ name: 'model', description: '', kind: 'builtin', opensTerminal: 'bare' }] });
    await settle();
    await settle();
    expect(pickerSessions(app)?.has('s1')).toBe(true);
    expect(app._chatView.root.hidden).toBe(true);
    expect(slashReads(app)).toBe(1);
  });

  it('reads the command list again for a bare picker command sent soon after a failed read', async () => {
    const { app } = loadModule();
    let failed = false;
    app._apiJson.mockImplementation(async (url: string) => {
      if (!url.endsWith('/slash-commands')) return { messages: [] };
      // _apiJson answers null for a network error or a status that is not ok.
      if (!failed) {
        failed = true;
        return null;
      }
      return {
        commands: [
          { name: 'model', description: '', kind: 'builtin', opensTerminal: 'bare' },
          { name: 'rename', description: '', kind: 'builtin' },
        ],
      };
    });
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    await settle();

    app._chatView.input.value = '/rename';
    await app._chatViewSend();
    await settle();
    expect(slashReads(app)).toBe(1);
    expect(pickerSessions(app)?.has('s1')).toBeFalsy();

    app._chatView.input.value = '/model';
    await app._chatViewSend();
    await settle();
    expect(slashReads(app)).toBe(2);
    expect(pickerSessions(app)?.has('s1')).toBe(true);
    expect(app._chatView.root.hidden).toBe(true);
  });
});

describe('chat view wiring', () => {
  it("swallows the toggle chord in the xterm key handler and in Pane B's", () => {
    const terminalUi = read('terminal-ui.js');
    expect(terminalUi).toMatch(/shouldToggleChatViewFromShortcut\?\.\(ev\)\)\s*\{\s*return false;/);
    const tile = read('terminal-tile.js');
    expect(tile).toContain(
      "if (ev.type === 'keydown' && global.app?.shouldToggleChatViewFromShortcut?.(ev)) return false;"
    );
  });

  it('re-reads the conversation after an SSE reconnect onto the session on screen', () => {
    const app = read('app.js');
    expect(app).toMatch(
      /void this\._onSessionNeedsRefresh\(\{ id: restoreId \}\);[\s\S]{0,300}?this\._chatViewReload\?\.\(\{ immediate: true \}\);/
    );
  });

  it('hides the chat view when the home screen shows', () => {
    const terminalUi = read('terminal-ui.js');
    expect(terminalUi).toMatch(/\n {2}showWelcome\(\) \{\n {4}this\._chatViewHide\?\.\(\);/);
  });

  it('keeps the chat view layers under the narrow-width sidebar drawer', () => {
    // The drawer (z-index 12, mobile.css) is a sibling of .terminal-wrap: the chat view's 20 and 21
    // must stay inside the terminal area's own stacking context.
    const css = read('styles.css');
    expect(css).toMatch(/\n\.terminal-wrap \{[^}]*isolation: isolate;[^}]*\}/);
  });

  it('binds Alt+Shift+C to the toggle in the shortcut registry', () => {
    const app = read('app.js');
    expect(app).toMatch(
      /id: 'toggle-chat-view',[\s\S]*?modifiers: \['alt', 'shift'\], key: 'C', code: 'KeyC'[\s\S]*?action: 'toggleChatView'/
    );
    expect(app).toContain('toggleChatView: () => this.toggleChatView?.()');
  });

  it('keeps chatViewDefault per device and out of the server PUT', () => {
    const settings = read('settings-ui.js');
    expect(settings).toMatch(/'showEditHistory', 'chatViewDefault',/);
    expect(settings).toContain('chatViewDefault: _cvd,');
    const schemas = readFileSync(resolve(import.meta.dirname, '../src/web/schemas.ts'), 'utf8');
    expect(schemas).not.toContain('chatViewDefault');
  });

  it('keeps showChatViewSwitch per device, out of the server PUT, and off when absent', () => {
    const settings = read('settings-ui.js');
    expect(settings).toMatch(/'showEditHistory', 'chatViewDefault', 'showChatViewSwitch',/);
    expect(settings).toContain('showChatViewSwitch: _scvs,');
    expect(settings).toContain(
      "document.getElementById('appSettingsShowChatViewSwitch').checked = settings.showChatViewSwitch === true;"
    );
    const schemas = readFileSync(resolve(import.meta.dirname, '../src/web/schemas.ts'), 'utf8');
    expect(schemas).not.toContain('showChatViewSwitch');
    // A settings save re-syncs the chat view, so the switch follows the new value at once.
    expect(settings).toMatch(/this\._chatViewSync\?\.\(\);/);
    const html = read('index.html');
    expect(html).toContain('id="appSettingsShowChatViewSwitch"');
  });

  it("lets Escape in the message box close only the / menu, ahead of the global handler's closes", () => {
    const app = read('app.js');
    const escape = app.slice(app.indexOf("if (e.key === 'Escape') {"), app.indexOf('this.closeAllPanels();'));
    expect(escape).toMatch(
      /if \(e\.target\?\.classList\?\.contains\('chat-view-input'\) && this\._chatView\?\.slash\) \{[^}]*this\._chatViewSlashClose\(\);\s*return;/
    );
  });

  it('passes the keep-alive flag of session:working and session:idle to the chat view', () => {
    const app = read('app.js');
    expect(app).toContain('this.onChatViewTurnEvent?.(data.id, true, data.keepAlive);');
    expect(app).toContain('this.onChatViewTurnEvent?.(data.id, false, data.keepAlive);');
  });

  it('hides the CJK input field on a touch device while Chat shows', () => {
    // The field is fixed over the bottom of the chat view there, and its text goes into the pane.
    const css = read('styles.css');
    expect(css).toMatch(
      /\nbody\.chat-view-showing\.touch-device #cjkInput\.cjk-input-visible \{\s*display: none !important;\s*\}/
    );
  });

  it("starts the chat layer and its switch below Pane A's split header", () => {
    const css = read('styles.css');
    expect(css).toMatch(/\.terminal-pane-a-header ~ \.chat-view \{\s*top: 28px;\s*\}/);
    expect(css).toMatch(/\.terminal-pane-a-header ~ \.chat-view-toggle \{\s*top: 36px;\s*\}/);
  });

  it("keeps the status line's row in the layout while it is hidden", () => {
    // A status line that came and went, or wrapped, moved the whole conversation above it.
    const css = read('styles.css');
    expect(css).toMatch(/\n\.chat-view-status\[hidden\] \{\s*visibility: hidden;\s*\}/);
    // Nobody sees the hidden dot, so it does not pulse.
    expect(css).toMatch(/\n\.chat-view-status\[hidden\] \.chat-view-status-dot \{\s*animation: none;\s*\}/);
    expect(css).toMatch(/\n\.chat-view-status-text \{[^}]*white-space: nowrap;[^}]*\}/);
    expect(css).not.toMatch(/\.chat-view-status\[hidden\],/);

    // A row with no text would have no height, so a blank row holds a no-break space.
    const { app } = loadModule();
    app.setChatViewMode('s1', 'chat');
    app.onChatViewActiveSession('s1');
    const text = app._chatView.root.querySelector('.chat-view-status-text') as HTMLElement;
    expect(text.textContent).toBe('\u00a0');
  });

  it('centres the empty notice over the Response Viewer paragraph margin', () => {
    // The notice is a <p> directly inside .response-viewer-body, whose `> p` margin rule
    // outranks `.chat-view-empty` alone and left it against the window's left edge.
    const css = read('styles.css');
    expect(css).toMatch(/\.chat-view-scroll > \.chat-view-empty \{\s*margin-left: auto;\s*margin-right: auto;\s*\}/);
  });

  it('loads chat-view.js after local-model-ui.js', () => {
    const html = read('index.html');
    expect(html.indexOf('src="chat-view.js"')).toBeGreaterThan(html.indexOf('src="local-model-ui.js"'));
  });
});
