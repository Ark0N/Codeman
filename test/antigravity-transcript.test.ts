import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AntigravityTranscriptReader,
  cleanAntigravityUserPrompt,
  findAntigravityTranscript,
  parseAntigravityTranscriptJsonl,
  readAntigravityLastResponse,
} from '../src/antigravity-transcript.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeman-agy-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('antigravity-transcript', () => {
  it('strips Antigravity request wrapper and metadata tags from user prompts', () => {
    const raw = [
      '<USER_REQUEST>',
      '帮我看一下 docs/effects/vfx_overhaul_plan.md 的方案',
      '</USER_REQUEST>',
      '<ADDITIONAL_METADATA>',
      'The current local time is: 2026-12-11T10:12:18+08:00.',
      '</ADDITIONAL_METADATA>',
      '<USER_SETTINGS_CHANGE>',
      'Model changed.',
      '</USER_SETTINGS_CHANGE>',
    ].join('\n');
    expect(cleanAntigravityUserPrompt(raw)).toBe('帮我看一下 docs/effects/vfx_overhaul_plan.md 的方案');
  });

  it('parses structured JSONL into turn-grouped user/assistant markdown messages', () => {
    const jsonl = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-11T02:12:18Z',
        content: '<USER_REQUEST>\n审一下特效\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-11T02:12:19Z',
        thinking: 'internal',
        tool_calls: [{ name: 'read_file' }],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-11T02:12:20Z',
        content: 'raw tool output',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-11T02:12:25Z',
        content: '正在生成对比页。',
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-11T02:13:00Z',
        content: '预览页：[index.html](file:///mnt/d/Syn/ORPG/index.html)',
      }),
      JSON.stringify({
        step_index: 5,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        created_at: '2026-12-11T02:14:00Z',
        content: '# Resuming from a compaction',
      }),
      JSON.stringify({
        step_index: 6,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-11T02:15:00Z',
        content: '<USER_REQUEST>\n全量推进吧\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 7,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-11T02:15:10Z',
        content: '收到，已开始推进。',
      }),
    ].join('\n');

    const parsed = parseAntigravityTranscriptJsonl(jsonl);
    expect(parsed.text).toBe('收到，已开始推进。');
    expect(parsed.timestamp).toBe('2026-12-11T02:15:10Z');
    expect(parsed.messages).toHaveLength(5);
    expect(parsed.messages.map((m) => [m.role, m.turn, m.text])).toEqual([
      ['user', 1, '审一下特效'],
      ['assistant', 1, '正在生成对比页。'],
      ['assistant', 1, '预览页：[index.html](file:///mnt/d/Syn/ORPG/index.html)'],
      ['user', 2, '全量推进吧'],
      ['assistant', 2, '收到，已开始推进。'],
    ]);
  });

  it('reads transcript files incrementally across appends', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'transcript_full.jsonl');
    const reader = new AntigravityTranscriptReader();

    await fs.writeFile(
      file,
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-11T02:00:00Z',
        content: '<USER_REQUEST>\nfirst\n</USER_REQUEST>',
      }) + '\n',
      'utf8'
    );
    const first = await reader.read(file);
    expect(first.messages).toHaveLength(1);
    expect(first.text).toBe('');

    await fs.appendFile(
      file,
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-11T02:00:05Z',
        content: 'answer one',
      }) + '\n',
      'utf8'
    );
    const second = await reader.read(file);
    expect(second.messages).toHaveLength(2);
    expect(second.text).toBe('answer one');
  });

  it('locates a transcript by resumeSessionId and returns turn/full contexts', async () => {
    const dataDir = await makeTempDir();
    const convId = '11111111-2222-3333-4444-555555555555';
    const logsDir = path.join(dataDir, 'brain', convId, '.system_generated', 'logs');
    await fs.mkdir(logsDir, { recursive: true });
    await fs.writeFile(
      path.join(logsDir, 'transcript_full.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          created_at: '2026-12-11T01:00:00Z',
          content: '<USER_REQUEST>\nhello\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-11T01:00:01Z',
          content: 'part 1',
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-11T01:00:02Z',
          content: 'part 2',
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    expect(await findAntigravityTranscript({ remote: { hostId: 'r1' }, resumeSessionId: convId }, { appDataDir: dataDir })).toBeNull();
    expect(await findAntigravityTranscript({ docker: { container: 'c1' }, resumeSessionId: convId }, { appDataDir: dataDir })).toBeNull();
    expect(await findAntigravityTranscript({ isAdopted: true, resumeSessionId: convId }, { appDataDir: dataDir })).toBeNull();

    const turn = await readAntigravityLastResponse({ resumeSessionId: convId }, 'turn', { appDataDir: dataDir });
    expect(turn?.text).toBe('part 2');
    expect(turn?.messages?.map((m) => m.text)).toEqual(['part 1', 'part 2']);

    const full = await readAntigravityLastResponse({ resumeSessionId: convId }, 'full', { appDataDir: dataDir });
    expect(full?.messages?.map((m) => m.text)).toEqual(['hello', 'part 1', 'part 2']);
  });
});
