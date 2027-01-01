#!/usr/bin/env bash
# Tests for scripts/lib/update-history.sh. Run: bash scripts/lib/update-history.test.sh
# Also run by Jest (src/__tests__/scripts/update-history.test.ts). The INSERT
# itself runs against Postgres in src/__tests__/db/system-updates.pg.test.ts.
set -euo pipefail

# shellcheck source=scripts/lib/update-history.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/update-history.sh"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

failures=0
check() {
    local name="$1" expected="$2" actual="$3"
    if [ "$expected" = "$actual" ]; then
        echo "ok   - $name"
    else
        echo "FAIL - $name"
        echo "  expected: $(printf '%s' "$expected" | cat -A 2>/dev/null || printf '%s' "$expected")"
        echo "  actual:   $(printf '%s' "$actual" | cat -A 2>/dev/null || printf '%s' "$actual")"
        failures=$((failures + 1))
    fi
}

# A repository shaped like GitHub's history of main.
repo="$tmp/repo"
git init -q -b main "$repo"
g() { git -C "$repo" -c user.name=Test -c user.email=test@example.test -c commit.gpgsign=false -c core.autocrlf=false "$@"; }
commit() { echo "$1" >> "$repo/file"; g add file; g commit -q -m "$1"; }
commit "initial"
from="$(g rev-parse HEAD)"

# A PR merged with a merge commit: GitHub puts the PR title in the body.
g switch -q -c migration-check
commit "inside the PR, not listed"
g switch -q main
g merge -q --no-ff migration-check -m "Merge pull request #136 from Allerac/migration-check" -m "Add migration check functionality"
# A squash merge.
commit "Fix the terminal 404 (#140)"
# A merge commit whose body is empty: the branch name is the title.
g switch -q -c feat/x
commit "x"
g switch -q main
g merge -q --no-ff feat/x -m "Merge pull request #141 from Allerac/feat/x"
# A direct push, with a tab in the subject.
commit "$(printf 'direct\tchange')"
to="$(g rev-parse HEAD)"

changes="$(cd "$repo" && allerac_update_changes "$from" "$to")"
sha() { g log --first-parent --format=%h -n 1 --skip="$1" "$to"; }
expected="$(printf '%s\t\t%s\n%s\t141\t%s\n%s\t140\t%s\n%s\t136\t%s' \
    "$(sha 0)" "direct change" \
    "$(sha 1)" "feat/x" \
    "$(sha 2)" "Fix the terminal 404" \
    "$(sha 3)" "Add migration check functionality")"
check "first-parent changes, newest first, with PR numbers and titles" "$expected" "$changes"
check "nothing changed: no lines" "" "$(cd "$repo" && allerac_update_changes "$to" "$to")"
check "unknown start: no lines" "" "$(cd "$repo" && allerac_update_changes "" "$to")"
check "a commit git does not know: no lines, no error" "" "$(cd "$repo" && allerac_update_changes 0123456789abcdef0123456789abcdef01234567 "$to")"

check "trigger: manual by default" "manual" "$(unset ALLERAC_UPDATE_TRIGGER SKIP_WEBHOOK_RESTART INVOCATION_ID; allerac_update_trigger)"
check "trigger: a self-triggered deploy is the webhook" "webhook" "$(unset ALLERAC_UPDATE_TRIGGER; SKIP_WEBHOOK_RESTART=true allerac_update_trigger)"
check "trigger: ALLERAC_UPDATE_TRIGGER wins, cleaned" "nightly" "$(ALLERAC_UPDATE_TRIGGER='Night ly!' SKIP_WEBHOOK_RESTART=true allerac_update_trigger)"

sql="$(allerac_update_history_sql)"
check "the SQL inserts into system_updates" "1" "$(printf '%s\n' "$sql" | grep -c '^INSERT INTO system_updates')"
check "the SQL takes every value as a quoted psql variable" "" \
    "$(printf '%s\n' "$sql" | grep -oE "[^:']:[a-z_]+" | grep -v "::" || true)"
for var in started from_commit to_commit status stage release backup trigger changes; do
    check "the SQL uses :'$var'" "1" "$(printf '%s\n' "$sql" | grep -c ":'$var'" | awk '{ print ($1 > 0) }')"
done

if [ "$failures" -eq 0 ]; then
    echo "all passed"
else
    echo "$failures failed"
    exit 1
fi
