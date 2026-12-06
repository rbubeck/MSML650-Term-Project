import { describe, expect, it } from 'vitest';
import type { SavedSegment } from '@live-transcription/contracts';
import { formatHistoryTranscript } from './transcriptText';

const segment: SavedSegment = {
  streamEpoch: 2,
  resultId: 'system-1',
  startMs: 1000,
  endMs: 3000,
  streamOffsetMs: 4000,
  source: 'system',
  text: 'Hello. Hi.',
  speakerTurns: [
    { offset: 0, startMs: 1000, speaker: 7 },
    { offset: 7, startMs: 2000, speaker: 8 },
  ],
  provenance: 'client-uploaded',
};

describe('history copy and export formatting', () => {
  it('preserves speaker turns and recording-relative timestamps', () => {
    expect(formatHistoryTranscript([segment])).toBe(
      '[5.000s] Speaker 1: Hello.\n[6.000s] Speaker 2: Hi.',
    );
  });

  it('preserves microphone source and interleaves the recording timeline', () => {
    const host: SavedSegment = {
      streamEpoch: 1,
      resultId: 'mic-1',
      source: 'microphone',
      startMs: 5500,
      endMs: 5800,
      streamOffsetMs: 0,
      text: 'Thanks.',
      provenance: 'client-uploaded',
    };
    expect(formatHistoryTranscript([segment, host])).toBe(
      '[5.000s] Speaker 1: Hello.\n[5.500s] Host: Thanks.\n[6.000s] Speaker 2: Hi.',
    );
  });

  it('does not invent speaker identities for old unattributed recordings', () => {
    const legacy: SavedSegment = {
      streamEpoch: 1,
      resultId: 'legacy',
      startMs: 0,
      endMs: 1000,
      text: 'Older recording.',
      provenance: 'client-uploaded',
    };
    expect(formatHistoryTranscript([legacy])).toBe('Older recording.');
  });
});
