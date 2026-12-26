/**
 * Feature flag for the Allerac One V1 admin UI (desktop, taskbar on every
 * admin page). Off unless ALLERAC_V1_UI_ENABLED is exactly "true", so the
 * current UI stays the default.
 */
export function isV1UiEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ALLERAC_V1_UI_ENABLED === 'true';
}

/**
 * Feature flag for the V1.1 semi-automatic New unit app (/new-unit).
 * Off unless ALLERAC_V1_NEW_UNIT_ENABLED is exactly "true".
 */
export function isV1NewUnitEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ALLERAC_V1_NEW_UNIT_ENABLED === 'true';
}
