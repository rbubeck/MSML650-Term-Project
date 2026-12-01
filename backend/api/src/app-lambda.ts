import { createApp } from './app.js';
import { loadAppConfig } from './app-config.js';
import { createTranscribeUrlSigner, lambdaRuntimeCredentials } from './aws/transcribe-signer.js';
import type { ApiGatewayEvent, ApiGatewayResult } from './http/events.js';
import type { RouteHandler } from './http/handler.js';
import { createRandomIdGenerator } from './ids.js';
import { createJsonLogger } from './logging.js';
import type { SessionRepository } from './ports.js';

type Environment = Readonly<Record<string, string | undefined>>;

/**
 * The durable repository for production. PLACEHOLDER: Person 4's DynamoDB
 * adapter plugs in here (it reads its own table-name variables from `env`) and
 * must pass `describeSessionRepositoryConformance` first. Until then this fails
 * loudly instead of silently serving from a non-durable fake.
 */
export function createRepository(env: Environment): SessionRepository {
  void env;
  throw new Error('No durable session repository is configured.');
}

/** Compose the production API from the environment. */
export function createProductionApp(env: Environment): RouteHandler {
  return createApp({
    config: loadAppConfig(env),
    repository: createRepository(env),
    signer: createTranscribeUrlSigner(lambdaRuntimeCredentials(env)),
    clock: { now: () => new Date() },
    ids: createRandomIdGenerator(),
    logger: createJsonLogger(),
    // No rateLimiter: every request is admitted until per-user limits are decided.
  });
}

let cachedApp: RouteHandler | undefined;

/** API Gateway HTTP API (payload v2) entry point for every `/v1` route. */
export function handler(event: ApiGatewayEvent): Promise<ApiGatewayResult> {
  cachedApp ??= createProductionApp(process.env);
  return cachedApp(event);
}
