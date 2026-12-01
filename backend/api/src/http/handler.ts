import type { ErrorCode } from '@live-transcription/contracts';
import type { Identity, LogEvent, Logger, RateLimiter } from '../ports.js';
import type { ApiGatewayEvent, ApiGatewayResult } from './events.js';
import { identityFromEvent } from './identity.js';
import { errorResponse } from './responses.js';

/** Dependencies every route accepts. All optional, with safe defaults. */
export interface CommonRouteDependencies {
  /** Defaults to allowing every request: real limits are undecided. */
  readonly rateLimiter?: RateLimiter;
  /** Defaults to a logger that records nothing. */
  readonly logger?: Logger;
  /** Defaults to reading the validated JWT claims from the API Gateway event. */
  readonly resolveIdentity?: (event: ApiGatewayEvent) => Identity | null;
}

/** What a route's own logic receives once the caller is authenticated. */
export interface RouteContext {
  readonly identity: Identity;
  readonly logger: Logger;
  /** Log the rejection (code only) and build the safe error response. */
  reject(code: ErrorCode, message?: string): ApiGatewayResult;
  /**
   * Run the rate limiter for this caller. Returns `null` when admitted, or the
   * rejection response to return. Routes call it after validating input, so
   * malformed requests never consume admission.
   */
  admit(): Promise<ApiGatewayResult | null>;
}

export type RouteHandler = (event: ApiGatewayEvent) => Promise<ApiGatewayResult>;

const allowAll: RateLimiter = { check: () => Promise.resolve('ALLOW') };
const silentLogger: Logger = { log: () => undefined };

/**
 * The plumbing every route shares: authenticate first, give the route a context,
 * and turn any thrown error into a safe `INTERNAL_ERROR` without leaking it.
 *
 * @param rejectEvent the allow-listed log event used for every rejection.
 */
export function createRoute(
  deps: CommonRouteDependencies,
  rejectEvent: LogEvent,
  run: (event: ApiGatewayEvent, context: RouteContext) => Promise<ApiGatewayResult>,
): RouteHandler {
  const rateLimiter = deps.rateLimiter ?? allowAll;
  const logger = deps.logger ?? silentLogger;
  const resolveIdentity = deps.resolveIdentity ?? identityFromEvent;

  function reject(code: ErrorCode, message?: string): ApiGatewayResult {
    logger.log(rejectEvent, { code });
    return errorResponse(code, message);
  }

  return async (event) => {
    try {
      const identity = resolveIdentity(event);
      if (identity === null) return reject('UNAUTHORIZED');

      const context: RouteContext = {
        identity,
        logger,
        reject,
        admit: async () => {
          const decision = await rateLimiter.check(identity.ownerId);
          return decision === 'ALLOW' ? null : reject(decision);
        },
      };
      return await run(event, context);
    } catch {
      // Never log or return the error itself: it could contain storage details,
      // credentials, URLs or user content.
      return reject('INTERNAL_ERROR');
    }
  };
}

/**
 * Query-string parameters as a plain object for schema validation. Missing
 * values are dropped; API Gateway joins repeated parameters with commas.
 */
export function queryParameters(event: ApiGatewayEvent): Record<string, string> {
  const query: Record<string, string> = {};
  for (const [key, value] of Object.entries(event.queryStringParameters ?? {})) {
    if (value !== undefined) query[key] = value;
  }
  return query;
}
