import { uploadSegmentsResponseSchema, type FinalSegment } from '@live-transcription/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { ApiGatewayEvent, ApiGatewayResult } from '../http/events.js';
import {
  FakeRateLimiter,
  FakeSessionRepository,
  FixedClock,
  RecordingLogger,
} from '../testing/fakes.js';
import { ALICE, BOB, authed, expectError, parseBody, seedSession } from '../testing/read-routes.js';
import { createSaveSegmentsHandler } from './save-segments.js';

const SESSION = 'sess_live';
const KEY = 'upload-7f1c2a';

function final(overrides: Partial<FinalSegment> = {}): FinalSegment {
  return {
    streamEpoch: 1,
    resultId: 'r-1',
    startMs: 0,
    endMs: 900,
    text: 'hello there',
    ...overrides,
  };
}

function upload(
  segments: readonly unknown[],
  overrides: Partial<ApiGatewayEvent> = {},
  sub: string | null = ALICE,
): ApiGatewayEvent {
  return authed(
    {
      pathParameters: { sessionId: SESSION },
      headers: { 'idempotency-key': KEY },
      body: JSON.stringify({ segments }),
      ...overrides,
    },
    sub,
  );
}

/** A session that has started streaming (epoch 1), as after the first stream-URL request. */
async function setup(options: { readonly streaming?: boolean } = {}) {
  const repository = new FakeSessionRepository();
  const logger = new RecordingLogger();
  const rateLimiter = new FakeRateLimiter();
  const clock = new FixedClock(new Date('2026-12-01T12:00:00Z'));
  await seedSession(repository, ALICE, SESSION);
  if (options.streaming ?? true) await repository.allocateStreamEpoch(ALICE, SESSION);
  const handler = createSaveSegmentsHandler({ repository, clock, logger, rateLimiter });
  return { handler, repository, logger, rateLimiter };
}

function results(result: ApiGatewayResult) {
  return uploadSegmentsResponseSchema.parse(parseBody(result)).results;
}

async function storedText(repository: FakeSessionRepository): Promise<string[]> {
  const page = await repository.listSegments(ALICE, SESSION, { limit: 100 });
  return page.status === 'PAGE' ? page.page.items.map((s) => s.text) : [];
}

describe('saving finals', () => {
  it('acknowledges a new final as SAVED and stores it durably', async () => {
    const { handler, repository } = await setup();

    const result = await handler(upload([final()]));

    expect(result.statusCode).toBe(200);
    expect(result.headers['Cache-Control']).toBe('no-store');
    expect(results(result)).toEqual([{ streamEpoch: 1, resultId: 'r-1', status: 'SAVED' }]);
    expect(await storedText(repository)).toEqual(['hello there']);
  });

  it('treats an identical retry as DUPLICATE and stores nothing twice', async () => {
    const { handler, repository } = await setup();
    await handler(upload([final()]));

    const retry = await handler(upload([final()]));

    expect(results(retry)).toEqual([{ streamEpoch: 1, resultId: 'r-1', status: 'DUPLICATE' }]);
    expect(await storedText(repository)).toEqual(['hello there']);
  });

  it('returns one result per final, in input order, for a mixed batch', async () => {
    const { handler } = await setup();
    await handler(upload([final()]));

    const result = await handler(
      upload([
        final({ resultId: 'r-2', startMs: 1000, endMs: 1500, text: 'new words' }),
        final(),
        final({ resultId: 'r-3', streamEpoch: 7 }),
      ]),
    );

    expect(result.statusCode).toBe(200);
    expect(results(result)).toEqual([
      { streamEpoch: 1, resultId: 'r-2', status: 'SAVED' },
      { streamEpoch: 1, resultId: 'r-1', status: 'DUPLICATE' },
      { streamEpoch: 7, resultId: 'r-3', status: 'REJECTED', reason: 'EPOCH_NOT_ISSUED' },
    ]);
  });

  it('never overwrites stored text on a conflicting reuse', async () => {
    const { handler, repository } = await setup();
    await handler(upload([final()]));

    const conflict = await handler(upload([final({ text: 'tampered' })]));

    expect(results(conflict)).toEqual([
      { streamEpoch: 1, resultId: 'r-1', status: 'REJECTED', reason: 'IDENTITY_CONFLICT' },
    ]);
    expect(await storedText(repository)).toEqual(['hello there']);
  });

  it('still accepts late finals from an earlier stream after a reconnect', async () => {
    const { handler, repository } = await setup();
    await repository.allocateStreamEpoch(ALICE, SESSION); // reconnect: now epoch 2

    const late = await handler(upload([final({ streamEpoch: 1, resultId: 'late' })]));

    expect(results(late)).toEqual([{ streamEpoch: 1, resultId: 'late', status: 'SAVED' }]);
  });
});

describe('session state and ownership', () => {
  it('refuses a session that has not started streaming', async () => {
    const { handler } = await setup({ streaming: false });
    expectError(await handler(upload([final()])), 'STATE_CONFLICT');
  });

  it('refuses a completed session', async () => {
    const { handler, repository } = await setup();
    await repository.completeSession(ALICE, SESSION, '2026-12-01T12:30:00Z');
    expectError(await handler(upload([final()])), 'STATE_CONFLICT');
    expect(await storedText(repository)).toEqual([]);
  });

  it('gives another user the same 404 as a missing session and stores nothing', async () => {
    const { handler, repository } = await setup();

    const foreign = await handler(upload([final()], {}, BOB));
    const missing = await handler(
      upload([final()], { pathParameters: { sessionId: 'sess_nope' } }, BOB),
    );

    expectError(foreign, 'NOT_FOUND');
    expect(foreign).toEqual(missing);
    expect(await storedText(repository)).toEqual([]);
  });

  it('returns 404 for a deleted session', async () => {
    const { handler, repository } = await setup();
    await repository.deleteSession(ALICE, SESSION);
    expectError(await handler(upload([final()])), 'NOT_FOUND');
  });
});

describe('validation', () => {
  it('requires a well-formed Idempotency-Key header', async () => {
    for (const headers of [{}, null, { 'idempotency-key': '' }, { 'idempotency-key': 'bad key' }]) {
      const { handler, repository } = await setup();
      expectError(await handler(upload([final()], { headers })), 'INVALID_INPUT');
      expect(await storedText(repository)).toEqual([]);
    }
  });

  it.each([
    ['an empty batch', { segments: [] }],
    [
      'a batch over 25',
      { segments: Array.from({ length: 26 }, (_, i) => final({ resultId: `r-${i}` })) },
    ],
    ['a repeated identity', { segments: [final(), final({ text: 'again' })] }],
    ['blank text', { segments: [final({ text: '   ' })] }],
    ['oversized text', { segments: [final({ text: 'x'.repeat(2001) })] }],
    ['endMs before startMs', { segments: [final({ startMs: 500, endMs: 100 })] }],
    ['epoch 0', { segments: [final({ streamEpoch: 0 })] }],
    ['a client userId', { segments: [{ ...final(), userId: BOB }] }],
    ['a client sessionId', { segments: [{ ...final(), sessionId: 'other' }] }],
    ['an extra top-level field', { segments: [final()], userId: BOB }],
  ])('rejects %s', async (_label, payload) => {
    const { handler, repository } = await setup();
    expectError(await handler(upload([], { body: JSON.stringify(payload) })), 'INVALID_INPUT');
    expect(await storedText(repository)).toEqual([]);
  });

  it('rejects a missing, non-JSON or oversized body', async () => {
    for (const body of [null, '', 'not json', 'x'.repeat(70 * 1024)]) {
      const { handler } = await setup();
      expectError(await handler(upload([], { body })), 'INVALID_INPUT');
    }
  });

  it('rejects a missing or malformed session ID', async () => {
    for (const pathParameters of [{}, { sessionId: '' }, { sessionId: 'x'.repeat(129) }]) {
      const { handler } = await setup();
      expectError(await handler(upload([final()], { pathParameters })), 'INVALID_INPUT');
    }
  });
});

describe('authentication, admission and failures', () => {
  it('rejects missing claims or an ID token before reading the body', async () => {
    for (const sub of [null]) {
      const { handler, rateLimiter } = await setup();
      expectError(await handler(upload([final()], {}, sub)), 'UNAUTHORIZED');
      expect(rateLimiter.checked).toHaveLength(0);
    }
    const { handler } = await setup();
    const idToken = upload([final()], {
      requestContext: { authorizer: { jwt: { claims: { sub: ALICE, token_use: 'id' } } } },
    });
    expectError(await handler(idToken), 'UNAUTHORIZED');
  });

  it('returns RATE_LIMITED without saving', async () => {
    const { handler, repository, rateLimiter } = await setup();
    rateLimiter.decision = 'RATE_LIMITED';
    expectError(await handler(upload([final()])), 'RATE_LIMITED');
    expect(await storedText(repository)).toEqual([]);
  });

  it('returns INTERNAL_ERROR on a storage failure without leaking it', async () => {
    const { handler, repository } = await setup();
    repository.failWith = new Error('write failed for "hello there" password=hunter2');
    const result = await handler(upload([final()]));
    expectError(result, 'INTERNAL_ERROR');
    expect(result.body).not.toContain('hunter2');
    expect(result.body).not.toContain('hello there');
  });

  it('never logs transcript text, IDs or the idempotency key', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    const { handler, logger } = await setup();

    await handler(upload([final({ text: 'my bank PIN is 1234' })]));
    await handler(upload([final()], {}, BOB));

    expect(logger.events).toEqual([
      { event: 'segments_saved' },
      { event: 'segments_rejected', code: 'NOT_FOUND' },
    ]);
    const logged = JSON.stringify(logger.events);
    for (const secret of ['PIN', '1234', SESSION, KEY, ALICE, BOB, 'r-1']) {
      expect(logged).not.toContain(secret);
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});
