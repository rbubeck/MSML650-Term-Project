import type { ApiGatewayEvent } from './events.js';

/**
 * Outcome of reading a JSON request body. `value` is `undefined` when the body is
 * absent or blank; otherwise it is the parsed JSON, still unvalidated (`unknown`).
 */
export type JsonBodyResult =
  { readonly ok: true; readonly value: unknown } | { readonly ok: false };

/**
 * Read an optional JSON body: decode base64 if API Gateway encoded it, enforce a
 * size bound before parsing, and parse. Callers validate the result with a shared
 * Zod schema. Never logs or returns the body.
 */
export function readJsonBody(event: ApiGatewayEvent, maxCharacters: number): JsonBodyResult {
  const raw = event.body;
  if (raw === undefined || raw === null) return { ok: true, value: undefined };

  const text = event.isBase64Encoded ? Buffer.from(raw, 'base64').toString('utf8') : raw;
  if (text.length > maxCharacters) return { ok: false };
  if (text.trim() === '') return { ok: true, value: undefined };

  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/**
 * Read a request header case-insensitively. API Gateway HTTP API delivers header
 * names in lowercase, but tests and other callers may not.
 */
export function readHeader(event: ApiGatewayEvent, name: string): string | undefined {
  const headers = event.headers;
  if (headers === undefined || headers === null) return undefined;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

/**
 * `Idempotency-Key` format: 1–128 characters from a safe set. A UUID fits.
 * Bounded and restricted so the key is safe to store and compare.
 */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** The request's `Idempotency-Key` header if present and well formed, otherwise `undefined`. */
export function readIdempotencyKey(event: ApiGatewayEvent): string | undefined {
  const key = readHeader(event, 'Idempotency-Key');
  return key !== undefined && IDEMPOTENCY_KEY_PATTERN.test(key) ? key : undefined;
}
