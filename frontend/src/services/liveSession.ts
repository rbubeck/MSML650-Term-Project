import type { FinalSegment } from '@live-transcription/contracts';
import type { TeamApi } from './teamApi.js';

type Phase = 'saving' | 'save-acknowledged' | 'save-failed';
type PendingFinal = {
  segment: FinalSegment;
  key: string;
  phase: Phase;
  report: (phase: Phase) => void;
};

/** One browser recording. Retries retain its creation key, ID, and final-upload keys. */
export class LiveSession {
  private readonly createKey: string;
  private sessionId?: string;
  private creating: Promise<string> | undefined;
  private readonly finals = new Map<string, PendingFinal>();
  private tail = Promise.resolve();
  private firstAudioAtMs?: number;

  constructor(
    private readonly api: Pick<TeamApi, 'createSession' | 'uploadFinalSegments'>,
    private readonly newKey: () => string = () => crypto.randomUUID(),
  ) {
    this.createKey = newKey();
  }

  startStreamClock(): number {
    const now = performance.now();
    this.firstAudioAtMs ??= now;
    return Math.round(now - this.firstAudioAtMs);
  }

  ensure(): Promise<string> {
    if (this.sessionId) return Promise.resolve(this.sessionId);
    this.creating ??= this.api
      .createSession({ languageCode: 'en-US' }, this.createKey)
      .then(({ sessionId }) => (this.sessionId = sessionId))
      .finally(() => {
        this.creating = undefined;
      });
    return this.creating;
  }

  get hasUnsavedFinals(): boolean {
    return [...this.finals.values()].some(({ phase }) => phase !== 'save-acknowledged');
  }

  get createdSessionId(): string | undefined {
    return this.sessionId;
  }

  saveFinal(segment: FinalSegment, report: PendingFinal['report']): void {
    const identity = `${segment.streamEpoch}:${segment.resultId}`;
    if (this.finals.has(identity)) return;
    const entry: PendingFinal = { segment, report, key: this.newKey(), phase: 'saving' };
    this.finals.set(identity, entry);
    this.enqueue(entry);
  }

  retryFailed(): void {
    for (const entry of this.finals.values()) {
      if (entry.phase === 'save-failed') this.enqueue(entry);
    }
  }

  settle(): Promise<void> {
    return this.tail;
  }

  private enqueue(entry: PendingFinal): void {
    entry.phase = 'saving';
    entry.report(entry.phase);
    this.tail = this.tail.then(async () => {
      try {
        if (!this.sessionId) throw new Error('Session creation has not completed.');
        const { segment } = entry;
        const { results } = await this.api.uploadFinalSegments(
          this.sessionId,
          { segments: [segment] },
          entry.key,
        );
        const result = results[0];
        if (
          results.length !== 1 ||
          result?.streamEpoch !== segment.streamEpoch ||
          result.resultId !== segment.resultId ||
          result.status === 'REJECTED'
        ) {
          throw new Error('The final save acknowledgment did not match the upload.');
        }
        entry.phase = 'save-acknowledged';
      } catch {
        entry.phase = 'save-failed';
      }
      entry.report(entry.phase);
    });
  }
}
