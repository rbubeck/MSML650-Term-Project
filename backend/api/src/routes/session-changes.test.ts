import {
  completeSessionResponseSchema,
  sessionSchema,
  type FinalSegment,
} from '@live-transcription/contracts';
import { describe, expect, it, vi } from 'vitest';
import { validateStreamUrlConfig } from '../config.js';
import type { ApiGatewayEvent } from '../http/events.js';
import {
  FakeRateLimiter,
  FakeSessionRepository,
  FakeSigner,
  FixedClock,
  RecordingLogger,
} from '../testing/fakes.js';
import {
  ALICE,
  BOB,
  authed,
  expectError,
  parseBody,
  seedSession,
  seedTranscript,
} from '../testing/read-routes.js';
import { createCompleteSessionHandler } from './complete-session.js';
import { createDeleteSessionHandler } from './delete-session.js';
import { createGetSessionHandler } from './get-session.js';
import { createListSessionsHandler } from './list-sessions.js';
import { createRenameSessionHandler } from './rename-session.js';
import { createSaveSegmentsHandler } from './save-segments.js';
import { createStreamUrlHandler } from './stream-url.js';

const SESSION = 'sess_change';

/** Every real route handler wired to ONE shared fake, so lifecycle effects cross routes. */
function setup() {
  const repository = new FakeSessionRepository();
  const clock = new FixedClock(new Date('2026-12-01T15:00:00Z'));
  const logger = new RecordingLogger();
  const rateLimiter = new FakeRateLimiter();
  const common = { logger, rateLimiter };
  return {
    repository,
    clock,
    logger,
    rateLimiter,
    complete: createCompleteSessionHandler({ ...common, repository, clock }),
    rename: createRenameSessionHandler({ ...common, repository, clock }),
    remove: createDeleteSessionHandler({ ...common, repository }),
    get: createGetSessionHandler({ ...common, repository }),
    list: createListSessionsHandler({ ...common, repository }),
    save: createSaveSegmentsHandler({ ...common, repository, clock }),
    streamUrl: createStreamUrlHandler({
      ...common,
      repository,
      clock,
      signer: new FakeSigner(),
      config: validateStreamUrlConfig({ region: 'us-east-1', allowedLanguageCodes: ['en-US'] }),
    }),
  };
}

function at(overrides: Partial<ApiGatewayEvent> = {}, sub: string | null = ALICE) {
  return authed({ pathParameters: { sessionId: SESSION }, ...overrides }, sub);
}

const final: FinalSegment = { streamEpoch: 1, resultId: 'r-1', startMs: 0, endMs: 800, text: 'hi' };

function saveEvent(sub: string = ALICE) {
  return at(
    { headers: { 'idempotency-key': 'k-1' }, body: JSON.stringify({ segments: [final] }) },
    sub,
  );
}

describe('complete', () => {
  it('completes a streaming session and returns it', async () => {
    const t = setup();
    await seedSession(t.repository, ALICE, SESSION);
    await seedTranscript(t.repository, ALICE, SESSION, [final]);

    const result = await t.complete(at());

    expect(result.statusCode).toBe(200);
    expect(result.headers['Cache-Control']).toBe('no-store');
    expect(completeSessionResponseSchema.parse(parseBody(result))).toMatchObject({
      sessionId: SESSION,
      state: 'COMPLETED',
      completedAt: '2026-12-01T15:00:00Z',
    });
  });

  it('is idempotent: a repeat returns the identical session and original completedAt', async () => {
    const t = setup();
    await seedSession(t.repository, ALICE, SESSION);
    const first = await t.complete(at());
    t.clock.advance(60_000);
    const again = await t.complete(at());
    expect(again.statusCode).toBe(200);
    expect(again.body).toBe(first.body);
  });

  it('completes a session that never streamed', async () => {
    const t = setup();
    await seedSession(t.repository, ALICE, SESSION);
    const result = await t.complete(at({ body: '{}' }));
    expect(completeSessionResponseSchema.parse(parseBody(result)).streamEpoch).toBe(0);
  });

  it('closes the session: stream-URL and segment uploads then return 409', async () => {
    const t = setup();
    await seedSession(t.repository, ALICE, SESSION);
    await seedTranscript(t.repository, ALICE, SESSION, [final]);
    await t.complete(at());

    expectError(await t.streamUrl(at()), 'STATE_CONFLICT');
    expectError(await t.save(saveEvent()), 'STATE_CONFLICT');
    // The transcript is still readable after completion.
    expect((await t.get(at())).statusCode).toBe(200);
  });

  it('returns 409 for a FAILED session', async () => {
    const t = setup();
    t.repository.add(SESSION, {
      ownerId: ALICE,
      languageCode: 'en-US',
      state: 'FAILED',
      streamEpoch: 1,
    });
    expectError(await t.complete(at()), 'STATE_CONFLICT');
  });

  it.each([
    ['{"state":"COMPLETED"}'],
    ['{"completedAt":"2020-01-01T00:00:00Z"}'],
    ['[]'],
    ['nope'],
  ])('rejects the body %s', async (body) => {
    const t = setup();
    await seedSession(t.repository, ALICE, SESSION);
    expectError(await t.complete(at({ body })), 'INVALID_INPUT');
    expect(t.repository.sessions.get(SESSION)?.state).toBe('CREATED');
  });
});

describe('rename', () => {
  it('updates the title (trimmed) and updatedAt', async () => {
    const t = setup();
    await seedSession(t.repository, ALICE, SESSION, 'Old name');
    t.clock.advance(30_000);

    const result = await t.rename(at({ body: JSON.stringify({ title: '  New name  ' }) }));

    expect(result.statusCode).toBe(200);
    expect(sessionSchema.parse(parseBody(result))).toMatchObject({
      title: 'New name',
      updatedAt: '2026-12-01T15:00:30Z',
    });
  });

  it('works after completion', async () => {
    const t = setup();
    await seedSession(t.repository, ALICE, SESSION);
    await t.complete(at());
    const result = await t.rename(at({ body: JSON.stringify({ title: 'Archived' }) }));
    expect(sessionSchema.parse(parseBody(result))).toMatchObject({
      title: 'Archived',
      state: 'COMPLETED',
    });
  });

  it.each([
    ['no body', null],
    ['an empty object', '{}'],
    ['a blank title', JSON.stringify({ title: '   ' })],
    ['an oversized title', JSON.stringify({ title: 'x'.repeat(121) })],
    ['a state change', JSON.stringify({ title: 'x', state: 'COMPLETED' })],
    ['a language change', JSON.stringify({ title: 'x', languageCode: 'fr-FR' })],
    ['an owner change', JSON.stringify({ title: 'x', userId: BOB })],
  ])('rejects %s', async (_label, body) => {
    const t = setup();
    await seedSession(t.repository, ALICE, SESSION, 'Keep me');
    expectError(await t.rename(at({ body })), 'INVALID_INPUT');
    expect(t.repository.sessions.get(SESSION)?.title).toBe('Keep me');
  });
});

describe('delete', () => {
  it('returns 204 with an empty, non-cacheable body', async () => {
    const t = setup();
    await seedSession(t.repository, ALICE, SESSION);
    const result = await t.remove(at());
    expect(result.statusCode).toBe(204);
    expect(result.body).toBe('');
    expect(result.headers['Cache-Control']).toBe('no-store');
  });

  it('makes every route return 404 for the deleted session', async () => {
    const t = setup();
    await seedSession(t.repository, ALICE, SESSION);
    await seedTranscript(t.repository, ALICE, SESSION, [final]);
    await t.remove(at());

    expectError(await t.get(at()), 'NOT_FOUND');
    expectError(await t.save(saveEvent()), 'NOT_FOUND');
    expectError(await t.streamUrl(at()), 'NOT_FOUND');
    expectError(await t.complete(at()), 'NOT_FOUND');
    expectError(await t.rename(at({ body: JSON.stringify({ title: 'x' }) })), 'NOT_FOUND');
    expectError(await t.remove(at()), 'NOT_FOUND');
    const list = JSON.parse((await t.list(authed())).body) as { items: { sessionId: string }[] };
    expect(list.items.map((s) => s.sessionId)).not.toContain(SESSION);
  });

  it('rejects a request body', async () => {
    const t = setup();
    await seedSession(t.repository, ALICE, SESSION);
    for (const body of ['{}', '{"force":true}', 'nope']) {
      expectError(await t.remove(at({ body })), 'INVALID_INPUT');
    }
    expect(t.repository.sessions.has(SESSION)).toBe(true);
  });
});

describe('ownership, validation and safety across all three', () => {
  it('gives another user the same 404 as a missing session and changes nothing', async () => {
    const t = setup();
    await seedSession(t.repository, ALICE, SESSION, 'Mine');
    const missing = { pathParameters: { sessionId: 'sess_missing' } };

    for (const [handler, extra] of [
      [t.complete, {}],
      [t.rename, { body: JSON.stringify({ title: 'Hijacked' }) }],
      [t.remove, {}],
    ] as const) {
      const foreign = await handler(at(extra, BOB));
      const absent = await handler(authed({ ...extra, ...missing }, BOB));
      expectError(foreign, 'NOT_FOUND');
      expect(foreign).toEqual(absent);
    }
    expect(t.repository.sessions.get(SESSION)).toMatchObject({ title: 'Mine', state: 'CREATED' });
  });

  it('rejects missing claims, an ID token and a malformed session ID', async () => {
    const t = setup();
    await seedSession(t.repository, ALICE, SESSION);
    const idToken = {
      requestContext: { authorizer: { jwt: { claims: { sub: ALICE, token_use: 'id' } } } },
    };
    for (const handler of [t.complete, t.remove]) {
      expectError(await handler(at({}, null)), 'UNAUTHORIZED');
      expectError(await handler(at(idToken)), 'UNAUTHORIZED');
      expectError(await handler(authed({ pathParameters: { sessionId: '' } })), 'INVALID_INPUT');
    }
    expectError(await t.rename(at({ body: '{"title":"x"}' }, null)), 'UNAUTHORIZED');
  });

  it('returns INTERNAL_ERROR on a storage failure without leaking it', async () => {
    const t = setup();
    t.repository.failWith = new Error('db password=hunter2');
    for (const result of [
      await t.complete(at()),
      await t.rename(at({ body: '{"title":"x"}' })),
      await t.remove(at()),
    ]) {
      expectError(result, 'INTERNAL_ERROR');
      expect(result.body).not.toContain('hunter2');
    }
  });

  it('returns RATE_LIMITED without changing anything', async () => {
    const t = setup();
    await seedSession(t.repository, ALICE, SESSION);
    t.rateLimiter.decision = 'RATE_LIMITED';
    expectError(await t.complete(at()), 'RATE_LIMITED');
    expectError(await t.remove(at()), 'RATE_LIMITED');
    expect(t.repository.sessions.get(SESSION)?.state).toBe('CREATED');
  });

  it('logs only allow-listed events and codes, never titles or IDs', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    const t = setup();
    await seedSession(t.repository, ALICE, SESSION, 'Salary review');

    await t.rename(at({ body: JSON.stringify({ title: 'Secret project' }) }));
    await t.complete(at());
    await t.remove(at({}, BOB));
    await t.remove(at());

    expect(t.logger.events).toEqual([
      { event: 'session_renamed' },
      { event: 'session_completed' },
      { event: 'session_change_rejected', code: 'NOT_FOUND' },
      { event: 'session_deleted' },
    ]);
    const logged = JSON.stringify(t.logger.events);
    for (const secret of ['Salary', 'Secret project', SESSION, ALICE, BOB]) {
      expect(logged).not.toContain(secret);
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});
