'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  V1AppHeader,
  V1Badge,
  V1Button,
  V1Card,
  V1ConfirmButton,
  V1Notice,
} from '@/app/components/v1/v1-ui';

interface MemberRow {
  id: string;
  email: string;
  name: string | null;
  isAdmin: boolean;
  isActive: boolean;
  createdAt: string;
  lastSeenAt: string | null;
}

interface OpenInviteRow {
  id: string;
  email: string;
  kind: 'invite' | 'password_reset';
  userId: string | null;
  expiresAt: string;
  createdAt: string;
}

interface AuditRow {
  id: string;
  action: string;
  actorName: string | null;
  targetName: string | null;
  at: string;
}

interface OneTimeLinkNotice {
  kind: 'invite' | 'reset';
  email: string;
  link: string;
  expiresLabel: string;
}

function formatDateTime(iso: string | null): string {
  if (!iso) return 'Never';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export default function MembersManagerClient({ currentUserId }: { currentUserId: string }) {
  const [members, setMembers] = useState<MemberRow[]>([]);
  const [openInvites, setOpenInvites] = useState<OpenInviteRow[]>([]);
  const [audit, setAudit] = useState<AuditRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [oneTimeLink, setOneTimeLink] = useState<OneTimeLinkNotice | null>(null);
  const [copied, setCopied] = useState(false);

  const [inviteEmail, setInviteEmail] = useState('');
  const [submittingInvite, setSubmittingInvite] = useState(false);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/private/members', { cache: 'no-store' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(typeof data.error === 'string' ? data.error : `Could not load members (${res.status}).`);
        return;
      }
      const data = await res.json();
      setMembers(Array.isArray(data.members) ? data.members : []);
      setOpenInvites(Array.isArray(data.openInvites) ? data.openInvites : []);
      setAudit(Array.isArray(data.audit) ? data.audit : []);
      setError(null);
    } catch {
      setError('Could not load members. Please try again.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const handleCopyLink = async (link: string) => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      setError('Could not copy automatically. Select the link and copy it manually.');
    }
  };

  const handleCreateInvite = async (event: React.FormEvent) => {
    event.preventDefault();
    const email = inviteEmail.trim();
    if (!email) return;

    setSubmittingInvite(true);
    setError(null);
    setStatusMessage(null);
    setOneTimeLink(null);
    setCopied(false);

    try {
      const res = await fetch('/api/v1/private/members/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof data.error === 'string' ? data.error : 'Could not create invite link.');
        return;
      }
      setInviteEmail('');
      setOneTimeLink({
        kind: 'invite',
        email: String(data.email ?? email),
        link: String(data.inviteLink ?? ''),
        expiresLabel: '72 hours',
      });
      await loadOverview();
    } catch {
      setError('Could not create invite link. Please try again.');
    } finally {
      setSubmittingInvite(false);
    }
  };

  const handleCreateResetLink = async (member: MemberRow) => {
    setBusyUserId(member.id);
    setError(null);
    setStatusMessage(null);
    setOneTimeLink(null);
    setCopied(false);
    try {
      const res = await fetch(`/api/v1/private/members/${encodeURIComponent(member.id)}/reset-link`, {
        method: 'POST',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof data.error === 'string' ? data.error : 'Could not create password reset link.');
        return;
      }
      setOneTimeLink({
        kind: 'reset',
        email: String(data.email ?? member.email),
        link: String(data.resetLink ?? ''),
        expiresLabel: '1 hour',
      });
      await loadOverview();
    } catch {
      setError('Could not create password reset link.');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleChangeRole = async (member: MemberRow, role: 'admin' | 'member') => {
    setBusyUserId(member.id);
    setError(null);
    setStatusMessage(null);
    try {
      const res = await fetch(`/api/v1/private/members/${encodeURIComponent(member.id)}/role`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof data.error === 'string' ? data.error : 'Could not update role.');
        return;
      }
      setStatusMessage(`Updated ${member.email} to ${role}.`);
      await loadOverview();
    } catch {
      setError('Could not update role.');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleToggleActive = async (member: MemberRow, action: 'deactivate' | 'reactivate') => {
    setBusyUserId(member.id);
    setError(null);
    setStatusMessage(null);
    try {
      const res = await fetch(`/api/v1/private/members/${encodeURIComponent(member.id)}/${action}`, {
        method: 'POST',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof data.error === 'string' ? data.error : `Could not ${action} member.`);
        return;
      }
      setStatusMessage(
        action === 'deactivate'
          ? `Deactivated ${member.email} and revoked all active sessions.`
          : `Reactivated ${member.email}.`,
      );
      await loadOverview();
    } catch {
      setError(`Could not ${action} member.`);
    } finally {
      setBusyUserId(null);
    }
  };

  const handleRevokeSessions = async (member: MemberRow) => {
    setBusyUserId(member.id);
    setError(null);
    setStatusMessage(null);
    try {
      const res = await fetch(`/api/v1/private/members/${encodeURIComponent(member.id)}/revoke-sessions`, {
        method: 'POST',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof data.error === 'string' ? data.error : 'Could not revoke sessions.');
        return;
      }
      setStatusMessage(`Revoked all active sessions for ${member.email}.`);
      await loadOverview();
    } catch {
      setError('Could not revoke sessions.');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleRevokeInvite = async (invite: OpenInviteRow) => {
    setError(null);
    setStatusMessage(null);
    try {
      const res = await fetch(`/api/v1/private/members/invites/${encodeURIComponent(invite.id)}`, {
        method: 'DELETE',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof data.error === 'string' ? data.error : 'Could not revoke invite.');
        return;
      }
      setStatusMessage(`Revoked open ${invite.kind === 'password_reset' ? 'reset link' : 'invite'} for ${invite.email}.`);
      await loadOverview();
    } catch {
      setError('Could not revoke invite.');
    }
  };

  return (
    <div data-testid="v1-app-members-page" className="v1-page">
      <V1AppHeader
        title="Members"
        subtitle="Invite teammates, manage roles and active sessions"
      />

      <main className="v1-main">
        {error && (
          <V1Notice tone="bad" role="alert">
            {error}
          </V1Notice>
        )}

        {statusMessage && (
          <V1Notice tone="ok">
            {statusMessage}
          </V1Notice>
        )}

        {oneTimeLink && (
          <V1Notice tone="ok">
            <div data-testid="members-onetime-link-notice" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div>
                <strong>
                  {oneTimeLink.kind === 'invite'
                    ? `Invite link created for ${oneTimeLink.email}`
                    : `Password reset link created for ${oneTimeLink.email}`}
                </strong>
                {' — '}
                Shown once and expires in {oneTimeLink.expiresLabel}. Share only through a trusted channel.
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <code
                  data-testid="members-onetime-link-value"
                  style={{
                    background: '#ffffff',
                    border: '1px solid #d1d5db',
                    borderRadius: 6,
                    padding: '6px 8px',
                    fontSize: 12,
                    wordBreak: 'break-all',
                    flex: '1 1 320px',
                  }}
                >
                  {oneTimeLink.link}
                </code>
                <V1Button
                  variant="secondary"
                  size="sm"
                  data-testid="members-copy-link-btn"
                  onClick={() => void handleCopyLink(oneTimeLink.link)}
                >
                  {copied ? 'Copied' : 'Copy link'}
                </V1Button>
              </div>
            </div>
          </V1Notice>
        )}

        <V1Card title="Invite a team member">
          <p className="v1-small v1-muted" style={{ marginTop: 0, marginBottom: 12 }}>
            New teammates always join with the <strong>member</strong> role. You can promote them to admin after they accept.
          </p>
          <form
            onSubmit={(e) => void handleCreateInvite(e)}
            style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}
          >
            <input
              type="email"
              required
              value={inviteEmail}
              onChange={(e) => setInviteEmail(e.target.value)}
              placeholder="teammate@company.com"
              aria-label="Member email"
              data-testid="members-invite-email"
              className="v1-input"
              style={{ flex: '1 1 260px', maxWidth: 380 }}
              disabled={submittingInvite}
            />
            <V1Button
              type="submit"
              variant="primary"
              disabled={submittingInvite || !inviteEmail.trim()}
              data-testid="members-create-invite-btn"
            >
              {submittingInvite ? 'Creating…' : 'Create invite link'}
            </V1Button>
          </form>
        </V1Card>

        <V1Card title="Workspace members">
          {loading ? (
            <div className="v1-small v1-muted">Loading members…</div>
          ) : members.length === 0 ? (
            <div className="v1-small v1-muted">No members found.</div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table data-testid="members-table" className="v1-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Email</th>
                    <th>Role</th>
                    <th>Status</th>
                    <th>Last activity</th>
                    <th style={{ textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {members.map((member) => {
                    const isBusy = busyUserId === member.id;
                    const isSelf = member.id === currentUserId;
                    return (
                      <tr key={member.id} data-testid={`member-row-${member.id}`}>
                        <td>
                          {member.name || '—'}
                          {isSelf && (
                            <span className="v1-xs v1-muted" style={{ marginLeft: 6 }}>(you)</span>
                          )}
                        </td>
                        <td>{member.email}</td>
                        <td>
                          <V1Badge tone={member.isAdmin ? 'draft' : 'neutral'}>
                            {member.isAdmin ? 'Admin' : 'Member'}
                          </V1Badge>
                        </td>
                        <td>
                          <V1Badge tone={member.isActive ? 'ok' : 'bad'}>
                            {member.isActive ? 'Active' : 'Deactivated'}
                          </V1Badge>
                        </td>
                        <td className="v1-small v1-muted">{formatDateTime(member.lastSeenAt)}</td>
                        <td style={{ textAlign: 'right' }}>
                          <div style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                            {member.isActive && (
                              <V1Button
                                variant="secondary"
                                size="sm"
                                disabled={isBusy}
                                onClick={() => void handleCreateResetLink(member)}
                              >
                                Reset password link
                              </V1Button>
                            )}
                            {member.isAdmin ? (
                              <V1ConfirmButton
                                label="Demote"
                                confirmPrompt={`Demote ${member.email} to member?`}
                                confirmLabel="Demote"
                                variant="secondary"
                                disabled={isBusy}
                                onConfirm={() => handleChangeRole(member, 'member')}
                              />
                            ) : (
                              <V1Button
                                variant="secondary"
                                size="sm"
                                disabled={isBusy || !member.isActive}
                                onClick={() => void handleChangeRole(member, 'admin')}
                              >
                                Promote
                              </V1Button>
                            )}
                            {member.isActive && (
                              <V1ConfirmButton
                                label="Revoke sessions"
                                confirmPrompt={`Sign out ${member.email} everywhere?`}
                                confirmLabel="Revoke"
                                variant="secondary"
                                disabled={isBusy}
                                onConfirm={() => handleRevokeSessions(member)}
                              />
                            )}
                            {member.isActive ? (
                              <V1ConfirmButton
                                label="Deactivate"
                                confirmPrompt={`Deactivate ${member.email}?`}
                                confirmLabel="Deactivate"
                                disabled={isBusy}
                                onConfirm={() => handleToggleActive(member, 'deactivate')}
                              />
                            ) : (
                              <V1Button
                                variant="secondary"
                                size="sm"
                                disabled={isBusy}
                                onClick={() => void handleToggleActive(member, 'reactivate')}
                              >
                                Reactivate
                              </V1Button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </V1Card>

        <V1Card title="Open invites and reset links">
          {openInvites.length === 0 ? (
            <div className="v1-small v1-muted">No pending invites or password reset links.</div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table data-testid="members-open-invites-table" className="v1-table">
                <thead>
                  <tr>
                    <th>Email</th>
                    <th>Type</th>
                    <th>Expires</th>
                    <th style={{ textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {openInvites.map((invite) => (
                    <tr key={invite.id} data-testid={`open-invite-row-${invite.id}`}>
                      <td>{invite.email}</td>
                      <td>
                        <V1Badge tone={invite.kind === 'password_reset' ? 'warn' : 'neutral'}>
                          {invite.kind === 'password_reset' ? 'Password reset' : 'Member invite'}
                        </V1Badge>
                      </td>
                      <td className="v1-small v1-muted">{formatDateTime(invite.expiresAt)}</td>
                      <td style={{ textAlign: 'right' }}>
                        <V1ConfirmButton
                          label="Revoke invite"
                          confirmPrompt={`Revoke link for ${invite.email}?`}
                          confirmLabel="Revoke"
                          onConfirm={() => handleRevokeInvite(invite)}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </V1Card>

        {audit.length > 0 && (
          <V1Card title="Recent membership activity">
            <div style={{ overflowX: 'auto' }}>
              <table data-testid="members-audit-table" className="v1-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Actor</th>
                    <th>Action</th>
                    <th>Target</th>
                  </tr>
                </thead>
                <tbody>
                  {audit.map((entry) => (
                    <tr key={entry.id}>
                      <td className="v1-small v1-muted">{formatDateTime(entry.at)}</td>
                      <td>{entry.actorName || 'System'}</td>
                      <td><V1Badge tone="neutral">{entry.action}</V1Badge></td>
                      <td>{entry.targetName || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </V1Card>
        )}
      </main>
    </div>
  );
}
