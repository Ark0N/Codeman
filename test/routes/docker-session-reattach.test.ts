/**
 * @fileoverview Regression for #878 using the real detach/reattach routes and
 * session lifecycle, with a stub PTY and the in-memory test mux.
 */
import type { FastifyInstance } from 'fastify';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getDataDir } from '../../src/config/instance.js';
import { DEFAULT_AGENT_IMAGE, toSessionDocker } from '../../src/docker-hosts.js';
import type { TerminalMultiplexer } from '../../src/mux-interface.js';
import { Session } from '../../src/session.js';
import { TmuxManager } from '../../src/tmux-manager.js';
import * as cliLauncher from '../../src/utils/cli-launcher.js';
import { WebServer } from '../../src/web/server.js';

const pty = vi.hoisted(() => ({ spawn: vi.fn(), kill: vi.fn() }));
vi.mock('node-pty', () => ({ spawn: pty.spawn }));

const dockerCase = {
  name: 'docker-project',
  type: 'docker' as const,
  hostId: 'default',
  hostWorkspacePath: '/project',
};
const docker = toSessionDocker({ id: 'default', label: 'Docker', image: DEFAULT_AGENT_IMAGE }, dockerCase);

let server: WebServer;
let internals: {
  app: FastifyInstance;
  mux: TerminalMultiplexer;
  sessions: Map<string, Session>;
  setupRoutes(): Promise<void>;
  registerSessionWithLayout(session: Session): Promise<void>;
  cleanupSession(id: string, killMux: boolean): Promise<void>;
  store: {
    getSession(id: string): Record<string, unknown> | undefined;
    setSession(id: string, state: Record<string, unknown>): void;
  };
  respawnControllers: Map<string, unknown>;
};
const testSessions = new Set<string>();

async function detachSession(mode: 'codex' | 'claude', owner?: string) {
  const session = new Session({
    workingDir: docker.hostWorkspacePath,
    mode,
    name: 'docker session',
    docker,
    owner,
    mux: internals.mux,
    useMux: true,
  });
  testSessions.add(session.id);
  await internals.registerSessionWithLayout(session);
  await session.startInteractive();
  const pane = internals.mux.getSession(session.id)!;
  expect(pane).toBeDefined();
  const detached = await internals.app.inject({ method: 'DELETE', url: `/api/sessions/${session.id}?killMux=false` });
  expect(detached.statusCode, detached.body).toBe(200);
  expect(internals.sessions.has(session.id)).toBe(false);
  expect(internals.mux.getSession(session.id)).toBe(pane);
  return pane;
}

function reattach(id: string, workingDir = docker.hostWorkspacePath) {
  return internals.app.inject({ method: 'POST', url: `/api/sessions/${id}/reattach`, payload: { workingDir } });
}

beforeAll(async () => {
  vi.spyOn(TmuxManager, 'isTmuxAvailable').mockReturnValue(true);
  pty.spawn.mockImplementation(() => ({ pid: 2_147_483_647, onData: vi.fn(), onExit: vi.fn(), kill: pty.kill }));
  server = new WebServer(0, false, true);
  internals = server as unknown as typeof internals;
  internals.app.addHook('onRequest', async (req) => {
    const username = req.headers['x-test-user'];
    if (typeof username === 'string') req.authUser = { username, role: 'user' };
  });
  await internals.setupRoutes();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const id of testSessions) {
    if (internals.sessions.has(id)) await internals.cleanupSession(id, false);
    await internals.mux.killSession(id);
  }
  testSessions.clear();
});

afterAll(async () => {
  await server?.stop();
});

describe('reattaching a detached Docker session', () => {
  it.each(['codex', 'claude'] as const)('reattaches %s by its original ID without any launch', async (mode) => {
    pty.kill.mockClear();
    const pane = await detachSession(mode);
    expect(pty.kill).toHaveBeenCalledTimes(1);
    vi.spyOn(internals.mux, 'muxSessionExists').mockReturnValue(true);
    const create = vi.spyOn(internals.mux, 'createSession');
    const respawn = vi.spyOn(internals.mux, 'respawnPane');
    const hostCliCheck = vi.spyOn(cliLauncher, 'resolveCliLaunchError').mockResolvedValue('No host CLI');
    const attach = vi.spyOn(Session.prototype, 'startInteractive');

    const responses = await Promise.all([reattach(pane.sessionId), reattach(pane.sessionId)]);

    for (const res of responses) {
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().data.session).toMatchObject({
        id: pane.sessionId,
        mode,
        docker: { containerName: docker.containerName },
      });
    }
    expect(attach).toHaveBeenCalledExactlyOnceWith({ attachOnly: true });
    expect(internals.mux.getSession(pane.sessionId)).toBe(pane);
    expect(create).not.toHaveBeenCalled();
    expect(respawn).not.toHaveBeenCalled();
    expect(hostCliCheck).not.toHaveBeenCalled();
  });

  it('refuses to fall back to a host launch when only the Docker state record survives', async () => {
    const pane = await detachSession('codex');
    await internals.mux.killSession(pane.sessionId);

    const res = await reattach(pane.sessionId);

    expect(res.statusCode, res.body).toBe(422);
    expect(res.json().error).toContain('original Docker tmux session');
  });

  it('does not reattach another user’s Docker session', async () => {
    const pane = await detachSession('codex', 'alice');
    vi.stubEnv('CODEMAN_MULTIUSER', '1');
    const attach = vi.spyOn(Session.prototype, 'startInteractive');

    const res = await internals.app.inject({
      method: 'POST',
      url: `/api/sessions/${pane.sessionId}/reattach`,
      headers: { 'x-test-user': 'bob' },
      payload: { workingDir: docker.hostWorkspacePath },
    });

    expect(res.statusCode, res.body).toBe(404);
    expect(res.json().errorCode).toBe('NOT_FOUND');
    expect(attach).not.toHaveBeenCalled();
  });

  it.each([
    [false, false, 'The original tmux session is no longer available.'],
    [true, true, 'The original tmux pane has exited.'],
  ] as const)('refuses to launch when the wrapper exists=%s and its pane is dead=%s', async (exists, dead, error) => {
    const pane = await detachSession('codex');
    vi.spyOn(internals.mux, 'muxSessionExists').mockReturnValue(exists);
    vi.spyOn(internals.mux, 'isPaneDead').mockReturnValue(dead);
    const create = vi.spyOn(internals.mux, 'createSession');
    const respawn = vi.spyOn(internals.mux, 'respawnPane');
    const kill = vi.spyOn(internals.mux, 'killSession');

    const res = await reattach(pane.sessionId);

    expect(res.statusCode, res.body).toBe(422);
    expect(res.json().error).toContain(error);
    expect(internals.sessions.has(pane.sessionId)).toBe(false);
    expect(create).not.toHaveBeenCalled();
    expect(respawn).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });

  it('brings back the Ralph tracker and respawn controller a boot restore would', async () => {
    // Without the re-arm the persist after a reattach wrote ralphEnabled: false and kept
    // respawnEnabled: true, so Ralph's setting was lost and respawn came back by itself
    // at the next server restart.
    const pane = await detachSession('claude');
    const saved = internals.store.getSession(pane.sessionId)!;
    internals.store.setSession(pane.sessionId, {
      ...saved,
      ralphEnabled: true,
      ralphCompletionPhrase: 'ALL DONE',
      respawnEnabled: true,
      respawnConfig: {
        enabled: true,
        idleTimeoutMs: 10_000,
        updatePrompt: 'update the docs',
        interStepDelayMs: 1_000,
        sendClear: false,
        sendInit: false,
      },
    });
    vi.spyOn(internals.mux, 'muxSessionExists').mockReturnValue(true);

    const res = await reattach(pane.sessionId);

    expect(res.statusCode, res.body).toBe(200);
    const session = internals.sessions.get(pane.sessionId)!;
    expect(session.ralphTracker.enabled).toBe(true);
    expect(session.ralphTracker.loopState.completionPhrase).toBe('ALL DONE');
    expect(internals.respawnControllers.has(pane.sessionId)).toBe(true);
    expect(internals.store.getSession(pane.sessionId)).toMatchObject({ ralphEnabled: true, respawnEnabled: true });
  });

  it('refuses rather than allowing a host launch when docker-cases.json cannot be read', async () => {
    // The writer rewrites the file in place; a read mid-write must not read as "no cases".
    await writeFile(join(getDataDir(), 'docker-cases.json'), '[{"name": "docker-pro');

    const res = await reattach('docker-transcript', join(docker.hostWorkspacePath, 'subfolder'));

    expect(res.statusCode, res.body).toBe(422);
    expect(res.json().error).toContain('could not be read');
  });

  it('refuses a transcript in a Docker workspace without an original session record', async () => {
    await writeFile(join(getDataDir(), 'docker-cases.json'), JSON.stringify([dockerCase]));

    const dockerHistory = await reattach('docker-transcript', join(docker.hostWorkspacePath, 'subfolder'));
    expect(dockerHistory.statusCode, dockerHistory.body).toBe(422);
    expect(dockerHistory.json().error).toContain('matches a Docker case');

    const localHistory = await reattach('local-transcript', '/local');
    expect(localHistory.statusCode, localHistory.body).toBe(200);
    expect(localHistory.json().data.session).toBeUndefined();
  });
});
