import { randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  createSessionRequestSchema,
  sessionIdSchema,
  sessionSchema,
  uploadSegmentsRequestSchema,
  uploadSegmentsResponseSchema,
  type CreateSessionRequest,
  type FinalSegment,
  type Session,
  type UploadSegmentsResponse,
} from '@live-transcription/contracts';
import { createTranscribeUrlSigner, lambdaRuntimeCredentials } from './aws/transcribe-signer.js';
import { DynamoControlRepository } from './aws/dynamo-control-repository.js';
import { validateStreamUrlConfig } from './config.js';
import type { ApiGatewayEvent, ApiGatewayResult } from './http/events.js';
import { identityFromEvent } from './http/identity.js';
import { errorResponse, jsonResponse } from './http/responses.js';
import type { SessionRepository } from './ports.js';
import { createStreamUrlHandler, type StreamUrlHandlerDependencies } from './routes/stream-url.js';

type Failure = { status: 'NOT_FOUND' | 'STATE_CONFLICT' };

export interface ControlRepository extends SessionRepository {
  recordIssuance: NonNullable<StreamUrlHandlerDependencies['recordIssuance']>;
  createSession(input: {
    ownerId: string;
    key: string;
    request: CreateSessionRequest;
    session: Session;
    now: Date;
  }): Promise<{ status: 'OK'; value: Session } | Failure>;
  saveSegments(input: {
    ownerId: string;
    sessionId: string;
    key: string;
    segments: FinalSegment[];
    now: Date;
  }): Promise<{ status: 'OK'; value: UploadSegmentsResponse } | Failure>;
}

const CREATE = 'POST /v1/sessions';
const SIGN = 'POST /v1/sessions/{sessionId}/stream-url';
const SAVE = 'POST /v1/sessions/{sessionId}/segments';
const MAX_BODY_BYTES = 384 * 1024;

function parseBody(event: ApiGatewayEvent): unknown {
  const raw = event.body ?? '';
  if (raw.length > Math.ceil(MAX_BODY_BYTES / 3) * 4) return undefined;
  const bytes = Buffer.from(raw, event.isBase64Encoded ? 'base64' : 'utf8');
  if (bytes.length > MAX_BODY_BYTES) return undefined;
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

export function createControlLambda(
  options: Omit<
    StreamUrlHandlerDependencies,
    'repository' | 'recordIssuance' | 'resolveIdentity'
  > & {
    repository: ControlRepository;
    newId?: () => string;
  },
) {
  const { repository, config, clock, newId = randomUUID } = options;
  const streamUrl = createStreamUrlHandler({
    ...options,
    recordIssuance: (ownerId, sessionId, epoch) =>
      repository.recordIssuance(ownerId, sessionId, epoch),
  });

  return async (event: ApiGatewayEvent): Promise<ApiGatewayResult> => {
    if (event.routeKey === SIGN) return streamUrl(event);
    if (event.routeKey !== CREATE && event.routeKey !== SAVE) {
      return errorResponse('NOT_FOUND', 'Route not found.');
    }
    const identity = identityFromEvent(event);
    if (!identity) return errorResponse('UNAUTHORIZED');
    const keys = Object.entries(event.headers ?? {}).filter(
      ([name]) => name.toLowerCase() === 'idempotency-key',
    );
    const key = keys.length === 1 ? keys[0]?.[1] : undefined;
    if (!key || !/^[A-Za-z0-9._-]{1,128}$/.test(key)) return errorResponse('INVALID_INPUT');

    try {
      const body = parseBody(event);
      const now = clock.now();
      if (event.routeKey === CREATE) {
        const request = createSessionRequestSchema.safeParse(body);
        if (!request.success || !config.allowedLanguageCodes.has(request.data.languageCode)) {
          return errorResponse('INVALID_INPUT');
        }
        const session = sessionSchema.parse({
          sessionId: newId(),
          title: request.data.title ?? 'Untitled session',
          languageCode: request.data.languageCode,
          state: 'CREATED',
          streamEpoch: 0,
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        });
        const result = await repository.createSession({
          ...identity,
          key,
          request: request.data,
          session,
          now,
        });
        if (result.status === 'OK') return jsonResponse(201, sessionSchema.parse(result.value));
        return errorResponse(
          result.status,
          'The session creation request conflicts with existing state.',
        );
      }

      const session = sessionIdSchema.safeParse(event.pathParameters?.['sessionId']);
      const request = uploadSegmentsRequestSchema.safeParse(body);
      if (!session.success || !request.success) return errorResponse('INVALID_INPUT');
      const result = await repository.saveSegments({
        ...identity,
        key,
        sessionId: session.data,
        segments: request.data.segments,
        now,
      });
      if (result.status === 'OK')
        return jsonResponse(200, uploadSegmentsResponseSchema.parse(result.value));
      return result.status === 'NOT_FOUND'
        ? errorResponse('NOT_FOUND')
        : errorResponse(
            'STATE_CONFLICT',
            'The final upload conflicts with existing session or segment state.',
          );
    } catch {
      return errorResponse('INTERNAL_ERROR');
    }
  };
}

let runtime: ReturnType<typeof createControlLambda> | undefined;

export async function handler(event: ApiGatewayEvent): Promise<ApiGatewayResult> {
  try {
    if (!runtime) {
      const env = process.env;
      const config = validateStreamUrlConfig({
        region: env['AWS_REGION'] ?? '',
        expirySeconds: Number(env['STREAM_URL_EXPIRY_SECONDS'] ?? '60'),
        allowedLanguageCodes: (env['ALLOWED_LANGUAGE_CODES'] ?? 'en-US')
          .split(',')
          .map((s) => s.trim()),
      });
      const clock = { now: () => new Date() };
      runtime = createControlLambda({
        repository: new DynamoControlRepository(
          DynamoDBDocumentClient.from(new DynamoDBClient({})),
          {
            sessions: env['SESSIONS_TABLE'] ?? '',
            segments: env['SEGMENTS_TABLE'] ?? '',
          },
          clock,
        ),
        config,
        clock,
        signer: createTranscribeUrlSigner(lambdaRuntimeCredentials(env)),
      });
    }
    return await runtime(event);
  } catch {
    return errorResponse('INTERNAL_ERROR');
  }
}
