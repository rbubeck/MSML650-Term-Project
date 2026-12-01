import type {
  ErrorCode,
  FinalSegment,
  SavedSegment,
  SegmentResult,
  Session,
} from '@live-transcription/contracts';
import type {
  AdmissionDecision,
  AllocateStreamResult,
  Clock,
  CompleteSessionResult,
  CreateSessionResult,
  DeleteSessionResult,
  IdGenerator,
  IdempotencyInput,
  ListSegmentsResult,
  ListSessionsResult,
  LogEvent,
  Logger,
  NewSession,
  PageRequest,
  RateLimiter,
  SaveSegmentsResult,
  SessionLookupResult,
  SessionRepository,
  SignTranscribeUrlInput,
  TranscribeUrlSigner,
} from '../ports.js';

/**
 * Deterministic fakes for tests. This file is test support only: it is excluded
 * from the build output and must never be imported by production code.
 * Fixtures use synthetic values only, never real credentials or user data.
 */

export class FixedClock implements Clock {
  constructor(private current: Date) {}
  now(): Date {
    return new Date(this.current.getTime());
  }
  advance(milliseconds: number): void {
    this.current = new Date(this.current.getTime() + milliseconds);
  }
}

export interface FakeSession {
  readonly ownerId: string;
  readonly languageCode: string;
  state: 'CREATED' | 'STREAMING' | 'COMPLETED' | 'DELETING' | 'FAILED';
  streamEpoch: number;
  /** Optional so existing tests can seed a session with only the fields above. */
  title?: string;
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string;
}

/** Defaults for sessions seeded through `add()` without timestamps or a title. */
const SEED_TIME = '2026-01-01T00:00:00Z';
const SEED_TITLE = 'Untitled session';

interface IdempotencyRecord {
  readonly fingerprint: string;
  /** The response first returned, so a replay is byte-for-byte the original. */
  readonly session: Session;
}

interface PagePosition {
  readonly owner: string;
  readonly sortKey: readonly (string | number)[];
}

function compareKeys(a: readonly (string | number)[], b: readonly (string | number)[]): number {
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index];
    const right = b[index];
    if (left === right) continue;
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

/** Opaque cursors: base64url JSON bound to the owner, so they cannot be replayed across users. */
function encodeCursor(position: PagePosition): string {
  return Buffer.from(JSON.stringify(position), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string, owner: string): PagePosition | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return null;
    const position = parsed as Partial<PagePosition>;
    if (position.owner !== owner || !Array.isArray(position.sortKey)) return null;
    return { owner, sortKey: position.sortKey };
  } catch {
    return null;
  }
}

/**
 * Generic bounded pagination over items already sorted by `sortKey` ascending.
 * The cursor is the sort key of the last item returned.
 */
function paginate<T>(
  items: readonly T[],
  sortKey: (item: T) => readonly (string | number)[],
  owner: string,
  page: PageRequest,
): { readonly items: T[]; readonly nextCursor?: string } | null {
  let start = 0;
  if (page.cursor !== undefined) {
    const position = decodeCursor(page.cursor, owner);
    if (position === null) return null;
    start = items.findIndex((item) => compareKeys(sortKey(item), position.sortKey) > 0);
    if (start === -1) start = items.length;
  }
  const slice = items.slice(start, start + page.limit);
  const last = slice.at(-1);
  const hasMore = start + slice.length < items.length;
  return hasMore && last !== undefined
    ? { items: slice, nextCursor: encodeCursor({ owner, sortKey: sortKey(last) }) }
    : { items: slice };
}

/**
 * In-memory reference implementation of `SessionRepository`. It defines the
 * behavior the DynamoDB adapter must match; both run the same conformance suite.
 *
 * `add()` and the public `sessions` map stay available so existing tests can seed
 * and inspect state directly.
 */
export class FakeSessionRepository implements SessionRepository {
  readonly sessions = new Map<string, FakeSession>();
  /** Keyed by session ID, then by `${streamEpoch}#${resultId}`. */
  readonly segments = new Map<string, Map<string, SavedSegment>>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();
  failWith: Error | null = null;

  add(sessionId: string, session: FakeSession): void {
    this.sessions.set(sessionId, session);
  }

  /** The session if it exists, belongs to `ownerId`, and is readable; otherwise undefined. */
  private owned(ownerId: string, sessionId: string): FakeSession | undefined {
    const session = this.sessions.get(sessionId);
    if (session === undefined || session.ownerId !== ownerId || session.state === 'DELETING') {
      return undefined;
    }
    return session;
  }

  private toSession(sessionId: string, session: FakeSession): Session {
    return {
      sessionId,
      title: session.title ?? SEED_TITLE,
      languageCode: session.languageCode,
      state: session.state,
      streamEpoch: session.streamEpoch,
      createdAt: session.createdAt ?? SEED_TIME,
      updatedAt: session.updatedAt ?? session.createdAt ?? SEED_TIME,
      ...(session.completedAt === undefined ? {} : { completedAt: session.completedAt }),
    };
  }

  private run<T>(operation: () => T): Promise<T> {
    if (this.failWith) return Promise.reject(this.failWith);
    try {
      return Promise.resolve(operation());
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error('Fake repository failure.'));
    }
  }

  createSession(
    ownerId: string,
    input: NewSession,
    idempotency: IdempotencyInput,
  ): Promise<CreateSessionResult> {
    return this.run(() => {
      const idempotencyKey = `${ownerId}\u0000${idempotency.key}`;
      const previous = this.idempotency.get(idempotencyKey);
      if (previous !== undefined) {
        return previous.fingerprint === idempotency.fingerprint
          ? { status: 'REPLAYED', session: previous.session }
          : { status: 'IDEMPOTENCY_CONFLICT' };
      }
      if (this.sessions.has(input.sessionId)) {
        // Generated IDs must be unique. A collision is a storage-level failure.
        throw new Error('Session ID already exists.');
      }
      const record: FakeSession = {
        ownerId,
        languageCode: input.languageCode,
        state: 'CREATED',
        streamEpoch: 0,
        title: input.title,
        createdAt: input.now,
        updatedAt: input.now,
      };
      this.sessions.set(input.sessionId, record);
      const session = this.toSession(input.sessionId, record);
      this.idempotency.set(idempotencyKey, { fingerprint: idempotency.fingerprint, session });
      return { status: 'CREATED', session };
    });
  }

  getSession(ownerId: string, sessionId: string): Promise<SessionLookupResult> {
    return this.run(() => {
      const session = this.owned(ownerId, sessionId);
      return session === undefined
        ? { status: 'NOT_FOUND' }
        : { status: 'FOUND', session: this.toSession(sessionId, session) };
    });
  }

  listSessions(ownerId: string, page: PageRequest): Promise<ListSessionsResult> {
    return this.run(() => {
      const owned = [...this.sessions.entries()]
        .filter(([, session]) => session.ownerId === ownerId && session.state !== 'DELETING')
        .map(([sessionId, session]) => this.toSession(sessionId, session));
      // Newest first: sort by createdAt descending, then sessionId descending as a tie-breaker.
      // Expressed as an ascending sort over inverted keys so pagination can use one comparator.
      const sortKey = (session: Session): readonly (string | number)[] => [
        -Date.parse(session.createdAt),
        invert(session.sessionId),
      ];
      owned.sort((a, b) => compareKeys(sortKey(a), sortKey(b)));
      const result = paginate(owned, sortKey, ownerId, page);
      if (result === null) return { status: 'INVALID_CURSOR' };
      return { status: 'PAGE', page: result };
    });
  }

  renameSession(
    ownerId: string,
    sessionId: string,
    title: string,
    now: string,
  ): Promise<SessionLookupResult> {
    return this.run(() => {
      const session = this.owned(ownerId, sessionId);
      if (session === undefined) return { status: 'NOT_FOUND' };
      session.title = title;
      session.updatedAt = now;
      return { status: 'FOUND', session: this.toSession(sessionId, session) };
    });
  }

  allocateStreamEpoch(ownerId: string, sessionId: string): Promise<AllocateStreamResult> {
    return this.run(() => {
      const session = this.owned(ownerId, sessionId);
      if (session === undefined) return { status: 'NOT_FOUND' };
      if (session.state !== 'CREATED' && session.state !== 'STREAMING') {
        return { status: 'STATE_CONFLICT' };
      }
      session.streamEpoch += 1;
      session.state = 'STREAMING';
      return {
        status: 'ALLOCATED',
        streamEpoch: session.streamEpoch,
        languageCode: session.languageCode,
      };
    });
  }

  saveSegments(
    ownerId: string,
    sessionId: string,
    segments: readonly FinalSegment[],
    now: string,
  ): Promise<SaveSegmentsResult> {
    return this.run(() => {
      const session = this.owned(ownerId, sessionId);
      if (session === undefined) return { status: 'NOT_FOUND' };
      if (session.state !== 'STREAMING') return { status: 'STATE_CONFLICT' };

      let stored = this.segments.get(sessionId);
      if (stored === undefined) {
        stored = new Map();
        this.segments.set(sessionId, stored);
      }
      const results: SegmentResult[] = segments.map((segment) => {
        const identity = { streamEpoch: segment.streamEpoch, resultId: segment.resultId };
        if (segment.streamEpoch > session.streamEpoch) {
          return { ...identity, status: 'REJECTED', reason: 'EPOCH_NOT_ISSUED' };
        }
        const key = `${segment.streamEpoch}#${segment.resultId}`;
        const existing = stored.get(key);
        if (existing !== undefined) {
          const identical =
            existing.text === segment.text &&
            existing.startMs === segment.startMs &&
            existing.endMs === segment.endMs;
          return identical
            ? { ...identity, status: 'DUPLICATE' }
            : { ...identity, status: 'REJECTED', reason: 'IDENTITY_CONFLICT' };
        }
        stored.set(key, {
          streamEpoch: segment.streamEpoch,
          resultId: segment.resultId,
          startMs: segment.startMs,
          endMs: segment.endMs,
          text: segment.text,
          provenance: 'client-uploaded',
        });
        return { ...identity, status: 'SAVED' };
      });
      session.updatedAt = now;
      return { status: 'PROCESSED', results };
    });
  }

  listSegments(ownerId: string, sessionId: string, page: PageRequest): Promise<ListSegmentsResult> {
    return this.run(() => {
      if (this.owned(ownerId, sessionId) === undefined) return { status: 'NOT_FOUND' };
      const sortKey = (segment: SavedSegment): readonly (string | number)[] => [
        segment.streamEpoch,
        segment.startMs,
        segment.resultId,
      ];
      const all = [...(this.segments.get(sessionId)?.values() ?? [])].sort((a, b) =>
        compareKeys(sortKey(a), sortKey(b)),
      );
      // Cursors are bound to owner + session so one session's cursor cannot page another.
      const result = paginate(all, sortKey, `${ownerId}\u0000${sessionId}`, page);
      if (result === null) return { status: 'INVALID_CURSOR' };
      return { status: 'PAGE', page: result };
    });
  }

  completeSession(ownerId: string, sessionId: string, now: string): Promise<CompleteSessionResult> {
    return this.run(() => {
      const session = this.owned(ownerId, sessionId);
      if (session === undefined) return { status: 'NOT_FOUND' };
      if (session.state === 'COMPLETED') {
        return { status: 'COMPLETED', session: this.toSession(sessionId, session) };
      }
      if (session.state !== 'CREATED' && session.state !== 'STREAMING') {
        return { status: 'STATE_CONFLICT' };
      }
      session.state = 'COMPLETED';
      session.completedAt = now;
      session.updatedAt = now;
      return { status: 'COMPLETED', session: this.toSession(sessionId, session) };
    });
  }

  deleteSession(ownerId: string, sessionId: string): Promise<DeleteSessionResult> {
    return this.run(() => {
      const session = this.owned(ownerId, sessionId);
      if (session === undefined) return { status: 'NOT_FOUND' };
      // Deny reads first, then remove. The fake does both at once; a real adapter
      // may remove segments afterwards, but reads must already be denied.
      session.state = 'DELETING';
      this.segments.delete(sessionId);
      this.sessions.delete(sessionId);
      return { status: 'DELETED' };
    });
  }
}

/** Inverts a string's ordering so an ascending sort yields descending order. */
function invert(value: string): string {
  return [...value]
    .map((character) => String.fromCharCode(0xffff - character.charCodeAt(0)))
    .join('');
}

/** Predictable IDs for tests: `sess_test_1`, `sess_test_2`, ... */
export class SequentialIdGenerator implements IdGenerator {
  private counter = 0;
  newSessionId(): string {
    this.counter += 1;
    return `sess_test_${this.counter}`;
  }
}

export const FAKE_TRANSCRIBE_HOST = 'transcribestreaming.us-east-1.amazonaws.com:8443';

/** Signer that records its inputs and returns a distinct, schema-valid URL per call. */
export class FakeSigner implements TranscribeUrlSigner {
  readonly calls: SignTranscribeUrlInput[] = [];
  nextResult: string | Error | null = null;

  sign(input: SignTranscribeUrlInput): Promise<string> {
    this.calls.push(input);
    if (this.nextResult instanceof Error) return Promise.reject(this.nextResult);
    if (typeof this.nextResult === 'string') return Promise.resolve(this.nextResult);
    return Promise.resolve(
      `wss://${FAKE_TRANSCRIBE_HOST}/stream-transcription-websocket?X-Amz-Signature=fake-signature-${this.calls.length}`,
    );
  }
}

export class FakeRateLimiter implements RateLimiter {
  readonly checked: string[] = [];
  decision: AdmissionDecision = 'ALLOW';

  check(ownerId: string): Promise<AdmissionDecision> {
    this.checked.push(ownerId);
    return Promise.resolve(this.decision);
  }
}

export interface LoggedEvent {
  readonly event: LogEvent;
  readonly code?: ErrorCode;
}

export class RecordingLogger implements Logger {
  readonly events: LoggedEvent[] = [];

  log(event: LogEvent, fields?: { readonly code?: ErrorCode }): void {
    this.events.push(fields?.code === undefined ? { event } : { event, code: fields.code });
  }
}
