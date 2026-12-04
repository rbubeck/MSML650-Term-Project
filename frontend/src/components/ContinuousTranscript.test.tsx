import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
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
