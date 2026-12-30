import { describe, it, expect } from 'vitest';
import { normalizeWslLocalPath } from '../src/utils/wsl-path.js';

describe('normalizeWslLocalPath', () => {
  it('normalizes Windows drive, file://, WSL UNC, and backslash relative paths on WSL', () => {
    expect(normalizeWslLocalPath('D:\\Syn\\ORPG项目总包\\docs\\index.html', { forceWsl: true })).toBe(
      '/mnt/d/Syn/ORPG项目总包/docs/index.html'
    );
    expect(normalizeWslLocalPath('C:/Users/me/Desktop/', { forceWsl: true })).toBe('/mnt/c/Users/me/Desktop/');
    expect(normalizeWslLocalPath('D:\\', { forceWsl: true })).toBe('/mnt/d');
    expect(normalizeWslLocalPath('file:///D:/Syn/a.html', { forceWsl: true })).toBe('/mnt/d/Syn/a.html');
    expect(normalizeWslLocalPath('file:///mnt/d/Syn/a%20b.md', { forceWsl: true })).toBe('/mnt/d/Syn/a b.md');
    expect(normalizeWslLocalPath('\\\\wsl.localhost\\Ubuntu\\home\\shenl\\notes.md', { forceWsl: true })).toBe(
      '/home/shenl/notes.md'
    );
    expect(normalizeWslLocalPath('\\\\wsl$\\Ubuntu\\mnt\\d\\Syn\\docs\\', { forceWsl: true })).toBe('/mnt/d/Syn/docs/');
    expect(normalizeWslLocalPath('docs\\effects\\plan.md', { forceWsl: true })).toBe('docs/effects/plan.md');
  });

  it('leaves paths untouched on non-WSL hosts or for remote/docker sessions', () => {
    expect(normalizeWslLocalPath('D:\\Syn\\a.md', { forceWsl: false })).toBe('D:\\Syn\\a.md');
    expect(normalizeWslLocalPath('D:\\Syn\\a.md', { forceWsl: true, remote: { hostId: 'r1' } })).toBe('D:\\Syn\\a.md');
    expect(normalizeWslLocalPath('D:\\Syn\\a.md', { forceWsl: true, docker: { container: 'c1' } })).toBe('D:\\Syn\\a.md');
  });
});
