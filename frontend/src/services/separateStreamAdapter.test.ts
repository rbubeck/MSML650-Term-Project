import { describe, expect, it, vi } from 'vitest';
import type { PcmChunk } from '../audio/microphone';
import type { SourceCaptureStatus } from '../audio/sourceCapture';
import { SeparateStreamAdapter, type AudioSource } from './separateStreamAdapter';
import type { StreamTransport } from './directStreamAdapter';

const PCM = (value: number): PcmChunk => ({
  pcm: new Uint8Array([value, 0, value, 0]).buffer as ArrayBuffer,
  sequence: 0,
  startSample: 0,
  validSamples: 2,
  final: false,
});

const status = (source: AudioSource): SourceCaptureStatus => ({
  receivedChunks: 1,
  sampleRate: 48000,
  micLevel: source === 'microphone' ? 0.3 : 0,
  systemLevel: source === 'system' ? 0.7 : 0,
});

function setup(selection: { microphone: boolean; system: boolean }, finalOnStop = false) {
  const steps: string[] = [];
  const sent: number[][] = [];
  const caption = vi.fn();
  const onFailure = vi.fn();
  const onDisconnected = vi.fn();
  let nextId = 0;
  let nextStreamOffset = 0;
  const emitters: Partial<Record<AudioSource, (chunk: PcmChunk) => void>> = {};
  const adapter = new SeparateStreamAdapter({
    selection,
    startStreamClock: () => {
      const offset = nextStreamOffset;
      nextStreamOffset += 120;
      return offset;
    },
    requestCapability: async (_sessionId, source) => {
      steps.push(`capability-${source}`);
      return { url: 'wss://local-test.invalid', streamEpoch: ++nextId };
    },
    createCapture: (source, onChunk, onStatus) => {
      emitters[source] = onChunk;
      return {
        acquire: async () => {
          steps.push(`acquire-${source}`);
        },
        startProcessing: async () => {
          onChunk(PCM(source === 'microphone' ? 11 : 22));
          onStatus(status(source));
        },
        pauseProcessing: async () => {
          steps.push(`pause-${source}`);
        },
        stop: async () => {
          steps.push(`stop-${source}`);
        },
      };
    },
    createTransport: (handlers) => {
      const thisTransport = sent.length;
      sent.push([]);
      let streamEpoch = 0;
      const transport: StreamTransport = {
        start: async (options) => {
          streamEpoch = options.streamEpoch;
          handlers.onFinal?.({
            isPartial: false,
            streamEpoch: options.streamEpoch,
            resultId: 'same-result-id',
            text: `stream ${thisTransport}`,
            startMs: 0,
            endMs: 1000,
          });
        },
        sendAudio: (bytes) => {
          sent[thisTransport]!.push(new Uint8Array(bytes)[0]!);
          return true;
        },
        stop: async () => {
          if (finalOnStop) {
            handlers.onFinal?.({
              isPartial: false,
              streamEpoch,
              resultId: 'drained-result',
              text: 'Final produced during stop',
              startMs: 1000,
              endMs: 2000,
              speakerTurns: [{ offset: 0, startMs: 1000, speaker: 0 }],
            });
          }
        },
        cancel: () => {},
      };
      return transport;
    },
  });
  return { adapter, steps, sent, caption, onFailure, onDisconnected, emitters };
}

describe('independent microphone and system-audio transcription paths', () => {
  it('forwards finals produced while an intentional stop drains the provider', async () => {
    const t = setup({ microphone: true, system: false }, true);
    await t.adapter.start('test-session', {
      onCaption: t.caption,
      onFailure: t.onFailure,
      onDisconnected: t.onDisconnected,
    });
    await t.adapter.stop();
    expect(t.caption).toHaveBeenCalledWith(
      expect.objectContaining({ resultId: 'drained-result', phase: 'final-observed' }),
    );
  });
  it('acquires both sources before awaiting stream capabilities and never mixes PCM', async () => {
    const t = setup({ microphone: true, system: true }, true);
    await t.adapter.start('owned-test-session', {
      onCaption: t.caption,
      onFailure: t.onFailure,
      onDisconnected: t.onDisconnected,
    });
    expect(t.steps).toEqual([
      'acquire-system',
      'acquire-microphone',
      'capability-system',
      'capability-microphone',
    ]);
    expect(t.sent).toHaveLength(2);
    expect(t.sent[0]).toEqual([22]);
    expect(t.sent[1]).toEqual([11]);
    expect(t.caption).toHaveBeenCalledWith(expect.objectContaining({ source: 'system' }));
    expect(t.caption).toHaveBeenCalledWith(expect.objectContaining({ source: 'microphone' }));
    expect(t.onFailure).not.toHaveBeenCalled();
    await t.adapter.stop();
    for (const [source, streamEpoch, streamOffsetMs] of [
      ['system', 1, 0],
      ['microphone', 2, 120],
    ] as const) {
      expect(t.caption).toHaveBeenCalledWith(
        expect.objectContaining({
          source,
          streamEpoch,
          streamOffsetMs,
          resultId: 'drained-result',
          speakerTurns: [{ offset: 0, startMs: 1000, speaker: 0 }],
        }),
      );
    }
    expect(t.steps).toContain('stop-system');
    expect(t.steps).toContain('stop-microphone');
  });

  it('keeps microphone-only working without acquiring display audio', async () => {
    const t = setup({ microphone: true, system: false });
    await t.adapter.start('test-session', {
      onCaption: t.caption,
      onFailure: t.onFailure,
      onDisconnected: t.onDisconnected,
    });
    expect(t.steps).toContain('acquire-microphone');
    expect(t.steps).not.toContain('acquire-system');
    expect(t.sent).toEqual([[11]]);
    await t.adapter.stop();
  });

  it('keeps system-only capture working without requesting a microphone', async () => {
    const t = setup({ microphone: false, system: true });
    await t.adapter.start('test-session', {
      onCaption: t.caption,
      onFailure: t.onFailure,
      onDisconnected: t.onDisconnected,
    });
    expect(t.steps).toContain('acquire-system');
    expect(t.steps).not.toContain('acquire-microphone');
    expect(t.sent).toEqual([[22]]);
    await t.adapter.stop();
  });

  it('pauses both selected sources with silence and resumes without new transports', async () => {
    const t = setup({ microphone: true, system: true });
    await t.adapter.start('test-session', {
      onCaption: t.caption,
      onFailure: t.onFailure,
      onDisconnected: t.onDisconnected,
    });
    await t.adapter.pause();
    t.emitters.system?.(PCM(22));
    t.emitters.microphone?.(PCM(11));
    await t.adapter.resume();
    t.emitters.system?.(PCM(22));
    t.emitters.microphone?.(PCM(11));
    expect(t.steps.filter((step) => step.startsWith('capability-'))).toHaveLength(2);
    expect(t.sent).toHaveLength(2);
    expect(t.sent[0]).toEqual([22, 0, 22]);
    expect(t.sent[1]).toEqual([11, 0, 11]);
    expect(t.steps).not.toContain('pause-system');
    expect(t.steps).not.toContain('pause-microphone');
    await t.adapter.stop();
  });
});
