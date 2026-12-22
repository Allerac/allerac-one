'use client';

import { useState } from 'react';
import { useTranslations, useLocale } from 'next-intl';
import * as authActions from '@/app/actions/auth';
import * as userActions from '@/app/actions/user';
import { prehashPassword } from '@/app/lib/password-prehash';

interface LoginModalProps {
  isOpen: boolean;
  onClose?: () => void;
  isDarkMode: boolean;
  onAuthSuccess: (user: { id: string; email: string; name: string | null }) => void;
  preventClose?: boolean;
}

type Tab = 'login' | 'register';

export default function LoginModal({
  isOpen,
  onClose,
  isDarkMode,
  onAuthSuccess,
  preventClose = false,
}: LoginModalProps) {
  const t = useTranslations('login');
  const locale = useLocale();
  const [activeTab, setActiveTab] = useState<Tab>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [name, setName] = useState('');
  const [language, setLanguage] = useState(locale);
  const [languageChanged, setLanguageChanged] = useState(false);
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isMigrating, setIsMigrating] = useState(false);
  const [migrationEmail, setMigrationEmail] = useState('');
  // Password typed on the login form; the migration step sends it so the
  // server can check it before replacing the legacy password.
  const [migrationCurrentPassword, setMigrationCurrentPassword] = useState('');

  if (!isOpen) return null;

  const resetForm = () => {
    setEmail('');
    setPassword('');
    setConfirmPassword('');
    setName('');
    setError('');
    setIsMigrating(false);
    setMigrationEmail('');
    setMigrationCurrentPassword('');
  };

  const switchTab = (tab: Tab) => {
    setActiveTab(tab);
    resetForm();
  };

  const validateForm = (): string | null => {
    if (!email || !email.includes('@')) {
      return t('validEmail');
    }

    if (password.length < 8) {
      return t('passwordLength');
    }

    if (activeTab === 'register' && !name.trim()) {
      return t('nameRequired');
    }

    if (activeTab === 'register' && password !== confirmPassword) {
      return t('passwordsNoMatch');
    }

    return null;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    const validationError = validateForm();
    if (validationError) {
      setError(validationError);
      return;
    }

    setIsLoading(true);

    try {
      let result;
      const hashedPassword = await prehashPassword(password);
      if (activeTab === 'login') {
        result = await authActions.login(email, hashedPassword);
      } else {
        // Update language if registering with a different language
        if (language !== locale) {
          await userActions.updateLanguage(language);
          setLanguageChanged(true);
        }
        result = await authActions.register(email, hashedPassword, name || undefined);
      }

      if (result.success) {
        // If language was changed, reload page to apply new locale before showing onboarding
        if (languageChanged) {
          window.location.reload();
        } else {
          onAuthSuccess(result.user);
          resetForm();
        }
      } else if ('needsMigration' in result && result.needsMigration) {
        setIsMigrating(true);
        setMigrationEmail(email);
        setMigrationCurrentPassword(password);
        setPassword('');
        setConfirmPassword('');
        setError('');
      } else {
        setError(result.error);
      }
    } catch (err) {
      setError(t('unexpectedError'));
      console.error('Auth error:', err);
    } finally {
      setIsLoading(false);
    }
  };

  const handleMigrationSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (password.length < 8) {
      setError(t('passwordLength'));
      return;
    }

    if (password !== confirmPassword) {
      setError(t('passwordsNoMatch'));
      return;
    }

    setIsLoading(true);

    try {
      const hashedPassword = await prehashPassword(password);
      const result = await authActions.migratePassword(migrationEmail, migrationCurrentPassword, hashedPassword);

      if (result.success) {
        onAuthSuccess(result.user);
        resetForm();
      } else {
        setError(result.error);
      }
    } catch (err) {
      setError(t('unexpectedError'));
      console.error('Migration error:', err);
    } finally {
      setIsLoading(false);
    }
  };

  const handleBackdropClick = (e: React.MouseEvent) => {
    if (e.target === e.currentTarget && !preventClose && onClose) {
      onClose();
    }
  };

  const inputClass = `w-full px-4 py-2 rounded-lg border focus:outline-none focus:ring-2 focus:ring-brand-500 ${
    isDarkMode
      ? 'bg-gray-700 border-gray-600 text-gray-100 placeholder-gray-400'
      : 'bg-white border-gray-300 text-gray-900 placeholder-gray-400'
  }`;

  const labelClass = `block text-sm font-medium mb-1 ${isDarkMode ? 'text-gray-300' : 'text-gray-700'}`;

  return (
    <div
      className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-50 p-4"
      onClick={handleBackdropClick}
    >
      <div
        className={`backdrop-blur-md rounded-lg shadow-xl max-w-md w-full ${
          isDarkMode
            ? 'bg-gray-800/95 border border-gray-700'
            : 'bg-white/95 border border-gray-200'
        }`}
      >
        {/* Header */}
        <div
          className={`p-6 border-b flex items-center justify-between ${
            isDarkMode ? 'border-gray-700' : 'border-gray-200'
          }`}
        >
          <h2
            className={`text-xl font-semibold ${isDarkMode ? 'text-gray-100' : 'text-gray-900'}`}
          >
            {isMigrating ? t('securityUpgrade') : activeTab === 'login' ? t('welcomeBack') : t('createAccount')}
          </h2>
          {!preventClose && onClose && (
            <button
              onClick={onClose}
              className={`transition-colors ${
                isDarkMode
                  ? 'text-gray-400 hover:text-gray-300'
                  : 'text-gray-400 hover:text-gray-600'
              }`}
            >
              <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          )}
        </div>

        {isMigrating ? (
          /* Migration form */
          <form onSubmit={handleMigrationSubmit} className="p-6 space-y-4">
            <p className={`text-sm ${isDarkMode ? 'text-gray-300' : 'text-gray-600'}`}>
              {t('migrationDescription')}
            </p>

            {error && (
              <div
                className={`p-3 rounded-lg text-sm ${
                  isDarkMode
                    ? 'bg-red-900/50 text-red-300 border border-red-700'
                    : 'bg-red-50 text-red-700 border border-red-200'
                }`}
              >
                {error}
              </div>
            )}

            <div>
              <label className={labelClass}>{t('newPassword')}</label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={t('atLeast8Chars')}
                required
                className={inputClass}
              />
            </div>

            <div>
              <label className={labelClass}>{t('confirmPassword')}</label>
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder={t('confirmYourPassword')}
                required
                className={inputClass}
              />
            </div>

            <button
              type="submit"
              disabled={isLoading}
              className={`w-full py-2 px-4 rounded-lg font-medium transition-colors ${
                isLoading ? 'bg-gray-400 cursor-not-allowed' : 'bg-brand-900 hover:bg-brand-800 text-white'
              }`}
            >
              {isLoading ? (
                <span className="flex items-center justify-center">
                  <svg
                    className="animate-spin -ml-1 mr-2 h-4 w-4 text-white"
                    xmlns="http://www.w3.org/2000/svg"
                    fill="none"
                    viewBox="0 0 24 24"
                  >
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path
                      className="opacity-75"
                      fill="currentColor"
                      d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                    />
                  </svg>
                  {t('updatingPassword')}
                </span>
              ) : (
                t('setNewPassword')
              )}
            </button>

            <button
              type="button"
              onClick={() => { setIsMigrating(false); setPassword(''); setConfirmPassword(''); setError(''); setMigrationCurrentPassword(''); }}
              className={`w-full py-2 px-4 rounded-lg font-medium transition-colors ${
                isDarkMode
                  ? 'text-gray-400 hover:text-gray-300'
                  : 'text-gray-500 hover:text-gray-700'
              }`}
            >
              {t('back')}
            </button>
          </form>
        ) : (
          <>
            {/* Tabs */}
            <div className={`flex border-b ${isDarkMode ? 'border-gray-700' : 'border-gray-200'}`}>
              <button
                onClick={() => switchTab('login')}
                className={`flex-1 py-3 text-sm font-medium transition-colors ${
                  activeTab === 'login'
                    ? isDarkMode
                      ? 'text-brand-400 border-b-2 border-brand-400'
                      : 'text-brand-600 border-b-2 border-brand-600'
                    : isDarkMode
                    ? 'text-gray-400 hover:text-gray-300'
                    : 'text-gray-500 hover:text-gray-700'
                }`}
              >
                {t('login')}
              </button>
              <button
                onClick={() => switchTab('register')}
                className={`flex-1 py-3 text-sm font-medium transition-colors ${
                  activeTab === 'register'
                    ? isDarkMode
                      ? 'text-brand-400 border-b-2 border-brand-400'
                      : 'text-brand-600 border-b-2 border-brand-600'
                    : isDarkMode
                    ? 'text-gray-400 hover:text-gray-300'
                    : 'text-gray-500 hover:text-gray-700'
                }`}
              >
                {t('register')}
              </button>
            </div>

            {/* Login / Register form */}
            <form onSubmit={handleSubmit} className="p-6 space-y-4">
              {error && (
                <div
                  className={`p-3 rounded-lg text-sm ${
                    isDarkMode
                      ? 'bg-red-900/50 text-red-300 border border-red-700'
                      : 'bg-red-50 text-red-700 border border-red-200'
                  }`}
                >
                  {error}
                </div>
              )}

              {activeTab === 'register' && (
                <>
                  <div>
                    <label className={labelClass}>{t('name')}</label>
                    <input
                      type="text"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder={t('yourName')}
                      className={inputClass}
                    />
                  </div>
                  <div>
                    <label htmlFor="language-select" className={labelClass}>{t('language')}</label>
                    <select
                      id="language-select"
                      value={language}
                      onChange={(e) => setLanguage(e.target.value)}
                      className={inputClass}
                    >
                      <option value="en">English</option>
                      <option value="pt">Português</option>
                      <option value="es">Español</option>
                    </select>
                  </div>
                </>
              )}

              <div>
                <label className={labelClass}>{t('email')}</label>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="your@email.com"
                  required
                  className={inputClass}
                />
              </div>

              <div>
                <label className={labelClass}>{t('password')}</label>
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={t('atLeast8Chars')}
                  required
                  className={inputClass}
                />
              </div>

              {activeTab === 'register' && (
                <div>
                  <label className={labelClass}>{t('confirmPassword')}</label>
                  <input
                    type="password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder={t('confirmYourPassword')}
                    required
                    className={inputClass}
                  />
                </div>
              )}

              <button
                type="submit"
                disabled={isLoading}
                className={`w-full py-2 px-4 rounded-lg font-medium transition-colors ${
                  isLoading ? 'bg-gray-400 cursor-not-allowed' : 'bg-brand-900 hover:bg-brand-800 text-white'
                }`}
              >
                {isLoading ? (
                  <span className="flex items-center justify-center">
                    <svg
                      className="animate-spin -ml-1 mr-2 h-4 w-4 text-white"
                      xmlns="http://www.w3.org/2000/svg"
                      fill="none"
                      viewBox="0 0 24 24"
                    >
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path
                        className="opacity-75"
                        fill="currentColor"
                        d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                      />
                    </svg>
                    {activeTab === 'login' ? t('loggingIn') : t('creatingAccount')}
                  </span>
                ) : activeTab === 'login' ? (
                  t('login')
                ) : (
                  t('createAccount')
                )}
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
