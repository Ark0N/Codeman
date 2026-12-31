/**
 * @fileoverview Picking Claude as the speech engine while the server may not use its login.
 *
 * The engine pick is per device and `claudeVoiceEnabled` is a synced switch in another group, so
 * the pick alone used to save fine and leave a mic that only answered "Claude voice is off".
 * Settings now offers Turn on right under the pick (which never flips the switch by itself), and a
 * mic press asks the server again before it refuses. Real voice-input.js, settings-ui.js and
 * index.html, and a real server for the status answer right after a save. Port: 0.
 */
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebServer } from '../src/web/server.js';

const read = (name: string) => readFileSync(new URL(`../src/web/public/${name}`, import.meta.url), 'utf8');
const INDEX = read('index.html');
const windows: { close(): void }[] = [];
afterEach(() => {
  for (const win of windows.splice(0)) win.close();
});

type Status = { available: boolean; reason?: string };

function boot(cached: Status | null, answer: Status | Error, readOnly = false) {
  const dom = new JSDOM(INDEX, { url: 'http://localhost/', runScripts: 'outside-only' });
  const win = dom.window as any;
  windows.push(win);
  win.fetch = vi.fn(async () => {
    if (answer instanceof Error) throw answer;
    return { json: async () => ({ success: true, data: answer }) };
  });
  win.localStorage.setItem('codeman-voice-settings', JSON.stringify({ provider: 'claude' }));
  win.eval(`var app = { activeSessionId: 's1' }; var CodemanApp = function () {};
    ${read('voice-input.js')}
    ${read('settings-ui.js')}
    window.__v = VoiceInput; window.__c = ClaudeVoiceProvider; window.__app = app; window.__A = CodemanApp;`);
  const voice = win.__v;
  voice._claudeStatus = cached;
  voice._startDurationTimer = voice._showPreview = voice._updateButtons = vi.fn();
  win.__c.start = vi.fn();
  win.__app.showToast = vi.fn();
  const ui = Object.create(win.__A.prototype);
  ui._settingsReadOnly = () => readOnly;
  const el = (id: string) => win.document.getElementById(id);
  return {
    voice,
    ui,
    el,
    start: win.__c.start,
    toast: win.__app.showToast,
    fetch: win.fetch,
    rowShown: () => !el('voiceClaudeOffRow').classList.contains('set-field-hidden'),
  };
}

const OFF = { available: false, reason: 'disabled' };

describe('a mic press while Claude voice reads as unavailable', () => {
  it('starts on the first press when the server has become ready since', async () => {
    for (const cached of [OFF, { available: false, reason: 'expired' }, null]) {
      const { voice, start, toast } = boot(cached, { available: true });
      voice.start();
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
      expect(toast).not.toHaveBeenCalled();
    }
  });

  it.each([
    [OFF, /off on this server.*under Speech engine/],
    [{ available: false, reason: 'expired' }, /expired/],
    [{ available: false, reason: 'malformed' }, /could not be read/],
    [{ available: false, reason: 'no-credentials' }, /No Claude Code login/],
    [new Error('offline'), /Could not ask the server/],
  ] as const)('names the reason %o', async (answer, message) => {
    const { voice, start, toast } = boot(null, answer as Status | Error);
    voice.start();
    await vi.waitFor(() => expect(toast).toHaveBeenCalledOnce());
    expect(toast.mock.calls[0][0]).toMatch(message);
    expect(start).not.toHaveBeenCalled();
    expect(voice.isRecording).toBe(false);
  });

  it('asks once for two quick presses', async () => {
    const { voice, start, fetch } = boot(OFF, { available: true });
    voice.start();
    voice.start();
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe('the Turn on row in Settings > Voice', () => {
  it('appears for a Claude pick, never flips the switch by itself, and Turn on ticks it', () => {
    const { ui, el, rowShown } = boot(OFF, OFF);
    ui._syncClaudeVoiceHint();
    expect(rowShown()).toBe(false);

    el('voiceProvider').value = 'claude';
    ui._syncClaudeVoiceHint();
    expect(rowShown()).toBe(true);
    expect(el('appSettingsClaudeVoice').checked).toBe(false);
    expect(el('voiceClaudeOffDesc').textContent).toMatch(/billed/);

    ui.turnOnClaudeVoice();
    expect(el('appSettingsClaudeVoice').checked).toBe(true);
    expect(el('voiceClaudeOffLabel').textContent).toMatch(/when you save/);
    expect(el('voiceClaudeTurnOnBtn').style.display).toBe('none');
  });

  it('is gone once the server allows it', () => {
    const { ui, el, rowShown } = boot({ available: true }, { available: true });
    el('voiceProvider').value = 'claude';
    el('appSettingsClaudeVoice').checked = true;
    ui._syncClaudeVoiceHint();
    expect(rowShown()).toBe(false);
  });

  it('offers no button to a non-admin, whose save the server refuses', () => {
    const { ui, el, rowShown } = boot(OFF, OFF, true);
    el('voiceProvider').value = 'claude';
    ui._syncClaudeVoiceHint();
    expect(rowShown()).toBe(true);
    expect(el('voiceClaudeTurnOnBtn').style.display).toBe('none');
    expect(el('voiceClaudeOffDesc').textContent).toMatch(/Only an admin/);
  });
});

describe('GET /api/voice/status right after a save', () => {
  it('answers from the saved switch, not from the settings cache', async () => {
    const server = new WebServer(0, false, true);
    await server.start();
    try {
      const base = `http://localhost:${server.boundPort}`;
      const save = (on: boolean) =>
        fetch(`${base}/api/settings`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ claudeVoiceEnabled: on }),
        });
      const reason = async () => (await (await fetch(`${base}/api/voice/status`)).json()).data.reason;
      expect((await save(false)).ok).toBe(true);
      expect(await reason()).toBe('disabled');
      expect((await save(true)).ok).toBe(true);
      expect(await reason()).not.toBe('disabled');
    } finally {
      await server.stop();
    }
  }, 60000);
});
