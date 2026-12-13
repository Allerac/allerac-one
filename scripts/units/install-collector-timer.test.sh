#!/usr/bin/env bash
# Tests for install-collector-timer.sh with a fake crontab and fake systemctl
# (no real crontab or systemd user manager is touched).
#   bash scripts/units/install-collector-timer.test.sh
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/install-collector-timer.sh"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
failures=0
ok()   { echo "ok   - $1"; }
fail() { echo "FAIL - $1"; failures=$((failures + 1)); }
check() { if [ "$2" = "$3" ]; then ok "$1"; else fail "$1: expected '$2', got '$3'"; fi; }
pass() { local d="$1"; shift; if "$@"; then ok "$d"; else fail "$d"; fi; }
refuses() { local name="$1"; shift; if run "$@" >/dev/null 2>&1; then fail "refuses $name"; else ok "refuses $name"; fi; }

FAKE_HOME="$TMP/home"
BIN="$TMP/bin"
STORE="$TMP/crontab.store"
mkdir -p "$FAKE_HOME" "$BIN"
: > "$TMP/systemctl.log"

cat > "$BIN/crontab" <<'FAKE'
#!/usr/bin/env bash
case "${1:-}" in
    -l) if [ -f "$CRON_STORE" ]; then cat "$CRON_STORE"; else echo "no crontab for $(id -un)" >&2; exit 1; fi ;;
    -) cat > "$CRON_STORE" ;;
    -r) rm -f "$CRON_STORE" ;;
    *) exit 2 ;;
esac
FAKE
cat > "$BIN/systemctl" <<'FAKE'
#!/usr/bin/env bash
echo "systemctl $*" >> "$SYSTEMCTL_LOG"
exit 0
FAKE
chmod +x "$BIN"/*
export CRON_STORE="$STORE" SYSTEMCTL_LOG="$TMP/systemctl.log"

run() { HOME="$FAKE_HOME" PATH="$BIN:$PATH" bash "$SCRIPT" "$@"; }
INVDIR="$FAKE_HOME/allerac-units/inventory"

# ── status before anything ───────────────────────────────────────────────────
run status > "$TMP/status0.txt"
pass "status: cron not installed" grep -q '^cron:       not installed' "$TMP/status0.txt"
pass "status: systemd not installed" grep -q '^systemd:    not installed' "$TMP/status0.txt"
pass "status: inventory missing" grep -q '(missing)' "$TMP/status0.txt"
check "status changes nothing" "no" "$([ -e "$STORE" ] && echo yes || echo no)"

# ── install (cron) is a dry run by default ───────────────────────────────────
run install --server-name edinburgh > "$TMP/dry.txt"
pass "install without --apply says dry run" grep -q 'dry run: nothing changed' "$TMP/dry.txt"
pass "dry run prints the block" grep -q '^\*/5 \* \* \* \* ' "$TMP/dry.txt"
pass "block sets the server name" grep -q 'ALLERAC_SERVER_NAME=edinburgh' "$TMP/dry.txt"
pass "block runs the collector under flock" grep -q 'flock -n -E 0' "$TMP/dry.txt"
pass "block calls collect" grep -q 'units-inventory.sh collect --main-dir' "$TMP/dry.txt"
check "dry run writes no crontab" "no" "$([ -e "$STORE" ] && echo yes || echo no)"

# Existing unrelated entries must survive.
printf 'MAILTO=""\n0 3 * * * /home/allerac/backup.sh\n' > "$STORE"
run install --server-name edinburgh --apply > "$TMP/apply.txt"
pass "install --apply reports installed" grep -q '^Installed:' "$TMP/apply.txt"
check "one managed block" "1" "$(grep -c '^# BEGIN allerac-units-collector' "$STORE")"
pass "existing crontab lines are kept" grep -q '^0 3 \* \* \* /home/allerac/backup.sh$' "$STORE"
pass "MAILTO line is kept" grep -q '^MAILTO=""$' "$STORE"
cp "$STORE" "$TMP/after-first"

run install --server-name edinburgh --apply > /dev/null
pass "install is idempotent" cmp -s "$STORE" "$TMP/after-first"

run install --server-name edinburgh --interval 10 --apply > /dev/null
check "reinstall with another interval replaces the block" "1" "$(grep -c '^# BEGIN allerac-units-collector' "$STORE")"
pass "new interval is used" grep -q '^\*/10 \* \* \* \* ' "$STORE"
run install --server-name edinburgh --apply > /dev/null

run status > "$TMP/status1.txt"
pass "status: cron installed" grep -q '^cron:       installed' "$TMP/status1.txt"

# ── the scheduled command works ──────────────────────────────────────────────
CMD_LINE="$(grep '^\*/5 ' "$STORE")"
CMD_LINE="${CMD_LINE#\*/5 * * * * }"
mkdir -p "$BIN/fake"
cat > "$BIN/docker" <<'FAKE'
#!/usr/bin/env bash
exit 0
FAKE
chmod +x "$BIN/docker"
HOME="$FAKE_HOME" PATH="$BIN:$PATH" /bin/sh -c "$CMD_LINE"
check "scheduled command writes the inventory" "yes" "$([ -f "$INVDIR/units-inventory.json" ] && echo yes || echo no)"
check "inventory mode 644" "644" "$(stat -c %a "$INVDIR/units-inventory.json")"
check "scheduled run records the server name" "edinburgh" "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["server"])' "$INVDIR/units-inventory.json")"
pass "scheduled run logs the collector output" grep -q '^Inventory: ' "$INVDIR/collector.log"
check "no temp files left" "" "$(find "$INVDIR" -name '*.tmp' -o -name '.units-inventory.*')"
# Overlap: hold the lock, the next run skips and leaves the file alone.
touch -d '@1577836800' "$INVDIR/units-inventory.json"
( flock 8; HOME="$FAKE_HOME" PATH="$BIN:$PATH" /bin/sh -c "$CMD_LINE" ) 8> "$INVDIR/.collector.lock"
check "a run while another holds the lock skips" "1577836800" "$(stat -c %Y "$INVDIR/units-inventory.json")"
HOME="$FAKE_HOME" PATH="$BIN:$PATH" /bin/sh -c "$CMD_LINE"
check "the next run after the lock is free writes again" "no" "$([ "$(stat -c %Y "$INVDIR/units-inventory.json")" = 1577836800 ] && echo yes || echo no)"
# Concurrent runs never leave invalid JSON.
for _ in 1 2 3 4 5 6; do HOME="$FAKE_HOME" PATH="$BIN:$PATH" bash "$HERE/units-inventory.sh" collect --main-dir "$HERE/../.." --units-dir "$FAKE_HOME/allerac-units" > /dev/null 2>&1 & done; wait
pass "concurrent collector runs leave valid JSON" python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$INVDIR/units-inventory.json"
check "concurrent runs leave no temp files" "" "$(find "$INVDIR" -name '.units-inventory.*')"
run status > "$TMP/status2.txt"
pass "status shows the inventory age" grep -q ' s ago)' "$TMP/status2.txt"

# Log trimming
seq 1 1200 | sed 's/^/line /' >> "$INVDIR/collector.log"
HOME="$FAKE_HOME" PATH="$BIN:$PATH" /bin/sh -c "$CMD_LINE"
check "log is trimmed to 500 lines" "500" "$(wc -l < "$INVDIR/collector.log" | tr -d ' ')"

# ── uninstall (cron) ─────────────────────────────────────────────────────────
run uninstall > "$TMP/uninst-dry.txt"
pass "uninstall without --apply is a dry run" grep -q 'dry run' "$TMP/uninst-dry.txt"
pass "dry-run uninstall keeps the block" grep -q '^# BEGIN allerac-units-collector' "$STORE"
run uninstall --apply > /dev/null
check "uninstall removes the block" "0" "$(grep -c 'allerac-units-collector' "$STORE" || true)"
pass "uninstall keeps other crontab lines" grep -q '^0 3 \* \* \* /home/allerac/backup.sh$' "$STORE"
check "uninstall keeps the inventory" "yes" "$([ -f "$INVDIR/units-inventory.json" ] && echo yes || echo no)"
run uninstall > "$TMP/uninst2.txt"
pass "uninstall when not installed is harmless" grep -q 'not installed; nothing to remove' "$TMP/uninst2.txt"

# Only our block: uninstall removes the crontab entirely.
rm -f "$STORE"
run install --apply > /dev/null
run uninstall --apply > /dev/null
check "uninstall of a crontab with only our block removes it" "no" "$([ -e "$STORE" ] && echo yes || echo no)"

# ── systemd method ───────────────────────────────────────────────────────────
UD="$FAKE_HOME/.config/systemd/user"
run install --method systemd --interval 7 > "$TMP/sd-dry.txt"
pass "systemd dry run prints the timer" grep -q 'OnUnitActiveSec=7min' "$TMP/sd-dry.txt"
check "systemd dry run writes nothing" "no" "$([ -e "$UD" ] && echo yes || echo no)"
run install --method systemd --interval 7 --server-name edinburgh --apply > "$TMP/sd.txt"
check "systemd unit files written" "yes" "$([ -f "$UD/allerac-units-collector.timer" ] && [ -f "$UD/allerac-units-collector.service" ] && echo yes || echo no)"
pass "systemd install enables the timer" grep -q 'enable --now allerac-units-collector.timer' "$TMP/systemctl.log"
pass "systemd mentions the linger step" grep -q 'enable-linger' "$TMP/sd.txt"
pass "service runs the same command" grep -q "ExecStart=/bin/sh -c 'mkdir -p .*flock -n -E 0" "$UD/allerac-units-collector.service"
run status > "$TMP/status3.txt"
pass "status: systemd unit files present" grep -q '^systemd:    unit files present' "$TMP/status3.txt"
run uninstall --method systemd > /dev/null
check "systemd uninstall dry run keeps files" "yes" "$([ -f "$UD/allerac-units-collector.timer" ] && echo yes || echo no)"
run uninstall --method systemd --apply > /dev/null
check "systemd uninstall removes files" "no" "$([ -e "$UD/allerac-units-collector.timer" ] || [ -e "$UD/allerac-units-collector.service" ] && echo yes || echo no)"

# ── validation ───────────────────────────────────────────────────────────────
refuses "interval 0" install --interval 0
refuses "interval 60" install --interval 60
refuses "a non-numeric interval" install --interval five
refuses "an unknown method" install --method launchd
refuses "an unknown option" install --bogus
refuses "a server name with spaces" install --server-name 'bad name'
refuses "an unknown command" start
refuses "a path with spaces" install --units-dir "$TMP/with space"
refuses "a missing main dir" install --main-dir "$TMP/nope"

# No crontab: clear error pointing to systemd.
mkdir -p "$TMP/nocron"
for c in bash dirname awk sed grep id date stat tail tr cat mkdir; do p="$(command -v $c)"; ln -sf "$p" "$TMP/nocron/$c"; done
if HOME="$FAKE_HOME" PATH="$TMP/nocron" "$(command -v bash)" "$SCRIPT" install > /dev/null 2> "$TMP/nocron.err"; then
    fail "install without crontab fails"
else
    pass "install without crontab suggests systemd" grep -q 'use --method systemd' "$TMP/nocron.err"
fi
HOME="$FAKE_HOME" PATH="$TMP/nocron" bash "$SCRIPT" status > "$TMP/nocron-status.txt"
pass "status without crontab still works" grep -q 'crontab not available' "$TMP/nocron-status.txt"

echo ""
if [ "$failures" -gt 0 ]; then echo "$failures check(s) failed"; exit 1; fi
echo "all checks passed"
