import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AntigravityTranscriptReader,
  cleanAntigravityUserPrompt,
  findAntigravityTranscript,
  matchConversationFromFdTargets,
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

  it('preserves distinct messages when step_index repeats after rewind/retry while deduplicating identical replays', () => {
    const jsonl = [
      JSON.stringify({
        step_index: 130,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-19T02:46:25Z',
        content: '构建中...',
      }),
      // Rewind/branch reuses step_index 130 for a new user prompt
      JSON.stringify({
        step_index: 130,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-19T02:48:59Z',
        content: '<USER_REQUEST>\n新的测试奖励方案想好了没？\n</USER_REQUEST>',
      }),
      // Identical replay of the same user prompt at the same step_index is deduplicated
      JSON.stringify({
        step_index: 130,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-19T02:49:10Z',
        content: '<USER_REQUEST>\n新的测试奖励方案想好了没？\n</USER_REQUEST>',
      }),
      // First answer at step 165
      JSON.stringify({
        step_index: 165,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-19T02:51:10Z',
        content: '第一版汇总',
      }),
      // Updated answer also emitted at step 165 must NOT be dropped
      JSON.stringify({
        step_index: 165,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-19T02:53:14Z',
        content: '第二版完整 3900 字汇总',
      }),
    ].join('\n');

    const parsed = parseAntigravityTranscriptJsonl(jsonl);
    expect(parsed.text).toBe('第二版完整 3900 字汇总');
    expect(parsed.messages.map((m) => [m.id, m.role, m.text])).toEqual([
      ['agy-step-130', 'assistant', '构建中...'],
      ['agy-step-130-r1', 'user', '新的测试奖励方案想好了没？'],
      ['agy-step-165', 'assistant', '第一版汇总'],
      ['agy-step-165-r1', 'assistant', '第二版完整 3900 字汇总'],
    ]);
  });

  it('surfaces ask_question tool calls and their user answers from GENERIC tool results', () => {
    const jsonl = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-12T02:27:00Z',
        content: '<USER_REQUEST>\n帮我迁移远程电脑\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 21,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-12T02:28:16Z',
        content: '查了交接文档，确认两个问题：',
        tool_calls: [
          {
            name: 'ask_question',
            args: {
              questions: [
                {
                  question: '新远程电脑是不是 User-2026？',
                  options: ['(Recommended) 是的', '不是，是一台全新电脑'],
                  is_multi_select: false,
                },
              ],
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 22,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-12T02:30:18Z',
        content:
          'Created At: 2026-12-12T10:28:16+08:00\nCompleted At: 2026-12-12T10:30:18+08:00\nDuration: 2m2s\nA1: 不是，是一台全新电脑',
      }),
      JSON.stringify({
        step_index: 25,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-12T02:31:00Z',
        content: '好的，我先准备新机初始化清单。',
      }),
    ].join('\n');

    const parsed = parseAntigravityTranscriptJsonl(jsonl);
    expect(parsed.messages).toHaveLength(4);
    expect(parsed.messages[1]?.role).toBe('assistant');
    expect(parsed.messages[1]?.text).toContain('查了交接文档，确认两个问题：');
    expect(parsed.messages[1]?.text).toContain('**Question:** 新远程电脑是不是 User-2026？');
    expect(parsed.messages[1]?.text).toContain('1. (Recommended) 是的');
    expect(parsed.messages[1]?.text).toContain('2. 不是，是一台全新电脑');
    expect(parsed.messages[2]?.role).toBe('user');
    expect(parsed.messages[2]?.text).toBe('A1: 不是，是一台全新电脑');
    expect(parsed.messages[3]?.role).toBe('assistant');
    expect(parsed.messages[3]?.text).toBe('好的，我先准备新机初始化清单。');
  });

  it('surfaces UserFacing artifact writes while ignoring ordinary code writes', () => {
    const jsonl = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-17T01:50:00Z',
        content: '<USER_REQUEST>\n出架构评估报告\n</USER_REQUEST>',
      }),
      // Ordinary write_file without ArtifactMetadata must stay silent
      JSON.stringify({
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-17T01:55:00Z',
        tool_calls: [{ name: 'write_file', args: { Path: '/tmp/scratch.txt', Content: 'tmp' } }],
      }),
      // UserFacing artifact write with empty prose must surface link + summary
      JSON.stringify({
        step_index: 37,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-17T01:57:39Z',
        tool_calls: [
          {
            name: 'write_file',
            args: {
              Path: '/home/u/.gemini/antigravity-cli/brain/cid/implementation_plan.md',
              Content: '# Plan body',
              ArtifactMetadata: {
                UserFacing: true,
                RequestFeedback: true,
                Summary: '完整架构评估与分期实施规划。',
              },
            },
          },
        ],
      }),
    ].join('\n');

    const parsed = parseAntigravityTranscriptJsonl(jsonl);
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.messages[1]?.role).toBe('assistant');
    expect(parsed.messages[1]?.text).toContain('**Artifact (Review Requested):**');
    expect(parsed.messages[1]?.text).toContain(
      '[implementation_plan.md](file:///home/u/.gemini/antigravity-cli/brain/cid/implementation_plan.md)'
    );
    expect(parsed.messages[1]?.text).toContain('完整架构评估与分期实施规划。');
  });

  it('surfaces turn-ending ERROR_MESSAGE entries without spamming recovered retries', () => {
    const jsonl = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-18T01:00:00Z',
        content: '<USER_REQUEST>\nfirst\n</USER_REQUEST>',
      }),
      // Transient retry error followed by a real answer -> suppressed
      JSON.stringify({
        step_index: 1,
        source: 'SYSTEM',
        type: 'ERROR_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-18T01:00:10Z',
        error: 'API error (attempt 1): stream idle timeout',
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-18T01:00:20Z',
        content: 'Recovered answer.',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-18T01:01:00Z',
        content: '<USER_REQUEST>\nsecond\n</USER_REQUEST>',
      }),
      // Fatal errors with no subsequent answer -> latest error surfaced
      JSON.stringify({
        step_index: 4,
        source: 'SYSTEM',
        type: 'ERROR_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-18T01:01:10Z',
        error: 'API error (attempt 1): connection reset',
      }),
      JSON.stringify({
        step_index: 5,
        source: 'SYSTEM',
        type: 'ERROR_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-18T01:01:20Z',
        error: 'API error (attempt 2): deadline exceeded',
      }),
    ].join('\n');

    const parsed = parseAntigravityTranscriptJsonl(jsonl);
    expect(parsed.text).toBe('Turn error: API error (attempt 2): deadline exceeded');
    expect(parsed.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'first'],
      ['assistant', 'Recovered answer.'],
      ['user', 'second'],
      ['assistant', 'Turn error: API error (attempt 2): deadline exceeded'],
    ]);
  });

  it('ranks live presence locks above deleted locks and conversation DB fallbacks', () => {
    const oldId = '11111111-1111-4111-8111-111111111111';
    const liveId = '22222222-2222-4222-8222-222222222222';
    const match = matchConversationFromFdTargets([
      `/home/u/.gemini/antigravity-cli/presence/${oldId}.lock (deleted)`,
      `/home/u/.gemini/antigravity-cli/conversations/${oldId}.db`,
      `/home/u/.gemini/antigravity-cli/presence/${liveId}.lock`,
    ]);
    expect(match?.conversationId).toBe(liveId);
    expect(match?.rank).toBe(0);

    const dbBeatsDeletedLock = matchConversationFromFdTargets([
      `/home/u/.gemini/antigravity-cli/presence/${oldId}.lock (deleted)`,
      `/home/u/.gemini/antigravity-cli/conversations/${liveId}.db-wal`,
    ]);
    expect(dbBeatsDeletedLock?.conversationId).toBe(liveId);
    expect(dbBeatsDeletedLock?.rank).toBe(1);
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

  it('locates a transcript by launchResumeId / antigravityConfig.resumeConversationId and returns turn/full contexts', async () => {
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

    expect(
      await findAntigravityTranscript({ remote: { hostId: 'r1' }, launchResumeId: convId }, { appDataDir: dataDir })
    ).toBeNull();
    expect(
      await findAntigravityTranscript({ docker: { container: 'c1' }, launchResumeId: convId }, { appDataDir: dataDir })
    ).toBeNull();
    expect(
      await findAntigravityTranscript({ isAdopted: true, launchResumeId: convId }, { appDataDir: dataDir })
    ).toBeNull();

    const viaConfig = await readAntigravityLastResponse(
      { antigravityConfig: { resumeConversationId: convId } },
      'turn',
      { appDataDir: dataDir }
    );
    expect(viaConfig?.text).toBe('part 2');
    expect(viaConfig?.messages?.map((m) => m.text)).toEqual(['part 1', 'part 2']);

    const viaLaunchGetter = await readAntigravityLastResponse({ launchResumeId: convId }, 'full', {
      appDataDir: dataDir,
    });
    expect(viaLaunchGetter?.messages?.map((m) => m.text)).toEqual(['hello', 'part 1', 'part 2']);
  });
});
