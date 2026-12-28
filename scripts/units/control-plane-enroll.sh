#!/usr/bin/env bash
# Enroll, rotate, or revoke a Unit on the Allerac One Control Plane Bridge (V2.1).
#
# Security guarantees:
# - Tokens (32 random bytes, base64url) are generated inside Python via
#   secrets.token_urlsafe(32), NEVER passed in argv, and NEVER printed to
#   stdout or stderr.
# - Written with umask 077 via temp file + atomic os.replace() (mv), compatible
#   with :ro keyring directory mounts and uid/gid 1001 (nextjs container user).
# - Private Units (ALLERAC_UNIT_MODE=private or --private) receive ONLY a read
#   token (zero write token issued). Any unrecognized mode value fails closed
#   as private.
# - Does NOT modify any existing docker-compose*.yml files in the repository.

set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  control-plane-enroll.sh enroll <unit> [options]
  control-plane-enroll.sh rotate <unit> [options]
  control-plane-enroll.sh revoke <unit> [options]
  control-plane-enroll.sh status <unit> [options]

Options:
  --private                  Force Private Unit mode (read-only token only)
  --public                   Force Public Unit mode (separate read + write tokens)
  --unit-env <path>          Read ALLERAC_UNIT_MODE from this .env (no source/eval)
  --main-keyring-dir <dir>   Control Plane keyring dir (default: ~/allerac-units/control-plane/main)
  --unit-keyring-dir <dir>   Unit keyring dir (default: ~/allerac-units/control-plane/<unit>)
  --host <hostname>          Override bridge container host (default: <unit>-app)
  --port <port>              Override bridge port (default: 8090)
  --no-chown                 Skip chown/chgrp 1001 attempt (useful for local tests)
  -h, --help                 Show this help message
EOF
}

if [[ $# -lt 2 ]]; then
  if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
    usage
    exit 0
  fi
  usage >&2
  exit 1
fi

ACTION="$1"
UNIT="$2"
shift 2

if ! [[ "$ACTION" =~ ^(enroll|rotate|revoke|status)$ ]]; then
  echo "Error: unknown action '$ACTION'. Expected enroll, rotate, revoke, or status." >&2
  exit 1
fi

if ! [[ "$UNIT" =~ ^[a-z0-9][a-z0-9_-]{0,62}$ ]]; then
  echo "Error: invalid unit name '$UNIT'. Must match ^[a-z0-9][a-z0-9_-]{0,62}$." >&2
  exit 1
fi

MODE_OVERRIDE=""
UNIT_ENV_FILE=""
BASE_DIR="${ALLERAC_UNITS_BASE_DIR:-$HOME/allerac-units}"
MAIN_KEYRING_DIR="$BASE_DIR/control-plane/main"
UNIT_KEYRING_DIR="$BASE_DIR/control-plane/$UNIT"
BRIDGE_HOST="${UNIT}-app"
BRIDGE_PORT="8090"
DO_CHOWN="true"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --private)
      MODE_OVERRIDE="private"
      shift
      ;;
    --public)
      MODE_OVERRIDE="public"
      shift
      ;;
    --unit-env)
      UNIT_ENV_FILE="${2:-}"
      shift 2
      ;;
    --main-keyring-dir)
      MAIN_KEYRING_DIR="${2:-}"
      shift 2
      ;;
    --unit-keyring-dir)
      UNIT_KEYRING_DIR="${2:-}"
      shift 2
      ;;
    --host)
      BRIDGE_HOST="${2:-}"
      shift 2
      ;;
    --port)
      BRIDGE_PORT="${2:-}"
      shift 2
      ;;
    --no-chown)
      DO_CHOWN="false"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown option '$1'." >&2
      exit 1
      ;;
  esac
done

if ! [[ "$BRIDGE_HOST" =~ ^[a-z0-9][a-z0-9.-]{0,126}$ ]]; then
  echo "Error: invalid bridge host '$BRIDGE_HOST'." >&2
  exit 1
fi

if ! [[ "$BRIDGE_PORT" =~ ^[0-9]+$ ]] || (( BRIDGE_PORT < 1 || BRIDGE_PORT > 65535 )); then
  echo "Error: invalid bridge port '$BRIDGE_PORT'." >&2
  exit 1
fi

# Safely parse ALLERAC_UNIT_MODE from .env without source/eval.
detect_unit_mode() {
  if [[ -n "$MODE_OVERRIDE" ]]; then
    echo "$MODE_OVERRIDE"
    return
  fi
  local env_path="$UNIT_ENV_FILE"
  if [[ -z "$env_path" && -f "$BASE_DIR/$UNIT/.env" ]]; then
    env_path="$BASE_DIR/$UNIT/.env"
  fi
  if [[ -z "$env_path" || ! -f "$env_path" ]]; then
    echo "public"
    return
  fi
  local raw
  raw="$(grep -E '^[[:space:]]*ALLERAC_UNIT_MODE=' "$env_path" | tail -n 1 | cut -d'=' -f2- | tr -d '\r' | sed -E 's/^[[:space:]]*["'"'"']?//; s/["'"'"']?[[:space:]]*$//')"
  if [[ -z "$raw" || "$raw" == "public" ]]; then
    echo "public"
  else
    # Fail closed: "private" or any typo/unknown value is treated as private (read-only).
    echo "private"
  fi
}

UNIT_MODE="$(detect_unit_mode)"

umask 077
mkdir -p "$MAIN_KEYRING_DIR" "$UNIT_KEYRING_DIR"

export CP_ACTION="$ACTION"
export CP_UNIT="$UNIT"
export CP_MODE="$UNIT_MODE"
export CP_MAIN_DIR="$MAIN_KEYRING_DIR"
export CP_UNIT_DIR="$UNIT_KEYRING_DIR"
export CP_HOST="$BRIDGE_HOST"
export CP_PORT="$BRIDGE_PORT"

python3 - <<'PY'
import hashlib
import json
import os
import secrets
import sys
import tempfile

os.umask(0o077)

action = os.environ["CP_ACTION"]
unit = os.environ["CP_UNIT"]
mode = os.environ["CP_MODE"]
main_dir = os.environ["CP_MAIN_DIR"]
unit_dir = os.environ["CP_UNIT_DIR"]
host = os.environ["CP_HOST"]
port = int(os.environ["CP_PORT"])

main_file = os.path.join(main_dir, "control-plane-tokens.json")
unit_file = os.path.join(unit_dir, "unit-bridge-hashes.json")

def sha256_hex(val: str) -> str:
    return hashlib.sha256(val.encode("utf-8")).hexdigest()

def read_json(path: str, default: dict) -> dict:
    if not os.path.exists(path):
        return default
    with open(path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    return data if isinstance(data, dict) else default

def atomic_write_json(path: str, data: dict) -> None:
    parent = os.path.dirname(path)
    fd, tmp_path = tempfile.mkstemp(prefix=".cp-tmp-", dir=parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2, sort_keys=True)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, path)
    except Exception:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
        raise

if action == "status":
    main_data = read_json(main_file, {"schemaVersion": 1, "units": {}})
    entry = (main_data.get("units") or {}).get(unit)
    unit_data = read_json(unit_file, {})
    has_read = bool(entry and entry.get("read"))
    has_write = bool(entry and entry.get("write"))
    unit_read_count = len(unit_data.get("read") or []) if isinstance(unit_data.get("read"), list) else 0
    unit_write_count = len(unit_data.get("write") or []) if isinstance(unit_data.get("write"), list) else 0
    print(f"Unit: {unit}")
    print(f"Detected mode: {mode}")
    print(f"Main keyring enrolled: read={has_read}, write={has_write}")
    print(f"Unit keyring hashes: read={unit_read_count}, write={unit_write_count}")
    sys.exit(0)

if action == "revoke":
    main_data = read_json(main_file, {"schemaVersion": 1, "units": {}})
    units_map = main_data.get("units")
    if isinstance(units_map, dict) and unit in units_map:
        del units_map[unit]
        atomic_write_json(main_file, {"schemaVersion": 1, "units": units_map})
    if os.path.exists(unit_file):
        os.unlink(unit_file)
    print(f"Revoked Control Plane Bridge credentials for unit '{unit}'.")
    sys.exit(0)

# enroll or rotate
read_token = secrets.token_urlsafe(32)
write_token = None if mode == "private" else secrets.token_urlsafe(32)

main_data = read_json(main_file, {"schemaVersion": 1, "units": {}})
units_map = main_data.get("units")
if not isinstance(units_map, dict):
    units_map = {}

entry = {
    "read": read_token,
    "host": host,
    "port": port,
}
if write_token is not None:
    entry["write"] = write_token

units_map[unit] = entry
atomic_write_json(main_file, {"schemaVersion": 1, "units": units_map})

unit_payload = {
    "schemaVersion": 1,
    "unit": unit,
    "read": [sha256_hex(read_token)],
    "write": [] if write_token is None else [sha256_hex(write_token)],
}
atomic_write_json(unit_file, unit_payload)

scopes = "read-only (Private Unit)" if write_token is None else "read + write (Public Unit)"
print(f"Successfully ran '{action}' for unit '{unit}' [{scopes}].")
print(f"Main keyring updated: {main_file}")
print(f"Unit hashes updated:  {unit_file}")
PY

if [[ "$DO_CHOWN" == "true" && ( "$ACTION" == "enroll" || "$ACTION" == "rotate" || "$ACTION" == "revoke" ) ]]; then
  # Only touch paths that exist: revoke deletes the Unit hashes file.
  OWN_PATHS=()
  for p in "$MAIN_KEYRING_DIR" "$MAIN_KEYRING_DIR/control-plane-tokens.json" "$UNIT_KEYRING_DIR" "$UNIT_KEYRING_DIR/unit-bridge-hashes.json"; do
    [[ -e "$p" ]] && OWN_PATHS+=("$p")
  done
  OWN_FILES=()
  for p in "$MAIN_KEYRING_DIR/control-plane-tokens.json" "$UNIT_KEYRING_DIR/unit-bridge-hashes.json"; do
    [[ -e "$p" ]] && OWN_FILES+=("$p")
  done
  if [[ ${#OWN_PATHS[@]} -gt 0 ]] && chown 1001:1001 "${OWN_PATHS[@]}" 2>/dev/null; then
    chmod 0750 "$MAIN_KEYRING_DIR" "$UNIT_KEYRING_DIR"
    [[ ${#OWN_FILES[@]} -gt 0 ]] && chmod 0640 "${OWN_FILES[@]}"
  elif [[ ${#OWN_PATHS[@]} -gt 0 ]] && chgrp 1001 "${OWN_PATHS[@]}" 2>/dev/null; then
    chmod 0750 "$MAIN_KEYRING_DIR" "$UNIT_KEYRING_DIR"
    [[ ${#OWN_FILES[@]} -gt 0 ]] && chmod 0640 "${OWN_FILES[@]}"
  else
    echo ""
    echo "Note: Container 'app' runs as uid/gid 1001 (nextjs). Run as root to grant read access:"
    echo "  sudo chown -R 1001:1001 '$MAIN_KEYRING_DIR' '$UNIT_KEYRING_DIR'"
    echo "  sudo chmod 0750 '$MAIN_KEYRING_DIR' '$UNIT_KEYRING_DIR'"
    echo "  sudo chmod 0640 '$MAIN_KEYRING_DIR/control-plane-tokens.json' '$UNIT_KEYRING_DIR/unit-bridge-hashes.json'"
  fi
fi

if [[ "$ACTION" == "enroll" || "$ACTION" == "rotate" ]]; then
  cat <<EOF

Next operator steps (no secrets printed):
1. Create the dedicated internal Docker network (if not already present):
     docker network create --internal allerac-cp-${UNIT}

2. Mount the keyring directories read-only (:ro) into each container via an external Compose override:
   - On main (one.allerac.ai) app service:
       volumes:
         - ${MAIN_KEYRING_DIR}:/app/control-plane:ro
       networks:
         - allerac-cp-${UNIT}
   - On Unit '${UNIT}' app service:
       volumes:
         - ${UNIT_KEYRING_DIR}:/app/control-plane:ro
       networks:
         - allerac-cp-${UNIT}

3. Enable the bridge flag in both .env files and recreate the app containers:
     ALLERAC_CONTROL_PLANE_BRIDGE_ENABLED=true
     ALLERAC_CONTROL_PLANE_BRIDGE_PORT=${BRIDGE_PORT}
EOF
fi
