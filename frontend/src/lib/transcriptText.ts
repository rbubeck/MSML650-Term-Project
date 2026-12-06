import { formatTranscriptExport, type SavedSegment } from '@live-transcription/contracts';

export function formatHistoryTranscript(segments: readonly SavedSegment[]): string {
  return formatTranscriptExport(segments, { includeTimestamps: false, microphoneLabel: 'Host' });
}
