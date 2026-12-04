'use client';

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import type { TerminalProvider } from '@/app/terminal/providers';
import { needsTerminalUnlock, readTerminalResponse, terminalErrorMessage } from '@/app/terminal/terminal-request';
import TerminalUnlockForm from '@/app/terminal/TerminalUnlockForm';

type Identity = 'service' | 'self';
type ActingAs = { kind: 'service' } | { kind: 'user'; you: boolean; name: string | null; email: string } | null;
type Connection = { connected: boolean; scopes: string[]; expiresAt: string | null; actingAs?: ActingAs };
type Option = { id: string; scopes: string[] };
type ConnectionResponse = { connection: Connection; options: Option[]; otherTerminalUsers?: number };

export default function TerminalApiConnection({ provider }: { provider: TerminalProvider }) {
  const t = useTranslations('terminal.api');
  const tErrors = useTranslations('terminal.errors');
  const [connection, setConnection] = useState<Connection | null>(null);
  const [options, setOptions] = useState<Option[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [identity, setIdentity] = useState<Identity>('service');
  const [otherUsers, setOtherUsers] = useState(0);
  const [busy, setBusy] = useState(false);
  const [locked, setLocked] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const data = await readTerminalResponse<ConnectionResponse>(await fetch(`/api/terminal/connection?provider=${provider}`, { cache: 'no-store', signal }));
      if (signal?.aborted) return;
      setConnection(data.connection); setOptions(data.options);
      setSelected(data.options.filter(option => option.scopes.every(scope => data.connection.scopes.includes(scope))).map(option => option.id));
      const acting = data.connection.actingAs;
      setIdentity(acting?.kind === 'user' && acting.you ? 'self' : 'service');
      setOtherUsers(data.otherTerminalUsers ?? 0);
      setError('');
    } catch (e) { if (!signal?.aborted) setError(terminalErrorMessage(e, tErrors, 'checkFailed')); }
  }, [provider, tErrors]);
  useEffect(() => { const controller = new AbortController(); void load(controller.signal); return () => controller.abort(); }, [load]);

  async function change(disconnect: boolean) {
    setBusy(true); setError(''); setMessage('');
    try {
      const scopes = [...new Set(options.filter(option => selected.includes(option.id)).flatMap(option => option.scopes))];
      const response = await fetch(`/api/terminal/connection?provider=${provider}`, { method: disconnect ? 'DELETE' : 'POST', headers: { 'Content-Type': 'application/json' }, ...(!disconnect ? { body: JSON.stringify({ scopes, identity }) } : {}) });
      const data = await readTerminalResponse<{ connection: Connection }>(response);
      setConnection(data.connection);
      setMessage(disconnect ? t('revoked') : t('connectedMessage'));
    } catch (e) {
      if (needsTerminalUnlock(e)) setLocked(true);
      else setError(terminalErrorMessage(e, tErrors, 'connectionFailed'));
    }
    finally { setBusy(false); }
  }

  return <div className="mt-5 border-t border-slate-500/30 pt-4">
    <h3 className="text-sm font-semibold">{t('title')}</h3>
    <p className="my-2 text-xs opacity-70">{t('description')}</p>
    <p className="mb-2 text-sm">{connection ? connection.connected ? t('statusConnected') : t('statusDisconnected') : t('statusChecking')}</p>
    {connection?.connected && connection.actingAs && <p className="mb-2 text-xs opacity-80">{connection.actingAs.kind === 'service' ? t('actingAsService') : connection.actingAs.you ? t('actingAsYou') : t('actingAsUser', { name: connection.actingAs.name || connection.actingAs.email })}</p>}
    {connection?.connected && connection.expiresAt && <p className="mb-2 text-xs opacity-60">{t('validUntil', { date: new Date(connection.expiresAt).toLocaleDateString() })}</p>}
    <fieldset className="mb-3">
      <legend className="mb-1 text-xs font-medium">{t('identityLabel')}</legend>
      {(['service', 'self'] as const).map(value => <label key={value} className="flex items-start gap-2 text-xs"><input type="radio" name={`terminal-api-identity-${provider}`} disabled={busy} checked={identity === value} onChange={() => setIdentity(value)} /><span>{t(value === 'service' ? 'identityService' : 'identitySelf')}</span></label>)}
    </fieldset>
    {identity === 'self' && <p role="note" className="mb-3 text-xs text-amber-500">{t('selfWarning')}{otherUsers > 0 && ` ${t('selfWarningOthers', { count: otherUsers })}`}</p>}
    <p className="mb-2 text-xs opacity-70">{t('baseScopes')}</p>
    <div className="mb-3 space-y-2">{options.map(option => <label key={option.id} className="flex items-start gap-2 text-xs"><input type="checkbox" disabled={busy} checked={selected.includes(option.id)} onChange={event => setSelected(current => event.target.checked ? [...current, option.id] : current.filter(id => id !== option.id))} /><span>{t(`scopes.${option.id}`)}</span></label>)}</div>
    {locked && <TerminalUnlockForm compact onUnlocked={() => { setLocked(false); void change(false); }} />}
    {error && <p role="alert" className="mb-2 text-xs text-amber-500">{error}</p>}
    {message && <p role="status" className="mb-2 text-xs text-indigo-400">{message}</p>}
    <div className="flex flex-wrap gap-3"><button disabled={busy || !connection} onClick={() => void change(false)} className="rounded-lg bg-indigo-600 px-3 py-2 text-xs text-white disabled:opacity-40">{connection?.connected ? t('update') : t('connect')}</button>
      <button disabled={busy} onClick={() => void change(true)} className="text-xs underline disabled:opacity-40">{t('disconnect')}</button>
      <button disabled={busy} onClick={() => void load()} className="text-xs underline disabled:opacity-40">{t('check')}</button></div>
  </div>;
}
