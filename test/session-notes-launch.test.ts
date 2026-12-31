import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Session } from '../src/session.js';
import { SessionNotesService } from '../src/session-notes-service.js';

it('assigns a notebook from the trusted launch directory carried by restored session state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'notes-launch-'));
  const notes = new SessionNotesService({ root });
  try {
    const session = new Session({ workingDir: '/repo/sub', useMux: false });
    const state = session.toState();
    const restored = new Session({ id: state.id, workingDir: state.workingDir, useMux: false });
    const notebook = await notes.open('alice', restored.toState(), [
      { name: 'Repo', path: '/repo', hasClaudeMd: false },
      { name: 'Sub', path: '/repo/sub', hasClaudeMd: false },
    ]);
    expect(notebook.metadata.workingDir).toBe('/repo/sub');
    expect(
      (await notes.projects.list('alice')).find((project) => project.id === notebook.metadata.projectId)?.name
    ).toBe('Sub');
  } finally {
    notes.close();
    await rm(root, { recursive: true, force: true });
  }
});
