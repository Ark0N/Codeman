/**
 * @fileoverview The chat view's strings in Chinese (zh-CN), run through the real translator.
 *
 * chat-view.js looks its strings up itself (`_chatViewT`), because i18n.js skips the textarea
 * and the `data-i18n-skip` conversation. Pinned here:
 * - each string the chat view draws or toasts reads in Chinese, and the numbers in it survive;
 * - the "too long" and "not sent" toasts keep their numbers and reasons, and no catch-all
 *   `Message (.+)` pattern turns other text into a "send a message to" line;
 * - the message box placeholders are `{agent}` templates with their own entries;
 * - the setting that shows or hides the Chat / Terminal switch reads in Chinese.
 * - the toast for a picker command that opens in the terminal fills its `{command}` slot;
 * - every built-in command description in the `/` menu has a Chinese entry of its own.
 *
 * Port: N/A.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { afterAll, describe, expect, it } from 'vitest';
import { CLAUDE_BUILTIN_COMMANDS } from '../src/claude-slash-commands.js';

const I18N = readFileSync(resolve(import.meta.dirname, '../src/web/public/i18n.js'), 'utf8');

type Api = { t(s: string, vars?: Record<string, string>): string; configure(o: Record<string, string>): void };

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  runScripts: 'outside-only',
  url: 'http://localhost/',
});
vm.runInContext(I18N, dom.getInternalVMContext(), { filename: 'i18n.js' });
const api = (dom.window as unknown as { CodemanI18n: Api }).CodemanI18n;
api.configure({ language: 'zh-CN' });
afterAll(() => dom.window.close());

describe('the chat view in zh-CN', () => {
  it('takes the too-long toast by its own pattern and keeps the limit', () => {
    const text = api.t('Message too long to send (maximum 1,000 characters)');
    expect(text).toBe('消息过长，无法发送（最多 1,000 个字符）');
    expect(text).not.toContain('发消息');
  });

  it('says the agent exited, with its label passed through', () => {
    expect(api.t('Claude has exited. The terminal shows how it ended.')).toBe(
      'Claude 已退出。终端中显示了它是如何结束的。'
    );
  });

  it('takes the refused-send toast by its own pattern and keeps the reason', () => {
    expect(api.t('Message not sent: Input too long')).toBe('消息未发送：Input too long');
  });

  it("translates the `/` menu's accessible name", () => {
    expect(api.t('Commands')).toBe('命令');
  });

  it('translates the message box placeholders, with the agent filled in', () => {
    expect(api.t('Message {agent}', { agent: 'Claude' })).toBe('给 Claude 发消息');
    expect(api.t('Message {agent} (Enter to send, Shift+Enter for a new line)', { agent: 'Claude' })).toBe(
      '给 Claude 发消息（Enter 发送，Shift+Enter 换行）'
    );
  });

  it('leaves other text that starts with Message alone', () => {
    expect(api.t('Message Claude')).toBe('Message Claude');
    expect(api.t('Message queue drained')).toBe('Message queue drained');
  });

  it('takes the connection-failure toast by its static entry', () => {
    const text = api.t(
      'Message may not have been sent. Check the connection and the conversation before sending it again.'
    );
    expect(text).toBe('消息可能未发送。请先检查连接和对话，再重新发送。');
    expect(text).not.toContain('发消息');
  });

  it('translates the message box label and the composer buttons', () => {
    expect(api.t('Message')).toBe('消息');
    expect(api.t('Attach files')).toBe('附加文件');
    expect(api.t('Interrupt the current turn (sends Esc)')).toBe('中断当前轮次（发送 Esc）');
  });

  it("translates the queued note under a prompt that waits in Claude's queue", () => {
    expect(api.t('Chat view: queued note')).toBe('排队中');
    // A bare key would also catch the connection tile's value word, which the lookup's case
    // folding reaches (test/header-stats-style.test.ts).
    expect(api.t('queued')).toBe('queued');
  });

  it('translates the fold button, the empty notice, the status line and the dialog notice', () => {
    expect(api.t('Show all (3 lines)')).toBe('显示全部（3 行）');
    expect(api.t('No messages yet. Send a prompt to start.')).toBe('还没有消息。发送提示词开始。');
    expect(api.t('Working')).toBe('工作中');
    expect(api.t('Claude is waiting for your answer in the terminal.')).toBe('Claude 正在终端中等待你的回答。');
    // The notification drawer shows the same sentence without the period.
    expect(api.t('Codex is waiting for your answer in the terminal')).toBe('Codex 正在终端中等待你的回答');
  });

  it('translates the Chat / Terminal switch setting', () => {
    expect(api.t('Show the Chat / Terminal switch')).toBe('显示聊天 / 终端开关');
    expect(
      api.t(
        'Show the Chat / Terminal switch at the top right of a Claude session. Alt+Shift+C switches views without it. Not on phones.'
      )
    ).toBe('在 Claude 会话右上角显示聊天 / 终端开关。没有它时，Alt+Shift+C 也能切换视图。手机上不可用。');
  });

  it('translates inline approval notices, actions and prompt details', () => {
    expect(api.t('Approval needed')).toBe('需要批准');
    expect(api.t('Question for you')).toBe('有问题需要回答');
    expect(api.t('Terminal prompt details')).toBe('终端提示详情');
    expect(api.t('Open terminal')).toBe('打开终端');
    expect(api.t('Sending answer...')).toBe('正在发送回答…');
    expect(api.t('Answer sent')).toBe('回答已发送');
    expect(api.t('Denied')).toBe('已拒绝');
    expect(api.t('Could not answer, the prompt may already be resolved')).toBe('无法回答，此提示可能已处理');
    expect(api.t('Respond to the pending prompt before sending a message')).toBe('请先回答当前提示，再发送消息');
    expect(api.t('{agent} is waiting for your answer in the terminal.', { agent: 'Claude' })).toBe(
      'Claude 正在终端中等待你的回答。'
    );
  });

  it('translates the picker toast through its own entry and keeps the command', () => {
    expect(api.t('/{command} opens in the terminal. Press Alt+Shift+C to go back to Chat.', { command: 'model' })).toBe(
      '/model 在终端中打开。按 Alt+Shift+C 返回聊天。'
    );
  });

  it("translates every built-in command's description in the `/` menu", () => {
    for (const command of CLAUDE_BUILTIN_COMMANDS.filter((c) => !c.hidden)) {
      const text = api.t(command.description);
      expect(text, command.name).not.toBe(command.description);
      expect(text, command.name).toMatch(/[\u4e00-\u9fff]/);
    }
    expect(api.t("Set the model's effort level")).toBe('设置模型的思考强度');
  });
});
