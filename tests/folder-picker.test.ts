import { describe, expect, it, vi } from 'vitest';
import { createFolderPicker } from '../src/web/folder-picker.js';

describe('desktop folder picker standby', () => {
  it('shares one standby across views and never shows a dialog on its own', async () => {
    const prepare = vi.fn(() => ({ show: vi.fn(async () => 'folder'), stop: vi.fn() }));
    const picker = createFolderPicker(prepare);
    expect(prepare).not.toHaveBeenCalled();
    const detachA = picker.attach();
    const detachB = picker.attach();
    expect(prepare).toHaveBeenCalledTimes(1);
    const standby = prepare.mock.results[0]!.value;
    expect(standby.show).not.toHaveBeenCalled();
    detachA();
    expect(standby.stop).not.toHaveBeenCalled();
    const signal = new AbortController().signal;
    expect(await picker.pick(signal)).toBe('folder');
    expect(standby.show).toHaveBeenCalledWith(signal);
    expect(prepare).toHaveBeenCalledTimes(2);
    detachB();
    expect(prepare.mock.results[1]!.value.stop).toHaveBeenCalledOnce();
  });

  it('does not prepare another helper when all tabs leave during selection', async () => {
    const prepare = vi.fn(() => ({ show: async () => null, stop: vi.fn() }));
    const picker = createFolderPicker(prepare);
    const detach = picker.attach();
    const result = picker.pick(new AbortController().signal);
    detach();
    expect(await result).toBeNull();
    expect(prepare).toHaveBeenCalledTimes(1);
  });
});
