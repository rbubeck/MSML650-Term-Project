import {
  renameSessionRequestSchema,
  sessionIdSchema,
  sessionSchema,
} from '@live-transcription/contracts';
import { createRoute, type CommonRouteDependencies, type RouteHandler } from '../http/handler.js';
import { readJsonBody } from '../http/request.js';
import { jsonResponse } from '../http/responses.js';
import type { Clock, SessionRepository } from '../ports.js';
import { toIsoSeconds } from '../time.js';

/** The body is `{ "title": "..." }` with a title of at most 120 characters. */
const MAX_BODY_CHARACTERS = 4096;

export interface RenameSessionHandlerDependencies extends CommonRouteDependencies {
  /** Only `renameSession` is used. */
  readonly repository: Pick<SessionRepository, 'renameSession'>;
  readonly clock: Clock;
}

/**
 * Create the handler for `PATCH /v1/sessions/{sessionId}`: rename an owned session.
 *
 * Only the title can change; the strict schema rejects any other field. Allowed
 * in every readable state, including `COMPLETED`. Naturally idempotent, so no
 * `Idempotency-Key` is needed. Returns the updated session.
 */
export function createRenameSessionHandler(deps: RenameSessionHandlerDependencies): RouteHandler {
  const { repository, clock } = deps;

  return createRoute(
    deps,
    'session_change_rejected',
    async (event, { identity, reject, admit, logger }) => {
      const sessionId = sessionIdSchema.safeParse(event.pathParameters?.['sessionId']);
      if (!sessionId.success) return reject('INVALID_INPUT');

      const body = readJsonBody(event, MAX_BODY_CHARACTERS);
      if (!body.ok || body.value === undefined) return reject('INVALID_INPUT');
      const request = renameSessionRequestSchema.safeParse(body.value);
      if (!request.success) return reject('INVALID_INPUT');

      const refused = await admit();
      if (refused !== null) return refused;

      const result = await repository.renameSession(
        identity.ownerId,
        sessionId.data,
        request.data.title,
        toIsoSeconds(clock.now()),
      );
      if (result.status === 'NOT_FOUND') return reject('NOT_FOUND');

      const response = sessionSchema.safeParse(result.session);
      if (!response.success) return reject('INTERNAL_ERROR');

      logger.log('session_renamed');
      return jsonResponse(200, response.data);
    },
  );
}
