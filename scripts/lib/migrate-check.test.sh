#!/usr/bin/env bash
# Tests for scripts/lib/migrate-check.sh. Run: bash scripts/lib/migrate-check.test.sh
# Also run by Jest (src/__tests__/scripts/migrate-check.test.ts).
set -euo pipefail

# shellcheck source=scripts/lib/migrate-check.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/migrate-check.sh"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

failures=0
check() {
    local name="$1" expected="$2" actual="$3"
    if [ "$expected" = "$actual" ]; then
        echo "ok   - $name"
    else
        echo "FAIL - $name: expected '$expected', got '$actual'"
        failures=$((failures + 1))
    fi
}

before="$tmp/before"
cat > "$before" <<'EOF'
meta|format|1
meta|created|2026-12-02T19:30:00Z
meta|unit|allerac
meta|commit|0123456789abcdef0123456789abcdef01234567
meta|schema|160_example.sql
rows|conversations|120
rows|telegram_bot_configs|2
rows|users|3
migration|001_init.sql
migration|160_example.sql
secret|telegram_bot_configs.bot_token|2|2|0
secret|user_settings.anthropic_api_key|3|3|0
env|ENCRYPTION_KEY
env|TUNNEL_TOKEN
model|embeddinggemma:latest
model|qwen2.5:3b
EOF

# run <name> <after-file>: sets $out (report) and $rc (exit status)
run() {
    rc=0
    out="$(allerac_migrate_check_compare "$before" "$1")" || rc=$?
}
has() { case "$out" in *"$1"*) echo yes ;; *) echo no ;; esac; }
after() { sed "$1" "$before" > "$tmp/after"; echo "$tmp/after"; }
plus() { { cat "$before"; printf '%s
' "$1"; } > "$tmp/after"; echo "$tmp/after"; }
edit_before() { sed "$1" "$before" > "$tmp/edited"; mv "$tmp/edited" "$before"; }

run "$before"
check "identical: passes" 0 "$rc"
check "identical: rows ok" yes "$(has 'OK|rows: no table lost rows (3 identical)')"
check "identical: migrations ok" yes "$(has 'OK|migrations: all 2 from before are applied')"
check "identical: secrets ok" yes "$(has 'OK|secrets: 5 encrypted values decrypt with the keys of this install')"
check "identical: env ok" yes "$(has 'OK|env: every key set before is set now')"
check "identical: models ok" yes "$(has 'OK|models: all 2 from before are present')"
check "identical: no FAIL" no "$(has 'FAIL|')"
check "identical: says when before was taken" yes "$(has 'INFO|before: snapshot of 2026-12-02T19:30:00Z, commit 0123456, schema 160_example.sql')"

run "$(after 's/^rows|conversations|120$/rows|conversations|125/')"
check "more rows: passes" 0 "$rc"
check "more rows: counted" yes "$(has '2 identical, 1 with more: new activity or migrations')"

run "$(after 's/^rows|conversations|120$/rows|conversations|119/')"
check "fewer rows: fails" 1 "$rc"
check "fewer rows: names the table" yes "$(has 'FAIL|table conversations: 120 rows before, 119 now')"

run "$(after '/^rows|users|/d')"
check "missing table: fails" 1 "$rc"
check "missing table: names it" yes "$(has 'FAIL|table users is missing (3 rows before)')"

run "$(plus 'rows|new_table|0')"
check "new table: passes" 0 "$rc"
check "new table: counted" yes "$(has '1 new tables')"

run "$(after '/^migration|160_example.sql$/d')"
check "missing migration: fails" 1 "$rc"
check "missing migration: names it" yes "$(has 'FAIL|migration 160_example.sql was applied before, not now')"

run "$(plus 'migration|161_newer.sql')"
check "newer migration: passes" 0 "$rc"
check "newer migration: counted" yes "$(has 'plus 1 newer')"

run "$(after 's/^secret|user_settings.anthropic_api_key|3|3|0$/secret|user_settings.anthropic_api_key|3|0|3/')"
check "wrong key: fails" 1 "$rc"
check "wrong key: names the column" yes "$(has 'FAIL|user_settings.anthropic_api_key: 3 of 3 do not decrypt with the keys of this install')"

run "$(after 's/^secret|telegram_bot_configs.bot_token|2|2|0$/secret|telegram_bot_configs.bot_token|1|1|0/')"
check "lost secret: fails" 1 "$rc"
check "lost secret: says how many" yes "$(has 'FAIL|telegram_bot_configs.bot_token: 2 encrypted values before, 1 now')"

run "$(after '/^secret|telegram_bot_configs.bot_token|/d')"
check "all secrets of a column gone: fails" 1 "$rc"
check "all secrets of a column gone: says so" yes "$(has 'FAIL|telegram_bot_configs.bot_token: 2 encrypted values before, none now')"

# A value that did not decrypt before the move is not the move's fault.
edit_before 's/^secret|user_settings.anthropic_api_key|3|3|0$/secret|user_settings.anthropic_api_key|3|2|1/'
run "$before"
check "same failures as before: passes" 0 "$rc"
check "same failures as before: warns" yes "$(has 'WARN|user_settings.anthropic_api_key: 1 do not decrypt, as before the move')"
run "$(after 's/^secret|user_settings.anthropic_api_key|3|2|1$/secret|user_settings.anthropic_api_key|3|1|2/')"
check "more failures than before: fails" 1 "$rc"
check "more failures than before: says so" yes "$(has '2 of 3 do not decrypt with the keys of this install (1 did not before either)')"
edit_before 's/^secret|user_settings.anthropic_api_key|3|2|1$/secret|user_settings.anthropic_api_key|3|3|0/'

# Snapshot taken with the app stopped: secrets counted, not decrypted.
edit_before 's/^secret|user_settings.anthropic_api_key|3|3|0$/secret|user_settings.anthropic_api_key|3|-|-/'
run "$(after 's/^secret|user_settings.anthropic_api_key|3|-|-$/secret|user_settings.anthropic_api_key|3|3|0/')"
check "unchecked before, fine now: passes" 0 "$rc"
run "$(after 's/^secret|user_settings.anthropic_api_key|3|-|-$/secret|user_settings.anthropic_api_key|3|0|3/')"
check "unchecked before, failing now: fails" 1 "$rc"
check "unchecked before, failing now: says so" yes "$(has '(not checked before)')"
run "$before"
check "unchecked now: warns" yes "$(has 'WARN|secrets: 1 locations not decrypted (the app is not running)')"
edit_before 's/^secret|user_settings.anthropic_api_key|3|-|-$/secret|user_settings.anthropic_api_key|3|3|0/'

run "$(after '/^env|TUNNEL_TOKEN$/d')"
check "env key gone: passes" 0 "$rc"
check "env key gone: warns" yes "$(has 'WARN|env: set before, not set now: TUNNEL_TOKEN')"

run "$(after '/^model|/d')"
check "models gone: passes" 0 "$rc"
check "models gone: warns with names" yes "$(has 'WARN|models: present before, missing now: embeddinggemma:latest, qwen2.5:3b')"

check "secrets SQL scans text columns" yes "$(case "$(allerac_migrate_check_secrets_sql)" in *"'text', 'character varying'"*) echo yes ;; *) echo no ;; esac)"
check "embed check skips other providers" yes "$(case "$(allerac_migrate_check_embed_js)" in *"SKIP "*) echo yes ;; *) echo no ;; esac)"

if [ "$failures" -gt 0 ]; then
    echo "$failures failure(s)"
    exit 1
fi
echo "all passed"
