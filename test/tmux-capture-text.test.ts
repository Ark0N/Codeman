import { describe, expect, it, vi } from 'vitest';
import { TmuxManager } from '../src/tmux-manager.js';

const muxName = 'codeman-a11ce-1234';

class CaptureTmux extends TmuxManager {
  constructor(private readonly run: (args: string[]) => Promise<string>) {
    super();
  }

  protected override titleCaptureRunner() {
    return this.run;
  }
}

describe('tmux retitle capture', () => {
  it('joins wrapped rows and returns the active pane plus the saved shell screen', async () => {
    const run = vi
      .fn<(args: string[]) => Promise<string>>()
      .mockResolvedValueOnce('%13 1 20 2000\n')
      .mockResolvedValueOnce('Agent screen\n')
      .mockResolvedValueOnce('unanchored output\n$ npm run build\n');
    expect(await new CaptureTmux(run).captureTitleText(muxName)).toEqual({
      text: 'Agent screen\n',
      shellScreen: '$ npm run build\n',
    });
    expect(run.mock.calls.map(([args]) => args)).toEqual([
      ['display-message', '-p', '-t', muxName, '#{pane_id} #{alternate_on} #{history_size} #{history_limit}'],
      ['capture-pane', '-p', '-J', '-S', '-1500', '-t', '%13'],
      ['capture-pane', '-a', '-p', '-J', '-t', '%13'],
    ]);
  });

  it.each(['1501 5000', '500 500'])(
    'discards unanchored text when capture or tmux truncates history (%s)',
    async (sizes) => {
      const run = vi
        .fn<(args: string[]) => Promise<string>>()
        .mockResolvedValueOnce('%13 0 ' + sizes + '\n')
        .mockResolvedValueOnce('unanchored output\n$ npm run build\nCompiling\n');
      expect(await new CaptureTmux(run).captureTitleText(muxName)).toEqual({
        text: '$ npm run build\nCompiling\n',
        shellScreen: null,
      });
      expect(run).toHaveBeenCalledTimes(2);
    }
  );

  it('returns null for invalid targets and failed captures', async () => {
    const run = vi.fn<(args: string[]) => Promise<string>>().mockRejectedValue(new Error('pane disappeared'));
    const mux = new CaptureTmux(run);
    expect(await mux.captureTitleText('invalid;target')).toBeNull();
    expect(run).not.toHaveBeenCalled();
    expect(await mux.captureTitleText(muxName)).toBeNull();
  });
});
