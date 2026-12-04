import { afterEach, describe, expect, it, vi } from 'vitest';
import { StereoSourceCapture } from './stereoSourceCapture';

function fakeTrack() {
  return {
    readyState: 'live',
    stop: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
}

function fakeStream(audioCount = 1, videoCount = 0) {
  const audio = Array.from({ length: audioCount }, fakeTrack);
  const video = Array.from({ length: videoCount }, fakeTrack);
  return {
    getAudioTracks: () => audio,
    getVideoTracks: () => video,
    getTracks: () => [...audio, ...video],
  };
}

function fakeNode() {
  return { connect: vi.fn().mockReturnThis(), disconnect: vi.fn() };
}

/** Builds a fake AudioContext whose audioWorklet.addModule and resume can be made to reject. */
function fakeAudioContext({
  addModuleRejects = false,
  resumeRejects = false,
}: {
  addModuleRejects?: boolean;
  resumeRejects?: boolean;
} = {}) {
  const close = vi.fn().mockResolvedValue(undefined);
  const context = {
    sampleRate: 48_000,
    destination: {},
    audioWorklet: {
      addModule: vi.fn(
        addModuleRejects
          ? () => Promise.reject(new Error('Worklet registration failed'))
          : () => Promise.resolve(undefined),
      ),
    },
    createChannelMerger: vi.fn(() => fakeNode()),
    createMediaStreamSource: vi.fn(() => fakeNode()),
    createAnalyser: vi.fn(() => ({
      ...fakeNode(),
      fftSize: 2048,
      getFloatTimeDomainData: vi.fn(),
    })),
    createGain: vi.fn(() => ({ ...fakeNode(), gain: { value: 0 } })),
    resume: vi.fn(
      resumeRejects
        ? () => Promise.reject(new Error('Resume failed'))
        : () => Promise.resolve(undefined),
    ),
    close,
  };
  return { context, close };
}

describe('StereoSourceCapture cleanup on startup failure', () => {
  afterEach(() => vi.unstubAllGlobals());

  function setup(contextOptions?: Parameters<typeof fakeAudioContext>[0]) {
    const display = fakeStream(1, 1);
    const microphone = fakeStream();
    const { context, close } = fakeAudioContext(contextOptions);

    vi.stubGlobal('navigator', {
      mediaDevices: {
        getDisplayMedia: vi.fn().mockResolvedValue(display),
        getUserMedia: vi.fn().mockResolvedValue(microphone),
      },
    });
    vi.stubGlobal('window', { AudioWorkletNode: class {} });
    vi.stubGlobal(
      'AudioContext',
      class {
        constructor() {
          return context as unknown as AudioContext;
        }
      },
    );
    vi.stubGlobal(
      'AudioWorkletNode',
      class {
        port = { postMessage: vi.fn(), onmessage: null };
        connect = vi.fn().mockReturnThis();
        disconnect = vi.fn();
      },
    );

    return { close };
  }

  it('BUG-004: closes the AudioContext when AudioWorklet registration fails', async () => {
    const { close } = setup({ addModuleRejects: true });
    const capture = new StereoSourceCapture(vi.fn(), vi.fn(), vi.fn());
    await capture.acquire();

    await expect(capture.startProcessing()).rejects.toThrow('Worklet registration failed');

    expect(close).toHaveBeenCalledTimes(1);
  });

  it('BUG-004: closes the AudioContext when AudioContext.resume() fails', async () => {
    const { close } = setup({ resumeRejects: true });
    const capture = new StereoSourceCapture(vi.fn(), vi.fn(), vi.fn());
    await capture.acquire();

    await expect(capture.startProcessing()).rejects.toThrow('Resume failed');

    expect(close).toHaveBeenCalledTimes(1);
  });
});
