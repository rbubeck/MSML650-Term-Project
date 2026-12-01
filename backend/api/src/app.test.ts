import { describe, expect, it } from 'vitest';
import { loadAppConfig } from './app-config.js';
import { createProductionApp, createRepository } from './app-lambda.js';
import { ROUTE_KEYS, createApp, createRoutes } from './app.js';
import type { ApiGatewayEvent } from './http/events.js';
import { createJsonLogger } from './logging.js';
import {
  FakeSessionRepository,
  FakeSigner,
  FixedClock,
  RecordingLogger,
  SequentialIdGenerator,
} from './testing/fakes.js';
import { ALICE, BOB, authed, expectError, parseBody } from './testing/read-routes.js';

const ENV = { AWS_REGION: 'us-east-1', ALLOWED_LANGUAGE_CODES: 'en-US,es-US' };

function setup() {
  const repository = new FakeSessionRepository();
  const logger = new RecordingLogger();
  const app = createApp({
    config: loadAppConfig(ENV),
    repository,
    signer: new FakeSigner(),
    clock: new FixedClock(new Date('2026-12-01T16:00:00Z')),
    ids: new SequentialIdGenerator(),
    logger,
  });
  return { app, repository, logger };
}

function call(routeKey: string, overrides: Partial<ApiGatewayEvent> = {}, sub = ALICE) {
  return authed({ routeKey, ...overrides }, sub);
}

describe('routing', () => {
  it('builds a handler for every route key', () => {
    const routes = createRoutes({
      config: loadAppConfig(ENV),
      repository: new FakeSessionRepository(),
      signer: new FakeSigner(),
      clock: new FixedClock(new Date()),
      ids: new SequentialIdGenerator(),
      logger: new RecordingLogger(),
    });
    expect(Object.keys(routes).sort()).toEqual([...ROUTE_KEYS].sort());
  });

  it.each([[undefined], ['GET /v2/sessions'], ['toString'], ['__proto__'], ['GET /v1/sessions/']])(
    'returns a safe 404 for the unknown route %s',
    async (routeKey) => {
      const { app, logger } = setup();
      const result = await app(authed(routeKey === undefined ? {} : { routeKey }));
      expectError(result, 'NOT_FOUND');
      expect(logger.events).toEqual([{ event: 'route_not_found', code: 'NOT_FOUND' }]);
    },
  );

  it('runs a whole session lifecycle through the router', async () => {
    const { app } = setup();

    const created = await app(
      call('POST /v1/sessions', {
        headers: { 'idempotency-key': 'create-1' },
        body: JSON.stringify({ languageCode: 'en-US', title: 'Lecture' }),
      }),
    );
    expect(created.statusCode).toBe(201);
    const { sessionId } = parseBody(created) as { sessionId: string };
    const at = { pathParameters: { sessionId } };

    const stream = await app(call('POST /v1/sessions/{sessionId}/stream-url', at));
    expect(stream.statusCode).toBe(200);

    const saved = await app(
      call('POST /v1/sessions/{sessionId}/segments', {
        ...at,
        headers: { 'idempotency-key': 'up-1' },
        body: JSON.stringify({
          segments: [{ streamEpoch: 1, resultId: 'r-1', startMs: 0, endMs: 500, text: 'hi' }],
        }),
      }),
    );
    expect(saved.statusCode).toBe(200);

    const renamed = await app(
      call('PATCH /v1/sessions/{sessionId}', { ...at, body: '{"title":"Week 10"}' }),
    );
    expect(renamed.statusCode).toBe(200);

    expect((await app(call('POST /v1/sessions/{sessionId}/complete', at))).statusCode).toBe(200);

    const detail = await app(call('GET /v1/sessions/{sessionId}', at));
    expect(parseBody(detail)).toMatchObject({
      title: 'Week 10',
      state: 'COMPLETED',
      segments: { items: [{ text: 'hi' }] },
    });

    const list = await app(call('GET /v1/sessions'));
    expect((parseBody(list) as { items: unknown[] }).items).toHaveLength(1);

    // Another user sees nothing of it.
    expectError(await app(call('GET /v1/sessions/{sessionId}', at, BOB)), 'NOT_FOUND');

    expect((await app(call('DELETE /v1/sessions/{sessionId}', at))).statusCode).toBe(204);
    expectError(await app(call('GET /v1/sessions/{sessionId}', at)), 'NOT_FOUND');
  });
});

describe('configuration', () => {
  it('reads region, languages and expiry', () => {
    const config = loadAppConfig({ ...ENV, STREAM_URL_EXPIRY_SECONDS: '120' });
    expect(config.streamUrl.region).toBe('us-east-1');
    expect([...config.streamUrl.allowedLanguageCodes]).toEqual(['en-US', 'es-US']);
    expect(config.streamUrl.expirySeconds).toBe(120);
  });

  it('defaults the expiry to 60 seconds', () => {
    expect(loadAppConfig(ENV).streamUrl.expirySeconds).toBe(60);
  });

  it.each([
    ['missing region', { ALLOWED_LANGUAGE_CODES: 'en-US' }],
    ['missing languages', { AWS_REGION: 'us-east-1' }],
    ['an empty language entry', { ...ENV, ALLOWED_LANGUAGE_CODES: 'en-US,,es-US' }],
    ['a bad language', { ...ENV, ALLOWED_LANGUAGE_CODES: 'secret-lang-value!!' }],
    ['a bad region', { ...ENV, AWS_REGION: 'secret-region-value' }],
    ['a non-numeric expiry', { ...ENV, STREAM_URL_EXPIRY_SECONDS: 'secret-expiry' }],
    ['an expiry over the maximum', { ...ENV, STREAM_URL_EXPIRY_SECONDS: '9999' }],
  ])('fails on %s without echoing the value', (_label, env) => {
    let message = '';
    try {
      loadAppConfig(env);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/^Invalid API configuration/);
    expect(message).not.toContain('secret');
  });
});

describe('production entry point', () => {
  it('refuses to start without a durable repository', () => {
    expect(() => createRepository(ENV)).toThrow('No durable session repository');
    expect(() => createProductionApp(ENV)).toThrow('No durable session repository');
  });
});

describe('JSON logger', () => {
  it('writes only the event name and code', () => {
    const lines: string[] = [];
    const logger = createJsonLogger((line) => lines.push(line));
    logger.log('session_created');
    logger.log('segments_rejected', { code: 'NOT_FOUND' });
    // Extra fields smuggled past the type system are dropped.
    logger.log('session_read', { code: 'INVALID_INPUT', text: 'secret' } as never);
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      { event: 'session_created' },
      { event: 'segments_rejected', code: 'NOT_FOUND' },
      { event: 'session_read', code: 'INVALID_INPUT' },
    ]);
  });
});
