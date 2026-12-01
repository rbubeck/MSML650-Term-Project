import { sessionIdSchema } from '@live-transcription/contracts';
import { createRoute, type CommonRouteDependencies, type RouteHandler } from '../http/handler.js';
import { readJsonBody } from '../http/request.js';
import { emptyResponse } from '../http/responses.js';
import type { SessionRepository } from '../ports.js';

export interface DeleteSessionHandlerDependencies extends CommonRouteDependencies {
  /** Only `deleteSession` is used. */
  readonly repository: Pick<SessionRepository, 'deleteSession'>;
}

/**
 * Create the handler for `DELETE /v1/sessions/{sessionId}`.
 *
 * The repository marks the session as deleting first, so every route returns 404
 * for it immediately, then removes the session and its segments. Success is
 * `204 No Content`. A missing, foreign or already deleted session is `404`.
 * A request body is not allowed.
 */
export function createDeleteSessionHandler(deps: DeleteSessionHandlerDependencies): RouteHandler {
  const { repository } = deps;

  return createRoute(
    deps,
    'session_change_rejected',
    async (event, { identity, reject, admit, logger }) => {
      const sessionId = sessionIdSchema.safeParse(event.pathParameters?.['sessionId']);
      if (!sessionId.success) return reject('INVALID_INPUT');

      // Any body at all is invalid for DELETE; the size bound only stops parsing work.
      const body = readJsonBody(event, 1024);
      if (!body.ok || body.value !== undefined) return reject('INVALID_INPUT');

      const refused = await admit();
      if (refused !== null) return refused;

      const result = await repository.deleteSession(identity.ownerId, sessionId.data);
      if (result.status === 'NOT_FOUND') return reject('NOT_FOUND');

      logger.log('session_deleted');
      return emptyResponse(204);
    },
  );
}
