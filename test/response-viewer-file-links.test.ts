/**
 * @fileoverview Response-viewer file-path linkifier (`CodemanApp._linkifyFilePaths`).
 *
 * The viewer renders markdown, so a path an agent wrote — "wrote the chart to
 * /tmp/.../chart.png" — arrived as inert text: the terminal's link provider
 * never sees the chat, and the file it just produced was a copy-paste away
 * instead of a click. The linkifier wraps those paths in an anchor the click
 * delegate hands to the file-preview overlay.
 *
 * Two properties matter more than the linking itself and are pinned here:
 *
 *  1. **The text is untouched.** Anchors are built from TEXT NODES with DOM
 *     APIs, never by rebuilding already-sanitized markup as a string, so the
 *     message reads identically and "copy code" still yields exactly what the
 *     agent printed.
 *  2. **Model output cannot become markup.** The source is model text; a
 *     path-shaped string carrying HTML must stay text.
 *
 * Loaded via `vm` with a jsdom document injected (same technique as
 * connection-indicator.test.ts — no per-file jsdom environment, which would
 * externalize node:fs under vite).
 */
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>');
const { document, NodeFilter } = dom.window;

const fetchResponse = vi.fn();

function loadCodemanAppClass() {
  const constants = readFileSync(resolve(import.meta.dirname, '../src/web/public/constants.js'), 'utf8');
  const source = readFileSync(resolve(import.meta.dirname, '../src/web/public/app.js'), 'utf8');
  const context = vm.createContext({
    console,
    URL,
    performance,
    setInterval: vi.fn(),
    clearInterval: vi.fn(),
    setTimeout,
    clearTimeout,
    requestAnimationFrame: vi.fn(),
    HTMLCanvasElement: class HTMLCanvasElement {},
    fetch: fetchResponse,
    document,
    NodeFilter,
    marked,
    URL,
    localStorage: { length: 0, key: vi.fn(), getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() },
    window: {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      __codemanCodexRolloutModes: ['custom-codex'],
    },
    MobileDetection: {},
  });
  const terminalUi = readFileSync(resolve(import.meta.dirname, '../src/web/public/terminal-ui.js'), 'utf8');
  const addEventListener = vi.spyOn(document, 'addEventListener').mockImplementation(() => {});
  try {
    vm.runInContext(`${constants}\n${source}\n${terminalUi}\nglobalThis.__CodemanApp = CodemanApp;`, context);
  } finally {
    addEventListener.mockRestore();
  }
  return (context as { __CodemanApp: { prototype: { _linkifyFilePaths(root: unknown): void } } }).__CodemanApp;
}

const markedContext = vm.createContext({});
vm.runInContext(
  readFileSync(resolve(import.meta.dirname, '../src/web/public/vendor/marked.min.js'), 'utf8'),
  markedContext
);
const marked = markedContext.marked as { parse(text: string, options?: object): string };
/** The options `_renderMarkdown` passes, so the tests see chat's real markup (a newline becomes `<br>`). */
const renderChat = (markdown: string) => marked.parse(markdown, { breaks: true, gfm: true });

const CodemanApp = loadCodemanAppClass();
const APP_SOURCE = readFileSync(resolve(import.meta.dirname, '../src/web/public/app.js'), 'utf8');

/** Render `html` into a detached .rv-text div and run the linkifier over it. */
function linkify(html: string, customLinkSchemes: string[] = []): HTMLElement {
  const app = Object.create(CodemanApp.prototype) as {
    _linkifyFilePaths(root: unknown): void;
    loadAppSettingsFromStorage(): unknown;
  };
  app.loadAppSettingsFromStorage = () => ({ customLinkSchemes });
  const root = document.createElement('div');
  root.className = 'rv-text';
  root.innerHTML = html;
  app._linkifyFilePaths(root);
  return root as unknown as HTMLElement;
}

const paths = (root: HTMLElement) => Array.from(root.querySelectorAll('a.rv-path'));

describe('response viewer file-path linkifier', () => {
  it('links bare enabled desktop URLs in prose and code without overlapping file anchors', () => {
    const note = 'evernote:///view/home/me/notes.md';
    const app = 'my.app+v2://open/item?ref=docs/info.md';
    const root = linkify(renderChat(`Open (${note}) and \`${app}\`. See src/index.ts.`), ['evernote', 'my.app+v2']);
    const links = Array.from(root.querySelectorAll('a'));
    expect(links.map((a) => a.getAttribute('href'))).toEqual([note, app, '#']);
    expect(links.map((a) => a.hasAttribute('target'))).toEqual([false, false, false]);
    expect(root.textContent?.trim()).toBe(`Open (${note}) and ${app}. See src/index.ts.`);
    expect(paths(root).map((a) => a.getAttribute('data-path'))).toEqual(['src/index.ts']);
    expect(linkify(`<p>${note}</p>`).querySelector(`a[href="${note}"]`)).toBeNull();
  });
  it('links a parenthesised configuration filename with spaces without changing the prose', () => {
    const path = '/mnt/user/Scratch/Kobo/Set-KoboCovers/Kobo eReader.conf';
    const text = `Prepared a corrected configuration (${path}).`;
    const root = linkify(`<p>${text}</p>`);
    expect(paths(root).map((a) => a.dataset.path)).toEqual([path]);
    expect(paths(root)[0].dataset.folder).toBeUndefined();
    expect(root.textContent).toBe(text);
  });

  it.each([
    ['- 03 Attachments/Build SIPOC Design/Build-SIPOC.pptx', ['Design/Build-SIPOC.pptx']],
    ['- notes/a b/c.md', ['b/c.md']],
    [
      '**Saved to:** 03 Attachments/Build SIPOC Design/Build-SIPOC.pptx',
      ['03 Attachments/Build SIPOC Design/Build-SIPOC.pptx'],
    ],
    ['**Saved to:** ~/My Docs/plan.md', ['~/My Docs/plan.md']],
    ['- **Path:** notes/a b/c.md', ['notes/a b/c.md']],
    ['- /mnt/c/My Docs/a.docx', ['/mnt/c/My Docs/a.docx']],
    ['**Saved to:** /mnt/c/My Docs/a.docx', ['/mnt/c/My Docs/a.docx']],
    ['**Tests:** 45/45 pass in test/foo.test.ts', ['test/foo.test.ts']],
    ['**Error:** I/O failure reading data.json', ['data.json']],
    [
      'Done.\n**Saved to:** 03 Attachments/Build SIPOC Design/Build-SIPOC.pptx',
      ['03 Attachments/Build SIPOC Design/Build-SIPOC.pptx'],
    ],
    [
      '**Size:** 2 MB\n**Saved to:** 03 Attachments/Build SIPOC Design/Build-SIPOC.pptx',
      ['03 Attachments/Build SIPOC Design/Build-SIPOC.pptx'],
    ],
  ])('links rendered Markdown with consumed markers and labels: %s', (markdown, expected) => {
    const html = renderChat(markdown);
    const original = document.createElement('div');
    original.innerHTML = html;
    const root = linkify(html);
    expect(paths(root).map((a) => a.getAttribute('data-path'))).toEqual(expected);
    expect(root.textContent).toBe(original.textContent);
    expect(root.querySelector('strong')?.textContent).toBe(original.querySelector('strong')?.textContent);
  });

  it.each([
    ['**Wrote:** 120 lines to src/foo.ts', ['src/foo.ts']],
    ['- **Output:** stored in dist/app.js', ['dist/app.js']],
    ['**Created:** new file src/components/Button.tsx', ['src/components/Button.tsx']],
    ['**Files:** src/components and utils/x.ts', ['utils/x.ts']],
    ['**Wrote:** 3 files to docs/design notes/overview.md', ['notes/overview.md']],
    ['**Path:** /home/me/proj/out contains a.md', ['/home/me/proj/out', 'a.md']],
    ['- /tmp/out has the logs in run.log', ['/tmp/out', 'run.log']],
  ])('keeps prose out of the link in rendered Markdown: %s', (markdown, expected) => {
    expect(paths(linkify(renderChat(markdown))).map((a) => a.getAttribute('data-path'))).toEqual(expected);
  });

  // The terminal splits these lines (`Note:` is not a path label, and the path does
  // not start the line), so the viewer must split them too.
  it.each([
    ['**Note:** /home/me/proj/out report.pdf', ['/home/me/proj/out', 'report.pdf']],
    ['Use `--config` /home/me/proj/cfg data.json', ['/home/me/proj/cfg', 'data.json']],
  ])('splits a spaced candidate the terminal splits: %s', (markdown, expected) => {
    const html = renderChat(markdown);
    const original = document.createElement('div');
    original.innerHTML = html;
    const root = linkify(html);
    expect(paths(root).map((a) => a.getAttribute('data-path'))).toEqual(expected);
    expect(root.textContent).toBe(original.textContent);
  });

  it('still links a spaced path inside inline code whole, after another inline element too', () => {
    const root = linkify(renderChat('Use `--config` `/home/me/My Docs/cfg data.json`'));

    const links = paths(root);
    expect(links.map((a) => a.getAttribute('data-path'))).toEqual(['/home/me/My Docs/cfg data.json']);
    expect(links[0].closest('code')).not.toBeNull();
  });

  it('does not inherit a bold label from earlier prose or another block', () => {
    for (const markdown of [
      'See **Saved to:** 03 Attachments/Build SIPOC Design/Build-SIPOC.pptx',
      '**Saved to:**\n\n03 Attachments/Build SIPOC Design/Build-SIPOC.pptx',
      'Done.\nSee **Saved to:** 03 Attachments/Build SIPOC Design/Build-SIPOC.pptx',
    ]) {
      expect(paths(linkify(renderChat(markdown))).map((a) => a.getAttribute('data-path'))).toEqual([
        'Design/Build-SIPOC.pptx',
      ]);
    }
  });

  it('links an absolute path written as prose', () => {
    const path = '/tmp/claude-1000/-home-arkon-default-claudeman/7b3fefd2/scratchpad/probe-run-native.png';
    const root = linkify(`<p>Saved the capture to ${path} — have a look.</p>`);

    const links = paths(root);
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute('data-path')).toBe(path);
    expect(links[0].textContent).toBe(path);
    expect(root.textContent).toBe(`Saved the capture to ${path} — have a look.`);
  });

  it('links a path inside inline code, which is how agents usually write one', () => {
    const root = linkify('<p>See <code>/home/a/out/report.pdf</code> for the numbers.</p>');

    const links = paths(root);
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute('data-path')).toBe('/home/a/out/report.pdf');
    // Still inside the <code> span — the code styling is not lost.
    expect(links[0].closest('code')).not.toBeNull();
  });

  it('links every path in one text node and preserves the text between them', () => {
    const root = linkify('<p>Compare /tmp/before.png with /tmp/after.png please</p>');

    expect(paths(root).map((a) => a.getAttribute('data-path'))).toEqual(['/tmp/before.png', '/tmp/after.png']);
    expect(root.textContent).toBe('Compare /tmp/before.png with /tmp/after.png please');
  });

  it('never re-cuts text already inside an anchor', () => {
    // marked autolinks URLs; a path-looking tail inside one must stay whole, and
    // a nested <a> is invalid markup that would swallow the outer link's click.
    // ⚠️ The URL's tail MUST be a string the pattern matches on its own
    // (`/tmp/...` here): with an unmatchable tail this test passes with the
    // inside-anchor guard deleted, i.e. it pins nothing.
    const root = linkify('<p><a href="https://example.com/tmp/shot.png">https://example.com/tmp/shot.png</a></p>');

    expect(paths(root)).toHaveLength(0);
    expect(root.querySelectorAll('a')).toHaveLength(1);
    expect(root.querySelector('a')!.getAttribute('href')).toBe('https://example.com/tmp/shot.png');
  });

  it('turns a markdown link to a path into a preview link, not a same-origin navigation', () => {
    // Codex cites files as `[label](/abs/path)`: left alone, the href resolved
    // against Codeman's origin and opened a 404 JSON page in a new tab.
    const path = '/home/me/llm-bench/runs/crash-20261017/incident-summary.json';
    const root = linkify(
      `<p><a href="${path}" target="_blank" rel="noopener noreferrer">Our incident record</a> and ` +
        `<a href="src/a%20b.ts:42:7">a b</a>, <a href="docs/#L3">docs</a>, <a href="/tmp/renders">renders</a>, ` +
        `<a href="/tmp/release%3A12">release</a>, <a href="/tmp/a.json?raw=true">raw</a>, <a href="/tmp/">tmp</a></p>`
    );

    const links = paths(root);
    expect(links.map((a) => a.getAttribute('data-path'))).toEqual([
      path,
      'src/a b.ts',
      'docs/',
      '/tmp/renders',
      // An encoded colon is part of the name, never a line suffix.
      '/tmp/release:12',
      // A query names a view of the file, not the file.
      '/tmp/a.json',
      '/tmp/',
    ]);
    for (const a of links) {
      expect(a.getAttribute('href')).toBe('#');
      expect(a.hasAttribute('target')).toBe(false);
      expect(a.hasAttribute('rel')).toBe(false);
      expect(a.getAttribute('data-linkified')).toBe('1');
    }
    expect(links[0].textContent).toBe('Our incident record');
    // A label, not a path: the second class keeps it in the prose font (styles.css).
    expect(links.every((a) => a.classList.contains('rv-path-link'))).toBe(true);
    // A trailing slash and a rooted folder path without one both open the folder grid
    // (`:` ends a folder match in findFilePathLinks, so `release:12` previews instead).
    // findFilePathLinks finds no folder in a bare `/tmp/`, so only the trailing-slash
    // check marks that one.
    expect(links.map((a) => a.hasAttribute('data-folder'))).toEqual([false, false, true, true, false, false, true]);
  });

  it('opens a clicked markdown path link in the file preview through the click delegate', () => {
    const app = Object.create(CodemanApp.prototype) as {
      activeSessionId: string;
      openFilePreview: ReturnType<typeof vi.fn>;
      openFolderGrid: ReturnType<typeof vi.fn>;
      _linkifyFilePaths(root: unknown): void;
      _bindResponseViewerInteractions(body: unknown): void;
    };
    app.activeSessionId = 'sess-1';
    app.openFilePreview = vi.fn();
    app.openFolderGrid = vi.fn();
    const body = document.createElement('div');
    body.innerHTML = '<p><a href="/home/me/run/summary.json" target="_blank">Our incident record</a></p>';
    app._linkifyFilePaths(body);
    app._bindResponseViewerInteractions(body);

    const click = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
    body.querySelector('a')!.dispatchEvent(click);

    expect(click.defaultPrevented).toBe(true);
    expect(app.openFilePreview).toHaveBeenCalledWith('/home/me/run/summary.json', 'sess-1');
    expect(app.openFolderGrid).not.toHaveBeenCalled();
  });

  it('keeps web, mail, protocol-relative and fragment links as they are', () => {
    const hrefs = ['https://example.com/a.json', 'mailto:me@example.com', '//cdn.example.com/x.js', '#section'];
    const root = linkify(`<p>${hrefs.map((h) => `<a href="${h}">x</a>`).join(' ')}</p>`);

    expect(paths(root)).toHaveLength(0);
    expect(Array.from(root.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toEqual(hrefs);
  });

  it('reads a scheme split by a tab as the URL the browser would open', () => {
    // The URL parser drops tabs, so this is http://localhost:5173/a, never a relative file.
    const root = linkify('<p><a href="http&#9;://localhost:5173/a">local</a></p>');

    expect(paths(root)).toHaveLength(0);
    expect(root.querySelector('a')!.getAttribute('href')).toBe('http\t://localhost:5173/a');
  });

  it('leaves text with no path untouched', () => {
    const root = linkify('<p>Ratio 3/4 on 2026/08/16, see the app</p>');

    expect(paths(root)).toHaveLength(0);
    expect(root.textContent).toBe('Ratio 3/4 on 2026/08/16, see the app');
  });

  it('links ~/ and relative paths too, the same forms the terminal links', () => {
    const root = linkify(
      '<p>Attached <code>~/repos/x/garage.png</code>, wrote builds/captures/a.png (see src/app.ts)</p>'
    );

    expect(paths(root).map((a) => a.getAttribute('data-path'))).toEqual([
      '~/repos/x/garage.png',
      'builds/captures/a.png',
      'src/app.ts',
    ]);
    expect(root.textContent).toBe('Attached ~/repos/x/garage.png, wrote builds/captures/a.png (see src/app.ts)');
    expect(paths(root).every((a) => a.getAttribute('data-linkified') === '1')).toBe(true);
  });

  it('never linkifies /etc paths — the server blocks the whole tree, so the link could only 403', () => {
    // /etc sits in DEFAULT_BLOCKED_TREES (config/attachment-guard.ts); it used
    // to be a root in the shared pattern, which made every /etc link a
    // guaranteed-dead click on both surfaces.
    const root = linkify('<p>Check /etc/hosts and /etc/app/config.json for the mapping.</p>');

    expect(paths(root)).toHaveLength(0);
    expect(root.textContent).toBe('Check /etc/hosts and /etc/app/config.json for the mapping.');
  });

  it('cannot turn model text into markup', () => {
    // The anchor is built with createElement + textContent, so even a
    // path-shaped payload stays text. (`<` also ends a match, so the linkifier
    // never spans into it in the first place.)
    const root = linkify('<p>/tmp/x.png&lt;img src=x onerror=alert(1)&gt;.png</p>');

    expect(root.querySelector('img')).toBeNull();
    expect(root.textContent).toContain('<img src=x onerror=alert(1)>.png');
    for (const link of paths(root)) {
      expect(link.innerHTML).toBe(link.textContent);
    }
  });

  it('is wired into message rendering and the click delegate', () => {
    // The linkifier is only reachable through these two call sites; losing
    // either leaves inert paths (no linkify) or dead links (no handler).
    expect(APP_SOURCE).toContain('this._linkifyFilePaths(renderedText)');
    expect(APP_SOURCE).toMatch(/closest\('a\.rv-path'\)/);
    expect(APP_SOURCE).toMatch(/const sessionId = pathLink\.dataset\.sessionId \|\| this\.activeSessionId;/);
    // Only the linkifier's own links are resolved; a markdown document's rebased
    // links keep the path the rebase computed.
    expect(APP_SOURCE).toMatch(
      /pathLink\.dataset\.linkified \? this\._resolveLinkedFilePath\?\.\(filePath, sessionId\) : filePath/
    );
    expect(APP_SOURCE).toMatch(/openFilePreview\(target \|\| filePath, sessionId\)/);
  });
});

describe('Codex response files', () => {
  it('lists previewable files once and opens their encoded URI in the originating session', () => {
    const app = Object.create(CodemanApp.prototype);
    app._sanitizeHtml = (html: string) => html;
    app.openFilePreview = vi.fn();
    app.activeSessionId = 'another-session';
    app.sessions = new Map([['codex-session', { workingDir: '/work/project', paneCwd: '/work/project/live' }]]);
    const body = document.createElement('div');

    app._renderResponseFiles(
      body,
      [
        '[Word brief](</work/project/Brief %231.docx>)\n\n[Image](out/image.png)',
        '[Duplicate](/work/project/live/out/image.png) [PDF](file:///work/project/Export%20one.pdf)',
        '[Web](https://example.com/x.pdf) [Network](file://remote/share/x.pdf) [Code](src/app.ts)',
      ],
      'codex-session'
    );

    const links = Array.from(body.querySelectorAll('button'));
    expect(links.map((link) => link.textContent)).toEqual(['Word brief', 'Image', 'PDF']);
    // Buttons, not <a href="#">: under <base href> a middle-click on "#" opened the app root.
    expect(body.querySelector('a')).toBeNull();
    expect(links.every((link) => link.type === 'button')).toBe(true);
    expect(app.openFilePreview).not.toHaveBeenCalled();
    for (const link of links) link.click();
    expect(app.openFilePreview.mock.calls).toEqual([
      ['/work/project/Brief #1.docx', 'codex-session', null, { dock: true }],
      ['/work/project/live/out/image.png', 'codex-session', null, { dock: true }],
      ['/work/project/Export one.pdf', 'codex-session', null, { dock: true }],
    ]);
  });

  it('shows an empty state when the response contains no previewable files', () => {
    const app = Object.create(CodemanApp.prototype);
    app._renderMarkdown = renderChat;
    const body = document.createElement('div');
    app._renderResponseFiles(body, ['No files in this response.'], 'codex-session');
    expect(body.textContent).toBe('No previewable files in the latest response.');
  });
});

describe('Codex terminal response link matching', () => {
  function appForTranscript() {
    const app = Object.create(CodemanApp.prototype);
    app._sanitizeHtml = (html: string) => html;
    app.sessions = new Map([['codex-session', { workingDir: '/work/project', paneCwd: '/work/project/live' }]]);
    return app;
  }

  it('uses the explicit destination behind an underlined label', () => {
    const app = appForTranscript();
    const session = 'codex-session';
    expect(
      app._findCodexResponseFile(
        [
          { role: 'assistant', text: 'See [Word brief](<out/Word draft.docx>).' },
          { role: 'assistant', text: 'Repeated [Word brief](file:///work/project/live/out/Word%20draft.docx).' },
        ],
        'Word brief',
        session
      )
    ).toBe('/work/project/live/out/Word draft.docx');
  });

  it('resolves a native sidebar filename only when its destination is unique', () => {
    const app = appForTranscript();
    const session = 'codex-session';
    const message = { role: 'assistant', text: '[Preview image](file:///work/project/Image%20draft.png)' };
    expect(app._findCodexResponseFile([message], 'Image draft.png', session, true)).toBe(
      '/work/project/Image draft.png'
    );
    expect(
      app._findCodexResponseFile(
        [
          message,
          {
            role: 'assistant',
            text: '[Other](<out/Image draft.png>)',
          },
        ],
        'Image draft.png',
        session,
        true
      )
    ).toBeNull();
  });

  it('renders only potential sidebar matches, including URI-encoded filenames', () => {
    const app = appForTranscript();
    const render = vi.spyOn(app, '_renderMarkdown');
    const texts = [
      'Unrelated message.',
      'Only a prefix: Word',
      'Only an extension: .docx',
      '[Download](file:///work/Word%20draft.docx)',
    ];
    const messages = texts.map((text) => ({ role: 'assistant', text }));
    expect(app._findCodexResponseFile(messages, 'Word…draft.docx', 'codex-session', true)).toBe(
      '/work/Word draft.docx'
    );
    expect(render).toHaveBeenCalledExactlyOnceWith(texts[3], { localFileLinks: true });
  });

  it('resolves an abbreviated native tab only when one path matches both visible ends', () => {
    const app = appForTranscript();
    const session = 'codex-session';
    const name = 'Interview panel plan - requisition 2026943.docx';
    const exact = { role: 'assistant', text: `[Download](<out/${name}>)` };
    const near = { role: 'assistant', text: '[Wrong extension](<out/Interview draft 2026943.pdf>)' };
    const label = 'Interview…26943.docx';
    expect(app._findCodexResponseFile([exact, near], label, session, true)).toBe(`/work/project/live/out/${name}`);
    expect(
      app._findCodexResponseFile(
        [
          exact,
          {
            role: 'assistant',
            text: '[Another draft](<other/Interview alternate 2026943.docx>)',
          },
        ],
        label,
        session,
        true
      )
    ).toBeNull();
  });

  it.each([
    '[Word brief](out/different.docx)',
    '[Word brief](https://example.test/report.docx)',
    '[Word brief](src/script.ts)',
  ])('declines an ambiguous label when another reference is %s', (other) => {
    const app = appForTranscript();
    expect(
      app._findCodexResponseFile(
        [
          { role: 'assistant', text: '[Word brief](out/report.docx)' },
          { role: 'assistant', text: other },
        ],
        'Word brief',
        'codex-session'
      )
    ).toBeNull();
  });

  it('recovers a sidebar file tab destination from a user prompt, including abbreviated and encoded names', () => {
    const app = appForTranscript();
    const path = '/mnt/c/work/clips/clip-0002.wav';
    expect(
      app._findCodexResponseFile(
        [{ role: 'user', text: `[clip-0002.wav](${path})` }],
        'clip-0002.wav',
        'codex-session',
        true
      )
    ).toBe(path);
    expect(
      app._findCodexResponseFile([{ role: 'user', text: `[clip](${path})` }], 'clip-…02.wav', 'codex-session', true)
    ).toBe(path);
    expect(
      app._findCodexResponseFile(
        [{ role: 'user', text: '[clip](file:///mnt/c/work/clips/my%20clip.wav)' }],
        'my clip.wav',
        'codex-session',
        true
      )
    ).toBe('/mnt/c/work/clips/my clip.wav');
  });

  it('skips a pasted prompt without link syntax, and still reads the other link forms', () => {
    const app = appForTranscript();
    const render = vi.spyOn(app, '_renderMarkdown');
    const find = (text: string) =>
      app._findCodexResponseFile([{ role: 'user', text }], 'my clip.wav', 'codex-session', true);
    // Names the file and holds escapes, so only the missing link syntax can skip it.
    expect(find('{"path": "C:\\\\clips\\\\my clip.wav", "note": "a &amp; b"}')).toBeNull();
    expect(render).not.toHaveBeenCalled();
    const path = '/mnt/c/work/clips/my clip.wav';
    expect(find(`[clip][1]\n\n[1]: <${path}>`)).toBe(path);
    expect(find('<file:///mnt/c/work/clips/my%20clip.wav>')).toBe(path);
  });

  it('treats matching user and assistant sidebar links as one path and conflicting ones as ambiguous', () => {
    const app = appForTranscript();
    const path = '/mnt/c/work/clips/clip-0002.wav';
    expect(
      app._findCodexResponseFile(
        [
          { role: 'user', text: `[clip](${path})` },
          { role: 'assistant', text: `[clip](file://${path})` },
        ],
        'clip-0002.wav',
        'codex-session',
        true
      )
    ).toBe(path);
    expect(
      app._findCodexResponseFile(
        [
          { role: 'user', text: `[clip](${path})` },
          { role: 'assistant', text: '[clip](/mnt/c/work/other/clip-0002.wav)' },
        ],
        'clip-0002.wav',
        'codex-session',
        true
      )
    ).toBeNull();
  });

  it('keeps inline label lookups assistant-only and ignores non-user/non-assistant roles on sidebar tabs', () => {
    const app = appForTranscript();
    const path = '/mnt/c/work/clips/clip-0002.wav';
    expect(
      app._findCodexResponseFile([{ role: 'user', text: `[Audio clip](${path})` }], 'Audio clip', 'codex-session')
    ).toBeNull();
    expect(
      app._findCodexResponseFile(
        [
          { role: 'user', text: '[Audio clip](/mnt/c/work/other/clip.wav)' },
          { role: 'assistant', text: `[Audio clip](${path})` },
        ],
        'Audio clip',
        'codex-session'
      )
    ).toBe(path);
    expect(
      app._findCodexResponseFile(
        [{ role: 'system', text: `[clip-0002.wav](${path})` }],
        'clip-0002.wav',
        'codex-session',
        true
      )
    ).toBeNull();
  });

  it('hands a user-authored sidebar file tab destination to openFilePreview without forwarding', async () => {
    const app = appForTranscript();
    const sessionId = 'codex-session';
    const path = '/mnt/c/work/clips/clip-0002.wav';
    const clicked = { label: 'clip-0002.wav', row: 1, start: 1, end: 14, sidebar: true };
    app._codexResponseMessages = async () => [{ role: 'user', text: `[clip-0002.wav](${path})` }];
    app._codexTerminalLinkLabel = () => clicked;
    app.openFilePreview = vi.fn();
    const forward = vi.fn();

    await app._openCodexTerminalResponseFile({}, sessionId, { clientX: 0, clientY: 0 }, clicked, () => true, forward);

    expect(app.openFilePreview).toHaveBeenCalledWith(path, sessionId, null, { dock: true });
    expect(forward).not.toHaveBeenCalled();
  });
});

describe('response viewer modes', () => {
  function setup(mode: string) {
    document.body.innerHTML = `<div id="responseViewerBackdrop"></div><div id="responseViewer">
      <h2 id="responseViewerTitle"></h2><button id="responseViewerMore" style="display:none"></button>
      <div id="responseViewerBody"></div></div>`;
    const app = Object.create(CodemanApp.prototype);
    app.activeSessionId = 'session';
    app.sessions = new Map([['session', { mode, workingDir: '/work', paneCwd: '/work/live' }]]);
    app._sanitizeHtml = (html: string) => html;
    app._buildResponseViewerMessage = () => document.createElement('div');
    app._bindResponseViewerInteractions = vi.fn();
    app.openFilePreview = vi.fn();
    app.terminal = { focus: vi.fn() };
    const focused = { focus: vi.fn() };
    app._focusedPane = () => ({ terminal: focused });
    app._shouldFocusTerminalForTabSwitch = () => true;
    app._codexFilePreviewsEnabled = () => true;
    fetchResponse.mockReset().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { text: '[Plan](out/plan.docx)' } }),
    });
    return { app, focused };
  }

  it('restores More for a normal response without hasContext', async () => {
    const { app } = setup('claude');
    await app.toggleResponseViewer();
    expect(document.querySelector<HTMLElement>('#responseViewerMore')?.style.display).toBe('');
  });

  it('opens the file picker for a registered rollout reader and returns focus to the originating pane', async () => {
    const { app, focused } = setup('custom-codex');
    await app.toggleResponseViewer(true);
    expect(document.getElementById('responseViewer')?.dataset.filesOnly).toBe('true');
    expect(document.getElementById('responseViewerTitle')?.textContent).toBe('Response files');
    document.querySelector<HTMLButtonElement>('#responseViewerBody button')?.click();
    expect(app.openFilePreview).toHaveBeenCalledWith('/work/live/out/plan.docx', 'session', null, { dock: true });
    expect(focused.focus).toHaveBeenCalledOnce();
    expect(app.terminal.focus).not.toHaveBeenCalled();
  });

  it('does not open the file picker while the Codex files setting is off', async () => {
    const { app } = setup('custom-codex');
    delete app._codexFilePreviewsEnabled; // the real reader: the device settings, default OFF
    app.loadAppSettingsFromStorage = () => ({});
    app.getDefaultSettings = () => ({});
    expect(app._codexFilePreviewsEnabled()).toBe(false);
    await app.toggleResponseViewer(true);
    expect(fetchResponse).not.toHaveBeenCalled();
    expect(document.getElementById('responseViewer')?.classList.contains('visible')).toBe(false);
  });

  it('hides the Response files button while the setting is off, even in a Codex session', () => {
    const { app } = setup('custom-codex');
    document.body.insertAdjacentHTML(
      'beforeend',
      '<button id="responseFilesBtn" class="btn-icon-header btn-response-files btn-response-files--hidden" hidden></button>'
    );
    const button = document.getElementById('responseFilesBtn')!;
    app._codexFilePreviewsEnabled = () => false;
    app._syncResponseFilesButton();
    expect(button.classList.contains('btn-response-files--hidden')).toBe(true);
    app._codexFilePreviewsEnabled = () => true;
    app._syncResponseFilesButton();
    expect(button.classList.contains('btn-response-files--hidden')).toBe(false);
    expect(button.hidden).toBe(false);
    app.activeSessionId = 'claude-session';
    app._syncResponseFilesButton();
    expect(button.hidden).toBe(true); // the setting alone never shows it outside a Codex session
  });

  it('closes the file picker without focusing an xterm when the keyboard is hidden', async () => {
    const { app, focused } = setup('custom-codex');
    app._shouldFocusTerminalForTabSwitch = () => false;
    await app.toggleResponseViewer(true);
    expect(app.closeResponseViewer()).toBe(true);
    expect(focused.focus).not.toHaveBeenCalled();
    expect(app.terminal.focus).not.toHaveBeenCalled();
  });
});

describe('Codex labeled web links', () => {
  const label = 'Live Protect working deck, slide 9';
  const url = 'https://docs.example.com/Doc.aspx?sourcedoc=%7B123%7D&action=edit';
  const message = (text: string, role = 'assistant') => ({ text, role });
  const find = (messages: unknown[], target = label) => {
    const app = Object.create(CodemanApp.prototype);
    // Use the same markdown shape as the response view.
    app._renderMarkdown = renderChat;
    return { value: app._findCodexResponseUrl(messages, target), app };
  };

  it('resolves the exact assistant link and preserves its query string', () => {
    expect(find([message(`[${label}](${url})`), message(`[${label}](https://elsewhere.example)`, 'user')]).value).toBe(
      url
    );
  });

  it('ignores non-assistant roles, non-array messages, and empty or whitespace labels', () => {
    expect(find([message(`[${label}](${url})`, 'system')]).value).toBeNull();
    expect(find([message(`[${label}](${url})`, 'tool')]).value).toBeNull();
    expect(find([message(`[${label}](${url})`, 'user')]).value).toBeNull();
    expect(find([{ role: 'assistant', text: null }]).value).toBeNull();
    expect(find(null as unknown as unknown[]).value).toBeNull();
    expect(find([message(`[](${url})`)], '').value).toBeNull();
    expect(find([message(`[   ](${url})`)], '   ').value).toBeNull();
  });

  it('agrees when duplicate assistant links normalize to the same HTTP(S) URL', () => {
    expect(
      find([
        message(`[${label}](https://DOCS.EXAMPLE.COM/Doc.aspx?sourcedoc=%7B123%7D&action=edit)`),
        message(`[${label}](${url})`),
      ]).value
    ).toBe(url);
  });

  it('resolves links inside Markdown tables, inline code labels, and punctuated labels', () => {
    expect(find([message(`| [${label}](${url}) | Ready |`)], label).value).toBe(url);
    expect(find([message(`See [\`report.v2\`](https://example.com/report?v=2)`)], 'report.v2').value).toBe(
      'https://example.com/report?v=2'
    );
    expect(find([message(`[Slide 9: Status!](https://example.com/s9)`)], 'Slide 9: Status!').value).toBe(
      'https://example.com/s9'
    );
  });

  it('checks rendered labels for ambiguity even when the Markdown spelling differs', () => {
    expect(
      find([
        message(`[${label}](${url})`),
        message('[Live **Protect** working deck, slide 9](https://elsewhere.example)'),
      ]).value
    ).toBeNull();
  });

  it.each([
    'https://elsewhere.example',
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'vbscript:msgbox(1)',
    'ftp://example.com/file',
    'mailto:user@example.com',
    '//evil.example/path',
    '/tmp/slides.pptx',
    './slides.pptx',
    'https://user:pass@example.com/deck',
    'https://user@example.com/deck',
    'https://',
    'https:///evil',
  ])('does not guess when the same label also refers to %s', (other) => {
    expect(find([message(`[${label}](${url})`), message(`[${label}](<${other}>)`)]).value).toBeNull();
  });

  it.each([
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///tmp/secret.txt',
    'https://user:pass@example.com/secret',
    'http://example.com/\nfoo',
    '//evil.example/x',
    '/tmp/slides.pptx',
  ])('rejects unsafe or non-web standalone destination %s', (bad) => {
    expect(find([message(`[${label}](<${bad}>)`)]).value).toBeNull();
  });

  it('skips large link-free assistant messages before invoking the Markdown parser', () => {
    const app = Object.create(CodemanApp.prototype);
    app._renderMarkdown = vi.fn(renderChat);
    const big = `${label} `.repeat(2500);
    expect(app._findCodexResponseUrl([message(big)], label)).toBeNull();
    expect(app._renderMarkdown).not.toHaveBeenCalled();
  });

  it('skips assistant messages with unrelated links before invoking marked.parse', () => {
    const app = Object.create(CodemanApp.prototype);
    const parseSpy = vi.spyOn(marked, 'parse');
    app._renderMarkdown = renderChat;
    try {
      const unrelated = message('See [Quarterly budget report](https://example.com/budget) for details.');
      expect(app._findCodexResponseUrl([unrelated], label)).toBeNull();
      expect(parseSpy).not.toHaveBeenCalled();

      const matching = message(`Open [${label}](${url}) now.`);
      expect(app._findCodexResponseUrl([unrelated, matching], label)).toBe(url);
      expect(parseSpy).toHaveBeenCalledTimes(1);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('still renders messages with HTML entities or inline HTML tags so formatted labels resolve', () => {
    expect(find([message(`[Q&amp;A deck](${url})`)], 'Q&A deck').value).toBe(url);
    expect(find([message(`[&#76;ive Protect](${url})`)], 'Live Protect').value).toBe(url);
    // A named entity may hold digits: this one renders as "m² plan".
    expect(find([message(`[m&sup2; plan](${url})`)], 'm\u00b2 plan').value).toBe(url);
    expect(find([message(`<a href="${url}">Live <b>Protect</b></a>`)], 'Live Protect').value).toBe(url);
    expect(find([message(`[Live <strong>Protect</strong>](${url})`)], 'Live Protect').value).toBe(url);
  });
});
