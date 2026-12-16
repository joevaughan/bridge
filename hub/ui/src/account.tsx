// The signed-in person in the header, and the calm message for "sign-in did not hold".
import { useEffect, useRef, useState } from 'preact/hooks';
import { RETRY_URL, fetchMe, onSignInFailed, signOut } from './auth';

/** Reads /api/me once at start. `name` is empty when nothing should be shown. */
export function useAccount(): { name: string; username: string; failed: boolean } {
  const [who, setWho] = useState({ name: '', username: '' });
  const [failed, setFailed] = useState(false);
  useEffect(() => onSignInFailed(setFailed), []);
  useEffect(() => {
    let live = true;
    void fetchMe().then((m) => {
      if (live && m.kind === 'person') setWho({ name: m.name, username: m.username });
    });
    return () => {
      live = false;
    };
  }, []);
  return { ...who, failed };
}

export function UserChip({ name, username }: { name: string; username: string }) {
  const [phase, setPhase] = useState<'idle' | 'busy' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const onClick = () => {
    if (phase === 'busy') return;
    setPhase('busy');
    signOut().catch(() => {
      setPhase('failed');
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setPhase('idle'), 4000);
    });
  };
  return (
    <div class="me">
      <span class="mename" title={username && username !== name ? `${name} (${username})` : name}>
        {name}
      </span>
      <button type="button" class="signout" disabled={phase === 'busy'} onClick={onClick} aria-label={`Sign out ${name}`}>
        {phase === 'busy' ? 'Signing out…' : phase === 'failed' ? 'Failed, retry' : 'Sign out'}
      </button>
    </div>
  );
}

export function SignInFailed() {
  return (
    <main class="signin-failed">
      <div class="sf-card" role="alert">
        <h1>Sign-in did not hold</h1>
        <p>You were sent to sign in and came back, but the Bridge still did not accept the session. Nothing is wrong with your account that this page can tell.</p>
        <a class="listlink" href={RETRY_URL}>
          Try again
        </a>
      </div>
    </main>
  );
}
