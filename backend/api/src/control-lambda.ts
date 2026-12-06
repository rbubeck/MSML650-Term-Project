import { randomUUID } from 'node:crypto';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import {
  completeSessionRequestSchema,
  completeSessionResponseSchema,
  createSessionRequestSchema,
  renameSessionRequestSchema,
  getSessionQuerySchema,
  listSessionsQuerySchema,
  sessionDetailSchema,
  sessionIdSchema,
  sessionPageSchema,
  sessionSchema,
  uploadSegmentsRequestSchema,
  uploadSegmentsResponseSchema,
  type CreateSessionRequest,
  type FinalSegment,
  type GetSessionQuery,
  type ListSessionsQuery,
  type Session,
  type SessionDetail,
  type SessionPage,
  type UploadSegmentsResponse,
} from '@live-transcription/contracts';
import {
  createBedrockTranscriptSummarizer,
  type TranscriptSummarizer,
} from './aws/bedrock-transcript-summarizer.js';
import { createSummaryHandler, READ_SUMMARY_ROUTE, SUMMARIZE_ROUTE } from './routes/summary.js';
import { createTranscribeUrlSigner, lambdaRuntimeCredentials } from './aws/transcribe-signer.js';
import { DynamoControlRepository } from './aws/dynamo-control-repository.js';
import {
  createS3SummaryStore,
  createS3TranscriptStore,
  type SummaryStore,
  type TranscriptStore,
} from './aws/s3-transcript-store.js';
import { validateStreamUrlConfig } from './config.js';
import type { ApiGatewayEvent, ApiGatewayResult } from './http/events.js';
import { identityFromEvent } from './http/identity.js';
import { errorResponse, jsonResponse } from './http/responses.js';
import type { SessionRepository } from './ports.js';
import { createStreamUrlHandler, type StreamUrlHandlerDependencies } from './routes/stream-url.js';

type Failure = { status: 'NOT_FOUND' | 'STATE_CONFLICT' };
type HistoryResult<T> = { status: 'OK'; value: T } | { status: 'NOT_FOUND' | 'INVALID_INPUT' };

export interface ControlRepository extends SessionRepository {
  listSessions(ownerId: string, query: ListSessionsQuery): Promise<HistoryResult<SessionPage>>;
  getSession(
    ownerId: string,
    sessionId: string,
    query: GetSessionQuery,
  ): Promise<HistoryResult<SessionDetail>>;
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
  completeSession(
    ownerId: string,
    sessionId: string,
    now: Date,
  ): Promise<{ status: 'OK'; value: Session; exported: boolean } | Failure>;
  readCompletedTranscript(
    ownerId: string,
    sessionId: string,
  ): Promise<{ status: 'OK'; value: string } | Failure>;
  markTranscriptExported(ownerId: string, sessionId: string): Promise<void>;
  canExportTranscript(ownerId: string, sessionId: string): Promise<boolean>;
  renameSession(
    ownerId: string,
    sessionId: string,
    title: string,
    now: Date,
  ): Promise<{ status: 'OK'; value: Session } | Failure>;
  markSessionDeleting(ownerId: string, sessionId: string): Promise<boolean>;
  deleteSessionRecords(ownerId: string, sessionId: string): Promise<boolean>;
}

const CREATE = 'POST /v1/sessions';
const SIGN = 'POST /v1/sessions/{sessionId}/stream-url';
const SAVE = 'POST /v1/sessions/{sessionId}/segments';
const COMPLETE = 'POST /v1/sessions/{sessionId}/complete';
const DELETE = 'DELETE /v1/sessions/{sessionId}';
const RENAME = 'PATCH /v1/sessions/{sessionId}';
const LIST = 'GET /v1/sessions';
const GET = 'GET /v1/sessions/{sessionId}';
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
    transcripts?: TranscriptStore;
    summaries?: SummaryStore;
    summarize?: TranscriptSummarizer;
  },
) {
  const { repository, config, clock, newId = randomUUID, transcripts, summaries } = options;
  const summary = createSummaryHandler(repository, summaries, options.summarize);
  const streamUrl = createStreamUrlHandler({
    ...options,
    recordIssuance: (ownerId, sessionId, epoch) =>
      repository.recordIssuance(ownerId, sessionId, epoch),
  });

  return async (event: ApiGatewayEvent): Promise<ApiGatewayResult> => {
    if (event.routeKey === SIGN) return streamUrl(event);
    if (
      event.routeKey !== CREATE &&
      event.routeKey !== SAVE &&
      event.routeKey !== COMPLETE &&
      event.routeKey !== DELETE &&
      event.routeKey !== RENAME &&
      event.routeKey !== LIST &&
      event.routeKey !== GET &&
      event.routeKey !== READ_SUMMARY_ROUTE &&
      event.routeKey !== SUMMARIZE_ROUTE
    ) {
      return errorResponse('NOT_FOUND', 'Route not found.');
    }
    const identity = identityFromEvent(event);
    if (!identity) return errorResponse('UNAUTHORIZED');
    try {
      if (event.routeKey === SUMMARIZE_ROUTE || event.routeKey === READ_SUMMARY_ROUTE) {
        return await summary(event, identity.ownerId);
      }
      if (event.routeKey === LIST) {
        const query = listSessionsQuerySchema.safeParse(event.queryStringParameters ?? {});
        if (!query.success) return errorResponse('INVALID_INPUT');
        const result = await repository.listSessions(identity.ownerId, query.data);
        return result.status === 'OK'
          ? jsonResponse(200, sessionPageSchema.parse(result.value))
          : errorResponse(result.status);
      }
      if (event.routeKey === GET) {
        const session = sessionIdSchema.safeParse(event.pathParameters?.['sessionId']);
        const query = getSessionQuerySchema.safeParse(event.queryStringParameters ?? {});
        if (!session.success || !query.success) return errorResponse('INVALID_INPUT');
        const result = await repository.getSession(identity.ownerId, session.data, query.data);
        return result.status === 'OK'
          ? jsonResponse(200, sessionDetailSchema.parse(result.value))
          : errorResponse(result.status);
      }
      if (event.routeKey === RENAME) {
        const session = sessionIdSchema.safeParse(event.pathParameters?.['sessionId']);
        const request = renameSessionRequestSchema.safeParse(parseBody(event));
        if (!session.success || !request.success) return errorResponse('INVALID_INPUT');
        const result = await repository.renameSession(
          identity.ownerId,
          session.data,
          request.data.title,
          clock.now(),
        );
        return result.status === 'OK'
          ? jsonResponse(200, sessionSchema.parse(result.value))
          : errorResponse(result.status);
      }
      if (event.routeKey === DELETE) {
        const session = sessionIdSchema.safeParse(event.pathParameters?.['sessionId']);
        if (!session.success || event.body) return errorResponse('INVALID_INPUT');
        if (!transcripts)
          return errorResponse('INTERNAL_ERROR', 'Transcript storage is unavailable.');
        if (!(await repository.markSessionDeleting(identity.ownerId, session.data))) {
          return errorResponse('NOT_FOUND');
        }
        try {
          await transcripts.remove(session.data);
          await summaries?.remove(session.data);
          const removed = await repository.deleteSessionRecords(identity.ownerId, session.data);
          if (!removed) return errorResponse('NOT_FOUND');
          return { statusCode: 204, body: '', headers: { 'Cache-Control': 'no-store' } };
        } catch {
          return errorResponse('INTERNAL_ERROR', 'Could not delete the session. Retry Delete.');
        }
      }
      if (event.routeKey === COMPLETE) {
        const session = sessionIdSchema.safeParse(event.pathParameters?.['sessionId']);
        const request = completeSessionRequestSchema.safeParse(event.body ? parseBody(event) : {});
        if (!session.success || !request.success) return errorResponse('INVALID_INPUT');
        if (!transcripts)
          return errorResponse('INTERNAL_ERROR', 'Transcript export is unavailable.');
        const result = await repository.completeSession(
          identity.ownerId,
          session.data,
          clock.now(),
        );
        if (result.status === 'OK') {
          if (!result.exported) {
            const transcript = await repository.readCompletedTranscript(
              identity.ownerId,
              session.data,
            );
            if (transcript.status !== 'OK') return errorResponse('NOT_FOUND');
            try {
              const written = await transcripts.write(session.data, transcript.value, () =>
                repository.canExportTranscript(identity.ownerId, session.data),
              );
              if (!written) return errorResponse('NOT_FOUND');
              await repository.markTranscriptExported(identity.ownerId, session.data);
            } catch {
              return errorResponse(
                'INTERNAL_ERROR',
                'Could not save the transcript. Retry Finish.',
              );
            }
          }
          return jsonResponse(200, completeSessionResponseSchema.parse(result.value));
        }
        return result.status === 'NOT_FOUND'
          ? errorResponse('NOT_FOUND')
          : errorResponse(
              'STATE_CONFLICT',
              'The session cannot be completed in its current state.',
            );
      }

      const keys = Object.entries(event.headers ?? {}).filter(
        ([name]) => name.toLowerCase() === 'idempotency-key',
      );
      const key = keys.length === 1 ? keys[0]?.[1] : undefined;
      if (!key || !/^[A-Za-z0-9._-]{1,128}$/.test(key)) return errorResponse('INVALID_INPUT');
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
      const bucket = env['TRANSCRIPTS_BUCKET']?.trim();
      const s3 = bucket ? new S3Client({}) : undefined;
      const modelId = env['SUMMARY_BEDROCK_MODEL_ID']?.trim();
      runtime = createControlLambda({
        repository: new DynamoControlRepository(
          DynamoDBDocumentClient.from(new DynamoDBClient({})),
          {
            sessions: env['SESSIONS_TABLE'] ?? '',
            segments: env['SEGMENTS_TABLE'] ?? '',
            historyIndex: env['SESSIONS_HISTORY_INDEX']?.trim(),
          },
          clock,
        ),
        config,
        clock,
        signer: createTranscribeUrlSigner(lambdaRuntimeCredentials(env)),
        ...(modelId
          ? {
              summarize: createBedrockTranscriptSummarizer(
                new BedrockRuntimeClient({ maxAttempts: 1 }),
                modelId,
              ),
            }
          : {}),
        ...(bucket && s3
          ? {
              transcripts: createS3TranscriptStore(s3, bucket),
              summaries: createS3SummaryStore(s3, bucket),
            }
          : {}),
      });
    }
    return await runtime(event);
  } catch {
    return errorResponse('INTERNAL_ERROR');
  }
}
