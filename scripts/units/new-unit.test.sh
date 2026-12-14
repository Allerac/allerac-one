#!/usr/bin/env bash
# Tests for new-unit.sh against a throwaway git repository (no Docker needed).
#   bash scripts/units/new-unit.test.sh
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_REPO="$(cd "$HERE/../.." && pwd)"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
failures=0
ok()   { echo "ok   - $1"; }
fail() { echo "FAIL - $1"; failures=$((failures + 1)); }
check() { if [ "$2" = "$3" ]; then ok "$1"; else fail "$1: expected '$2', got '$3'"; fi; }
refuses() { local name="$1"; shift; if run "$@" >/dev/null 2>&1; then fail "refuses $name"; else ok "refuses $name"; fi; }

REPO="$TMP/repo"
mkdir -p "$REPO/scripts/units/lib"
cp "$SRC_REPO/.env.unit.example" "$SRC_REPO/docker-compose.yml" "$REPO/"
cp "$HERE/new-unit.sh" "$REPO/scripts/units/"
git -C "$REPO" init -q -b main
git -C "$REPO" -c user.name=t -c user.email=t@t add -A
git -C "$REPO" -c user.name=t -c user.email=t@t commit -qm init
git -C "$REPO" update-ref refs/remotes/origin/main HEAD
printf 'APP_PORT=8080\n' > "$REPO/.env"

run() {
    ALLERAC_REPO_DIR="$REPO" ALLERAC_UNITS_DIR="$TMP/units" NEW_UNIT_SKIP_LISTEN_CHECK=1 \
        bash "$REPO/scripts/units/new-unit.sh" "$@" --no-docker-check
}
val() { grep -E "^$2=" "$1" | tail -n 1 | cut -d= -f2-; }

refuses "a name starting with allerac" allerac-web --profile alleracweb --hostname a.example.com
refuses "an invalid name" "Open World" --profile alleracweb --hostname a.example.com
refuses "an unknown profile" web --profile shop --hostname a.example.com
refuses "a bad hostname" web --profile alleracweb --hostname "not a host"
refuses "a used port offset" web --profile alleracweb --hostname a.example.com --port-offset 0

run openworld --profile openworld --hostname openworld.allerac.ai --dry-run > "$TMP/dry.txt"
check "dry run creates nothing" "no" "$([ -e "$TMP/units/openworld" ] && echo yes || echo no)"
grep -q "ENCRYPTION_KEY=<generated>" "$TMP/dry.txt" && ok "dry run masks secrets" || fail "dry run masks secrets"
check "dry run writes no registry" "no" "$([ -e "$TMP/units/units-registry.json" ] && echo yes || echo no)"
grep -q '"name": "openworld"' "$TMP/dry.txt" && ok "dry run prints the registry entry" || fail "dry run prints the registry entry"

run openworld --profile openworld --hostname openworld.allerac.ai > "$TMP/out.txt"
ENV1="$TMP/units/openworld/.env"
check "worktree on unit branch" "unit/openworld" "$(git -C "$TMP/units/openworld" rev-parse --abbrev-ref HEAD)"
check ".env is private" "600" "$(stat -c %a "$ENV1")"
check "update.sh pulls the Unit branch" "unit/openworld" "$(val "$ENV1" DEPLOY_BRANCH)"
check "Unit name" "openworld" "$(val "$ENV1" ALLERAC_UNIT)"
check "public Unit has no Ollama" "docker-compose.yml:docker-compose.public.yml:docker-compose.no-ollama.yml" "$(val "$ENV1" COMPOSE_FILE)"
check "first free offset" "8081" "$(val "$ENV1" APP_PORT)"
check "hostname" "https://openworld.allerac.ai" "$(val "$ENV1" APP_URL)"
check "sweeps off" "false" "$(val "$ENV1" MEMORY_INDEX_SWEEP_ENABLED)"
check "fresh 64-hex encryption key" "64" "$(val "$ENV1" ENCRYPTION_KEY | tr -d '\n' | wc -c | tr -d ' ')"
check "registration closed" "false" "$(val "$ENV1" ALLOW_REGISTRATION)"

refuses "a Unit name already in use" openworld --profile openworld --hostname x.example.com --dir "$TMP/other"

run alleracweb2 --profile alleracweb --hostname alleracweb.allerac.ai >/dev/null 2>&1 && fail "names starting with allerac are reserved" || ok "names starting with allerac are reserved"
run web --profile alleracweb --hostname alleracweb.allerac.ai --with-ollama > /dev/null
ENV2="$TMP/units/web/.env"
check "second Unit takes the next offset" "8082" "$(val "$ENV2" APP_PORT)"
check "--with-ollama keeps Ollama" "docker-compose.yml:docker-compose.public.yml" "$(val "$ENV2" COMPOSE_FILE)"
check "secrets differ between Units" "yes" "$([ "$(val "$ENV1" ENCRYPTION_KEY)" != "$(val "$ENV2" ENCRYPTION_KEY)" ] && echo yes || echo no)"
check "executor dev ports do not overlap" "3040|3042-3050" "$(val "$ENV2" EXECUTOR_DEV_PORT)|$(val "$ENV2" EXECUTOR_DEV_PORT_RANGE)"

run tutor --profile academy --hostname tutor.example.com > /dev/null
ENV3="$TMP/units/tutor/.env"
check "academy profile is set" "academy" "$(val "$ENV3" ALLERAC_PROFILE)"
check "academy Unit is lean and has no Ollama" "docker-compose.yml:docker-compose.public.yml:docker-compose.no-ollama.yml" "$(val "$ENV3" COMPOSE_FILE)"
check "academy Unit has the embedding sweeps off" "false|false" "$(val "$ENV3" MEMORY_INDEX_SWEEP_ENABLED)|$(val "$ENV3" NOTE_REINDEX_SWEEP_ENABLED)"

run home2 --profile personal --hostname home2.example.com --full > /dev/null
check "personal full Unit keeps the default compose files" "" "$(val "$TMP/units/home2/.env" COMPOSE_FILE || true)"

# ── Units registry ────────────────────────────────────────────────────────────
REG="$TMP/units/units-registry.json"
reg() { python3 -c "import json,sys; d=json.load(open(sys.argv[1])); print($2)" "$REG"; }


check "registry is valid JSON, version 1" "1" "$(reg x 'd["version"]')"
check "registry lists every created Unit once" "home2 openworld tutor web" "$(reg x '" ".join(sorted(u["name"] for u in d["units"]))')"
check "registry has no duplicate names" "4" "$(reg x 'len({u["name"] for u in d["units"]})')"
check "registry is readable by others (644)" "644" "$(stat -c %a "$REG")"
check "registry entry fields" "name,profile,hostname,appPort,branch,worktree,createdAt" \
    "$(reg x '",".join(next(u for u in d["units"] if u["name"] == "openworld"))')"
check "registry entry values" "openworld|openworld|openworld.allerac.ai|8081|unit/openworld|$TMP/units/openworld" \
    "$(reg x '(lambda u: "|".join([u["name"], u["profile"], u["hostname"], str(u["appPort"]), u["branch"], u["worktree"]]))(next(u for u in d["units"] if u["name"] == "openworld"))')"
check "createdAt is ISO-8601 UTC" "yes" "$(reg x '"yes" if all(__import__("re").fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", u["createdAt"]) for u in d["units"]) else "no"')"
check "appPort is a number" "int" "$(reg x 'type(d["units"][0]["appPort"]).__name__')"
leaked=no
for e in "$TMP"/units/*/.env; do
    for k in ENCRYPTION_KEY TELEGRAM_TOKEN_ENCRYPTION_KEY EXECUTOR_SECRET POSTGRES_PASSWORD N8N_ENCRYPTION_KEY; do
        v="$(val "$e" "$k")"
        if [ -n "$v" ] && grep -qF "$v" "$REG"; then leaked=yes; fi
    done
done
check "registry holds no secrets" "no" "$leaked"
check "no temp files left behind" "" "$(find "$TMP/units" -maxdepth 1 -name '.units-registry.*')"

# Dry run with an existing registry leaves it unchanged.
cp "$REG" "$TMP/reg-before-dry.json"
run drytwo --profile academy --hostname dry2.example.com --dry-run > /dev/null
cmp -s "$REG" "$TMP/reg-before-dry.json" && ok "dry run leaves an existing registry unchanged" || fail "dry run leaves an existing registry unchanged"

# A stale entry with the same name is replaced, not duplicated.
python3 - "$REG" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p))
d["units"].append({"name": "redo", "profile": "old", "hostname": "old.example.com", "appPort": 1,
                   "branch": "unit/redo", "worktree": "/old", "createdAt": "2020-01-01T00:00:00Z"})
json.dump(d, open(p, "w"))
PY
run redo --profile personal --hostname redo.example.com > /dev/null
check "existing entry with the same name is replaced" "1" "$(reg x 'sum(1 for u in d["units"] if u["name"] == "redo")')"
check "replaced entry has the new values" "personal|redo.example.com" "$(reg x '(lambda u: u["profile"] + "|" + u["hostname"])(next(u for u in d["units"] if u["name"] == "redo"))')"
check "other entries are kept" "home2 openworld tutor web" "$(reg x '" ".join(sorted(u["name"] for u in d["units"] if u["name"] != "redo"))')"

# Recreating a removed Unit replaces its entry.
git -C "$REPO" worktree remove --force "$TMP/units/redo"
run redo --profile personal --hostname redo2.example.com > /dev/null
check "recreated Unit is not duplicated" "1" "$(reg x 'sum(1 for u in d["units"] if u["name"] == "redo")')"
check "recreated Unit entry is updated" "redo2.example.com" "$(reg x 'next(u for u in d["units"] if u["name"] == "redo")["hostname"]')"

# Malformed registry: backed up, then replaced by a fresh one; creation still succeeds.
printf '{"version": 1, "units": [ {"name": "broken"' > "$REG"
run broken --profile academy --hostname broken.example.com > "$TMP/broken.txt" 2> "$TMP/broken.err"
check "Unit is created with a malformed registry" "yes" "$([ -f "$TMP/units/broken/.env" ] && echo yes || echo no)"
grep -q "saved a copy" "$TMP/broken.err" && ok "malformed registry prints a warning" || fail "malformed registry prints a warning"
BACKUP="$(find "$TMP/units" -maxdepth 1 -name 'units-registry.json.invalid-*' | head -n 1)"
check "malformed registry is backed up" '{"version": 1, "units": [ {"name": "broken"' "$(cat "$BACKUP" 2>/dev/null)"
check "new registry holds the new Unit" "broken" "$(reg x '" ".join(u["name"] for u in d["units"])')"

# Registry path is a directory: left alone, warning, creation still succeeds.
mv "$REG" "$TMP/reg-saved.json"; mkdir "$REG"
run regdir --profile academy --hostname regdir.example.com > /dev/null 2> "$TMP/regdir.err"
check "Unit is created when the registry cannot be written" "yes" "$([ -f "$TMP/units/regdir/.env" ] && echo yes || echo no)"
grep -q "warning:" "$TMP/regdir.err" && ok "unwritable registry prints a warning" || fail "unwritable registry prints a warning"
rmdir "$REG"; mv "$TMP/reg-saved.json" "$REG"

# No python3: warning, creation still succeeds, registry unchanged.
mkdir -p "$TMP/nopy"
for c in bash git grep sed awk cut tr sort seq head tail openssl od mkdir cat dirname stat date mktemp chmod mv cp rm find wc env; do
    p="$(command -v "$c" 2>/dev/null)" && ln -sf "$p" "$TMP/nopy/$c"
done
cp "$REG" "$TMP/reg-before.json"
if PATH="$TMP/nopy" run nopy --profile academy --hostname nopy.example.com > /dev/null 2> "$TMP/nopy.err"; then
    check "Unit is created without python3" "yes" "$([ -f "$TMP/units/nopy/.env" ] && echo yes || echo no)"
else
    fail "Unit is created without python3"
fi
grep -q "python3 not found" "$TMP/nopy.err" && ok "missing python3 prints a warning" || fail "missing python3 prints a warning"
cmp -s "$REG" "$TMP/reg-before.json" && ok "registry unchanged without python3" || fail "registry unchanged without python3"

echo ""
if [ "$failures" -gt 0 ]; then echo "$failures check(s) failed"; exit 1; fi
echo "all checks passed"
