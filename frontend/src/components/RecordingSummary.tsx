import { useCallback, useEffect, useRef, useState } from 'react';
import { FileText, Sparkles } from 'lucide-react';
import { cognitoAuth } from '../auth/cognito';
import { config } from '../config';
import { TeamApi } from '../services/teamApi';
import { SummaryMarkdown } from './SummaryMarkdown';
import { PanelDownload } from './PanelDownload';
import { downloadRecording, type DownloadFormat } from '../lib/recordingDownload';
import './recordingSummary.css';

const api = new TeamApi(config.apiBaseUrl, cognitoAuth.getAccessToken);

export type RecordingView = 'transcript' | 'summary';

export function RecordingViewTabs({
  view,
  onChange,
}: {
  view: RecordingView;
  onChange: (view: RecordingView) => void;
}) {
  return (
    <div className="recording-view-tabs" role="group" aria-label="Recording view">
      <button
        type="button"
        aria-pressed={view === 'transcript'}
        onClick={() => onChange('transcript')}
      >
        <FileText size={15} aria-hidden="true" /> Transcript
      </button>
      <button type="button" aria-pressed={view === 'summary'} onClick={() => onChange('summary')}>
        <Sparkles size={15} aria-hidden="true" /> Transcript + Summary
      </button>
    </div>
  );
}

export function RecordingSummary({
  sessionId,
  title = `Recording-${sessionId}`,
  autoGenerate = false,
  showDownload = false,
}: {
  sessionId: string;
  title?: string;
  autoGenerate?: boolean;
  showDownload?: boolean;
}) {
  const [summary, setSummary] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState(false);
  const summaryTextRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<
    'loading' | 'ready' | 'generating' | 'load-error' | 'generate-error'
  >('loading');
  const [attempt, setAttempt] = useState(0);
  const generation = useRef<AbortController | null>(null);
  const autoStarted = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    void api.getSummary(sessionId, controller.signal).then(
      (saved) => {
        if (controller.signal.aborted) return;
        setSummary(saved);
        setStatus('ready');
      },
      () => {
        if (!controller.signal.aborted) setStatus('load-error');
      },
    );
    return () => {
      controller.abort();
      generation.current?.abort();
    };
  }, [sessionId, attempt]);

  const generate = useCallback(async () => {
    if (generation.current) return;
    const controller = new AbortController();
    generation.current = controller;
    setStatus('generating');
    try {
      const saved = await api.generateSummary(sessionId, controller.signal);
      if (controller.signal.aborted) return;
      setSummary(saved);
      setStatus('ready');
    } catch {
      if (!controller.signal.aborted) setStatus('generate-error');
    } finally {
      generation.current = null;
    }
  }, [sessionId]);

  useEffect(() => {
    if (!autoGenerate || autoStarted.current || status !== 'ready') return;
    autoStarted.current = true;
    if (!summary) void generate();
  }, [autoGenerate, status, summary, generate]);

  async function downloadSummary(format: DownloadFormat) {
    if (!summary || downloading) return;
    setDownloading(true);
    setDownloadError(false);
    try {
      const text = format === 'md' ? summary : summaryTextRef.current?.innerText || summary;
      await downloadRecording(`${title}-summary`, text, format);
    } catch {
      setDownloadError(true);
    } finally {
      setDownloading(false);
    }
  }

  return (
    <section className="recording-summary-content" aria-label="Transcript summary">
      <div className="recording-pane-toolbar">
        <h3>AI summary</h3>
        {showDownload && (
          <PanelDownload
            label="summary"
            defaultFormat="md"
            disabled={!summary || downloading}
            onDownload={(format) => void downloadSummary(format)}
          />
        )}
      </div>
      <div className="recording-summary-scroll">
        {downloadError && <p role="alert">Could not download the summary. Please try again.</p>}
        {summary && (
          <div ref={summaryTextRef}>
            <SummaryMarkdown summary={summary} />
          </div>
        )}
        {status === 'loading' && <p role="status">Loading summary…</p>}
        {status === 'generating' && (
          <div className="recording-summary-progress" role="status">
            <span className="recording-summary-spinner" aria-hidden="true" />
            <div>
              <strong>Generating summary…</strong>
              <p>Reviewing your saved transcript.</p>
            </div>
          </div>
        )}
        {status === 'load-error' && (
          <>
            <p role="alert">Could not load the saved summary.</p>
            <button
              type="button"
              className="secondary small"
              onClick={() => {
                setStatus('loading');
                setAttempt((count) => count + 1);
              }}
            >
              Retry
            </button>
          </>
        )}
        {status === 'generate-error' && <p role="alert">Could not generate the summary.</p>}
        {!summary && status === 'ready' && (
          <p className="recording-summary-description">
            Generate a summary of this recording. Your original transcript stays unchanged.
          </p>
        )}
        {!summary && (status === 'ready' || status === 'generate-error') && (
          <button type="button" className="secondary small" onClick={() => void generate()}>
            <Sparkles size={16} aria-hidden="true" />
            {status === 'ready' ? 'Summarize' : 'Retry summary'}
          </button>
        )}
      </div>
    </section>
  );
}
