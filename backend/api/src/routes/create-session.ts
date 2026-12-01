import { createHash } from 'node:crypto';
import {
  createSessionRequestSchema,
  sessionSchema,
  type CreateSessionRequest,
} from '@live-transcription/contracts';
import { createRoute, type CommonRouteDependencies, type RouteHandler } from '../http/handler.js';
import { readHeader, readJsonBody } from '../http/request.js';
import { jsonResponse } from '../http/responses.js';
import type { Clock, IdGenerator, SessionRepository } from '../ports.js';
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

export interface CreateSessionHandlerDependencies extends CommonRouteDependencies {
  /** Only `createSession` is used. */
  readonly repository: Pick<SessionRepository, 'createSession'>;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /** Languages a session may be created in; the same list the signer enforces. */
  readonly allowedLanguageCodes: ReadonlySet<string>;
}

export type CreateSessionHandler = RouteHandler;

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

  return createRoute(
    deps,
    'session_create_rejected',
    async (event, { identity, reject, admit, logger }) => {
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

      const refused = await admit();
      if (refused !== null) return refused;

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
    },
  );
}
