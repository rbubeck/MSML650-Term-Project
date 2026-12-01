import { listSessionsQuerySchema, sessionPageSchema } from '@live-transcription/contracts';
import {
  createRoute,
  queryParameters,
  type CommonRouteDependencies,
  type RouteHandler,
} from '../http/handler.js';
import { jsonResponse } from '../http/responses.js';
import type { SessionRepository } from '../ports.js';

export interface ListSessionsHandlerDependencies extends CommonRouteDependencies {
  /** Only `listSessions` is used. */
  readonly repository: Pick<SessionRepository, 'listSessions'>;
}

/**
 * Create the handler for `GET /v1/sessions`: the caller's own sessions, newest
 * first, one bounded page at a time.
 *
 * Query: `limit` (default 20, max 50) and an opaque `cursor` from a previous
 * page. Unknown parameters and malformed or foreign cursors are `INVALID_INPUT`.
 * Other users' sessions and sessions being deleted never appear.
 */
export function createListSessionsHandler(deps: ListSessionsHandlerDependencies): RouteHandler {
  const { repository } = deps;

  return createRoute(
    deps,
    'session_read_rejected',
    async (event, { identity, reject, admit, logger }) => {
      const query = listSessionsQuerySchema.safeParse(queryParameters(event));
      if (!query.success) return reject('INVALID_INPUT');

      const refused = await admit();
      if (refused !== null) return refused;

      const result = await repository.listSessions(identity.ownerId, {
        limit: query.data.limit,
        ...(query.data.cursor === undefined ? {} : { cursor: query.data.cursor }),
      });
      if (result.status === 'INVALID_CURSOR') return reject('INVALID_INPUT');

      const response = sessionPageSchema.safeParse(result.page);
      if (!response.success) return reject('INTERNAL_ERROR');

      logger.log('sessions_listed');
      return jsonResponse(200, response.data);
    },
  );
}
