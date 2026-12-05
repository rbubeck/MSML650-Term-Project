import { z } from 'zod';
import { sessionIdSchema } from './session.js';

export const SUMMARY_TRANSCRIPT_MAX_BYTES = 96 * 1024;

export const transcriptSummaryResponseSchema = z.strictObject({
  sessionId: sessionIdSchema,
  summary: z.string().trim().min(1).max(8_000),
});

export type TranscriptSummaryResponse = z.infer<typeof transcriptSummaryResponseSchema>;
