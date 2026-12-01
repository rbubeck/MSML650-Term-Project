import {
  errorEnvelopeSchema,
  type ErrorCode,
  type FinalSegment,
} from '@live-transcription/contracts';
import { expect } from 'vitest';
import type { ApiGatewayEvent, ApiGatewayResult } from '../http/events.js';
import { ERROR_STATUS } from '../http/responses.js';
import type { FakeSessionRepository } from './fakes.js';

/** Shared helpers for the read-route tests. Test support only. */

export const ALICE = 'user-alice';
export const BOB = 'user-bob';

export function authed(
  overrides: Partial<ApiGatewayEvent> = {},
  sub: string | null = ALICE,
): ApiGatewayEvent {
  return {
    requestContext:
      sub === null ? {} : { authorizer: { jwt: { claims: { sub, token_use: 'access' } } } },
    ...overrides,
  };
}

export function parseBody(result: ApiGatewayResult): unknown {
  return JSON.parse(result.body) as unknown;
}

export function expectError(result: ApiGatewayResult, code: ErrorCode): void {
  expect(result.statusCode).toBe(ERROR_STATUS[code]);
  expect(errorEnvelopeSchema.parse(parseBody(result)).error.code).toBe(code);
}

let seconds = 0;
function nextTime(): string {
  seconds += 1;
  return new Date(Date.UTC(2026, 11, 1, 9, 0, seconds)).toISOString().replace('.000', '');
}

/** Creates a session through the repository, as the create route would. */
export async function seedSession(
  repository: FakeSessionRepository,
  ownerId: string,
  sessionId: string,
  title = `Title of ${sessionId}`,
): Promise<void> {
  const result = await repository.createSession(
    ownerId,
    { sessionId, title, languageCode: 'en-US', now: nextTime() },
    { key: `key-${sessionId}`, fingerprint: 'fp' },
  );
  if (result.status !== 'CREATED') throw new Error('seed failed');
}

/** Opens a stream and saves finals, as a live recording would. */
export async function seedTranscript(
  repository: FakeSessionRepository,
  ownerId: string,
  sessionId: string,
  segments: readonly FinalSegment[],
): Promise<void> {
  await repository.allocateStreamEpoch(ownerId, sessionId);
  await repository.saveSegments(ownerId, sessionId, segments, nextTime());
}
