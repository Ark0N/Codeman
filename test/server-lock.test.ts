/**
 * @fileoverview One live server per data folder. The holder is a real child process, because the property under test (the operating system drops the lock when its process dies, however it dies) cannot be seen inside one process.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isSensitivePath } from '../src/web/sensitive-path.js';
import { CASES_DIR } from '../src/web/route-helpers.js';
import { registerCaseRoutes } from '../src/web/routes/case-routes.js';
import { registerRalphRoutes } from '../src/web/routes/ralph-routes.js';
import { registerSystemRoutes } from '../src/web/routes/system-routes.js';
import { RalphFixPlanWatcher } from '../src/ralph-fix-plan-watcher.js';
import { dataPath } from '../src/config/instance.js';
import { registerFileRoutes } from '../src/web/routes/file-routes.js';
import { createRouteTestHarness } from './routes/_route-test-utils.js';
import { acquireServerLock, findServerLockHolder, releaseServerLock, serverLockRefusal } from '../src/server-lock.js';

const MODULE = resolve(import.meta.dirname, '../src/server-lock.ts');
// Before the stub below: the route resolves it at import, inside the temp HOME of test/setup.ts.
const SCREENSHOTS = dataPath('screenshots');

let dir: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'codeman-lock-'));
  vi.stubEnv('CODEMAN_DATA_DIR', dir);
});

afterEach(async () => {
  releaseServerLock();
  for (const child of children.splice(0)) await end(child, 'SIGKILL');
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** Start a process that takes the lock on `dataDir` and keeps it until it ends. */
async function holder(dataDir = dir, expected = 'held'): Promise<ChildProcess> {
  const code = `const m = await import(${JSON.stringify(MODULE)});
    const r = await m.acquireServerLock('http://127.0.0.1:3000', 0);
    console.log(r.ok ? 'held' : 'refused');
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
    env: { ...process.env, CODEMAN_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  const line = await new Promise<string>((done, fail) => {
    child.stdout!.once('data', (d: Buffer) => done(d.toString().trim()));
    child.once('exit', (c) => fail(new Error(`holder exited ${c}`)));
  });
  expect(line).toBe(expected);
  return child;
}

async function end(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((done) => child.once('exit', done));
  child.kill(signal);
  await gone;
}

describe('acquireServerLock', () => {
  it('refuses while another process holds the folder, and names that process', async () => {
    const child = await holder();
    const result = await acquireServerLock('http://127.0.0.1:5094', 0);
    expect(result).toMatchObject({ ok: false, holder: { pid: child.pid, url: 'http://127.0.0.1:3000' } });
  });

  it('starts after the holder was killed with SIGKILL, although its record is still there', async () => {
    await end(await holder(), 'SIGKILL');
    expect(existsSync(join(dir, 'server-lock.json'))).toBe(true);
    expect(await acquireServerLock('http://127.0.0.1:3000', 0)).toEqual({ ok: true });
  });

  it('is not blocked by a record naming a live process that holds no lock', async () => {
    writeFileSync(join(dir, 'server-lock.json'), JSON.stringify({ pid: process.pid, url: 'http://127.0.0.1:3000' }));
    expect(await acquireServerLock('http://127.0.0.1:3000', 0)).toEqual({ ok: true });
  });

  it('waits for a holder that is still shutting down', async () => {
    const child = await holder();
    const onWait = vi.fn();
    const pending = acquireServerLock('http://127.0.0.1:3000', 10_000, onWait);
    await vi.waitFor(() => expect(onWait).toHaveBeenCalledTimes(1));
    await end(child, 'SIGTERM');
    expect(await pending).toEqual({ ok: true });
  });

  it('can be asked who holds the folder without taking it', async () => {
    expect(await findServerLockHolder()).toBeNull();
    const child = await holder();
    expect(await findServerLockHolder()).toEqual({ holder: { pid: child.pid, url: 'http://127.0.0.1:3000' } });
    await end(child, 'SIGKILL');
    expect(await findServerLockHolder()).toBeNull();
    await holder(); // free again: asking did not keep it
  });

  it('starts without the experimental notice of SQLite, and leaves other warnings alone', () => {
    const code = `const m = await import(${JSON.stringify(MODULE)});
      const r = await m.acquireServerLock('http://127.0.0.1:3000', 0);
      process.emitWarning('another one');
      console.log(JSON.stringify(r));`;
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      env: { ...process.env, CODEMAN_DATA_DIR: dir },
      encoding: 'utf8',
    });
    expect(run.stdout.trim()).toBe('{"ok":true}');
    expect(run.stderr).toContain('another one');
    expect(run.stderr).not.toContain('SQLite');
  });

  it('lets a server with its own data folder start beside a running one', async () => {
    const other = mkdtempSync(join(tmpdir(), 'codeman-lock-other-'));
    try {
      await holder(other);
      expect(await acquireServerLock('http://127.0.0.1:5000', 0)).toEqual({ ok: true });
    } finally {
      await end(children[0], 'SIGKILL');
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('starts, with a warning, where the lock file cannot be used at all', async () => {
    writeFileSync(
      join(dir, 'server-lock.sqlite'),
      'this is not a database, and it is long enough to be read as one'.repeat(20)
    );
    const result = await acquireServerLock('http://127.0.0.1:3000', 0);
    expect(result.ok).toBe(true);
    // Nothing repairs the file, so the warning has to say which one it is and what to do.
    expect((result as { warning: string }).warning).toContain(join(dir, 'server-lock.sqlite'));
    expect((result as { warning: string }).warning).toContain('delete that file');
  });

  it('starts, with a warning, where every lock attempt reports busy (no lock service)', async () => {
    const busy = Object.assign(new Error('database is locked'), { errcode: 5 });
    vi.resetModules();
    vi.doMock('node:sqlite', () => ({
      DatabaseSync: class {
        prepare(): never {
          throw busy;
        }
        close(): void {}
      },
    }));
    try {
      const fresh = await import('../src/server-lock.js');
      const result = await fresh.acquireServerLock('http://127.0.0.1:3000', 0);
      expect(result).toMatchObject({ ok: true, warning: expect.stringContaining('does not support file locks') });
      expect(readdirSync(dir).filter((name) => name.includes('probe'))).toEqual([]);
    } finally {
      vi.doUnmock('node:sqlite');
      vi.resetModules();
    }
  });

  it('still refuses when the check for broken locking fails for another reason (a full disk)', async () => {
    vi.resetModules();
    vi.doMock('node:sqlite', () => ({
      DatabaseSync: class {
        constructor(private file: string) {}
        prepare(): never {
          const errcode = this.file.includes('probe') ? 13 : 5;
          throw Object.assign(new Error('sqlite'), { errcode });
        }
        close(): void {}
      },
    }));
    try {
      const fresh = await import('../src/server-lock.js');
      expect(await fresh.acquireServerLock('http://127.0.0.1:3000', 0)).toEqual({ ok: false, holder: null });
    } finally {
      vi.doUnmock('node:sqlite');
      vi.resetModules();
    }
  });

  it('survives the wizard file route following links, which may not leave its folder either', async () => {
    expect(await acquireServerLock('http://127.0.0.1:3000', 0)).toEqual({ ok: true });
    // Resolved at import, inside the temp HOME test/setup.ts made.
    const wizard = join(CASES_DIR, 'demo', 'ralph-wizard');
    mkdirSync(wizard, { recursive: true });
    mkdirSync(`${wizard}-other`);
    writeFileSync(join(dir, 'outside.md'), 'outside');
    writeFileSync(join(`${wizard}-other`, 'sibling.md'), 'sibling');
    writeFileSync(join(wizard, 'real.md'), 'inside');
    writeFileSync(join(wizard, 'server-lock.sqlite'), 'the name alone is refused');
    symlinkSync(join(dir, 'server-lock.sqlite'), join(wizard, 'lock.md'));
    symlinkSync(join(dir, 'outside.md'), join(wizard, 'out.md'));
    const harness = await createRouteTestHarness(registerCaseRoutes);
    try {
      const get = (path: string) =>
        harness.app.inject({ url: `/api/cases/demo/ralph-wizard/file/${encodeURIComponent(path)}` });
      expect((await get('real.md')).json().data.content).toBe('inside');
      for (const path of ['lock.md', 'out.md', 'server-lock.sqlite', '../ralph-wizard-other/sibling.md']) {
        expect((await get(path)).json().success, path).toBe(false);
      }
      await holder(dir, 'refused');
    } finally {
      await harness.app.close();
    }
  });

  it('survives links to it as a fix plan, a screenshot, or inside a linked wizard folder', async () => {
    expect(await acquireServerLock('http://127.0.0.1:3000', 0)).toEqual({ ok: true });
    const lock = join(dir, 'server-lock.sqlite');
    symlinkSync(lock, join(dir, '@fix_plan.md'));
    mkdirSync(SCREENSHOTS, { recursive: true });
    symlinkSync(lock, join(SCREENSHOTS, 'lock-alias.png'));
    mkdirSync(join(CASES_DIR, 'linked'), { recursive: true });
    symlinkSync(dir, join(CASES_DIR, 'linked', 'ralph-wizard'));

    const open = async (
      register: Parameters<typeof createRouteTestHarness>[0],
      method: 'GET' | 'POST',
      url: string
    ) => {
      const harness = await createRouteTestHarness(register, { sessionId: 'lock-session' });
      harness.ctx._session.workingDir = dir;
      try {
        return await harness.app.inject({ method, url });
      } finally {
        await harness.app.close();
      }
    };
    const plan = await open(registerRalphRoutes, 'POST', '/api/sessions/lock-session/fix-plan/read');
    expect(plan.json().error).toContain('protected file');
    expect((await open(registerSystemRoutes, 'GET', '/api/screenshots/lock-alias.png')).statusCode).toBe(400);
    const wizard = await open(registerCaseRoutes, 'GET', '/api/cases/linked/ralph-wizard/file/server-lock.sqlite');
    expect(wizard.json().success).toBe(false);
    writeFileSync(join(dir, 'notes.md'), 'outside the case');
    const outside = await open(registerCaseRoutes, 'GET', '/api/cases/linked/ralph-wizard/file/notes.md');
    expect(outside.json().success).toBe(false);

    const watcher = new RalphFixPlanWatcher(
      () => null,
      () => 'id'
    );
    watcher.setRemoteWorkingDir(dir);
    Object.assign(watcher, { _remote: false });
    await watcher.loadFixPlanFromDisk();
    await holder(dir, 'refused');
  });

  it('survives links to it as the plan or prompt of a case and of a new Ralph loop', async () => {
    const lock = join(dir, 'server-lock.sqlite');
    await acquireServerLock('http://127.0.0.1:3000', 0);
    releaseServerLock();
    const before = readFileSync(lock); // only while nothing holds it
    expect(await acquireServerLock('http://127.0.0.1:3000', 0)).toEqual({ ok: true });
    for (const [name, file] of [
      ['plan-link', '@fix_plan.md'],
      ['prompt-link', '@ralph_prompt.md'],
    ]) {
      mkdirSync(join(CASES_DIR, name), { recursive: true });
      symlinkSync(lock, join(CASES_DIR, name, file));
    }
    symlinkSync(lock, join(dir, '@ralph_prompt.md'));

    const cases = await createRouteTestHarness(registerCaseRoutes);
    const ralph = await createRouteTestHarness(registerRalphRoutes, { sessionId: 'lock-session' });
    ralph.ctx._session.workingDir = dir;
    const sessions = ralph.ctx.sessions.size;
    try {
      const plan = await cases.app.inject({ url: '/api/cases/plan-link/fix-plan' });
      expect(plan.json().error).toContain('protected file');
      for (const caseName of ['plan-link', 'prompt-link']) {
        const start = await ralph.app.inject({
          method: 'POST',
          url: '/api/ralph-loop/start',
          payload: {
            caseName,
            taskDescription: 'a task',
            planItems: [{ content: 'a step', priority: 'P0', enabled: true }],
          },
        });
        expect(start.json().error, caseName).toContain('protected file');
      }
      const prompt = await ralph.app.inject({
        method: 'POST',
        url: '/api/sessions/lock-session/ralph-prompt/write',
        payload: { content: 'text' },
      });
      expect(prompt.json().error).toContain('protected file');
      expect(ralph.ctx.sessions.size).toBe(sessions);
      await holder(dir, 'refused');
    } finally {
      await cases.app.close();
      await ralph.app.close();
    }
    releaseServerLock();
    expect(readFileSync(lock)).toEqual(before);
  });

  it('survives every file route being asked for the lock file, in a session on the data folder', async () => {
    expect(await acquireServerLock('http://127.0.0.1:3000', 0)).toEqual({ ok: true });
    symlinkSync(join(dir, 'server-lock.sqlite'), join(dir, 'alias.txt'));
    writeFileSync(join(dir, 'plain.txt'), 'readable');
    const harness = await createRouteTestHarness(registerFileRoutes, { sessionId: 'lock-session' });
    harness.ctx._session.workingDir = dir;
    try {
      const get = (route: string, path: string) =>
        harness.app.inject({ url: `/api/sessions/lock-session/${route}?path=${encodeURIComponent(path)}` });
      expect((await get('file-raw', 'plain.txt')).statusCode).toBe(200);
      for (const route of ['file-content', 'file-raw']) {
        for (const path of ['server-lock.sqlite', 'alias.txt', join(dir, 'server-lock.sqlite')]) {
          const res = await get(route, path);
          expect(res.json().success, `${route} ${path}`).toBe(false);
        }
      }
      const download = await harness.app.inject({
        url: `/api/download?path=${encodeURIComponent(join(dir, 'server-lock.sqlite'))}`,
      });
      expect(download.statusCode).toBeGreaterThanOrEqual(400);
      expect(isSensitivePath(join(dir, 'server-lock.sqlite'))).toBe(true);
      await holder(dir, 'refused');
    } finally {
      await harness.app.close();
    }
  });

  it('keeps its files private', async () => {
    await acquireServerLock('http://127.0.0.1:3000', 0);
    for (const name of ['server-lock.sqlite', 'server-lock.json']) {
      expect(statSync(join(dir, name)).mode & 0o077, name).toBe(0);
    }
  });
});

describe('serverLockRefusal', () => {
  it('says what is running, where, and how to start a separate one', () => {
    const text = serverLockRefusal({ pid: 42, url: 'http://127.0.0.1:3000' });
    expect(text).toContain('pid 42');
    expect(text).toContain('http://127.0.0.1:3000');
    expect(text).toContain(dir);
    expect(text).toContain('CODEMAN_INSTANCE=test');
  });

  it('still explains itself without a readable record', () => {
    expect(serverLockRefusal(null)).toContain('already running');
  });
});
