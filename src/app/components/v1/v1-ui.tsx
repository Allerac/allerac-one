'use client';

import Link from 'next/link';
import { useState, type ButtonHTMLAttributes, type CSSProperties, type ReactNode } from 'react';
import './v1-ui.css';

export type V1ButtonVariant = 'primary' | 'secondary' | 'destructive';
export type V1BadgeTone = 'ok' | 'warn' | 'bad' | 'draft' | 'neutral';
export type V1NoticeTone = 'info' | 'warn' | 'ok' | 'bad';

export function V1Button({
  variant = 'secondary',
  size = 'default',
  className = '',
  type = 'button',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: V1ButtonVariant;
  size?: 'default' | 'sm';
}) {
  const variantClass =
    variant === 'primary' ? 'v1-btn-primary' :
    variant === 'destructive' ? 'v1-btn-destructive' : '';
  const sizeClass = size === 'sm' ? 'v1-btn-sm' : '';
  return (
    <button
      type={type}
      className={`v1-btn ${variantClass} ${sizeClass} ${className}`.trim()}
      {...props}
    />
  );
}

export function V1Badge({
  tone = 'neutral',
  children,
  className = '',
  ...props
}: {
  tone?: V1BadgeTone;
  children: ReactNode;
  className?: string;
  'data-testid'?: string;
}) {
  return (
    <span className={`v1-badge v1-badge-${tone} ${className}`.trim()} {...props}>
      {children}
    </span>
  );
}

export function V1Segmented<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  className = '',
}: {
  options: Array<{ value: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
  ariaLabel?: string;
  className?: string;
}) {
  return (
    <div role="group" aria-label={ariaLabel} className={`v1-seg ${className}`.trim()}>
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(opt.value)}
            className={`v1-seg-btn ${active ? 'v1-seg-btn-on' : ''}`.trim()}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export function V1Card({
  title,
  subtitle,
  badge,
  actions,
  children,
  className = '',
  style,
}: {
  title?: ReactNode;
  subtitle?: ReactNode;
  badge?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
}) {
  const hasHeader = title != null || subtitle != null || badge != null || actions != null;
  return (
    <section className={`v1-card ${className}`.trim()} style={style}>
      {hasHeader && (
        <div className="v1-card-header">
          <div className="v1-card-title-group">
            {title != null && <h2 className="v1-card-title">{title}</h2>}
            {badge}
            {subtitle != null && <span className="v1-card-subtitle">{subtitle}</span>}
          </div>
          {actions != null && <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export function V1Kpi({
  label,
  value,
  detail,
  className = '',
}: {
  label: string;
  value: ReactNode;
  detail?: ReactNode;
  className?: string;
}) {
  return (
    <div className={`v1-kpi ${className}`.trim()}>
      <div className="v1-kpi-label">{label}</div>
      <div className="v1-kpi-value">{value}</div>
      {detail != null && <div className="v1-kpi-detail">{detail}</div>}
    </div>
  );
}

export function V1Notice({
  tone = 'info',
  children,
  className = '',
  role,
}: {
  tone?: V1NoticeTone;
  children: ReactNode;
  className?: string;
  role?: string;
}) {
  return (
    <div role={role} className={`v1-notice v1-notice-${tone} ${className}`.trim()}>
      {children}
    </div>
  );
}

export function V1EmptyState({
  title,
  description,
  actions,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="v1-empty">
      <div className="v1-empty-title">{title}</div>
      {description && <div>{description}</div>}
      {actions && <div className="v1-empty-actions">{actions}</div>}
    </div>
  );
}

export function V1AppHeader({
  title,
  subtitle,
  actions,
  backHref = '/hub',
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  backHref?: string;
}) {
  return (
    <header className="v1-app-header" data-testid="v1-app-header">
      <Link href={backHref} className="v1-back-link">&larr; Desktop</Link>
      <h1 className="v1-page-title">{title}</h1>
      {subtitle && <span className="v1-app-subtitle">{subtitle}</span>}
      {actions && <div className="v1-app-header-actions">{actions}</div>}
    </header>
  );
}

export function V1Switch({
  checked,
  onChange,
  ariaLabel,
  disabled = false,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`v1-switch ${checked ? 'v1-switch-on' : ''}`.trim()}
    />
  );
}

/**
 * In-page confirmation for destructive actions (Delete, Revoke, Roll back, Remove).
 * First click reveals an inline Confirm / Cancel prompt; nothing runs until confirmed.
 */
export function V1ConfirmButton({
  label,
  confirmPrompt = 'Are you sure?',
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  onConfirm,
  disabled = false,
  size = 'sm',
  variant = 'destructive',
}: {
  label: string;
  confirmPrompt?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  onConfirm: () => void | Promise<void>;
  disabled?: boolean;
  size?: 'default' | 'sm';
  variant?: V1ButtonVariant;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!confirming) {
    return (
      <V1Button
        variant={variant}
        size={size}
        disabled={disabled}
        onClick={() => setConfirming(true)}
      >
        {label}
      </V1Button>
    );
  }

  const run = async () => {
    setBusy(true);
    try {
      await onConfirm();
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  return (
    <span className="v1-confirm-inline" role="group" aria-label={confirmPrompt}>
      <span>{confirmPrompt}</span>
      <V1Button variant="destructive" size="sm" disabled={busy} onClick={() => void run()}>
        {busy ? 'Working…' : confirmLabel}
      </V1Button>
      <V1Button variant="secondary" size="sm" disabled={busy} onClick={() => setConfirming(false)}>
        {cancelLabel}
      </V1Button>
    </span>
  );
}
