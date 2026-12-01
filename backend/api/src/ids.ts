import { randomUUID } from 'node:crypto';
import type { IdGenerator } from './ports.js';

/**
 * Production ID generator: `sess_` plus a random version-4 UUID. Opaque to
 * clients and globally unique, which the Segments table requires because it is
 * keyed by session ID alone.
 */
export function createRandomIdGenerator(): IdGenerator {
  return { newSessionId: () => `sess_${randomUUID()}` };
}
