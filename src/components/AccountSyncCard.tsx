import { useEffect, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import { LogIn, LogOut, UserCircle2 } from 'lucide-react';
import { setApiAsyncTokenProvider } from '@/api/client';
import { auth, authFetch, logOut, signInWithGoogle } from '@/lib/firebase';
import type { UiPreferences } from '@/preferences';

interface AccountSyncCardProps {
  uiPreferences: UiPreferences;
  onUiPreferencesChange?: (next: UiPreferences) => void;
}

export function AccountSyncCard({
  uiPreferences,
  onUiPreferencesChange,
}: AccountSyncCardProps) {
  const [user, setUser] = useState<User | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setApiAsyncTokenProvider(async () => {
      const current = auth.currentUser;
      return current ? current.getIdToken() : null;
    });

    const unsub = onAuthStateChanged(auth, async (nextUser) => {
      setUser(nextUser);
      setError(null);
      if (!nextUser) {
        setStatus(null);
        return;
      }
      try {
        const res = await authFetch('/api/users/me');
        if (!res.ok) return;
        const data = (await res.json()) as {
          preferences?: Partial<UiPreferences>;
        };
        if (data.preferences && onUiPreferencesChange) {
          onUiPreferencesChange({
            theme:
              data.preferences.theme === 'dark' ||
              data.preferences.theme === 'system' ||
              data.preferences.theme === 'high-contrast'
                ? data.preferences.theme
                : uiPreferences.theme,
            compactMode:
              typeof data.preferences.compactMode === 'boolean'
                ? data.preferences.compactMode
                : uiPreferences.compactMode,
            reduceMotion:
              typeof data.preferences.reduceMotion === 'boolean'
                ? data.preferences.reduceMotion
                : uiPreferences.reduceMotion,
            notifyOnComplete:
              typeof data.preferences.notifyOnComplete === 'boolean'
                ? data.preferences.notifyOnComplete
                : uiPreferences.notifyOnComplete,
            autoExpandTechnicalDetails:
              typeof data.preferences.autoExpandTechnicalDetails === 'boolean'
                ? data.preferences.autoExpandTechnicalDetails
                : uiPreferences.autoExpandTechnicalDetails,
          });
          setStatus('Preferences synced with your account.');
        }
      } catch {
        // Keep local preferences active if sync is temporarily unavailable
      }
    });

    return () => {
      unsub();
      setApiAsyncTokenProvider(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!user) return;
    const timer = window.setTimeout(async () => {
      try {
        await authFetch('/api/users/preferences', {
          method: 'PUT',
          body: JSON.stringify(uiPreferences),
        });
      } catch {
        // Non-blocking background preference save
      }
    }, 350);
    return () => window.clearTimeout(timer);
  }, [user, uiPreferences]);

  const handleSignIn = async () => {
    setBusy(true);
    setError(null);
    try {
      await signInWithGoogle();
    } catch {
      setError('Sign-in was cancelled or could not be completed.');
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = async () => {
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      await logOut();
    } catch {
      setError('Unable to sign out right now.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-white/10 bg-slate-950/60 p-4">
      <div className="flex min-w-0 items-center gap-3">
        <UserCircle2 className="h-6 w-6 shrink-0 text-cyan-300" />
        <div className="min-w-0">
          <div className="truncate text-xs font-semibold text-slate-100">
            {user ? user.displayName || user.email || 'Signed-in Account' : 'Account & Sync'}
          </div>
          <div className="truncate text-[11px] text-slate-400">
            {user
              ? status || `Signed in as ${user.email ?? 'Google user'}.`
              : 'Sign in with Google to save your preferences across sessions.'}
          </div>
          {error ? <div className="mt-1 text-[11px] text-red-300">{error}</div> : null}
        </div>
      </div>

      {user ? (
        <button
          type="button"
          onClick={() => void handleSignOut()}
          disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-slate-800 disabled:opacity-60"
        >
          <LogOut className="h-3.5 w-3.5" />
          Sign Out
        </button>
      ) : (
        <button
          type="button"
          onClick={() => void handleSignIn()}
          disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/30 bg-cyan-500/15 px-3 py-1.5 text-xs font-medium text-cyan-200 transition hover:bg-cyan-500/25 disabled:opacity-60"
        >
          <LogIn className="h-3.5 w-3.5" />
          Sign in with Google
        </button>
      )}
    </div>
  );
}
