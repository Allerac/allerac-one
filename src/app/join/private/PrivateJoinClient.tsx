'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { prehashPassword } from '@/app/lib/password-prehash';

type InviteKind = 'invite' | 'password_reset';

const EXPIRED_MSG =
  'This invite link has expired or was already used. Ask your workspace admin for a new one.';

function extractTokenFromHash(hash: string): string {
  const clean = hash.replace(/^#/, '');
  const params = new URLSearchParams(clean);
  return params.get('token')?.trim() ?? '';
}

export default function PrivateJoinClient() {
  const router = useRouter();
  const [token, setToken] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [kind, setKind] = useState<InviteKind>('invite');
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const hashToken = extractTokenFromHash(window.location.hash);
    if (window.location.hash) {
      window.history.replaceState(null, '', window.location.pathname);
    }
    let cancelled = false;
    if (!hashToken) {
      // Defer the state update out of the effect body to avoid a synchronous cascading render.
      queueMicrotask(() => {
        if (cancelled) return;
        setError(EXPIRED_MSG);
        setLoading(false);
      });
      return () => {
        cancelled = true;
      };
    }
    queueMicrotask(() => {
      if (!cancelled) setToken(hashToken);
    });

    fetch('/api/v1/private/invites/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: hashToken }),
    })
      .then((res) => res.json())
      .then((data) => {
        if (cancelled) return;
        if (!data?.valid) {
          setError(data?.error || EXPIRED_MSG);
        } else {
          setKind(data.kind);
          setEmail(data.email);
        }
      })
      .catch(() => {
        if (!cancelled) setError(EXPIRED_MSG);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;
    setError(null);

    if (password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }

    setSubmitting(true);
    try {
      const prehashed = await prehashPassword(password);
      const res = await fetch('/api/v1/private/invites/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          password: prehashed,
          ...(kind === 'invite' ? { name: name.trim() } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        setError(data?.error || EXPIRED_MSG);
        setSubmitting(false);
        return;
      }
      router.replace(data.redirectTo || '/team');
    } catch {
      setError('Could not complete setup. Please try again.');
      setSubmitting(false);
    }
  }

  return (
    <main className="min-h-screen flex items-center justify-center bg-slate-50 px-4">
      <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-8 shadow-sm">
        <h1 className="text-xl font-semibold text-slate-900">
          {kind === 'password_reset' ? 'Set a new password' : 'Join workspace'}
        </h1>

        {loading ? (
          <p className="mt-4 text-sm text-slate-600">Checking your link...</p>
        ) : !email ? (
          <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
            {error || EXPIRED_MSG}
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="mt-6 space-y-4">
            <div>
              <label className="block text-sm font-medium text-slate-700" htmlFor="invite-email">
                Email
              </label>
              <input
                id="invite-email"
                type="email"
                value={email}
                readOnly
                className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-100 px-3 py-2 text-sm text-slate-700"
              />
            </div>

            {kind === 'invite' && (
              <div>
                <label className="block text-sm font-medium text-slate-700" htmlFor="invite-name">
                  Your name
                </label>
                <input
                  id="invite-name"
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Jane Doe"
                  maxLength={120}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-purple-700 focus:outline-none"
                />
              </div>
            )}

            <div>
              <label className="block text-sm font-medium text-slate-700" htmlFor="invite-password">
                {kind === 'password_reset' ? 'New password' : 'Password'}
              </label>
              <input
                id="invite-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                minLength={8}
                autoComplete="new-password"
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-purple-700 focus:outline-none"
              />
            </div>

            {error && (
              <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full rounded-lg bg-[#4c1d95] px-4 py-2.5 text-sm font-medium text-white hover:bg-[#3b1578] disabled:opacity-50"
            >
              {submitting
                ? 'Saving...'
                : kind === 'password_reset'
                  ? 'Set new password'
                  : 'Create account'}
            </button>
          </form>
        )}
      </div>
    </main>
  );
}
