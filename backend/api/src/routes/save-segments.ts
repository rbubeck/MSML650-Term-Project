import {
  sessionIdSchema,
  uploadSegmentsRequestSchema,
  uploadSegmentsResponseSchema,
} from '@live-transcription/contracts';
import { createRoute, type CommonRouteDependencies, type RouteHandler } from '../http/handler.js';
import { readIdempotencyKey, readJsonBody } from '../http/request.js';
import { jsonResponse } from '../http/responses.js';
import type { Clock, SessionRepository } from '../ports.js';
import { toIsoSeconds } from '../time.js';

/** 25 finals of up to 2,000 characters each, plus JSON overhead. Checked before parsing. */
const MAX_BODY_CHARACTERS = 64 * 1024;

export interface SaveSegmentsHandlerDependencies extends CommonRouteDependencies {
  /** Only `saveSegments` is used. */
  readonly repository: Pick<SessionRepository, 'saveSegments'>;
  readonly clock: Clock;
}

/**
 * Create the handler for `POST /v1/sessions/{sessionId}/segments`: durably save
 * final results the browser observed, and acknowledge each one.
 *
 * - The response is sent only after the repository confirms the writes, so a
 *   `SAVED` or `DUPLICATE` result means the text is durable.
 * - One result per segment, in input order: `SAVED`, `DUPLICATE` (identical retry)
 *   or `REJECTED` (`EPOCH_NOT_ISSUED` or `IDENTITY_CONFLICT`). Stored text is never
 *   overwritten. A batch with some rejections is still `200`.
 * - Whole-request failures: `404` for a missing, foreign or deleted session,
 *   `409 STATE_CONFLICT` when the session is not `STREAMING`.
 * - `Idempotency-Key` is required by the contract but not stored: each segment's
 *   identity (`streamEpoch`, `resultId`) already makes retries safe.
 *
 * Transcript text is untrusted, client-supplied content and is never logged.
 */
export function createSaveSegmentsHandler(deps: SaveSegmentsHandlerDependencies): RouteHandler {
  const { repository, clock } = deps;

  return createRoute(
    deps,
    'segments_rejected',
    async (event, { identity, reject, admit, logger }) => {
      const sessionId = sessionIdSchema.safeParse(event.pathParameters?.['sessionId']);
      if (!sessionId.success) return reject('INVALID_INPUT');
      if (readIdempotencyKey(event) === undefined) {
        return reject('INVALID_INPUT', 'A valid Idempotency-Key header is required.');
      }

      const body = readJsonBody(event, MAX_BODY_CHARACTERS);
      if (!body.ok || body.value === undefined) return reject('INVALID_INPUT');
      const request = uploadSegmentsRequestSchema.safeParse(body.value);
      if (!request.success) return reject('INVALID_INPUT');

      const refused = await admit();
      if (refused !== null) return refused;

      const result = await repository.saveSegments(
        identity.ownerId,
        sessionId.data,
        request.data.segments,
        toIsoSeconds(clock.now()),
      );
      if (result.status === 'NOT_FOUND') return reject('NOT_FOUND');
      if (result.status === 'STATE_CONFLICT') return reject('STATE_CONFLICT');

      const response = uploadSegmentsResponseSchema.safeParse({ results: result.results });
      if (!response.success) return reject('INTERNAL_ERROR');

      logger.log('segments_saved');
      return jsonResponse(200, response.data);
    },
  );
}
