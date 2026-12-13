#!/usr/bin/env bash
# Schedule the Units inventory collector (scripts/units/units-inventory.sh collect)
# for the current user, without sudo.
#
#   scripts/units/install-collector-timer.sh status    [options]
#   scripts/units/install-collector-timer.sh install   [options] [--apply]
#   scripts/units/install-collector-timer.sh uninstall [options] [--apply]
#
# status     Read-only. Shows whether the schedule is installed, the method,
#            and the age of the inventory file.
# install    Adds (or updates) the schedule. Prints what it would do and
#            changes nothing unless --apply is given.
# uninstall  Removes the schedule. Prints what it would do and changes nothing
#            unless --apply is given. The inventory file is left as it is.
#
# Options:
#   --method cron|systemd   default cron. cron needs a crontab for this user and
#                           no sudo. systemd uses a systemd --user timer, which
#                           only runs while the user is logged in or has linger
#                           enabled (enabling linger needs sudo once).
#   --interval MINUTES      1-59, default 5
#   --server-name NAME      ALLERAC_SERVER_NAME for the scheduled runs
#                           (default: the value of ALLERAC_SERVER_NAME now, if set)
#   --main-dir PATH         main installation (default: the repository this
#                           script is in)
#   --units-dir PATH        registry directory (default $ALLERAC_UNITS_DIR, else
#                           ~/allerac-units)
#   --inventory-dir PATH    inventory directory (default
#                           $ALLERAC_UNITS_INVENTORY_DIR, else <units-dir>/inventory)
#   --apply                 really change the crontab or the user units
#
# The scheduled command runs the collector under flock, so a run that is still
# going makes the next one skip instead of overlapping. The collector itself
# writes units-inventory.json atomically (temp file + mv), so readers never see
# a partial file. Output of scheduled runs goes to <inventory-dir>/collector.log,
# trimmed to its last 500 lines. No .env file is read.
# See docs/operations/multi-unit.md, "Scheduling the collector".
set -euo pipefail

die() { echo "error: $*" >&2; exit 1; }

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COLLECTOR="$HERE/units-inventory.sh"
MARK_BEGIN="# BEGIN allerac-units-collector (managed by scripts/units/install-collector-timer.sh)"
MARK_END="# END allerac-units-collector"
UNIT_NAME=allerac-units-collector

CMD=status
case "${1:-}" in
    status|install|uninstall) CMD="$1"; shift ;;
    -h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    "") ;;
    *) die "unknown command: $1 (use status, install or uninstall; --help)" ;;
esac

METHOD=cron
INTERVAL=5
SERVER_NAME="${ALLERAC_SERVER_NAME:-}"
MAIN_DIR="$(cd "$HERE/../.." && pwd)"
UNITS_DIR="${ALLERAC_UNITS_DIR:-$HOME/allerac-units}"
INV_DIR="${ALLERAC_UNITS_INVENTORY_DIR:-}"
APPLY=0
while [ $# -gt 0 ]; do
    case "$1" in
        --method) METHOD="${2:-}"; shift 2 ;;
        --interval) INTERVAL="${2:-}"; shift 2 ;;
        --server-name) SERVER_NAME="${2:-}"; shift 2 ;;
        --main-dir) MAIN_DIR="${2:-}"; shift 2 ;;
        --units-dir) UNITS_DIR="${2:-}"; shift 2 ;;
        --inventory-dir) INV_DIR="${2:-}"; shift 2 ;;
        --apply) APPLY=1; shift ;;
        *) die "unknown option: $1" ;;
    esac
done

case "$METHOD" in cron|systemd) ;; *) die "--method must be cron or systemd" ;; esac
[[ "$INTERVAL" =~ ^[0-9]{1,2}$ ]] && [ "$((10#$INTERVAL))" -ge 1 ] && [ "$((10#$INTERVAL))" -le 59 ] \
    || die "--interval must be an integer from 1 to 59 (minutes)"
INTERVAL=$((10#$INTERVAL))
[ -z "$SERVER_NAME" ] || [[ "$SERVER_NAME" =~ ^[A-Za-z0-9._-]{1,63}$ ]] || die "--server-name must be a plain name (letters, digits, '.', '_', '-')"
[ -f "$COLLECTOR" ] || die "collector not found: $COLLECTOR"
case "$MAIN_DIR" in /*) ;; *) MAIN_DIR="$PWD/$MAIN_DIR" ;; esac
[ -d "$MAIN_DIR" ] || die "main installation $MAIN_DIR not found (use --main-dir)"
case "$UNITS_DIR" in /*) ;; *) UNITS_DIR="$PWD/$UNITS_DIR" ;; esac
INV_DIR="${INV_DIR:-$UNITS_DIR/inventory}"
case "$INV_DIR" in /*) ;; *) INV_DIR="$PWD/$INV_DIR" ;; esac

# Paths end up in a crontab line and in a shell command; refuse characters that
# would need quoting there or that cron treats specially (%).
for p in "$COLLECTOR" "$MAIN_DIR" "$UNITS_DIR" "$INV_DIR"; do
    [[ "$p" =~ ^[A-Za-z0-9/._-]+$ ]] || die "path '$p' has characters this script does not support (allowed: letters, digits, / . _ -)"
done

# cron starts jobs with a minimal PATH; docker may live in /usr/local/bin or snap.
RUN_PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin
FLOCK="$(command -v flock 2>/dev/null || echo /usr/bin/flock)"

LOG="$INV_DIR/collector.log"
LOCK="$INV_DIR/.collector.lock"
SYSTEMD_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

# The command run on every tick, for /bin/sh (cron) and systemd.
scheduled_command() {
    local env=""
    [ -z "$SERVER_NAME" ] || env="ALLERAC_SERVER_NAME=$SERVER_NAME "
    printf 'mkdir -p %s && cd %s && PATH=%s %sALLERAC_UNITS_DIR=%s ALLERAC_UNITS_INVENTORY_DIR=%s %s -n -E 0 %s /bin/bash %s collect --main-dir %s >> %s 2>&1; if [ -f %s ]; then tail -n 500 %s > %s.tmp && mv -f %s.tmp %s; fi' \
        "$INV_DIR" "$MAIN_DIR" "$RUN_PATH" "$env" "$UNITS_DIR" "$INV_DIR" "$FLOCK" "$LOCK" "$COLLECTOR" "$MAIN_DIR" "$LOG" "$LOG" "$LOG" "$LOG" "$LOG" "$LOG"
}

cron_block() {
    printf '%s\n' "$MARK_BEGIN"
    printf '*/%s * * * * %s\n' "$INTERVAL" "$(scheduled_command)"
    printf '%s\n' "$MARK_END"
}

# Current crontab of this user (empty if there is none).
read_crontab() {
    local out rc=0
    command -v crontab >/dev/null 2>&1 || die "crontab is not installed; use --method systemd"
    out="$(crontab -l 2>&1)" || rc=$?
    if [ "$rc" -ne 0 ]; then
        case "$out" in
            *"no crontab for"*) out="" ;;
            *) die "cannot read the crontab: $out" ;;
        esac
    fi
    [ -z "$out" ] || printf '%s\n' "$out"
}

# Lines outside (want=0) or inside (want=1) our managed block.
block_lines() {
    awk -v b="$MARK_BEGIN" -v e="$MARK_END" -v want="$1" '
        $0 == b { skip = 1; next }
        $0 == e { skip = 0; next }
        (skip ? 1 : 0) == want { print }
    '
}

without_block() { block_lines 0; }
only_block() { block_lines 1; }

systemd_installed() { [ -f "$SYSTEMD_DIR/$UNIT_NAME.timer" ] && [ -f "$SYSTEMD_DIR/$UNIT_NAME.service" ]; }

show_status() {
    local line
    echo "Collector:  $COLLECTOR"
    if command -v crontab >/dev/null 2>&1; then
        line="$(read_crontab | only_block)"
        if [ -n "$line" ]; then echo "cron:       installed"; printf '%s\n' "$line" | sed 's/^/            /'
        else echo "cron:       not installed"; fi
    else
        echo "cron:       crontab not available for this user"
    fi
    if systemd_installed; then
        echo "systemd:    unit files present in $SYSTEMD_DIR"
        if command -v systemctl >/dev/null 2>&1; then
            echo "            timer: $(systemctl --user is-enabled "$UNIT_NAME.timer" 2>/dev/null || true) / $(systemctl --user is-active "$UNIT_NAME.timer" 2>/dev/null || true)"
        fi
    else
        echo "systemd:    not installed"
    fi
    if command -v loginctl >/dev/null 2>&1; then
        echo "linger:     $(loginctl show-user "$(id -un)" -p Linger 2>/dev/null || echo unknown)"
    fi
    local inv="$INV_DIR/units-inventory.json"
    if [ -f "$inv" ]; then
        echo "inventory:  $inv (modified $(date -u -r "$inv" +%Y-%m-%dT%H:%M:%SZ), $(( $(date +%s) - $(stat -c %Y "$inv") )) s ago)"
    else
        echo "inventory:  $inv (missing)"
    fi
    [ ! -f "$LOG" ] || { echo "last log lines ($LOG):"; tail -n 3 "$LOG" | sed 's/^/            /'; }
    return 0
}

install_cron() {
    local current rest new
    current="$(read_crontab)"
    rest="$(printf '%s\n' "$current" | without_block | sed '/^$/d')"
    new="$( { [ -z "$rest" ] || printf '%s\n' "$rest"; cron_block; } )"
    echo "--- crontab block ---"
    cron_block
    if [ -n "$(printf '%s\n' "$current" | only_block)" ]; then
        echo "(replaces the existing allerac-units-collector block; other crontab lines are kept)"
    fi
    if [ "$APPLY" != 1 ]; then
        echo "(dry run: nothing changed; add --apply to install)"
        return 0
    fi
    printf '%s\n' "$new" | crontab - || die "could not write the crontab"
    echo "Installed: the collector runs every $INTERVAL min for user $(id -un)."
}

uninstall_cron() {
    local current new
    current="$(read_crontab)"
    if [ -z "$(printf '%s\n' "$current" | only_block)" ]; then
        echo "cron: not installed; nothing to remove"
        return 0
    fi
    new="$(printf '%s\n' "$current" | without_block)"
    if [ "$APPLY" != 1 ]; then
        echo "(dry run: would remove the allerac-units-collector block from the crontab; add --apply)"
        return 0
    fi
    if [ -z "$(printf '%s' "$new" | tr -d '[:space:]')" ]; then
        crontab -r 2>/dev/null || true
    else
        printf '%s\n' "$new" | crontab - || die "could not write the crontab"
    fi
    echo "Removed the allerac-units-collector block from the crontab."
}

service_unit() {
    cat <<EOF
[Unit]
Description=Allerac Units inventory collector

[Service]
Type=oneshot
ExecStart=/bin/sh -c '$(scheduled_command)'
EOF
}

timer_unit() {
    cat <<EOF
[Unit]
Description=Run the Allerac Units inventory collector every $INTERVAL min

[Timer]
OnBootSec=2min
OnUnitActiveSec=${INTERVAL}min
Persistent=true

[Install]
WantedBy=timers.target
EOF
}

install_systemd() {
    command -v systemctl >/dev/null 2>&1 || die "systemctl is not available; use --method cron"
    echo "--- $SYSTEMD_DIR/$UNIT_NAME.service ---"
    service_unit
    echo "--- $SYSTEMD_DIR/$UNIT_NAME.timer ---"
    timer_unit
    if [ "$APPLY" != 1 ]; then
        echo "(dry run: nothing changed; add --apply to install)"
        return 0
    fi
    mkdir -p "$SYSTEMD_DIR"
    service_unit > "$SYSTEMD_DIR/$UNIT_NAME.service"
    timer_unit > "$SYSTEMD_DIR/$UNIT_NAME.timer"
    systemctl --user daemon-reload || die "systemctl --user daemon-reload failed (no user session bus?)"
    systemctl --user enable --now "$UNIT_NAME.timer" || die "could not enable the timer"
    echo "Installed: the collector runs every $INTERVAL min for user $(id -un)."
    echo "Note: a user timer stops when the user has no session unless linger is enabled:"
    echo "  sudo loginctl enable-linger $(id -un)    # once, by a user with sudo"
}

uninstall_systemd() {
    if ! systemd_installed; then
        echo "systemd: not installed; nothing to remove"
        return 0
    fi
    if [ "$APPLY" != 1 ]; then
        echo "(dry run: would disable $UNIT_NAME.timer and remove its unit files; add --apply)"
        return 0
    fi
    if command -v systemctl >/dev/null 2>&1; then
        systemctl --user disable --now "$UNIT_NAME.timer" 2>/dev/null || true
    fi
    rm -f "$SYSTEMD_DIR/$UNIT_NAME.timer" "$SYSTEMD_DIR/$UNIT_NAME.service"
    if command -v systemctl >/dev/null 2>&1; then
        systemctl --user daemon-reload 2>/dev/null || true
    fi
    echo "Removed the $UNIT_NAME user timer."
}

case "$CMD" in
    status) show_status ;;
    install) "install_$METHOD" ;;
    uninstall) "uninstall_$METHOD" ;;
esac
