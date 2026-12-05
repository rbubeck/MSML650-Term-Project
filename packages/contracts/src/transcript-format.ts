import type { FinalSegment } from './segments.js';

type TranscriptPosition = Pick<FinalSegment, 'startMs' | 'streamEpoch' | 'streamOffsetMs'>;
type AttributedText = TranscriptPosition & Pick<FinalSegment, 'text' | 'source' | 'speakerTurns'>;

/** Preserve the original ordering for legacy finals and interleave timelines by elapsed time. */
export function compareTranscriptPositions(a: TranscriptPosition, b: TranscriptPosition): number {
  if (a.streamOffsetMs === undefined || b.streamOffsetMs === undefined) {
    if (a.streamOffsetMs !== b.streamOffsetMs) return a.streamOffsetMs === undefined ? -1 : 1;
    return a.streamEpoch - b.streamEpoch || a.startMs - b.startMs;
  }
  return (
    a.streamOffsetMs + a.startMs - (b.streamOffsetMs + b.startMs) || a.streamEpoch - b.streamEpoch
  );
}

export interface TranscriptLine {
  text: string;
  startMs: number;
  label?: string | undefined;
  speaker?: number | undefined;
}

export function transcriptLines(segment: AttributedText, sourceLabel?: string): TranscriptLine[] {
  const label =
    sourceLabel ??
    (segment.source === 'microphone'
      ? 'Microphone'
      : segment.source === 'system'
        ? 'Meeting audio'
        : undefined);
  const turns = segment.source === 'system' ? segment.speakerTurns : undefined;
  if (!turns) return [{ text: segment.text, startMs: segment.startMs, label }];

  return turns.map(({ offset, startMs, speaker }, index) => ({
    text: segment.text.slice(offset, turns[index + 1]?.offset).trim(),
    startMs,
    label,
    speaker,
  }));
}

/** Assign recording-wide numbers in first appearance order. AWS numbers are scoped to one stream. */
export function createSpeakerLabeler() {
  const numbers = new Map<string, number>();
  return (streamEpoch: number, speaker: number): string => {
    const key = `${streamEpoch}:${speaker}`;
    const number = numbers.get(key) ?? numbers.size + 1;
    numbers.set(key, number);
    return `Speaker ${number}`;
  };
}

export function formatTranscriptExport(
  segments: readonly AttributedText[],
  {
    includeTimestamps = true,
    microphoneLabel,
  }: {
    includeTimestamps?: boolean;
    microphoneLabel?: string;
  } = {},
): string {
  const speakerLabel = createSpeakerLabeler();
  return segments
    .flatMap((segment) =>
      transcriptLines(segment, segment.source === 'microphone' ? microphoneLabel : undefined).map(
        (line) => ({ ...segment, ...line }),
      ),
    )
    .sort(compareTranscriptPositions)
    .map(({ label, speaker, text, startMs, streamOffsetMs, streamEpoch }) => {
      const heading = speaker === undefined ? label : speakerLabel(streamEpoch, speaker);
      if (!heading) return text;
      if (!includeTimestamps) return `${heading}: ${text}`;
      const elapsedMs = startMs + (streamOffsetMs ?? 0);
      return `[${(elapsedMs / 1_000).toFixed(3)}s] ${heading}: ${text}`;
    })
    .join('\n');
}
