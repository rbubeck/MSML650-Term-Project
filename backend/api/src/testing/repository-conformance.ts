import {
  savedSegmentPageSchema,
  sessionPageSchema,
  sessionSchema,
  type FinalSegment,
  type Session,
} from '@live-transcription/contracts';
import { describe, expect, it } from 'vitest';
import type { SessionRepository } from '../ports.js';

/**
 * Behavior every `SessionRepository` implementation must have.
 *
 * Run it against the in-memory fake (see `fake-repository.test.ts`) and, once it
 * exists, against Person 4's DynamoDB adapter with the same call:
 *
 *   describeSessionRepositoryConformance('DynamoDB adapter', () => createAdapter(...));
 *
 * It uses only the public interface, never implementation details, so passing it
 * means an implementation behaves exactly like the reference fake that the
 * handlers are tested against. `createRepository` must return an EMPTY repository
 * each time it is called.
 */
export function describeSessionRepositoryConformance(
  name: string,
  createRepository: () => SessionRepository | Promise<SessionRepository>,
): void {
  const ALICE = 'owner-alice';
  const BOB = 'owner-bob';

  let clockSeconds = 0;
  /** Strictly increasing ISO timestamps so ordering is deterministic. */
  function tick(): string {
    clockSeconds += 1;
    return new Date(Date.UTC(2026, 10, 25, 12, 0, clockSeconds)).toISOString().replace('.000', '');
  }

  let idCounter = 0;
  async function create(
    repository: SessionRepository,
    ownerId: string,
    overrides: { readonly title?: string; readonly key?: string } = {},
  ): Promise<Session> {
    idCounter += 1;
    const result = await repository.createSession(
      ownerId,
      {
        sessionId: `sess-${idCounter}`,
        title: overrides.title ?? `Session ${idCounter}`,
        languageCode: 'en-US',
        now: tick(),
      },
      { key: overrides.key ?? `key-${idCounter}`, fingerprint: `fp-${idCounter}` },
    );
    if (result.status !== 'CREATED') throw new Error(`setup create failed: ${result.status}`);
    return result.session;
  }

  /** Creates a session and opens epoch 1 so it accepts segments. */
  async function streaming(repository: SessionRepository, ownerId = ALICE): Promise<Session> {
    const session = await create(repository, ownerId);
    const allocation = await repository.allocateStreamEpoch(ownerId, session.sessionId);
    if (allocation.status !== 'ALLOCATED') throw new Error('setup allocation failed');
    return session;
  }

  function segment(overrides: Partial<FinalSegment> = {}): FinalSegment {
    return {
      streamEpoch: 1,
      resultId: 'r-1',
      startMs: 0,
      endMs: 1000,
      text: 'hello',
      ...overrides,
    };
  }

  describe(`SessionRepository conformance: ${name}`, () => {
    describe('createSession', () => {
      it('creates a CREATED session at epoch 0 with matching timestamps', async () => {
        const repository = await createRepository();
        const now = tick();
        const result = await repository.createSession(
          ALICE,
          { sessionId: 'sess-new', title: 'Standup', languageCode: 'en-US', now },
          { key: 'k1', fingerprint: 'f1' },
        );

        expect(result.status).toBe('CREATED');
        if (result.status !== 'CREATED') return;
        expect(sessionSchema.parse(result.session)).toEqual({
          sessionId: 'sess-new',
          title: 'Standup',
          languageCode: 'en-US',
          state: 'CREATED',
          streamEpoch: 0,
          createdAt: now,
          updatedAt: now,
        });
      });

      it('replays the original session for the same key and fingerprint', async () => {
        const repository = await createRepository();
        const input = { sessionId: 'sess-a', title: 'A', languageCode: 'en-US', now: tick() };
        const first = await repository.createSession(ALICE, input, { key: 'k', fingerprint: 'f' });
        const retry = await repository.createSession(
          ALICE,
          { ...input, sessionId: 'sess-a-retry', now: tick() },
          { key: 'k', fingerprint: 'f' },
        );

        expect(retry.status).toBe('REPLAYED');
        if (first.status !== 'CREATED' || retry.status !== 'REPLAYED') return;
        expect(retry.session).toEqual(first.session);
        // The retry must not have created a second session.
        expect((await repository.getSession(ALICE, 'sess-a-retry')).status).toBe('NOT_FOUND');
      });

      it('rejects a reused key with a different fingerprint and creates nothing', async () => {
        const repository = await createRepository();
        await repository.createSession(
          ALICE,
          { sessionId: 'sess-b', title: 'B', languageCode: 'en-US', now: tick() },
          { key: 'k', fingerprint: 'f1' },
        );
        const conflict = await repository.createSession(
          ALICE,
          { sessionId: 'sess-b2', title: 'Different', languageCode: 'en-US', now: tick() },
          { key: 'k', fingerprint: 'f2' },
        );

        expect(conflict).toEqual({ status: 'IDEMPOTENCY_CONFLICT' });
        expect((await repository.getSession(ALICE, 'sess-b2')).status).toBe('NOT_FOUND');
      });

      it('scopes idempotency keys to the owner', async () => {
        const repository = await createRepository();
        const base = { title: 'X', languageCode: 'en-US' };
        const alice = await repository.createSession(
          ALICE,
          { ...base, sessionId: 'sess-alice', now: tick() },
          { key: 'shared', fingerprint: 'f' },
        );
        const bob = await repository.createSession(
          BOB,
          { ...base, sessionId: 'sess-bob', now: tick() },
          { key: 'shared', fingerprint: 'f' },
        );

        expect(alice.status).toBe('CREATED');
        expect(bob.status).toBe('CREATED');
      });
    });

    describe('getSession', () => {
      it('finds the owner’s session', async () => {
        const repository = await createRepository();
        const session = await create(repository, ALICE);
        expect(await repository.getSession(ALICE, session.sessionId)).toEqual({
          status: 'FOUND',
          session,
        });
      });

      it('makes another owner’s session indistinguishable from a missing one', async () => {
        const repository = await createRepository();
        const session = await create(repository, ALICE);
        const foreign = await repository.getSession(BOB, session.sessionId);
        const missing = await repository.getSession(BOB, 'sess-does-not-exist');
        expect(foreign).toEqual({ status: 'NOT_FOUND' });
        expect(foreign).toEqual(missing);
      });
    });

    describe('listSessions', () => {
      it('lists only the owner’s sessions, newest first', async () => {
        const repository = await createRepository();
        const first = await create(repository, ALICE);
        await create(repository, BOB);
        const second = await create(repository, ALICE);

        const result = await repository.listSessions(ALICE, { limit: 10 });

        expect(result.status).toBe('PAGE');
        if (result.status !== 'PAGE') return;
        expect(sessionPageSchema.parse(result.page).items.map((s) => s.sessionId)).toEqual([
          second.sessionId,
          first.sessionId,
        ]);
        expect(result.page.nextCursor).toBeUndefined();
      });

      it('pages through every session exactly once', async () => {
        const repository = await createRepository();
        const created: string[] = [];
        for (let index = 0; index < 5; index += 1) {
          created.push((await create(repository, ALICE)).sessionId);
        }

        const seen: string[] = [];
        let cursor: string | undefined;
        for (let pages = 0; pages < 10; pages += 1) {
          const result = await repository.listSessions(ALICE, {
            limit: 2,
            ...(cursor === undefined ? {} : { cursor }),
          });
          if (result.status !== 'PAGE') throw new Error('expected a page');
          expect(result.page.items.length).toBeLessThanOrEqual(2);
          seen.push(...result.page.items.map((s) => s.sessionId));
          cursor = result.page.nextCursor;
          if (cursor === undefined) break;
        }

        expect(seen).toEqual([...created].reverse());
      });

      it('rejects a cursor that is malformed or belongs to another owner', async () => {
        const repository = await createRepository();
        for (let index = 0; index < 3; index += 1) await create(repository, ALICE);
        const page = await repository.listSessions(ALICE, { limit: 1 });
        if (page.status !== 'PAGE' || page.page.nextCursor === undefined) {
          throw new Error('expected a next cursor');
        }

        expect(await repository.listSessions(ALICE, { limit: 1, cursor: 'not-a-cursor' })).toEqual({
          status: 'INVALID_CURSOR',
        });
        expect(
          await repository.listSessions(BOB, { limit: 1, cursor: page.page.nextCursor }),
        ).toEqual({ status: 'INVALID_CURSOR' });
      });

      it('returns an empty page for an owner with no sessions', async () => {
        const repository = await createRepository();
        expect(await repository.listSessions(BOB, { limit: 5 })).toEqual({
          status: 'PAGE',
          page: { items: [] },
        });
      });
    });

    describe('renameSession', () => {
      it('updates the title and updatedAt', async () => {
        const repository = await createRepository();
        const session = await create(repository, ALICE);
        const now = tick();

        const result = await repository.renameSession(ALICE, session.sessionId, 'Renamed', now);

        expect(result).toEqual({
          status: 'FOUND',
          session: { ...session, title: 'Renamed', updatedAt: now },
        });
      });

      it('is allowed after completion', async () => {
        const repository = await createRepository();
        const session = await create(repository, ALICE);
        await repository.completeSession(ALICE, session.sessionId, tick());
        const result = await repository.renameSession(ALICE, session.sessionId, 'Later', tick());
        expect(result.status).toBe('FOUND');
      });

      it('cannot rename another owner’s session', async () => {
        const repository = await createRepository();
        const session = await create(repository, ALICE);
        expect(await repository.renameSession(BOB, session.sessionId, 'Hijack', tick())).toEqual({
          status: 'NOT_FOUND',
        });
        const unchanged = await repository.getSession(ALICE, session.sessionId);
        expect(unchanged.status === 'FOUND' && unchanged.session.title).toBe(session.title);
      });
    });

    describe('allocateStreamEpoch', () => {
      it('moves CREATED to STREAMING and issues 1, then 2', async () => {
        const repository = await createRepository();
        const session = await create(repository, ALICE);

        expect(await repository.allocateStreamEpoch(ALICE, session.sessionId)).toEqual({
          status: 'ALLOCATED',
          streamEpoch: 1,
          languageCode: 'en-US',
        });
        const second = await repository.allocateStreamEpoch(ALICE, session.sessionId);
        expect(second.status === 'ALLOCATED' && second.streamEpoch).toBe(2);

        const after = await repository.getSession(ALICE, session.sessionId);
        expect(after.status === 'FOUND' && after.session).toMatchObject({
          state: 'STREAMING',
          streamEpoch: 2,
        });
      });

      it('never issues the same epoch to concurrent requests', async () => {
        const repository = await createRepository();
        const session = await create(repository, ALICE);
        const results = await Promise.all(
          Array.from({ length: 5 }, () => repository.allocateStreamEpoch(ALICE, session.sessionId)),
        );
        const epochs = results.map((r) => (r.status === 'ALLOCATED' ? r.streamEpoch : -1));
        expect(new Set(epochs).size).toBe(5);
        expect(Math.min(...epochs)).toBeGreaterThan(0);
      });

      it('returns NOT_FOUND for another owner and STATE_CONFLICT once completed', async () => {
        const repository = await createRepository();
        const session = await create(repository, ALICE);
        expect(await repository.allocateStreamEpoch(BOB, session.sessionId)).toEqual({
          status: 'NOT_FOUND',
        });
        await repository.completeSession(ALICE, session.sessionId, tick());
        expect(await repository.allocateStreamEpoch(ALICE, session.sessionId)).toEqual({
          status: 'STATE_CONFLICT',
        });
      });
    });

    describe('saveSegments', () => {
      it('saves a new segment, then treats an identical retry as a duplicate', async () => {
        const repository = await createRepository();
        const session = await streaming(repository);

        const first = await repository.saveSegments(ALICE, session.sessionId, [segment()], tick());
        const retry = await repository.saveSegments(ALICE, session.sessionId, [segment()], tick());

        expect(first).toEqual({
          status: 'PROCESSED',
          results: [{ streamEpoch: 1, resultId: 'r-1', status: 'SAVED' }],
        });
        expect(retry).toEqual({
          status: 'PROCESSED',
          results: [{ streamEpoch: 1, resultId: 'r-1', status: 'DUPLICATE' }],
        });
      });

      it('rejects a conflicting reuse of an identity and never overwrites the stored text', async () => {
        const repository = await createRepository();
        const session = await streaming(repository);
        await repository.saveSegments(ALICE, session.sessionId, [segment()], tick());

        const conflict = await repository.saveSegments(
          ALICE,
          session.sessionId,
          [segment({ text: 'tampered' })],
          tick(),
        );

        expect(conflict).toEqual({
          status: 'PROCESSED',
          results: [
            { streamEpoch: 1, resultId: 'r-1', status: 'REJECTED', reason: 'IDENTITY_CONFLICT' },
          ],
        });
        const stored = await repository.listSegments(ALICE, session.sessionId, { limit: 10 });
        expect(stored.status === 'PAGE' && stored.page.items[0]?.text).toBe('hello');
      });

      it('rejects an epoch that has not been issued yet', async () => {
        const repository = await createRepository();
        const session = await streaming(repository);
        const result = await repository.saveSegments(
          ALICE,
          session.sessionId,
          [segment({ streamEpoch: 2 })],
          tick(),
        );
        expect(result).toEqual({
          status: 'PROCESSED',
          results: [
            { streamEpoch: 2, resultId: 'r-1', status: 'REJECTED', reason: 'EPOCH_NOT_ISSUED' },
          ],
        });
      });

      it('still accepts finals from an earlier epoch after a reconnect', async () => {
        const repository = await createRepository();
        const session = await streaming(repository);
        await repository.allocateStreamEpoch(ALICE, session.sessionId); // reconnect: epoch 2

        const late = await repository.saveSegments(
          ALICE,
          session.sessionId,
          [segment({ streamEpoch: 1, resultId: 'late' })],
          tick(),
        );
        expect(late.status === 'PROCESSED' && late.results[0]?.status).toBe('SAVED');
      });

      it('returns one result per segment, in input order, for a mixed batch', async () => {
        const repository = await createRepository();
        const session = await streaming(repository);
        await repository.saveSegments(ALICE, session.sessionId, [segment()], tick());

        const result = await repository.saveSegments(
          ALICE,
          session.sessionId,
          [segment({ resultId: 'r-2' }), segment(), segment({ resultId: 'r-3', streamEpoch: 9 })],
          tick(),
        );

        expect(result.status === 'PROCESSED' && result.results.map((r) => r.status)).toEqual([
          'SAVED',
          'DUPLICATE',
          'REJECTED',
        ]);
      });

      it('accepts segments only while STREAMING', async () => {
        const repository = await createRepository();
        const created = await create(repository, ALICE);
        expect(
          await repository.saveSegments(ALICE, created.sessionId, [segment()], tick()),
        ).toEqual({ status: 'STATE_CONFLICT' });

        const session = await streaming(repository);
        await repository.completeSession(ALICE, session.sessionId, tick());
        expect(
          await repository.saveSegments(ALICE, session.sessionId, [segment()], tick()),
        ).toEqual({ status: 'STATE_CONFLICT' });
      });

      it('cannot save into another owner’s session', async () => {
        const repository = await createRepository();
        const session = await streaming(repository);
        expect(await repository.saveSegments(BOB, session.sessionId, [segment()], tick())).toEqual({
          status: 'NOT_FOUND',
        });
      });
    });

    describe('listSegments', () => {
      it('orders by epoch, then start time, then result ID, with client-uploaded provenance', async () => {
        const repository = await createRepository();
        const session = await streaming(repository);
        await repository.allocateStreamEpoch(ALICE, session.sessionId);
        await repository.saveSegments(
          ALICE,
          session.sessionId,
          [
            segment({ streamEpoch: 2, resultId: 'a', startMs: 0, endMs: 10 }),
            segment({ streamEpoch: 1, resultId: 'b', startMs: 500, endMs: 900 }),
            segment({ streamEpoch: 1, resultId: 'z', startMs: 100, endMs: 200 }),
            segment({ streamEpoch: 1, resultId: 'y', startMs: 100, endMs: 200 }),
          ],
          tick(),
        );

        const result = await repository.listSegments(ALICE, session.sessionId, { limit: 10 });

        if (result.status !== 'PAGE') throw new Error('expected a page');
        const page = savedSegmentPageSchema.parse(result.page);
        expect(page.items.map((s) => `${s.streamEpoch}:${s.resultId}`)).toEqual([
          '1:y',
          '1:z',
          '1:b',
          '2:a',
        ]);
        expect(page.items.every((s) => s.provenance === 'client-uploaded')).toBe(true);
      });

      it('pages through every segment exactly once', async () => {
        const repository = await createRepository();
        const session = await streaming(repository);
        const batch = Array.from({ length: 5 }, (_, index) =>
          segment({ resultId: `r-${index}`, startMs: index * 100, endMs: index * 100 + 50 }),
        );
        await repository.saveSegments(ALICE, session.sessionId, batch, tick());

        const seen: string[] = [];
        let cursor: string | undefined;
        for (let pages = 0; pages < 10; pages += 1) {
          const result = await repository.listSegments(ALICE, session.sessionId, {
            limit: 2,
            ...(cursor === undefined ? {} : { cursor }),
          });
          if (result.status !== 'PAGE') throw new Error('expected a page');
          seen.push(...result.page.items.map((s) => s.resultId));
          cursor = result.page.nextCursor;
          if (cursor === undefined) break;
        }
        expect(seen).toEqual(['r-0', 'r-1', 'r-2', 'r-3', 'r-4']);
      });

      it('returns NOT_FOUND for another owner', async () => {
        const repository = await createRepository();
        const session = await streaming(repository);
        expect(await repository.listSegments(BOB, session.sessionId, { limit: 10 })).toEqual({
          status: 'NOT_FOUND',
        });
      });
    });

    describe('completeSession', () => {
      it('completes a streaming session and is idempotent', async () => {
        const repository = await createRepository();
        const session = await streaming(repository);
        const now = tick();

        const first = await repository.completeSession(ALICE, session.sessionId, now);
        const again = await repository.completeSession(ALICE, session.sessionId, tick());

        expect(first.status).toBe('COMPLETED');
        if (first.status !== 'COMPLETED') return;
        expect(first.session).toMatchObject({ state: 'COMPLETED', completedAt: now });
        expect(again).toEqual(first);
      });

      it('can complete a session that never streamed', async () => {
        const repository = await createRepository();
        const session = await create(repository, ALICE);
        const result = await repository.completeSession(ALICE, session.sessionId, tick());
        expect(result.status === 'COMPLETED' && result.session.streamEpoch).toBe(0);
      });

      it('returns NOT_FOUND for another owner', async () => {
        const repository = await createRepository();
        const session = await create(repository, ALICE);
        expect(await repository.completeSession(BOB, session.sessionId, tick())).toEqual({
          status: 'NOT_FOUND',
        });
      });
    });

    describe('deleteSession', () => {
      it('denies every later operation on the deleted session', async () => {
        const repository = await createRepository();
        const session = await streaming(repository);
        await repository.saveSegments(ALICE, session.sessionId, [segment()], tick());

        expect(await repository.deleteSession(ALICE, session.sessionId)).toEqual({
          status: 'DELETED',
        });

        const id = session.sessionId;
        const notFound = { status: 'NOT_FOUND' };
        expect(await repository.getSession(ALICE, id)).toEqual(notFound);
        expect(await repository.listSegments(ALICE, id, { limit: 10 })).toEqual(notFound);
        expect(await repository.allocateStreamEpoch(ALICE, id)).toEqual(notFound);
        expect(await repository.saveSegments(ALICE, id, [segment()], tick())).toEqual(notFound);
        expect(await repository.renameSession(ALICE, id, 'x', tick())).toEqual(notFound);
        expect(await repository.completeSession(ALICE, id, tick())).toEqual(notFound);
        expect(await repository.deleteSession(ALICE, id)).toEqual(notFound);

        const list = await repository.listSessions(ALICE, { limit: 10 });
        expect(list.status === 'PAGE' && list.page.items.map((s) => s.sessionId)).not.toContain(id);
      });

      it('cannot delete another owner’s session', async () => {
        const repository = await createRepository();
        const session = await create(repository, ALICE);
        expect(await repository.deleteSession(BOB, session.sessionId)).toEqual({
          status: 'NOT_FOUND',
        });
        expect((await repository.getSession(ALICE, session.sessionId)).status).toBe('FOUND');
      });
    });
  });
}
