import { describe, it, expect } from 'vitest';
import { parseLsofFdOutput, parsePsParentMap, supportsProcessFdInspection } from '../src/utils/process-fds.js';

describe('process-fds cross-platform helpers', () => {
  it('enables FD inspection on both linux and darwin', () => {
    expect(supportsProcessFdInspection('linux')).toBe(true);
    expect(supportsProcessFdInspection('darwin')).toBe(true);
    expect(supportsProcessFdInspection('win32')).toBe(false);
  });

  it('parses macOS ps -eo pid=,ppid= output into a parent-children map', () => {
    const stdout = ['  934 30146', '  935   934', ' 1020   935', ' 6696 30146', ' 6697  6696'].join('\n');
    const map = parsePsParentMap(stdout);
    expect(map.get(30146)).toEqual([934, 6696]);
    expect(map.get(934)).toEqual([935]);
    expect(map.get(935)).toEqual([1020]);
  });

  it('parses macOS lsof -Fn output per PID and keeps absolute paths', () => {
    const stdout = [
      'p934',
      'n/Users/shenlvkang/Syn/ORPG项目总包',
      'n127.0.0.1:8095',
      'p935',
      'n/Users/shenlvkang/.gemini/antigravity-cli/presence/a993f91c-fe92-4f8e-a36b-6bc4bb3ce9a8.lock',
      'n/Users/shenlvkang/.gemini/antigravity-cli/conversations/a993f91c-fe92-4f8e-a36b-6bc4bb3ce9a8.db',
      'n->0x123456',
    ].join('\n');
    const map = parseLsofFdOutput(stdout);
    expect(map.get(934)).toEqual(['/Users/shenlvkang/Syn/ORPG项目总包']);
    expect(map.get(935)).toEqual([
      '/Users/shenlvkang/.gemini/antigravity-cli/presence/a993f91c-fe92-4f8e-a36b-6bc4bb3ce9a8.lock',
      '/Users/shenlvkang/.gemini/antigravity-cli/conversations/a993f91c-fe92-4f8e-a36b-6bc4bb3ce9a8.db',
    ]);
  });
});
