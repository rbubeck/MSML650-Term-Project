import type { AppConfig } from './app-config.js';
import type { RouteHandler } from './http/handler.js';
import { errorResponse } from './http/responses.js';
import type {
  Clock,
  IdGenerator,
  Logger,
  RateLimiter,
  SessionRepository,
  TranscribeUrlSigner,
} from './ports.js';
import { createCompleteSessionHandler } from './routes/complete-session.js';
import { createCreateSessionHandler } from './routes/create-session.js';
import { createDeleteSessionHandler } from './routes/delete-session.js';
import { createGetSessionHandler } from './routes/get-session.js';
import { createListSessionsHandler } from './routes/list-sessions.js';
import { createRenameSessionHandler } from './routes/rename-session.js';
import { createSaveSegmentsHandler } from './routes/save-segments.js';
import { createStreamUrlHandler } from './routes/stream-url.js';

/** Everything the API needs, injected so tests can use fakes. */
export interface AppDependencies {
  readonly config: AppConfig;
  readonly repository: SessionRepository;
  readonly signer: TranscribeUrlSigner;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly logger: Logger;
  /** Omitted means every request is admitted (real limits are undecided). */
  readonly rateLimiter?: RateLimiter;
}

/** The API Gateway route keys this Lambda serves. Infrastructure must match. */
export const ROUTE_KEYS = [
  'POST /v1/sessions',
  'GET /v1/sessions',
  'GET /v1/sessions/{sessionId}',
  'PATCH /v1/sessions/{sessionId}',
  'DELETE /v1/sessions/{sessionId}',
  'POST /v1/sessions/{sessionId}/stream-url',
  'POST /v1/sessions/{sessionId}/segments',
  'POST /v1/sessions/{sessionId}/complete',
] as const;

export type RouteKey = (typeof ROUTE_KEYS)[number];

/** Build every route handler once and return them keyed by route. */
export function createRoutes(deps: AppDependencies): Readonly<Record<RouteKey, RouteHandler>> {
  const { config, repository, signer, clock, ids, logger, rateLimiter } = deps;
  const common = { logger, ...(rateLimiter === undefined ? {} : { rateLimiter }) };
  const allowedLanguageCodes = config.streamUrl.allowedLanguageCodes;

  return {
    'POST /v1/sessions': createCreateSessionHandler({
      ...common,
      repository,
      clock,
      ids,
      allowedLanguageCodes,
    }),
    'GET /v1/sessions': createListSessionsHandler({ ...common, repository }),
    'GET /v1/sessions/{sessionId}': createGetSessionHandler({ ...common, repository }),
    'PATCH /v1/sessions/{sessionId}': createRenameSessionHandler({ ...common, repository, clock }),
    'DELETE /v1/sessions/{sessionId}': createDeleteSessionHandler({ ...common, repository }),
    'POST /v1/sessions/{sessionId}/stream-url': createStreamUrlHandler({
      ...common,
      config: config.streamUrl,
      repository,
      signer,
      clock,
    }),
    'POST /v1/sessions/{sessionId}/segments': createSaveSegmentsHandler({
      ...common,
      repository,
      clock,
    }),
    'POST /v1/sessions/{sessionId}/complete': createCompleteSessionHandler({
      ...common,
      repository,
      clock,
    }),
  };
}

/**
 * One handler for the whole API. API Gateway puts the matched route on the
 * event as `routeKey`; anything unknown gets a safe 404.
 */
export function createApp(deps: AppDependencies): RouteHandler {
  const routes: Readonly<Record<string, RouteHandler>> = createRoutes(deps);
  return (event) => {
    const key = event.routeKey;
    const route = key !== undefined && Object.hasOwn(routes, key) ? routes[key] : undefined;
    if (route === undefined) {
      deps.logger.log('route_not_found', { code: 'NOT_FOUND' });
      return Promise.resolve(errorResponse('NOT_FOUND', 'Route not found.'));
    }
    return route(event);
  };
}
