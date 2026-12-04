import { afterEach, describe, expect, it, vi } from 'vitest';
import { StereoSourceCapture } from './stereoSourceCapture';

function fakeTrack() {
  const listeners = new Set<() => void>();
  const track = {
    readyState: 'live' as 'live' | 'ended',
    stop: vi.fn(),
    addEventListener: vi.fn((type: string, listener: () => void) => {
      if (type === 'ended') listeners.add(listener);
    }),
    removeEventListener: vi.fn((type: string, listener: () => void) => {
      if (type === 'ended') listeners.delete(listener);
    }),
    end() {
      track.readyState = 'ended';
      for (const listener of listeners) listener();
    },
  };
  return track;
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

describe('StereoSourceCapture.acquire cancellation', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('BUG-003: cancels startup when display audio ends while the microphone is being acquired', async () => {
    const display = fakeStream(1, 1);
    const microphone = fakeStream();
    const displayAudioTrack = display.getAudioTracks()[0]!;

    let resolveGetUserMedia: (stream: typeof microphone) => void;
    const pendingGetUserMedia = new Promise<typeof microphone>((resolve) => {
      resolveGetUserMedia = resolve;
    });

    vi.stubGlobal('navigator', {
      mediaDevices: {
        getDisplayMedia: vi.fn().mockResolvedValue(display),
        getUserMedia: vi.fn().mockReturnValue(pendingGetUserMedia),
      },
    });
    vi.stubGlobal('window', { AudioWorkletNode: class {} });

    const onEnded = vi.fn();
    const capture = new StereoSourceCapture(vi.fn(), vi.fn(), onEnded);
    const acquiring = capture.acquire();

    // Let acquire() resolve getDisplayMedia and register the 'ended' listener
    // before ending the display track, so the race is on the microphone await.
    await Promise.resolve();
    await Promise.resolve();

    // Display audio ends while getUserMedia is still pending.
    displayAudioTrack.end();
    resolveGetUserMedia!(microphone);
    await acquiring.catch(() => undefined);

    // Startup must not succeed with a since-ended display source: either acquire()
    // rejected directly, or the 'ended' listener (now registered before the
    // microphone await) already canceled it via stop().
    expect((capture as unknown as { acquired: boolean }).acquired).toBe(false);
    expect(microphone.getAudioTracks()[0]!.stop).toHaveBeenCalledTimes(1);
  });
});
