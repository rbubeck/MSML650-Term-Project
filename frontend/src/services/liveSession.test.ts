import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveSession } from './liveSession';
import { TeamApi } from './teamApi';

afterEach(() => vi.unstubAllGlobals());

const final = {
  streamEpoch: 3,
  resultId: 'fake-result',
  startMs: 0,
  endMs: 500,
  text: 'Synthetic text',
};
const session = {
  sessionId: 'api-session',
  title: 'Untitled session',
  languageCode: 'en-US',
  state: 'CREATED',
  streamEpoch: 0,
  createdAt: '2026-12-02T00:00:00Z',
  updatedAt: '2026-12-02T00:00:00Z',
};

describe('AWS live session', () => {
  it('reuses a create key after failure and requests capabilities for the same owned session', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new TypeError('Network unavailable'))
      .mockResolvedValueOnce(Response.json(session, { status: 201 }))
      .mockResolvedValueOnce(
        Response.json({
          sessionId: session.sessionId,
          streamEpoch: 3,
          url: 'wss://transcribestreaming.us-east-2.amazonaws.com:8443/stream-transcription-websocket',
          expiresAt: '2026-12-02T00:01:00Z',
          languageCode: 'en-US',
          mediaEncoding: 'pcm',
          sampleRateHz: 16000,
          channels: 1,
        }),
      );
    vi.stubGlobal('fetch', fetch);
    const api = new TeamApi('https://api.example.test', async () => 'fake-token');
    const live = new LiveSession(api, () => 'create-key');
    await expect(live.ensure()).rejects.toThrow('Network unavailable');
    const [first, second] = await Promise.all([live.ensure(), live.ensure()]);
    expect(first).toBe(session.sessionId);
    expect(second).toBe(first);
    await expect(api.requestStreamCapability(await live.ensure())).resolves.toMatchObject({
      streamEpoch: 3,
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://api.example.test/v1/sessions',
      'https://api.example.test/v1/sessions',
      'https://api.example.test/v1/sessions/api-session/stream-url',
    ]);
    expect(fetch.mock.calls[1]?.[1]?.headers).toMatchObject({ 'Idempotency-Key': 'create-key' });
  });

  it('checks acknowledgments and retries finals with the original idempotency key', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(session, { status: 201 }))
      .mockResolvedValueOnce(
        Response.json({ results: [{ streamEpoch: 2, resultId: final.resultId, status: 'SAVED' }] }),
      )
      .mockResolvedValueOnce(
        Response.json({
          results: [{ streamEpoch: 3, resultId: final.resultId, status: 'DUPLICATE' }],
        }),
      );
    vi.stubGlobal('fetch', fetch);
    const live = new LiveSession(
      new TeamApi('https://api.example.test', async () => 'fake-token'),
      () => 'stable-key',
    );
    await live.ensure();
    const phase = vi.fn();
    live.saveFinal(final, phase);
    live.saveFinal(final, phase);
    expect(live.hasUnsavedFinals).toBe(true);
    await live.settle();
    expect(phase.mock.calls.flat()).toEqual(['saving', 'save-failed']);
    live.retryFailed();
    await live.settle();
    expect(phase.mock.calls.flat()).toEqual([
      'saving',
      'save-failed',
      'saving',
      'save-acknowledged',
    ]);
    expect(live.hasUnsavedFinals).toBe(false);
    for (const [url, request] of fetch.mock.calls.slice(1)) {
      expect(url).toBe('https://api.example.test/v1/sessions/api-session/segments');
      expect(request?.headers).toMatchObject({ 'Idempotency-Key': 'stable-key' });
      expect(request?.body).toBe(JSON.stringify({ segments: [final] }));
    }
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
