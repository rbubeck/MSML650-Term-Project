import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { AudioLines, UserCircle } from 'lucide-react';

type SaveName = (name: string) => Promise<void>;
const failure =
  'Could not save your name. Please try again or skip and update it in Settings later.';

export function NameOnboarding({ onSave, onSkip }: { onSave: SaveName; onSkip: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (!element.open) element.showModal();
    return () => {
      if (element.open) element.close();
    };
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      await onSave(name.trim());
      onSkip();
    } catch {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="cs-name-dialog"
      aria-labelledby="cs-onboarding-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onSkip();
      }}
    >
      <form onSubmit={(event) => void submit(event)}>
        <span className="cs-profile-mark">
          <AudioLines size={30} aria-hidden="true" />
        </span>
        <h2 id="cs-onboarding-title">What should we call you?</h2>
        <p>
          Make CloudScribe yours. Your name will appear in greetings and microphone transcripts.
        </p>
        <label className="cs-name-label" htmlFor="cs-onboarding-name">
          Preferred name (optional)
        </label>
        <input
          id="cs-onboarding-name"
          autoComplete="given-name"
          maxLength={80}
          value={name}
          placeholder="Your preferred name"
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
        />
        {error && (
          <p className="cs-profile-error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="primary" disabled={busy || !name.trim()}>
          {busy ? 'Saving…' : 'Continue'}
        </button>
        <button type="button" className="cs-skip-name" disabled={busy} onClick={onSkip}>
          Skip for now
        </button>
        <small>You can always change this in Settings → Profile.</small>
      </form>
    </dialog>
  );
}

export function ProfileNameSettings({ name, onSave }: { name: string; onSave: SaveName }) {
  const [draft, setDraft] = useState(name);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [failed, setFailed] = useState(false);
  const changed = draft.trim() !== name;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !changed) return;
    setBusy(true);
    setFeedback('');
    setFailed(false);
    try {
      await onSave(draft.trim());
      setDraft(draft.trim());
      setFeedback('Profile updated.');
    } catch {
      setFailed(true);
      setFeedback(
        'Could not update your profile. Check your connection or account permissions and try again.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel cs-profile-settings" aria-labelledby="cs-profile-title">
      <div className="cs-profile-title">
        <UserCircle size={23} aria-hidden="true" />
        <h2 id="cs-profile-title">Profile</h2>
      </div>
      <p>Personalize the name shown in your workspace and live microphone captions.</p>
      <form onSubmit={(event) => void submit(event)}>
        <label className="cs-name-label" htmlFor="cs-profile-name">
          Display name
        </label>
        <input
          id="cs-profile-name"
          autoComplete="given-name"
          maxLength={80}
          value={draft}
          placeholder="Your preferred name"
          disabled={busy}
          onChange={(event) => {
            setDraft(event.target.value);
            setFeedback('');
          }}
        />
        <small>Leave blank to use “You”.</small>
        <div className="cs-profile-actions">
          <button
            type="button"
            className="secondary"
            disabled={busy || !draft}
            onClick={() => {
              setDraft('');
              setFeedback('');
            }}
          >
            Clear name
          </button>
          <button type="submit" className="primary" disabled={busy || !changed}>
            {busy ? 'Saving…' : 'Save changes'}
          </button>
        </div>
        {feedback && (
          <p
            className={failed ? 'cs-profile-error' : 'cs-profile-success'}
            role={failed ? 'alert' : 'status'}
          >
            {feedback}
          </p>
        )}
      </form>
    </section>
  );
}
