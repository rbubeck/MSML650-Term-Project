import { createHash } from 'node:crypto';
import {
  createSessionRequestSchema,
  sessionSchema,
  type CreateSessionRequest,
  type ErrorCode,
} from '@live-transcription/contracts';
import type { ApiGatewayEvent, ApiGatewayResult } from '../http/events.js';
import { identityFromEvent } from '../http/identity.js';
import { readHeader, readJsonBody } from '../http/request.js';
import { errorResponse, jsonResponse } from '../http/responses.js';
import type {
  Clock,
  IdGenerator,
  Identity,
  Logger,
  RateLimiter,
  SessionRepository,
} from '../ports.js';
import { toIsoSeconds } from '../time.js';

/** Title used when the client does not supply one. The user can rename later. */
export const DEFAULT_SESSION_TITLE = 'Untitled session';

/** The create body is small: a language code and an optional title. */
const MAX_BODY_CHARACTERS = 4096;

/**
 * `Idempotency-Key` format: 1–128 characters from a safe set. A UUID fits.
 * Bounded and restricted so the key is safe to store and compare.
 */
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export interface CreateSessionHandlerDependencies {
  /** Only `createSession` is used. */
  readonly repository: Pick<SessionRepository, 'createSession'>;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /** Languages a session may be created in; the same list the signer enforces. */
  readonly allowedLanguageCodes: ReadonlySet<string>;
  /** Defaults to allowing every request: real limits are undecided. */
  readonly rateLimiter?: RateLimiter;
  /** Defaults to a logger that records nothing. */
  readonly logger?: Logger;
  /** Defaults to reading the validated JWT claims from the API Gateway event. */
  readonly resolveIdentity?: (event: ApiGatewayEvent) => Identity | null;
}

export type CreateSessionHandler = (event: ApiGatewayEvent) => Promise<ApiGatewayResult>;

const allowAll: RateLimiter = { check: () => Promise.resolve('ALLOW') };
const silentLogger: Logger = { log: () => undefined };

/**
 * Hash of the normalized request, stored with the idempotency key. Normalizing
 * first (validated fields only, title already trimmed by the schema, fixed key
 * order) means harmless differences such as JSON whitespace or key order are
 * treated as the same request.
 */
export function fingerprintCreateRequest(request: CreateSessionRequest): string {
  const normalized = JSON.stringify({
    languageCode: request.languageCode,
    title: request.title ?? null,
  });
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/**
 * Create the handler for `POST /v1/sessions`.
 *
 * Order: authenticate, require a well-formed `Idempotency-Key`, validate the body
 * and language, admit, then one idempotent repository call. A retry with the same
 * key and request returns the original session; the same key with a different
 * request is refused and creates nothing. The owner comes only from the token.
 */
export function createCreateSessionHandler(
  deps: CreateSessionHandlerDependencies,
): CreateSessionHandler {
  const { repository, clock, ids, allowedLanguageCodes } = deps;
  const rateLimiter = deps.rateLimiter ?? allowAll;
  const logger = deps.logger ?? silentLogger;
  const resolveIdentity = deps.resolveIdentity ?? identityFromEvent;

  function reject(code: ErrorCode, message?: string): ApiGatewayResult {
    logger.log('session_create_rejected', { code });
    return errorResponse(code, message);
  }

  return async (event) => {
    try {
      const identity = resolveIdentity(event);
      if (identity === null) return reject('UNAUTHORIZED');

      const idempotencyKey = readHeader(event, 'Idempotency-Key');
      if (idempotencyKey === undefined || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
        return reject('INVALID_INPUT', 'A valid Idempotency-Key header is required.');
      }

      const body = readJsonBody(event, MAX_BODY_CHARACTERS);
      if (!body.ok || body.value === undefined) return reject('INVALID_INPUT');
      const request = createSessionRequestSchema.safeParse(body.value);
      if (!request.success) return reject('INVALID_INPUT');
      if (!allowedLanguageCodes.has(request.data.languageCode)) {
        return reject('INVALID_INPUT', 'The session language is not supported.');
      }

      const admission = await rateLimiter.check(identity.ownerId);
      if (admission !== 'ALLOW') return reject(admission);

      const result = await repository.createSession(
        identity.ownerId,
        {
          sessionId: ids.newSessionId(),
          title: request.data.title ?? DEFAULT_SESSION_TITLE,
          languageCode: request.data.languageCode,
          now: toIsoSeconds(clock.now()),
        },
        { key: idempotencyKey, fingerprint: fingerprintCreateRequest(request.data) },
      );

      if (result.status === 'IDEMPOTENCY_CONFLICT') {
        return reject(
          'STATE_CONFLICT',
          'This Idempotency-Key was already used with a different request.',
        );
      }

      // CREATED and REPLAYED return the same status and body, so a retry looks
      // exactly like the first success.
      const response = sessionSchema.safeParse(result.session);
      if (!response.success) return reject('INTERNAL_ERROR');

      logger.log('session_created');
      return jsonResponse(201, response.data);
    } catch {
      return reject('INTERNAL_ERROR');
    }
  };
}
