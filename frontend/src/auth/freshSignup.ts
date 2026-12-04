import { config } from '../config';

// This is an explicit verified-signup event, never a missing-profile-name check.
// The pending event is tab-scoped, expires, and is consumed before showing the popup.
const key = `cloudscribe.fresh-signup:${config.cognitoUserPoolId}:${config.cognitoClientId}`;
const maxAge = 24 * 60 * 60 * 1000;
let pending: { email: string; time: number } | undefined;

export function rememberVerifiedSignup(email: string): void {
  pending = { email: email.trim(), time: Date.now() };
  try {
    sessionStorage.setItem(key, JSON.stringify(pending));
  } catch {
    /* memory fallback */
  }
}

export function consumeVerifiedSignup(email: string): boolean {
  let entry = pending;
  pending = undefined;
  try {
    const raw = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    if (raw) {
      const value: unknown = JSON.parse(raw);
      if (
        typeof value === 'object' &&
        value !== null &&
        'email' in value &&
        typeof value.email === 'string' &&
        'time' in value &&
        typeof value.time === 'number'
      ) {
        entry = { email: value.email, time: value.time };
      }
    }
  } catch {
    /* no persistent signup marker */
  }
  const age = entry ? Date.now() - entry.time : -1;
  return Boolean(entry && entry.email === email.trim() && age >= 0 && age <= maxAge);
}
