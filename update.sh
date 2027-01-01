#!/bin/bash
#
# Allerac One - Update Script
# ===========================
# Pulls latest changes, rebuilds, and restarts services.
# Works for both Local Hardware Line and Cloud Services Line.
#
# Usage:
#   ./update.sh                     # auto-detects product line
#   ALLERAC_PRODUCT_LINE=local ./update.sh
#   ALLERAC_PRODUCT_LINE=cloud ./update.sh
#   DEPLOY_BRANCH=main ./update.sh   # the default; a Unit worktree deploys its unit/<name>

set -eo pipefail
trap 'echo "Update failed at line $LINENO: $BASH_COMMAND"' ERR

# ============================================
# Colors
# ============================================
GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

PREVIOUS_COMMIT=""
PREVIOUS_BRANCH=""
PRE_UPDATE_BACKUP=""
MIGRATIONS_STARTED=false
BACKUP_PATH_FILE=""
# Update history (scripts/lib/update-history.sh): set once the update starts.
UPDATE_STARTED_AT=""
UPDATE_FAILED_STAGE=""
UPDATE_RECORDED=false

cleanup_update_state() {
    [ -z "$BACKUP_PATH_FILE" ] || rm -f "$BACKUP_PATH_FILE"
}

# Records this update in the system_updates table. Best effort: without a
# running database or the table (an update that fails before migration 162
# ran) it records nothing and returns 1.
record_update() {
    local status="$1" stage="${2:-}" to_commit
    to_commit="$(git rev-parse HEAD 2>/dev/null || true)"
    allerac_update_history_sql | docker compose $COMPOSE_ARGS $COMPOSE_FLAGS exec -T \
        -e UH_STARTED="$UPDATE_STARTED_AT" -e UH_FROM="$PREVIOUS_COMMIT" -e UH_TO="$to_commit" \
        -e UH_STATUS="$status" -e UH_STAGE="$stage" -e UH_RELEASE="${RELEASE_VERSION:-}" \
        -e UH_BACKUP="${PRE_UPDATE_BACKUP##*/}" -e UH_TRIGGER="$(allerac_update_trigger)" \
        -e UH_CHANGES="$(allerac_update_changes "$PREVIOUS_COMMIT" "$to_commit")" \
        db sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
            -v started="$UH_STARTED" -v from_commit="$UH_FROM" -v to_commit="$UH_TO" -v status="$UH_STATUS" \
            -v stage="$UH_STAGE" -v release="$UH_RELEASE" -v backup="$UH_BACKUP" -v trigger="$UH_TRIGGER" \
            -v changes="$UH_CHANGES"' >/dev/null 2>&1 \
        || return 1
    UPDATE_RECORDED=true
}

# On any exit after the update started: a failure not yet recorded is
# recorded with the phase fail_update named (or "unexpected").
finish_update() {
    local rc="$1"
    if [ "$rc" -ne 0 ] && [ -n "$UPDATE_STARTED_AT" ] && [ "$UPDATE_RECORDED" != true ]; then
        # Claim the record before writing it, so a second run of this handler
        # in the same update cannot insert the failure again.
        UPDATE_RECORDED=true
        record_update failed "${UPDATE_FAILED_STAGE:-unexpected}" || true
    fi
    cleanup_update_state
}
trap 'finish_update $?' EXIT

print_rollback_instructions() {
    local phase="$1"

    echo ""
    echo -e "${YELLOW}Rollback instructions (${phase}):${NC}"
    echo "  1. Inspect the failure:"
    echo "     docker compose $COMPOSE_ARGS logs --tail=200 app migrations"

    if [ "$MIGRATIONS_STARTED" = true ] && [ -n "$PRE_UPDATE_BACKUP" ]; then
        echo "  2. If the database must return to its pre-update state:"
        printf '     INSTALL_DIR=%q bash ./allerac.sh restore %q\n' "$(pwd)" "$PRE_UPDATE_BACKUP"
    else
        echo "  2. The database was not migrated; no database restore is required."
    fi

    if [ -n "$PREVIOUS_COMMIT" ]; then
        echo "  3. Restore the previous application revision:"
        printf '     git checkout --detach %q\n' "$PREVIOUS_COMMIT"
        echo "     docker compose $COMPOSE_ARGS build"
        echo "     docker compose $COMPOSE_ARGS up -d"
        if [ -n "$PREVIOUS_BRANCH" ]; then
            echo "  4. After resolving the update, return to the tracked branch:"
            printf '     git checkout %q\n' "$PREVIOUS_BRANCH"
        fi
    fi

    if [ -n "$PRE_UPDATE_BACKUP" ]; then
        echo "  Pre-update backup: $PRE_UPDATE_BACKUP"
    fi
    echo ""
}

fail_update() {
    local phase="$1"
    local message="$2"
    UPDATE_FAILED_STAGE="$phase"
    echo -e "${RED}${message}${NC}"
    print_rollback_instructions "$phase"
    exit 1
}

# ============================================
# Product line detection
# ============================================
# ALLERAC_PRODUCT_LINE is injected by docker-compose into the container env.
# When run directly on the host, it auto-detects from running containers.
detect_product_line() {
    if [ -n "$ALLERAC_PRODUCT_LINE" ]; then
        PRODUCT_LINE="$ALLERAC_PRODUCT_LINE"
    elif docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "${UNIT}-tunnel"; then
        PRODUCT_LINE="cloud"
    else
        PRODUCT_LINE="local"
    fi

    COMPOSE_FILE="docker-compose.yml"
    COMPOSE_FLAGS=""
}
COMPOSE_FILE="docker-compose.yml"

# --------------------------------------------
# Allerac Unit (see docs/operations/multi-unit.md)
# --------------------------------------------
# With nothing set this is the historic single-Unit install: env file .env,
# containers allerac-*, volumes allerac_*. To manage another Unit on the same
# host point ALLERAC_ENV_FILE at its env file (ALLERAC_ENV_FILE=.env.<unit>).
ALLERAC_ENV_FILE="${ALLERAC_ENV_FILE:-.env}"
case "$ALLERAC_ENV_FILE" in
    /*) UNIT_ENV_PATH="$ALLERAC_ENV_FILE" ;;
    *)  UNIT_ENV_PATH="$(pwd)/$ALLERAC_ENV_FILE" ;;
esac
unit_env_value() {
    { grep -E "^$1=" "$UNIT_ENV_PATH" 2>/dev/null || true; } | tail -n 1 | cut -d= -f2- \
        | sed -e 's/^["'\'']//' -e 's/["'\'']$//'
}
UNIT="${ALLERAC_UNIT:-$(unit_env_value ALLERAC_UNIT)}"
UNIT="${UNIT:-allerac}"
# A Unit worktree pins its own branch (DEPLOY_BRANCH=unit/<name> in its env file);
# the calling shell still wins.
DEPLOY_BRANCH="${DEPLOY_BRANCH:-$(unit_env_value DEPLOY_BRANCH)}"
_current_branch="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
case "$_current_branch" in
    unit/*)
        if [ "${DEPLOY_BRANCH:-main}" != "$_current_branch" ]; then
            echo "This checkout is on Unit branch $_current_branch but DEPLOY_BRANCH is '${DEPLOY_BRANCH:-main}'." >&2
            echo "Refusing to merge another branch into a Unit branch; set DEPLOY_BRANCH=$_current_branch in its env file." >&2
            exit 1
        fi ;;
esac
if ! [[ "$UNIT" =~ ^[a-z0-9][a-z0-9_-]*$ ]]; then
    echo "Invalid ALLERAC_UNIT '$UNIT' (lowercase letters, digits, '-' and '_' only)." >&2
    exit 1
fi
# Compose files: the Unit's COMPOSE_FILE (e.g. docker-compose.yml:docker-compose.public.yml)
# or the default file. A non-default env file is passed explicitly.
COMPOSE_ARGS="-f $COMPOSE_FILE"
UNIT_COMPOSE_FILES="$(unit_env_value COMPOSE_FILE)"
if [ -n "$UNIT_COMPOSE_FILES" ]; then
    COMPOSE_ARGS=""
    IFS=':' read -ra _unit_compose_files <<< "$UNIT_COMPOSE_FILES"
    for _unit_compose_file in "${_unit_compose_files[@]}"; do
        COMPOSE_ARGS="$COMPOSE_ARGS -f $_unit_compose_file"
    done
fi
[ "$ALLERAC_ENV_FILE" = ".env" ] || COMPOSE_ARGS="$COMPOSE_ARGS --env-file $UNIT_ENV_PATH"
# COMPOSE_PROFILES set in the calling shell is explicit and always wins.
if [ -n "${COMPOSE_PROFILES+x}" ]; then SHELL_COMPOSE_PROFILES_SET=1; else SHELL_COMPOSE_PROFILES_SET=0; fi
# Step 8 passes COMPOSE_PROFILES explicitly. For a non-default Unit take it from
# that Unit's env file when the shell does not set it. (The primary Unit keeps
# the historic behaviour: only the shell value is used there.)
if [ "$ALLERAC_ENV_FILE" != ".env" ] && [ -z "${COMPOSE_PROFILES+x}" ]; then
    COMPOSE_PROFILES="$(unit_env_value COMPOSE_PROFILES)"
fi
# Module services (e.g. health-worker): derive their Compose profiles from
# ALLERAC_PROFILE / ALLERAC_MODULES and merge them with the Unit's profiles.
# shellcheck source=scripts/lib/compose-profiles.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/scripts/lib/compose-profiles.sh"
if [ "$SHELL_COMPOSE_PROFILES_SET" != "1" ]; then
    COMPOSE_PROFILES="$(allerac_effective_compose_profiles 0 "" \
        "${COMPOSE_PROFILES:-$(unit_env_value COMPOSE_PROFILES)}" \
        "${ALLERAC_PROFILE-$(unit_env_value ALLERAC_PROFILE)}" \
        "${ALLERAC_MODULES-$(unit_env_value ALLERAC_MODULES)}")"
    export COMPOSE_PROFILES
fi
# shellcheck source=scripts/lib/update-history.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/scripts/lib/update-history.sh"

compose_profiles_without() {
    local remove_profile="$1"
    local source_profiles="${COMPOSE_PROFILES:-}"
    local result=""
    local profile

    IFS=',' read -ra profiles <<< "$source_profiles"
    for profile in "${profiles[@]}"; do
        [ -z "$profile" ] && continue
        [ "$profile" = "$remove_profile" ] && continue
        if [ -z "$result" ]; then
            result="$profile"
        else
            result="${result},${profile}"
        fi
    done

    printf '%s' "$result"
}

# Only the given services that are active for this Unit (a lean Unit using
# docker-compose.public.yml has no executor, so it is not rebuilt).
active_services() {
    local active svc result=""
    active="$(docker compose $COMPOSE_ARGS $COMPOSE_FLAGS config --services 2>/dev/null || true)"
    for svc in "$@"; do
        if [ -z "$active" ] || printf '%s\n' "$active" | grep -qx "$svc"; then
            result="$result $svc"
        fi
    done
    printf '%s' "${result# }"
}

# ============================================
# Verify running containers (product-line aware)
# ============================================
verify_deployment() {
    echo ""
    echo -e "${YELLOW}Verifying deployment services...${NC}"

    local app_status
    app_status="$(docker inspect ${UNIT}-app \
        --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' \
        2>/dev/null || echo "missing")"
    if [ "$app_status" = "healthy" ]; then
        echo -e "${GREEN}✓ App is healthy${NC}"
    else
        fail_update "health verification" "App health verification failed (status: $app_status)."
    fi

    if [ "$PRODUCT_LINE" = "cloud" ]; then
        # Cloud-specific services
        docker ps --format '{{.Names}}' | grep -qx "${UNIT}-tunnel"   && echo -e "${GREEN}✓ Cloudflare tunnel is running${NC}" || echo -e "${YELLOW}⚠ Tunnel is not running${NC}"
        docker ps --format '{{.Names}}' | grep -qx "${UNIT}-telegram" && echo -e "${GREEN}✓ Telegram bot is running${NC}"   || echo -e "${YELLOW}⚠ Telegram bot is not running${NC}"
        docker ps --format '{{.Names}}' | grep -q "grafana"          && echo -e "${GREEN}✓ Grafana is running${NC}"        || echo -e "${YELLOW}⚠ Grafana is not running${NC}"
        docker ps --format '{{.Names}}' | grep -q "loki"             && echo -e "${GREEN}✓ Loki is running${NC}"           || echo -e "${YELLOW}⚠ Loki is not running${NC}"
        docker ps --format '{{.Names}}' | grep -qx "${UNIT}-notifier" && echo -e "${GREEN}✓ Notifier is running${NC}"       || echo -e "${YELLOW}⚠ Notifier is not running${NC}"
        docker ps --format '{{.Names}}' | grep -qx "${UNIT}-ollama"   && echo -e "${GREEN}✓ Ollama is running${NC}"         || true
    else
        # Local-specific services (only check if they were running before)
        docker ps --format '{{.Names}}' | grep -qx "${UNIT}-ollama"        && echo -e "${GREEN}✓ Ollama is running${NC}"         || true
        docker ps --format '{{.Names}}' | grep -qx "${UNIT}-health-worker" && echo -e "${GREEN}✓ Health worker is running${NC}"  || echo -e "${YELLOW}⚠ Health worker is not running${NC}"
        docker ps --format '{{.Names}}' | grep -qx "${UNIT}-notifier"      && echo -e "${GREEN}✓ Notifier is running${NC}"       || true
        docker ps --format '{{.Names}}' | grep -qx "${UNIT}-grafana"       && echo -e "${GREEN}✓ Grafana is running${NC}"        || true
    fi
}

# ============================================
# Main
# ============================================
detect_product_line

echo -e "${BLUE}╔════════════════════════════════════╗${NC}"
echo -e "${BLUE}║   Allerac One — Update             ║${NC}"
echo -e "${BLUE}╚════════════════════════════════════╝${NC}"
echo ""
echo -e "  Product line: ${YELLOW}${PRODUCT_LINE}${NC}"
echo -e "  Compose file: ${YELLOW}${COMPOSE_FILE}${NC}"
echo -e "  Deploy branch: ${YELLOW}${DEPLOY_BRANCH:-main}${NC}"
echo ""

# Check we're in the project directory
if [ ! -f "$COMPOSE_FILE" ]; then
    echo -e "${RED}Error: $COMPOSE_FILE not found${NC}"
    echo "Run this script from the allerac-one directory."
    exit 1
fi

PREVIOUS_COMMIT="$(git rev-parse HEAD)"
PREVIOUS_BRANCH="$(git symbolic-ref --quiet --short HEAD || true)"
# From here on, any exit is recorded in the update history (finish_update).
UPDATE_STARTED_AT="$(date +%s)"

# Step 0: Local hostname + HTTPS certs (idempotent)
# Only for local HTTPS through Caddy (https://allerac.home). Nothing here is
# needed for the app itself, so a missing piece that cannot be fixed without
# sudo never stops the update: it prints a warning with the commands to run as
# a user with sudo, and the update continues.
# When the /etc/hosts entries and the certificates already exist, nothing is
# changed and sudo is not used at all.

# True when <hosts file> maps <name> (a whole name, not a comment).
hosts_has_name() {
    awk -v n="$2" '
        /^[[:space:]]*#/ { next }
        { sub(/#.*/, "")
          for (i = 2; i <= NF; i++) if (tolower($i) == n) found = 1 }
        END { exit found ? 0 : 1 }' "$1" 2>/dev/null
}

# True when this user is root or can run sudo without a password prompt.
can_sudo_noninteractive() {
    [ "$(id -u)" -eq 0 ] && return 0
    command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1
}

run_as_root() {
    if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo -n "$@"; fi
}

setup_local_hostname() {
    local hosts_file="${ALLERAC_HOSTS_FILE:-/etc/hosts}"
    local cert_dir="$(pwd)/infra/caddy/certs"
    local domains=(allerac.home allerac.grafana allerac.portainer)
    local missing_hosts=() missing_certs=() d sudo_ok=false

    for d in "${domains[@]}"; do
        hosts_has_name "$hosts_file" "$d" || missing_hosts+=("$d")
    done
    for d in "${domains[@]}"; do
        if [ ! -s "$cert_dir/${d}.pem" ] || [ ! -s "$cert_dir/${d}-key.pem" ]; then
            missing_certs+=("$d")
        fi
    done

    if [ "${#missing_hosts[@]}" -eq 0 ] && [ "${#missing_certs[@]}" -eq 0 ]; then
        echo "  Local hostname entries and HTTPS certificates already in place; nothing to change."
        return 0
    fi

    can_sudo_noninteractive && sudo_ok=true

    # /etc/hosts entries
    if [ "${#missing_hosts[@]}" -gt 0 ]; then
        if [ "$sudo_ok" = true ]; then
            for d in "${missing_hosts[@]}"; do
                echo "  Adding $d to $hosts_file..."
                echo "127.0.0.1 $d" | run_as_root tee -a "$hosts_file" > /dev/null \
                    || echo -e "${YELLOW}  ⚠ Could not add $d to $hosts_file.${NC}"
            done
        else
            echo -e "${YELLOW}  ⚠ $hosts_file has no entry for: ${missing_hosts[*]}${NC}"
            echo -e "${YELLOW}    This user cannot use sudo without a password. To add them, run as a user with sudo:${NC}"
            for d in "${missing_hosts[@]}"; do
                echo "      echo '127.0.0.1 $d' | sudo tee -a $hosts_file"
            done
        fi
    fi

    # HTTPS certificates (only the missing ones)
    if [ "${#missing_certs[@]}" -gt 0 ]; then
        if ! command -v mkcert >/dev/null 2>&1; then
            echo -e "${YELLOW}  ⚠ mkcert is not installed; HTTPS certificates not generated for: ${missing_certs[*]}${NC}"
            if [ "$sudo_ok" = true ] && [ -f /etc/debian_version ]; then
                echo "  Installing mkcert..."
                run_as_root apt-get install -y -q mkcert libnss3-tools \
                    || echo -e "${YELLOW}  ⚠ Could not install mkcert.${NC}"
            else
                echo -e "${YELLOW}    Install it as a user with sudo: sudo apt-get install -y mkcert libnss3-tools${NC}"
            fi
        fi
        if command -v mkcert >/dev/null 2>&1; then
            # Trust the local CA in the system and browser stores. mkcert may
            # call sudo itself, so only do it when sudo works without a prompt.
            if [ "$sudo_ok" = true ]; then
                mkcert -install || echo -e "${YELLOW}  ⚠ mkcert -install failed; browsers may not trust the local certificates.${NC}"
            else
                echo -e "${YELLOW}  ⚠ Skipping mkcert -install (it needs sudo). To trust the local CA, run as a user with sudo: mkcert -install${NC}"
            fi
            mkdir -p "$cert_dir"
            local generated=false
            for d in "${missing_certs[@]}"; do
                if mkcert \
                    -cert-file "$cert_dir/${d}.pem" \
                    -key-file  "$cert_dir/${d}-key.pem" \
                    "$d" >/dev/null 2>&1; then
                    generated=true
                else
                    echo -e "${YELLOW}  ⚠ Could not generate the HTTPS certificate for $d.${NC}"
                fi
            done
            [ "$generated" = true ] && echo -e "${GREEN}✓ HTTPS certificates generated${NC}"
        fi
    fi

    local incomplete=false
    for d in "${domains[@]}"; do
        hosts_has_name "$hosts_file" "$d" || incomplete=true
        if [ ! -s "$cert_dir/${d}.pem" ] || [ ! -s "$cert_dir/${d}-key.pem" ]; then incomplete=true; fi
    done
    if [ "$incomplete" = true ]; then
        echo -e "${YELLOW}  Local hostname setup is incomplete, but it is only needed for local HTTPS (https://allerac.home).${NC}"
        echo -e "${YELLOW}  The update continues.${NC}"
    fi
    return 0
}

if [ "$PRODUCT_LINE" = "local" ] && [ "$UNIT" != "allerac" ]; then
    echo -e "${YELLOW}[0/9]${NC} Skipping local hostname setup (allerac.home belongs to the primary Unit)."
    echo ""
elif [ "$PRODUCT_LINE" = "local" ]; then
    echo -e "${YELLOW}[0/9]${NC} Configuring local hostname (allerac.home)..."
    UPDATE_FAILED_STAGE="local hostname setup"
    # Never abort the update here (see setup_local_hostname).
    setup_local_hostname || echo -e "${YELLOW}  ⚠ Local hostname setup failed; continuing the update.${NC}"
    UPDATE_FAILED_STAGE=""
    echo -e "${GREEN}✓ Local hostname step finished${NC}"
    echo ""
fi

# Step 1: Back up the database before changing code or schema
echo -e "${YELLOW}[1/9]${NC} Creating pre-update database backup..."
DB_RUNNING_ID="$(docker compose $COMPOSE_ARGS $COMPOSE_FLAGS ps --status running -q db 2>/dev/null || true)"
if [ -z "$DB_RUNNING_ID" ]; then
    # First install (or the unit was never started): there is no database to
    # back up yet. Skip the backup and continue with build/up/migrations.
    echo -e "${YELLOW}⚠ Database service 'db' is not running (first install or unit never started).${NC}"
    echo "  Skipping pre-update backup; nothing to back up yet."
else
    BACKUP_PATH_FILE="$(mktemp)"
    ALLERAC_BACKUP_PATH_FILE="$BACKUP_PATH_FILE" INSTALL_DIR="$(pwd)" \
        ALLERAC_ENV_FILE="$ALLERAC_ENV_FILE" ALLERAC_UNIT="$UNIT" bash ./allerac.sh backup pre-update \
        || fail_update "pre-update backup" "Update aborted: a verified database backup could not be created."
    PRE_UPDATE_BACKUP="$(cat "$BACKUP_PATH_FILE")"
    [ -n "$PRE_UPDATE_BACKUP" ] \
        || fail_update "pre-update backup" "Update aborted: backup path was not recorded."
fi
echo ""

# Step 2: Pull latest changes
echo -e "${YELLOW}[2/9]${NC} Pulling latest changes from GitHub..."
git pull origin "${DEPLOY_BRANCH:-main}" || fail_update "source update" "Failed to pull changes."
echo -e "${GREEN}✓ Changes pulled${NC}"
echo ""

# Step 3: Generate build info
echo -e "${YELLOW}[3/9]${NC} Generating build information..."
export COMMIT_HASH=$(git rev-parse HEAD)
export BUILD_DATE=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
export RELEASE_VERSION=$(git tag --points-at HEAD --sort=-version:refname | head -n 1)
# No tag exactly on HEAD: describe it from the latest tag (v0.0.22-236-g4719299).
# "unreleased" only when the repository has no tags at all.
[ -n "$RELEASE_VERSION" ] || RELEASE_VERSION=$(git describe --tags 2>/dev/null || true)
[ -n "$RELEASE_VERSION" ] || RELEASE_VERSION="unreleased"
echo "   Commit: ${COMMIT_HASH:0:7}"
echo "   Date:   $BUILD_DATE"
echo "   Release: $RELEASE_VERSION"
echo -e "${GREEN}✓ Build info ready${NC}"
echo ""

# Step 4: Ensure named data volumes exist (safe to run on every update)
# These are declared as external in docker-compose.yml so they must exist before `up`.
echo -e "${YELLOW}[4/9]${NC} Ensuring data volumes exist..."
docker volume create ${UNIT}_db_data      > /dev/null 2>&1 || true
docker volume create ${UNIT}_ollama_data  > /dev/null 2>&1 || true
docker volume create ${UNIT}_backups_data > /dev/null 2>&1 || true
echo -e "${GREEN}✓ Volumes ready${NC}"
echo ""

# Executor hardening notice: HOST_WORKSPACE (host /home mounted read-write into
# the shell executor) is no longer used. Warn so nobody silently loses files.
if grep -q "^HOST_WORKSPACE=" "$UNIT_ENV_PATH" 2>/dev/null; then
    echo -e "${YELLOW}  Note: HOST_WORKSPACE in .env is no longer used. The AI shell now works in the${NC}"
    echo -e "${YELLOW}  Docker volume ${UNIT}_executor_workspace (or EXECUTOR_WORKSPACE). Existing${NC}"
    echo -e "${YELLOW}  projects under <HOST_WORKSPACE>/projects must be copied once — see${NC}"
    echo -e "${YELLOW}  infra/executor/README.md (\"Upgrading\").${NC}"
    echo ""
fi

# n8n keeps its credentials encrypted with N8N_ENCRYPTION_KEY. Compose cannot
# require it only when the automation profile is on, so check it here.
EFFECTIVE_PROFILES="${COMPOSE_PROFILES:-$(unit_env_value COMPOSE_PROFILES)}"
if [[ ",${EFFECTIVE_PROFILES}," == *",automation,"* ]] \
    && [ -z "${N8N_ENCRYPTION_KEY:-$(unit_env_value N8N_ENCRYPTION_KEY)}" ]; then
    fail_update "configuration check" "N8N_ENCRYPTION_KEY is required when the automation profile is enabled (generate one with: openssl rand -hex 32)."
fi

# The Unit terminal is for private Units only: refuse the terminal profile
# unless the Unit is explicitly marked UNIT_PUBLIC=false (and is not a lean
# Unit). See scripts/lib/unit-terminal-guard.sh.
# shellcheck source=scripts/lib/unit-terminal-guard.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/scripts/lib/unit-terminal-guard.sh"
if ! TERMINAL_GUARD_ERROR="$(allerac_terminal_profile_check "$EFFECTIVE_PROFILES" \
    "${UNIT_PUBLIC:-$(unit_env_value UNIT_PUBLIC)}" "$UNIT_COMPOSE_FILES")"; then
    fail_update "configuration check" "$TERMINAL_GUARD_ERROR"
fi

# The Unit terminal services refuse to start without a strong secret; both
# providers' secrets are required when the terminal profile is on.
if [[ ",${EFFECTIVE_PROFILES}," == *",terminal,"* ]]; then
    TERMINAL_CLAUDE_SECRET="${CLAUDE_TERMINAL_SECRET:-$(unit_env_value CLAUDE_TERMINAL_SECRET)}"
    TERMINAL_CODEX_SECRET="${CODEX_TERMINAL_SECRET:-$(unit_env_value CODEX_TERMINAL_SECRET)}"
    if [ "${#TERMINAL_CLAUDE_SECRET}" -lt 32 ] || [ "${#TERMINAL_CODEX_SECRET}" -lt 32 ]; then
        fail_update "configuration check" "CLAUDE_TERMINAL_SECRET and CODEX_TERMINAL_SECRET (>= 32 chars) are required when the terminal profile is enabled (generate each with: openssl rand -hex 32)."
    fi
    # Codex sandbox: workspace-write (default) | read-only | danger-full-access.
    TERMINAL_CODEX_SANDBOX="${CODEX_TERMINAL_SANDBOX:-$(unit_env_value CODEX_TERMINAL_SANDBOX)}"
    case "${TERMINAL_CODEX_SANDBOX:-workspace-write}" in
        workspace-write|read-only) ;;
        danger-full-access)
            echo -e "${YELLOW}  Note: CODEX_TERMINAL_SANDBOX=danger-full-access turns off the Codex sandbox; the${NC}"
            echo -e "${YELLOW}  terminal container is then the only boundary. Use it only if workspace-write${NC}"
            echo -e "${YELLOW}  cannot start (see infra/unit-terminal/README.md).${NC}"
            echo "" ;;
        *)
            fail_update "configuration check" "CODEX_TERMINAL_SANDBOX must be workspace-write, read-only or danger-full-access (got '${TERMINAL_CODEX_SANDBOX}')." ;;
    esac
fi

# Step 5: Run database migrations
echo -e "${YELLOW}[5/9]${NC} Running database migrations..."
MIGRATIONS_STARTED=true
docker compose $COMPOSE_ARGS $COMPOSE_FLAGS build --pull migrations \
    || fail_update "database migration" "Failed to build the migration image."
docker compose $COMPOSE_ARGS $COMPOSE_FLAGS up --force-recreate migrations \
    || fail_update "database migration" "Failed to run migrations."
echo -e "${GREEN}✓ Migrations complete${NC}"
echo ""

# Step 6: Rebuild app images
echo -e "${YELLOW}[6/9]${NC} Rebuilding application images..."
# Build every enabled service, including certificate-only vendor wrappers.
# Compose profiles and public/cloud overrides still select the deployment.
docker compose $COMPOSE_ARGS $COMPOSE_FLAGS build --pull \
    || fail_update "image build" "Failed to rebuild application images."
echo -e "${GREEN}✓ Images rebuilt${NC}"
echo ""

# Step 7: Remove containers from other projects that would conflict.
# Catches both name conflicts (explicit container_name) and port conflicts
# from old non-prefixed monitoring containers (loki, grafana, prometheus, etc.).
echo -e "${YELLOW}[7/9]${NC} Cleaning up orphan containers..."
OLD_CONTAINERS=$(docker ps -a \
    --filter "label=com.docker.compose.project=allerac-one" \
    --format "{{.Names}}" 2>/dev/null)
if [ -n "$OLD_CONTAINERS" ]; then
    echo "$OLD_CONTAINERS" | while read -r c; do
        echo "  Removing allerac-one container: $c"
        docker rm -f "$c" > /dev/null 2>&1 || true
    done
fi
# Also remove known allerac containers by name in case they exist from a
# previous install with a different compose project label (e.g. profile changes).
for KNOWN in ${UNIT}-health-worker; do
    if docker ps -a --format '{{.Names}}' 2>/dev/null | grep -q "^${KNOWN}$"; then
        echo "  Removing leftover container: $KNOWN"
        docker rm -f "$KNOWN" > /dev/null 2>&1 || true
    fi
done

# Docker Compose can leave prefixed containers behind when an interrupted deploy
# is killed while services are being recreated. These names can conflict with the
# next restart even though they are no longer part of the active project.
ORPHAN_PATTERNS="^[[:alnum:]]+_${UNIT}-(app|telegram|notifier|health-worker)\$"
ORPHAN_CONTAINERS="$(docker ps -a --format '{{.Names}}' 2>/dev/null | grep -E "$ORPHAN_PATTERNS" || true)"
if [ -n "$ORPHAN_CONTAINERS" ]; then
    echo "$ORPHAN_CONTAINERS" | while read -r c; do
        echo "  Removing prefixed orphan container: $c"
        docker rm -f "$c" > /dev/null 2>&1 || true
    done
fi
echo -e "${GREEN}✓ Cleanup done${NC}"
echo ""

# Step 8: Restart services
echo -e "${YELLOW}[8/9]${NC} Restarting services..."
RESTART_COMPOSE_PROFILES="${COMPOSE_PROFILES:-}"
if [ "${SKIP_WEBHOOK_RESTART:-false}" = "true" ]; then
    RESTART_COMPOSE_PROFILES="$(compose_profiles_without webhook)"
    echo -e "${YELLOW}  Skipping webhook profile during self-triggered deploy.${NC}"
fi
COMMIT_HASH=$COMMIT_HASH BUILD_DATE=$BUILD_DATE RELEASE_VERSION=$RELEASE_VERSION \
    COMPOSE_PROFILES="$RESTART_COMPOSE_PROFILES" \
    docker compose $COMPOSE_ARGS $COMPOSE_FLAGS up -d \
    || fail_update "service restart" "Failed to restart services."
echo -e "${GREEN}✓ Services restarted${NC}"
echo ""

# Step 9: Verify - wait up to 60s for the app to be healthy
echo -e "${YELLOW}[9/9]${NC} Verifying deployment..."
WAIT=0
until [ "$(docker inspect ${UNIT}-app --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' 2>/dev/null || true)" = "healthy" ] \
    || [ $WAIT -ge 60 ]; do
    sleep 2
    WAIT=$((WAIT + 2))
done
verify_deployment
record_update succeeded \
    || echo -e "${YELLOW}⚠ This update could not be recorded in the update history.${NC}"

echo ""
echo -e "${GREEN}╔════════════════════════════════════╗${NC}"
echo -e "${GREEN}║   Update completed successfully!   ║${NC}"
echo -e "${GREEN}╚════════════════════════════════════╝${NC}"
echo ""
echo "  Build: ${COMMIT_HASH:0:7} ($BUILD_DATE)"
echo "  Release: $RELEASE_VERSION"
if [ "$PRODUCT_LINE" = "cloud" ]; then
    echo "  App:     http://localhost:8080"
    echo "  Grafana: http://localhost:3001"
else
    APP_PORT=$(unit_env_value APP_PORT)
    echo "  App: https://allerac.home  (or http://localhost:${APP_PORT:-8080})"
fi
echo ""
