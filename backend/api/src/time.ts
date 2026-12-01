/** Formats an instant as ISO 8601 UTC with whole seconds, e.g. `2026-11-06T16:01:00Z`. */
export function toIsoSeconds(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}
