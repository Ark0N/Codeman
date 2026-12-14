import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const constantsSrc = readFileSync(join(__dirname, '..', 'src', 'web', 'public', 'constants.js'), 'utf8');
const ctx = vm.createContext({ console, window: { __codemanUser: { hostWsl: true } } });
vm.runInContext(`${constantsSrc}\nglobalThis.__find = findFilePathLinks;`, ctx);
const findLinks = (text: string): Array<{ path: string; folder: boolean }> =>
  JSON.parse(JSON.stringify((ctx.__find as (t: string) => Array<{ path: string; folder?: boolean }>)(text))).map(
    (h: { path: string; folder?: boolean }) => ({ path: h.path, folder: !!h.folder })
  );

describe('CJK boundaries, Windows/UNC paths, and non-path filtering', () => {
  it('separates CJK punctuation and glue prefixes from Windows, WSL, and relative paths', () => {
    expect(
      findLinks('（Windows 地址栏直接开：D:\\Syn\\ORPG项目总包\\docs\\赤霞裂锋受击改版_20261211\\index.html）')
    ).toEqual([{ path: 'D:\\Syn\\ORPG项目总包\\docs\\赤霞裂锋受击改版_20261211\\index.html', folder: false }]);

    expect(findLinks('预览页：docs/赤霞裂锋受击改版_20261211/index.html')).toEqual([
      { path: 'docs/赤霞裂锋受击改版_20261211/index.html', folder: false },
    ]);

    expect(findLinks('在D:\\Syn\\ORPG项目总包\\docs\\effects\\vfx_overhaul_plan.md中查看')).toEqual([
      { path: 'D:\\Syn\\ORPG项目总包\\docs\\effects\\vfx_overhaul_plan.md', folder: false },
    ]);

    expect(findLinks('见docs/effects/vfx_overhaul_plan.md中不会丢失')).toEqual([
      { path: 'docs/effects/vfx_overhaul_plan.md', folder: false },
    ]);

    expect(findLinks('是对称高斯模糊亮条，挂在白衣上发白发糊像橙色创可贴；drop.png')).toEqual([
      { path: 'drop.png', folder: false },
    ]);

    expect(findLinks('报告/22_解包复盘_给项目组的加密改进建议.md 别人确实还是弄得更好')).toEqual([
      { path: '报告/22_解包复盘_给项目组的加密改进建议.md', folder: false },
    ]);
  });

  it('links Windows and WSL UNC folders and preserves balanced full-width parens in filenames', () => {
    expect(findLinks('路径：D:\\Syn\\ORPG项目总包\\docs\\美术破局')).toEqual([
      { path: 'D:\\Syn\\ORPG项目总包\\docs\\美术破局', folder: true },
    ]);
    expect(findLinks('（D:\\Syn\\a.md）和（D:\\Syn\\docs\\）')).toEqual([
      { path: 'D:\\Syn\\a.md', folder: false },
      { path: 'D:\\Syn\\docs\\', folder: true },
    ]);
    expect(findLinks('（/mnt/d/a.md）和（/mnt/d/b.md）')).toEqual([
      { path: '/mnt/d/a.md', folder: false },
      { path: '/mnt/d/b.md', folder: false },
    ]);
    expect(findLinks('（/mnt/d/AI/至臻慧感-方案（客户版）.docx）')).toEqual([
      { path: '/mnt/d/AI/至臻慧感-方案（客户版）.docx', folder: false },
    ]);
    expect(findLinks('在\\\\wsl.localhost\\Ubuntu\\home\\shenl\\notes.md和（\\\\wsl$\\Ubuntu\\mnt\\d\\Syn\\docs\\）')).toEqual([
      { path: '\\\\wsl.localhost\\Ubuntu\\home\\shenl\\notes.md', folder: false },
      { path: '\\\\wsl$\\Ubuntu\\mnt\\d\\Syn\\docs\\', folder: true },
    ]);
    expect(findLinks('打开 docs/demo/index.html#tab=A）中查看')).toEqual([
      { path: 'docs/demo/index.html#tab=A', folder: false },
    ]);
  });

  it('supports .lua/.j/.c/.h with path separators while rejecting non-path false positives', () => {
    expect(findLinks('修改了 scripts/war3map.j、src/main.c、ORPG/maps/EntryMap/script/剑修1.lua')).toEqual([
      { path: 'scripts/war3map.j', folder: false },
      { path: 'src/main.c', folder: false },
      { path: 'ORPG/maps/EntryMap/script/剑修1.lua', folder: false },
    ]);
    expect(
      findLinks('支持 **Three.js**、Node.js、Vue.js、React.js，不要在 console.log(x) 里用 res.json() 或发给 user@foo.sh 或 *.md')
    ).toEqual([]);
    expect(findLinks('出手武器光效/拖尾 + 弹体/范围主体 + NPC/寻路/日志验收 + A/B/ 选项，变量 a.c 和 b.h')).toEqual([]);
  });
});
