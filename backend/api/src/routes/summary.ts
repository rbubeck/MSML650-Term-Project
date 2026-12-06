import {
  SUMMARY_TRANSCRIPT_MAX_BYTES,
  sessionIdSchema,
  transcriptSummaryResponseSchema,
} from '@live-transcription/contracts';
import type { TranscriptSummarizer } from '../aws/bedrock-transcript-summarizer.js';
import type { SummaryStore } from '../aws/s3-transcript-store.js';
import type { ControlRepository } from '../control-lambda.js';
import type { ApiGatewayEvent } from '../http/events.js';
import { errorResponse, jsonResponse } from '../http/responses.js';

export const SUMMARIZE_ROUTE = 'POST /v1/sessions/{sessionId}/summary';
export const READ_SUMMARY_ROUTE = 'GET /v1/sessions/{sessionId}/summary';

export function createSummaryHandler(
  repository: Pick<ControlRepository, 'readCompletedTranscript' | 'canExportTranscript'>,
  store?: SummaryStore,
  summarize?: TranscriptSummarizer,
) {
  return async (event: ApiGatewayEvent, ownerId: string) => {
    const session = sessionIdSchema.safeParse(event.pathParameters?.['sessionId']);
    if (!session.success || event.body) return errorResponse('INVALID_INPUT');
    if (!store) return errorResponse('CAPACITY_LIMIT', 'Transcript summaries are unavailable.');

    const sessionId = session.data;
    const canRead = () => repository.canExportTranscript(ownerId, sessionId);
    const readSaved = async () => {
      const text = await store.read(sessionId);
      return text === null
        ? null
        : transcriptSummaryResponseSchema.parse({ sessionId, summary: text });
    };

    if (await canRead()) {
      const cached = await readSaved();
      if (cached) {
        return (await canRead()) ? jsonResponse(200, cached) : errorResponse('NOT_FOUND');
      }
    }
    if (event.routeKey === READ_SUMMARY_ROUTE) return errorResponse('NOT_FOUND');
    if (!summarize) return errorResponse('CAPACITY_LIMIT', 'Transcript summaries are unavailable.');

    const transcript = await repository.readCompletedTranscript(ownerId, sessionId);
    if (transcript.status !== 'OK') {
      return transcript.status === 'STATE_CONFLICT'
        ? errorResponse('STATE_CONFLICT', 'Complete the recording before requesting a summary.')
        : errorResponse('NOT_FOUND');
    }
    if (!transcript.value.trim()) {
      return errorResponse('STATE_CONFLICT', 'This transcript has no saved speech to summarize.');
    }
    if (Buffer.byteLength(transcript.value, 'utf8') > SUMMARY_TRANSCRIPT_MAX_BYTES) {
      return errorResponse('INVALID_INPUT', 'This transcript exceeds the summary length limit.');
    }

    let text: string;
    try {
      text = await summarize(transcript.value);
    } catch {
      return errorResponse('CAPACITY_LIMIT', 'Could not generate the summary. Retry shortly.');
    }

    if (!(await canRead())) {
      return errorResponse('NOT_FOUND');
    }
    const result = transcriptSummaryResponseSchema.safeParse({
      sessionId,
      summary: text,
    });
    if (!result.success) {
      return errorResponse('CAPACITY_LIMIT', 'Could not generate the summary. Retry shortly.');
    }
    try {
      if (!(await store.write(sessionId, result.data.summary, canRead))) {
        return errorResponse('NOT_FOUND');
      }
    } catch (error) {
      if (!(await canRead())) return errorResponse('NOT_FOUND');
      throw error;
    }
    // Another request can finish first. Return the copy that S3 actually kept.
    const saved = await readSaved();
    if (!(await canRead())) return errorResponse('NOT_FOUND');
    return saved
      ? jsonResponse(200, saved)
      : errorResponse('INTERNAL_ERROR', 'Could not save the summary. Retry shortly.');
  };
}
