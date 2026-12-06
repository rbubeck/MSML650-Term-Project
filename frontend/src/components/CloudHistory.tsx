import { useEffect, useRef, useState } from 'react';
import { transcriptLines, type SessionDetail } from '@live-transcription/contracts';
import { Download } from 'lucide-react';
import { cognitoAuth } from '../auth/cognito';
import { downloadText } from '../lib/downloadText';
import { sourceLabel } from '../lib/sourceLabels';
import { formatHistoryTranscript } from '../lib/transcriptText';
import { config } from '../config';
import { TeamApi } from '../services/teamApi';
import { ContinuousTranscript } from './ContinuousTranscript';
import { RecordingSummary, RecordingViewTabs, type RecordingView } from './RecordingSummary';
import './cloudHistory.css';

const api = new TeamApi(config.apiBaseUrl, cognitoAuth.getAccessToken);
const recordingTime = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' });
const sessionDateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

function sessionLabel({ title, createdAt }: { title: string; createdAt: string }) {
  const created = new Date(createdAt);
  return title === 'Untitled session'
    ? {
        title: `Recording at ${recordingTime.format(created)}`,
        date: sessionDateTime.format(created),
      }
    : { title, date: sessionDateTime.format(created) };
}

function CloudTranscript({
  sessionId,
  displayName,
}: {
  sessionId: string;
  displayName?: string | undefined;
}) {
  const [view, setView] = useState<RecordingView>('transcript');
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [cursor, setCursor] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState(false);
  const downloadRef = useRef<AbortController | null>(null);

  useEffect(() => () => downloadRef.current?.abort(), []);

  useEffect(() => {
    let current = true;
    void api.getSession(sessionId, cursor).then(
      (page) => {
        if (!current) return;
        setDetail((previous) =>
          cursor && previous
            ? {
                ...page,
                segments: {
                  ...page.segments,
                  items: [...previous.segments.items, ...page.segments.items],
                },
              }
            : page,
        );
        setLoading(false);
      },
      (reason: unknown) => {
        if (!current) return;
        const message = reason instanceof Error ? reason.message : '';
        setError(
          /^API request failed \(\d{3}\)\.$/.test(message) ||
            message === 'The transcript history response was invalid.'
            ? message
            : 'Check your connection and try again.',
        );
        setLoading(false);
      },
    );
    return () => {
      current = false;
    };
  }, [sessionId, cursor, attempt]);

  const captions =
    detail?.segments.items.map((segment) => ({
      id: `${segment.streamEpoch}:${segment.resultId}`,
      speaker: segment.source ? sourceLabel(segment.source, displayName) : 'Source not saved',
      lines: transcriptLines(
        segment,
        segment.source ? sourceLabel(segment.source, displayName) : undefined,
      ),
      timestampMs: segment.startMs,
      text: segment.text,
      phase: 'save-acknowledged' as const,
      streamEpoch: segment.streamEpoch,
      streamOffsetMs: segment.streamOffsetMs,
    })) ?? [];
  const label = detail && sessionLabel(detail);
  const canSummarize = Boolean(
    detail?.completedAt && (captions.length > 0 || detail.segments.nextCursor),
  );
  const showingSummary = canSummarize && view === 'summary';

  async function downloadTranscript(format: 'txt' | 'md') {
    if (!detail || !label || downloadRef.current) return;
    const controller = new AbortController();
    downloadRef.current = controller;
    setDownloading(true);
    setDownloadError(false);
    try {
      const segments = await api.getTranscriptSegments(
        sessionId,
        detail.segments,
        controller.signal,
      );
      controller.signal.throwIfAborted();
      const text = formatHistoryTranscript(segments);
      // Blank lines preserve speaker-turn boundaries in Markdown renderers.
      downloadText(label.title, format === 'md' ? text.split('\n').join('\n\n') : text, format);
    } catch {
      if (!controller.signal.aborted) setDownloadError(true);
    } finally {
      downloadRef.current = null;
      if (!controller.signal.aborted) setDownloading(false);
    }
  }

  return (
    <>
      {detail && label && (
        <>
          <header className="cloud-history-heading">
            <div>
              <h2>{label.title}</h2>
              <p>
                <time dateTime={detail.createdAt}>{label.date}</time> · {detail.languageCode}
              </p>
            </div>
            <button
              type="button"
              className="secondary small cloud-history-download"
              disabled={
                downloading || (!detail.segments.items.length && !detail.segments.nextCursor)
              }
              onClick={() => void downloadTranscript('txt')}
            >
              <Download size={15} aria-hidden="true" />
              {downloading ? 'Preparing download…' : 'Download TXT'}
            </button>
            <button
              type="button"
              className="secondary small cloud-history-download"
              disabled={
                downloading || (!detail.segments.items.length && !detail.segments.nextCursor)
              }
              onClick={() => void downloadTranscript('md')}
            >
              <Download size={15} aria-hidden="true" /> Download MD
            </button>
          </header>
          {downloadError && (
            <p className="padded-muted" role="alert">
              Could not download the full transcript. Please try again.
            </p>
          )}
          {canSummarize && (
            <div className="history-recording-view-bar">
              <RecordingViewTabs view={view} onChange={setView} />
            </div>
          )}
          {canSummarize && (
            <div className="recording-summary-panel" hidden={!showingSummary}>
              <RecordingSummary key={sessionId} sessionId={sessionId} />
            </div>
          )}
          {captions.length > 0 ? (
            <div
              className="cloud-history-reader recording-transcript-panel"
              hidden={showingSummary}
            >
              <ContinuousTranscript captions={captions} context="history" />
            </div>
          ) : (
            !showingSummary && <p className="padded-muted">No saved text yet.</p>
          )}
        </>
      )}
      {!showingSummary && loading && (
        <p className="padded-muted" role="status">
          Loading transcript…
        </p>
      )}
      {!showingSummary && error && (
        <p className="padded-muted" role="alert">
          Could not load the transcript. {error}
        </p>
      )}
      {!showingSummary && !loading && (error || detail?.segments.nextCursor) && (
        <button
          className="secondary small cloud-history-action"
          onClick={() => {
            setLoading(true);
            setError(undefined);
            if (error) setAttempt((previous) => previous + 1);
            else setCursor(detail?.segments.nextCursor);
          }}
        >
          {error ? 'Retry' : 'Load more text'}
        </button>
      )}
    </>
  );
}

export function CloudHistory({
  initialSessionId,
  displayName,
  onOpenLibrary,
}: {
  initialSessionId: string;
  displayName?: string | undefined;
  onOpenLibrary: () => void;
}) {
  return (
    <div className="history-layout cloud-history library-reader-only">
      <section className="panel history-detail" aria-label="Saved transcript">
        {initialSessionId ? (
          <CloudTranscript
            key={initialSessionId}
            sessionId={initialSessionId}
            displayName={displayName}
          />
        ) : (
          <div className="library-empty">
            <p>Select a recording from Transcript library.</p>
            <button type="button" className="secondary small" onClick={onOpenLibrary}>
              Open recordings
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
