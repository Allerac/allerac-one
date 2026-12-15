#!/usr/bin/env bash
# Tests for units-inventory.sh with fake docker, git and curl on PATH (no Docker, no network).
#   bash scripts/units/units-inventory.test.sh
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/units-inventory.sh"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
failures=0
ok()   { echo "ok   - $1"; }
fail() { echo "FAIL - $1"; failures=$((failures + 1)); }
check() { if [ "$2" = "$3" ]; then ok "$1"; else fail "$1: expected '$2', got '$3'"; fi; }

UNITS="$TMP/units"
MAIN="$TMP/main"
INV="$UNITS/inventory/units-inventory.json"
REG="$UNITS/units-registry.json"
CRON="$TMP/cron-backups"
FAKE="$TMP/fake"          # data the fake commands answer from
BIN="$TMP/bin"
SECRET="s3cr3t-VALUE-must-never-leak"
mkdir -p "$UNITS" "$MAIN/backups" "$CRON" "$FAKE"/{docker,git,curl} "$BIN"
: > "$FAKE/calls.log"

# ── Fake commands ─────────────────────────────────────────────────────────────
cat > "$BIN/docker" <<'FAKE'
#!/usr/bin/env bash
# Logs the call and whether stdin was /dev/null; refuses `inspect`.
echo "docker $* [stdin=$(readlink /proc/self/fd/0 2>/dev/null)]" >> "$FAKE_DIR/calls.log"
for a in "$@"; do [ "$a" = inspect ] && exit 99; done
# docker exec -e PGOPTIONS=... <container> sh -c <psql> sh <sql>: the spend query.
if [ "$1" = exec ]; then
    [ -f "$FAKE_DIR/docker/$4.spend" ] || exit 1
    cat "$FAKE_DIR/docker/$4.spend"
    exit 0
fi
project=""
for a in "$@"; do case "$a" in label=com.docker.compose.project=*) project="${a#*=}"; project="${project#*=}" ;; esac; done
[ -f "$FAKE_DIR/docker/$project.fail" ] && exit 1
[ -f "$FAKE_DIR/docker/$project.txt" ] && cat "$FAKE_DIR/docker/$project.txt"
exit 0
FAKE
cat > "$BIN/git" <<'FAKE'
#!/usr/bin/env bash
# git -C <dir> rev-parse (--abbrev-ref|--short) HEAD, answered from files named after the directory.
[ "$1" = -C ] || exit 129
d="$(basename "$2")"; shift 2
echo "git -C $d $*" >> "$FAKE_DIR/calls.log"
case "$*" in
    "rev-parse --abbrev-ref HEAD") f="$FAKE_DIR/git/$d.branch" ;;
    "rev-parse --short HEAD") f="$FAKE_DIR/git/$d.commit" ;;
    *) exit 129 ;;
esac
[ -f "$f" ] || { echo "fatal: not a git repository" >&2; exit 128; }
cat "$f"
FAKE
cat > "$BIN/curl" <<'FAKE'
#!/usr/bin/env bash
echo "curl $*" >> "$FAKE_DIR/calls.log"
url="${*: -1}"
port="${url#http://127.0.0.1:}"; port="${port%%/*}"
[ -f "$FAKE_DIR/curl/$port.json" ] || exit 7
cat "$FAKE_DIR/curl/$port.json"
FAKE
chmod +x "$BIN"/*
export FAKE_DIR="$FAKE"

run() { PATH="$BIN:$PATH" ALLERAC_UNITS_DIR="$UNITS" ALLERAC_SERVER_NAME=testhost bash "$SCRIPT" "$@"; }
collect() { run collect --main-dir "$MAIN" --cron-backup-dir "$CRON" "$@"; }
j() { python3 -c "import json,sys; d=json.load(open(sys.argv[1])); print($2)" "${3:-$INV}"; }
unit() { j x "(lambda u: $2)(next(u for u in d['units'] if u['name'] == '$1'))" "${3:-$INV}"; }
# pass <description> <command...>: ok when the command succeeds.
pass() { local d="$1"; shift; if "$@"; then ok "$d"; else fail "$d"; fi; }
refuses() { local name="$1"; shift; if run "$@" >/dev/null 2>&1; then fail "refuses $name"; else ok "refuses $name"; fi; }

# ── register ──────────────────────────────────────────────────────────────────
mkdir -p "$UNITS/openworld" "$UNITS/web" "$TMP/elsewhere/tutor"
refuses "an invalid name" register "Open World" --profile openworld --hostname a.example.com --port 8081
refuses "a name that starts with a dash" register --profile openworld
refuses "a name longer than 63 chars" register "$(printf 'a%.0s' $(seq 1 64))" --profile openworld --hostname a.example.com --port 8081 --worktree "$TMP/elsewhere/tutor"
refuses "the main installation name" register allerac --profile all --hostname a.example.com --port 8080 --worktree "$TMP/elsewhere/tutor"
refuses "port 0" register openworld --profile openworld --hostname a.example.com --port 0
refuses "port 65536" register openworld --profile openworld --hostname a.example.com --port 65536
refuses "a non-numeric port" register openworld --profile openworld --hostname a.example.com --port 80x1
refuses "a bad hostname" register openworld --profile openworld --hostname "not a host" --port 8081
refuses "a missing profile" register openworld --hostname a.example.com --port 8081
refuses "a missing worktree" register ghost --profile openworld --hostname a.example.com --port 8081
refuses "an unknown option" register openworld --bogus
check "refused registrations write nothing" "no" "$([ -e "$REG" ] && echo yes || echo no)"

run register openworld --profile openworld --hostname openworld.allerac.ai --port 8081 --dry-run > "$TMP/dry.txt"
pass "dry run prints the entry" grep -q '"name": "openworld"' "$TMP/dry.txt"
check "dry run writes no registry" "no" "$([ -e "$REG" ] && echo yes || echo no)"

run register openworld --profile openworld --hostname openworld.allerac.ai --port 8081 --branch unit/openworld > /dev/null
check "registry version" "1" "$(j x 'd["version"]' "$REG")"
check "entry fields" "name,profile,hostname,appPort,branch,worktree,createdAt" "$(j x '",".join(d["units"][0])' "$REG")"
check "entry values" "openworld|openworld|openworld.allerac.ai|8081|unit/openworld|$UNITS/openworld" \
    "$(j x '(lambda u: "|".join([u["name"], u["profile"], u["hostname"], str(u["appPort"]), u["branch"], u["worktree"]]))(d["units"][0])' "$REG")"
check "appPort is a number" "int" "$(j x 'type(d["units"][0]["appPort"]).__name__' "$REG")"
check "createdAt is ISO-8601 UTC" "yes" "$(j x '"yes" if __import__("re").fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", d["units"][0]["createdAt"]) else "no"' "$REG")"
check "registry is readable by others (644)" "644" "$(stat -c %a "$REG")"
check "no temp files left behind" "" "$(find "$UNITS" -maxdepth 1 -name '.units-registry.*')"

# Values missing on the command line come from the Unit's .env (allowlisted keys only).
cat > "$UNITS/web/.env" <<ENV
ALLERAC_UNIT=web
ALLERAC_PROFILE=alleracweb
DEPLOY_BRANCH=unit/alleracweb
APP_PORT=8082
APP_URL="https://alleracweb.allerac.ai/"
ENCRYPTION_KEY=$SECRET
POSTGRES_PASSWORD=$SECRET
ENV
run register web --created-at 2026-01-02T03:04:05Z > "$TMP/web.out"
check "register reads profile, port, hostname and branch from .env" "alleracweb|8082|alleracweb.allerac.ai|unit/alleracweb|2026-01-02T03:04:05Z" \
    "$(j x '(lambda u: "|".join([u["profile"], str(u["appPort"]), u["hostname"], u["branch"], u["createdAt"]]))(next(u for u in d["units"] if u["name"] == "web"))' "$REG")"
check "other entries are kept" "openworld web" "$(j x '" ".join(u["name"] for u in d["units"])' "$REG")"
check "a flag wins over .env" "9999" "$(run register web --port 9999 >/dev/null; j x 'next(u for u in d["units"] if u["name"] == "web")["appPort"]' "$REG")"
if grep -qF "$SECRET" "$REG" "$TMP/web.out"; then fail "register does not copy .env secrets"; else ok "register does not copy .env secrets"; fi

printf 'ALLERAC_UNIT=other\nALLERAC_PROFILE=academy\nAPP_PORT=8090\nAPP_URL=https://x.example.com\n' > "$TMP/elsewhere/tutor/.env"
refuses "an .env that belongs to another Unit" register tutor --worktree "$TMP/elsewhere/tutor"
printf 'ALLERAC_UNIT=tutor\nALLERAC_PROFILE=academy\nAPP_PORT=8083\nAPP_URL=https://tutor.example.com\n' > "$TMP/elsewhere/tutor/.env"
echo "unit/tutor" > "$FAKE/git/tutor.branch"
run register tutor --worktree "$TMP/elsewhere/tutor" > /dev/null
check "worktree outside the units dir, branch from .env or git" "$TMP/elsewhere/tutor|unit/tutor" \
    "$(j x '(lambda u: u["worktree"] + "|" + u["branch"])(next(u for u in d["units"] if u["name"] == "tutor"))' "$REG")"

# An existing entry with the same name is replaced, not duplicated.
run register web --profile personal --hostname web2.example.com --port 8082 > /dev/null
check "same name is replaced, not duplicated" "1" "$(j x 'sum(1 for u in d["units"] if u["name"] == "web")' "$REG")"
check "replaced entry has the new values" "personal|web2.example.com" "$(j x '(lambda u: u["profile"] + "|" + u["hostname"])(next(u for u in d["units"] if u["name"] == "web"))' "$REG")"

# Dry run with an existing registry leaves it unchanged.
cp "$REG" "$TMP/reg-before.json"
run register web --profile academy --hostname dry.example.com --port 8082 --dry-run > /dev/null
pass "dry run leaves an existing registry unchanged" cmp -s "$REG" "$TMP/reg-before.json"

# Malformed registry: backed up, then replaced by a fresh one.
printf '{"version": 1, "units": [ {"name": "broken"' > "$REG"
run register openworld --profile openworld --hostname openworld.allerac.ai --port 8081 > /dev/null 2> "$TMP/broken.err"
pass "malformed registry prints a warning" grep -q "saved a copy" "$TMP/broken.err"
BACKUP="$(find "$UNITS" -maxdepth 1 -name 'units-registry.json.invalid-*' | head -n 1)"
check "malformed registry is backed up" '{"version": 1, "units": [ {"name": "broken"' "$(cat "$BACKUP" 2>/dev/null)"
check "new registry holds the new Unit only" "openworld" "$(j x '" ".join(u["name"] for u in d["units"])' "$REG")"
rm -f "$BACKUP"

# Registry path is a directory: left alone, error.
rm -f "$REG"; mkdir "$REG"
refuses "a registry path that is a directory" register web --profile personal --hostname web2.example.com --port 8082
rmdir "$REG"

# No python3: clear error, nothing written.
mkdir -p "$TMP/nopy"
for c in bash grep sed cut tr date mktemp chmod mv cp rm cat dirname readlink basename git; do
    p="$(command -v "$c" 2>/dev/null)" && ln -sf "$p" "$TMP/nopy/$c"
done
if PATH="$TMP/nopy" ALLERAC_UNITS_DIR="$UNITS" "$(command -v bash)" "$SCRIPT" register web --profile personal --hostname web2.example.com --port 8082 > /dev/null 2> "$TMP/nopy.err"; then
    fail "register needs python3"
else
    pass "register needs python3 (clear error)" grep -q "python3 is required" "$TMP/nopy.err"
fi
check "no registry without python3" "no" "$([ -e "$REG" ] && echo yes || echo no)"

# ── collect ───────────────────────────────────────────────────────────────────
rm -rf "$UNITS"; mkdir -p "$UNITS"
cat > "$MAIN/.env" <<ENV
ALLERAC_UNIT=allerac
ALLERAC_PROFILE=all
APP_PORT=8080
APP_URL=https://one.example.com
DEPLOY_BRANCH=main
ENCRYPTION_KEY=$SECRET
POSTGRES_PASSWORD=$SECRET
ANTHROPIC_API_KEY=$SECRET
ENV

# Missing registry: only the main row.
collect --dry-run > "$TMP/main-only.json" 2> "$TMP/main-only.err"
check "missing registry gives only the main row" "allerac" "$(j x '" ".join(u["name"] for u in d["units"])' "$TMP/main-only.json")"
check "missing registry is not an error or a warning" "" "$(cat "$TMP/main-only.err")"
check "dry run writes nothing" "no" "$([ -e "$UNITS/inventory" ] && echo yes || echo no)"

# Fixtures: 5 Units in the registry.
for u in openworld:8081:openworld web:8082:alleracweb tutor:8083:academy barcelona:8084:personal ghost:8085:academy; do
    IFS=: read -r n p pr <<< "$u"
    mkdir -p "$UNITS/$n"
    run register "$n" --profile "$pr" --hostname "$n.example.com" --port "$p" --branch "unit/$n" > /dev/null
done
# running: every container up, one healthy, one-shot migrations exited 0
printf 'openworld-app\trunning\tUp 3 hours (healthy)\nopenworld-db\trunning\tUp 3 hours (healthy)\nopenworld-migrations\texited\tExited (0) 3 hours ago\n' > "$FAKE/docker/openworld.txt"
# degraded: one container is unhealthy, another has exited with an error
printf 'web-app\trunning\tUp 2 days (unhealthy)\nweb-db\trunning\tUp 2 days (healthy)\nweb-redis\texited\tExited (1) 5 minutes ago\n' > "$FAKE/docker/web.txt"
# stopped: containers exist but none is running
printf 'tutor-app\texited\tExited (137) 1 hour ago\ntutor-db\texited\tExited (0) 1 hour ago\n' > "$FAKE/docker/tutor.txt"
# unknown: docker fails for this project
: > "$FAKE/docker/barcelona.fail"
# ghost: registered but no container at all -> stopped
printf 'allerac-app\trunning\tUp 1 day (healthy)\nallerac-db\trunning\tUp 1 day (healthy)\nallerac-notifier\trunning\tUp 1 day\nallerac-prometheus-1\trestarting\tRestarting (1) 4 seconds ago\n' > "$FAKE/docker/allerac.txt"
echo main > "$FAKE/git/main.branch"; echo d2dcb7d > "$FAKE/git/main.commit"
echo unit/openworld > "$FAKE/git/openworld.branch"; echo 1a2b3c4 > "$FAKE/git/openworld.commit"
echo unit/alleracweb > "$FAKE/git/web.branch"; echo 9f8e7d6 > "$FAKE/git/web.commit"
echo HEAD > "$FAKE/git/tutor.branch"; echo abc1234 > "$FAKE/git/tutor.commit"   # detached
echo '{"data":{"release":"v1.2.3","commit":"1a2b3c4","builtAt":"2026-12-01T10:00:00Z","dbUrl":"postgres://leak","ENCRYPTION_KEY":"'"$SECRET"'"}}' > "$FAKE/curl/8081.json"
echo '{"release":"v1.2.0","commit":"9f8e7d6","builtAt":"2026-11-20T10:00:00Z"}' > "$FAKE/curl/8082.json"
echo '<html>not json</html>' > "$FAKE/curl/8083.json"
echo '{"data":{"release":"v1.3.0","commit":"d2dcb7d","builtAt":"2026-12-11T09:00:00Z"}}' > "$FAKE/curl/8080.json"
# Spend, as psql prints it (json_agg wraps the providers over several lines).
cat > "$FAKE/docker/allerac-db.spend" <<'SPEND'
{"last24hUsd" : 0.035908, "monthUsd" : 1.25, "monthRequests" : 42, "providers" : [{"provider":"anthropic","monthUsd":1.2,"monthRequests":30},
 {"provider":"gemini","monthUsd":0.05,"monthRequests":11},
 {"provider":"bad name","monthUsd":1,"monthRequests":1},
 {"provider":"openai","monthUsd":-3,"monthRequests":1},
 {"provider":"ollama","monthUsd":0,"monthRequests":1}]}
SPEND
echo '{"last24hUsd": 0, "monthUsd": 0.266, "monthRequests": 75, "providers": [], "prompt": "'"$SECRET"'"}' > "$FAKE/docker/openworld-db.spend"
echo 'ERROR:  relation "tokens_usage" does not exist' > "$FAKE/docker/web-db.spend"

# Backups: main (allerac.sh + pre-update + cron), openworld, nothing for the rest.
printf 'x%.0s' $(seq 1 100) > "$MAIN/backups/allerac-manual-2026-12-08_10-00-00.sql.gz"; touch -d '2026-12-08 10:00:00 UTC' "$MAIN/backups/allerac-manual-2026-12-08_10-00-00.sql.gz"
printf 'x%.0s' $(seq 1 200) > "$MAIN/backups/allerac-pre-update-2026-12-09_08-30-00.sql.gz"; touch -d '2026-12-09 08:30:00 UTC' "$MAIN/backups/allerac-pre-update-2026-12-09_08-30-00.sql.gz"
printf 'x%.0s' $(seq 1 300) > "$CRON/allerac-2026-12-10_02-30-00.sql.gz"; touch -d '2026-12-10 02:30:00 UTC' "$CRON/allerac-2026-12-10_02-30-00.sql.gz"
printf 'x%.0s' $(seq 1 999) > "$CRON/allerac-2026-12-11_02-30-00.sql.gz.tmp"; touch -d '2026-12-11 02:30:00 UTC' "$CRON/allerac-2026-12-11_02-30-00.sql.gz.tmp"
printf 'x%.0s' $(seq 1 999) > "$CRON/notes.txt"; touch -d '2026-12-11 03:30:00 UTC' "$CRON/notes.txt"
mkdir -p "$MAIN/backups/openworld"
printf 'x%.0s' $(seq 1 4096) > "$MAIN/backups/openworld/allerac-pre-update-2026-12-07_12-00-00.sql.gz"; touch -d '2026-12-07 12:00:00 UTC' "$MAIN/backups/openworld/allerac-pre-update-2026-12-07_12-00-00.sql.gz"
mkdir -p "$UNITS/openworld/backups/openworld"
printf 'x%.0s' $(seq 1 2048) > "$UNITS/openworld/backups/openworld/allerac-manual-2026-12-10_20-00-00.sql.gz"; touch -d '2026-12-10 20:00:00 UTC' "$UNITS/openworld/backups/openworld/allerac-manual-2026-12-10_20-00-00.sql.gz"

: > "$FAKE/calls.log"
collect > "$TMP/collect.out" 2> "$TMP/collect.err"
check "collect reports the file it wrote" "Inventory: $INV" "$(cat "$TMP/collect.out")"
check "collect prints no warnings with a healthy registry" "" "$(cat "$TMP/collect.err")"
check "inventory goes in its own directory" "units-inventory.json" "$(ls -A "$UNITS/inventory")"
check "inventory mode is 644" "644" "$(stat -c %a "$INV")"
check "inventory is valid JSON, schemaVersion 1" "1" "$(j x 'd["schemaVersion"]')"
check "server comes from ALLERAC_SERVER_NAME" "testhost" "$(j x 'd["server"]')"
check "generatedAt is ISO-8601 UTC" "yes" "$(j x '"yes" if __import__("re").fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", d["generatedAt"]) else "no"')"
check "main row first, Units sorted by name" "allerac barcelona ghost openworld tutor web" "$(j x '" ".join(u["name"] for u in d["units"])')"
check "main row: role, profile, port, hostname" "main|all|8080|one.example.com" "$(unit allerac '"|".join([u["role"], u["profile"], str(u["appPort"]), u["hostname"]])')"
check "unit rows have role unit" "unit" "$(unit openworld 'u["role"]')"
check "main branch and commit" "main|d2dcb7d" "$(unit allerac 'u["branch"] + "|" + u["commit"]')"
check "unit branch and commit" "unit/openworld|1a2b3c4" "$(unit openworld 'u["branch"] + "|" + u["commit"]')"

check "status running" "running" "$(unit openworld 'u["status"]')"
check "one-shot services that exited 0 are listed" "app:running:healthy db:running:healthy migrations:exited:None" "$(unit openworld '" ".join("%s:%s:%s" % (c["service"], c["state"], c["health"]) for c in u["containers"])')"
check "status degraded (unhealthy or failed container)" "degraded" "$(unit web 'u["status"]')"
check "unhealthy health is derived from Status" "unhealthy" "$(unit web 'next(c for c in u["containers"] if c["service"] == "app")["health"]')"
check "status stopped (nothing running)" "stopped" "$(unit tutor 'u["status"]')"
check "status unknown (docker failed)" "unknown|0" "$(unit barcelona 'u["status"] + "|" + str(len(u["containers"]))')"
check "registered Unit without containers is stopped" "stopped|0" "$(unit ghost 'u["status"] + "|" + str(len(u["containers"]))')"
check "main restarting container makes it degraded" "degraded" "$(unit allerac 'u["status"]')"
check "restarting container name drops the -1 suffix" "yes" "$(unit allerac '"yes" if any(c["service"] == "prometheus" and c["state"] == "restarting" for c in u["containers"]) else "no"')"
check "container without a healthcheck has health null" "None" "$(unit allerac 'next(c for c in u["containers"] if c["service"] == "notifier")["health"]')"
check "container entries only have service, state, health" "health,service,state" "$(unit web '",".join(sorted(u["containers"][0]))')"

check "git failure is null, not fatal (barcelona has no repo)" "None|None" "$(unit barcelona 'str(u["branch"]) + "|" + str(u["commit"])')"
check "detached HEAD gives a null branch but keeps the commit" "None|abc1234" "$(unit tutor 'str(u["branch"]) + "|" + str(u["commit"])')"

check "probe ok keeps only the allowlisted fields" "True|v1.2.3|1a2b3c4|2026-12-01T10:00:00Z|builtAt,commit,reachable,release" \
    "$(unit openworld '"|".join([str(u["probe"]["reachable"]), u["probe"]["release"], u["probe"]["commit"], u["probe"]["builtAt"], ",".join(sorted(u["probe"]))])')"
check "probe failure is reachable false" "False|None|None|None" "$(unit barcelona '"|".join([str(u["probe"]["reachable"]), str(u["probe"]["release"]), str(u["probe"]["commit"]), str(u["probe"]["builtAt"])])')"
check "probe answering with non-JSON is reachable with no version" "True|None" "$(unit tutor 'str(u["probe"]["reachable"]) + "|" + str(u["probe"]["release"])')"
check "main install is probed on its own port" "True|v1.3.0" "$(unit allerac 'str(u["probe"]["reachable"]) + "|" + u["probe"]["release"]')"
check "spend of the main installation" "0.035908|1.25|42" "$(unit allerac '"|".join(str(u["spend"][k]) for k in ("last24hUsd", "monthUsd", "monthRequests"))')"
check "spend providers keep only valid entries, in order" "anthropic:1.2:30 gemini:0.05:11 ollama:0.0:1" \
    "$(unit allerac '" ".join("%s:%s:%s" % (p["provider"], p["monthUsd"], p["monthRequests"]) for p in u["spend"]["providers"])')"
check "spend fields are allowlisted" "last24hUsd,monthRequests,monthUsd,providers" "$(unit openworld '",".join(sorted(u["spend"]))')"
check "spend of a Unit with no paid calls in the last 24 h" "0.0|0.266|75|0" "$(unit openworld '"|".join([str(u["spend"]["last24hUsd"]), str(u["spend"]["monthUsd"]), str(u["spend"]["monthRequests"]), str(len(u["spend"]["providers"]))])')"
check "spend is null when the query fails" "None" "$(unit web 'u["spend"]')"
check "spend is null when the db container is not running" "None" "$(unit tutor 'u["spend"]')"
check "spend is null when docker fails" "None" "$(unit barcelona 'u["spend"]')"
pass "probe runs on the host against 127.0.0.1" grep -q 'curl -fsS --max-time 2 http://127.0.0.1:8081/api/v1/version' "$FAKE/calls.log"

check "main last backup is the newest across folders (cron)" "2026-12-10T02:30:00Z|cron|300" "$(unit allerac 'u["lastBackup"]["at"] + "|" + u["lastBackup"]["source"] + "|" + str(u["lastBackup"]["sizeBytes"])')"
check "unit backup: newest of its own folders, labelled by name" "2026-12-10T20:00:00Z|allerac.sh|2048" "$(unit openworld 'u["lastBackup"]["at"] + "|" + u["lastBackup"]["source"] + "|" + str(u["lastBackup"]["sizeBytes"])')"
check "no backup is null" "None" "$(unit web 'u["lastBackup"]')"
check "last backup fields" "at,sizeBytes,source" "$(unit allerac '",".join(sorted(u["lastBackup"]))')"
# pre-update label, and a newer pre-update beats an older manual one
touch -d '2026-12-11 01:00:00 UTC' "$MAIN/backups/allerac-pre-update-2026-12-09_08-30-00.sql.gz"
rm "$CRON"/allerac-2026-12-10_02-30-00.sql.gz
collect --dry-run > "$TMP/c2.json" 2>/dev/null
check "pre-update source label" "2026-12-11T01:00:00Z|pre-update" "$(unit allerac 'u["lastBackup"]["at"] + "|" + u["lastBackup"]["source"]' "$TMP/c2.json")"
check ".tmp and unrelated files are ignored" "pre-update" "$(unit allerac 'u["lastBackup"]["source"]' "$TMP/c2.json")"

# docker is only asked to list, and to run the read-only spend query in running
# db containers; never inspect; stdin is /dev/null
if grep -q 'docker inspect' "$FAKE/calls.log"; then fail "docker inspect is never called"; else ok "docker inspect is never called"; fi
check "docker calls are ps -a with a project label or the spend query" "0" "$(grep '^docker ' "$FAKE/calls.log" | grep -v '^docker ps -a --filter label=com.docker.compose.project=.* --format {{.Names}}.*{{.State}}.*{{.Status}}' | grep -vc '^docker exec -e PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=5000 [a-z0-9_-]*-db sh -c exec psql .* sh SELECT json_build_object(' || true)"
check "docker ps was called once per project, in two collect runs" "12" "$(grep -c '^docker ps ' "$FAKE/calls.log")"
check "the spend query ran once per running db, in two collect runs" "allerac-db allerac-db openworld-db openworld-db web-db web-db" \
    "$(grep '^docker exec ' "$FAKE/calls.log" | awk '{print $8}' | sort | paste -sd ' ')"
check "docker calls have stdin on /dev/null" "0" "$(grep '^docker ' "$FAKE/calls.log" | grep -vc 'stdin=/dev/null\]' || true)"

# No secret anywhere in the output.
if grep -qF "$SECRET" "$INV" "$TMP/collect.out" "$TMP/collect.err" "$TMP/c2.json"; then fail "no .env secret in the inventory or output"; else ok "no .env secret in the inventory or output"; fi
if grep -qE 'postgres://|dbUrl|ENCRYPTION_KEY' "$INV"; then fail "probe extras (non-allowlisted fields) are dropped"; else ok "probe extras (non-allowlisted fields) are dropped"; fi

# Overwrite is atomic: no temp file left, the file stays valid, and the old content is replaced.
collect > /dev/null
check "no temp files left in the inventory dir" "units-inventory.json" "$(ls -A "$UNITS/inventory")"
check "second run still mode 644" "644" "$(stat -c %a "$INV")"
check "registry is not modified by collect" "5" "$(j x 'len(d["units"])' "$REG")"
# A reader holding the old file open keeps a consistent snapshot while it is replaced.
exec 9< "$INV"; collect > /dev/null
pass "an open reader keeps a complete file across a rewrite" python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "/proc/self/fd/9" 2>/dev/null
exec 9<&-

# --no-probe
collect --dry-run --no-probe > "$TMP/np.json" 2>/dev/null
check "--no-probe records everything unreachable" "False" "$(unit openworld 'u["probe"]["reachable"]' "$TMP/np.json")"

# --no-spend
: > "$FAKE/calls.log"
collect --dry-run --no-spend > "$TMP/ns.json" 2>/dev/null
check "--no-spend records no spend" "None" "$(unit allerac 'u["spend"]' "$TMP/ns.json")"
check "--no-spend runs no docker exec" "0" "$(grep -c '^docker exec ' "$FAKE/calls.log" || true)"

# A server name that is not a plain name falls back to the hostname; no name set -> hostname.
PATH="$BIN:$PATH" ALLERAC_UNITS_DIR="$UNITS" ALLERAC_SERVER_NAME='bad name;rm' bash "$SCRIPT" --main-dir "$MAIN" --cron-backup-dir "$CRON" --stdout > "$TMP/sn.json" 2> "$TMP/sn.err"
check "unusable server name falls back to the hostname" "$(hostname | cut -d. -f1 | tr -cd 'A-Za-z0-9._-')" "$(j x 'd["server"]' "$TMP/sn.json")"
pass "unusable server name prints a warning" grep -q "ALLERAC_SERVER_NAME" "$TMP/sn.err"
env -u ALLERAC_SERVER_NAME PATH="$BIN:$PATH" ALLERAC_UNITS_DIR="$UNITS" bash "$SCRIPT" --main-dir "$MAIN" --cron-backup-dir "$CRON" --stdout > "$TMP/sn2.json" 2>/dev/null
check "no server name uses the hostname (default subcommand)" "$(hostname | cut -d. -f1 | tr -cd 'A-Za-z0-9._-')" "$(j x 'd["server"]' "$TMP/sn2.json")"

# Custom inventory dir via env and flag.
PATH="$BIN:$PATH" ALLERAC_UNITS_DIR="$UNITS" ALLERAC_UNITS_INVENTORY_DIR="$TMP/inv-env" bash "$SCRIPT" --main-dir "$MAIN" --cron-backup-dir "$CRON" > /dev/null 2>&1
check "inventory dir from ALLERAC_UNITS_INVENTORY_DIR" "yes" "$([ -f "$TMP/inv-env/units-inventory.json" ] && echo yes || echo no)"
collect --inventory-dir "$TMP/inv-flag" > /dev/null 2>&1
check "inventory dir from --inventory-dir" "yes" "$([ -f "$TMP/inv-flag/units-inventory.json" ] && echo yes || echo no)"

# Malformed registry: collect warns, lists only the main install, and does not touch the registry.
cp "$REG" "$TMP/reg-good.json"
printf '{"version": 1, "units": [ {"name": "broken"' > "$REG"
collect --dry-run > "$TMP/mal.json" 2> "$TMP/mal.err"
check "malformed registry: only the main row" "allerac" "$(j x '" ".join(u["name"] for u in d["units"])' "$TMP/mal.json")"
pass "malformed registry prints a warning" grep -q "not a valid registry" "$TMP/mal.err"
check "malformed registry is left as it was" '{"version": 1, "units": [ {"name": "broken"' "$(cat "$REG")"
# Invalid entries are skipped, valid ones kept.
python3 - "$REG" <<'PY'
import json, sys
json.dump({"version": 1, "units": [
    {"name": "Bad Name", "appPort": 8000},
    {"name": "noport", "appPort": 99999},
    {"name": "allerac", "appPort": 8080},
    {"name": "fine", "profile": "academy", "hostname": "fine.example.com", "appPort": 8090, "worktree": "relative/path"},
]}, open(sys.argv[1], "w"))
PY
collect --dry-run > "$TMP/inv-bad.json" 2> "$TMP/inv-bad.err"
check "invalid registry entries are skipped" "allerac fine" "$(j x '" ".join(u["name"] for u in d["units"])' "$TMP/inv-bad.json")"
check "a relative worktree is dropped" "None" "$(unit fine 'u["worktree"]' "$TMP/inv-bad.json")"
cp "$TMP/reg-good.json" "$REG"

# Main name from a flag, project from the main .env.
printf 'ALLERAC_UNIT=napols\nAPP_PORT=8080\n' > "$TMP/main-napols.env"
printf 'napols-app\trunning\tUp 1 day (healthy)\n' > "$FAKE/docker/napols.txt"
collect --dry-run --main-name edinburgh --main-env "$TMP/main-napols.env" > "$TMP/mn.json" 2>/dev/null
check "main name flag and container project from its .env" "edinburgh|running" "$(unit edinburgh 'u["name"] + "|" + u["status"]' "$TMP/mn.json")"
check "main profile defaults to all, hostname to null" "all|None" "$(unit edinburgh 'u["profile"] + "|" + str(u["hostname"])' "$TMP/mn.json")"

# Failure on one Unit does not abort: an unreadable (directory) .env for main, bad worktree for a Unit.
check "a Unit with a missing worktree directory still gets a row" "yes" "$(python3 - "$REG" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
for u in d["units"]:
    if u["name"] == "web":
        u["worktree"] = "/nonexistent/web"
json.dump(d, open(sys.argv[1], "w"))
print("yes")
PY
)"
collect --dry-run > "$TMP/nowt.json" 2>/dev/null
check "missing worktree: row kept, git fields null" "None|None|degraded" "$(unit web 'str(u["branch"]) + "|" + str(u["commit"]) + "|" + u["status"]' "$TMP/nowt.json")"
check "other rows unaffected" "running" "$(unit openworld 'u["status"]' "$TMP/nowt.json")"

# No python3: clear error.
if PATH="$TMP/nopy" ALLERAC_UNITS_DIR="$UNITS" "$(command -v bash)" "$SCRIPT" --stdout > /dev/null 2> "$TMP/nopy2.err"; then
    fail "collect needs python3"
else
    pass "collect needs python3 (clear error)" grep -q "python3 is required" "$TMP/nopy2.err"
fi
refuses "an unknown collect option" collect --bogus
refuses "an invalid main name" collect --main-name "Bad Name" --stdout

echo ""
if [ "$failures" -gt 0 ]; then echo "$failures check(s) failed"; exit 1; fi
echo "all checks passed"
