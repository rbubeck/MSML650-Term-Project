import { transcriptLines } from '@live-transcription/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { mergeLiveCaption } from '../lib/continuousTranscript';
import type { CaptionView } from '../lib/viewModels';
import { ContinuousTranscript } from './ContinuousTranscript';

const captions: CaptionView[] = [
  {
    id: 'one',
    speaker: 'You',
    timestampMs: 0,
    streamEpoch: 1,
    text: 'One continuous document.',
    phase: 'final-observed',
  },
  {
    id: 'two',
    speaker: 'System audio',
    timestampMs: 500,
    streamEpoch: 1,
    text: 'Both sources remain in separate blocks.',
    phase: 'final-observed',
  },
];

describe('ContinuousTranscript', () => {
  it('renders microphone and system audio as separate labeled transcript blocks', () => {
    const markup = renderToStaticMarkup(<ContinuousTranscript captions={captions} active />);

    expect(markup).toContain('<strong>You</strong>');
    expect(markup).toContain('<strong>System audio</strong>');
    expect(markup).toContain('One continuous document.');
    expect(markup).toContain('Both sources remain in separate blocks.');

    expect(markup).not.toContain(
      'One continuous document. Both sources remain in separate blocks.',
    );

    expect(markup).not.toContain('Resumed');
  });

  it('uses the profile name and numbers meeting speakers across reconnects', () => {
    const mic = {
      streamEpoch: 1,
      source: 'microphone' as const,
      startMs: 0,
      text: 'From the microphone.',
      speakerTurns: [{ offset: 0, startMs: 0, speaker: 8 }],
    };
    const meeting = {
      streamEpoch: 2,
      source: 'system' as const,
      text: 'Hello. Yes.',
      startMs: 0,
      speakerTurns: [
        { offset: 0, startMs: 0, speaker: 4 },
        { offset: 7, startMs: 1200, speaker: 3 },
      ],
    };
    const microphoneCaption: CaptionView = {
      id: 'mic',
      speaker: 'Nandan',
      timestampMs: 0,
      streamEpoch: 1,
      streamOffsetMs: 0,
      text: mic.text,
      lines: transcriptLines(mic, 'Nandan'),
      phase: 'save-acknowledged',
    };
    const meetingCaption: CaptionView = {
      ...microphoneCaption,
      id: 'meeting',
      speaker: 'Meeting audio',
      streamEpoch: 2,
      streamOffsetMs: 500,
      text: meeting.text,
      lines: transcriptLines(meeting),
    };
    const markup = renderToStaticMarkup(
      <ContinuousTranscript
        context="history"
        captions={[
          microphoneCaption,
          meetingCaption,
          {
            ...meetingCaption,
            id: 'reconnected',
            streamEpoch: 3,
            streamOffsetMs: 3000,
            lines: transcriptLines({ ...meeting, speakerTurns: meeting.speakerTurns.slice(0, 1) }),
          },
        ]}
      />,
    );

    expect(markup).toMatch(
      /<strong>Nandan<\/strong>.*From the microphone.*<strong>Speaker 1<\/strong>.*Hello\..*<strong>Speaker 2<\/strong>.*Yes\..*<strong>Speaker 3<\/strong>/,
    );
    expect(markup).not.toContain('(stream');
    expect(markup).not.toContain('Resumed');
  });

  it('removes a source’s stale partial when a labelled final arrives with a different ID', () => {
    const interim: CaptionView = {
      ...captions[1]!,
      source: 'system',
      phase: 'partial',
      text: 'Draft text',
    };
    const final: CaptionView = {
      ...interim,
      id: 'new-final-id',
      phase: 'final-observed',
      providerEndMs: 1100,
      text: 'Final speech.',
      speakerLabels: 'shown',
      lines: [{ label: 'Meeting audio', speaker: 0, text: 'Final speech.', startMs: 500 }],
    };
    const microphone = { ...interim, id: 'other-source', source: 'microphone' as const };
    const nextPartial = { ...interim, id: 'next-partial', timestampMs: 1100 };
    const updated = mergeLiveCaption([interim, microphone, nextPartial], final);
    expect(updated).toEqual([microphone, nextPartial, final]);
    expect(mergeLiveCaption(updated, interim)).toBe(updated);
    const markup = renderToStaticMarkup(<ContinuousTranscript captions={updated} active />);
    expect(markup).toContain('<strong>Speaker 1</strong>');
  });

  it.each([
    ['partial', 'missing', 'Waiting for speaker labels'],
    ['save-acknowledged', 'missing', 'No speaker labels in final captions yet'],
    ['final-observed', 'unmatched', 'Speaker labels received but could not be matched to text'],
    ['save-acknowledged', 'shown', 'Speaker labels shown'],
  ] as const)(
    'reports speaker attribution for %s captions with %s labels',
    (phase, speakerLabels, status) => {
      const markup = renderToStaticMarkup(
        <ContinuousTranscript captions={[{ ...captions[0]!, phase, speakerLabels }]} active />,
      );
      expect(markup).toContain(status);
    },
  );

  it('BUG-006: does not show a document-level Saved status when an earlier block failed to save', () => {
    const mixed: CaptionView[] = [
      {
        id: 'failed-block',
        speaker: 'You',
        timestampMs: 0,
        streamEpoch: 1,
        text: 'This block failed to save.',
        phase: 'save-failed',
      },
      {
        id: 'acknowledged-block',
        speaker: 'You',
        timestampMs: 1000,
        streamEpoch: 2,
        text: 'This later block was acknowledged.',
        phase: 'save-acknowledged',
      },
    ];

    const markup = renderToStaticMarkup(<ContinuousTranscript captions={mixed} active />);

    expect(markup).not.toContain('>Saved<');
  });

  it('BUG-006: does not show a document-level Saved status when an earlier block is unacknowledged', () => {
    const mixed: CaptionView[] = [
      {
        id: 'pending-block',
        speaker: 'You',
        timestampMs: 0,
        streamEpoch: 1,
        text: 'This block is still saving.',
        phase: 'saving',
      },
      {
        id: 'acknowledged-block',
        speaker: 'You',
        timestampMs: 1000,
        streamEpoch: 2,
        text: 'This later block was acknowledged.',
        phase: 'save-acknowledged',
      },
    ];

    const markup = renderToStaticMarkup(<ContinuousTranscript captions={mixed} active />);

    expect(markup).not.toContain('>Saved<');
  });
});
