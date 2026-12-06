import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestDisplayMediaWithHint } from './displayPickerHint';

describe('display sharing focus', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('requests focus retention before opening the native picker', async () => {
    const stream = {} as MediaStream;
    const setFocusBehavior = vi.fn();
    const getDisplayMedia = vi.fn().mockImplementation(() => {
      expect(setFocusBehavior).toHaveBeenCalledWith('focus-capturing-application');
      return Promise.resolve(stream);
    });
    vi.stubGlobal(
      'CaptureController',
      class {
        setFocusBehavior = setFocusBehavior;
      },
    );
    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } });
    await expect(requestDisplayMediaWithHint({ video: true, audio: true })).resolves.toBe(stream);
    expect(getDisplayMedia).toHaveBeenCalledWith({
      video: true,
      audio: true,
      controller: expect.any(Object),
    });
  });

  it('preserves capture on browsers without Conditional Focus', async () => {
    const stream = {} as MediaStream;
    const getDisplayMedia = vi.fn().mockResolvedValue(stream);
    vi.stubGlobal('CaptureController', undefined);
    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } });
    await expect(requestDisplayMediaWithHint({ video: true, audio: true })).resolves.toBe(stream);
    expect(getDisplayMedia).toHaveBeenCalledWith({ video: true, audio: true });
  });
});
