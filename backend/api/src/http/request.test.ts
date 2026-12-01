import { describe, expect, it } from 'vitest';
import { createRandomIdGenerator } from '../ids.js';
import { readHeader, readJsonBody } from './request.js';

describe('readJsonBody', () => {
  it('treats an absent or blank body as no value', () => {
    expect(readJsonBody({}, 100)).toEqual({ ok: true, value: undefined });
    expect(readJsonBody({ body: null }, 100)).toEqual({ ok: true, value: undefined });
    expect(readJsonBody({ body: '  \n ' }, 100)).toEqual({ ok: true, value: undefined });
  });

  it('parses JSON, including a base64-encoded body', () => {
    expect(readJsonBody({ body: '{"a":1}' }, 100)).toEqual({ ok: true, value: { a: 1 } });
    const encoded = Buffer.from('{"a":2}').toString('base64');
    expect(readJsonBody({ body: encoded, isBase64Encoded: true }, 100)).toEqual({
      ok: true,
      value: { a: 2 },
    });
  });

  it('rejects invalid JSON and bodies over the size bound', () => {
    expect(readJsonBody({ body: 'not json' }, 100)).toEqual({ ok: false });
    expect(readJsonBody({ body: `{"a":"${'x'.repeat(200)}"}` }, 100)).toEqual({ ok: false });
  });
});

describe('readHeader', () => {
  it('reads a header case-insensitively', () => {
    const event = { headers: { 'idempotency-key': 'k1' } };
    expect(readHeader(event, 'Idempotency-Key')).toBe('k1');
    expect(readHeader({ headers: { 'IDEMPOTENCY-KEY': 'k2' } }, 'idempotency-key')).toBe('k2');
  });

  it('returns undefined when headers or the header are missing', () => {
    expect(readHeader({}, 'x')).toBeUndefined();
    expect(readHeader({ headers: null }, 'x')).toBeUndefined();
    expect(readHeader({ headers: { other: 'y' } }, 'x')).toBeUndefined();
  });
});

describe('createRandomIdGenerator', () => {
  it('produces distinct sess_-prefixed UUIDs', () => {
    const ids = createRandomIdGenerator();
    const generated = new Set(Array.from({ length: 50 }, () => ids.newSessionId()));
    expect(generated.size).toBe(50);
    for (const id of generated) {
      expect(id).toMatch(
        /^sess_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
    }
  });
});
