import { compareTranscriptPositions, createSpeakerLabeler } from '@live-transcription/contracts';
import type { CaptionPhase, CaptionView } from './viewModels';

export interface TranscriptBlock {
  key: string;
  speaker: string;
  streamEpoch: number;
  startMs: number;
  usesRecordingTimeline: boolean;
  finalText: string;
  partialText: string;
  phase: Exclude<CaptionPhase, 'partial'> | 'partial';
}

function coversPartial(final: CaptionView, partial: CaptionView): boolean {
  return (
    final.source === partial.source &&
    final.streamEpoch === partial.streamEpoch &&
    (final.timestampMs === partial.timestampMs ||
      (partial.timestampMs > final.timestampMs &&
        partial.timestampMs < (final.providerEndMs ?? final.timestampMs)))
  );
}

/** Transcribe can issue a new result ID when an interim caption becomes final. */
export function mergeLiveCaption(current: CaptionView[], incoming: CaptionView): CaptionView[] {
  if (
    current.some(
      (previous) =>
        previous.phase !== 'partial' &&
        (previous.id === incoming.id ||
          (incoming.phase === 'partial' && coversPartial(previous, incoming))),
    )
  ) {
    return current;
  }

  return [
    ...current.filter((previous) => {
      if (previous.id === incoming.id) return false;
      if (previous.phase !== 'partial') return true;
      if (incoming.phase !== 'partial') return !coversPartial(incoming, previous);
      return (
        previous.source !== incoming.source ||
        previous.streamEpoch !== incoming.streamEpoch ||
        previous.timestampMs !== incoming.timestampMs
      );
    }),
    incoming,
  ];
}

export function joinTranscriptText(texts: readonly string[]): string {
  const joined = texts
    .map((text) => text.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+([,.;!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return joined ? joined[0]!.toLocaleUpperCase() + joined.slice(1) : '';
}

function blockPhase(finals: readonly CaptionView[]): TranscriptBlock['phase'] {
  if (finals.length === 0) return 'partial';

  if (finals.some((caption) => caption.phase === 'save-failed')) {
    return 'save-failed';
  }

  if (finals.some((caption) => caption.phase === 'saving')) {
    return 'saving';
  }

  if (finals.every((caption) => caption.phase === 'save-acknowledged')) {
    return 'save-acknowledged';
  }

  return 'final-observed';
}

/**
 * Worst-of status across every block, so an earlier failed or pending block
 * is never hidden by a later acknowledged one. Mirrors blockPhase's precedence:
 * save-failed, then saving, then save-acknowledged only if every block is, else
 * final-observed.
 */
export function documentPhase(blocks: readonly TranscriptBlock[]): TranscriptBlock['phase'] {
  if (blocks.length === 0) return 'partial';

  if (blocks.some((block) => block.phase === 'save-failed')) {
    return 'save-failed';
  }

  if (blocks.some((block) => block.phase === 'saving')) {
    return 'saving';
  }

  if (blocks.every((block) => block.phase === 'save-acknowledged')) {
    return 'save-acknowledged';
  }

  return 'final-observed';
}

/**
 * Produces transcript blocks grouped by audio source and capture period.
 *
 * Provider revisions are deduplicated by result ID.
 * Interim text remains inline with the current speaker's block.
 */
export function composeTranscriptBlocks(captions: readonly CaptionView[]): TranscriptBlock[] {
  const byId = new Map<string, { caption: CaptionView; index: number }>();

  captions.forEach((caption, index) => {
    const prior = byId.get(caption.id)?.caption;

    if (prior && prior.phase !== 'partial' && caption.phase === 'partial') {
      return;
    }

    byId.set(caption.id, { caption, index });
  });

  const ordered = [...byId.values()]
    .flatMap(({ caption, index }) =>
      caption.lines
        ? caption.lines.map(({ label, startMs, text, speaker }) => ({
            caption: { ...caption, speaker: label ?? caption.speaker, timestampMs: startMs, text },
            index,
            providerSpeaker: speaker,
          }))
        : [{ caption, index, providerSpeaker: undefined }],
    )
    .map(({ caption, index, providerSpeaker }) => ({
      caption,
      providerSpeaker,
      index,
      startMs: caption.timestampMs,
      streamEpoch: caption.streamEpoch ?? 0,
      streamOffsetMs: caption.streamOffsetMs,
    }))
    .sort((left, right) => compareTranscriptPositions(left, right) || left.index - right.index);

  const groups: CaptionView[][] = [];

  const speakerLabel = createSpeakerLabeler();
  for (const { caption: original, streamEpoch, providerSpeaker } of ordered) {
    const caption =
      providerSpeaker === undefined
        ? original
        : { ...original, speaker: speakerLabel(streamEpoch, providerSpeaker) };
    const previous = groups[groups.length - 1];
    const previousCaption = previous?.[0];

    if (
      previous &&
      previousCaption &&
      (previousCaption.streamEpoch ?? 0) === (caption.streamEpoch ?? 0) &&
      previousCaption.speaker === caption.speaker
    ) {
      previous.push(caption);
    } else {
      groups.push([caption]);
    }
  }

  return groups.map((group, index) => {
    const finals = group.filter((caption) => caption.phase !== 'partial');

    const partials = group.filter((caption) => caption.phase === 'partial');

    const first = group[0]!;

    return {
      key: `speaker-${first.streamEpoch ?? 0}-${index}`,
      speaker: first.speaker,
      streamEpoch: first.streamEpoch ?? 0,
      startMs: first.timestampMs + (first.streamOffsetMs ?? 0),
      usesRecordingTimeline: first.streamOffsetMs !== undefined,
      finalText: joinTranscriptText(finals.map((caption) => caption.text)),
      partialText: joinTranscriptText(partials.map((caption) => caption.text)),
      phase: blockPhase(finals),
    };
  });
}
