import { useEffect, useId, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Copy, MoreHorizontal, Pencil, Trash2 } from 'lucide-react';
import type { Session } from '@live-transcription/contracts';
import { cognitoAuth } from '../auth/cognito';
import { config } from '../config';
import { formatHistoryTranscript } from '../lib/transcriptText';
import { TeamApi } from '../services/teamApi';
import './sessionActions.css';

export type SessionChange = { kind: 'rename'; session: Session } | { kind: 'delete'; id: string };

interface Props {
  session: Session;
  displayTitle?: string;
  children: ReactNode;
  onChanged: (change: SessionChange) => void;
  onMessage: (message: string) => void;
  disabled?: boolean;
}

const api = new TeamApi(config.apiBaseUrl, cognitoAuth.getAccessToken);

export function SessionActions({
  session,
  displayTitle = session.title,
  children,
  onChanged,
  onMessage,
  disabled = false,
}: Props) {
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const renameInput = useRef<HTMLInputElement>(null);
  const deleteDialog = useRef<HTMLDialogElement>(null);
  const dialogTitleId = useId();
  const dialogDescriptionId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const pending = useRef(false);
  const copyRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      copyRef.current?.abort();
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

  useEffect(() => {
    if (!renaming) return;
    renameInput.current?.focus();
    renameInput.current?.select();
  }, [renaming]);

  useEffect(() => {
    if (!confirmDelete) return;
    const dialog = deleteDialog.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    dialog.querySelector<HTMLButtonElement>('[data-delete-cancel]')?.focus();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, [confirmDelete]);

  function restoreTriggerFocus() {
    requestAnimationFrame(() => {
      if (mounted.current) trigger.current?.focus();
    });
  }

  function beginRename() {
    if (disabled || pending.current) return;
    setPosition(null);
    setDraftTitle(displayTitle);
    setRenaming(true);
  }

  function cancelRename() {
    if (pending.current) return;
    setRenaming(false);
    restoreTriggerFocus();
  }

  function beginDelete() {
    if (disabled || pending.current) return;
    setPosition(null);
    setConfirmDelete(true);
  }

  function cancelDelete() {
    if (pending.current) return;
    setConfirmDelete(false);
    restoreTriggerFocus();
  }

  function open(x: number, y: number) {
    if (disabled || pending.current || renaming || confirmDelete) return;
    setPosition({
      x: Math.max(8, Math.min(x, window.innerWidth - 200)),
      y: Math.max(8, Math.min(y, window.innerHeight - 150)),
    });
  }

  function context(event: MouseEvent<HTMLDivElement>) {
    if (disabled || pending.current || renaming || confirmDelete) return;
    event.preventDefault();
    open(event.clientX, event.clientY);
  }

  async function perform(action: 'rename' | 'copy' | 'delete') {
    if (disabled || pending.current) return;
    setPosition(null);
    const title = draftTitle.trim();
    if (action === 'rename') {
      if (!title || title.length > 120) {
        onMessage('Enter a title between 1 and 120 characters.');
        renameInput.current?.focus();
        return;
      }
      if (title === displayTitle || title === session.title) {
        cancelRename();
        return;
      }
    }
    if (action === 'copy') trigger.current?.focus();
    pending.current = true;
    setBusy(true);
    try {
      if (action === 'rename') {
        const updated = await api.renameSession(session.sessionId, { title });
        if (mounted.current) {
          setRenaming(false);
          onChanged({ kind: 'rename', session: updated });
          restoreTriggerFocus();
        }
      } else if (action === 'delete') {
        await api.deleteSession(session.sessionId);
        if (mounted.current) {
          setConfirmDelete(false);
          onChanged({ kind: 'delete', id: session.sessionId });
          restoreTriggerFocus();
        }
      } else {
        const controller = new AbortController();
        copyRef.current = controller;
        const detail = await api.getSession(session.sessionId);
        const segments = await api.getTranscriptSegments(
          session.sessionId,
          detail.segments,
          controller.signal,
        );
        if (!mounted.current || controller.signal.aborted) return;
        await navigator.clipboard.writeText(formatHistoryTranscript(segments));
        if (mounted.current) onMessage('Transcript copied.');
      }
    } catch (error) {
      if (!mounted.current) return;
      if (action === 'rename') {
        setRenaming(false);
        restoreTriggerFocus();
      }
      if (action === 'delete') {
        setConfirmDelete(false);
        restoreTriggerFocus();
      }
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
      copyRef.current = null;
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <div className="session-action-row" onContextMenu={context}>
      {renaming ? (
        <form
          className="session-inline-rename"
          onSubmit={(event) => {
            event.preventDefault();
            void perform('rename');
          }}
        >
          <input
            ref={renameInput}
            aria-label="Rename transcript"
            title="Enter to save; Escape to cancel"
            maxLength={120}
            value={draftTitle}
            readOnly={busy || disabled}
            aria-busy={busy}
            onChange={(event) => setDraftTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                cancelRename();
              }
            }}
            onBlur={() => {
              if (!pending.current) setRenaming(false);
            }}
          />
        </form>
      ) : (
        children
      )}
      {!renaming && (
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
      )}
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
            <button type="button" onClick={beginRename}>
              <Pencil size={15} /> Rename
            </button>
            <button type="button" onClick={() => void perform('copy')}>
              <Copy size={15} /> Copy transcript
            </button>
            <button type="button" className="session-action-danger" onClick={beginDelete}>
              <Trash2 size={15} /> Delete
            </button>
          </div>,
          document.body,
        )}
      {confirmDelete &&
        createPortal(
          <dialog
            ref={deleteDialog}
            className="session-delete-dialog"
            aria-labelledby={dialogTitleId}
            aria-describedby={dialogDescriptionId}
            onCancel={(event) => {
              event.preventDefault();
              cancelDelete();
            }}
          >
            <h2 id={dialogTitleId}>Delete transcript?</h2>
            <p id={dialogDescriptionId}>
              This will permanently delete <strong>{displayTitle}</strong>. This cannot be undone.
            </p>
            <div className="session-delete-dialog-actions">
              <button
                type="button"
                className="session-delete-cancel"
                data-delete-cancel
                disabled={busy}
                onClick={cancelDelete}
              >
                Cancel
              </button>
              <button
                type="button"
                className="session-delete-confirm"
                disabled={busy || disabled}
                onClick={() => void perform('delete')}
              >
                {busy ? 'Deleting…' : 'Delete transcript'}
              </button>
            </div>
          </dialog>,
          document.body,
        )}
    </div>
  );
}
