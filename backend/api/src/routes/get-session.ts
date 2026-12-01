import {
  getSessionQuerySchema,
  sessionDetailSchema,
  sessionIdSchema,
} from '@live-transcription/contracts';
import {
  createRoute,
  queryParameters,
  type CommonRouteDependencies,
  type RouteHandler,
} from '../http/handler.js';
import { jsonResponse } from '../http/responses.js';
import type { SessionRepository } from '../ports.js';

export interface GetSessionHandlerDependencies extends CommonRouteDependencies {
  /** Only `getSession` and `listSegments` are used. */
  readonly repository: Pick<SessionRepository, 'getSession' | 'listSegments'>;
}

/**
 * Create the handler for `GET /v1/sessions/{sessionId}`: the session plus one
 * bounded page of its acknowledged final segments, ordered by epoch, start time
 * and result ID, each with `client-uploaded` provenance.
 *
 * Query: `limit` (default 100, max 200) and an opaque `cursor` for the segment
 * page. A missing session and another user's session give the same 404.
 *
 * The session and its segments are read in two calls, not one snapshot. If the
 * session is deleted in between, the result is a safe 404.
 */
export function createGetSessionHandler(deps: GetSessionHandlerDependencies): RouteHandler {
  const { repository } = deps;

  return createRoute(
    deps,
    'session_read_rejected',
    async (event, { identity, reject, admit, logger }) => {
      const sessionId = sessionIdSchema.safeParse(event.pathParameters?.['sessionId']);
      if (!sessionId.success) return reject('INVALID_INPUT');
      const query = getSessionQuerySchema.safeParse(queryParameters(event));
      if (!query.success) return reject('INVALID_INPUT');

      const refused = await admit();
      if (refused !== null) return refused;

      const lookup = await repository.getSession(identity.ownerId, sessionId.data);
      if (lookup.status === 'NOT_FOUND') return reject('NOT_FOUND');

      const segments = await repository.listSegments(identity.ownerId, sessionId.data, {
        limit: query.data.limit,
        ...(query.data.cursor === undefined ? {} : { cursor: query.data.cursor }),
      });
      if (segments.status === 'NOT_FOUND') return reject('NOT_FOUND');
      if (segments.status === 'INVALID_CURSOR') return reject('INVALID_INPUT');

      const response = sessionDetailSchema.safeParse({
        ...lookup.session,
        segments: segments.page,
      });
      if (!response.success) return reject('INTERNAL_ERROR');

      logger.log('session_read');
      return jsonResponse(200, response.data);
    },
  );
}
