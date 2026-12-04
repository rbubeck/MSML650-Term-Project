import { useEffect, useState } from 'react';
import { FileText, Trash2 } from 'lucide-react';
import type { SessionDetail, SessionPage } from '@live-transcription/contracts';
import { cognitoAuth } from '../auth/cognito';
import { config } from '../config';
import { TeamApi } from '../services/teamApi';
import { ContinuousTranscript } from './ContinuousTranscript';
import './cloudHistory.css';

const api = new TeamApi(config.apiBaseUrl, cognitoAuth.getAccessToken);
const recordingTime = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' });
const recordingDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const sessionDateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

function sessionLabel({ title, createdAt }: { title: string; createdAt: string }) {
  const created = new Date(createdAt);
  return title === 'Untitled session'
    ? {
        title: `Recording at ${recordingTime.format(created)}`,
        date: recordingDate.format(created),
      }
    : { title, date: sessionDateTime.format(created) };
}

function CloudTranscript({
  sessionId,
  deleting,
  deleteError,
  onDelete,
}: {
  sessionId: string;
  deleting: boolean;
  deleteError: boolean;
  onDelete: () => void;
}) {
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [cursor, setCursor] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();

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
      speaker: 'Speaker',
      timestampMs: segment.startMs,
      text: segment.text,
      phase: 'save-acknowledged' as const,
      streamEpoch: segment.streamEpoch,
    })) ?? [];
  const label = detail && sessionLabel(detail);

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
              className="secondary small danger-outline cloud-history-delete"
              disabled={deleting}
              onClick={onDelete}
            >
              <Trash2 size={15} aria-hidden="true" />
              {deleting ? 'Deleting…' : 'Delete transcript'}
            </button>
          </header>
          {captions.length > 0 ? (
            <div className="cloud-history-reader">
              <ContinuousTranscript captions={captions} context="history" />
            </div>
          ) : (
            <p className="padded-muted">No saved text yet.</p>
          )}
        </>
      )}
      {loading && (
        <p className="padded-muted" role="status">
          Loading transcript…
        </p>
      )}
      {error && (
        <p className="padded-muted" role="alert">
          Could not load the transcript. {error}
        </p>
      )}
      {deleteError && (
        <p className="padded-muted" role="alert">
          Could not confirm deletion. Try deleting again or refresh History to check.
        </p>
      )}
      {!loading && (error || detail?.segments.nextCursor) && (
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
  onSessionDeleted,
}: {
  initialSessionId: string;
  onSessionDeleted: (sessionId: string) => void;
}) {
  const [selectedSessionId, setSessionId] = useState(initialSessionId);
  const [page, setPage] = useState<SessionPage | null>(null);
  const [cursor, setCursor] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState(false);

  useEffect(() => {
    let current = true;
    void api.listSessions(cursor).then(
      (next) => {
        if (!current) return;
        setPage((previous) =>
          cursor && previous ? { ...next, items: [...previous.items, ...next.items] } : next,
        );
        setLoading(false);
      },
      () => {
        if (!current) return;
        setError(true);
        setLoading(false);
      },
    );
    return () => {
      current = false;
    };
  }, [cursor, attempt]);

  const sessionId = selectedSessionId || page?.items[0]?.sessionId;

  async function deleteTranscript(id: string) {
    if (deleting || !window.confirm('Permanently delete this transcript and its saved export?'))
      return;

    setDeleting(true);
    setDeleteError(false);
    try {
      await api.deleteSession(id);
      setPage((previous) =>
        previous ? { items: previous.items.filter((session) => session.sessionId !== id) } : null,
      );
      setSessionId('');
      setCursor(undefined);
      setLoading(true);
      setError(false);
      setAttempt((previous) => previous + 1);
      onSessionDeleted(id);
    } catch {
      setDeleteError(true);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <>
      <div className="page-heading">
        <h1>Transcript history</h1>
      </div>
      <div className="history-layout cloud-history">
        <section className="panel history-list" aria-label="Saved sessions">
          <div className="history-items">
            {page?.items.map((session) => {
              const label = sessionLabel(session);
              return (
                <button
                  type="button"
                  className={`history-item ${sessionId === session.sessionId ? 'active' : ''}`}
                  key={session.sessionId}
                  aria-pressed={sessionId === session.sessionId}
                  disabled={deleting}
                  onClick={() => {
                    setDeleteError(false);
                    setSessionId(session.sessionId);
                  }}
                >
                  <span className="history-icon">
                    <FileText size={19} />
                  </span>
                  <span className="history-label">
                    <strong>{label.title}</strong>
                    <small>
                      <time dateTime={session.createdAt}>{label.date}</time>
                    </small>
                  </span>
                </button>
              );
            })}
            {loading && (
              <p className="padded-muted" role="status">
                Loading sessions…
              </p>
            )}
            {error && (
              <p className="padded-muted" role="alert">
                Could not load sessions.
              </p>
            )}
            {!loading && !error && page?.items.length === 0 && (
              <p className="padded-muted">No saved sessions yet.</p>
            )}
            {!loading && (error || page?.nextCursor) && (
              <button
                className="secondary small"
                onClick={() => {
                  setLoading(true);
                  setError(false);
                  if (error) setAttempt((previous) => previous + 1);
                  else setCursor(page?.nextCursor);
                }}
              >
                {error ? 'Retry' : 'Load more sessions'}
              </button>
            )}
          </div>
        </section>
        <section className="panel history-detail" aria-label="Saved transcript">
          {sessionId ? (
            <CloudTranscript
              key={sessionId}
              sessionId={sessionId}
              deleting={deleting}
              deleteError={deleteError}
              onDelete={() => void deleteTranscript(sessionId)}
            />
          ) : (
            <p className="padded-muted">
              {loading ? 'Loading transcript history…' : 'Your transcripts will appear here.'}
            </p>
          )}
        </section>
      </div>
    </>
  );
}
