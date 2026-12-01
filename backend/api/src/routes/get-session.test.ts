import { sessionDetailSchema, type FinalSegment } from '@live-transcription/contracts';
import { describe, expect, it, vi } from 'vitest';
import { FakeRateLimiter, FakeSessionRepository, RecordingLogger } from '../testing/fakes.js';
import { createGetSessionHandler } from './get-session.js';
import {
  ALICE,
  BOB,
  authed,
  expectError,
  parseBody,
  seedSession,
  seedTranscript,
} from '../testing/read-routes.js';

const SESSION = 'sess_meeting';

function setup() {
  const repository = new FakeSessionRepository();
  const logger = new RecordingLogger();
  const rateLimiter = new FakeRateLimiter();
  const handler = createGetSessionHandler({ repository, logger, rateLimiter });
  return { handler, repository, logger, rateLimiter };
}

function final(resultId: string, startMs: number, text: string, streamEpoch = 1): FinalSegment {
  return { streamEpoch, resultId, startMs, endMs: startMs + 500, text };
}

function forSession(overrides: Parameters<typeof authed>[0] = {}, sub?: string | null) {
  return authed({ pathParameters: { sessionId: SESSION }, ...overrides }, sub);
}

describe('reading a session', () => {
  it('returns the session with its transcript in document order', async () => {
    const { handler, repository } = setup();
    await seedSession(repository, ALICE, SESSION, 'Weekly sync');
    await seedTranscript(repository, ALICE, SESSION, [
      final('r-2', 2000, 'second sentence.'),
      final('r-1', 0, 'First sentence,'),
    ]);

    const result = await handler(forSession());

    expect(result.statusCode).toBe(200);
    expect(result.headers['Cache-Control']).toBe('no-store');
    const detail = sessionDetailSchema.parse(parseBody(result));
    expect(detail).toMatchObject({
      sessionId: SESSION,
      title: 'Weekly sync',
      state: 'STREAMING',
      streamEpoch: 1,
    });
    expect(detail.segments.items.map((s) => s.text)).toEqual([
      'First sentence,',
      'second sentence.',
    ]);
    expect(detail.segments.items.every((s) => s.provenance === 'client-uploaded')).toBe(true);
    expect(detail.segments.nextCursor).toBeUndefined();
  });

  it('returns an empty transcript for a session with no saved finals', async () => {
    const { handler, repository } = setup();
    await seedSession(repository, ALICE, SESSION);
    const detail = sessionDetailSchema.parse(parseBody(await handler(forSession())));
    expect(detail.segments).toEqual({ items: [] });
  });

  it('pages through the transcript exactly once using nextCursor', async () => {
    const { handler, repository } = setup();
    await seedSession(repository, ALICE, SESSION);
    await seedTranscript(
      repository,
      ALICE,
      SESSION,
      Array.from({ length: 5 }, (_, index) => final(`r-${index}`, index * 1000, `part ${index}`)),
    );

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 10; pages += 1) {
      const query: Record<string, string> = { limit: '2' };
      if (cursor !== undefined) query['cursor'] = cursor;
      const detail = sessionDetailSchema.parse(
        parseBody(await handler(forSession({ queryStringParameters: query }))),
      );
      seen.push(...detail.segments.items.map((s) => s.text));
      cursor = detail.segments.nextCursor;
      if (cursor === undefined) break;
    }

    expect(seen).toEqual(['part 0', 'part 1', 'part 2', 'part 3', 'part 4']);
  });
});

describe('ownership', () => {
  it('gives another user the same 404 as a missing session', async () => {
    const { handler, repository } = setup();
    await seedSession(repository, ALICE, SESSION);
    await seedTranscript(repository, ALICE, SESSION, [final('r-1', 0, 'private words')]);

    const foreign = await handler(forSession({}, BOB));
    const missing = await handler(authed({ pathParameters: { sessionId: 'sess_nope' } }, BOB));

    expectError(foreign, 'NOT_FOUND');
    expect(foreign).toEqual(missing);
    expect(foreign.body).not.toContain('private words');
  });

  it('returns 404 for a deleted session', async () => {
    const { handler, repository } = setup();
    await seedSession(repository, ALICE, SESSION);
    await repository.deleteSession(ALICE, SESSION);
    expectError(await handler(forSession()), 'NOT_FOUND');
  });

  it('rejects another user’s segment cursor', async () => {
    const { handler, repository } = setup();
    await seedSession(repository, ALICE, SESSION);
    await seedSession(repository, ALICE, 'sess_other');
    await seedTranscript(repository, ALICE, SESSION, [final('a', 0, 'x'), final('b', 1000, 'y')]);
    const first = sessionDetailSchema.parse(
      parseBody(await handler(forSession({ queryStringParameters: { limit: '1' } }))),
    );
    if (first.segments.nextCursor === undefined) throw new Error('expected a cursor');

    // A cursor from one session cannot page another session.
    expectError(
      await handler(
        authed({
          pathParameters: { sessionId: 'sess_other' },
          queryStringParameters: { cursor: first.segments.nextCursor },
        }),
      ),
      'INVALID_INPUT',
    );
  });
});

describe('validation, authentication and failures', () => {
  it.each([
    [{ pathParameters: {} }],
    [{ pathParameters: { sessionId: '' } }],
    [{ pathParameters: { sessionId: 'x'.repeat(129) } }],
    [{ pathParameters: { sessionId: SESSION }, queryStringParameters: { limit: '201' } }],
    [{ pathParameters: { sessionId: SESSION }, queryStringParameters: { cursor: 'garbage' } }],
    [{ pathParameters: { sessionId: SESSION }, queryStringParameters: { include: 'audio' } }],
  ])('rejects invalid input %j', async (overrides) => {
    const { handler, repository } = setup();
    await seedSession(repository, ALICE, SESSION);
    expectError(await handler(authed(overrides)), 'INVALID_INPUT');
  });

  it('rejects a request without valid access-token claims', async () => {
    const { handler } = setup();
    expectError(await handler(forSession({}, null)), 'UNAUTHORIZED');
  });

  it('returns INTERNAL_ERROR on a storage failure without leaking it', async () => {
    const { handler, repository } = setup();
    repository.failWith = new Error('db secret=xyz');
    const result = await handler(forSession());
    expectError(result, 'INTERNAL_ERROR');
    expect(result.body).not.toContain('xyz');
  });

  it('never logs transcript text, titles or IDs', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    const { handler, repository, logger } = setup();
    await seedSession(repository, ALICE, SESSION, 'Board meeting');
    await seedTranscript(repository, ALICE, SESSION, [final('r-1', 0, 'confidential numbers')]);

    await handler(forSession());
    await handler(forSession({}, BOB));

    expect(logger.events).toEqual([
      { event: 'session_read' },
      { event: 'session_read_rejected', code: 'NOT_FOUND' },
    ]);
    const logged = JSON.stringify(logger.events);
    for (const secret of ['confidential', 'Board meeting', SESSION, ALICE, BOB]) {
      expect(logged).not.toContain(secret);
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});
