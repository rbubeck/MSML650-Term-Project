import {
  SUMMARY_TRANSCRIPT_MAX_BYTES,
  sessionIdSchema,
  transcriptSummaryResponseSchema,
} from '@live-transcription/contracts';
import type { TranscriptSummarizer } from '../aws/bedrock-transcript-summarizer.js';
import type { ControlRepository } from '../control-lambda.js';
import type { ApiGatewayEvent } from '../http/events.js';
import { errorResponse, jsonResponse } from '../http/responses.js';

export const SUMMARIZE_ROUTE = 'POST /v1/sessions/{sessionId}/summary';

export function createSummaryHandler(
  repository: Pick<ControlRepository, 'readCompletedTranscript' | 'canExportTranscript'>,
  summarize?: TranscriptSummarizer,
) {
  return async (event: ApiGatewayEvent, ownerId: string) => {
    const session = sessionIdSchema.safeParse(event.pathParameters?.['sessionId']);
    if (!session.success || event.body) return errorResponse('INVALID_INPUT');
    if (!summarize) return errorResponse('CAPACITY_LIMIT', 'Transcript summaries are unavailable.');

    const transcript = await repository.readCompletedTranscript(ownerId, session.data);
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

    // A user can delete a transcript while inference is in flight.
    if (!(await repository.canExportTranscript(ownerId, session.data))) {
      return errorResponse('NOT_FOUND');
    }
    const result = transcriptSummaryResponseSchema.safeParse({
      sessionId: session.data,
      summary: text,
    });
    return result.success
      ? jsonResponse(200, result.data)
      : errorResponse('CAPACITY_LIMIT', 'Could not generate the summary. Retry shortly.');
  };
}
