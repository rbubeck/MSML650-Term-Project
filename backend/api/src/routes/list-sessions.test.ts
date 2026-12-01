import { sessionPageSchema } from '@live-transcription/contracts';
import { describe, expect, it, vi } from 'vitest';
import { FakeRateLimiter, FakeSessionRepository, RecordingLogger } from '../testing/fakes.js';
import { createListSessionsHandler } from './list-sessions.js';
import {
  ALICE,
  BOB,
  authed,
  expectError,
  parseBody,
  seedSession,
} from '../testing/read-routes.js';

function setup() {
  const repository = new FakeSessionRepository();
  const logger = new RecordingLogger();
  const rateLimiter = new FakeRateLimiter();
  const handler = createListSessionsHandler({ repository, logger, rateLimiter });
  return { handler, repository, logger, rateLimiter };
}

function page(result: Awaited<ReturnType<ReturnType<typeof setup>['handler']>>) {
  return sessionPageSchema.parse(parseBody(result));
}

describe('listing sessions', () => {
  it('returns only the caller’s sessions, newest first', async () => {
    const { handler, repository } = setup();
    await seedSession(repository, ALICE, 'sess_a1');
    await seedSession(repository, BOB, 'sess_b1');
    await seedSession(repository, ALICE, 'sess_a2');

    const result = await handler(authed());

    expect(result.statusCode).toBe(200);
    expect(result.headers['Cache-Control']).toBe('no-store');
    expect(page(result).items.map((s) => s.sessionId)).toEqual(['sess_a2', 'sess_a1']);
    expect(page(result).nextCursor).toBeUndefined();
  });

  it('returns an empty page for a user with no sessions', async () => {
    const { handler } = setup();
    expect(page(await handler(authed({}, BOB)))).toEqual({ items: [] });
  });

  it('hides a deleted session', async () => {
    const { handler, repository } = setup();
    await seedSession(repository, ALICE, 'sess_keep');
    await seedSession(repository, ALICE, 'sess_gone');
    await repository.deleteSession(ALICE, 'sess_gone');

    expect(page(await handler(authed())).items.map((s) => s.sessionId)).toEqual(['sess_keep']);
  });

  it('pages through every session exactly once using nextCursor', async () => {
    const { handler, repository } = setup();
    for (let index = 1; index <= 5; index += 1)
      await seedSession(repository, ALICE, `sess_${index}`);

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 10; pages += 1) {
      const query: Record<string, string> = { limit: '2' };
      if (cursor !== undefined) query['cursor'] = cursor;
      const result = page(await handler(authed({ queryStringParameters: query })));
      expect(result.items.length).toBeLessThanOrEqual(2);
      seen.push(...result.items.map((s) => s.sessionId));
      cursor = result.nextCursor;
      if (cursor === undefined) break;
    }

    expect(seen).toEqual(['sess_5', 'sess_4', 'sess_3', 'sess_2', 'sess_1']);
  });

  it('uses a default limit of 20', async () => {
    const { handler, repository } = setup();
    for (let index = 1; index <= 21; index += 1)
      await seedSession(repository, ALICE, `sess_${index}`);
    const result = page(await handler(authed()));
    expect(result.items).toHaveLength(20);
    expect(result.nextCursor).toBeDefined();
  });
});

describe('query validation', () => {
  it.each([
    [{ limit: '0' }],
    [{ limit: '51' }],
    [{ limit: 'ten' }],
    [{ limit: '2.5' }],
    [{ cursor: '' }],
    [{ userId: BOB }],
    [{ sort: 'oldest' }],
  ])('rejects %j', async (queryStringParameters) => {
    const { handler, rateLimiter } = setup();
    expectError(await handler(authed({ queryStringParameters })), 'INVALID_INPUT');
    expect(rateLimiter.checked).toHaveLength(0);
  });

  it('rejects a malformed cursor and another user’s cursor', async () => {
    const { handler, repository } = setup();
    for (let index = 1; index <= 3; index += 1)
      await seedSession(repository, ALICE, `sess_${index}`);
    const first = page(await handler(authed({ queryStringParameters: { limit: '1' } })));
    if (first.nextCursor === undefined) throw new Error('expected a cursor');

    expectError(
      await handler(authed({ queryStringParameters: { cursor: 'not-a-real-cursor' } })),
      'INVALID_INPUT',
    );
    expectError(
      await handler(authed({ queryStringParameters: { cursor: first.nextCursor } }, BOB)),
      'INVALID_INPUT',
    );
  });
});

describe('authentication, admission and failures', () => {
  it('rejects a request without valid access-token claims', async () => {
    for (const event of [
      authed({}, null),
      authed({
        requestContext: { authorizer: { jwt: { claims: { sub: ALICE, token_use: 'id' } } } },
      }),
    ]) {
      const { handler } = setup();
      expectError(await handler(event), 'UNAUTHORIZED');
    }
  });

  it('returns RATE_LIMITED when the limiter refuses', async () => {
    const { handler, rateLimiter } = setup();
    rateLimiter.decision = 'RATE_LIMITED';
    expectError(await handler(authed()), 'RATE_LIMITED');
  });

  it('returns INTERNAL_ERROR on a storage failure without leaking it', async () => {
    const { handler, repository } = setup();
    repository.failWith = new Error('db secret=xyz');
    const result = await handler(authed());
    expectError(result, 'INTERNAL_ERROR');
    expect(result.body).not.toContain('xyz');
  });

  it('logs only allow-listed events, never titles or IDs', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    const { handler, repository, logger } = setup();
    await seedSession(repository, ALICE, 'sess_secret', 'Private meeting');

    await handler(authed());
    await handler(authed({ queryStringParameters: { limit: '0' } }));

    expect(logger.events).toEqual([
      { event: 'sessions_listed' },
      { event: 'session_read_rejected', code: 'INVALID_INPUT' },
    ]);
    const logged = JSON.stringify(logger.events);
    for (const secret of ['Private meeting', 'sess_secret', ALICE])
      expect(logged).not.toContain(secret);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});
