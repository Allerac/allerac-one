#!/usr/bin/env bash
# Host-side inventory of the Units on this machine, for the Units view.
#
#   scripts/units/units-inventory.sh [collect] [options]
#   scripts/units/units-inventory.sh register <name> [options]
#
# collect (default)  Reads the registry ($ALLERAC_UNITS_DIR/units-registry.json)
#                    and the main installation, observes each of them on this
#                    host and writes units-inventory.json atomically (temp file
#                    + mv, mode 644) into a dedicated inventory directory. It
#                    only reads: it never starts, stops or changes a Unit.
# register <name>    Adds an existing Unit to the registry (backfill for Units
#                    created before new-unit.sh wrote it). Same entry format and
#                    same atomic write as new-unit.sh. Replaces an entry with the
#                    same name.
#
# collect options:
#   --server-name N    name shown for this host (default $ALLERAC_SERVER_NAME, else the hostname)
#   --main-dir PATH    main installation (default $ALLERAC_MAIN_DIR, else $INSTALL_DIR, else ~/allerac-one)
#   --main-name N      name of the main installation (default allerac)
#   --main-env PATH    its env file (default <main-dir>/.env; allowlisted keys only)
#   --units-dir PATH   registry directory (default $ALLERAC_UNITS_DIR, else ~/allerac-units)
#   --inventory-dir P  where units-inventory.json goes (default $ALLERAC_UNITS_INVENTORY_DIR,
#                      else <units-dir>/inventory). Keep it a directory of its own:
#                      it is the directory that is later mounted read-only into the app.
#   --cron-backup-dir  host cron backups of the main installation
#                      (default $ALLERAC_CRON_BACKUP_DIR, else /home/allerac/backups)
#   --no-probe         do not request /api/v1/version of each Unit
#   --no-spend         do not read the LLM spend totals of each Unit
#   --dry-run|--stdout print the JSON instead of writing it
#
# register options (a value not given is read from the Unit's .env, allowlisted keys only):
#   --profile P --hostname H --port N --branch B
#   --worktree PATH    default <units-dir>/<name>
#   --env-file PATH    default <worktree>/.env
#   --created-at TS    ISO-8601 UTC, default now
#   --units-dir PATH   as above
#   --dry-run          print the entry and change nothing
#
# Never read or written: any .env value outside ALLERAC_UNIT, ALLERAC_PROFILE,
# ALLERAC_UNIT_MODE, APP_PORT, APP_URL, DEPLOY_BRANCH; backup contents; `docker inspect` output.
# The LLM spend totals come from one fixed SELECT run with `docker exec` in each
# Unit's running db container, in a read-only transaction, as the database user
# of that container (no password involved): only sums and counts come back,
# never a row, a user or a prompt.
# See docs/operations/multi-unit.md.
set -euo pipefail

die() { echo "error: $*" >&2; exit 1; }
warn() { echo "warning: $*" >&2; }

UNITS_DIR="${ALLERAC_UNITS_DIR:-$HOME/allerac-units}"
NAME_RE='^[a-z0-9][a-z0-9_-]{0,62}$'

CMD=collect
case "${1:-}" in
    collect|register) CMD="$1"; shift ;;
    -h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
esac

require_python() { command -v python3 >/dev/null 2>&1 || die "python3 is required"; }

# ── register ──────────────────────────────────────────────────────────────────
# Same allowlisted .env reader as new-unit.sh (one key, last assignment wins).
env_value() { { grep -E "^$2=" "$1" 2>/dev/null || true; } | tail -n 1 | cut -d= -f2- | tr -d '"'"'"; }

cmd_register() {
    local name="${1:-}"
    [ -n "$name" ] && [ "${name#-}" = "$name" ] || die "usage: units-inventory.sh register <name> [--profile P] [--hostname H] [--port N] [options]"
    shift
    local profile="" hostname_arg="" port="" branch="" worktree="" env_file="" created="" dry_run=0
    while [ $# -gt 0 ]; do
        case "$1" in
            --profile) profile="${2:-}"; shift 2 ;;
            --hostname) hostname_arg="${2:-}"; shift 2 ;;
            --port) port="${2:-}"; shift 2 ;;
            --branch) branch="${2:-}"; shift 2 ;;
            --worktree) worktree="${2:-}"; shift 2 ;;
            --env-file) env_file="${2:-}"; shift 2 ;;
            --created-at) created="${2:-}"; shift 2 ;;
            --units-dir) UNITS_DIR="${2:-}"; shift 2 ;;
            --dry-run) dry_run=1; shift ;;
            *) die "unknown option: $1" ;;
        esac
    done
    [[ "$name" =~ $NAME_RE ]] || die "invalid Unit name '$name' (lowercase letters, digits, '-', '_'; max 63 chars)"
    [ "$name" != allerac ] || die "'allerac' is the main installation, not a registered Unit"
    require_python

    worktree="${worktree:-$UNITS_DIR/$name}"
    case "$worktree" in /*) ;; *) worktree="$PWD/$worktree" ;; esac
    [ -d "$worktree" ] || die "worktree $worktree not found (use --worktree)"
    env_file="${env_file:-$worktree/.env}"

    # Values not given on the command line come from the Unit's .env (allowlisted keys only).
    if [ -f "$env_file" ] && [ -r "$env_file" ]; then
        local env_unit
        env_unit="$(env_value "$env_file" ALLERAC_UNIT)"
        if [ -n "$env_unit" ] && [ "$env_unit" != "$name" ]; then
            die "$env_file belongs to Unit '$env_unit', not '$name'"
        fi
        [ -n "$profile" ] || profile="$(env_value "$env_file" ALLERAC_PROFILE)"
        [ -n "$port" ] || port="$(env_value "$env_file" APP_PORT)"
        if [ -z "$hostname_arg" ]; then
            hostname_arg="$(env_value "$env_file" APP_URL | sed -E 's#^[a-zA-Z][a-zA-Z0-9+.-]*://##; s#[/:?].*$##')"
        fi
        [ -n "$branch" ] || branch="$(env_value "$env_file" DEPLOY_BRANCH)"
    fi
    [ -n "$branch" ] || branch="$(git -C "$worktree" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
    [ "$branch" != HEAD ] || branch=""
    branch="${branch:-unit/$name}"
    created="${created:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"

    [[ "$profile" =~ ^[a-z0-9_-]{1,32}$ ]] || die "profile missing or invalid (use --profile)"
    [[ "$hostname_arg" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] || die "hostname missing or not a DNS name like openworld.allerac.ai (use --hostname)"
    [[ "$port" =~ ^[0-9]{1,5}$ ]] && [ "$((10#$port))" -ge 1 ] && [ "$((10#$port))" -le 65535 ] || die "port missing or not an integer 1-65535 (use --port)"
    port=$((10#$port))
    [[ "$branch" =~ ^[A-Za-z0-9._/-]{1,200}$ ]] || die "invalid branch '$branch'"
    [[ "$created" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || die "--created-at must look like 2026-12-10T18:00:00Z"

    local registry="$UNITS_DIR/units-registry.json" entry
    entry="$(REG_NAME="$name" REG_PROFILE="$profile" REG_HOSTNAME="$hostname_arg" REG_PORT="$port" \
        REG_BRANCH="$branch" REG_WORKTREE="$worktree" REG_CREATED="$created" python3 -c '
import json, os
e = os.environ
print(json.dumps({
    "name": e["REG_NAME"],
    "profile": e["REG_PROFILE"],
    "hostname": e["REG_HOSTNAME"],
    "appPort": int(e["REG_PORT"]),
    "branch": e["REG_BRANCH"],
    "worktree": e["REG_WORKTREE"],
    "createdAt": e["REG_CREATED"],
}, indent=2))')" || die "could not build the registry entry"

    if [ "$dry_run" = 1 ]; then
        echo "--- registry entry for $registry (dry run, not written) ---"
        printf '%s\n' "$entry"
        return 0
    fi

    mkdir -p "$UNITS_DIR" 2>/dev/null || die "cannot create $UNITS_DIR"
    if [ -e "$registry" ] && ! printf '%s' "$(cat "$registry" 2>/dev/null)" | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(1)
ok = isinstance(d, dict) and isinstance(d.get("units", []), list) \
    and all(isinstance(u, dict) for u in d.get("units", [])) \
    and d.get("version", 1) == 1
sys.exit(0 if ok else 1)
' 2>/dev/null; then
        [ -f "$registry" ] && [ -r "$registry" ] || die "$registry is not a readable file; left unchanged"
        local backup
        backup="$registry.invalid-$(date -u +%Y%m%dT%H%M%SZ)"
        cp -p "$registry" "$backup" 2>/dev/null || die "$registry is not a valid registry and could not be backed up; left unchanged"
        warn "$registry is not a valid registry; saved a copy as $backup and started a new one"
    fi
    local tmp
    tmp="$(mktemp "$UNITS_DIR/.units-registry.XXXXXX" 2>/dev/null)" || die "cannot write in $UNITS_DIR"
    if printf '%s\n' "$entry" | python3 -c '
import json, os, sys
path = sys.argv[1]
entry = json.load(sys.stdin)
units = []
if os.path.exists(path):
    try:
        with open(path) as f:
            units = [u for u in json.load(f).get("units", []) if u.get("name") != entry["name"]]
    except Exception:
        units = []  # malformed: backed up above, start fresh
units.append(entry)
units.sort(key=lambda u: str(u.get("name", "")))
with open(sys.argv[2], "w") as f:
    json.dump({"version": 1, "units": units}, f, indent=2)
    f.write("\n")
' "$registry" "$tmp" 2>/dev/null && chmod 644 "$tmp" && mv -f "$tmp" "$registry"; then
        echo "Registry:  $registry (entry for '$name' written)"
    else
        rm -f "$tmp"
        die "could not update $registry"
    fi
}

# ── collect ───────────────────────────────────────────────────────────────────
cmd_collect() {
    local server="${ALLERAC_SERVER_NAME:-}" main_dir="${ALLERAC_MAIN_DIR:-${INSTALL_DIR:-$HOME/allerac-one}}"
    local main_name=allerac main_env="" inv_dir="${ALLERAC_UNITS_INVENTORY_DIR:-}"
    local cron_dir="${ALLERAC_CRON_BACKUP_DIR:-/home/allerac/backups}" probe=1 spend=1 dry_run=0
    while [ $# -gt 0 ]; do
        case "$1" in
            --server-name) server="${2:-}"; shift 2 ;;
            --main-dir) main_dir="${2:-}"; shift 2 ;;
            --main-name) main_name="${2:-}"; shift 2 ;;
            --main-env) main_env="${2:-}"; shift 2 ;;
            --units-dir) UNITS_DIR="${2:-}"; shift 2 ;;
            --inventory-dir) inv_dir="${2:-}"; shift 2 ;;
            --cron-backup-dir) cron_dir="${2:-}"; shift 2 ;;
            --no-probe) probe=0; shift ;;
            --no-spend) spend=0; shift ;;
            --dry-run|--stdout) dry_run=1; shift ;;
            *) die "unknown option: $1" ;;
        esac
    done
    [[ "$main_name" =~ $NAME_RE ]] || die "invalid --main-name '$main_name'"
    require_python
    inv_dir="${inv_dir:-$UNITS_DIR/inventory}"
    main_env="${main_env:-$main_dir/.env}"

    local json
    json="$(UI_SERVER="$server" UI_REGISTRY="$UNITS_DIR/units-registry.json" UI_MAIN_DIR="$main_dir" \
        UI_MAIN_NAME="$main_name" UI_MAIN_ENV="$main_env" UI_CRON_DIR="$cron_dir" UI_PROBE="$probe" UI_SPEND="$spend" \
        python3 - <<'PY'
import datetime, json, os, re, socket, subprocess, sys

NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,62}$")
HOST_RE = re.compile(r"^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$")
LABEL_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
ENV_ALLOW = ("ALLERAC_UNIT", "ALLERAC_PROFILE", "ALLERAC_UNIT_MODE", "APP_PORT", "APP_URL", "DEPLOY_BRANCH")
E = os.environ

def server_time_zone():
    tz = os.environ.get("ALLERAC_SERVER_TIMEZONE", "").strip() or "UTC"
    return tz if re.fullmatch(r"[A-Za-z0-9_+/-]{1,64}", tz) else "UTC"


SERVER_TZ = server_time_zone()
# With the V1 budget flag on, the month is the calendar month in the server time zone.
BUDGET_TZ_MONTH = os.environ.get("ALLERAC_V1_BUDGET_FALLBACK_ENABLED", "") == "true"
MONTH_START = (
    "(date_trunc('month', NOW() AT TIME ZONE '%s') AT TIME ZONE '%s')" % (SERVER_TZ, SERVER_TZ)
    if BUDGET_TZ_MONTH else "date_trunc('month', NOW())"
)



def warn(msg):
    print("warning: " + msg, file=sys.stderr)


def run(cmd, timeout):
    """Run a host command with no stdin; None if it cannot run or times out."""
    try:
        return subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, timeout=timeout, text=True,
                              errors="replace")
    except (OSError, subprocess.SubprocessError):
        return None


def iso(ts):
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def short(value, limit=64):
    return value[:limit] if isinstance(value, str) and value else None


def read_env(path):
    """Only the allowlisted keys; every other line is dropped unread."""
    out = {}
    try:
        f = open(path, encoding="utf-8", errors="replace")
    except OSError:
        return out
    with f:
        for line in f:
            line = line.strip()
            if line.startswith("export "):
                line = line[7:].lstrip()
            key, sep, val = line.partition("=")
            key = key.strip()
            if not sep or key not in ENV_ALLOW:
                continue
            val = val.strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in "\"'":
                val = val[1:-1]
            else:
                val = re.split(r"\s+#", val)[0].strip()
            out[key] = val[:200]
    return out


def unit_mode(env):
    """Normalized ALLERAC_UNIT_MODE: unset, empty or exact "public" -> "public";
    exact "private" -> "private"; anything else -> "invalid" (never silently public).
    The raw value is never written to the inventory."""
    if "ALLERAC_UNIT_MODE" not in env:
        return "public"
    raw = env["ALLERAC_UNIT_MODE"].strip()
    if raw == "" or raw == "public":
        return "public"
    if raw == "private":
        return "private"
    return "invalid"


def valid_port(value):
    if isinstance(value, bool):
        return None
    try:
        n = int(value)
    except (TypeError, ValueError):
        return None
    return n if 1 <= n <= 65535 else None


def host_of(url):
    if not url:
        return None
    from urllib.parse import urlparse
    try:
        host = urlparse(url if "://" in url else "//" + url).hostname
    except ValueError:
        return None
    host = (host or "").lower()
    return host if HOST_RE.match(host) else None


def git_info(worktree):
    branch = commit = None
    if not worktree or not os.path.isdir(worktree):
        return branch, commit
    r = run(["git", "-C", worktree, "rev-parse", "--abbrev-ref", "HEAD"], 10)
    if r and r.returncode == 0:
        b = r.stdout.strip()
        if b != "HEAD" and re.match(r"^[A-Za-z0-9._/-]{1,200}$", b):
            branch = b
    r = run(["git", "-C", worktree, "rev-parse", "--short", "HEAD"], 10)
    if r and r.returncode == 0 and re.match(r"^[0-9a-f]{4,40}$", r.stdout.strip()):
        commit = r.stdout.strip()
    return branch, commit


def containers_of(project):
    """(list, ok). Reads only Names, State and Status of `docker ps -a`."""
    r = run(["docker", "ps", "-a", "--filter", "label=com.docker.compose.project=" + project,
             "--format", "{{.Names}}\t{{.State}}\t{{.Status}}"], 30)
    if r is None or r.returncode != 0:
        return [], False
    out = []
    for line in r.stdout.splitlines():
        parts = line.split("\t")
        if len(parts) < 3:
            continue
        cname, state, status = parts[0].strip(), parts[1].strip().lower(), parts[2].strip()
        service = cname[len(project) + 1:] if cname.startswith(project + "-") else cname
        service = re.sub(r"-\d+$", "", service) or service
        if not LABEL_RE.match(service):
            continue
        if state not in ("running", "exited", "paused", "restarting", "created", "dead", "removing"):
            state = "unknown"
        low = status.lower()
        if "(unhealthy)" in low:
            health = "unhealthy"
        elif "(healthy)" in low:
            health = "healthy"
        elif "(health: starting)" in low:
            health = "starting"
        else:
            health = None
        out.append({"service": service, "state": state, "health": health,
                    "_done": state == "exited" and low.startswith("exited (0)"),
                    "_name": cname})
    out.sort(key=lambda c: c["service"])
    return out, True


def overall(containers, docker_ok):
    """running / degraded / stopped / unknown. One-shot services that exited 0
    (for example migrations) are listed but do not count."""
    if not docker_ok:
        return "unknown"
    live = [c for c in containers if not c["_done"]]
    if not live:
        return "stopped"
    up = [c for c in live if c["state"] == "running"]
    if not up:
        return "stopped"
    if len(up) < len(live) or any(c["health"] == "unhealthy" for c in up):
        return "degraded"
    return "running"


def probe_of(port):
    dead = {"reachable": False, "release": None, "commit": None, "builtAt": None}
    if E.get("UI_PROBE") != "1" or port is None:
        return dead
    r = run(["curl", "-fsS", "--max-time", "2", "http://127.0.0.1:%d/api/v1/version" % port], 6)
    if r is None or r.returncode != 0:
        return dead
    try:
        d = json.loads(r.stdout)
    except ValueError:
        d = None
    if not isinstance(d, dict):
        d = {}
    # /api/v1 responses wrap the payload as {"data": {...}}.
    if isinstance(d.get("data"), dict):
        d = d["data"]
    return {"reachable": True, "release": short(d.get("release")), "commit": short(d.get("commit")),
            "builtAt": short(d.get("builtAt"))}


# LLM spend of one Unit, from its own tokens_usage table. Columns that every
# version of the schema has, so a Unit that has not been updated yet still
# answers. Money is USD as each Unit priced it when the call was made.
SPEND_SQL = (
    "SELECT json_build_object("
    "'last24hUsd', COALESCE(SUM(estimated_cost_usd) FILTER (WHERE timestamp >= NOW() - INTERVAL '24 hours'), 0), "
    "'monthUsd', COALESCE(SUM(estimated_cost_usd) FILTER (WHERE timestamp >= " + MONTH_START + "), 0), " +
    "'monthRequests', COUNT(*) FILTER (WHERE timestamp >= " + MONTH_START + "), " +
    # Calendar day in the server time zone (V1 "today"); additive, older readers ignore it.
    "'todayUsd', COALESCE(SUM(estimated_cost_usd) FILTER (WHERE timestamp >= "
    "(date_trunc('day', NOW() AT TIME ZONE '%s') AT TIME ZONE '%s')), 0), " % (SERVER_TZ, SERVER_TZ) +
    "'providers', COALESCE((SELECT json_agg(p ORDER BY p.\"monthUsd\" DESC, p.provider) FROM ("
    "SELECT provider, COALESCE(SUM(estimated_cost_usd), 0) AS \"monthUsd\", COUNT(*) AS \"monthRequests\" "
    "FROM tokens_usage WHERE timestamp >= " + MONTH_START + " " +
    "GROUP BY provider ORDER BY 2 DESC LIMIT 16) p), '[]'::json)"
    ") FROM tokens_usage "
    "WHERE timestamp >= LEAST(NOW() - INTERVAL '24 hours', " + MONTH_START + ")"
)
PSQL = 'exec psql -X -q -A -t -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"'
MAX_USD = 1e9


def money(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    value = float(value)
    return round(value, 6) if 0 <= value <= MAX_USD else None


def count(value):
    return value if isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 10**12 else None


def spend_of(db_container):
    """LLM spend totals of a Unit, or None (no running db, an error, or anything unexpected)."""
    if E.get("UI_SPEND") != "1" or not db_container:
        return None
    r = run(["docker", "exec", "-e", "PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=5000",
             db_container, "sh", "-c", PSQL, "sh", SPEND_SQL], 20)
    if r is None or r.returncode != 0:
        return None
    try:
        # psql prints the one value alone (-A -t), though json_agg may wrap it over lines.
        d = json.loads(r.stdout.strip() or "null")
    except ValueError:
        d = None
    if not isinstance(d, dict):
        return None
    out = {"last24hUsd": money(d.get("last24hUsd")), "monthUsd": money(d.get("monthUsd")),
           "monthRequests": count(d.get("monthRequests"))}
    if any(v is None for v in out.values()):
        return None
    providers = []
    for p in d.get("providers") if isinstance(d.get("providers"), list) else []:
        if not isinstance(p, dict) or len(providers) >= 16:
            continue
        name, usd, reqs = p.get("provider"), money(p.get("monthUsd")), count(p.get("monthRequests"))
        if isinstance(name, str) and LABEL_RE.match(name) and usd is not None and reqs is not None:
            providers.append({"provider": name, "monthUsd": usd, "monthRequests": reqs})
    out["providers"] = providers
    today = money(d.get("todayUsd"))
    if today is not None:
        out["todayUsd"] = today
    return out


def newest_backup(dirs):
    best = None
    for path, forced in dirs:
        try:
            entries = list(os.scandir(path))
        except OSError:
            continue
        for ent in entries:
            n = ent.name
            if n.startswith(".") or not (n.endswith(".sql.gz") or n.endswith(".sql")):
                continue
            try:
                if not ent.is_file():
                    continue
                st = ent.stat()  # metadata only; contents are never opened
            except OSError:
                continue
            if forced:
                source = forced
            elif n.startswith("allerac-pre-update-"):
                source = "pre-update"
            elif n.startswith("allerac-backup-"):
                source = "in-app"
            else:
                source = "allerac.sh"
            if best is None or st.st_mtime > best[0]:
                best = (st.st_mtime, st.st_size, source)
    if best is None:
        return None
    return {"at": iso(best[0]), "source": best[2], "sizeBytes": best[1]}


def observe(row, project, backup_dirs):
    containers, ok = containers_of(project)
    branch, commit = git_info(row["worktree"])
    db = next((c["_name"] for c in containers if c["service"] == "db" and c["state"] == "running"), None)
    row.update({
        "branch": branch,
        "commit": commit,
        "status": overall(containers, ok),
        "containers": [{k: v for k, v in c.items() if not k.startswith("_")} for c in containers],
        "lastBackup": newest_backup(backup_dirs),
        "probe": probe_of(row["appPort"]),
        "spend": spend_of(db),
    })
    return row


def main():
    server = E.get("UI_SERVER", "").strip()
    if server and not re.match(r"^[A-Za-z0-9._-]{1,63}$", server):
        warn("ALLERAC_SERVER_NAME is not a plain name; using the hostname")
        server = ""
    if not server:
        server = re.sub(r"[^A-Za-z0-9._-]", "", socket.gethostname().split(".")[0])[:63] or "unknown"

    main_dir = E["UI_MAIN_DIR"]
    main_name = E["UI_MAIN_NAME"]
    menv = read_env(E["UI_MAIN_ENV"])
    project = menv.get("ALLERAC_UNIT", "")
    project = project if NAME_RE.match(project) else main_name
    profile = menv.get("ALLERAC_PROFILE", "")
    rows = []

    main_row = {
        "name": main_name,
        "role": "main",
        "profile": profile if re.match(r"^[a-z0-9_-]{1,32}$", profile) else "all",
        "appPort": valid_port(menv.get("APP_PORT")) or 8080,
        "hostname": host_of(menv.get("APP_URL", "")),
        "worktree": main_dir,
        "mode": unit_mode(menv),
    }
    main_dirs = [(os.path.join(main_dir, "backups"), None), (E["UI_CRON_DIR"], "cron")]
    try:
        rows.append(observe(main_row, project, main_dirs))
    except Exception as exc:  # one failing row never aborts the run
        warn("could not inspect the main installation: %s" % type(exc).__name__)
        main_row.update({"branch": None, "commit": None, "status": "unknown", "containers": [],
                         "lastBackup": None, "probe": probe_of(None), "spend": None})
        rows.append(main_row)

    reg = E["UI_REGISTRY"]
    entries = []
    if os.path.exists(reg):
        try:
            with open(reg, encoding="utf-8") as f:
                data = json.load(f)
            if not isinstance(data, dict) or data.get("version", 1) != 1 or not isinstance(data.get("units", []), list):
                raise ValueError("unexpected shape")
            entries = data.get("units", [])
        except (OSError, ValueError) as exc:
            warn("%s is not a valid registry (%s); listing only the main installation" % (reg, type(exc).__name__))
    seen = {main_name}
    for e in entries:
        name = e.get("name") if isinstance(e, dict) else None
        port = valid_port(e.get("appPort")) if isinstance(e, dict) else None
        if not isinstance(name, str) or not NAME_RE.match(name) or port is None:
            warn("skipping a registry entry with an invalid name or port")
            continue
        if name in seen:
            warn("skipping registry entry '%s': name already listed" % name)
            continue
        seen.add(name)
        wt = e.get("worktree") if isinstance(e.get("worktree"), str) and e["worktree"].startswith("/") else None
        host = e.get("hostname")
        row = {
            "name": name,
            "role": "unit",
            "profile": short(e.get("profile"), 32),
            "appPort": port,
            "hostname": host if isinstance(host, str) and HOST_RE.match(host) else None,
            "worktree": wt,
            # Mode from the Unit's own .env (allowlisted key only); missing .env = public.
            "mode": unit_mode(read_env(os.path.join(wt, ".env"))) if wt else "public",
        }
        bdirs = []
        if wt:
            bdirs.append((os.path.join(wt, "backups", name), None))
        bdirs.append((os.path.join(main_dir, "backups", name), None))
        try:
            rows.append(observe(row, name, bdirs))
        except Exception as exc:
            warn("could not inspect Unit '%s': %s" % (name, type(exc).__name__))
            row.update({"branch": None, "commit": None, "status": "unknown", "containers": [],
                        "lastBackup": None, "probe": probe_of(None), "spend": None})
            rows.append(row)

    order = ["name", "role", "profile", "appPort", "hostname", "branch", "commit", "status",
             "worktree", "containers", "lastBackup", "probe", "spend", "mode"]
    units = [rows[0]] + sorted(rows[1:], key=lambda r: r["name"])
    doc = {
        "schemaVersion": 1,
        "server": server,
        "generatedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "units": [{k: r[k] for k in order} for r in units],
    }
    print(json.dumps(doc, indent=2))


main()
PY
    )" || die "could not build the inventory"

    if [ "$dry_run" = 1 ]; then
        printf '%s\n' "$json"
        return 0
    fi
    local out="$inv_dir/units-inventory.json" tmp
    mkdir -p "$inv_dir" 2>/dev/null || die "cannot create $inv_dir"
    [ ! -d "$out" ] || die "$out is a directory"
    tmp="$(mktemp "$inv_dir/.units-inventory.XXXXXX" 2>/dev/null)" || die "cannot write in $inv_dir"
    if printf '%s\n' "$json" > "$tmp" && chmod 644 "$tmp" && mv -f "$tmp" "$out"; then
        echo "Inventory: $out"
    else
        rm -f "$tmp"
        die "could not write $out"
    fi
}

case "$CMD" in
    register) cmd_register "$@" ;;
    collect) cmd_collect "$@" ;;
esac
