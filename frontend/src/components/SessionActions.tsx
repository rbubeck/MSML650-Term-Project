import { useEffect, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Copy, MoreHorizontal, Pencil, Trash2 } from 'lucide-react';
import type { Session } from '@live-transcription/contracts';
import { cognitoAuth } from '../auth/cognito';
import { config } from '../config';
import { TeamApi } from '../services/teamApi';
import './sessionActions.css';

export type SessionChange = { kind: 'rename'; session: Session } | { kind: 'delete'; id: string };

interface Props {
  session: Session;
  children: ReactNode;
  onChanged: (change: SessionChange) => void;
  onMessage: (message: string) => void;
  disabled?: boolean;
}

const api = new TeamApi(config.apiBaseUrl, cognitoAuth.getAccessToken);

export function SessionActions({
  session,
  children,
  onChanged,
  onMessage,
  disabled = false,
}: Props) {
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const pending = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!position) return;
    menu.current?.querySelector('button')?.focus();
    function dismiss(event: PointerEvent) {
      if (
        event.target instanceof Node &&
        !menu.current?.contains(event.target) &&
        !trigger.current?.contains(event.target)
      )
        setPosition(null);
    }
    function keydown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setPosition(null);
        trigger.current?.focus();
      }
    }
    const close = () => setPosition(null);
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', keydown);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', keydown);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [position]);

  function open(x: number, y: number) {
    if (disabled || pending.current) return;
    setPosition({
      x: Math.max(8, Math.min(x, window.innerWidth - 200)),
      y: Math.max(8, Math.min(y, window.innerHeight - 150)),
    });
  }

  function context(event: MouseEvent<HTMLDivElement>) {
    if (disabled || pending.current) return;
    event.preventDefault();
    open(event.clientX, event.clientY);
  }

  async function perform(action: 'rename' | 'copy' | 'delete') {
    if (disabled || pending.current) return;
    setPosition(null);
    trigger.current?.focus();
    let title = '';
    if (action === 'rename') {
      const entered = window.prompt('Rename transcript', session.title);
      if (entered === null) return;
      title = entered.trim();
      if (!title || title.length > 120) {
        onMessage('Enter a title between 1 and 120 characters.');
        return;
      }
      if (title === session.title) return;
    }
    if (action === 'delete' && !window.confirm(`Delete “${session.title}”? This cannot be undone.`))
      return;
    pending.current = true;
    setBusy(true);
    try {
      if (action === 'rename') {
        const updated = await api.renameSession(session.sessionId, { title });
        if (mounted.current) onChanged({ kind: 'rename', session: updated });
      } else if (action === 'delete') {
        await api.deleteSession(session.sessionId);
        if (mounted.current) onChanged({ kind: 'delete', id: session.sessionId });
      } else {
        // Fetch every page, not just the text currently visible in the reader.
        const lines: string[] = [];
        const seen = new Set<string>();
        let cursor: string | undefined;
        do {
          const detail = await api.getSession(session.sessionId, cursor);
          if (!mounted.current) return;
          lines.push(...detail.segments.items.map(({ text }) => text));
          cursor = detail.segments.nextCursor;
          if (cursor && seen.has(cursor)) throw new Error('Transcript pagination did not advance.');
          if (cursor) seen.add(cursor);
        } while (cursor);
        if (!mounted.current) return;
        await navigator.clipboard.writeText(lines.join('\n'));
        if (mounted.current) onMessage('Transcript copied.');
      }
    } catch (error) {
      if (!mounted.current) return;
      const status =
        error instanceof Error
          ? /API request failed \((\d{3})\)/.exec(error.message)?.[1]
          : undefined;
      const verb = action === 'copy' ? 'copy' : action;
      onMessage(
        status
          ? `Could not ${verb} transcript (HTTP ${status}). Retry or check the API route.`
          : `Could not ${verb} transcript. Check the connection, CORS or browser permissions and retry.`,
      );
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <div className="session-action-row" onContextMenu={context}>
      {children}
      <button
        ref={trigger}
        type="button"
        className="session-action-trigger"
        aria-label={`Actions for ${session.title}`}
        title="Session actions"
        aria-expanded={Boolean(position)}
        disabled={disabled || busy}
        onClick={(event) => {
          if (position) {
            setPosition(null);
            return;
          }
          const rect = event.currentTarget.getBoundingClientRect();
          open(rect.right - 192, rect.bottom + 4);
        }}
      >
        <MoreHorizontal size={17} aria-hidden="true" />
      </button>
      {position &&
        !disabled &&
        createPortal(
          <div
            className="session-action-menu"
            ref={menu}
            style={{ left: position.x, top: position.y }}
            role="group"
            aria-label="Session actions"
          >
            <button type="button" onClick={() => void perform('rename')}>
              <Pencil size={15} /> Rename
            </button>
            <button type="button" onClick={() => void perform('copy')}>
              <Copy size={15} /> Copy transcript
            </button>
            <button
              type="button"
              className="session-action-danger"
              onClick={() => void perform('delete')}
            >
              <Trash2 size={15} /> Delete
            </button>
          </div>,
          document.body,
        )}
    </div>
  );
}
