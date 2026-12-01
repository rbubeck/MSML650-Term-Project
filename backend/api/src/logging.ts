import type { Logger } from './ports.js';

type Sink = (line: string) => void;

/**
 * Production logger: one JSON line per event, for CloudWatch. It writes only the
 * allow-listed event name and an optional error code, so tokens, signed URLs,
 * IDs and transcript text cannot reach the logs through it.
 */
export function createJsonLogger(sink: Sink = (line) => console.log(line)): Logger {
  return {
    log(event, fields) {
      sink(JSON.stringify(fields?.code === undefined ? { event } : { event, code: fields.code }));
    },
  };
}
