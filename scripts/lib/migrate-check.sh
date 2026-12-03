#!/usr/bin/env bash
# Helpers for `allerac migrate-check` (allerac.sh), which checks that an install
# moved to another machine still has all its data and can read its secrets.
# See docs/operations/move-to-another-machine.md.
# Tests: scripts/lib/migrate-check.test.sh (also run by Jest).
#
# A snapshot is a text file, one fact per line, '|' separated:
#   meta|<name>|<value>                    format, created, unit, commit, schema
#   rows|<table>|<count>                   every table in the public schema
#   migration|<name>                       every applied migration
#   secret|<table.column>|<total>|<ok>|<failed>
#                                          encrypted values found there, and how many
#                                          decrypt with the install's keys ("-" when the
#                                          app was not running to check them)
#   env|<KEY>                              a key set in the env file (never its value)
#   model|<name>                           an Ollama model present
#
# Report lines are <LEVEL>|<message>, LEVEL being OK, INFO, WARN or FAIL.

# Rows per table, then the applied migrations.
allerac_migrate_check_counts_sql() {
    cat <<'SQL'
SELECT 'rows', table_name,
       (xpath('/row/c/text()',
              query_to_xml(format('SELECT count(*) AS c FROM %I.%I', table_schema, table_name),
                           false, true, '')))[1]::text
  FROM information_schema.tables
 WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
 ORDER BY table_name;
SELECT 'SELECT ''migration'', name FROM public._migrations ORDER BY name'
 WHERE to_regclass('public._migrations') IS NOT NULL
\gexec
SQL
}

# Every encrypted value in the database, as <table.column>|<scheme>|<value>.
# AES-GCM values (encryption.service.ts) are found by their shape in any text
# column, so new columns are covered without changing this list. Telegram bot
# tokens use AES-CBC with their own key and live in one known column.
allerac_migrate_check_secrets_sql() {
    cat <<'SQL'
SELECT format('SELECT %L, ''gcm'', %I FROM %I.%I WHERE %I ~ %L',
              c.table_name || '.' || c.column_name, c.column_name,
              c.table_schema, c.table_name, c.column_name,
              '^[0-9a-f]{32}:[0-9a-f]{32}:[0-9a-f]*$')
  FROM information_schema.columns c
  JOIN information_schema.tables t
    ON t.table_schema = c.table_schema AND t.table_name = c.table_name
 WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
   AND c.data_type IN ('text', 'character varying')
 ORDER BY c.table_name, c.column_name
\gexec
SELECT format('SELECT %L, ''cbc'', bot_token FROM public.telegram_bot_configs WHERE bot_token ~ %L',
              'telegram_bot_configs.bot_token', '^[0-9a-f]{32}:[0-9a-f]+$')
 WHERE to_regclass('public.telegram_bot_configs') IS NOT NULL
\gexec
SQL
}

# Asks the configured embedding model for one embedding, from inside the app
# container (same network, same settings as the app). Prints one line:
#   SKIP <provider> | OK <model> <dimensions> <ms> <expected dimensions> | ERR <message>
allerac_migrate_check_embed_js() {
    cat <<'JS'
const provider = process.env.EMBEDDING_PROVIDER || 'ollama';
if (provider !== 'ollama') { console.log('SKIP ' + provider); process.exit(0); }
const base = process.env.OLLAMA_BASE_URL || 'http://ollama:11434';
const model = process.env.EMBEDDING_MODEL || 'embeddinggemma';
const started = Date.now();
fetch(base + '/api/embed', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model, input: 'allerac migrate-check' }),
  signal: AbortSignal.timeout(120000),
})
  .then((r) => r.json())
  .then((j) => {
    const v = j.embeddings && j.embeddings[0];
    if (!v) { console.log('ERR ' + model + ': ' + (j.error || 'no embedding returned')); return; }
    console.log('OK ' + model + ' ' + v.length + ' ' + (Date.now() - started) + ' ' + (process.env.EMBEDDING_DIMENSIONS || '768'));
  })
  .catch((e) => console.log('ERR ' + model + ' at ' + base + ': ' + e.message));
JS
}

# Compare a snapshot taken before the move with one taken now.
# Prints report lines; returns 1 when something was lost or cannot be read.
allerac_migrate_check_compare() {
    awk -F'|' '
        function fail(m) { print "FAIL|" m; fails++ }
        function warn(m) { print "WARN|" m }
        function ok(m)   { print "OK|" m }
        function info(m) { print "INFO|" m }
        function add(list, item) { return list == "" ? item : list ", " item }
        FNR == 1 { file++ }
        file == 1 {
            if ($1 == "meta") smeta[$2] = $3
            else if ($1 == "rows") { srows[$2] = $3; sro[++srn] = $2 }
            else if ($1 == "migration") { smig[$2] = 1; smo[++smn] = $2 }
            else if ($1 == "secret") { stot[$2] = $3; sfail[$2] = $5; sso[++ssn] = $2 }
            else if ($1 == "env") { senv[$2] = 1; seo[++sen] = $2 }
            else if ($1 == "model") { smod[$2] = 1; smdo[++smdn] = $2 }
            next
        }
        {
            if ($1 == "rows") drows[$2] = $3
            else if ($1 == "migration") dmig[$2] = 1
            else if ($1 == "secret") { dtot[$2] = $3; dok[$2] = $4; dfail[$2] = $5; dso[++dsn] = $2 }
            else if ($1 == "env") denv[$2] = 1
            else if ($1 == "model") dmod[$2] = 1
        }
        END {
            info("before: snapshot of " smeta["created"] ", commit " substr(smeta["commit"], 1, 7) ", schema " smeta["schema"])

            same = 0; more = 0; lost = 0
            for (i = 1; i <= srn; i++) {
                t = sro[i]
                if (!(t in drows)) { fail("table " t " is missing (" srows[t] " rows before)"); lost++; continue }
                if (drows[t] + 0 < srows[t] + 0) { fail("table " t ": " srows[t] " rows before, " drows[t] " now"); lost++ }
                else if (drows[t] + 0 > srows[t] + 0) more++
                else same++
            }
            added = 0
            for (t in drows) if (!(t in srows)) added++
            if (srn && !lost) {
                m = "rows: no table lost rows (" same " identical"
                if (more) m = m ", " more " with more: new activity or migrations"
                if (added) m = m ", " added " new tables"
                ok(m ")")
            }

            missing = 0
            for (i = 1; i <= smn; i++)
                if (!(smo[i] in dmig)) { fail("migration " smo[i] " was applied before, not now"); missing++ }
            newer = 0
            for (x in dmig) if (!(x in smig)) newer++
            if (smn && !missing) ok("migrations: all " smn " from before are applied" (newer ? ", plus " newer " newer" : ""))

            for (i = 1; i <= ssn; i++) {
                l = sso[i]
                if (!(l in dtot)) fail(l ": " stot[l] " encrypted values before, none now")
                else if (dtot[l] + 0 < stot[l] + 0) fail(l ": " stot[l] " encrypted values before, " dtot[l] " now")
            }
            good = 0; bad = 0; unchecked = 0
            for (i = 1; i <= dsn; i++) {
                l = dso[i]
                if (dok[l] == "-") { unchecked++; continue }
                good += dok[l]
                base = (l in sfail && sfail[l] != "-") ? sfail[l] + 0 : 0
                if (dfail[l] + 0 > base) {
                    m = l ": " dfail[l] " of " dtot[l] " do not decrypt with the keys of this install"
                    if (base) m = m " (" base " did not before either)"
                    else if (l in sfail && sfail[l] == "-") m = m " (not checked before)"
                    fail(m); bad++
                } else if (dfail[l] + 0 > 0) warn(l ": " dfail[l] " do not decrypt, as before the move")
            }
            if (unchecked) warn("secrets: " unchecked " locations not decrypted (the app is not running)")
            if (dsn && !bad && !unchecked) ok("secrets: " good " encrypted values decrypt with the keys of this install")
            if (!dsn && !ssn) info("secrets: no encrypted values found")

            gone = ""
            for (i = 1; i <= sen; i++) if (!(seo[i] in denv)) gone = add(gone, seo[i])
            if (gone != "") warn("env: set before, not set now: " gone)
            else if (sen) ok("env: every key set before is set now")

            gone = ""
            for (i = 1; i <= smdn; i++) if (!(smdo[i] in dmod)) gone = add(gone, smdo[i])
            if (gone != "") warn("models: present before, missing now: " gone)
            else if (smdn) ok("models: all " smdn " from before are present")

            exit (fails ? 1 : 0)
        }
    ' "$1" "$2"
}
