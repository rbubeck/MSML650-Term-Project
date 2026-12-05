import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SavedSegment, SessionDetail } from '@live-transcription/contracts';
import { TeamApi } from './teamApi';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('Option A API transport', () => {
  it('sends a Cognito access token only to the configured API and uses no-store', async () => {
    const mock = vi.fn(
      async () =>
        new Response(JSON.stringify({ items: [] }), {
          headers: { 'content-type': 'application/json' },
        }),
    );
    globalThis.fetch = mock as typeof fetch;
    const api = new TeamApi(
      'https://example.execute-api.us-east-1.amazonaws.com',
      async () => 'test-token',
    );
    await api.listSessions();
    expect(mock).toHaveBeenCalledWith(
      'https://example.execute-api.us-east-1.amazonaws.com/v1/sessions',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test-token' }),
        cache: 'no-store',
      }),
    );
  });

  it('refuses insecure API endpoints', async () => {
    const api = new TeamApi('http://untrusted.example', async () => 'test-token');
    await expect(api.listSessions()).rejects.toThrow('HTTPS');
  });
});

describe('transcript download pagination', () => {
  const first: SavedSegment = {
    streamEpoch: 1,
    resultId: 'first',
    startMs: 0,
    endMs: 1000,
    text: 'First line.',
    provenance: 'client-uploaded',
  };
  const last: SavedSegment = {
    ...first,
    resultId: 'last',
    startMs: 1000,
    endMs: 2000,
    text: 'Last line.',
  };
  const session: SessionDetail = {
    sessionId: 'sess_test',
    title: 'Recording',
    languageCode: 'en-US',
    state: 'STREAMING',
    streamEpoch: 1,
    createdAt: '2026-12-05T15:00:00Z',
    updatedAt: '2026-12-05T15:00:00Z',
    segments: { items: [first], nextCursor: 'page-two' },
  };

  it('keeps loaded text and follows cursors until the final page', async () => {
    const api = new TeamApi('https://example.com', async () => 'test-token');
    const getSession = vi
      .spyOn(api, 'getSession')
      .mockResolvedValueOnce({ ...session, segments: { items: [], nextCursor: 'page-three' } })
      .mockResolvedValueOnce({ ...session, segments: { items: [last] } });

    await expect(
      api.getTranscriptSegments(session.sessionId, session.segments, new AbortController().signal),
    ).resolves.toEqual([first, last]);
    expect(getSession.mock.calls).toEqual([
      [session.sessionId, 'page-two'],
      [session.sessionId, 'page-three'],
    ]);
  });

  it('rejects a repeated cursor instead of returning an incomplete transcript', async () => {
    const api = new TeamApi('https://example.com', async () => 'test-token');
    const getSession = vi.spyOn(api, 'getSession').mockResolvedValue(session);

    await expect(
      api.getTranscriptSegments(session.sessionId, session.segments, new AbortController().signal),
    ).rejects.toThrow('Repeated transcript cursor');
    expect(getSession).toHaveBeenCalledTimes(1);
  });
});
