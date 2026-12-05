import { Eye, EyeOff } from 'lucide-react';
import { NameOnboarding, ProfileNameSettings } from './components/ProfilePersonalization';
import { PasswordRequirements } from './components/PasswordRequirements';
import {
  configuredPolicy,
  passwordMinimum,
  passwordRules,
  passwordFeedback,
} from './auth/passwordPolicy';
import { rememberVerifiedSignup, consumeVerifiedSignup } from './auth/freshSignup';
import './profile-personalization.css';
import { ThemeToggle } from './components/ThemeToggle';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { transcriptLines, type SessionPage } from '@live-transcription/contracts';
import {
  Activity,
  ArrowUpRight,
  Users,
  AudioLines,
  BookOpen,
  Check,
  CheckCheck,
  ChevronDown,
  CircleAlert,
  Clock3,
  Cloud,
  Download,
  FileAudio,
  FileText,
  HardDrive,
  LockKeyhole,
  LogOut,
  Mic,
  PanelLeftClose,
  PanelLeftOpen,
  Pause,
  Plus,
  Radio,
  Search,
  Settings2,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  UserCircle,
  Wifi,
} from 'lucide-react';
import { cognitoAuth } from './auth/cognito';
import type { AccountView } from './auth/cognito';
import { config, hasCloudConfig, hasAuthConfig } from './config';
import { sourceLabel } from './lib/sourceLabels';
import { visualLevel } from './audio/sourceCapture';
import { mergeLiveCaption } from './lib/continuousTranscript';
import { audioFormatLabel, audioSourceExplanation } from './audio/sourcePresentation';
import {
  SeparateStreamAdapter,
  type SeparateStreamHandlers,
} from './services/separateStreamAdapter';
import { createFakeTranscribeTransport } from './services/fakeTranscribeSocket';
import type { CaptionPhase, CaptionView } from './lib/viewModels';
import { ContinuousTranscript } from './components/ContinuousTranscript';
import { CloudHistory } from './components/CloudHistory';
import { SessionActions, type SessionChange } from './components/SessionActions';
import { exportDemoTranscript, MockSessionStore } from './services/mockSessions';
import { TeamApi } from './services/teamApi';
import { LiveSession } from './services/liveSession';

type Page = 'studio' | 'live' | 'history' | 'settings';

function makeDemoAccount(): AccountView {
  return { label: 'Demo researcher', mode: 'demo' };
}

function cloudSessionTitle(item: SessionPage['items'][number]): string {
  return item.title === 'Untitled session'
    ? `Recording · ${new Date(item.createdAt).toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      })}`
    : item.title;
}

function friendlyDate(date: string): string {
  return new Date(date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function Banner({ children, tone = 'info' }: { children: ReactNode; tone?: 'info' | 'warn' }) {
  return (
    <div className={`notice notice-${tone}`} role="status">
      <CircleAlert size={16} />
      {children}
    </div>
  );
}

function AuthScreen({
  onSignedIn,
}: {
  onSignedIn: (account: AccountView, freshSignup?: boolean) => void;
}) {
  type AuthPage = 'login' | 'register' | 'confirm' | 'forgot' | 'reset';

  const [authPage, setAuthPage] = useState<AuthPage>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  function navigate(nextPage: AuthPage): void {
    setAuthPage(nextPage);
    setShowPassword(false);
    setError('');
    setMessage('');
    setCode('');
    setPassword('');
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (
      (authPage === 'register' || authPage === 'reset') &&
      configuredPolicy &&
      passwordRules(password, configuredPolicy).some((rule) => !rule.met)
    ) {
      setError(passwordFeedback(password));
      return;
    }

    setBusy(true);
    setError('');
    setMessage('');

    try {
      if (authPage === 'login') {
        const account = await cognitoAuth.login(email.trim(), password);
        onSignedIn(account, consumeVerifiedSignup(email.trim()));
      } else if (authPage === 'register') {
        await cognitoAuth.register(email.trim(), password);
        setCode('');
        setPassword('');
        setAuthPage('confirm');
        setMessage('Check your email for the account verification code.');
      } else if (authPage === 'confirm') {
        await cognitoAuth.confirm(email.trim(), code.trim());
        rememberVerifiedSignup(email.trim());
        setCode('');
        setPassword('');
        setAuthPage('login');
        setMessage('Email verified. You can now sign in.');
      } else if (authPage === 'forgot') {
        await cognitoAuth.forgotPassword(email.trim());
        setCode('');
        setPassword('');
        setAuthPage('reset');
        setMessage(
          'If your account is eligible, Cognito will send a password reset code to your recovery email.',
        );
      } else if (authPage === 'reset') {
        await cognitoAuth.confirmForgotPassword(email.trim(), code.trim(), password);
        setPassword('');
        setCode('');
        setAuthPage('login');
        setMessage('Password updated successfully. Sign in with your new password.');
      }
    } catch (error: unknown) {
      const name = error instanceof Error ? error.name : 'UnknownError';

      switch (name) {
        case 'CodeMismatchException':
          setError('The verification code is incorrect. Please try again.');
          break;
        case 'ExpiredCodeException':
          setError('The verification code has expired. Request a new code.');
          break;
        case 'InvalidPasswordException':
          setError(passwordFeedback(password));
          break;
        case 'LimitExceededException':
          setError('Too many attempts. Please try again later.');
          break;
        case 'NotAuthorizedException':
          setError('Authentication was not authorized. Check your details and try again.');
          break;
        case 'UsernameExistsException':
          setError('An account with this email already exists. Please sign in.');
          break;
        case 'UserNotConfirmedException':
          setError('Your account is not confirmed. Verify your email before signing in.');
          break;
        default:
          setError(
            'The request could not be completed. Check your details, network, and Cognito configuration.',
          );
      }
    } finally {
      setBusy(false);
    }
  }

  const heading =
    authPage === 'login'
      ? 'Sign in to your workspace'
      : authPage === 'register'
        ? 'Create your account'
        : authPage === 'confirm'
          ? 'Verify your email'
          : authPage === 'forgot'
            ? 'Forgot your password?'
            : 'Reset your password';

  const description =
    authPage === 'forgot'
      ? 'Enter your account email address to request a password reset code.'
      : authPage === 'reset'
        ? 'Enter the code from your email and choose a new password.'
        : authPage === 'confirm'
          ? 'Enter the verification code sent to your email.'
          : config.mode === 'mock'
            ? 'Preview every screen without AWS.'
            : 'Secure sign-in powered by Amazon Cognito.';

  const buttonText =
    authPage === 'login'
      ? 'Sign in'
      : authPage === 'register'
        ? 'Sign up'
        : authPage === 'confirm'
          ? 'Verify email'
          : authPage === 'forgot'
            ? 'Send reset code'
            : 'Reset password';

  return (
    <div className="auth-page">
      <div className="auth-theme-control">
        <ThemeToggle />
      </div>
      <div className="auth-visual">
        <div className="brand light">
          <span className="brand-mark">
            <AudioLines size={23} />
          </span>{' '}
          CloudScribe
        </div>

        <div className="auth-intro">
          <div className="eyebrow">REAL-TIME AUDIO TRANSCRIPTION</div>

          <h1>
            Every conversation,
            <br />
            <em>captured clearly.</em>
          </h1>

          <p>A seamless transcription workspace built for secure, real-time collaboration.</p>

          <div className="decor-wave">
            <AudioLines size={120} strokeWidth={1} />
            <AudioLines size={120} strokeWidth={1} />
            <AudioLines size={120} strokeWidth={1} />
          </div>
        </div>

        <small>MSML 650 · Cloud Computing Project</small>
      </div>

      <div className="auth-form-wrap">
        <div className="auth-form">
          <div className="eyebrow">WELCOME TO CLOUDSCRIBE</div>

          <h2>{heading}</h2>

          <p className="muted">{description}</p>

          {config.mode === 'mock' ? (
            <>
              <button
                className="primary full"
                type="button"
                onClick={() => onSignedIn(makeDemoAccount())}
              >
                Explore workspace <span>↗</span>
              </button>

              <Banner>Demo only. No AWS calls, real transcription, or persistent accounts.</Banner>
            </>
          ) : (
            <form onSubmit={(event) => void submit(event)}>
              <label htmlFor="email">Email address</label>

              <input
                id="email"
                type="email"
                autoComplete="email"
                placeholder="you@example.com"
                required
                disabled={busy}
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />

              {(authPage === 'confirm' || authPage === 'reset') && (
                <>
                  <label htmlFor="code">
                    {authPage === 'confirm' ? 'Email confirmation code' : 'Password reset code'}
                  </label>

                  <input
                    id="code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    placeholder="Enter verification code"
                    required
                    disabled={busy}
                    value={code}
                    onChange={(event) => setCode(event.target.value)}
                  />
                </>
              )}

              {(authPage === 'login' || authPage === 'register' || authPage === 'reset') && (
                <>
                  <label htmlFor="password">
                    {authPage === 'reset' ? 'New password' : 'Password'}
                  </label>

                  <div className="cs-password-field">
                    <input
                      id="password"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete={authPage === 'login' ? 'current-password' : 'new-password'}
                      placeholder={
                        authPage === 'reset' ? 'Enter your new password' : 'Enter your password'
                      }
                      required
                      minLength={authPage === 'login' ? undefined : passwordMinimum}
                      aria-describedby={
                        authPage === 'login' ? undefined : 'cs-password-requirements'
                      }
                      disabled={busy}
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                    />
                    <button
                      type="button"
                      className="cs-password-visibility"
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      aria-pressed={showPassword}
                      onClick={() => setShowPassword((visible) => !visible)}
                    >
                      {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                    </button>
                  </div>
                  {authPage !== 'login' && <PasswordRequirements password={password} />}
                </>
              )}

              {authPage === 'login' && (
                <button
                  className="text-link"
                  type="button"
                  disabled={busy}
                  onClick={() => navigate('forgot')}
                >
                  Forgot password?
                </button>
              )}

              {message && (
                <p className="form-feedback" role="status">
                  {message}
                </p>
              )}

              {error && (
                <p className="form-feedback" role="alert">
                  {error}
                </p>
              )}

              <button className="primary full" type="submit" disabled={busy}>
                {busy ? 'Working…' : buttonText}
              </button>

              {authPage === 'login' ? (
                <button
                  className="text-link"
                  type="button"
                  disabled={busy}
                  onClick={() => navigate('register')}
                >
                  New here? Create an account
                </button>
              ) : (
                <button
                  className="text-link"
                  type="button"
                  disabled={busy}
                  onClick={() => navigate('login')}
                >
                  Back to sign in
                </button>
              )}

              {authPage === 'reset' && (
                <button
                  className="text-link"
                  type="button"
                  disabled={busy}
                  onClick={() => navigate('forgot')}
                >
                  Request another reset code
                </button>
              )}
            </form>
          )}

          <div className="auth-security">
            <ShieldCheck size={16} />
            {config.mode === 'aws'
              ? 'Final text is saved to your signed-in session. Audio is streamed directly to Transcribe.'
              : 'The local demo uses simulated saves.'}
          </div>
        </div>
      </div>
    </div>
  );
}

function EmptyTranscript() {
  return (
    <div className="empty-state">
      <div className="empty-icon">
        <AudioLines size={28} />
      </div>
      <h3>Every word has a place.</h3>
      <p>
        Start a microphone check or run the clearly marked sample captions to explore the interface.
      </p>
    </div>
  );
}

// Visual confirmation only: this component mounts after a successful save.
function SavedRecordingFlight() {
  const note = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const element = note.current;
    const origin = document.querySelector('.saved-recording-status');
    const target = document.querySelector('.main-nav button[title="Transcript library"]');
    if (
      !element ||
      !origin ||
      !target ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
      typeof element.animate !== 'function'
    )
      return;
    const from = origin.getBoundingClientRect();
    const to = target.getBoundingClientRect();
    if (!from.width || !from.height || !to.width || !to.height) return;
    const x = from.left + from.width / 2;
    const y = from.top + from.height / 2;
    const dx = to.left + to.width / 2 - x;
    const dy = to.top + to.height / 2 - y;
    element.style.left = `${x}px`;
    element.style.top = `${y}px`;
    let pulse: Animation | undefined;
    const flight = element.animate(
      [
        { transform: 'translate(-50%, -50%) scale(0.7)', opacity: 0, offset: 0 },
        { transform: 'translate(-50%, -50%) scale(1.1)', opacity: 1, offset: 0.14 },
        {
          transform: `translate(calc(-50% + ${dx * 0.55}px), calc(-50% + ${dy * 0.55 - 42}px)) rotate(-12deg) scale(1)`,
          opacity: 1,
          offset: 0.58,
        },
        {
          transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(0.35)`,
          opacity: 0,
          offset: 1,
        },
      ],
      { duration: 900, easing: 'cubic-bezier(0.22, 0.75, 0.25, 1)', fill: 'both' },
    );
    flight.onfinish = () => {
      if (typeof target.animate === 'function') {
        pulse = target.animate(
          [
            { boxShadow: 'inset 0 0 0 0 rgba(45, 175, 110, 0)' },
            { boxShadow: 'inset 0 0 0 2px rgba(45, 175, 110, 0.9)' },
            { boxShadow: 'inset 0 0 0 0 rgba(45, 175, 110, 0)' },
          ],
          { duration: 650, easing: 'ease-out' },
        );
      }
    };
    return () => {
      flight.onfinish = null;
      flight.cancel();
      pulse?.cancel();
    };
  }, []);
  return (
    <span ref={note} className="saved-recording-flight" aria-hidden="true">
      📝
    </span>
  );
}

export function App() {
  const [account, setAccount] = useState<AccountView | null>(null);
  const [showNameOnboarding, setShowNameOnboarding] = useState(false);
  const [checkingSession, setCheckingSession] = useState(config.mode === 'aws' && hasAuthConfig);
  const [page, setPage] = useState<Page>('live');
  const [sidebarExpanded, setSidebarExpanded] = useState(
    () => !window.matchMedia('(max-width: 760px)').matches,
  );
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [query, setQuery] = useState('');
  const storeRef = useRef(new MockSessionStore());
  const [version, setVersion] = useState(0);
  const [selectedId, setSelectedId] = useState('');
  const [savedRecordingId, setSavedRecordingId] = useState('');
  const [cloudSessions, setCloudSessions] = useState<SessionPage['items']>([]);
  const [cloudHistoryStatus, setCloudHistoryStatus] = useState<'loading' | 'ready' | 'error'>(
    'loading',
  );
  const [renaming, setRenaming] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [toast, setToast] = useState('');
  const [micStatus, setMicStatus] = useState<
    'idle' | 'requesting' | 'recording' | 'paused' | 'error'
  >('idle');
  const [micError, setMicError] = useState('');
  const [sharePickerHint, setSharePickerHint] = useState(false);
  useEffect(() => {
    const handleSharePickerHint = (event: Event) => {
      setSharePickerHint((event as CustomEvent<boolean>).detail === true);
    };
    window.addEventListener('cloudscribe:share-picker-hint', handleSharePickerHint);
    return () => window.removeEventListener('cloudscribe:share-picker-hint', handleSharePickerHint);
  }, []);
  const [useMicrophone, setUseMicrophone] = useState(true);
  const [useSystemAudio, setUseSystemAudio] = useState(false);
  const [micInputLevel, setMicInputLevel] = useState(0);
  const [systemInputLevel, setSystemInputLevel] = useState(0);
  const micDisplayLevel = visualLevel(micInputLevel);
  const systemDisplayLevel = visualLevel(systemInputLevel);
  const audioSelection = { microphone: useMicrophone, system: useSystemAudio };
  const micRef = useRef<SeparateStreamAdapter | null>(null);
  const cloudSessionRef = useRef<LiveSession | null>(null);
  const cloudStopped = useRef(false);
  const captureRunRef = useRef(0);
  const [liveDemoCaptions, setLiveDemoCaptions] = useState<CaptionView[]>([]);
  const timersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const [apiHealth, setApiHealth] = useState<'unknown' | 'checking' | 'reachable' | 'unavailable'>(
    'unknown',
  );

  const sessions = useMemo(
    () => (config.mode === 'mock' ? storeRef.current.list() : []),
    [version],
  );
  const session = useMemo(
    () => sessions.find((entry) => entry.id === selectedId),
    [selectedId, sessions],
  );
  const filtered = sessions.filter((entry) =>
    entry.title.toLowerCase().includes(query.toLowerCase()),
  );
  const refresh = () => setVersion((current) => current + 1);

  useEffect(() => {
    if (config.mode !== 'aws' || !account) return;
    let current = true;
    const api = new TeamApi(config.apiBaseUrl, cognitoAuth.getAccessToken);
    // Load all pages: the sidebar is now the only recordings list.
    async function loadLibrary() {
      const items = new Map<string, SessionPage['items'][number]>();
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      try {
        do {
          const result = await api.listSessions(cursor);
          if (!current) return;
          for (const item of result.items) items.set(item.sessionId, item);
          setCloudSessions([...items.values()]);
          cursor = result.nextCursor;
          if (cursor) {
            if (seenCursors.has(cursor)) throw new Error('Repeated session cursor.');
            seenCursors.add(cursor);
          }
          setCloudHistoryStatus(cursor ? 'loading' : 'ready');
        } while (cursor && current);
      } catch {
        if (current) setCloudHistoryStatus('error');
      }
    }
    void loadLibrary();
    return () => {
      current = false;
    };
  }, [account, version]);

  useEffect(() => {
    const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
      if (!micRef.current && !cloudSessionRef.current?.hasUnsavedFinals) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeLeaving);
    if (config.mode === 'aws' && hasAuthConfig) {
      void cognitoAuth
        .currentUser()
        .then(setAccount)
        .finally(() => setCheckingSession(false));
    }
    return () => {
      window.removeEventListener('beforeunload', warnBeforeLeaving);
      for (const timer of timersRef.current) clearTimeout(timer);
      void micRef.current?.stop().catch(() => undefined);
    };
  }, []);

  function navigateTo(nextPage: Page): void {
    if (
      nextPage !== 'live' &&
      (micStatus === 'requesting' || micRef.current || cloudSessionRef.current?.hasUnsavedFinals)
    ) {
      setToast('Finalize the active transcript before leaving this session.');
      return;
    }
    if (nextPage === 'history') setLibraryOpen(true);
    else setLibraryOpen(false);
    if (nextPage === 'live' && page !== 'live' && !cloudSessionRef.current && !micRef.current) {
      setSelectedId('');
      setSavedRecordingId('');
      setLiveDemoCaptions([]);
      setMicError('');
      setMicStatus('idle');
      for (const timer of timersRef.current) clearTimeout(timer);
      timersRef.current = [];
    }
    setPage(nextPage);
    if (window.matchMedia('(max-width: 760px)').matches) setSidebarExpanded(false);
  }

  function toggleLibrary() {
    if (!sidebarExpanded) {
      setSidebarExpanded(true);
      setLibraryOpen(true);
      return;
    }
    setLibraryOpen((open) => !open);
  }

  function openLibrary() {
    setSidebarExpanded(true);
    setLibraryOpen(true);
  }

  function selectSession(id: string) {
    if (micStatus === 'requesting' || micRef.current || cloudSessionRef.current?.hasUnsavedFinals) {
      setToast('Finalize the active transcript before opening another session.');
      return;
    }
    setSavedRecordingId('');
    setSelectedId(id);
    setPage('history');
    setLibraryOpen(true);
    setLiveDemoCaptions([]);
    setRenaming(false);
    if (window.matchMedia('(max-width: 760px)').matches) setSidebarExpanded(false);
  }

  function newSession() {
    if (
      micStatus === 'requesting' ||
      micRef.current ||
      cloudSessionRef.current?.createdSessionId ||
      cloudSessionRef.current?.hasUnsavedFinals
    ) {
      setToast('Finalize the active transcript before creating another session.');
      return;
    }
    setSavedRecordingId('');
    for (const timer of timersRef.current) clearTimeout(timer);
    timersRef.current = [];
    if (window.matchMedia('(max-width: 760px)').matches) setSidebarExpanded(false);
    if (config.mode === 'aws') {
      cloudSessionRef.current = null;
      cloudStopped.current = false;
      setSelectedId('');
      setLiveDemoCaptions([]);
      setMicStatus('idle');
      setMicError('');
      setPage('live');
      return;
    }
    setSelectedId('');
    setLiveDemoCaptions([]);
    setMicStatus('idle');
    setMicError('');
    captureRunRef.current = 0;
    setPage('live');
  }

  function cloudSessionChanged(change: SessionChange) {
    if (change.kind === 'rename') {
      setCloudSessions((items) =>
        items.map((item) => (item.sessionId === change.session.sessionId ? change.session : item)),
      );
      setToast('Transcript renamed.');
    } else {
      setCloudSessions((items) => items.filter((item) => item.sessionId !== change.id));
      if (selectedId === change.id) setSelectedId('');
      if (savedRecordingId === change.id) {
        setSavedRecordingId('');
        setLiveDemoCaptions([]);
      }
      setToast('Transcript deleted.');
    }
    refresh();
  }

  function renameSession() {
    if (!session) return;
    if (config.mode === 'aws') {
      setToast('Cloud rename will use the approved PATCH /v1/sessions/{id} contract.');
      return;
    }
    storeRef.current.rename(session.id, newTitle);
    refresh();
    setRenaming(false);
  }

  function deleteSession(id: string) {
    if (config.mode === 'aws') return;
    if (!window.confirm('Delete this demo transcript?')) return;
    storeRef.current.delete(id);
    if (selectedId === id) setSelectedId(storeRef.current.list()[0]?.id ?? '');
    setLiveDemoCaptions([]);
    refresh();
  }

  async function toggleMicrophone(groupMeeting?: boolean) {
    if (savedRecordingId || micStatus === 'requesting') return;
    if (micStatus === 'recording') {
      setMicStatus('requesting');
      const active = micRef.current;
      try {
        await active?.pause();
        setMicStatus('paused');
        setToast(
          config.mode === 'mock'
            ? 'Paused. Resume will reuse the same audio permissions.'
            : 'Paused. The selected audio remains authorized for this session.',
        );
      } catch {
        setMicStatus('error');
        setMicError('Unable to pause transcription. Please retry.');
      }
      setMicInputLevel(0);
      setSystemInputLevel(0);
      return;
    }
    // Pass the mode directly from the click; React state updates are asynchronous.
    // Do not await anything before adapter.start() requests browser permissions.
    const microphone = groupMeeting === undefined ? useMicrophone : true;
    const system = groupMeeting === undefined ? useSystemAudio : groupMeeting;
    if (!microphone && !system) return;
    setUseMicrophone(microphone);
    setUseSystemAudio(system);
    if (config.mode === 'aws' && !hasCloudConfig) {
      setMicError(
        'Set VITE_API_BASE_URL to the deployed API Gateway URL before live transcription.',
      );
      return;
    }
    if (cloudStopped.current && cloudSessionRef.current?.hasUnsavedFinals) {
      setMicError('Retry the unsaved finals before starting a new session.');
      return;
    }
    setMicStatus('requesting');
    setMicError('');
    setMicInputLevel(0);
    setSystemInputLevel(0);
    const retained = micStatus === 'paused' ? micRef.current : null;
    if (retained) {
      try {
        await retained.resume();
        if (micRef.current === retained) setMicStatus('recording');
      } catch (error) {
        if (micRef.current !== retained) return;
        setMicInputLevel(0);
        setSystemInputLevel(0);
        setMicError(error instanceof Error ? error.message : 'Unable to resume transcription.');
        setMicStatus('paused');
      }
      return;
    }

    let targetSessionId = selectedId;
    if (config.mode === 'mock' && groupMeeting !== undefined) {
      for (const timer of timersRef.current) clearTimeout(timer);
      timersRef.current = [];
      targetSessionId = storeRef.current.create().id;
      setSelectedId(targetSessionId);
      setLiveDemoCaptions([]);
      refresh();
    }
    const captureRun = captureRunRef.current + 1;
    captureRunRef.current = captureRun;
    const api =
      config.mode === 'aws' ? new TeamApi(config.apiBaseUrl, cognitoAuth.getAccessToken) : null;
    if (api && (!cloudSessionRef.current || cloudStopped.current)) {
      cloudSessionRef.current = new LiveSession(api);
      cloudStopped.current = false;
      setLiveDemoCaptions([]);
    }
    const liveSession = cloudSessionRef.current;

    const adapter = new SeparateStreamAdapter({
      selection: { microphone, system },
      ...(liveSession ? { startStreamClock: () => liveSession.startStreamClock() } : {}),
      requestCapability: async (_, source) => {
        if (!api || !liveSession)
          return {
            url: 'wss://local-fake.invalid/stream-transcription-websocket',
            streamEpoch: Date.now(),
          };
        const capability = await api.requestStreamCapability(
          await liveSession.ensure(),
          source === 'system',
        );
        return { url: capability.url, streamEpoch: capability.streamEpoch };
      },
      ...(config.mode === 'mock' ? { createTransport: createFakeTranscribeTransport } : {}),
      onCaptureStatus: (status) => {
        setMicInputLevel((previous) => Math.max(status.micLevel, previous * 0.35));
        setSystemInputLevel((previous) => Math.max(status.systemLevel, previous * 0.35));
      },
    });
    micRef.current = adapter;
    try {
      // adapter.start() begins getDisplayMedia before its first await.
      await adapter.start(targetSessionId, streamHandlers(adapter, captureRun, liveSession));
      if (micRef.current === adapter) setMicStatus('recording');
    } catch (error) {
      if (micRef.current !== adapter) return;
      micRef.current = null;
      await adapter.stop().catch(() => undefined);
      setMicInputLevel(0);
      setSystemInputLevel(0);
      const message = error instanceof Error ? error.message : '';
      const name = error instanceof Error ? error.name : '';
      if (/timeout starting video source/i.test(message) || name === 'NotReadableError') {
        setMicError(
          'The shared source or device could not start. Close other capture apps, then retry in Chrome or Edge. For meetings, share a browser tab with audio enabled.',
        );
      } else if (name === 'NotAllowedError' || name === 'AbortError') {
        // Permission picker closed without starting capture.
        setMicError('');
        if (!cloudSessionRef.current?.createdSessionId && liveDemoCaptions.length === 0) {
          cloudSessionRef.current = null;
          cloudStopped.current = false;
          setMicStatus('idle');
          return;
        }
        // Keep an existing session available for reconnect or finish.
      } else {
        setMicError(message || 'Unable to start transcription.');
      }
      setMicStatus('error');
    }
  }

  function streamHandlers(
    adapter: SeparateStreamAdapter,
    captureRun: number,
    liveSession: LiveSession | null,
  ): SeparateStreamHandlers {
    return {
      onCaption: (event) => {
        if (micRef.current !== adapter) return;
        const {
          source,
          streamEpoch,
          streamOffsetMs,
          resultId,
          startMs,
          endMs,
          text,
          speakerTurns,
        } = event;
        const identifySpeakers = liveSession !== null && source === 'system';
        const segment = {
          source,
          streamEpoch,
          resultId,
          startMs,
          endMs,
          text,
          ...(streamOffsetMs === undefined ? {} : { streamOffsetMs }),
          ...(identifySpeakers && speakerTurns ? { speakerTurns } : {}),
        };
        const caption: CaptionView = {
          id: `${liveSession ? '' : `${event.source}:`}${event.streamEpoch}:${event.resultId}`,
          speaker: sourceLabel(source, account?.displayName),
          ...(streamOffsetMs === undefined ? {} : { streamOffsetMs }),
          ...(identifySpeakers
            ? {
                speakerLabels: segment.speakerTurns
                  ? 'shown'
                  : event.speakerLabelsReceived
                    ? 'unmatched'
                    : 'missing',
              }
            : {}),
          ...(segment.speakerTurns ? { lines: transcriptLines(segment) } : {}),
          source,
          timestampMs: startMs,
          providerEndMs: endMs,
          text: event.text,
          phase: event.phase,
          streamEpoch: liveSession ? event.streamEpoch : captureRun,
        };
        setLiveDemoCaptions((current) => mergeLiveCaption(current, caption));
        if (liveSession && event.phase === 'final-observed') {
          liveSession.saveFinal(segment, (phase) => {
            if (cloudSessionRef.current !== liveSession) return;
            setLiveDemoCaptions((current) =>
              current.map((item) => (item.id === caption.id ? { ...item, phase } : item)),
            );
          });
        }
      },
      onFailure: (message) => {
        if (micRef.current !== adapter) return;
        micRef.current = null;
        setMicError(message);
        setMicStatus('error');
      },
      onDisconnected: () => {
        if (micRef.current !== adapter) return;
        micRef.current = null;
        setMicError(
          'The selected audio source ended. Choose the source again to continue this session.',
        );
        setMicStatus('error');
      },
    };
  }

  async function finishSession() {
    const active = micRef.current;
    setMicStatus('requesting');
    setMicError('');
    if (config.mode === 'aws') {
      const liveSession = cloudSessionRef.current;
      let stopFailed = false;
      try {
        await active?.stop();
      } catch {
        stopFailed = true;
      } finally {
        if (micRef.current === active) micRef.current = null;
      }
      cloudStopped.current = true;
      await liveSession?.settle();
      setMicInputLevel(0);
      setSystemInputLevel(0);
      if (liveSession?.hasUnsavedFinals) {
        setMicError('Some finals failed to save. Retry them below.');
      } else if (stopFailed) {
        setMicError('The stream ended unexpectedly. Some audio may not have returned as text.');
      } else if (liveSession?.createdSessionId) {
        try {
          const api = new TeamApi(config.apiBaseUrl, cognitoAuth.getAccessToken);
          await api.completeSession(liveSession.createdSessionId, {});
          cloudSessionRef.current = null;
          setSelectedId(liveSession.createdSessionId);
          setLiveDemoCaptions((current) =>
            current.filter((caption) => caption.phase === 'save-acknowledged'),
          );
          setSavedRecordingId(liveSession.createdSessionId);
          setToast('');
          refresh();
        } catch {
          setMicError('Recording stopped. Retry Finish to complete the transcript export.');
        }
      }
      setMicStatus('idle');
      return;
    }
    try {
      await active?.stop();
      if (micRef.current === active) micRef.current = null;
      for (const timer of timersRef.current) clearTimeout(timer);
      timersRef.current = [];
      if (storeRef.current.get(selectedId)) {
        for (const caption of liveDemoCaptions.filter(
          (entry) => entry.phase === 'final-observed' || entry.phase === 'save-acknowledged',
        )) {
          storeRef.current.saveCaption(selectedId, { ...caption, phase: 'save-acknowledged' });
        }
        setLiveDemoCaptions((current) =>
          current
            .filter(
              (caption) =>
                caption.phase === 'final-observed' || caption.phase === 'save-acknowledged',
            )
            .map((caption) => ({ ...caption, phase: 'save-acknowledged' })),
        );
        setSavedRecordingId(selectedId);
        setToast('');
        refresh();
      } else {
        setToast('Recording stopped.');
      }
      setMicStatus('idle');
      setMicInputLevel(0);
      setSystemInputLevel(0);
    } catch (error) {
      if (micRef.current === active) micRef.current = null;
      setMicStatus('paused');
      setMicError(error instanceof Error ? error.message : 'Unable to finalize this session.');
    }
  }

  function playMockCaptions() {
    if (config.mode !== 'mock') return;
    if (micRef.current || micStatus === 'requesting') return;
    const id = storeRef.current.create().id;
    setSelectedId(id);
    setLiveDemoCaptions([]);
    refresh();
    for (const timer of timersRef.current) clearTimeout(timer);
    timersRef.current = [];
    const base = Date.now();
    const steps: Array<{ delay: number; text: string; phase: CaptionPhase }> = [
      { delay: 100, text: 'The cloud integration', phase: 'partial' },
      {
        delay: 900,
        text: 'The cloud integration starts with secure authentication.',
        phase: 'partial',
      },
      {
        delay: 1_650,
        text: 'The cloud integration starts with secure authentication.',
        phase: 'final-observed',
      },
      {
        delay: 2_150,
        text: 'The cloud integration starts with secure authentication.',
        phase: 'saving',
      },
      {
        delay: 2_850,
        text: 'The cloud integration starts with secure authentication.',
        phase: 'save-acknowledged',
      },
    ];
    const resultId = `demo-final-${base}`;
    for (const item of steps) {
      const timer = setTimeout(() => {
        const caption: CaptionView = {
          id: resultId,
          speaker: 'Speaker 1',
          timestampMs: 0,
          text: item.text,
          phase: item.phase,
          streamEpoch: captureRunRef.current || 1,
        };
        setLiveDemoCaptions((current) => [
          ...current.filter((existing) => existing.id !== caption.id),
          caption,
        ]);
        if (item.phase === 'save-acknowledged' && storeRef.current.get(id)) {
          storeRef.current.saveCaption(id, caption);
          refresh();
        }
      }, item.delay);
      timersRef.current.push(timer);
    }
  }

  async function checkApi() {
    if (config.mode !== 'aws' || !hasCloudConfig) return;
    setApiHealth('checking');
    try {
      const api = new TeamApi(config.apiBaseUrl, cognitoAuth.getAccessToken);
      await api.listSessions();
      setApiHealth('reachable');
    } catch {
      setApiHealth('unavailable');
    }
  }

  async function logout() {
    if (micStatus === 'requesting' || micRef.current || cloudSessionRef.current?.hasUnsavedFinals) {
      setToast('Finalize the active transcript before signing out.');
      return;
    }
    if (config.mode === 'aws') await cognitoAuth.logout();
    cloudSessionRef.current = null;
    cloudStopped.current = false;
    setSelectedId('');
    setSavedRecordingId('');
    setCloudSessions([]);
    setLibraryOpen(false);
    setQuery('');
    setCloudHistoryStatus('loading');
    setPage('live');
    for (const timer of timersRef.current) clearTimeout(timer);
    timersRef.current = [];
    setLiveDemoCaptions([]);
    setMicStatus('idle');
    setMicError('');
    setShowNameOnboarding(false);
    setAccount(null);
  }

  if (config.mode === 'aws' && !hasAuthConfig)
    return (
      <div className="config-page">
        <Cloud size={42} />
        <h1>Cloud integration is not configured</h1>
        <p>
          Set the public Cognito identifiers in <code>frontend/.env.local</code> before creating an
          account. An API Gateway URL is required later for live transcription.
        </p>
        <pre>
          VITE_APP_MODE=aws{'\n'}VITE_API_BASE_URL=https://…{'\n'}VITE_COGNITO_USER_POOL_ID=…{'\n'}
          VITE_COGNITO_CLIENT_ID=…{'\n'}VITE_COGNITO_REGION=…
        </pre>
        <p>No secret keys belong in frontend variables.</p>
      </div>
    );
  if (checkingSession)
    return (
      <div className="config-page">
        <div className="spinner" />
        <p>Checking sign-in session…</p>
      </div>
    );
  if (!account)
    return (
      <AuthScreen
        onSignedIn={(next, fresh) => {
          setAccount(next);
          setShowNameOnboarding(Boolean(fresh && !next.displayName?.trim()));
        }}
      />
    );

  async function savePreferredName(value: string): Promise<void> {
    if (!account) throw new Error('Sign in first.');
    const owner = account;
    const displayName = value.trim();
    if (displayName.length > 80) throw new Error('Name is too long.');
    if (owner.mode === 'cognito') await cognitoAuth.saveDisplayName(displayName);
    setAccount((current) =>
      current === owner
        ? {
            label: owner.label,
            mode: owner.mode,
            ...(displayName ? { displayName } : {}),
          }
        : current,
    );
  }

  const selectedDisplay = liveDemoCaptions;
  const hasActiveWorkspace =
    Boolean(savedRecordingId) ||
    micStatus === 'requesting' ||
    micStatus === 'recording' ||
    micStatus === 'paused' ||
    Boolean(micRef.current || cloudSessionRef.current?.createdSessionId) ||
    liveDemoCaptions.length > 0;
  const awaitingFinish = cloudStopped.current && Boolean(cloudSessionRef.current?.createdSessionId);

  return (
    <div className="app-frame">
      {showNameOnboarding && (
        <NameOnboarding onSave={savePreferredName} onSkip={() => setShowNameOnboarding(false)} />
      )}
      <aside
        className={`sidebar ${sidebarExpanded ? 'sidebar-expanded' : 'sidebar-collapsed'}`}
        aria-label="Main navigation"
      >
        <div className="brand">
          <span className="brand-mark">
            <AudioLines size={22} />
          </span>
          <span className="sidebar-copy">CloudScribe</span>
          <button
            className="sidebar-toggle"
            type="button"
            aria-label={sidebarExpanded ? 'Collapse navigation' : 'Expand navigation'}
            onClick={() => setSidebarExpanded((expanded) => !expanded)}
          >
            {sidebarExpanded ? <PanelLeftClose size={17} /> : <PanelLeftOpen size={17} />}
          </button>
        </div>
        <div className="sidebar-actions">
          <button className="new-button" onClick={newSession} title="New transcription session">
            <Plus size={18} /> <span className="sidebar-copy new-button-label">New session</span>
          </button>
        </div>
        <nav className="main-nav library-nav" aria-label="Workspace sections">
          <button
            type="button"
            onClick={() => navigateTo('live')}
            className={`nav-link ${page === 'live' ? 'active' : ''}`}
            aria-current={page === 'live' ? 'page' : undefined}
            title="Record"
          >
            <Radio size={18} />
            <span className="sidebar-copy">Record</span>
          </button>
          <button
            type="button"
            onClick={toggleLibrary}
            className={`nav-link library-nav-toggle ${page === 'history' ? 'active' : ''}`}
            aria-expanded={sidebarExpanded && libraryOpen}
            aria-controls="recording-library-dropdown"
            title="Transcript library"
          >
            <BookOpen size={18} />
            <span className="sidebar-copy">Transcript library</span>
            <ChevronDown
              size={15}
              aria-hidden="true"
              className={`sidebar-copy library-chevron ${libraryOpen ? 'is-open' : ''}`}
            />
          </button>
          {sidebarExpanded && libraryOpen && (
            <div id="recording-library-dropdown" className="library-dropdown">
              <div className="library-dropdown-search">
                <Search size={14} aria-hidden="true" />
                <input
                  aria-label="Search recording sessions"
                  placeholder="Search recordings…"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </div>
              <div
                className="sidebar-session-list library-dropdown-list"
                aria-label="Recording sessions"
              >
                {config.mode === 'aws' ? (
                  <>
                    {cloudSessions
                      .filter((item) =>
                        cloudSessionTitle(item).toLowerCase().includes(query.trim().toLowerCase()),
                      )
                      .map((item) => (
                        <SessionActions
                          key={item.sessionId}
                          session={item}
                          onChanged={cloudSessionChanged}
                          onMessage={setToast}
                          disabled={
                            micStatus === 'requesting' ||
                            Boolean(micRef.current || cloudSessionRef.current?.createdSessionId)
                          }
                        >
                          <button
                            type="button"
                            className={`sidebar-session ${page === 'history' && selectedId === item.sessionId ? 'selected' : ''}`}
                            aria-current={
                              page === 'history' && selectedId === item.sessionId
                                ? 'page'
                                : undefined
                            }
                            onClick={() => selectSession(item.sessionId)}
                            title={cloudSessionTitle(item)}
                          >
                            <FileText size={15} />
                            <span>{cloudSessionTitle(item)}</span>
                          </button>
                        </SessionActions>
                      ))}
                    {cloudHistoryStatus === 'loading' && (
                      <p className="sidebar-hint" role="status">
                        Loading sessions…
                      </p>
                    )}
                    {cloudHistoryStatus === 'error' && (
                      <button type="button" className="sidebar-session" onClick={refresh}>
                        Retry history
                      </button>
                    )}
                    {cloudHistoryStatus === 'ready' && cloudSessions.length === 0 && (
                      <p className="sidebar-hint">Your saved sessions will appear here.</p>
                    )}
                    {cloudHistoryStatus === 'ready' &&
                      cloudSessions.length > 0 &&
                      !cloudSessions.some((item) =>
                        cloudSessionTitle(item).toLowerCase().includes(query.trim().toLowerCase()),
                      ) && <p className="sidebar-hint">No matching recordings.</p>}
                  </>
                ) : (
                  <>
                    {filtered.map((item) => (
                      <button
                        type="button"
                        key={item.id}
                        className={`sidebar-session ${page === 'history' && selectedId === item.id ? 'selected' : ''}`}
                        aria-current={
                          page === 'history' && selectedId === item.id ? 'page' : undefined
                        }
                        onClick={() => selectSession(item.id)}
                        title={item.title}
                      >
                        <FileText size={15} />
                        <span>{item.title}</span>
                      </button>
                    ))}
                    {filtered.length === 0 && (
                      <p className="sidebar-hint">
                        {sessions.length ? 'No matching recordings.' : 'No saved recordings yet.'}
                      </p>
                    )}
                  </>
                )}
              </div>
            </div>
          )}
          <button
            type="button"
            onClick={() => navigateTo('settings')}
            className={`nav-link ${page === 'settings' ? 'active' : ''}`}
            aria-current={page === 'settings' ? 'page' : undefined}
            title="Settings"
          >
            <Settings2 size={18} />
            <span className="sidebar-copy">Settings</span>
          </button>
        </nav>
        <div className="sidebar-bottom">
          <div className="connection-status">
            <span className={`status-dot ${config.mode === 'aws' ? 'pending' : ''}`} />
            <span className="sidebar-copy">
              {config.mode === 'mock' ? 'Local demo' : 'AWS mode'}
            </span>
          </div>
          <button className="profile" onClick={() => void logout()} title="Sign out">
            <div className="profile-avatar">
              <UserCircle size={23} />
            </div>
            <div>
              <strong>{account.displayName || account.label}</strong>
              <small>{account.mode === 'demo' ? 'Demo account' : 'Cognito account'}</small>
            </div>
            <LogOut size={17} />
          </button>
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <div className="breadcrumb">
            <strong>CloudScribe</strong>
            <span>/</span>{' '}
            {page === 'live' ? 'Record' : page === 'history' ? 'Library' : 'Settings'}
          </div>
          <div className="topbar-right">
            <ThemeToggle />
            <span className="top-label">
              <ShieldCheck size={15} /> {config.mode === 'mock' ? 'Demo mode' : 'Signed in'}
            </span>
            <button
              className="icon-button"
              aria-label="View settings"
              onClick={() => navigateTo('settings')}
            >
              <Settings2 size={17} />
            </button>
          </div>
        </header>
        <main className={`content page-${page}`}>
          {page === 'studio' && (
            <>
              <section className="hero">
                <div className="hero-copy">
                  <div className="eyebrow accent">YOUR TRANSCRIPTION WORKSPACE</div>
                  <h1>
                    Turn conversations into <span>clarity.</span>
                  </h1>
                  <p>
                    Capture important moments, follow live captions, and return to what matters—all
                    in one workspace.
                  </p>
                  <div className="hero-buttons">
                    <button
                      className="primary"
                      onClick={() => {
                        setPage('live');
                        if (config.mode === 'mock' && !session) newSession();
                      }}
                    >
                      <Mic size={18} /> Open live studio
                    </button>
                    <button className="secondary" onClick={() => setPage('history')}>
                      <BookOpen size={17} /> View transcripts
                    </button>
                  </div>
                </div>
                <div className="hero-art" aria-hidden="true">
                  <div className="orb orb-a" />
                  <div className="orb orb-b" />
                  <div className="hero-wave">
                    <AudioLines size={142} strokeWidth={1.1} />
                  </div>
                  <div className="floating-chip">
                    <span className="pulse-dot" /> Capturing ideas in real time
                  </div>
                </div>
              </section>
              <div className="section-title">
                <div>
                  <h2>Start something new</h2>
                  <p>Everything you need for a productive conversation.</p>
                </div>
              </div>
              <div className="feature-grid">
                <button className="feature-card" onClick={() => setPage('live')}>
                  <span className="feature-icon violet">
                    <Mic size={23} />
                  </span>
                  <div>
                    <h3>Live transcription</h3>
                    <p>Prepare your microphone, see captions, and track save acknowledgments.</p>
                  </div>
                  <span className="feature-arrow">↗</span>
                </button>
                <button className="feature-card" onClick={() => setPage('history')}>
                  <span className="feature-icon blue">
                    <FileText size={23} />
                  </span>
                  <div>
                    <h3>Transcript library</h3>
                    <p>Find previous sessions, rename them, and export saved text.</p>
                  </div>
                  <span className="feature-arrow">↗</span>
                </button>
                <div className="feature-card feature-disabled">
                  <span className="feature-icon orange">
                    <FileAudio size={23} />
                  </span>
                  <div>
                    <h3>Batch audio upload</h3>
                    <p>Planned extension. Not part of the initial Option A streaming scope.</p>
                  </div>
                  <span className="coming-soon">Later</span>
                </div>
              </div>
              <div className="section-title recent-title">
                <div>
                  <h2>Recent transcripts</h2>
                  <p>Pick up where you left off.</p>
                </div>
                <button className="quiet-link" onClick={() => setPage('history')}>
                  View all →
                </button>
              </div>
              <div className="session-table">
                <div className="table-header">
                  <span>SESSION</span>
                  <span>LANGUAGE</span>
                  <span>DATE</span>
                  <span></span>
                </div>
                {sessions.slice(0, 4).map((entry) => (
                  <button
                    className="table-row"
                    key={entry.id}
                    onClick={() => selectSession(entry.id)}
                  >
                    <span className="session-name">
                      <FileText size={18} />
                      <strong>{entry.title}</strong>
                    </span>
                    <span className="muted">{entry.language}</span>
                    <span className="muted">{friendlyDate(entry.createdAt)}</span>
                    <ChevronDown className="rotate-left" size={17} />
                  </button>
                ))}
              </div>
            </>
          )}

          {page === 'live' && (
            <section
              className={`recording-workspace ${hasActiveWorkspace ? 'recording-active' : 'recording-idle'}`}
              aria-label="Recording workspace"
            >
              {!hasActiveWorkspace ? (
                <div className="recording-launcher">
                  <span className="launcher-mark">
                    <AudioLines size={28} strokeWidth={1.8} />
                  </span>
                  <h1>
                    {account.displayName?.trim()
                      ? `Hi, ${account.displayName.trim()}. What are we transcribing today?`
                      : 'What are we recording today?'}
                  </h1>
                  <div className="recording-choices" role="group" aria-label="Recording modes">
                    <button
                      className="recording-choice"
                      type="button"
                      onClick={() => void toggleMicrophone(false)}
                    >
                      <span className="choice-icon">
                        <Mic size={21} strokeWidth={1.8} />
                      </span>
                      <span className="choice-copy">
                        <strong>Record your voice</strong>
                        <small>Capture your microphone during a meeting or on your own.</small>
                      </span>
                      <ArrowUpRight size={19} className="choice-arrow" />
                    </button>
                    <button
                      className="recording-choice"
                      type="button"
                      onClick={() => void toggleMicrophone(true)}
                    >
                      <span className="choice-icon">
                        <Users size={21} strokeWidth={1.8} />
                      </span>
                      <span className="choice-copy">
                        <strong>Capture a group meeting</strong>
                        <small>
                          Capture your voice and audio from a meeting tab, desktop app, or screen.
                        </small>
                      </span>
                      <ArrowUpRight size={19} className="choice-arrow" />
                    </button>
                  </div>

                  {sharePickerHint && (
                    <div className="share-picker-hint" role="status" aria-live="polite">
                      <CircleAlert size={19} aria-hidden="true" />
                      <div>
                        <strong>Can&apos;t find your application?</strong>
                        <p>
                          Try opening the minimized application or share your entire screen with
                          system audio enabled.
                        </p>
                      </div>
                    </div>
                  )}
                  <p className="recording-notice">
                    Notify participants and obtain permission before recording.
                  </p>
                  {micError && (
                    <p className="form-feedback launcher-error" role="alert">
                      {micError}
                    </p>
                  )}
                  {config.mode === 'mock' && (
                    <button
                      type="button"
                      className="quiet-link preview-link"
                      onClick={playMockCaptions}
                    >
                      <Sparkles size={15} /> Preview transcript formatting
                    </button>
                  )}
                </div>
              ) : (
                <>
                  <header className="recording-header">
                    <div className="live-workspace-status">
                      <span
                        className={`status-dot ${savedRecordingId ? 'saved' : micStatus === 'recording' ? 'recording' : micStatus === 'paused' ? 'paused' : 'pending'}`}
                      />
                      <div>
                        <strong>
                          {savedRecordingId
                            ? 'Recording saved'
                            : micStatus === 'recording'
                              ? 'Recording'
                              : micStatus === 'paused'
                                ? 'Paused'
                                : micStatus === 'requesting'
                                  ? 'Connecting…'
                                  : micStatus === 'error'
                                    ? 'Capture interrupted'
                                    : 'Session'}
                        </strong>
                        <span>
                          {audioFormatLabel(
                            config.mode,
                            audioSelection,
                            useSystemAudio && config.mode === 'aws',
                          )}
                        </span>
                      </div>
                    </div>
                    <div className="live-levels" aria-label="Audio input levels">
                      {useMicrophone && (
                        <span title={`Microphone level ${Math.round(micDisplayLevel * 100)}%`}>
                          Mic
                          <i style={{ width: `${Math.max(4, micDisplayLevel * 100)}%` }} />
                        </span>
                      )}
                      {useSystemAudio && (
                        <span
                          title={`Meeting audio level ${Math.round(systemDisplayLevel * 100)}%`}
                        >
                          Meeting
                          <i style={{ width: `${Math.max(4, systemDisplayLevel * 100)}%` }} />
                        </span>
                      )}
                    </div>
                  </header>
                  {micError && (
                    <div className="form-feedback live-error" role="alert">
                      {micError}
                    </div>
                  )}
                  <div className="live-document-shell" aria-live="polite">
                    <ContinuousTranscript
                      captions={selectedDisplay}
                      active={micStatus === 'recording'}
                      simulated={config.mode === 'mock'}
                    />
                  </div>
                  {savedRecordingId ? (
                    <footer className="recording-dock saved-recording-dock">
                      <div className="saved-recording-status" role="status">
                        <span className="saved-recording-icon">
                          <CheckCheck size={19} aria-hidden="true" />
                        </span>
                        <div>
                          <strong>Saved to Transcript library</strong>
                          <small>
                            {config.mode === 'aws'
                              ? 'Your recording is ready to revisit.'
                              : 'Saved in this local demo.'}
                          </small>
                        </div>
                      </div>
                      <div className="live-session-actions">
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => selectSession(savedRecordingId)}
                        >
                          <BookOpen size={16} /> Open recording
                        </button>
                        <button type="button" className="primary" onClick={newSession}>
                          <Plus size={16} /> New session
                        </button>
                      </div>
                      <SavedRecordingFlight key={savedRecordingId} />
                    </footer>
                  ) : (
                    <footer className="recording-dock">
                      <div className="recording-dock-copy">
                        <span>{useSystemAudio ? 'Group meeting' : 'Microphone'}</span>
                        <small>
                          {config.mode === 'aws'
                            ? 'Final text is saved as it arrives.'
                            : 'Demo · Finish saves locally.'}
                        </small>
                      </div>
                      <div className="live-session-actions">
                        {(micStatus === 'recording' ||
                          micStatus === 'paused' ||
                          (micStatus === 'error' &&
                            (cloudSessionRef.current || liveDemoCaptions.length > 0)) ||
                          (config.mode === 'mock' &&
                            micStatus === 'idle' &&
                            liveDemoCaptions.length > 0)) &&
                          !awaitingFinish && (
                            <button className="secondary" onClick={() => void finishSession()}>
                              <Square size={15} /> {config.mode === 'aws' ? 'Stop' : 'Finish'}
                            </button>
                          )}
                        {!awaitingFinish && (
                          <button
                            className="primary"
                            disabled={micStatus === 'requesting'}
                            onClick={() => void toggleMicrophone()}
                          >
                            {micStatus === 'recording' ? (
                              <>
                                <Pause size={16} /> Pause
                              </>
                            ) : (
                              <>
                                <Mic size={16} />{' '}
                                {micStatus === 'requesting'
                                  ? 'Working…'
                                  : micStatus === 'paused'
                                    ? 'Resume'
                                    : micStatus === 'idle'
                                      ? 'Start capture'
                                      : 'Reconnect'}
                              </>
                            )}
                          </button>
                        )}
                        {config.mode === 'aws' &&
                          liveDemoCaptions.some(({ phase }) => phase === 'save-failed') && (
                            <button
                              className="secondary small"
                              onClick={() => {
                                setMicError('');
                                cloudSessionRef.current?.retryFailed();
                              }}
                            >
                              Retry unsaved finals
                            </button>
                          )}
                        {awaitingFinish &&
                          !cloudSessionRef.current?.hasUnsavedFinals &&
                          micStatus !== 'requesting' && (
                            <button
                              className="secondary small"
                              onClick={() => void finishSession()}
                            >
                              Retry Finish
                            </button>
                          )}
                      </div>
                    </footer>
                  )}
                  {useSystemAudio && micStatus === 'requesting' && (
                    <p className="recording-hint">
                      {audioSourceExplanation(
                        config.mode,
                        audioSelection,
                        useSystemAudio && config.mode === 'aws',
                      )}
                    </p>
                  )}
                </>
              )}
            </section>
          )}

          {page === 'history' && config.mode === 'aws' && (
            <CloudHistory
              key={`${account.label}:${selectedId}:${version}`}
              initialSessionId={selectedId}
              onOpenLibrary={openLibrary}
              displayName={account.displayName}
            />
          )}
          {page === 'history' && config.mode === 'mock' && (
            <>
              <div className="history-layout library-reader-only">
                <div className="panel history-detail">
                  {session ? (
                    <>
                      <div className="detail-top">
                        <div>
                          <div className="eyebrow accent">TRANSCRIPT</div>
                          {renaming ? (
                            <div className="rename-row">
                              <input
                                aria-label="Rename session"
                                maxLength={80}
                                value={newTitle}
                                onChange={(event) => setNewTitle(event.target.value)}
                              />
                              <button
                                className="icon-button"
                                onClick={renameSession}
                                aria-label="Save title"
                              >
                                <Check size={18} />
                              </button>
                            </div>
                          ) : (
                            <h2>{session.title}</h2>
                          )}
                          <p>
                            {friendlyDate(session.createdAt)} · {session.language} ·{' '}
                            {session.captions.length} saved segments
                          </p>
                        </div>
                        <div className="detail-actions">
                          <button
                            className="icon-button"
                            aria-label="Rename transcript"
                            title="Rename"
                            onClick={() => {
                              setNewTitle(session.title);
                              setRenaming(true);
                            }}
                          >
                            <Settings2 size={16} />
                          </button>
                          <button
                            className="icon-button"
                            aria-label="Download transcript"
                            title="Export TXT"
                            onClick={() => exportDemoTranscript(session)}
                          >
                            <Download size={17} />
                          </button>
                          <button
                            className="icon-button danger-outline"
                            aria-label="Delete transcript"
                            title="Delete"
                            onClick={() => deleteSession(session.id)}
                          >
                            <Trash2 size={17} />
                          </button>
                        </div>
                      </div>
                      <div className="detail-meta">
                        <span>
                          <Clock3 size={14} />
                          {Math.max(1, Math.ceil(session.durationSeconds / 60))} min
                        </span>
                        <span>
                          <CheckCheck size={14} /> Demo saved finals
                        </span>
                      </div>
                      <div className="detail-caption-list">
                        {session.captions.some(
                          (caption) => caption.phase === 'save-acknowledged',
                        ) ? (
                          <ContinuousTranscript
                            captions={session.captions.filter(
                              (caption) => caption.phase === 'save-acknowledged',
                            )}
                            simulated
                            context="history"
                          />
                        ) : (
                          <EmptyTranscript />
                        )}
                      </div>
                      <div className="detail-bottom">
                        <LockKeyhole size={14} /> History in this preview is memory-only and resets
                        on refresh.
                      </div>
                    </>
                  ) : (
                    <div className="library-empty">
                      <p>Select a recording from Transcript library.</p>
                      <button type="button" className="secondary small" onClick={openLibrary}>
                        Open recordings
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </>
          )}

          {page === 'settings' && (
            <>
              <div className="page-heading">
                <div>
                  <div className="eyebrow accent">SYSTEM READINESS</div>
                  <h1>Settings</h1>
                  <p>Know exactly which pieces are real, mocked or awaiting team acceptance.</p>
                </div>
              </div>
              <ProfileNameSettings
                key={account.label}
                name={account.displayName ?? ''}
                onSave={savePreferredName}
              />
              <h2 className="cs-integration-title">Integration overview</h2>
              <div className="settings-grid">
                <section className="panel setting-card">
                  <div className="setting-icon">
                    <UserCircle size={22} />
                  </div>
                  <h3>Authentication</h3>
                  <p>
                    {config.mode === 'mock'
                      ? 'Local demo account only.'
                      : 'Amazon Cognito client configured. Backend identity enforcement remains the API owner’s responsibility.'}
                  </p>
                  <span className="tiny-status">
                    {config.mode === 'mock' ? 'FAKE-BACKED' : 'COGNITO CLIENT'}
                  </span>
                </section>
                <section className="panel setting-card">
                  <div className="setting-icon">
                    <Activity size={22} />
                  </div>
                  <h3>Streaming</h3>
                  <p>
                    AudioWorklet forwards selected audio through the shared EventStream client. AWS
                    mode uses a signed capability from the session API.
                  </p>
                  <span className="tiny-status">CAPTURE-TO-STREAM CONNECTED</span>
                </section>
                <section className="panel setting-card">
                  <div className="setting-icon">
                    <HardDrive size={22} />
                  </div>
                  <h3>Persistence</h3>
                  <p>
                    The control API can create sessions and acknowledge final text. Cloud history,
                    completion and deletion use the authenticated control API.
                  </p>
                </section>
              </div>
              {config.mode === 'aws' && (
                <section className="panel api-check">
                  <div>
                    <h3>API connectivity</h3>
                    <p>
                      Calls GET /v1/sessions with the Cognito access token. Does not infer a
                      response shape.
                    </p>
                  </div>
                  <button
                    className="secondary"
                    onClick={() => void checkApi()}
                    disabled={apiHealth === 'checking'}
                  >
                    <Wifi size={17} /> {apiHealth === 'checking' ? 'Checking…' : 'Test control API'}
                  </button>
                  <span role="status">
                    {apiHealth === 'reachable'
                      ? 'Control API reachable; session list validated.'
                      : apiHealth === 'unavailable'
                        ? 'API request failed. Check deployment, CORS, authorizer and contract.'
                        : ''}
                  </span>
                </section>
              )}
              {/*<section className="panel architecture-note">
                <h3>Accepted team architecture · Option A</h3>
                <div className="architecture-flow">
                  <span>React UI + AudioWorklet</span>
                  <span>→</span>
                  <span>Shared stream client</span>
                  <span>→</span>
                  <span>Amazon Transcribe</span>
                </div>
                <div className="architecture-flow secondary-flow">
                  <span>Cognito token</span>
                  <span>→</span>
                  <span>API Gateway + Lambda</span>
                  <span>→</span>
                  <span>DynamoDB / S3</span>
                </div>
                <p>
                  Important: No 16-byte application header, no browser AWS secret, and no raw
                  microphone archive in the accepted initial design.
                </p>
              </section>*/}
            </>
          )}
        </main>
      </div>

      {toast && (
        <button className="toast" onClick={() => setToast('')} role="status">
          {toast} <span>×</span>
        </button>
      )}
    </div>
  );
}
