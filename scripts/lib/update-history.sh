# Update history for update.sh (sourced). Each update of this install is
# recorded in the system_updates table (migration 162) and listed to admins in
# the System tab. Recording is best effort: it never changes the outcome of an
# update.

# One line per first-parent commit in <from>..<to>, newest first, at most 50:
#   <short sha> TAB <PR number or empty> TAB <title>
# A GitHub merge commit ("Merge pull request #136 from owner/branch") gives
# the PR number and takes its title from the commit body (the PR title), or the
# branch name. A squash merge ("Title (#136)") gives the number too. Any other
# commit gives its subject.
allerac_update_changes() {
    local from="$1" to="$2"
    if [ -z "$from" ] || [ -z "$to" ] || [ "$from" = "$to" ]; then
        return 0
    fi
    git log --first-parent -n 50 --format='%h%x1f%s%x1f%b%x1e' "$from..$to" 2>/dev/null \
        | awk -v RS="$(printf '\036')" -v FS="$(printf '\037')" '
            {
                sha = $1; subject = $2; body = $3
                sub(/^[\n]+/, "", sha)
                if (sha == "" || subject == "") next
                pr = ""; title = subject
                if (subject ~ /^Merge pull request #[0-9]+ from /) {
                    rest = subject
                    sub(/^Merge pull request #/, "", rest)
                    pr = rest; sub(/ .*/, "", pr)
                    branch = rest; sub(/^[0-9]+ from /, "", branch); sub(/^[^\/]*\//, "", branch)
                    title = branch
                    n = split(body, lines, "\n")
                    for (i = 1; i <= n; i++) if (lines[i] ~ /[^ \t\r]/) { title = lines[i]; break }
                } else if (subject ~ / \(#[0-9]+\)$/) {
                    pr = subject; sub(/.* \(#/, "", pr); sub(/\)$/, "", pr)
                    sub(/ \(#[0-9]+\)$/, "", title)
                }
                gsub(/[\t\r]/, " ", title)
                print sha "\t" pr "\t" title
            }'
}

# The INSERT, run by psql with these variables (all text):
#   started (epoch seconds), from_commit, to_commit, status (succeeded|failed),
#   stage, release, backup, trigger, changes (lines of allerac_update_changes).
# psql quotes each :'variable' as a literal, so no value is ever SQL.
allerac_update_history_sql() {
    cat <<'SQL'
INSERT INTO system_updates
  (started_at, finished_at, from_commit, to_commit, status, failed_stage, release, backup_file, triggered_by, changes)
SELECT to_timestamp(:'started'::bigint), NOW(),
       NULLIF(:'from_commit', ''), NULLIF(:'to_commit', ''), :'status',
       NULLIF(:'stage', ''), NULLIF(:'release', ''), NULLIF(:'backup', ''), NULLIF(:'trigger', ''),
       COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
                  'sha', split_part(line, E'\t', 1),
                  'pr', NULLIF(split_part(line, E'\t', 2), '')::int,
                  'title', split_part(line, E'\t', 3)) ORDER BY n)
         FROM regexp_split_to_table(:'changes', E'\n') WITH ORDINALITY AS t(line, n)
         WHERE line <> ''
       ), '[]'::jsonb);
SQL
}

# How the update was started: ALLERAC_UPDATE_TRIGGER when set (a scheduler can
# set e.g. "nightly" or "autodeploy"), "webhook" for a self-triggered deploy,
# "autodeploy" for a run started by a systemd service (systemd sets
# INVOCATION_ID, and child processes inherit it), else "manual". The System
# tab shows "autodeploy" as automatic.
allerac_update_trigger() {
    if [ -n "${ALLERAC_UPDATE_TRIGGER:-}" ]; then
        printf '%s' "$ALLERAC_UPDATE_TRIGGER" | tr 'A-Z' 'a-z' | tr -cd 'a-z0-9_-' | cut -c1-32
    elif [ "${SKIP_WEBHOOK_RESTART:-false}" = "true" ]; then
        printf 'webhook'
    elif [ -n "${INVOCATION_ID:-}" ]; then
        printf 'autodeploy'
    else
        printf 'manual'
    fi
}
