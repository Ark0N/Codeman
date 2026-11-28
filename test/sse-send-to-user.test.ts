import { EventEmitter } from 'node:events';
import type { FastifyReply } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SseStreamManager } from '../src/web/sse-stream-manager.js';
import { SseEvent } from '../src/web/sse-events.js';
import { UiPriorityRegistry } from '../src/web/ui-priority.js';
import type { AuthUser } from '../src/types.js';

function client() {
  const raw = Object.assign(new EventEmitter(), {
    write: vi.fn((_frame: string) => true),
    end: vi.fn(),
    socket: { destroyed: false, writable: true },
  });
  return { raw, reply: { raw } as unknown as FastifyReply };
}

describe('SSE private priority snapshots and liveness', () => {
  let sse: SseStreamManager;
  let registry: UiPriorityRegistry;
  beforeEach(() => {
    sse = new SseStreamManager({ getSessionStateWithRespawn: () => null }, {} as never);
    registry = new UiPriorityRegistry({
      onChange: (user, state) => sse.sendToUser(user, SseEvent.UiPriorityChanged, state),
      onEnabledChange: (state) => sse.broadcast(SseEvent.UiPriorityChanged, state),
    });
  });
  afterEach(() => {
    registry.dispose();
    sse.stop();
  });

  it('targets only the exact user, never admins or unrelated single-user clients', () => {
    const alice = client(),
      admin = client(),
      single = client();
    sse.addClient(alice.reply, null, false, undefined, { username: 'alice', role: 'user' } as AuthUser);
    sse.addClient(admin.reply, null, false, undefined, { username: 'root', role: 'admin' } as AuthUser);
    sse.addClient(single.reply, null, false);
    sse.sendToUser('alice', SseEvent.UiPriorityChanged, { rev: 1 });
    expect(alice.raw.write).toHaveBeenCalledTimes(1);
    expect(admin.raw.write).not.toHaveBeenCalled();
    expect(single.raw.write).not.toHaveBeenCalled();
    sse.sendToUser('admin', SseEvent.UiPriorityChanged, { rev: 2 });
    expect(single.raw.write).toHaveBeenCalledTimes(1);
  });

  it('broadcasts neutral setting transitions to every user, including backpressured streams', () => {
    const alice = client(),
      admin = client(),
      single = client();
    sse.addClient(alice.reply, null, false, undefined, { username: 'alice', role: 'user' } as AuthUser);
    sse.addClient(admin.reply, null, false, undefined, { username: 'root', role: 'admin' } as AuthUser);
    sse.addClient(single.reply, null, false);
    registry.claim('alice', { tabId: 'tab-aaaa', label: 'Private phone', viewport: 'mobile' });
    for (const c of [alice, admin, single]) c.raw.write.mockClear();
    alice.raw.write.mockReturnValueOnce(false);
    sse.broadcast('test', {});
    registry.setEnabled(false);
    registry.setEnabled(true);
    alice.raw.emit('drain');
    for (const c of [alice, admin, single]) {
      const frames = c.raw.write.mock.calls.map(([frame]) => frame).join('');
      expect(frames).toContain('ui:priorityChanged');
      expect(frames).toContain('"enabled":true');
      expect(frames).toContain('"holder":null');
      expect(frames).not.toContain('Private phone');
      expect(frames).not.toContain('tab-aaaa');
    }
  });

  it('retains only the latest priority snapshot for a backpressured client and sends it on drain', () => {
    const { raw, reply } = client();
    sse.addClient(reply, null, false);
    raw.write.mockReturnValueOnce(false);
    sse.broadcast('test', {});
    sse.sendToUser('admin', SseEvent.UiPriorityChanged, { rev: 1 });
    sse.sendToUser('admin', SseEvent.UiPriorityChanged, { rev: 2 });
    expect(raw.write).toHaveBeenCalledTimes(1);
    raw.emit('drain');
    const frames = raw.write.mock.calls.map(([frame]) => frame).join('');
    expect(frames).toContain('ui:priorityChanged');
    expect(frames).toContain('"rev":2');
    expect(frames).not.toContain('"rev":1');
  });

  it.each(['close', 'supersede', 'write failure', 'health', 'shutdown'])(
    'disposes liveness exactly once on %s',
    (path) => {
      const { raw, reply } = client();
      const release = vi.fn(registry.attach('admin', 'tab-aaaa'));
      sse.addClient(reply, null, false, 'client-aaaa', undefined, release);
      registry.claim('admin', { tabId: 'tab-aaaa', label: '', viewport: 'desktop' });
      expect(registry.state('admin').holder?.live).toBe(true);
      if (path === 'close') sse.removeClient(reply);
      if (path === 'supersede') sse.addClient(client().reply, null, false, 'client-aaaa');
      if (path === 'write failure') {
        raw.write.mockImplementation(() => {
          throw new Error('closed');
        });
        sse.sendToUser('admin', SseEvent.UiPriorityChanged, {});
      }
      if (path === 'health') {
        raw.socket.destroyed = true;
        sse.cleanupDeadClients();
      }
      if (path === 'shutdown') sse.stop();
      sse.removeClient(reply);
      expect(release).toHaveBeenCalledTimes(1);
      expect(registry.state('admin').holder?.live).toBe(false);
    }
  );
});
