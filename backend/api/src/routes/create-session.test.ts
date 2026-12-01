import { errorEnvelopeSchema, sessionSchema, type ErrorCode } from '@live-transcription/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { ApiGatewayEvent, ApiGatewayResult } from '../http/events.js';
import { ERROR_STATUS } from '../http/responses.js';
import {
  FakeRateLimiter,
  FakeSessionRepository,
  FixedClock,
  RecordingLogger,
  SequentialIdGenerator,
} from '../testing/fakes.js';
import {
  DEFAULT_SESSION_TITLE,
  createCreateSessionHandler,
  fingerprintCreateRequest,
} from './create-session.js';

const ALICE = 'user-alice';
const BOB = 'user-bob';
const START = new Date('2026-12-01T10:00:00.250Z');
const KEY = '0b9a6a5e-6f2f-4f3e-9a63-0d6a2d3a8f11';

function makeEvent(
  overrides: Partial<ApiGatewayEvent> = {},
  sub: string | null = ALICE,
): ApiGatewayEvent {
  return {
    requestContext:
      sub === null ? {} : { authorizer: { jwt: { claims: { sub, token_use: 'access' } } } },
    headers: { 'idempotency-key': KEY },
    body: JSON.stringify({ languageCode: 'en-US', title: 'Team standup' }),
    ...overrides,
  };
}

function setup() {
  const repository = new FakeSessionRepository();
  const clock = new FixedClock(START);
  const ids = new SequentialIdGenerator();
  const logger = new RecordingLogger();
  const rateLimiter = new FakeRateLimiter();
  const handler = createCreateSessionHandler({
    repository,
    clock,
    ids,
    logger,
    rateLimiter,
    allowedLanguageCodes: new Set(['en-US', 'es-US']),
  });
  return { handler, repository, clock, logger, rateLimiter };
}

function parseBody(result: ApiGatewayResult): unknown {
  return JSON.parse(result.body) as unknown;
}

function expectError(result: ApiGatewayResult, code: ErrorCode): void {
  expect(result.statusCode).toBe(ERROR_STATUS[code]);
  expect(errorEnvelopeSchema.parse(parseBody(result)).error.code).toBe(code);
}

describe('creating a session', () => {
  it('returns 201 with a new CREATED session owned by the caller', async () => {
    const { handler, repository } = setup();

    const result = await handler(makeEvent());

    expect(result.statusCode).toBe(201);
    expect(result.headers['Cache-Control']).toBe('no-store');
    expect(sessionSchema.parse(parseBody(result))).toEqual({
      sessionId: 'sess_test_1',
      title: 'Team standup',
      languageCode: 'en-US',
      state: 'CREATED',
      streamEpoch: 0,
      createdAt: '2026-12-01T10:00:00Z',
      updatedAt: '2026-12-01T10:00:00Z',
    });
    expect(repository.sessions.get('sess_test_1')?.ownerId).toBe(ALICE);
  });

  it('uses the default title when none is given, and trims a supplied one', async () => {
    const untitled = await setup().handler(
      makeEvent({ body: JSON.stringify({ languageCode: 'en-US' }) }),
    );
    expect(sessionSchema.parse(parseBody(untitled)).title).toBe(DEFAULT_SESSION_TITLE);

    const padded = await setup().handler(
      makeEvent({ body: JSON.stringify({ languageCode: 'en-US', title: '  Demo  ' }) }),
    );
    expect(sessionSchema.parse(parseBody(padded)).title).toBe('Demo');
  });

  it('accepts a base64-encoded body and any header-name casing', async () => {
    const { handler } = setup();
    const result = await handler(
      makeEvent({
        headers: { 'Idempotency-Key': KEY },
        body: Buffer.from(JSON.stringify({ languageCode: 'es-US' })).toString('base64'),
        isBase64Encoded: true,
      }),
    );
    expect(result.statusCode).toBe(201);
  });
});

describe('idempotency', () => {
  it('replays the identical response for a retry with the same key and request', async () => {
    const { handler, repository, clock } = setup();

    const first = await handler(makeEvent());
    clock.advance(5_000);
    const retry = await handler(makeEvent());

    expect(retry.statusCode).toBe(201);
    expect(retry.body).toBe(first.body);
    expect(repository.sessions.size).toBe(1);
  });

  it('treats JSON whitespace, key order and title padding as the same request', async () => {
    const { handler, repository } = setup();
    await handler(makeEvent({ body: '{"languageCode":"en-US","title":"Team standup"}' }));
    const retry = await handler(
      makeEvent({ body: '{ "title": "  Team standup ",\n "languageCode": "en-US" }' }),
    );
    expect(retry.statusCode).toBe(201);
    expect(repository.sessions.size).toBe(1);
  });

  it('refuses a reused key with a different request and creates nothing', async () => {
    const { handler, repository } = setup();
    await handler(makeEvent());

    const conflict = await handler(
      makeEvent({ body: JSON.stringify({ languageCode: 'en-US', title: 'Something else' }) }),
    );

    expectError(conflict, 'STATE_CONFLICT');
    expect(repository.sessions.size).toBe(1);
  });

  it('keeps keys separate per user', async () => {
    const { handler, repository } = setup();
    const alice = await handler(makeEvent({}, ALICE));
    const bob = await handler(makeEvent({}, BOB));

    expect(alice.statusCode).toBe(201);
    expect(bob.statusCode).toBe(201);
    expect(alice.body).not.toBe(bob.body);
    expect(repository.sessions.size).toBe(2);
  });

  it('requires a well-formed Idempotency-Key header', async () => {
    for (const headers of [
      {},
      null,
      { 'idempotency-key': '' },
      { 'idempotency-key': 'has spaces' },
      { 'idempotency-key': 'a'.repeat(129) },
      { 'idempotency-key': 'semi;colon' },
    ]) {
      const { handler, repository } = setup();
      expectError(await handler(makeEvent({ headers })), 'INVALID_INPUT');
      expect(repository.sessions.size).toBe(0);
    }
  });

  it('fingerprints only the normalized fields', () => {
    expect(fingerprintCreateRequest({ languageCode: 'en-US', title: 'A' })).toBe(
      fingerprintCreateRequest({ title: 'A', languageCode: 'en-US' }),
    );
    expect(fingerprintCreateRequest({ languageCode: 'en-US' })).not.toBe(
      fingerprintCreateRequest({ languageCode: 'en-US', title: 'A' }),
    );
  });
});

describe('validation', () => {
  it('rejects a missing, malformed or oversized body', async () => {
    for (const body of [
      null,
      '',
      'not json',
      '[]',
      JSON.stringify({}),
      JSON.stringify({ languageCode: 'not a language' }),
      JSON.stringify({ languageCode: 'en-US', title: '   ' }),
      JSON.stringify({ languageCode: 'en-US', title: 'x'.repeat(121) }),
      ' '.repeat(5000),
    ]) {
      const { handler, repository } = setup();
      expectError(await handler(makeEvent({ body })), 'INVALID_INPUT');
      expect(repository.sessions.size).toBe(0);
    }
  });

  it('never accepts an owner, state or ID from the client', async () => {
    for (const extra of [{ userId: BOB }, { state: 'COMPLETED' }, { sessionId: 'mine' }]) {
      const { handler, repository } = setup();
      const body = JSON.stringify({ languageCode: 'en-US', ...extra });
      expectError(await handler(makeEvent({ body })), 'INVALID_INPUT');
      expect(repository.sessions.size).toBe(0);
    }
  });

  it('rejects a well-formed language that is not on the allowed list', async () => {
    const { handler, repository } = setup();
    const result = await handler(makeEvent({ body: JSON.stringify({ languageCode: 'fr-FR' }) }));
    expectError(result, 'INVALID_INPUT');
    expect(errorEnvelopeSchema.parse(parseBody(result)).error.message).toBe(
      'The session language is not supported.',
    );
    expect(repository.sessions.size).toBe(0);
  });
});

describe('authentication and admission', () => {
  it('rejects missing claims, a missing subject, or an ID token before anything else', async () => {
    const events: ApiGatewayEvent[] = [
      makeEvent({}, null),
      makeEvent({ requestContext: { authorizer: { jwt: { claims: { token_use: 'access' } } } } }),
      makeEvent({
        requestContext: { authorizer: { jwt: { claims: { sub: ALICE, token_use: 'id' } } } },
      }),
      makeEvent({ headers: {}, body: 'not json' }, null),
    ];
    for (const event of events) {
      const { handler, repository, rateLimiter } = setup();
      expectError(await handler(event), 'UNAUTHORIZED');
      expect(repository.sessions.size).toBe(0);
      expect(rateLimiter.checked).toHaveLength(0);
    }
  });

  it('returns RATE_LIMITED without creating anything', async () => {
    const { handler, repository, rateLimiter } = setup();
    rateLimiter.decision = 'RATE_LIMITED';
    expectError(await handler(makeEvent()), 'RATE_LIMITED');
    expect(rateLimiter.checked).toEqual([ALICE]);
    expect(repository.sessions.size).toBe(0);
  });
});

describe('failures and safety', () => {
  it('returns INTERNAL_ERROR when storage fails, without leaking the error', async () => {
    const { handler, repository } = setup();
    repository.failWith = new Error('connection string password=hunter2');
    const result = await handler(makeEvent());
    expectError(result, 'INTERNAL_ERROR');
    expect(result.body).not.toContain('hunter2');
  });

  it('sends no-store on every outcome', async () => {
    const outcomes = [
      await setup().handler(makeEvent()),
      await setup().handler(makeEvent({}, null)),
      await setup().handler(makeEvent({ headers: {} })),
      await setup().handler(makeEvent({ body: 'nope' })),
    ];
    for (const result of outcomes) expect(result.headers['Cache-Control']).toBe('no-store');
  });

  it('logs only allow-listed events and codes, never titles, IDs or keys', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    const { handler, logger } = setup();

    await handler(makeEvent());
    await handler(makeEvent({ headers: {} }));

    expect(logger.events).toEqual([
      { event: 'session_created' },
      { event: 'session_create_rejected', code: 'INVALID_INPUT' },
    ]);
    const logged = JSON.stringify(logger.events);
    for (const secret of ['Team standup', 'sess_test_1', KEY, ALICE]) {
      expect(logged).not.toContain(secret);
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});
