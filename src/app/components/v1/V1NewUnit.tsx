'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import {
  ALLOWED_UNIT_PROFILES,
  buildCloudflareInstructions,
  buildHostUnitCommands,
  buildPrivateHandoffSteps,
  NEW_UNIT_MODE_DESCRIPTIONS,
  type NewUnitAccessMode,
  isAllowedUnitProfile,
  portOffsetForSuggestedPort,
  suggestNextPort,
  validateUnitHostname,
  validateUnitPort,
  validateUnitSlug,
  type UnitProfile,
} from '@/app/lib/v1-new-unit';
import type { UnitDetectResult } from '@/app/lib/v1-new-unit-detect';
import {
  V1AppHeader,
  V1Badge,
  V1Button,
  V1Card,
  V1Notice,
  type V1BadgeTone,
} from './v1-ui';

export interface V1NewUnitProps {
  serverName: string;
  snapshotAvailable: boolean;
  snapshotAgeLabel: string | null;
  existingSlugs: string[];
  existingHostnames: string[];
  usedPorts: number[];
  defaultDomain: string;
  /** Show the Public | Private selector (only when the V2 private-units flag is on). */
  privateUnitsEnabled?: boolean;
}

interface GeneratedPlan {
  slug: string;
  displayName: string;
  profile: UnitProfile;
  hostname: string;
  port: number;
  mode: NewUnitAccessMode;
  hostCommands: string;
  cloudflareInstructions: string;
}

type CopyKey = 'host' | 'cloudflare' | 'url';

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function stepBadge(state: 'pending' | 'current' | 'done'): { tone: V1BadgeTone; label: string } {
  if (state === 'done') return { tone: 'ok', label: 'Done' };
  if (state === 'current') return { tone: 'draft', label: 'Current' };
  return { tone: 'neutral', label: 'Pending' };
}

export default function V1NewUnit({
  serverName,
  snapshotAvailable,
  snapshotAgeLabel,
  existingSlugs,
  existingHostnames,
  usedPorts,
  defaultDomain,
  privateUnitsEnabled = false,
}: V1NewUnitProps) {
  const initialPort = String(suggestNextPort(usedPorts));

  const [slug, setSlug] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [mode, setMode] = useState<NewUnitAccessMode>('public');
  const [profile, setProfile] = useState<UnitProfile>('openworld');
  const [hostname, setHostname] = useState('');
  const [hostnameTouched, setHostnameTouched] = useState(false);
  const [portInput, setPortInput] = useState(initialPort);
  const [submitted, setSubmitted] = useState(false);

  const [plan, setPlan] = useState<GeneratedPlan | null>(null);
  const [copiedKey, setCopiedKey] = useState<CopyKey | null>(null);

  const [detecting, setDetecting] = useState(false);
  const [detectResult, setDetectResult] = useState<UnitDetectResult | null>(null);
  const [detectRequestError, setDetectRequestError] = useState<string | null>(null);
  const [handoffOverride, setHandoffOverride] = useState(false);

  const detailsRef = useRef<HTMLDivElement>(null);
  const slugInputRef = useRef<HTMLInputElement>(null);

  const slugError = validateUnitSlug(slug, existingSlugs);
  const hostnameError = validateUnitHostname(hostname, existingHostnames);
  const portValidation = validateUnitPort(portInput);
  const portInUse =
    portValidation.port !== null && usedPorts.includes(portValidation.port);

  const showSlugError = submitted || slug.length > 0;
  const showHostnameError = submitted || hostname.length > 0;
  const showPortError = submitted || portInput.length > 0;

  const isPlanStale =
    plan !== null &&
    (plan.slug !== slug ||
      plan.profile !== profile ||
      plan.mode !== mode ||
      plan.hostname !== hostname ||
      String(plan.port) !== portInput.trim());

  const activePlan = isPlanStale ? null : plan;
  const isVerified = activePlan !== null && detectResult?.status === 'online';
  const handoffUnlocked = activePlan !== null && (isVerified || handoffOverride);

  const step1State: 'pending' | 'current' | 'done' = activePlan ? 'done' : 'current';
  const step2State: 'pending' | 'current' | 'done' = !activePlan
    ? 'pending'
    : detectResult || handoffOverride
      ? 'done'
      : 'current';
  const step3State: 'pending' | 'current' | 'done' = !activePlan
    ? 'pending'
    : isVerified
      ? 'done'
      : handoffOverride
        ? 'done'
        : 'current';
  const step4State: 'pending' | 'current' | 'done' = handoffUnlocked ? 'current' : 'pending';

  const handleSlugChange = (value: string) => {
    setSlug(value);
    if (!hostnameTouched) {
      setHostname(value.trim() ? `${value.trim()}.${defaultDomain}` : '');
    }
    if (plan) {
      setDetectResult(null);
      setDetectRequestError(null);
      setHandoffOverride(false);
    }
  };

  const handleHostnameChange = (value: string) => {
    setHostnameTouched(true);
    setHostname(value);
    if (plan) {
      setDetectResult(null);
      setDetectRequestError(null);
      setHandoffOverride(false);
    }
  };

  const handleModeChange = (value: NewUnitAccessMode) => {
    setMode(value);
    if (plan) {
      setDetectResult(null);
      setDetectRequestError(null);
      setHandoffOverride(false);
    }
  };

  const handleProfileChange = (value: string) => {
    if (!isAllowedUnitProfile(value)) return;
    setProfile(value);
    if (plan) {
      setDetectResult(null);
      setDetectRequestError(null);
      setHandoffOverride(false);
    }
  };

  const handlePortChange = (value: string) => {
    setPortInput(value);
    if (plan) {
      setDetectResult(null);
      setDetectRequestError(null);
      setHandoffOverride(false);
    }
  };

  const handleGenerate = (event: React.FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (slugError || hostnameError || portValidation.error || portValidation.port === null) {
      return;
    }

    const hostCommands = buildHostUnitCommands({
      slug,
      profile,
      hostname,
      port: portValidation.port,
      mode,
    });
    const cloudflareInstructions = buildCloudflareInstructions({
      hostname,
      port: portValidation.port,
      slug,
    });

    setPlan({
      slug,
      displayName: displayName.trim(),
      profile,
      hostname,
      port: portValidation.port,
      mode,
      hostCommands,
      cloudflareInstructions,
    });
    setDetectResult(null);
    setDetectRequestError(null);
    setHandoffOverride(false);
  };

  const handleCopy = async (key: CopyKey, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((current) => (current === key ? null : current));
      }, 2000);
    } catch {
      // Clipboard may be unavailable in non-secure contexts; fail quietly.
    }
  };

  const handleDetect = async () => {
    if (!activePlan || detecting) return;
    setDetecting(true);
    setDetectRequestError(null);
    try {
      const response = await fetch('/api/v1/new-unit/detect', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostname: activePlan.hostname,
          slug: activePlan.slug,
        }),
      });
      const json = (await response.json().catch(() => null)) as {
        data?: UnitDetectResult;
        error?: { message?: string };
      } | null;

      if (!response.ok || !json?.data) {
        setDetectRequestError(json?.error?.message ?? `Check failed (HTTP ${response.status}).`);
        setDetectResult(null);
      } else {
        setDetectResult(json.data);
      }
    } catch {
      setDetectRequestError('Could not run the detection check. Try again.');
      setDetectResult(null);
    } finally {
      setDetecting(false);
    }
  };

  const handleEditDetails = () => {
    detailsRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    slugInputRef.current?.focus();
  };

  const handleReset = () => {
    setSlug('');
    setDisplayName('');
    setMode('public');
    setProfile('openworld');
    setHostname('');
    setHostnameTouched(false);
    setPortInput(String(suggestNextPort(usedPorts)));
    setSubmitted(false);
    setPlan(null);
    setCopiedKey(null);
    setDetecting(false);
    setDetectResult(null);
    setDetectRequestError(null);
    setHandoffOverride(false);
    detailsRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  };

  const renderDetectStatus = () => {
    if (detecting) {
      return (
        <div className="v1-col" style={{ gap: 6 }} data-testid="v1-new-unit-detect-status">
          <div className="v1-row" style={{ alignItems: 'center', gap: 8 }}>
            <V1Badge tone="draft">Checking...</V1Badge>
            <span className="v1-small v1-muted">
              Checking https://{activePlan?.hostname}/api/v1/version (8s timeout)
            </span>
          </div>
        </div>
      );
    }

    if (detectRequestError) {
      return (
        <V1Notice tone="bad" role="alert">
          {detectRequestError}
        </V1Notice>
      );
    }

    if (!detectResult) {
      return (
        <div className="v1-row" style={{ alignItems: 'center', gap: 8 }} data-testid="v1-new-unit-detect-status">
          <V1Badge tone="neutral">Not checked</V1Badge>
          <span className="v1-small v1-muted">Run the commands above, then detect the Unit.</span>
        </div>
      );
    }

    const timeLabel = formatTime(detectResult.checkedAt);
    let badgeTone: V1BadgeTone = 'neutral';
    let badgeLabel = 'Not checked';
    let detail = '';

    if (detectResult.status === 'online') {
      badgeTone = 'ok';
      badgeLabel = 'Online / Verified';
      detail = `HTTP ${detectResult.httpStatus ?? 200} · ${detectResult.latencyMs} ms · checked ${detectResult.checkedUrl} · ${timeLabel}`;
    } else if (detectResult.status === 'timeout') {
      badgeTone = 'warn';
      badgeLabel = 'Timeout';
      detail = `No response within 8 seconds. The Unit may still be starting; try again. (${detectResult.latencyMs} ms · ${detectResult.checkedUrl} · ${timeLabel})`;
    } else if (detectResult.status === 'unexpected_status') {
      badgeTone = 'bad';
      badgeLabel = 'Unexpected status';
      detail = `HTTP ${detectResult.httpStatus ?? 'unknown'} from ${detectResult.checkedUrl}. Something answered, but it does not look like this Unit. (${detectResult.latencyMs} ms · ${timeLabel})`;
    } else {
      badgeTone = 'bad';
      badgeLabel = 'Not reachable';
      detail = `Could not reach https://${activePlan?.hostname}. Check that the Unit is running and the hostname is configured. (${detectResult.latencyMs} ms · ${detectResult.checkedUrl} · ${timeLabel})`;
    }

    return (
      <div className="v1-col" style={{ gap: 6 }} data-testid="v1-new-unit-detect-status">
        <div className="v1-row-wrap" style={{ alignItems: 'center', gap: 8 }}>
          <V1Badge tone={badgeTone}>{badgeLabel}</V1Badge>
          <span className="v1-small">{detail}</span>
        </div>
        <div className="v1-xs v1-muted" data-testid="v1-new-unit-inventory-note">
          {detectResult.inInventorySnapshot
            ? `Also listed in the inventory snapshot (${detectResult.snapshotAgeLabel ?? 'available'}).`
            : 'Not in the inventory snapshot yet. The collector refreshes about every 5 minutes.'}
        </div>
      </div>
    );
  };

  const progressSteps: Array<{ num: number; label: string; state: 'pending' | 'current' | 'done' }> = [
    { num: 1, label: 'Details', state: step1State },
    { num: 2, label: 'Commands', state: step2State },
    { num: 3, label: 'Detect', state: step3State },
    { num: 4, label: 'Handoff', state: step4State },
  ];

  const previewHostname = hostname.trim() || `<slug>.${defaultDomain}`;

  return (
    <div data-testid="v1-app-new-unit-page" className="v1-page">
      <V1AppHeader
        title="New unit"
        subtitle="Create a Unit semi-automatically: generate the commands, run them yourself, then detect and hand off"
      />
      <main className="v1-main">
        <div className="v1-sticky-bar" data-testid="v1-new-unit-progress">
          {progressSteps.map((step) => {
            const badge = stepBadge(step.state);
            return (
              <span key={step.num} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <strong>{step.num} {step.label}</strong>
                <V1Badge tone={badge.tone}>{badge.label}</V1Badge>
              </span>
            );
          })}
        </div>

        {/* Section 1: Unit details */}
        <div ref={detailsRef}>
          <V1Card
            title="1. Unit details"
            badge={<V1Badge tone={stepBadge(step1State).tone}>{stepBadge(step1State).label}</V1Badge>}
            subtitle={
              snapshotAvailable && snapshotAgeLabel
                ? `Inventory snapshot: ${snapshotAgeLabel}`
                : 'Inventory snapshot unavailable'
            }
          >
            <form onSubmit={handleGenerate} className="v1-col" noValidate>
              {!snapshotAvailable && (
                <V1Notice tone="info">
                  Inventory snapshot is unavailable on this server. Duplicate slug, hostname, and
                  port checks are limited until the next collector refresh.
                </V1Notice>
              )}

              {privateUnitsEnabled && (
                <div className="v1-field" data-testid="v1-new-unit-mode">
                  <span className="v1-label" id="v1-new-unit-mode-label">Mode</span>
                  <div
                    role="radiogroup"
                    aria-labelledby="v1-new-unit-mode-label"
                    className="v1-row"
                    style={{ gap: 0, display: 'inline-flex', border: '1px solid #4c1d95', borderRadius: 6, overflow: 'hidden', alignSelf: 'flex-start' }}
                  >
                    {(['public', 'private'] as const).map((option) => {
                      const selected = mode === option;
                      return (
                        <button
                          key={option}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          data-testid={'v1-new-unit-mode-' + option}
                          onClick={() => handleModeChange(option)}
                          style={{
                            padding: '6px 18px',
                            borderWidth: 0,
                            cursor: 'pointer',
                            fontWeight: selected ? 700 : 400,
                            background: selected ? '#4c1d95' : '#fff',
                            color: selected ? '#fff' : '#4c1d95',
                          }}
                        >
                          {option === 'public' ? 'Public' : 'Private'}
                        </button>
                      );
                    })}
                  </div>
                  <span className="v1-xs v1-muted" data-testid="v1-new-unit-mode-description">
                    {NEW_UNIT_MODE_DESCRIPTIONS[mode]}
                  </span>
                </div>
              )}

              <div className="v1-new-unit-grid">
                <div className="v1-field">
                  <label htmlFor="v1-new-unit-slug" className="v1-label">Unit slug</label>
                  <input
                    ref={slugInputRef}
                    id="v1-new-unit-slug"
                    name="slug"
                    type="text"
                    className="v1-input"
                    placeholder="e.g. website"
                    value={slug}
                    onChange={(e) => handleSlugChange(e.target.value)}
                    aria-invalid={showSlugError && slugError !== null}
                    autoComplete="off"
                  />
                  {showSlugError && slugError && (
                    <span className="v1-xs v1-error-text" role="alert">{slugError}</span>
                  )}
                </div>

                <div className="v1-field">
                  <label htmlFor="v1-new-unit-display-name" className="v1-label">
                    Display name (optional)
                  </label>
                  <input
                    id="v1-new-unit-display-name"
                    name="displayName"
                    type="text"
                    className="v1-input"
                    placeholder="e.g. Website"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    autoComplete="off"
                  />
                  <span className="v1-xs v1-muted">
                    Only shown in this app. The desktop uses the slug.
                  </span>
                </div>

                <div className="v1-field">
                  <label htmlFor="v1-new-unit-profile" className="v1-label">Profile</label>
                  <select
                    id="v1-new-unit-profile"
                    name="profile"
                    className="v1-select"
                    value={profile}
                    onChange={(e) => handleProfileChange(e.target.value)}
                  >
                    {ALLOWED_UNIT_PROFILES.map((p) => (
                      <option key={p} value={p}>{p}</option>
                    ))}
                  </select>
                  {mode === 'private' && (
                    <span className="v1-xs v1-muted" data-testid="v1-new-unit-profile-help">
                      Recommended for Private Units: personal, which keeps the local Ollama used
                      as the budget fallback. Any profile works: the generated commands add
                      --with-ollama.
                    </span>
                  )}
                </div>

                <div className="v1-field">
                  <label htmlFor="v1-new-unit-port" className="v1-label">Suggested local port</label>
                  <input
                    id="v1-new-unit-port"
                    name="port"
                    type="text"
                    inputMode="numeric"
                    className="v1-input"
                    value={portInput}
                    onChange={(e) => handlePortChange(e.target.value)}
                    aria-invalid={showPortError && portValidation.error !== null}
                    autoComplete="off"
                  />
                  {showPortError && portValidation.error && (
                    <span className="v1-xs v1-error-text" role="alert">{portValidation.error}</span>
                  )}
                  {!portValidation.error && portValidation.port !== null
                    && portOffsetForSuggestedPort(portValidation.port) === null && (
                    <V1Notice tone="warn">
                      Port {portValidation.port} cannot be requested: new-unit.sh only accepts
                      ports 8081 to 8179 (via --port-offset). It will pick the lowest free port
                      itself; check APP_PORT in the Unit .env.
                    </V1Notice>
                  )}
                  {!portValidation.error && portInUse && (
                    <V1Notice tone="warn">
                      Port {portValidation.port} is already listed in the inventory snapshot. You
                      can still continue, or pick another free port (new-unit.sh also auto-picks
                      the lowest free port offset).
                    </V1Notice>
                  )}
                </div>
              </div>

              <div className="v1-field">
                <label htmlFor="v1-new-unit-hostname" className="v1-label">Hostname</label>
                <input
                  id="v1-new-unit-hostname"
                  name="hostname"
                  type="text"
                  className="v1-input"
                  placeholder={`e.g. website.${defaultDomain}`}
                  value={hostname}
                  onChange={(e) => handleHostnameChange(e.target.value)}
                  aria-invalid={showHostnameError && hostnameError !== null}
                  autoComplete="off"
                />
                {showHostnameError && hostnameError && (
                  <span className="v1-xs v1-error-text" role="alert">{hostnameError}</span>
                )}
                <span className="v1-xs v1-muted">
                  Public URL: <code className="v1-code">https://{previewHostname}</code>
                </span>
              </div>

              <div className="v1-row" style={{ alignItems: 'center' }}>
                <V1Button type="submit" variant="primary" data-testid="v1-new-unit-generate">
                  Generate commands
                </V1Button>
                {isPlanStale && (
                  <span className="v1-xs v1-muted">
                    Details changed — click Generate commands to refresh sections 2-4.
                  </span>
                )}
              </div>
            </form>
          </V1Card>
        </div>

        {/* Section 2: Commands to run */}
        <V1Card
          title="2. Commands to run"
          badge={<V1Badge tone={stepBadge(step2State).tone}>{stepBadge(step2State).label}</V1Badge>}
          className={activePlan ? '' : 'v1-section-disabled'}
        >
          <div className="v1-col" data-testid="v1-new-unit-commands-section">
            <V1Notice tone="info">
              Read-only by design. This app never runs sudo, SSH, or Cloudflare changes. Copy the
              commands and run them yourself on {serverName}.
            </V1Notice>

            <div className="v1-row v1-new-unit-commands">
              <V1Card
                title={`A. Start the Unit on ${serverName}`}
                actions={
                  <V1Button
                    variant="secondary"
                    size="sm"
                    disabled={!activePlan}
                    data-testid="v1-new-unit-copy-host"
                    onClick={() => activePlan && void handleCopy('host', activePlan.hostCommands)}
                  >
                    {copiedKey === 'host' ? 'Copied' : 'Copy'}
                  </V1Button>
                }
              >
                <pre className="v1-pre" data-testid="v1-new-unit-host-pre">
                  {activePlan
                    ? activePlan.hostCommands
                    : 'Complete Section 1 and click Generate commands to preview the server commands.'}
                </pre>
              </V1Card>

              <V1Card
                title={`B. Expose ${activePlan?.hostname ?? '<hostname>'} (Cloudflare Tunnel + DNS)`}
                actions={
                  <V1Button
                    variant="secondary"
                    size="sm"
                    disabled={!activePlan}
                    data-testid="v1-new-unit-copy-cloudflare"
                    onClick={() => activePlan && void handleCopy('cloudflare', activePlan.cloudflareInstructions)}
                  >
                    {copiedKey === 'cloudflare' ? 'Copied' : 'Copy'}
                  </V1Button>
                }
              >
                <pre className="v1-pre" data-testid="v1-new-unit-cloudflare-pre">
                  {activePlan
                    ? activePlan.cloudflareInstructions
                    : 'Complete Section 1 and click Generate commands to preview the Cloudflare Tunnel + DNS steps.'}
                </pre>
              </V1Card>
            </div>

            <V1Notice tone="warn">
              Never paste tunnel tokens, API keys or .env secrets into this page. The Unit .env
              holds its only ENCRYPTION_KEY; back it up on the server.
            </V1Notice>
          </div>
        </V1Card>

        {/* Section 3: Detect unit */}
        <V1Card
          title="3. Detect unit"
          badge={<V1Badge tone={stepBadge(step3State).tone}>{stepBadge(step3State).label}</V1Badge>}
          className={activePlan ? '' : 'v1-section-disabled'}
        >
          <div className="v1-col" data-testid="v1-new-unit-detect-section">
            <span className="v1-small v1-muted">
              Read-only check. Nothing is changed on the Unit.
            </span>

            <div className="v1-row-wrap" style={{ alignItems: 'center', gap: 8 }}>
              <V1Button
                variant="primary"
                disabled={!activePlan || detecting}
                data-testid="v1-new-unit-detect-btn"
                onClick={() => void handleDetect()}
              >
                {detectResult ? 'Check again' : 'Detect unit'}
              </V1Button>
              <V1Button
                variant="secondary"
                disabled={!activePlan}
                onClick={handleEditDetails}
              >
                Edit details
              </V1Button>
              {activePlan && !handoffUnlocked && (
                <V1Button
                  variant="secondary"
                  size="sm"
                  data-testid="v1-new-unit-continue-anyway"
                  onClick={() => setHandoffOverride(true)}
                >
                  Continue anyway
                </V1Button>
              )}
            </div>

            {renderDetectStatus()}
          </div>
        </V1Card>

        {/* Section 4: Handoff */}
        <V1Card
          title="4. Handoff"
          badge={<V1Badge tone={stepBadge(step4State).tone}>{stepBadge(step4State).label}</V1Badge>}
          subtitle={activePlan?.displayName ? `Unit: ${activePlan.displayName} (${activePlan.slug})` : undefined}
          className={handoffUnlocked ? '' : 'v1-section-disabled'}
        >
          <div className="v1-col" data-testid="v1-new-unit-handoff-section">
            {!handoffUnlocked ? (
              <span className="v1-small v1-muted">
                Verify the Unit in Section 3 (or click Continue anyway) to unlock handoff links.
              </span>
            ) : (
              <>
                <div className="v1-new-unit-handoff">
                  <V1Card title="Unit URL">
                    <div className="v1-col" style={{ gap: 10 }}>
                      <code className="v1-code">https://{activePlan.hostname}</code>
                      <div className="v1-row-wrap" style={{ gap: 8 }}>
                        <V1Button
                          variant="secondary"
                          size="sm"
                          onClick={() => void handleCopy('url', `https://${activePlan.hostname}`)}
                        >
                          {copiedKey === 'url' ? 'Copied' : 'Copy URL'}
                        </V1Button>
                        <a
                          href={`https://${activePlan.hostname}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="v1-btn v1-btn-sm v1-btn-link"
                        >
                          Open Unit ↗
                        </a>
                      </div>
                    </div>
                  </V1Card>

                  <V1Card title="Agent page">
                    <div className="v1-col" style={{ gap: 10 }}>
                      <Link
                        href={`/agents/${activePlan.slug}`}
                        className="v1-btn v1-btn-sm v1-btn-link"
                      >
                        Open agent page
                      </Link>
                      <span className="v1-xs v1-muted">
                        The desktop icon appears after the next inventory refresh.
                      </span>
                    </div>
                  </V1Card>

                  {activePlan.mode === 'private' ? (
                    <V1Card title="Set up the private workspace">
                      <ol className="v1-col" style={{ gap: 10, margin: 0, paddingLeft: 18 }} data-testid="v1-new-unit-private-handoff">
                        {buildPrivateHandoffSteps(activePlan.hostname).map((step) => (
                          <li key={step.title} className="v1-small">
                            <strong>{step.title}.</strong> {step.detail}
                            {step.path && step.path !== '/login' && (
                              <>
                                {' '}
                                <a
                                  href={'https://' + encodeURIComponent(activePlan.hostname) + step.path}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="v1-btn v1-btn-sm v1-btn-link"
                                >
                                  Open {step.path} on the Unit
                                </a>
                              </>
                            )}
                          </li>
                        ))}
                      </ol>
                    </V1Card>
                  ) : (
                  <V1Card title="First API key">
                    <div className="v1-col" style={{ gap: 10 }}>
                      <span className="v1-small">
                        Create the first admin on the new Unit, then create its first API key in
                        Publish. The key is shown only once.
                      </span>
                      <div className="v1-row-wrap" style={{ gap: 8 }}>
                        <a
                          href={`https://${activePlan.hostname}/agents/${activePlan.slug}/publish`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="v1-btn v1-btn-sm v1-btn-link"
                        >
                          Open Publish on the Unit ↗
                        </a>
                        <Link
                          href={`/agents/${activePlan.slug}/publish`}
                          className="v1-btn v1-btn-sm v1-btn-link"
                        >
                          Open Publish in Allerac One
                        </Link>
                      </div>
                    </div>
                  </V1Card>
                  )}
                </div>

                <div className="v1-row">
                  <V1Button
                    variant="secondary"
                    data-testid="v1-new-unit-reset"
                    onClick={handleReset}
                  >
                    Start another Unit
                  </V1Button>
                </div>
              </>
            )}
          </div>
        </V1Card>
      </main>
    </div>
  );
}
