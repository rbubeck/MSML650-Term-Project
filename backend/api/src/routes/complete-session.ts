import {
  completeSessionRequestSchema,
  completeSessionResponseSchema,
  sessionIdSchema,
} from '@live-transcription/contracts';
import { createRoute, type CommonRouteDependencies, type RouteHandler } from '../http/handler.js';
import { readJsonBody } from '../http/request.js';
import { jsonResponse } from '../http/responses.js';
import type { Clock, SessionRepository } from '../ports.js';
import { toIsoSeconds } from '../time.js';

/** The body is absent or `{}`; anything large is invalid. */
const MAX_BODY_CHARACTERS = 1024;

export interface CompleteSessionHandlerDependencies extends CommonRouteDependencies {
  /** Only `completeSession` is used. */
  readonly repository: Pick<SessionRepository, 'completeSession'>;
  readonly clock: Clock;
}

/**
 * Create the handler for `POST /v1/sessions/{sessionId}/complete`.
 *
 * The browser calls it after stopping the stream and settling the uploads of the
 * finals it observed. The session becomes `COMPLETED`; afterwards stream-URL and
 * segment requests return `409`. Completion covers acknowledged uploads only: the
 * server never sees provider output, so it cannot prove every final was uploaded.
 *
 * Idempotent: repeating it returns the same session with the original
 * `completedAt`. Allowed from `CREATED` (an empty session) or `STREAMING`;
 * a `FAILED` session returns `409 STATE_CONFLICT`.
 */
export function createCompleteSessionHandler(
  deps: CompleteSessionHandlerDependencies,
): RouteHandler {
  const { repository, clock } = deps;

  return createRoute(
    deps,
    'session_change_rejected',
    async (event, { identity, reject, admit, logger }) => {
      const sessionId = sessionIdSchema.safeParse(event.pathParameters?.['sessionId']);
      if (!sessionId.success) return reject('INVALID_INPUT');

      const body = readJsonBody(event, MAX_BODY_CHARACTERS);
      if (!body.ok) return reject('INVALID_INPUT');
      if (!completeSessionRequestSchema.safeParse(body.value ?? {}).success) {
        return reject('INVALID_INPUT');
      }

      const refused = await admit();
      if (refused !== null) return refused;

      const result = await repository.completeSession(
        identity.ownerId,
        sessionId.data,
        toIsoSeconds(clock.now()),
      );
      if (result.status === 'NOT_FOUND') return reject('NOT_FOUND');
      if (result.status === 'STATE_CONFLICT') return reject('STATE_CONFLICT');

      const response = completeSessionResponseSchema.safeParse(result.session);
      if (!response.success) return reject('INTERNAL_ERROR');

      logger.log('session_completed');
      return jsonResponse(200, response.data);
    },
  );
}
