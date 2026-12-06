'use client';

import { useTheme } from '@/app/context/ThemeContext';
import { useState, useEffect, useTransition } from 'react';
import Link from 'next/link';
import * as adminActions from '@/app/actions/admin';
import * as inviteActions from '@/app/actions/invites';
import type { InviteRecord } from '@/app/actions/invites';
import type {
  AdminUser,
  AdminDomain,
  InstagramAccountEntry,
  TikTokAccountEntry,
  ApiKeyAuditEntry,
} from '@/app/actions/admin';
import type { CreditPlan, OperationPricing } from '@/app/services/credits/credit.service';
import type {
  PublicSystemSettings,
  SecretSystemSettingKey,
} from '@/app/services/system/system-settings.service';
import ApiKeyField from '@/app/components/settings/ApiKeyField';
import { MODELS } from '@/app/services/llm/models';
import TerminalAccessControl from './TerminalAccessControl';
import type { ApiKeyProvider } from '@/app/actions/api-keys';
import type { AdminIntegration } from './integrations';

interface AdminClientProps {
  initialUsers: AdminUser[];
  initialDomains: AdminDomain[];
  initialAllDomains: AdminDomain[];
  initialSystemSettings: PublicSystemSettings;
  initialInstagramAccounts: InstagramAccountEntry[];
  initialConnectedAdmins: Array<{ id: string; email: string; username: string }>;
  initialTikTokAccounts: TikTokAccountEntry[];
  initialTikTokConnectedAdmins: Array<{ id: string; email: string; display_name: string }>;
  initialCreditPlans: CreditPlan[];
  initialOperationPricing: OperationPricing[];
  /** Integrations whose module is enabled in this Unit; the tab is hidden when empty. */
  integrations: AdminIntegration[];
}

export default function AdminClient({
  initialUsers, initialDomains, initialAllDomains,
  initialSystemSettings, initialInstagramAccounts, initialConnectedAdmins,
  initialTikTokAccounts, initialTikTokConnectedAdmins,
  initialCreditPlans, initialOperationPricing, integrations,
}: AdminClientProps) {
  const { isDark: isDarkMode, toggleDark } = useTheme();
  const [users, setUsers] = useState<AdminUser[]>(initialUsers);
  const [creditPlans] = useState<CreditPlan[]>(initialCreditPlans);
  const [operationPricing, setOperationPricing] = useState<OperationPricing[]>(initialOperationPricing);
  const [pricingDraft, setPricingDraft] = useState<Record<string, {
    model: string;
    credits: string;
    providerCost: string;
  }>>(() => Object.fromEntries(initialOperationPricing.map(pricing => [
    pricing.operationType,
    {
      model: pricing.model,
      credits: String(pricing.credits),
      providerCost: pricing.providerCost === null ? '' : String(pricing.providerCost),
    },
  ])));
  const [pricingPending, setPricingPending] = useState<string | null>(null);
  const [pricingMessage, setPricingMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [domains] = useState<AdminDomain[]>(initialDomains);
  const [allDomains, setAllDomains] = useState<AdminDomain[]>(initialAllDomains);
  const [domainTogglingId, setDomainTogglingId] = useState<string | null>(null);

  // System settings state
  const [sysSettings, setSysSettings] = useState<PublicSystemSettings>(initialSystemSettings);
  const [secretDrafts, setSecretDrafts] = useState<Partial<Record<SecretSystemSettingKey, string>>>({});
  const [pendingClears, setPendingClears] = useState<SecretSystemSettingKey[]>([]);
  const [fromEmailDraft, setFromEmailDraft] = useState<string>(initialSystemSettings.resend_from_email ?? '');
  const [chatModelDraft, setChatModelDraft] = useState<string>(initialSystemSettings.default_chat_model ?? '');
  const [sysSettingsPending, setSysSettingsPending] = useState(false);
  const [sysSettingsMsg, setSysSettingsMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // Audit log state
  const [auditLog, setAuditLog] = useState<ApiKeyAuditEntry[]>([]);

  useEffect(() => {
    adminActions.getApiKeyAuditLog(50).then(setAuditLog).catch(() => {});
  }, []);

  // Instagram accounts state
  const [igAccounts, setIgAccounts] = useState<InstagramAccountEntry[]>(initialInstagramAccounts);
  const [connectedAdmins] = useState(initialConnectedAdmins);
  const [igNewLabel, setIgNewLabel] = useState('');
  const [igNewOwner, setIgNewOwner] = useState('');
  const [igRegisterPending, setIgRegisterPending] = useState(false);
  const [igRegisterError, setIgRegisterError] = useState('');
  const [igAssignPending, setIgAssignPending] = useState<string | null>(null);

  // TikTok accounts state
  const [tiktokAccounts, setTikTokAccounts] = useState<TikTokAccountEntry[]>(initialTikTokAccounts);
  const [tiktokConnectedAdmins] = useState(initialTikTokConnectedAdmins);
  const [tiktokNewLabel, setTikTokNewLabel] = useState('');
  const [tiktokNewOwner, setTikTokNewOwner] = useState('');
  const [tiktokRegisterPending, setTikTokRegisterPending] = useState(false);
  const [tiktokRegisterError, setTikTokRegisterError] = useState('');
  const [tiktokAssignPending, setTikTokAssignPending] = useState<string | null>(null);

  // Form state
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [selectedDomains, setSelectedDomains] = useState<string[]>([]);
  const [makeAdmin, setMakeAdmin] = useState(false);
  const [issueBridgeApiKey, setIssueBridgeApiKey] = useState(false);
  const [createdApiKeySecret, setCreatedApiKeySecret] = useState<string | null>(null);
  const [formError, setFormError] = useState('');
  const [formSuccess, setFormSuccess] = useState('');
  const [isPending, startTransition] = useTransition();

  // Invite state
  const [invites, setInvites] = useState<InviteRecord[]>([]);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteDomain, setInviteDomain] = useState('');
  const [inviteIssueApiKey, setInviteIssueApiKey] = useState(false);
  const [invitePending, setInvitePending] = useState(false);
  const [inviteMsg, setInviteMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [inviteRevokingToken, setInviteRevokingToken] = useState<string | null>(null);
  const [copiedInviteToken, setCopiedInviteToken] = useState<string | null>(null);

  // Delete state
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [userActionError, setUserActionError] = useState('');

  // Role toggle state
  const [roleChangingId, setRoleChangingId] = useState<string | null>(null);
  const [terminalChangingId, setTerminalChangingId] = useState<string | null>(null);

  // Active toggle state
  const [activeChangingId, setActiveChangingId] = useState<string | null>(null);

  // Domain editor state
  const [domainEditSelection, setDomainEditSelection] = useState<string[]>([]);
  const [domainSavePending, setDomainSavePending] = useState(false);
  const [domainError, setDomainError] = useState('');

  // Add user modals
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [showCreateModal, setShowCreateModal] = useState(false);

  // User detail modal
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);

  // Reset password state
  const [resetPassword, setResetPassword] = useState('');
  const [resetPending, setResetPending] = useState(false);
  const [resetMsg, setResetMsg] = useState<{ id: string; ok: boolean; text: string } | null>(null);

  // Credits state
  const [creditAmounts, setCreditAmounts] = useState<Record<string, string>>({});
  const [creditReasons, setCreditReasons] = useState<Record<string, string>>({});
  const [creditPendingId, setCreditPendingId] = useState<string | null>(null);
  const [creditMessage, setCreditMessage] = useState<{ id: string; ok: boolean; text: string } | null>(null);

  const [activeTab, setActiveTab] = useState<'users' | 'credits' | 'domains' | 'apikeys' | 'integrations'>('users');

  const toggleTheme = toggleDark;

  const d = isDarkMode;
  const bg = d ? 'bg-gray-900' : 'bg-gray-50';
  const cardBg = d ? 'bg-gray-800 border-gray-700' : 'bg-white border-gray-200';
  const text = d ? 'text-gray-100' : 'text-gray-900';
  const textMuted = d ? 'text-gray-400' : 'text-gray-500';
  const inputCls = `w-full px-3 py-2 rounded-md border text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 ${
    d ? 'bg-gray-700 border-gray-600 text-gray-100 placeholder-gray-500' : 'bg-white border-gray-300 text-gray-900 placeholder-gray-400'
  }`;
  const labelCls = `block text-xs font-medium mb-1 ${d ? 'text-gray-300' : 'text-gray-700'}`;
  const btnPrimary = 'px-4 py-2 rounded-md text-sm font-medium bg-indigo-600 hover:bg-indigo-700 text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed';
  const btnDanger = `px-3 py-1 rounded text-xs font-medium transition-colors ${
    d ? 'bg-red-900/40 text-red-400 hover:bg-red-900/60' : 'bg-red-50 text-red-600 hover:bg-red-100'
  }`;
  const btnLinkSmall = `px-3 py-1 rounded text-xs font-medium transition-colors ${
    d ? 'bg-indigo-900/40 text-indigo-300 hover:bg-indigo-900/60' : 'bg-indigo-50 text-indigo-600 hover:bg-indigo-100'
  }`;

  const refreshInvites = async () => {
    const list = await inviteActions.listInvites().catch(() => [] as InviteRecord[]);
    setInvites(list);
  };

  useEffect(() => { refreshInvites(); }, []);

  const handleSendInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setInviteMsg(null);
    setInvitePending(true);
    const result = await inviteActions.createInvite(inviteEmail, inviteDomain, inviteIssueApiKey);
    setInvitePending(false);
    if (result.success) {
      setInviteMsg({ ok: true, text: 'Invite sent!' });
      setInviteEmail('');
      setInviteDomain('');
      setInviteIssueApiKey(false);
      refreshInvites();
    } else {
      setInviteMsg({ ok: false, text: result.error });
    }
  };

  const handleRevokeInvite = async (token: string) => {
    setInviteRevokingToken(token);
    await inviteActions.revokeInvite(token);
    setInviteRevokingToken(null);
    refreshInvites();
  };

  const handleCopyInviteLink = async (token: string) => {
    const url = `${window.location.origin}/join?token=${token}`;
    await navigator.clipboard.writeText(url);
    setCopiedInviteToken(token);
    setTimeout(() => setCopiedInviteToken(null), 2000);
  };

  const refreshUsers = () => {
    startTransition(async () => {
      const updated = await adminActions.listUsers();
      setUsers(updated);
    });
  };

  const toggleDomain = (id: string) => {
    setSelectedDomains(prev =>
      prev.includes(id) ? prev.filter(d => d !== id) : [...prev, id]
    );
  };

  const bridgeDomainId = domains.find(d => d.slug === 'bridge')?.id;
  const canIssueBridgeApiKey = !makeAdmin && !!bridgeDomainId && selectedDomains.includes(bridgeDomainId);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError('');
    setFormSuccess('');
    setCreatedApiKeySecret(null);
    startTransition(async () => {
      const scopes = canIssueBridgeApiKey && issueBridgeApiKey ? ['health:proxy:read'] : undefined;
      const result = await adminActions.createDomainUser(email, password, selectedDomains, makeAdmin, scopes);
      if (result.success) {
        setFormSuccess('User created successfully.');
        setEmail('');
        setPassword('');
        setSelectedDomains([]);
        setMakeAdmin(false);
        setIssueBridgeApiKey(false);
        if (result.apiKeySecret) setCreatedApiKeySecret(result.apiKeySecret);
        refreshUsers();
      } else {
        setFormError(result.error);
      }
    });
  };

  const openUserModal = (user: AdminUser) => {
    setSelectedUserId(user.id);
    setDomainEditSelection(
      domains.filter(d => user.domains.includes(d.slug)).map(d => d.id)
    );
    setDomainError('');
    setUserActionError('');
    setResetPassword('');
    setResetMsg(null);
    setCreditMessage(null);
  };

  const closeUserModal = () => setSelectedUserId(null);

  const handleSaveDomains = async (userId: string) => {
    setDomainSavePending(true);
    setDomainError('');
    const result = await adminActions.updateUserDomains(userId, domainEditSelection);
    setDomainSavePending(false);
    if (result.success) {
      refreshUsers();
    } else {
      setDomainError(result.error);
    }
  };

  const handleActiveToggle = async (userId: string, isActive: boolean) => {
    setActiveChangingId(userId);
    const result = await adminActions.toggleUserActive(userId, isActive);
    setActiveChangingId(null);
    if (result.success) refreshUsers();
    else setUserActionError(result.error);
  };

  const handleTerminalAccess = async (userId: string, enabled: boolean) => {
    setTerminalChangingId(userId);
    const result = await adminActions.updateUserTerminalAccess(userId, enabled);
    setTerminalChangingId(null);
    if (result.success) refreshUsers();
    else setUserActionError(result.error);
  };

  const handleRoleChange = async (userId: string, makeAdmin: boolean) => {
    setRoleChangingId(userId);
    const result = await adminActions.updateUserRole(userId, makeAdmin);
    setRoleChangingId(null);
    if (result.success) refreshUsers();
    else setUserActionError(result.error);
  };

  const handleResetPassword = async (userId: string) => {
    setResetPending(true);
    setResetMsg(null);
    const result = await adminActions.resetUserPassword(userId, resetPassword);
    setResetPending(false);
    if (result.success) {
      setResetMsg({ id: userId, ok: true, text: 'Password updated.' });
      setResetPassword('');
    } else {
      setResetMsg({ id: userId, ok: false, text: result.error });
    }
  };

  const handleSaveSystemSettings = async () => {
    setSysSettingsPending(true);
    setSysSettingsMsg(null);
    const result = await adminActions.saveSystemSettings({
      values: { ...secretDrafts, resend_from_email: fromEmailDraft, default_chat_model: chatModelDraft },
      clear: pendingClears.filter(key => !secretDrafts[key]?.trim()),
    });
    setSysSettingsPending(false);
    if (result.success) {
      setSysSettings(result.settings);
      setSecretDrafts({});
      setPendingClears([]);
      setFromEmailDraft(result.settings.resend_from_email ?? '');
      setChatModelDraft(result.settings.default_chat_model ?? '');
      setSysSettingsMsg({ ok: true, text: 'Saved.' });
    } else {
      setSysSettingsMsg({ ok: false, text: result.error });
    }
  };

  const secretFieldProps = (key: SecretSystemSettingKey, provider?: ApiKeyProvider) => ({
    hasStoredValue: sysSettings[key].configured,
    storedHint: sysSettings[key].hint,
    value: secretDrafts[key] ?? '',
    onChange: (v: string) => {
      setSecretDrafts(prev => ({ ...prev, [key]: v }));
      if (v) setPendingClears(prev => prev.filter(k => k !== key));
    },
    onClear: () => setPendingClears(prev => (prev.includes(key) ? prev : [...prev, key])),
    clearPending: pendingClears.includes(key),
    onTestStored: provider ? () => adminActions.testStoredSystemKey(provider) : undefined,
  });

  const refreshIgAccounts = async () => {
    const updated = await adminActions.listInstagramAccounts();
    setIgAccounts(updated);
  };

  const handleRegisterIgAccount = async () => {
    if (!igNewLabel || !igNewOwner) return;
    setIgRegisterPending(true);
    setIgRegisterError('');
    const result = await adminActions.registerInstagramAccount(igNewOwner, igNewLabel);
    setIgRegisterPending(false);
    if (result.success) { setIgNewLabel(''); setIgNewOwner(''); refreshIgAccounts(); }
    else setIgRegisterError(result.error);
  };

  const handleDeleteIgAccount = async (accountId: string) => {
    await adminActions.deleteInstagramAccount(accountId);
    refreshIgAccounts();
  };

  const handleAssignIgAccount = async (userId: string, accountId: string) => {
    setIgAssignPending(userId);
    if (accountId) await adminActions.assignInstagramAccount(userId, accountId);
    else await adminActions.unassignInstagramAccount(userId);
    setIgAssignPending(null);
    refreshIgAccounts();
  };

  const refreshTikTokAccounts = async () => {
    const updated = await adminActions.listTikTokAccounts();
    setTikTokAccounts(updated);
  };

  const handleRegisterTikTokAccount = async () => {
    if (!tiktokNewLabel || !tiktokNewOwner) return;
    setTikTokRegisterPending(true);
    setTikTokRegisterError('');
    const result = await adminActions.registerTikTokAccount(tiktokNewOwner, tiktokNewLabel);
    setTikTokRegisterPending(false);
    if (result.success) {
      setTikTokNewLabel('');
      setTikTokNewOwner('');
      refreshTikTokAccounts();
    } else {
      setTikTokRegisterError(result.error);
    }
  };

  const handleDeleteTikTokAccount = async (accountId: string) => {
    await adminActions.deleteTikTokAccount(accountId);
    refreshTikTokAccounts();
  };

  const handleAssignTikTokAccount = async (userId: string, accountId: string) => {
    setTikTokAssignPending(userId);
    if (accountId) await adminActions.assignTikTokAccount(userId, accountId);
    else await adminActions.unassignTikTokAccount(userId);
    setTikTokAssignPending(null);
    refreshTikTokAccounts();
  };

  const handleDomainToggle = async (domainId: string, isActive: boolean) => {
    setDomainTogglingId(domainId);
    const result = await adminActions.toggleDomainActive(domainId, isActive);
    setDomainTogglingId(null);
    if (result.success) {
      setAllDomains(prev => prev.map(d => d.id === domainId ? { ...d, is_active: isActive } : d));
    }
  };

  const handleDomainMove = async (index: number, direction: 'up' | 'down') => {
    const next = [...allDomains];
    const swapIndex = direction === 'up' ? index - 1 : index + 1;
    if (swapIndex < 0 || swapIndex >= next.length) return;
    [next[index], next[swapIndex]] = [next[swapIndex], next[index]];
    setAllDomains(next);
    await adminActions.reorderDomains(next.map(d => d.id));
  };

  const handleDelete = async (userId: string) => {
    setUserActionError('');
    setDeletingId(userId);
    const result = await adminActions.deleteUser(userId);
    setDeletingId(null);
    if (result.success) {
      setUsers(prev => prev.filter(u => u.id !== userId));
      closeUserModal();
    } else {
      setUserActionError(result.error);
    }
  };

  const handleCreditAdjustment = async (userId: string) => {
    const credits = Number(creditAmounts[userId]);
    const reason = creditReasons[userId] ?? '';
    setCreditPendingId(userId);
    setCreditMessage(null);
    const result = await adminActions.adjustUserCredits(userId, credits, reason);
    setCreditPendingId(null);
    if (result.success) {
      setCreditAmounts(prev => ({ ...prev, [userId]: '' }));
      setCreditReasons(prev => ({ ...prev, [userId]: '' }));
      setCreditMessage({ id: userId, ok: true, text: 'Credits updated.' });
      refreshUsers();
    } else {
      setCreditMessage({ id: userId, ok: false, text: result.error });
    }
  };

  const handleUnlimitedToggle = async (userId: string, unlimited: boolean) => {
    setCreditPendingId(userId);
    setCreditMessage(null);
    const result = await adminActions.setUserUnlimitedCredits(userId, unlimited);
    setCreditPendingId(null);
    if (result.success) {
      setCreditMessage({ id: userId, ok: true, text: unlimited ? 'Unlimited enabled.' : 'Unlimited disabled.' });
      refreshUsers();
    } else {
      setCreditMessage({ id: userId, ok: false, text: result.error });
    }
  };

  const handlePlanChange = async (userId: string, planSlug: string) => {
    setCreditPendingId(userId);
    setCreditMessage(null);
    const result = await adminActions.assignUserCreditPlan(userId, planSlug);
    setCreditPendingId(null);
    if (result.success) {
      setCreditMessage({ id: userId, ok: true, text: 'Plan assigned and monthly balance reset.' });
      refreshUsers();
    } else {
      setCreditMessage({ id: userId, ok: false, text: result.error });
    }
  };

  const handlePricingSave = async (pricing: OperationPricing) => {
    const draft = pricingDraft[pricing.operationType];
    if (!draft) return;
    setPricingPending(pricing.operationType);
    setPricingMessage(null);
    const result = await adminActions.updateOperationPricing({
      operationType: pricing.operationType,
      provider: pricing.provider,
      model: draft.model.trim(),
      unit: pricing.unit,
      credits: Number(draft.credits),
      providerCost: draft.providerCost.trim() ? Number(draft.providerCost) : null,
      providerCostCurrency: pricing.providerCostCurrency,
    });
    setPricingPending(null);
    if (result.success) {
      setOperationPricing(prev => prev.map(item => (
        item.operationType === pricing.operationType ? result.pricing : item
      )));
      setPricingMessage({ ok: true, text: 'Pricing version activated.' });
    } else {
      setPricingMessage({ ok: false, text: result.error });
    }
  };

  const selectedUser = users.find(u => u.id === selectedUserId) ?? null;

  const tabs = [
    { id: 'users' as const, label: 'Users', count: users.length },
    { id: 'credits' as const, label: 'Credits' },
    { id: 'domains' as const, label: 'Domains', count: allDomains.length },
    { id: 'apikeys' as const, label: 'API Keys' },
    ...(integrations.length > 0 ? [{ id: 'integrations' as const, label: 'Integrations' }] : []),
  ];

  return (
    <div className={`h-full overflow-y-auto ${bg} ${text}`}>
      {/* Header */}
      <div className={`sticky top-0 z-10 border-b ${d ? 'border-gray-700 bg-gray-900' : 'border-gray-200 bg-white'}`}>
        <div className="max-w-5xl mx-auto px-3 sm:px-6">
          <div className="flex items-center justify-between py-3">
            <div className="flex items-center gap-2.5">
              <svg className="w-4 h-4 text-indigo-500 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" />
              </svg>
              <h1 className="text-sm font-semibold">Admin</h1>
            </div>
            <div className="flex items-center gap-1">
              <button onClick={toggleTheme} className={`p-1.5 rounded-md transition-colors ${d ? 'text-gray-400 hover:bg-gray-700' : 'text-gray-500 hover:bg-gray-100'}`} title={d ? 'Light mode' : 'Dark mode'}>
                {d ? (
                  <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z" /></svg>
                ) : (
                  <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z" /></svg>
                )}
              </button>
              <Link href="/admin/control-tower" className={`flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-md transition-colors ${d ? 'text-gray-400 hover:bg-gray-700' : 'text-gray-500 hover:bg-gray-100'}`}>
                <span aria-hidden>🛰️</span>
                <span className="hidden sm:inline">Control Tower</span>
              </Link>
              <Link href="/" className={`flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-md transition-colors ${d ? 'text-gray-400 hover:bg-gray-700' : 'text-gray-500 hover:bg-gray-100'}`}>
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" /></svg>
                <span className="hidden sm:inline">Desktop</span>
              </Link>
            </div>
          </div>

          {/* Tabs */}
          <div className="grid grid-cols-3 sm:flex sm:flex-wrap gap-0.5 -mb-px">
            {tabs.map(tab => (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`flex items-center justify-center gap-1 px-2 sm:px-4 py-2.5 text-xs sm:text-sm font-medium border-b-2 transition-colors min-w-0 ${
                  activeTab === tab.id
                    ? d ? 'border-indigo-400 text-indigo-300' : 'border-indigo-600 text-indigo-600'
                    : d ? 'border-transparent text-gray-400 hover:text-gray-200 hover:border-gray-600' : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300'
                }`}
              >
                {tab.label}
                {'count' in tab && tab.count !== undefined && (
                  <span className={`text-xs px-1.5 py-0.5 rounded-full ${
                    activeTab === tab.id
                      ? d ? 'bg-indigo-900/60 text-indigo-300' : 'bg-indigo-50 text-indigo-600'
                      : d ? 'bg-gray-700 text-gray-400' : 'bg-gray-100 text-gray-500'
                  }`}>{tab.count}</span>
                )}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="max-w-5xl mx-auto px-3 sm:px-6 py-4 sm:py-8 space-y-6 sm:space-y-8">

        {/* ── Users tab ── */}
        {activeTab === 'users' && <section>
          <div className="flex items-center justify-between mb-4">
            <h2 className={`text-sm font-semibold uppercase tracking-wider ${textMuted}`}>Users</h2>
            <div className="flex gap-2">
              <button
                onClick={() => { setInviteMsg(null); setShowInviteModal(true); }}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors ${d ? 'bg-gray-700 text-gray-200 hover:bg-gray-600' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}`}
              >
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" /></svg>
                Invite
              </button>
              <button
                onClick={() => { setFormError(''); setFormSuccess(''); setCreatedApiKeySecret(null); setShowCreateModal(true); }}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-medium bg-indigo-600 hover:bg-indigo-700 text-white transition-colors"
              >
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" /></svg>
                Create user
              </button>
            </div>
          </div>
          <div className={`md:border md:rounded-lg md:overflow-hidden ${cardBg}`}>
            <table className="block md:table w-full text-sm">
              <thead className="hidden md:table-header-group">
                <tr className={`border-b text-xs ${d ? 'border-gray-700 text-gray-400' : 'border-gray-200 text-gray-500'}`}>
                  <th className="px-4 py-3 text-left font-medium">Email</th>
                  <th className="px-4 py-3 text-left font-medium">Type</th>
                  <th className="px-4 py-3 text-left font-medium">Domains</th>
                  <th className="px-4 py-3 text-left font-medium">Created</th>
                </tr>
              </thead>
              <tbody className="block md:table-row-group space-y-3 md:space-y-0">
                {users.map((user, i) => (
                  <tr
                    key={user.id}
                    onClick={() => openUserModal(user)}
                    className={`block md:table-row cursor-pointer border rounded-lg md:rounded-none md:border-x-0 md:border-t-0 md:border-b md:last:border-b-0 transition-colors ${d ? 'border-gray-700 hover:bg-gray-700/40' : 'border-gray-200 md:border-gray-100 hover:bg-gray-100/70'} ${
                      i % 2 === 0 ? '' : d ? 'bg-gray-800/50' : 'bg-gray-50/50'
                    }`}
                  >
                    <td className="block md:table-cell px-4 pt-4 pb-2 md:py-3 font-mono text-xs break-all">{user.email}</td>
                    <td className="block md:table-cell px-4 py-2 md:py-3">
                      <div className="flex flex-col gap-1">
                        {user.is_admin ? (
                          <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${
                            d ? 'bg-indigo-900/50 text-indigo-300' : 'bg-indigo-50 text-indigo-700'
                          }`}>Admin</span>
                        ) : (
                          <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${
                            d ? 'bg-gray-700 text-gray-300' : 'bg-gray-100 text-gray-600'
                          }`}>Domain</span>
                        )}
                        {!user.is_active && (
                          <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${
                            d ? 'bg-red-900/40 text-red-400' : 'bg-red-50 text-red-600'
                          }`}>Disabled</span>
                        )}
                      </div>
                    </td>
                    <td className="block md:table-cell px-4 py-2 md:py-3">
                      <div className="flex flex-wrap gap-1 items-center">
                        {user.domains.length > 0 ? user.domains.map(slug => (
                          <span key={slug} className={`inline-flex items-center px-2 py-0.5 rounded text-xs ${
                            d ? 'bg-gray-700 text-gray-300' : 'bg-gray-100 text-gray-600'
                          }`}>{slug}</span>
                        )) : (
                          <span className={textMuted}>—</span>
                        )}
                      </div>
                    </td>
                    <td className={`block md:table-cell px-4 pt-2 pb-4 md:py-3 text-xs ${textMuted}`}>
                      <span className="md:hidden font-medium mr-1">Created:</span>
                      {new Date(user.created_at).toLocaleDateString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        }

        {/* ── Credits tab ── */}
        {activeTab === 'credits' && <section>
          <h2 className={`text-sm font-semibold uppercase tracking-wider mb-1 ${textMuted}`}>Credits</h2>
          <p className={`text-xs mb-4 ${textMuted}`}>
            Per-user plans, balances, and manual adjustments are managed from each user&apos;s profile in the Users tab.
          </p>
          <div className={`border rounded-lg p-4 ${cardBg}`}>
            <h3 className="text-sm font-semibold mb-1">Operation pricing</h3>
            <p className={`text-xs mb-4 ${textMuted}`}>
              Changes apply to new operations only. Existing ledger entries keep their original pricing version.
            </p>
            <div className="space-y-4">
              {operationPricing.map(pricing => {
                const draft = pricingDraft[pricing.operationType];
                return (
                  <div
                    key={pricing.operationType}
                    className={`grid gap-3 items-end md:grid-cols-2 xl:grid-cols-[1fr_2fr_1fr] border-t pt-4 first:border-t-0 first:pt-0 ${
                      d ? 'border-gray-700' : 'border-gray-200'
                    }`}
                  >
                    <div>
                      <p className="text-sm font-medium">{pricing.displayName}</p>
                      <p className={`text-xs ${textMuted}`}>{pricing.provider} · {pricing.unit}</p>
                    </div>
                    <label>
                      <span className={labelCls}>Active model</span>
                      <input
                        value={draft?.model ?? pricing.model}
                        onChange={event => setPricingDraft(prev => ({
                          ...prev,
                          [pricing.operationType]: {
                            ...prev[pricing.operationType],
                            model: event.target.value,
                          },
                        }))}
                        className={inputCls}
                      />
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <label>
                        <span className={labelCls}>Credits</span>
                        <input
                          type="number"
                          min="0"
                          step="1"
                          value={draft?.credits ?? pricing.credits}
                          onChange={event => setPricingDraft(prev => ({
                            ...prev,
                            [pricing.operationType]: {
                              ...prev[pricing.operationType],
                              credits: event.target.value,
                            },
                          }))}
                          className={inputCls}
                        />
                      </label>
                      <label>
                        <span className={labelCls}>Cost ({pricing.providerCostCurrency})</span>
                        <input
                          type="number"
                          min="0"
                          step="0.001"
                          value={draft?.providerCost ?? ''}
                          onChange={event => setPricingDraft(prev => ({
                            ...prev,
                            [pricing.operationType]: {
                              ...prev[pricing.operationType],
                              providerCost: event.target.value,
                            },
                          }))}
                          className={inputCls}
                        />
                      </label>
                      <button
                        onClick={() => handlePricingSave(pricing)}
                        disabled={
                          pricingPending === pricing.operationType
                          || !draft?.model.trim()
                          || !Number.isFinite(Number(draft?.credits))
                          || Number(draft?.credits) < 0
                        }
                        className={`${btnPrimary} col-span-2`}
                      >
                        {pricingPending === pricing.operationType ? 'Saving...' : 'Activate pricing'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
            {pricingMessage && (
              <p className={`text-xs mt-3 ${pricingMessage.ok ? 'text-green-400' : 'text-red-400'}`}>
                {pricingMessage.text}
              </p>
            )}
          </div>
        </section>}

        {/* ── Domains tab ── */}
        {activeTab === 'domains' && <section>
          <h2 className={`text-sm font-semibold uppercase tracking-wider mb-4 ${textMuted}`}>Domains</h2>
          <div className="space-y-2 md:hidden">
            {allDomains.map((domain, i) => (
              <div key={domain.id} className={`border rounded-lg p-3 ${cardBg}`}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <p className="font-medium truncate">{domain.display_name}</p>
                      <span className={`inline-flex shrink-0 items-center px-2 py-0.5 rounded text-[11px] font-medium ${
                        domain.is_active
                          ? d ? 'bg-green-900/40 text-green-400' : 'bg-green-50 text-green-700'
                          : d ? 'bg-gray-700 text-gray-400' : 'bg-gray-100 text-gray-500'
                      }`}>
                        {domain.is_active ? 'Active' : 'Inactive'}
                      </span>
                    </div>
                    <p className={`font-mono text-xs truncate mt-0.5 ${textMuted}`}>{domain.slug}</p>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      onClick={() => handleDomainMove(i, 'up')}
                      disabled={i === 0}
                      className={`p-1.5 rounded transition-colors disabled:opacity-20 ${d ? 'hover:bg-gray-700 text-gray-400' : 'hover:bg-gray-100 text-gray-500'}`}
                      title="Move up"
                    >
                      <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 15l7-7 7 7" /></svg>
                    </button>
                    <button
                      onClick={() => handleDomainMove(i, 'down')}
                      disabled={i === allDomains.length - 1}
                      className={`p-1.5 rounded transition-colors disabled:opacity-20 ${d ? 'hover:bg-gray-700 text-gray-400' : 'hover:bg-gray-100 text-gray-500'}`}
                      title="Move down"
                    >
                      <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" /></svg>
                    </button>
                  </div>
                </div>
                <button
                  onClick={() => handleDomainToggle(domain.id, !domain.is_active)}
                  disabled={domainTogglingId === domain.id}
                  className={`mt-3 w-full px-3 py-1.5 rounded text-xs font-medium transition-colors ${
                    domain.is_active
                      ? d ? 'bg-gray-700 text-gray-300 hover:bg-gray-600' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                      : d ? 'bg-green-900/40 text-green-400 hover:bg-green-900/60' : 'bg-green-50 text-green-700 hover:bg-green-100'
                  }`}
                >
                  {domainTogglingId === domain.id ? '...' : domain.is_active ? 'Deactivate' : 'Activate'}
                </button>
              </div>
            ))}
          </div>

          <div className={`hidden md:block border rounded-lg overflow-hidden ${cardBg}`}>
            <table className="w-full text-sm">
              <thead>
                <tr className={`border-b text-xs ${d ? 'border-gray-700 text-gray-400' : 'border-gray-200 text-gray-500'}`}>
                  <th className="px-4 py-3 text-left font-medium">Order</th>
                  <th className="px-4 py-3 text-left font-medium">Slug</th>
                  <th className="px-4 py-3 text-left font-medium">Name</th>
                  <th className="px-4 py-3 text-left font-medium">Status</th>
                  <th className="px-4 py-3" />
                </tr>
              </thead>
              <tbody>
                {allDomains.map((domain, i) => (
                  <tr key={domain.id} className={`border-b last:border-0 ${d ? 'border-gray-700' : 'border-gray-100'} ${i % 2 === 0 ? '' : d ? 'bg-gray-800/50' : 'bg-gray-50/50'}`}>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1">
                        <button
                          onClick={() => handleDomainMove(i, 'up')}
                          disabled={i === 0}
                          className={`p-0.5 rounded transition-colors disabled:opacity-20 ${d ? 'hover:bg-gray-700 text-gray-400' : 'hover:bg-gray-100 text-gray-500'}`}
                          title="Move up"
                        >
                          <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 15l7-7 7 7" /></svg>
                        </button>
                        <button
                          onClick={() => handleDomainMove(i, 'down')}
                          disabled={i === allDomains.length - 1}
                          className={`p-0.5 rounded transition-colors disabled:opacity-20 ${d ? 'hover:bg-gray-700 text-gray-400' : 'hover:bg-gray-100 text-gray-500'}`}
                          title="Move down"
                        >
                          <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" /></svg>
                        </button>
                      </div>
                    </td>
                    <td className="px-4 py-3 font-mono text-xs">{domain.slug}</td>
                    <td className="px-4 py-3">{domain.display_name}</td>
                    <td className="px-4 py-3">
                      <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${
                        domain.is_active
                          ? d ? 'bg-green-900/40 text-green-400' : 'bg-green-50 text-green-700'
                          : d ? 'bg-gray-700 text-gray-400' : 'bg-gray-100 text-gray-500'
                      }`}>
                        {domain.is_active ? 'Active' : 'Inactive'}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        onClick={() => handleDomainToggle(domain.id, !domain.is_active)}
                        disabled={domainTogglingId === domain.id}
                        className={`px-3 py-1 rounded text-xs font-medium transition-colors ${
                          domain.is_active
                            ? d ? 'bg-gray-700 text-gray-300 hover:bg-gray-600' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                            : d ? 'bg-green-900/40 text-green-400 hover:bg-green-900/60' : 'bg-green-50 text-green-700 hover:bg-green-100'
                        }`}
                      >
                        {domainTogglingId === domain.id ? '...' : domain.is_active ? 'Deactivate' : 'Activate'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        }

        {/* ── API Keys tab ── */}
        {activeTab === 'apikeys' && <section>
          <h2 className={`text-sm font-semibold uppercase tracking-wider mb-1 ${textMuted}`}>System Settings</h2>
          <p className={`text-xs mb-4 ${textMuted}`}>These keys are used as fallback when users have no personal key configured.</p>

          <div className={`border rounded-lg p-4 sm:p-6 ${cardBg} space-y-6`}>
            {/* LLM Providers */}
            <div>
              <p className={`text-xs font-semibold uppercase tracking-wider mb-4 ${textMuted}`}>LLM Providers</p>
              <div className="space-y-5">
                <ApiKeyField
                  label="Allerac / GitHub Models"
                  description="(GPT-4o, Ministral, embeddings)"
                  placeholder="ghp_... or similar"
                  provider="github"
                  {...secretFieldProps('github_token', 'github')}
                  isDarkMode={isDarkMode}
                  helpText="Used for GitHub API and legacy GitHub-hosted chat models. Embeddings run locally."
                />
                <ApiKeyField
                  label="Anthropic API Key"
                  description="(Claude models)"
                  placeholder="sk-ant-..."
                  provider="anthropic"
                  {...secretFieldProps('anthropic_api_key', 'anthropic')}
                  isDarkMode={isDarkMode}
                  helpText="Default key for Claude (Haiku, Sonnet, Opus)."
                />
                <ApiKeyField
                  label="Google API Key"
                  description="(Gemini models)"
                  placeholder="AIza..."
                  provider="google"
                  {...secretFieldProps('google_api_key', 'google')}
                  isDarkMode={isDarkMode}
                  helpText="Default key for Gemini chat and Gemini Image editing."
                />
                <ApiKeyField
                  label="OpenAI API Key"
                  description="(speech / TTS)"
                  placeholder="sk-..."
                  provider="openai"
                  {...secretFieldProps('openai_api_key', 'openai')}
                  isDarkMode={isDarkMode}
                  helpText="Default key for cloud text-to-speech."
                />
              </div>
            </div>

            {/* Default chat model */}
            <div className={`border-t pt-5 ${d ? 'border-gray-700' : 'border-gray-200'}`}>
              <p className={`text-xs font-semibold uppercase tracking-wider mb-4 ${textMuted}`}>Default chat model</p>
              <select
                value={chatModelDraft}
                onChange={e => setChatModelDraft(e.target.value)}
                className={`${inputCls} max-w-full sm:max-w-md`}
                aria-label="Default chat model"
              >
                <option value="">None</option>
                {(['ollama', 'anthropic', 'openai', 'gemini', 'github'] as const).map(provider => {
                  const models = MODELS.filter(m => m.provider === provider);
                  return models.length === 0 ? null : (
                    <optgroup key={provider} label={provider === 'ollama' ? 'Local (Ollama)' : provider}>
                      {models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                    </optgroup>
                  );
                })}
              </select>
              <p className={`text-xs mt-1.5 ${textMuted}`}>
                Answers when a user has no main model, when theirs cannot run (no key, not downloaded), and as the fallback if a model fails mid-answer. A cloud model here can take over a local conversation; local-only domains never use it.
              </p>
            </div>

            {/* Agents */}
            <div className={`border-t pt-5 ${d ? 'border-gray-700' : 'border-gray-200'}`}>
              <p className={`text-xs font-semibold uppercase tracking-wider mb-4 ${textMuted}`}>Agents</p>
              <div className="space-y-5">
                <ApiKeyField
                  label="GitHub Repo Token"
                  description="(tickets agent — create branches & PRs)"
                  placeholder="ghp_..."
                  provider="github-repo"
                  {...secretFieldProps('github_repo_token', 'github-repo')}
                  isDarkMode={isDarkMode}
                  helpText="Personal Access Token with 'repo' scope. Used by ticket agents to create branches and pull requests."
                />
              </div>
            </div>

            {/* Services */}
            <div className={`border-t pt-5 ${d ? 'border-gray-700' : 'border-gray-200'}`}>
              <p className={`text-xs font-semibold uppercase tracking-wider mb-4 ${textMuted}`}>Services</p>
              <div className="space-y-5">
                <ApiKeyField
                  label="Tavily API Key"
                  description="(web search)"
                  placeholder="tvly-..."
                  provider="tavily"
                  {...secretFieldProps('tavily_api_key', 'tavily')}
                  isDarkMode={isDarkMode}
                  helpText="Default key for web search tool."
                />
                <ApiKeyField
                  label="Resend API Key"
                  description="(email sending)"
                  placeholder="re_..."
                  {...secretFieldProps('resend_api_key')}
                  isDarkMode={isDarkMode}
                  helpText="Used to send transactional emails."
                />
                <ApiKeyField
                  label="Resend From Email"
                  description="(sender address)"
                  placeholder="noreply@yourdomain.com"
                  hasStoredValue={!!sysSettings.resend_from_email}
                  value={fromEmailDraft}
                  onChange={setFromEmailDraft}
                  isDarkMode={isDarkMode}
                  inputType="email"
                  helpText="The sender address for outgoing emails."
                />
              </div>
            </div>

            <div className={`flex flex-col sm:flex-row sm:items-center gap-3 pt-4 border-t ${d ? 'border-gray-700' : 'border-gray-200'}`}>
              <button onClick={handleSaveSystemSettings} disabled={sysSettingsPending} className={`${btnPrimary} w-full sm:w-auto`}>
                {sysSettingsPending ? 'Saving...' : 'Save Settings'}
              </button>
              {sysSettingsMsg && (
                <p className={`text-sm ${sysSettingsMsg.ok ? 'text-green-400' : 'text-red-400'}`}>{sysSettingsMsg.text}</p>
              )}
            </div>
          </div>

        </section>

        }

        {/* ── Integrations tab ── */}
        {activeTab === 'integrations' && integrations.length > 0 && <section>
          {integrations.includes('instagram') && <>
          <h2 className={`text-sm font-semibold uppercase tracking-wider mb-4 ${textMuted}`}>Instagram Accounts</h2>
          <div className={`border rounded-lg overflow-hidden ${cardBg}`}>
            {/* Registered accounts */}
            {igAccounts.length > 0 && (
              <table className="block md:table w-full text-sm">
                <thead className="hidden md:table-header-group">
                  <tr className={`border-b text-xs ${d ? 'border-gray-700 text-gray-400' : 'border-gray-200 text-gray-500'}`}>
                    <th className="px-4 py-3 text-left font-medium">Label</th>
                    <th className="px-4 py-3 text-left font-medium">Account</th>
                    <th className="px-4 py-3 text-left font-medium">Assigned users</th>
                    <th className="px-4 py-3" />
                  </tr>
                </thead>
                <tbody className="block md:table-row-group">
                  {igAccounts.map((acc, i) => (
                    <tr key={acc.id} className={`block md:table-row border-b last:border-0 ${d ? 'border-gray-700' : 'border-gray-100'} ${i % 2 === 0 ? '' : d ? 'bg-gray-800/50' : 'bg-gray-50/50'}`}>
                      <td className="block md:table-cell px-4 pt-4 pb-2 md:py-3 font-medium">{acc.label}</td>
                      <td className="block md:table-cell px-4 py-2 md:py-3">
                        <div className="flex flex-col">
                          <span className="font-mono text-xs">{acc.username ? `@${acc.username}` : acc.owner_email}</span>
                          <span className={`text-xs ${acc.is_connected ? 'text-green-400' : 'text-red-400'}`}>
                            {acc.is_connected ? 'Connected' : 'Disconnected'}
                          </span>
                        </div>
                      </td>
                      <td className="block md:table-cell px-4 py-2 md:py-3">
                        <div className="flex flex-col gap-1">
                          {/* Current assigned users */}
                          <div className="flex flex-wrap gap-1">
                            {acc.assigned_users.map(u => (
                              <span key={u.id} className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs ${d ? 'bg-gray-700 text-gray-300' : 'bg-gray-100 text-gray-600'}`}>
                                {u.email}
                                <button onClick={() => handleAssignIgAccount(u.id, '')} className="ml-0.5 opacity-60 hover:opacity-100">×</button>
                              </span>
                            ))}
                          </div>
                          {/* Assign new user */}
                          <select
                            disabled={igAssignPending !== null}
                            onChange={e => { if (e.target.value) handleAssignIgAccount(e.target.value, acc.id); e.target.value = ''; }}
                            className={`text-xs px-2 py-2 rounded border w-full sm:w-fit max-w-full ${d ? 'bg-gray-700 border-gray-600 text-gray-300' : 'bg-white border-gray-300 text-gray-700'}`}
                          >
                            <option value="">+ Assign user…</option>
                            {users.filter(u => !u.is_admin && !acc.assigned_users.find(a => a.id === u.id)).map(u => (
                              <option key={u.id} value={u.id}>{u.email}</option>
                            ))}
                          </select>
                        </div>
                      </td>
                      <td className="block md:table-cell px-4 pt-2 pb-4 md:py-3 md:text-right">
                        <button onClick={() => handleDeleteIgAccount(acc.id)} className={btnDanger}>Delete</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {/* Register new account */}
            <div className={`p-4 ${igAccounts.length > 0 ? `border-t ${d ? 'border-gray-700' : 'border-gray-200'}` : ''}`}>
              <p className={`text-xs font-medium mb-3 ${textMuted}`}>Register a connected Instagram account as shared</p>
              {connectedAdmins.length === 0 ? (
                <p className={`text-sm ${textMuted}`}>No admin has an active Instagram connection yet. Connect Instagram in Settings first.</p>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_auto] items-end">
                  <div className="min-w-0">
                    <label className={labelCls}>Label</label>
                    <input value={igNewLabel} onChange={e => setIgNewLabel(e.target.value)} placeholder="@loja_principal" disabled={igRegisterPending} className={inputCls} />
                  </div>
                  <div className="min-w-0">
                    <label className={labelCls}>Account owner</label>
                    <select value={igNewOwner} onChange={e => setIgNewOwner(e.target.value)} disabled={igRegisterPending} className={`${inputCls} max-w-full`}>
                      <option value="">Select admin…</option>
                      {connectedAdmins.map(a => (
                        <option key={a.id} value={a.id}>{a.email} (@{a.username})</option>
                      ))}
                    </select>
                  </div>
                  <button onClick={handleRegisterIgAccount} disabled={igRegisterPending || !igNewLabel || !igNewOwner} className={`${btnPrimary} w-full sm:col-span-2 lg:col-span-1 lg:w-auto`}>
                    {igRegisterPending ? 'Registering...' : 'Register'}
                  </button>
                </div>
              )}
              {igRegisterError && <p className="text-sm text-red-400 mt-2">{igRegisterError}</p>}
            </div>
          </div>
          </>}

          {integrations.includes('tiktok') && <>
          <h2 className={`text-sm font-semibold uppercase tracking-wider mt-8 mb-4 ${textMuted}`}>TikTok Accounts</h2>
          <div className={`border rounded-lg overflow-hidden ${cardBg}`}>
            {tiktokAccounts.length > 0 && (
              <div className={`divide-y ${d ? 'divide-gray-700' : 'divide-gray-200'}`}>
                {tiktokAccounts.map(account => (
                  <div key={account.id} className="grid gap-3 p-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] lg:items-center">
                    <div className="min-w-0">
                      <p className="text-sm font-medium truncate">{account.label}</p>
                      <p className={`text-xs truncate ${textMuted}`}>
                        {account.display_name || account.owner_email}
                      </p>
                      <p className={`text-xs ${account.is_connected ? 'text-green-400' : 'text-red-400'}`}>
                        {account.is_connected ? 'Connected' : 'Disconnected'}
                      </p>
                    </div>
                    <div className="min-w-0 space-y-2">
                      <div className="flex flex-wrap gap-1">
                        {account.assigned_users.map(user => (
                          <span
                            key={user.id}
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs ${d ? 'bg-gray-700 text-gray-300' : 'bg-gray-100 text-gray-600'}`}
                          >
                            {user.email}
                            <button
                              onClick={() => handleAssignTikTokAccount(user.id, '')}
                              className="opacity-60 hover:opacity-100"
                            >
                              ×
                            </button>
                          </span>
                        ))}
                      </div>
                      <select
                        disabled={tiktokAssignPending !== null}
                        onChange={event => {
                          if (event.target.value) {
                            handleAssignTikTokAccount(event.target.value, account.id);
                          }
                          event.target.value = '';
                        }}
                        className={`text-xs px-2 py-2 rounded border w-full sm:w-fit max-w-full ${d ? 'bg-gray-700 border-gray-600 text-gray-300' : 'bg-white border-gray-300 text-gray-700'}`}
                      >
                        <option value="">+ Assign user…</option>
                        {users
                          .filter(user => !user.is_admin && !account.assigned_users.some(assigned => assigned.id === user.id))
                          .map(user => (
                            <option key={user.id} value={user.id}>{user.email}</option>
                          ))}
                      </select>
                    </div>
                    <button onClick={() => handleDeleteTikTokAccount(account.id)} className={btnDanger}>
                      Delete
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className={`p-4 ${tiktokAccounts.length > 0 ? `border-t ${d ? 'border-gray-700' : 'border-gray-200'}` : ''}`}>
              <p className={`text-xs font-medium mb-3 ${textMuted}`}>Register a connected TikTok account as shared</p>
              {tiktokConnectedAdmins.length === 0 ? (
                <p className={`text-sm ${textMuted}`}>No admin has an active TikTok connection yet. Connect TikTok in Settings first.</p>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_auto] items-end">
                  <div className="min-w-0">
                    <label className={labelCls}>Label</label>
                    <input
                      value={tiktokNewLabel}
                      onChange={event => setTikTokNewLabel(event.target.value)}
                      placeholder="Main TikTok"
                      disabled={tiktokRegisterPending}
                      className={inputCls}
                    />
                  </div>
                  <div className="min-w-0">
                    <label className={labelCls}>Account owner</label>
                    <select
                      value={tiktokNewOwner}
                      onChange={event => setTikTokNewOwner(event.target.value)}
                      disabled={tiktokRegisterPending}
                      className={`${inputCls} max-w-full`}
                    >
                      <option value="">Select admin…</option>
                      {tiktokConnectedAdmins.map(admin => (
                        <option key={admin.id} value={admin.id}>
                          {admin.email} ({admin.display_name})
                        </option>
                      ))}
                    </select>
                  </div>
                  <button
                    onClick={handleRegisterTikTokAccount}
                    disabled={tiktokRegisterPending || !tiktokNewLabel || !tiktokNewOwner}
                    className={`${btnPrimary} w-full sm:col-span-2 lg:col-span-1 lg:w-auto`}
                  >
                    {tiktokRegisterPending ? 'Registering...' : 'Register'}
                  </button>
                </div>
              )}
              {tiktokRegisterError && <p className="text-sm text-red-400 mt-2">{tiktokRegisterError}</p>}
            </div>
          </div>
          </>}
        </section>
        }

        {/* ── Invites (Users tab) ── */}
        {activeTab === 'users' && invites.length > 0 && <section>
          <h2 className={`text-sm font-semibold uppercase tracking-wider mb-4 ${textMuted}`}>Invites</h2>
          <div className={`border rounded-lg overflow-hidden ${cardBg}`}>
              <table className="w-full text-sm">
                <thead>
                  <tr className={`border-b text-xs ${d ? 'border-gray-700 text-gray-400' : 'border-gray-200 text-gray-500'}`}>
                    <th className="px-4 py-3 text-left font-medium">Email</th>
                    <th className="px-4 py-3 text-left font-medium">Domain</th>
                    <th className="px-4 py-3 text-left font-medium">Status</th>
                    <th className="px-4 py-3 text-left font-medium">Expires</th>
                    <th className="px-4 py-3" />
                  </tr>
                </thead>
                <tbody>
                  {invites.map((inv, i) => {
                    const expired = new Date(inv.expires_at) < new Date();
                    const status = inv.used_at ? 'used' : expired ? 'expired' : 'pending';
                    return (
                      <tr key={inv.token} className={`border-b last:border-0 ${d ? 'border-gray-700' : 'border-gray-100'} ${i % 2 === 0 ? '' : d ? 'bg-gray-800/50' : 'bg-gray-50/50'}`}>
                        <td className="px-4 py-3 font-mono text-xs break-all">{inv.email}</td>
                        <td className="px-4 py-3">
                          <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs ${d ? 'bg-gray-700 text-gray-300' : 'bg-gray-100 text-gray-600'}`}>
                            {inv.domain_slug}
                          </span>
                        </td>
                        <td className="px-4 py-3">
                          <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${
                            status === 'used'
                              ? d ? 'bg-green-900/40 text-green-400' : 'bg-green-50 text-green-700'
                              : status === 'expired'
                              ? d ? 'bg-gray-700 text-gray-500' : 'bg-gray-100 text-gray-400'
                              : d ? 'bg-yellow-900/40 text-yellow-400' : 'bg-yellow-50 text-yellow-700'
                          }`}>
                            {status}
                          </span>
                        </td>
                        <td className={`px-4 py-3 text-xs ${textMuted}`}>
                          {new Date(inv.expires_at).toLocaleDateString()}
                        </td>
                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          {status === 'pending' && (
                            <>
                              <button
                                onClick={() => handleCopyInviteLink(inv.token)}
                                className={`${btnLinkSmall} mr-2`}
                              >
                                {copiedInviteToken === inv.token ? 'Copied' : 'Copy link'}
                              </button>
                              <button
                                onClick={() => handleRevokeInvite(inv.token)}
                                disabled={inviteRevokingToken === inv.token}
                                className={btnDanger}
                              >
                                {inviteRevokingToken === inv.token ? '…' : 'Revoke'}
                              </button>
                            </>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
        </section>}

        {/* ── Audit Log (API Keys tab) ── */}
        {activeTab === 'apikeys' && <section>
          <h2 className={`text-sm font-semibold uppercase tracking-wider mb-4 ${textMuted}`}>API Key Audit Log</h2>
          <div className={`border rounded-lg overflow-hidden ${cardBg}`}>
            {auditLog.length === 0 ? (
              <p className={`px-6 py-4 text-sm ${textMuted}`}>No key changes recorded yet.</p>
            ) : (
              <table className="block md:table w-full text-sm">
                <thead className="hidden md:table-header-group">
                  <tr className={`border-b text-xs ${d ? 'border-gray-700 text-gray-400' : 'border-gray-200 text-gray-500'}`}>
                    <th className="px-4 py-3 text-left font-medium">When</th>
                    <th className="px-4 py-3 text-left font-medium">Scope</th>
                    <th className="px-4 py-3 text-left font-medium">Key</th>
                    <th className="px-4 py-3 text-left font-medium">Action</th>
                    <th className="px-4 py-3 text-left font-medium">User</th>
                  </tr>
                </thead>
                <tbody className="block md:table-row-group">
                  {auditLog.map((entry, i) => (
                    <tr key={entry.id} className={`block md:table-row border-b last:border-0 p-4 md:p-0 ${d ? 'border-gray-700' : 'border-gray-100'} ${i % 2 === 0 ? '' : d ? 'bg-gray-800/50' : 'bg-gray-50/50'}`}>
                      <td className={`block md:table-cell md:px-4 md:py-2.5 text-xs ${textMuted}`}>
                        {new Date(entry.changed_at).toLocaleString()}
                      </td>
                      <td className="inline-block md:table-cell mt-2 mr-2 md:m-0 md:px-4 md:py-2.5">
                        <span className={`inline-block text-xs px-2 py-0.5 rounded-full font-medium ${
                          entry.scope === 'system'
                            ? d ? 'bg-purple-900/40 text-purple-300' : 'bg-purple-50 text-purple-700'
                            : d ? 'bg-blue-900/40 text-blue-300' : 'bg-blue-50 text-blue-700'
                        }`}>
                          {entry.scope}
                        </span>
                      </td>
                      <td className={`block md:table-cell mt-2 md:m-0 md:px-4 md:py-2.5 font-mono text-xs break-all ${d ? 'text-gray-300' : 'text-gray-700'}`}>
                        {entry.key_name}
                      </td>
                      <td className="inline-block md:table-cell mt-2 mr-2 md:m-0 md:px-4 md:py-2.5">
                        <span className={`inline-block text-xs px-2 py-0.5 rounded-full font-medium ${
                          entry.action === 'set'
                            ? d ? 'bg-green-900/40 text-green-300' : 'bg-green-50 text-green-700'
                            : d ? 'bg-gray-700 text-gray-400' : 'bg-gray-100 text-gray-500'
                        }`}>
                          {entry.action}
                        </span>
                      </td>
                      <td className={`block md:table-cell mt-2 md:m-0 md:px-4 md:py-2.5 text-xs break-all ${textMuted}`}>
                        {entry.user_email ?? '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>
        }

      </div>

      {/* ── Invite user modal ── */}
      {showInviteModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/60" onClick={() => setShowInviteModal(false)} />
          <div className={`relative w-full max-w-md rounded-2xl border shadow-2xl overflow-y-auto max-h-[90vh] ${cardBg}`}>
            <div className={`sticky top-0 flex items-center justify-between px-6 py-4 border-b ${d ? 'border-gray-700 bg-gray-800' : 'border-gray-200 bg-white'}`}>
              <h2 className={`font-semibold text-sm ${text}`}>Invite a User</h2>
              <button
                onClick={() => setShowInviteModal(false)}
                className={`p-1.5 rounded-lg transition-colors ${d ? 'hover:bg-gray-700 text-gray-400' : 'hover:bg-gray-100 text-gray-500'}`}
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
            <form onSubmit={handleSendInvite} className="px-6 py-5 space-y-4">
              <div>
                <label className={labelCls}>Email</label>
                <input
                  type="email"
                  value={inviteEmail}
                  onChange={e => setInviteEmail(e.target.value)}
                  placeholder="user@example.com"
                  required
                  autoFocus
                  disabled={invitePending}
                  className={inputCls}
                />
              </div>
              <div>
                <label className={labelCls}>Domain</label>
                <select
                  value={inviteDomain}
                  onChange={e => setInviteDomain(e.target.value)}
                  required
                  disabled={invitePending}
                  className={`${inputCls} max-w-full`}
                >
                  <option value="">Select domain…</option>
                  {domains.map(dm => (
                    <option key={dm.id} value={dm.slug}>{dm.display_name}</option>
                  ))}
                </select>
              </div>
              {inviteDomain === 'bridge' && (
                <div>
                  <label className={`flex items-center gap-2 cursor-pointer select-none ${d ? 'text-gray-300' : 'text-gray-700'}`}>
                    <input
                      type="checkbox"
                      checked={inviteIssueApiKey}
                      onChange={e => setInviteIssueApiKey(e.target.checked)}
                      disabled={invitePending}
                      className="w-4 h-4 rounded accent-indigo-600"
                    />
                    <span className="text-sm">Also issue a Garmin proxy API key (health:proxy:read)</span>
                  </label>
                  <p className={`text-xs mt-1 ${textMuted}`}>
                    Shown once to the user right after they accept the invite — never emailed.
                  </p>
                </div>
              )}
              {inviteMsg && (
                <p className={`text-sm ${inviteMsg.ok ? 'text-green-400' : 'text-red-400'}`}>
                  {inviteMsg.text}
                </p>
              )}
              <button
                type="submit"
                disabled={invitePending || !inviteEmail || !inviteDomain}
                className={`${btnPrimary} w-full`}
              >
                {invitePending ? 'Sending…' : 'Send invite'}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* ── Create user modal ── */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/60" onClick={() => setShowCreateModal(false)} />
          <div className={`relative w-full max-w-md rounded-2xl border shadow-2xl overflow-y-auto max-h-[90vh] ${cardBg}`}>
            <div className={`sticky top-0 flex items-center justify-between px-6 py-4 border-b ${d ? 'border-gray-700 bg-gray-800' : 'border-gray-200 bg-white'}`}>
              <h2 className={`font-semibold text-sm ${text}`}>Create Domain User</h2>
              <button
                onClick={() => setShowCreateModal(false)}
                className={`p-1.5 rounded-lg transition-colors ${d ? 'hover:bg-gray-700 text-gray-400' : 'hover:bg-gray-100 text-gray-500'}`}
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
            <form onSubmit={handleCreate} className="px-6 py-5 space-y-5">
              <div>
                <label className={labelCls}>Email</label>
                <input
                  type="email"
                  value={email}
                  onChange={e => setEmail(e.target.value)}
                  placeholder="user@example.com"
                  required
                  autoFocus
                  disabled={isPending}
                  className={inputCls}
                />
              </div>
              <div>
                <label className={labelCls}>Password</label>
                <input
                  type="password"
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  placeholder="Min 8 characters"
                  required
                  disabled={isPending}
                  className={inputCls}
                />
              </div>

              <div>
                <label className={`flex items-center gap-2 cursor-pointer select-none ${d ? 'text-gray-300' : 'text-gray-700'}`}>
                  <input
                    type="checkbox"
                    checked={makeAdmin}
                    onChange={e => { setMakeAdmin(e.target.checked); setSelectedDomains([]); }}
                    disabled={isPending}
                    className="w-4 h-4 rounded accent-indigo-600"
                  />
                  <span className="text-sm">Admin user</span>
                </label>
              </div>

              {!makeAdmin && (
                <div>
                  <label className={labelCls}>Domains</label>
                  <div className="flex flex-wrap gap-2 mt-1">
                    {domains.map(domain => {
                      const selected = selectedDomains.includes(domain.id);
                      return (
                        <button
                          key={domain.id}
                          type="button"
                          onClick={() => toggleDomain(domain.id)}
                          disabled={isPending}
                          className={`px-3 py-1.5 rounded-md text-sm font-medium border transition-colors ${
                            selected
                              ? 'bg-indigo-600 border-indigo-600 text-white'
                              : d
                                ? 'bg-gray-700 border-gray-600 text-gray-300 hover:bg-gray-600'
                                : 'bg-white border-gray-300 text-gray-700 hover:bg-gray-50'
                          }`}
                        >
                          {domain.display_name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {canIssueBridgeApiKey && (
                <div>
                  <label className={`flex items-center gap-2 cursor-pointer select-none ${d ? 'text-gray-300' : 'text-gray-700'}`}>
                    <input
                      type="checkbox"
                      checked={issueBridgeApiKey}
                      onChange={e => setIssueBridgeApiKey(e.target.checked)}
                      disabled={isPending}
                      className="w-4 h-4 rounded accent-indigo-600"
                    />
                    <span className="text-sm">Also issue a Garmin proxy API key (health:proxy:read)</span>
                  </label>
                  <p className={`text-xs mt-1 ${textMuted}`}>
                    Live reads only — nothing is written to Allerac. The secret is shown once below after creation.
                  </p>
                </div>
              )}

              {formError && <p className="text-sm text-red-400">{formError}</p>}
              {formSuccess && <p className="text-sm text-green-400">{formSuccess}</p>}

              {createdApiKeySecret && (
                <div className={`rounded-md border p-3 space-y-2 ${d ? 'border-amber-500/50 bg-amber-500/10' : 'border-amber-300 bg-amber-50'}`}>
                  <p className={`text-xs font-semibold ${d ? 'text-amber-300' : 'text-amber-800'}`}>
                    Copy this key now — it won&apos;t be shown again
                  </p>
                  <div className="flex gap-2">
                    <input
                      readOnly
                      value={createdApiKeySecret}
                      onFocus={e => e.currentTarget.select()}
                      className={`min-w-0 flex-1 rounded-md border px-2 py-1.5 font-mono text-xs ${inputCls}`}
                    />
                    <button
                      type="button"
                      onClick={() => navigator.clipboard.writeText(createdApiKeySecret)}
                      className={`${btnPrimary} px-3 py-1.5 text-xs`}
                    >
                      Copy
                    </button>
                  </div>
                </div>
              )}

              <button type="submit" disabled={isPending} className={`${btnPrimary} w-full`}>
                {isPending ? 'Creating...' : 'Create User'}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* ── User detail modal ── */}
      {selectedUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/60" onClick={closeUserModal} />
          <div className={`relative w-full max-w-lg rounded-2xl border shadow-2xl overflow-y-auto max-h-[90vh] ${cardBg}`}>
            <div className={`sticky top-0 flex items-center justify-between px-6 py-4 border-b ${d ? 'border-gray-700 bg-gray-800' : 'border-gray-200 bg-white'}`}>
              <div className="min-w-0">
                <h2 className={`font-semibold text-sm truncate ${text}`}>{selectedUser.email}</h2>
                <p className={`text-xs mt-0.5 ${textMuted}`}>{selectedUser.is_admin ? 'Administrator' : 'Domain user'}</p>
              </div>
              <button
                onClick={closeUserModal}
                className={`p-1.5 rounded-lg transition-colors shrink-0 ml-3 ${d ? 'hover:bg-gray-700 text-gray-400' : 'hover:bg-gray-100 text-gray-500'}`}
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            <div className="px-6 py-5 space-y-6">
              {userActionError && (
                <p className="text-sm text-red-400">{userActionError}</p>
              )}

              {/* Status & role */}
              <div>
                <p className={`text-xs font-semibold uppercase tracking-wider mb-2 ${textMuted}`}>Status & role</p>
                <div className="flex gap-2 flex-wrap">
                  <button
                    onClick={() => handleActiveToggle(selectedUser.id, !selectedUser.is_active)}
                    disabled={activeChangingId === selectedUser.id}
                    className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                      selectedUser.is_active
                        ? d ? 'bg-yellow-900/40 text-yellow-400 hover:bg-yellow-900/60' : 'bg-yellow-50 text-yellow-700 hover:bg-yellow-100'
                        : d ? 'bg-green-900/40 text-green-400 hover:bg-green-900/60' : 'bg-green-50 text-green-700 hover:bg-green-100'
                    }`}
                  >
                    {activeChangingId === selectedUser.id ? '...' : selectedUser.is_active ? 'Disable' : 'Enable'}
                  </button>
                  <button
                    onClick={() => handleRoleChange(selectedUser.id, !selectedUser.is_admin)}
                    disabled={roleChangingId === selectedUser.id}
                    className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                      selectedUser.is_admin
                        ? d ? 'bg-gray-700 text-gray-300 hover:bg-gray-600' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                        : d ? 'bg-indigo-900/40 text-indigo-300 hover:bg-indigo-900/60' : 'bg-indigo-50 text-indigo-600 hover:bg-indigo-100'
                    }`}
                  >
                    {roleChangingId === selectedUser.id ? '...' : selectedUser.is_admin ? 'Make domain' : 'Make admin'}
                  </button>
                </div>
              </div>

              {/* Domains */}
              {!selectedUser.is_admin && (
                <div>
                  <p className={`text-xs font-semibold uppercase tracking-wider mb-2 ${textMuted}`}>Domains</p>
                  <div className="flex flex-wrap gap-2">
                    {domains.map(domain => {
                      const selected = domainEditSelection.includes(domain.id);
                      return (
                        <button
                          key={domain.id}
                          type="button"
                          onClick={() => setDomainEditSelection(prev =>
                            selected ? prev.filter(id => id !== domain.id) : [...prev, domain.id]
                          )}
                          disabled={domainSavePending}
                          className={`px-3 py-1.5 rounded-md text-sm font-medium border transition-colors ${
                            selected
                              ? 'bg-indigo-600 border-indigo-600 text-white'
                              : d ? 'bg-gray-700 border-gray-600 text-gray-300 hover:bg-gray-600' : 'bg-white border-gray-300 text-gray-700 hover:bg-gray-50'
                          }`}
                        >
                          {domain.display_name}
                        </button>
                      );
                    })}
                  </div>
                  <div className="flex items-center gap-3 mt-3">
                    <button
                      onClick={() => handleSaveDomains(selectedUser.id)}
                      disabled={domainSavePending}
                      className={`${btnPrimary} px-3 py-1.5 text-xs`}
                    >
                      {domainSavePending ? 'Saving...' : 'Save domains'}
                    </button>
                    {domainError && <p className="text-xs text-red-400">{domainError}</p>}
                  </div>
                </div>
              )}

              {/* Unit terminal: an explicit grant for every user, admins included */}
              <TerminalAccessControl
                enabled={selectedUser.terminal_access}
                busy={terminalChangingId === selectedUser.id}
                isDark={d}
                onToggle={() => handleTerminalAccess(selectedUser.id, !selectedUser.terminal_access)}
              />

              {/* Credits */}
              <div className={`pt-5 border-t ${d ? 'border-gray-700' : 'border-gray-200'}`}>
                <p className={`text-xs font-semibold uppercase tracking-wider mb-3 ${textMuted}`}>Credits</p>
                <div className="grid gap-4 sm:grid-cols-[minmax(0,0.7fr)_minmax(0,1fr)_auto] sm:items-end">
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <p className={`text-[11px] uppercase tracking-wide ${textMuted}`}>Balance</p>
                      <p className="text-lg font-semibold">
                        {selectedUser.credit_unlimited ? '∞' : selectedUser.credit_balance.toLocaleString()}
                      </p>
                    </div>
                    <div>
                      <p className={`text-[11px] uppercase tracking-wide ${textMuted}`}>Reserved</p>
                      <p className="text-lg font-semibold">{selectedUser.credit_reserved.toLocaleString()}</p>
                    </div>
                  </div>

                  <label className="min-w-0">
                    <span className={labelCls}>Plan</span>
                    <select
                      value={selectedUser.credit_plan_slug ?? ''}
                      onChange={event => handlePlanChange(selectedUser.id, event.target.value)}
                      disabled={creditPendingId === selectedUser.id || selectedUser.credit_unlimited}
                      className={inputCls}
                    >
                      {!selectedUser.credit_plan_slug && <option value="">No plan</option>}
                      {creditPlans.map(plan => (
                        <option key={plan.id} value={plan.slug}>
                          {plan.name} · {plan.monthlyCredits.toLocaleString()} credits
                        </option>
                      ))}
                    </select>
                  </label>

                  <button
                    onClick={() => handleUnlimitedToggle(selectedUser.id, !selectedUser.credit_unlimited)}
                    disabled={creditPendingId === selectedUser.id}
                    className={`w-full sm:w-auto px-3 py-2 rounded-md text-xs font-medium transition-colors ${
                      selectedUser.credit_unlimited
                        ? d ? 'bg-indigo-900/50 text-indigo-300 hover:bg-indigo-900/70' : 'bg-indigo-50 text-indigo-700 hover:bg-indigo-100'
                        : d ? 'bg-gray-700 text-gray-300 hover:bg-gray-600' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                    }`}
                  >
                    {selectedUser.credit_unlimited ? 'Unlimited exception' : 'Plan limits'}
                  </button>
                </div>

                <div className="mt-4">
                  <p className={`text-[11px] uppercase tracking-wide mb-2 ${textMuted}`}>Manual adjustment</p>
                  <div className="grid gap-2 sm:grid-cols-[120px_minmax(0,1fr)_auto]">
                    <input
                      type="number"
                      step="1"
                      value={creditAmounts[selectedUser.id] ?? ''}
                      onChange={event => setCreditAmounts(prev => ({ ...prev, [selectedUser.id]: event.target.value }))}
                      placeholder="+100 / -25"
                      disabled={creditPendingId === selectedUser.id}
                      className={inputCls}
                    />
                    <input
                      type="text"
                      value={creditReasons[selectedUser.id] ?? ''}
                      onChange={event => setCreditReasons(prev => ({ ...prev, [selectedUser.id]: event.target.value }))}
                      placeholder="Reason for the adjustment"
                      maxLength={500}
                      disabled={creditPendingId === selectedUser.id}
                      className={inputCls}
                    />
                    <button
                      onClick={() => handleCreditAdjustment(selectedUser.id)}
                      disabled={
                        creditPendingId === selectedUser.id
                        || !Number(creditAmounts[selectedUser.id])
                        || !(creditReasons[selectedUser.id] ?? '').trim()
                      }
                      className={`${btnPrimary} w-full sm:w-auto`}
                    >
                      {creditPendingId === selectedUser.id ? '...' : 'Apply'}
                    </button>
                  </div>
                  {creditMessage?.id === selectedUser.id && (
                    <p className={`text-xs mt-2 ${creditMessage.ok ? 'text-green-400' : 'text-red-400'}`}>
                      {creditMessage.text}
                    </p>
                  )}
                </div>
              </div>

              {/* Reset password */}
              {!selectedUser.is_admin && (
                <div className={`pt-5 border-t ${d ? 'border-gray-700' : 'border-gray-200'}`}>
                  <p className={`text-xs font-semibold uppercase tracking-wider mb-2 ${textMuted}`}>Reset password</p>
                  <div className="flex flex-col sm:flex-row gap-2 items-stretch sm:items-center">
                    <input
                      type="password"
                      value={resetPassword}
                      onChange={e => setResetPassword(e.target.value)}
                      placeholder="New password"
                      disabled={resetPending}
                      className={inputCls}
                    />
                    <button
                      onClick={() => handleResetPassword(selectedUser.id)}
                      disabled={resetPending || resetPassword.length < 8}
                      className={`${btnPrimary} shrink-0`}
                    >
                      {resetPending ? '...' : 'Save'}
                    </button>
                  </div>
                  {resetMsg?.id === selectedUser.id && (
                    <p className={`text-xs mt-2 ${resetMsg.ok ? 'text-green-400' : 'text-red-400'}`}>
                      {resetMsg.text}
                    </p>
                  )}
                </div>
              )}

              {/* Delete */}
              {!selectedUser.is_admin && (
                <div className={`pt-5 border-t flex justify-end ${d ? 'border-gray-700' : 'border-gray-200'}`}>
                  <button
                    onClick={() => handleDelete(selectedUser.id)}
                    disabled={deletingId === selectedUser.id}
                    className={btnDanger}
                  >
                    {deletingId === selectedUser.id ? 'Deleting...' : 'Delete user'}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
