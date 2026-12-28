/**
 * @fileoverview A document preview's LibreOffice conversion ends the whole process tree at its timeout.
 *
 * A real install's direct child is the `soffice` script, which execs `oosplash`, which forks
 * `soffice.bin`. The preview used to spawn it through `execFile`, whose timeout signals the direct child
 * only, so a hung conversion left `soffice.bin` running after the preview gave up. It now runs through
 * `runOfficeConverter()`, the runner `codeman doctor` uses: its own process group, SIGTERM to the group at
 * the timeout, SIGKILL `OFFICE_KILL_ESCALATION_MS` later.
 *
 * Real processes on purpose: a stand-in launcher forks a child that ignores SIGTERM and then waits, so
 * only the group's SIGKILL can end that child. The preview's five-minute timeout is shortened in the
 * runner mock; everything else (the spawn, the group, the signals, the limiter) is the shipped code.
 * Linux only, since the tree is read from /proc.
 *
 * Every temp directory lives under a private TMPDIR, set before the preview module is imported (its cache
 * directory is fixed at import), so nothing here touches a real Codeman's preview cache.
 *
 * Port: N/A (no server needed)
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getActiveConversionCount } from '../src/document-conversion-limiter.js';
import { OFFICE_KILL_ESCALATION_MS, runOfficeConverter } from '../src/office-converter-runtime.js';
import { scanProc, type Proc } from './fixtures/proc-scan.js';

/** How long the preview's conversion gets here, in place of its five minutes. */
const TEST_TIMEOUT_MS = 1_000;

const fakeBin = vi.hoisted(() => ({ path: '' }));

vi.mock('../src/office-converter-runtime.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/office-converter-runtime.js')>();
  return {
    ...actual,
    resolveOfficeConverterBin: vi.fn(async () => fakeBin.path),
    // The real runner, only with a shorter timeout; the timeout the preview asked for is recorded.
    runOfficeConverter: vi.fn((bin: string, args: readonly string[], _timeoutMs: number) =>
      actual.runOfficeConverter(bin, args, TEST_TIMEOUT_MS)
    ),
  };
});
const mockedRun = vi.mocked(runOfficeConverter);

const savedTmpdir = process.env.TMPDIR;
let tmpRoot = '';
let getOfficePreviewPdfPath: typeof import('../src/document-preview-cache.js').getOfficePreviewPdfPath;

beforeAll(async () => {
  tmpRoot = await fs.mkdtemp(join(tmpdir(), 'codeman-preview-group-kill-test-'));
  process.env.TMPDIR = tmpRoot;
  expect(tmpdir()).toBe(tmpRoot);
  ({ getOfficePreviewPdfPath } = await import('../src/document-preview-cache.js'));
});

afterAll(async () => {
  if (savedTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmpdir;
  if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(process.platform !== 'linux' || !existsSync('/proc/self/stat'))(
  'document preview LibreOffice conversion with a real process tree',
  () => {
    it('takes the forked child with it at the timeout and gives the limiter slot back', async () => {
      // A stand-in for the real chain: a launcher that forks a child ignoring SIGTERM, then waits.
      fakeBin.path = join(tmpRoot, 'soffice');
      await fs.writeFile(fakeBin.path, '#!/bin/sh\n(trap "" TERM; exec sleep 20) &\nwait\n', { mode: 0o755 });
      const doc = join(tmpRoot, 'deck.pptx');
      await fs.writeFile(doc, 'not really a deck');

      let leader: Proc | null = null;
      let forked: Proc | null = null;
      try {
        const started = Date.now();
        let answered = false;
        const preview = getOfficePreviewPdfPath(doc, 'pptx').finally(() => (answered = true));

        // The tree has to be a tree before the timeout, or nothing is being proven. Each process is kept
        // once found: after the kill the group is empty.
        for (let i = 0; i < 40 && !(leader && forked); i++) {
          const live = scanProc();
          leader = leader ?? live.find((p) => p.ppid === process.pid && p.cmdline.includes(fakeBin.path)) ?? null;
          forked =
            forked ??
            (leader
              ? live.find((p) => p.pgrp === leader!.pgrp && p.pid !== leader!.pid && p.comm === 'sleep')
              : null) ??
            null;
          if (!forked) await sleep(25);
        }
        expect(leader, 'the converter was never running').not.toBeNull();
        expect(forked, 'nothing forked in the converter group, so there was no tree to kill').not.toBeNull();
        // Its own process group, so the negative pid reaches the forked child too.
        expect(leader!.pgrp).toBe(leader!.pid);
        expect(forked!.pgrp).toBe(leader!.pgrp);
        // The conversion holds one limiter slot while it runs.
        expect(getActiveConversionCount()).toBe(1);

        // Through the shared runner, asked for the preview's own five minutes.
        expect(mockedRun).toHaveBeenCalledTimes(1);
        expect(mockedRun.mock.calls[0]![2]).toBe(5 * 60_000);

        const deadline = Date.now() + TEST_TIMEOUT_MS + OFFICE_KILL_ESCALATION_MS;
        while (!answered && Date.now() < deadline) await sleep(25);
        expect(answered, 'the preview never answered after its timeout').toBe(true);
        await expect(preview).resolves.toBeNull();
        // Answered at the timeout, and the slot is back: a dying converter never keeps it.
        expect(Date.now() - started).toBeLessThan(TEST_TIMEOUT_MS + OFFICE_KILL_ESCALATION_MS);
        expect(getActiveConversionCount()).toBe(0);
        // The SIGTERM did not end the child that ignores it ...
        expect(scanProc().some((p) => p.pid === forked!.pid)).toBe(true);

        // ... the escalation's SIGKILL to the group does.
        const gone = Date.now() + OFFICE_KILL_ESCALATION_MS + 2_000;
        while (Date.now() < gone && scanProc().some((p) => p.pgrp === leader!.pgrp)) await sleep(50);
        expect(scanProc().filter((p) => p.pgrp === leader!.pgrp)).toEqual([]);

        // The work directory went with the failed conversion; no PDF was cached.
        const cacheDir = join(tmpRoot, 'codeman-document-preview-cache');
        expect(await fs.readdir(cacheDir)).toEqual([]);
      } finally {
        // Whatever the assertions said, nothing outlives the test.
        for (const pid of [forked?.pid, leader?.pid]) {
          if (pid && pid > 1) {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {
              /* already gone */
            }
          }
        }
      }
    }, 20_000);
  }
);
