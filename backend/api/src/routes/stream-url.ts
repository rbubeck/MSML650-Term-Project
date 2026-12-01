import {
  AUDIO_CHANNELS,
  AUDIO_SAMPLE_RATE_HZ,
  requestStreamUrlRequestSchema,
  sessionIdSchema,
  streamUrlResponseSchema,
} from '@live-transcription/contracts';
import type { StreamUrlConfig } from '../config.js';
import type { ApiGatewayEvent } from '../http/events.js';
import { createRoute, type CommonRouteDependencies, type RouteHandler } from '../http/handler.js';
import { readJsonBody } from '../http/request.js';
import { jsonResponse } from '../http/responses.js';
import type { Clock, StreamEpochRepository, TranscribeUrlSigner } from '../ports.js';
import { toIsoSeconds } from '../time.js';

/** The request body is empty or `{ "channels": 2 }`, so anything large is invalid. */
const MAX_BODY_CHARACTERS = 1024;

export interface StreamUrlHandlerDependencies extends CommonRouteDependencies {
  readonly config: StreamUrlConfig;
  readonly repository: StreamEpochRepository;
  readonly signer: TranscribeUrlSigner;
  readonly clock: Clock;
}

export type StreamUrlHandler = RouteHandler;

type ParsedBody = { readonly ok: true; readonly channels: 1 | 2 } | { readonly ok: false };

/** The body is optional. If present it must be JSON that matches the request schema. */
function parseBody(event: ApiGatewayEvent): ParsedBody {
  const body = readJsonBody(event, MAX_BODY_CHARACTERS);
  if (!body.ok) return { ok: false };
  if (body.value === undefined) return { ok: true, channels: 1 };
  const check = requestStreamUrlRequestSchema.safeParse(body.value);
  return check.success ? { ok: true, channels: check.data.channels ?? 1 } : { ok: false };
}

/**
 * Create the handler for `POST /v1/sessions/{sessionId}/stream-url`.
 *
 * Order of checks: authenticate, validate input, admit, then one atomic
 * repository call that verifies ownership and state and allocates the epoch,
 * then sign, then validate our own response before returning it.
 *
 * Nothing sensitive reaches an error body or the logger. The signed URL appears
 * only in the success response.
 */
export function createStreamUrlHandler(deps: StreamUrlHandlerDependencies): StreamUrlHandler {
  const { config, repository, signer, clock } = deps;

  return createRoute(
    deps,
    'stream_url_rejected',
    async (event, { identity, reject, admit, logger }) => {
      const sessionId = sessionIdSchema.safeParse(event.pathParameters?.['sessionId']);
      if (!sessionId.success) return reject('INVALID_INPUT');
      const body = parseBody(event);
      if (!body.ok) return reject('INVALID_INPUT');

      const refused = await admit();
      if (refused !== null) return refused;

      // One atomic call: missing and foreign sessions both come back as NOT_FOUND.
      const allocation = await repository.allocateStreamEpoch(identity.ownerId, sessionId.data);
      if (allocation.status === 'NOT_FOUND') return reject('NOT_FOUND');
      if (allocation.status === 'STATE_CONFLICT') return reject('STATE_CONFLICT');

      // The epoch is already allocated here. If anything below fails the epoch is
      // skipped: epochs only ever increase, they are not guaranteed contiguous.
      if (!config.allowedLanguageCodes.has(allocation.languageCode)) {
        return reject('INVALID_INPUT', 'The session language is not supported.');
      }

      const signingDate = clock.now();
      let url: string;
      try {
        url = await signer.sign({
          region: config.region,
          languageCode: allocation.languageCode,
          expiresInSeconds: config.expirySeconds,
          signingDate,
          ...(body.channels === 2 ? { channels: 2 as const } : {}),
        });
      } catch {
        // The signer's error is deliberately dropped: it could contain the URL,
        // credentials or provider details.
        return reject('SIGNING_FAILED');
      }

      const response = streamUrlResponseSchema.safeParse({
        sessionId: sessionId.data,
        streamEpoch: allocation.streamEpoch,
        url,
        expiresAt: toIsoSeconds(new Date(signingDate.getTime() + config.expirySeconds * 1000)),
        languageCode: allocation.languageCode,
        mediaEncoding: 'pcm',
        sampleRateHz: AUDIO_SAMPLE_RATE_HZ,
        channels: body.channels === 2 ? 2 : AUDIO_CHANNELS,
      });
      if (!response.success) {
        // Never log or return the validation issues: they can echo the URL.
        return reject('SIGNING_FAILED');
      }

      logger.log('stream_url_issued');
      return jsonResponse(200, response.data);
    },
  );
}
