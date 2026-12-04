import { describe, expect, it } from 'vitest';
import { sourceLabel } from './sourceLabels';

describe('physical audio source labels', () => {
  it('uses the authenticated display name only for microphone audio', () => {
    expect(sourceLabel('microphone', 'Shashank')).toBe('Shashank');
    expect(sourceLabel('system', 'Shashank')).toBe('Meeting audio');
  });

  it('never substitutes an email or fabricated name for a missing profile attribute', () => {
    expect(sourceLabel('microphone')).toBe('You');
    expect(sourceLabel('microphone', '   ')).toBe('You');
  });

  it('does not merge a microphone named Meeting audio with the system channel', () => {
    expect(sourceLabel('microphone', 'Meeting audio')).toBe('Meeting audio (mic)');
    expect(sourceLabel('system', 'Meeting audio')).toBe('Meeting audio');
  });
});
