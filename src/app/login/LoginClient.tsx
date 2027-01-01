'use client';

import { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import * as authActions from '@/app/actions/auth';
import SetupWizard from '@/app/components/setup/SetupWizard';
import { prehashPassword } from '@/app/lib/password-prehash';
import { useInsecureContext } from '@/app/lib/use-insecure-context';

type Mode = 'login' | 'register' | 'migration' | 'forgot';

interface LoginClientProps {
  /**
   * The first admin was created by the setup wizard and the wizard has not
   * finished yet (see login/page.tsx): keep showing it.
   */
  resumeSetup?: boolean;
}

export default function LoginClient({ resumeSetup = false }: LoginClientProps) {
  const router = useRouter();
  // Only ever switched on. Server actions in the wizard (register, locale)
  // refresh this route; a later checkFirstRun() reports a user, but the wizard
  // must stay until the admin finishes it.
  const [showSetupWizard, setShowSetupWizard] = useState(resumeSetup);
  // Captured on mount: when the page is (re)loaded with the account already
  // created, the wizard resumes after the account step.
  const [resumeAfterAccount] = useState(resumeSetup);
  const [checking, setChecking] = useState(!resumeSetup);
  const insecureContext = useInsecureContext();
  const [mode, setMode] = useState<Mode>('login');
  const [registrationOpen, setRegistrationOpen] = useState(false);

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [migrationEmail, setMigrationEmail] = useState('');
  // Password typed on the login form; the migration step sends it so the
  // server can check it before replacing the legacy password.
  const [migrationCurrentPassword, setMigrationCurrentPassword] = useState('');

  const [error, setError] = useState('');
  const [forgotSuccess, setForgotSuccess] = useState('');
  const [loading, setLoading] = useState(false);
  const emailRef = useRef<HTMLInputElement>(null);

  const urlError = typeof window !== 'undefined'
    ? new URLSearchParams(window.location.search).get('error') ?? ''
    : '';
  const noAccess = urlError === 'no-access';
  const googleRegistrationClosed = urlError === 'google_registration_closed';
  const googleError = urlError.startsWith('google_') && !googleRegistrationClosed;

  useEffect(() => {
    authActions.checkFirstRun()
      .then(result => {
        if (result.isFirstRun) setShowSetupWizard(true);
        setRegistrationOpen(result.registrationOpen);
      })
      .catch(() => { /* fall back to the plain login form */ })
      .finally(() => setChecking(false));
  }, []);

  // A refresh after register() can turn resumeSetup on while mounted.
  const wizardVisible = showSetupWizard || resumeSetup;

  useEffect(() => {
    if (!checking && !wizardVisible) emailRef.current?.focus();
  }, [checking, wizardVisible]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email || !password) return;
    setLoading(true);
    setError('');
    try {
      const hashed = await prehashPassword(password);
      const result = await authActions.login(email, hashed);
      if (result.success) {
        const redirectTo = await authActions.getLoginRedirect();
        router.push(redirectTo);
      } else if ('needsMigration' in result && result.needsMigration) {
        setMigrationEmail(email);
        setMigrationCurrentPassword(password);
        setPassword('');
        setConfirmPassword('');
        setMode('migration');
      } else {
        setError(result.error || 'Invalid credentials.');
      }
    } catch {
      setError('An unexpected error occurred.');
    } finally {
      setLoading(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email || !password) return;
    if (password.length < 8) { setError('Password must be at least 8 characters.'); return; }
    if (password !== confirmPassword) { setError('Passwords do not match.'); return; }
    setLoading(true);
    setError('');
    try {
      const hashed = await prehashPassword(password);
      const result = await authActions.register(email, hashed, name || undefined);
      if (result.success) {
        const redirectTo = await authActions.getLoginRedirect();
        router.push(redirectTo);
      } else {
        setError(result.error || 'Registration failed.');
      }
    } catch {
      setError('An unexpected error occurred.');
    } finally {
      setLoading(false);
    }
  };

  const handleForgot = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email) return;
    setLoading(true);
    setError('');
    setForgotSuccess('');
    try {
      const result = await authActions.requestPasswordReset(email);
      if (result.success) {
        setForgotSuccess(result.message);
      } else {
        setError(result.message);
      }
    } catch {
      setError('An unexpected error occurred.');
    } finally {
      setLoading(false);
    }
  };

  const handleMigration = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password.length < 8) { setError('Password must be at least 8 characters.'); return; }
    if (password !== confirmPassword) { setError('Passwords do not match.'); return; }
    setLoading(true);
    setError('');
    try {
      const hashed = await prehashPassword(password);
      const result = await authActions.migratePassword(migrationEmail, migrationCurrentPassword, hashed);
      if (result.success) {
        const redirectTo = await authActions.getLoginRedirect();
        router.push(redirectTo);
      } else {
        setError(result.error || 'Migration failed.');
      }
    } catch {
      setError('An unexpected error occurred.');
    } finally {
      setLoading(false);
    }
  };

  if (checking) return null;
  if (wizardVisible) {
    return (
      <SetupWizard
        accountCreated={resumeAfterAccount}
        onComplete={() => router.push('/')}
      />
    );
  }

  const isLogin = mode === 'login';
  const isRegister = mode === 'register';
  const isMigration = mode === 'migration';
  const isForgot = mode === 'forgot';

  const titleText = isMigration ? 'Set New Password' : isForgot ? 'Reset Password' : isLogin ? 'Log On to Allerac' : 'Create Account';
  const submitLabel = loading ? 'Please wait...' : isMigration ? 'Set Password' : isForgot ? 'Send Reset Link' : isLogin ? 'OK' : 'Register';
  const handleSubmit = isMigration ? handleMigration : isForgot ? handleForgot : isLogin ? handleLogin : handleRegister;

  return (
    <div style={{
      background: 'linear-gradient(135deg, #6366f1 0%, #4c1d95 60%, #1e1b4b 100%)',
      height: '100dvh',
      overflowY: 'auto',
      display: 'flex',
      padding: '12px',
      boxSizing: 'border-box',
      fontFamily: 'Arial, sans-serif',
    }}>
      <link href="https://fonts.googleapis.com/css2?family=Press+Start+2P&display=swap" rel="stylesheet" />

      {/* Win95 dialog */}
      <div style={{
        background: '#c0c0c0',
        border: '2px solid',
        borderColor: '#ffffff #808080 #808080 #ffffff',
        boxShadow: '4px 4px 0 #000',
        width: '100%',
        maxWidth: '340px',
        // Centers when it fits, scrolls from the top when it does not.
        margin: 'auto',
      }}>
        {/* Title bar */}
        <div style={{
          background: '#000080',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '4px 6px',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <img src="/icon-nobg-purple.svg" alt="Allerac" style={{ width: 16, height: 16 }} />
            <span style={{ color: '#fff', fontSize: '11px', fontWeight: 'bold' }}>{titleText}</span>
          </div>
          <div style={{ display: 'flex', gap: '2px' }}>
            {['_', '□', '✕'].map(s => (
              <div key={s} style={{
                width: 16, height: 14,
                background: '#c0c0c0',
                border: '1px solid',
                borderColor: '#ffffff #808080 #808080 #ffffff',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontSize: '9px', color: '#000', cursor: 'default',
              }}>{s}</div>
            ))}
          </div>
        </div>

        {/* Body */}
        <form onSubmit={handleSubmit} style={{ padding: '16px' }}>
          {/* Header */}
          {!isMigration && !isForgot && (
            <div style={{ display: 'flex', gap: '12px', marginBottom: '16px', alignItems: 'center' }}>
              <img src="/icon-nobg-purple.svg" alt="Allerac" style={{ width: 36, height: 36, flexShrink: 0 }} />
              <span style={{ fontSize: '11px', lineHeight: 1.5, color: '#000' }}>
                {isLogin
                  ? 'Type your credentials to log on to Allerac.'
                  : 'Fill in the details below to create your account.'}
              </span>
            </div>
          )}
          {isForgot && (
            <div style={{ marginBottom: '16px', fontSize: '11px', color: '#000', lineHeight: 1.6 }}>
              Enter your email address and we&apos;ll send you a link to reset your password.
            </div>
          )}
          {isMigration && (
            <div style={{ marginBottom: '16px', fontSize: '11px', color: '#000', lineHeight: 1.6 }}>
              Your account needs a password update. Please choose a new password for <strong>{migrationEmail}</strong>.
            </div>
          )}

          {/* Fields */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '12px' }}>
            {isRegister && (
              <Field label="Name (optional):">
                <Win95Input value={name} onChange={setName} placeholder="" disabled={loading} />
              </Field>
            )}
            {!isMigration && (
              <Field label="User name:">
                <Win95Input ref={emailRef} type="email" value={email} onChange={setEmail} disabled={loading} />
              </Field>
            )}
            {!isForgot && (
              <Field label="Password:">
                <Win95Input type="password" value={password} onChange={setPassword} disabled={loading} />
              </Field>
            )}
            {(isRegister || isMigration) && (
              <Field label="Confirm:">
                <Win95Input type="password" value={confirmPassword} onChange={setConfirmPassword} disabled={loading} />
              </Field>
            )}
          </div>

          {insecureContext && (
            <div role="alert" style={{ fontSize: '10px', color: '#804000', background: '#fff8dc', border: '1px solid #c08000', padding: '6px 8px', marginBottom: '8px', lineHeight: 1.5 }}>
              This page was opened over HTTP. Sign-in only works over a secure connection: open it with https:// instead.
            </div>
          )}

          {noAccess && !error && (
            <div style={{ fontSize: '10px', color: '#804000', background: '#fff8dc', border: '1px solid #c08000', padding: '6px 8px', marginBottom: '8px', lineHeight: 1.5 }}>
              Your account is pending access. Please contact the administrator to get a domain assigned.
            </div>
          )}

          {error && (
            <div style={{ fontSize: '10px', color: '#cc0000', marginBottom: '8px' }}>{error}</div>
          )}
          {forgotSuccess && (
            <div style={{ fontSize: '10px', color: '#006600', background: '#f0fff0', border: '1px solid #006600', padding: '6px 8px', marginBottom: '8px', lineHeight: 1.5 }}>
              {forgotSuccess}
            </div>
          )}

          <div style={{ height: '1px', background: '#808080', borderBottom: '1px solid #fff', marginBottom: '12px' }} />

          {/* Google Sign-In — only on login/register */}
          {(isLogin || isRegister) && (
            <div style={{ marginBottom: '12px' }}>
              <a
                href="/api/auth/google"
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px',
                  width: '100%', padding: '6px 0', boxSizing: 'border-box',
                  background: '#fff', border: '2px solid',
                  borderColor: '#ffffff #808080 #808080 #ffffff',
                  boxShadow: '1px 1px 0 #000',
                  fontSize: '11px', color: '#000', cursor: 'pointer', textDecoration: 'none',
                  fontFamily: 'Arial, sans-serif',
                }}
              >
                <svg width="16" height="16" viewBox="0 0 48 48" style={{ flexShrink: 0 }}>
                  <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
                  <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
                  <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
                  <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.18 1.48-4.97 2.31-8.16 2.31-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
                </svg>
                Sign in with Google
              </a>
              {googleError && (
                <div style={{ fontSize: '10px', color: '#cc0000', marginTop: '6px' }}>
                  Google sign-in failed. Please try again or use email/password.
                </div>
              )}
              {googleRegistrationClosed && (
                <div style={{ fontSize: '10px', color: '#cc0000', marginTop: '6px' }}>
                  Registration is closed on this instance. Ask an administrator for an invite.
                </div>
              )}
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            {/* Toggle links */}
            {!isMigration && !isForgot && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                {(registrationOpen || !isLogin) && (
                  <button
                    type="button"
                    onClick={() => { setMode(isLogin ? 'register' : 'login'); setError(''); }}
                    style={{ background: 'none', border: 'none', fontSize: '10px', color: '#000080', cursor: 'pointer', textDecoration: 'underline', padding: 0, textAlign: 'left' }}
                  >
                    {isLogin ? 'Create account' : 'Back to login'}
                  </button>
                )}
                {isLogin && (
                  <button
                    type="button"
                    onClick={() => { setMode('forgot'); setError(''); setForgotSuccess(''); }}
                    style={{ background: 'none', border: 'none', fontSize: '10px', color: '#000080', cursor: 'pointer', textDecoration: 'underline', padding: 0, textAlign: 'left' }}
                  >
                    Forgot password?
                  </button>
                )}
              </div>
            )}
            {(isMigration || isForgot) && (
              <button
                type="button"
                onClick={() => { setMode('login'); setError(''); setForgotSuccess(''); setMigrationCurrentPassword(''); }}
                style={{ background: 'none', border: 'none', fontSize: '10px', color: '#000080', cursor: 'pointer', textDecoration: 'underline', padding: 0 }}
              >
                Back to login
              </button>
            )}

            <div style={{ display: 'flex', gap: '8px' }}>
              {!forgotSuccess && (
                <Win95Button type="submit" disabled={loading}>
                  {submitLabel}
                </Win95Button>
              )}
              {!isMigration && !isForgot && (
                <Win95Button type="button" onClick={() => { setEmail(''); setPassword(''); setError(''); }}>
                  Cancel
                </Win95Button>
              )}
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '110px 1fr', alignItems: 'center', gap: '8px' }}>
      <label style={{ fontSize: '11px', textAlign: 'right', color: '#000' }}>{label}</label>
      {children}
    </div>
  );
}

const Win95Input = function Win95Input({
  ref,
  type = 'text',
  value,
  onChange,
  disabled,
  placeholder,
}: {
  ref?: React.Ref<HTMLInputElement>;
  type?: string;
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  placeholder?: string;
}) {
  return (
    <input
      ref={ref}
      type={type}
      value={value}
      onChange={e => onChange(e.target.value)}
      disabled={disabled}
      placeholder={placeholder}
      style={{
        border: '2px solid',
        borderColor: '#808080 #ffffff #ffffff #808080',
        background: '#fff',
        color: '#000',
        padding: '2px 4px',
        fontSize: '12px',
        fontFamily: 'Arial, sans-serif',
        outline: 'none',
        width: '100%',
        boxSizing: 'border-box',
      }}
    />
  );
};

function Win95Button({
  children, type = 'button', disabled, onClick,
}: {
  children: React.ReactNode;
  type?: 'button' | 'submit';
  disabled?: boolean;
  onClick?: () => void;
}) {
  const [pressed, setPressed] = useState(false);
  return (
    <button
      type={type}
      disabled={disabled}
      onClick={onClick}
      onMouseDown={() => setPressed(true)}
      onMouseUp={() => setPressed(false)}
      onMouseLeave={() => setPressed(false)}
      style={{
        minWidth: '72px',
        padding: '4px 8px',
        background: '#c0c0c0',
        border: '2px solid',
        borderColor: pressed ? '#808080 #ffffff #ffffff #808080' : '#ffffff #808080 #808080 #ffffff',
        fontSize: '11px',
        fontFamily: 'Arial, sans-serif',
        color: '#000',
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.6 : 1,
      }}
    >
      {children}
    </button>
  );
}
