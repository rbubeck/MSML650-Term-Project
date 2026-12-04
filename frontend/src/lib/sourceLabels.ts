/** Physical source attribution only; microphone audio is not voice biometrics. */
export function sourceLabel(source: 'microphone' | 'system', displayName?: string): string {
  if (source === 'system') return 'Meeting audio';
  const name = displayName?.trim();
  if (!name) return 'You';
  return name === 'Meeting audio' ? 'Meeting audio (mic)' : name;
}
