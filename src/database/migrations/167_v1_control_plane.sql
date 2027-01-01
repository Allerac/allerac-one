-- Migration 167: V1 control-plane audit log (decision D2).
-- Records management calls made with a control-plane principal key: the
-- principal, the key, the signed-in admin on main when the caller names one,
-- the scope, and the outcome. Additive only; nothing existing changes.
-- Used only when ALLERAC_V1_CONTROL_PLANE_ENABLED=true.

CREATE TABLE IF NOT EXISTS control_plane_audit_log (
  id BIGSERIAL PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  principal_id UUID REFERENCES service_principals(id) ON DELETE SET NULL,
  key_id UUID REFERENCES control_api_keys(id) ON DELETE SET NULL,
  admin_ref TEXT,
  scope TEXT NOT NULL,
  operation TEXT NOT NULL,
  target TEXT,
  outcome VARCHAR(16) NOT NULL CHECK (outcome IN ('ok', 'denied', 'error')),
  http_status INTEGER,
  request_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_control_plane_audit_principal_at
  ON control_plane_audit_log(principal_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_control_plane_audit_at
  ON control_plane_audit_log(at DESC);
