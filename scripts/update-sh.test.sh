#!/usr/bin/env bash
# Tests for update.sh step 0 (local hostname setup) and for recording a failed
# update once, with fake docker, sudo, git pull and mkcert (no Docker, no sudo,
# no network).
#   bash scripts/update-sh.test.sh
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
failures=0
ok()   { echo "ok   - $1"; }
fail() { echo "FAIL - $1"; failures=$((failures + 1)); }
check() { if [ "$2" = "$3" ]; then ok "$1"; else fail "$1: expected '$2', got '$3'"; fi; }
pass() { local d="$1"; shift; if "$@"; then ok "$d"; else fail "$d"; fi; }
refute() { local d="$1"; shift; if "$@"; then fail "$d"; else ok "$d"; fi; }

# A clone with a local origin, so git pull works without network.
git clone -q "$HERE" "$TMP/origin-src" 2>/dev/null
git -C "$TMP/origin-src" checkout -q "$(git -C "$HERE" rev-parse HEAD)"
REPO="$TMP/repo"
git clone -q "$TMP/origin-src" "$REPO" 2>/dev/null
# Test the working tree, including changes not committed yet.
cp "$HERE/update.sh" "$REPO/update.sh"
cp "$HERE/scripts/lib/update-history.sh" "$REPO/scripts/lib/update-history.sh"
printf 'ALLERAC_UNIT=allerac\n' > "$REPO/.env"

BIN="$TMP/bin"; mkdir -p "$BIN"
LOG="$TMP/calls.log"; : > "$LOG"
export T_LOG="$LOG" T_SUDO_OK=0 T_PULL_FAIL=0

cat > "$BIN/docker" <<'FAKE'
#!/usr/bin/env bash
echo "docker $*" >> "$T_LOG"
if [ "$1" = compose ]; then
    for a in "$@"; do
        if [ "$a" = exec ]; then
            cat > "$T_LOG.sql"
            st=""; sg=""; tr=""
            for a in "$@"; do
                case "$a" in
                    UH_STATUS=*) st="${a#*=}" ;;
                    UH_STAGE=*) sg="${a#*=}" ;;
                    UH_TRIGGER=*) tr="${a#*=}" ;;
                esac
            done
            echo "HISTORY $st stage=$sg trigger=$tr" >> "$T_LOG"
            exit 0
        fi
    done
fi
if [ "$1" = inspect ]; then echo healthy; fi
exit 0
FAKE
cat > "$BIN/sudo" <<'FAKE'
#!/usr/bin/env bash
echo "sudo $*" >> "$T_LOG"
if [ "$T_SUDO_OK" = 1 ]; then
    [ "${1:-}" = -n ] && shift
    [ "${1:-}" = true ] && exit 0
    exec "$@"
fi
echo "sudo: I'm sorry $(id -un)" >&2
exit 1
FAKE
cat > "$BIN/git" <<'FAKE'
#!/usr/bin/env bash
if [ "${1:-}" = pull ] && [ "$T_PULL_FAIL" = 1 ]; then echo "fake pull failure" >&2; exit 1; fi
exec /usr/bin/git "$@"
FAKE
cat > "$BIN/mkcert" <<'FAKE'
#!/usr/bin/env bash
echo "mkcert $*" >> "$T_LOG"
[ "${1:-}" = -install ] && exit 0
cert=""; key=""
while [ $# -gt 0 ]; do
    case "$1" in
        -cert-file) cert="$2"; shift 2 ;;
        -key-file) key="$2"; shift 2 ;;
        *) shift ;;
    esac
done
[ -z "$cert" ] || echo cert > "$cert"
[ -z "$key" ] || echo key > "$key"
FAKE
chmod +x "$BIN"/*

HOSTS="$TMP/hosts"
all_hosts() { printf '127.0.0.1 localhost\n127.0.0.1 allerac.home\n127.0.0.1 allerac.grafana\n127.0.0.1 allerac.portainer\n' > "$HOSTS"; }
all_certs() { mkdir -p "$REPO/infra/caddy/certs"; for d in allerac.home allerac.grafana allerac.portainer; do echo c > "$REPO/infra/caddy/certs/$d.pem"; echo k > "$REPO/infra/caddy/certs/$d-key.pem"; done; }
run_update() {
    : > "$LOG"
    ( cd "$REPO" && PATH="$BIN:$PATH" ALLERAC_PRODUCT_LINE=local ALLERAC_HOSTS_FILE="$HOSTS" \
        env -u INVOCATION_ID "$@" ./update.sh ) > "$TMP/out.txt" 2>&1 < /dev/null || true
    sed -i 's/\x1b\[[0-9;]*m//g' "$TMP/out.txt"
}
history_count() { grep -c '^HISTORY ' "$LOG" || true; }

# ── Step 0: everything already in place ──────────────────────────────────────
all_hosts; all_certs
run_update T_PULL_FAIL=1
pass "in place: says nothing to change" grep -q 'already in place; nothing to change' "$TMP/out.txt"
refute "in place: sudo is never called" grep -q '^sudo' "$LOG"
refute "in place: mkcert is never called" grep -q '^mkcert' "$LOG"

# ── Step 0: hosts missing, no sudo: warn, continue ───────────────────────────
printf '127.0.0.1 localhost\n# 127.0.0.1 allerac.home\n' > "$HOSTS"
run_update T_PULL_FAIL=1
pass "missing hosts, no sudo: warns with the missing names" grep -q 'has no entry for: allerac.home allerac.grafana allerac.portainer' "$TMP/out.txt"
pass "missing hosts, no sudo: prints the command for a sudo user" grep -q "echo '127.0.0.1 allerac.home' | sudo tee -a" "$TMP/out.txt"
pass "missing hosts, no sudo: the update continues past step 0" grep -q '\[1/9\]' "$TMP/out.txt"
check "missing hosts, no sudo: nothing is appended" "127.0.0.1 localhost" "$(grep -v '^#' "$HOSTS")"
check "missing hosts, no sudo: only the later failure is recorded, once" "1" "$(history_count)"
pass "later failure keeps its own stage" grep -q 'HISTORY failed stage=source update' "$LOG"

# ── Step 0: hosts missing, sudo available: adds them ─────────────────────────
run_update T_PULL_FAIL=1 T_SUDO_OK=1
pass "missing hosts, sudo: entries are added" grep -q '^127.0.0.1 allerac.portainer$' "$HOSTS"
pass "missing hosts, sudo: uses sudo -n" grep -q '^sudo -n tee -a' "$LOG"

# ── Step 0: certificates missing, mkcert present, no sudo ────────────────────
all_hosts; rm -rf "$REPO/infra/caddy/certs"
run_update T_PULL_FAIL=1
pass "missing certs: generated with mkcert" test -s "$REPO/infra/caddy/certs/allerac.home.pem"
refute "missing certs, no sudo: mkcert -install is skipped" grep -q '^mkcert -install' "$LOG"
refute "missing certs, no sudo: sudo is never run (only the sudo -n check)" grep -qE '^sudo (-n )?(tee|apt-get)' "$LOG"
pass "missing certs, no sudo: says how to trust the CA" grep -q 'mkcert -install' "$TMP/out.txt"

# ── Failure recorded once, with a named stage ────────────────────────────────
all_hosts; all_certs
run_update T_PULL_FAIL=1
check "a failed update is recorded exactly once" "1" "$(history_count)"
run_update T_PULL_FAIL=1
check "a second failed run records one more row" "1" "$(history_count)"

# ── Trigger ──────────────────────────────────────────────────────────────────
run_update T_PULL_FAIL=1
pass "run without INVOCATION_ID and without a terminal is manual" grep -q 'trigger=manual' "$LOG"
run_update T_PULL_FAIL=1 INVOCATION_ID=abc
pass "run started by a systemd service (INVOCATION_ID) is autodeploy" grep -q 'trigger=autodeploy' "$LOG"
run_update T_PULL_FAIL=1 INVOCATION_ID=abc ALLERAC_UPDATE_TRIGGER=nightly
pass "ALLERAC_UPDATE_TRIGGER wins over INVOCATION_ID" grep -q 'trigger=nightly' "$LOG"
run_update T_PULL_FAIL=1 INVOCATION_ID=abc SKIP_WEBHOOK_RESTART=true
pass "a self-triggered deploy stays webhook" grep -q 'trigger=webhook' "$LOG"

echo ""
if [ "$failures" -gt 0 ]; then echo "$failures check(s) failed"; exit 1; fi
echo "all checks passed"
