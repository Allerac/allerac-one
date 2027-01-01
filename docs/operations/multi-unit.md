# Running several Units on one host

An **Allerac Unit** is one isolated Allerac stack: its own containers, its own
PostgreSQL volume, its own Docker network, its own host ports and its own
secrets. One host can run several Units, for example:

- the primary Unit (the classic install, with the shell executor, monitoring
  and Portainer), and
- one or more **lean public Units** that only serve a public agent, such as a
  website bot or a customer-facing bot, with no shell executor, no Docker
  socket and no host-level monitoring.

Units do not share data. Each Unit has its own users, conversations, memory and
settings, so a public bot cannot read the primary Unit's database.

## How it works

`docker-compose.yml` is parameterised by environment variables. With nothing
set, it resolves to exactly the same project name, container names, volume
names and services as before, so an existing install is unaffected.

| Variable | Default | Drives |
|---|---|---|
| `ALLERAC_UNIT` | `allerac` | Compose project name, every container name (`<unit>-app`, `<unit>-db`, ...) and every volume name (`<unit>_db_data`, ...). Lowercase letters, digits, `-`, `_`. |
| `ALLERAC_ENV_FILE` | `.env` | The env file loaded into the `app` container. Set it to the Unit's own file name. |
| `ALLERAC_PROFILE` / `ALLERAC_MODULES` | `all` | Optional modules enabled in this Unit ([modules-and-profiles.md](modules-and-profiles.md)). |
| `COMPOSE_FILE` | (unset) | `docker-compose.yml:docker-compose.public.yml` selects the lean public profile. |
| `APP_PORT`, `OLLAMA_PORT`, `DOCS_PORT`, `N8N_PORT`, `WEBHOOK_PORT`, `EXECUTOR_DEV_PORT`, `EXECUTOR_DEV_PORT_RANGE`, `NODE_EXPORTER_PORT`, `PROMETHEUS_PORT`, `LOKI_PORT`, `PORTAINER_PORT`, `GARMIN_WORKER_PORT`, `CADDY_HTTP_PORT`, `CADDY_HTTPS_PORT` | today's ports | Host side of every published port. Container ports never change. |
| `MONITORING_BIND`, `PORTAINER_BIND`, `N8N_BIND`, `EXECUTOR_DEV_PORTS_BIND` | `127.0.0.1` | Host interface for internal tools. |
| `APP_MEM_LIMIT` / `APP_CPUS`, `DB_MEM_LIMIT` / `DB_CPUS`, `OLLAMA_MEM_LIMIT` / `OLLAMA_CPUS` | `1G` / none, `512M` / none, `10g` / none | Optional resource limits (`0` CPUs = no limit). |
| `SKILLS_HOST_DIR`, `TELEGRAM_BOTS_FILE` | `./skills`, `./telegram-bots.json` | Bind mounts that are otherwise shared by every Unit in the same folder. |

The Docker network is always `<project>_default`, so Units cannot reach each
other's containers by name. Internal URLs use Compose service names (`app`,
`db`, `ollama`, `loki`, ...), which resolve inside each Unit's own network.
Published host ports are a different matter: anything published on all
interfaces (by default the app, docs and Ollama ports) is reachable from other
Units through the host, like from the rest of your network.

## Modules and profiles per Unit

Each Unit can run a different set of optional modules with `ALLERAC_PROFILE`
(`all`, `personal`, `openworld`, `alleracweb`, `academy`, `career`) or an explicit `ALLERAC_MODULES`
list. `install.sh`, `update.sh` and `allerac.sh` derive the module Compose
profiles from it (e.g. `health` for health-worker) and merge them with the
Unit's own `COMPOSE_PROFILES`; a `COMPOSE_PROFILES` set in the calling shell
wins as is. Plain `docker compose --env-file .env.<unit> up -d` does not do
this, so add `health` to `COMPOSE_PROFILES` there yourself. Public Units
should set `ALLERAC_PROFILE=openworld`, `alleracweb`, `academy` or `career` (nothing set means `all`,
which starts health-worker). Example env files live in `deploy/profiles/`.
See [modules-and-profiles.md](modules-and-profiles.md).

## Add a second Unit

Each Unit gets its own **git worktree** of this repository, checked out on its
own long-lived branch `unit/<name>`, with its own `.env`. A worktree shares the
git objects with the primary checkout but has its own files, so updating one
Unit (`git pull`, rebuild, bind-mounted files) never changes another.

```bash
cd ~/allerac-one && git fetch origin
scripts/units/new-unit.sh openworld --profile openworld --hostname openworld.allerac.ai --dry-run
scripts/units/new-unit.sh openworld --profile openworld --hostname openworld.allerac.ai
cd ~/allerac-units/openworld
docker compose config --services     # check what will run
docker compose up -d --build
curl -s http://localhost:8081/api/v1/version
git push -u origin unit/openworld    # publish the Unit branch once
```

`new-unit.sh` changes nothing outside the new worktree except the Units
registry (see below), and never starts or pushes anything. It:

- refuses names starting with `allerac` (reserved for the primary Unit, whose
  scripts match `allerac-*` containers), names already used by an env file,
  worktree, Compose project or volume, and a branch checked out elsewhere;
- creates `unit/<name>` from `origin/main` (or reuses an existing local
  or remote `unit/<name>`), in `~/allerac-units/<name>` (`--dir` to change);
- writes `.env` from `.env.unit.example` (mode 600) with **fresh** secrets,
  `ALLERAC_UNIT`, `ALLERAC_PROFILE`, `DEPLOY_BRANCH=unit/<name>`, `APP_URL`,
  closed registration, and every host port shifted by the first free offset
  (`APP_PORT=8081`, `8082`, ...; executor dev ports in blocks of 20);
- selects the lean public override, and for `openworld`/`alleracweb`/`academy`/`career` also
  `docker-compose.no-ollama.yml` (see below; `--with-ollama` to keep it,
  `--full` for every service).

### Units registry

After a Unit is created successfully, `new-unit.sh` adds it to the host
registry `$ALLERAC_UNITS_DIR/units-registry.json` (default
`~/allerac-units/units-registry.json`, mode 644). It lists the Units created on
this host and holds no secrets:

```json
{
  "version": 1,
  "units": [
    {
      "name": "tutor",
      "profile": "academy",
      "hostname": "tutor.allerac.ai",
      "appPort": 8083,
      "branch": "unit/tutor",
      "worktree": "/home/allerac/allerac-units/tutor",
      "createdAt": "2026-12-10T18:00:00Z"
    }
  ]
}
```

- `--dry-run` writes nothing; it prints the entry it would add.
- An existing entry with the same `name` is replaced, so a name never appears
  twice. Entries are sorted by name, and the file is replaced atomically.
- If the registry is not valid (invalid JSON or unexpected shape), the script
  saves a copy as `units-registry.json.invalid-<timestamp>`, starts a new
  registry with the new Unit and prints a warning.
- The registry is updated with `python3`. If `python3` is missing or the
  registry cannot be written, the script prints a warning and the Unit is
  still created.
- Units created before this registry existed are not listed automatically; add
  them with `units-inventory.sh register` (next section).

A new Unit's database has no account at all (the legacy `dev@local.host`
bootstrap admin is no longer created, see migration 140): the first account
registered on it becomes its admin.

Back up the new `.env`: it holds the only copy of that Unit's
`ENCRYPTION_KEY`. Never copy secrets between Units; a Unit cannot decrypt
another Unit's stored tokens, and that is the point.

Other rules:

- `EXECUTOR_SECRET` is still required on a lean Unit: it also authenticates
  internal calls (notifier → `/api/jobs/run`, service logs → `/api/log-submit`).
- The first account created on a new Unit becomes its admin (or import one,
  see *Move a domain into a Unit*). Registration is closed after that.
- Each Unit builds its own images. Expect build time and disk to grow per Unit.
- A Unit can still live in the primary checkout with `--env-file .env.<unit>`,
  but then both share files and `git pull`; prefer a worktree.

### Units inventory (host collector)

`scripts/units/units-inventory.sh` runs on the host, as the user that owns the
Units, and only reads. It has two subcommands.

**`register <name>`** adds an existing Unit to the registry (backfill), with the
same entry format, atomic write and malformed-file handling as `new-unit.sh`.
`<name>` must match `^[a-z0-9][a-z0-9_-]{0,62}$` and the port must be an integer
from 1 to 65535. An entry with the same name is replaced. Profile, port,
hostname and branch not given as flags are read from the Unit's `.env`
(`ALLERAC_PROFILE`, `APP_PORT`, `APP_URL`, `DEPLOY_BRANCH`; no other key is
read), and the script refuses an `.env` whose `ALLERAC_UNIT` is another name.
`--dry-run` prints the entry and writes nothing.

```bash
# Worktree at ~/allerac-units/<name> with its .env: nothing else to pass
scripts/units/units-inventory.sh register openworld --dry-run
scripts/units/units-inventory.sh register openworld

# Anything else: say it
scripts/units/units-inventory.sh register web --worktree /path/to/web \
  --profile alleracweb --hostname web.example.com --port 8082
```

**`collect`** (the default) writes `units-inventory.json` for the main
installation and every registered Unit. By default it goes to
`$ALLERAC_UNITS_DIR/inventory/` (`~/allerac-units/inventory/`), a directory of
its own, because that directory is what a later step mounts read-only into the
app. The file is replaced atomically (temp file + `mv`, mode 644), and the
registry is never modified. Run it by hand:

```bash
ALLERAC_SERVER_NAME=edinburgh scripts/units/units-inventory.sh --dry-run   # print only
ALLERAC_SERVER_NAME=edinburgh scripts/units/units-inventory.sh             # write the file
```

Per row (main installation first, then Units by name) it records: name, role
(`main` or `unit`), profile, app port, hostname, branch and short commit
(`git -C <worktree>`), an overall `status`, the containers (service, state,
health), the newest backup, a live probe and the LLM spend. Anything it cannot
determine is `null`; one Unit failing never stops the run.

- `status`: `running` (every container up, none unhealthy), `degraded` (some
  container is down, restarting or unhealthy), `stopped` (nothing running,
  including a registered Unit with no containers) or `unknown` (Docker could
  not be queried). One-shot services that exited with code 0, such as
  `migrations`, are listed but do not count.
- Containers come from `docker ps -a --filter label=com.docker.compose.project=<unit>`
  and only its names, state and status are read. `docker inspect` is never run,
  so no container environment variable is read by the collector.
- `lastBackup` (`at`, `source`, `sizeBytes`) is the newest `*.sql.gz` / `*.sql`
  file by modification time, found by file metadata only (contents are never
  read). Folders: `<main>/backups` (main installation, `source` `allerac.sh` or
  `pre-update`), `/home/allerac/backups` (main installation, host cron, `source`
  `cron`; override with `ALLERAC_CRON_BACKUP_DIR`), and `<unit worktree>/backups/<unit>`
  and `<main>/backups/<unit>` for a Unit. `null` when none is found. The in-app
  backup volume is not on a host path and is not scanned.
- `probe` is `curl http://127.0.0.1:<port>/api/v1/version` run on the host
  (Units publish on 127.0.0.1 only): `reachable` plus `release`, `commit` and
  `builtAt`, nothing else. `--no-probe` skips it.
- `spend` is the Unit's LLM spend from its own `tokens_usage` table:
  `last24hUsd` (rolling 24 hours, the window of the domain daily caps),
  `monthUsd` and `monthRequests` (since the 1st, UTC), and `providers` (this
  month by provider, most expensive first). It is USD as each Unit priced its
  calls, so a Unit that has not been updated to the current pricing still
  reports what its own version recorded. The collector reads it with one fixed
  `SELECT` run by `docker exec` in the Unit's running `db` container, as that
  container's database user over the local socket (no password is read or
  needed), in a read-only transaction with a 5 s statement timeout. Only sums
  and counts come back, never a row, a user or a prompt. `null` when the `db`
  container is not running or the query fails. `--no-spend` skips it, and then
  no `docker exec` is run at all.
- The only `.env` values read are `ALLERAC_UNIT`, `ALLERAC_PROFILE`, `APP_PORT`,
  `APP_URL` and `DEPLOY_BRANCH` of the main installation, line by line (the file
  is never sourced). No secret is copied.

Settings: `ALLERAC_SERVER_NAME` (name of this host, default its hostname),
`ALLERAC_MAIN_DIR` (main installation, default `$INSTALL_DIR`, else `~/allerac-one`),
`ALLERAC_UNITS_DIR`, `ALLERAC_UNITS_INVENTORY_DIR`; each also has a flag (see
`--help`). Running the collector on a schedule is a separate step: for now it
is a manual command, and a missing or stale file does not affect any Unit.

Sample of the output (shortened):

```json
{
  "schemaVersion": 1,
  "server": "edinburgh",
  "generatedAt": "2026-12-10T20:25:00Z",
  "units": [
    {
      "name": "openworld",
      "role": "unit",
      "profile": "openworld",
      "appPort": 8081,
      "hostname": "openworld.example.com",
      "branch": "unit/openworld",
      "commit": "1a2b3c4",
      "status": "running",
      "worktree": "/home/allerac/allerac-units/openworld",
      "containers": [{ "service": "app", "state": "running", "health": "healthy" }],
      "lastBackup": { "at": "2026-12-10T02:30:00Z", "source": "allerac.sh", "sizeBytes": 12345678 },
      "probe": { "reachable": true, "release": "v1.2.3", "commit": "1a2b3c4", "builtAt": "2026-12-01T10:00:00Z" },
      "spend": {
        "last24hUsd": 0.0359, "monthUsd": 0.266, "monthRequests": 75,
        "providers": [{ "provider": "gemini", "monthUsd": 0.2291, "monthRequests": 46 }]
      }
    }
  ]
}
```

### Enabling the Units view

The main installation can show the Units of its host in Monitor, through the
admin-only `GET /api/admin/units`. It is off by default. Turning it on is a
host change of the main installation only; never do it on a public Unit
(openworld, alleracweb, academy).

1. **Write the inventory** as the user that owns the Units, and check the file
   exists (see *Units inventory (host collector)*):

   ```bash
   ALLERAC_SERVER_NAME=edinburgh scripts/units/units-inventory.sh
   ls -ld ~/allerac-units/inventory ~/allerac-units/inventory/units-inventory.json
   ```

   The app runs as uid 1001 inside the container, so the inventory directory
   must be traversable by others and the file readable by others. The collector
   writes the file with mode 644 and creates the directory with the current
   umask, which gives 755 with the usual umask 022. Repeat the collector run
   whenever you want fresh data, or schedule it (see *Scheduling the
   collector* below).

2. **Add the optional override** `docker-compose.units-view.yml`. It mounts the
   inventory directory read-only into the `app` container at
   `/app/units-inventory` and mounts nothing else (no Docker socket, no backup
   folders). Add these lines to the **main** `.env`:

   ```bash
   # Only if the main .env has no COMPOSE_FILE line yet; otherwise append
   # ":docker-compose.units-view.yml" to the existing list.
   COMPOSE_FILE=docker-compose.yml:docker-compose.units-view.yml
   ALLERAC_UNITS_VIEW_ENABLED=true
   ALLERAC_SERVER_NAME=edinburgh
   # Optional, only if the collector writes somewhere else:
   # ALLERAC_UNITS_INVENTORY_HOST_DIR=/home/allerac/allerac-units/inventory
   ```

   `allerac.sh` and `update.sh` read `COMPOSE_FILE` from the env file, so later
   updates keep the override. If `COMPOSE_FILE` is set in the shell instead of
   the env file, it is not remembered by the scripts. The inventory directory
   must exist before the app starts (`create_host_path: false` makes Compose
   fail instead of creating an empty directory owned by root).

3. **Recreate the app container** so it gets the new mount and settings, from
   the main installation directory:

   ```bash
   docker compose up -d --no-deps app
   ```

   Use the same `-f` list if you run Compose by hand. Recreating `app` briefly
   interrupts the main installation; the other services are not touched.

4. **Check**: as an admin, `GET /api/admin/units` answers 200 with the Units.
   Without a session, or with the flag off, it answers 404.

To turn it off, remove `docker-compose.units-view.yml` from `COMPOSE_FILE`, set
`ALLERAC_UNITS_VIEW_ENABLED=false` (or remove it) and recreate `app` again.

### Scheduling the collector

By default the inventory is only as fresh as the last manual collector run.
`scripts/units/install-collector-timer.sh` schedules
`units-inventory.sh collect` for the current user, without sudo. Run it as the
user that owns the Units, from the main installation directory.

The default method is a **crontab** entry of that user. A systemd `--user`
timer is also supported (`--method systemd`), but it only keeps running after
logout or a reboot if linger is enabled for the user, and enabling linger needs
sudo once (`sudo loginctl enable-linger <user>`, run by a user with sudo). Use
cron unless there is a reason not to.

`install` and `uninstall` only print what they would do unless `--apply` is
given. The managed crontab entry sits between two marker comments, so running
`install` again replaces it and leaves every other crontab line alone.

Each scheduled run:

- runs the collector under `flock`, so if a run is still going the next tick
  skips instead of overlapping. The collector writes `units-inventory.json`
  atomically (temp file + `mv`), so the app never reads a partial file;
- reads the registry each time, so a Unit created by `new-unit.sh` (which
  registers it) shows up on the next run. A Unit created without `new-unit.sh`
  needs `units-inventory.sh register <name>` first;
- appends its output to `<inventory-dir>/collector.log`, trimmed to the last
  500 lines.

1. **Preview** (changes nothing):

   ```bash
   scripts/units/install-collector-timer.sh status
   scripts/units/install-collector-timer.sh install --server-name edinburgh
   ```

   Use the same server name as `ALLERAC_SERVER_NAME` of the main installation.
   Without it, scheduled runs use the hostname. `--interval MINUTES` (1-59,
   default 5) changes the interval.

2. **Install**:

   ```bash
   scripts/units/install-collector-timer.sh install --server-name edinburgh --apply
   crontab -l    # shows the allerac-units-collector block
   ```

3. **Verify**: wait for the next tick (up to 5 minutes), then

   ```bash
   scripts/units/install-collector-timer.sh status
   ls -l ~/allerac-units/inventory/units-inventory.json
   tail ~/allerac-units/inventory/collector.log
   ```

   `status` shows the installed schedule and how long ago the inventory was
   written. The UNITS tab picks up the new file on its next refresh.

4. **Remove**:

   ```bash
   scripts/units/install-collector-timer.sh uninstall            # preview
   scripts/units/install-collector-timer.sh uninstall --apply
   ```

   The inventory file is left as it is.

With systemd instead of cron:

```bash
scripts/units/install-collector-timer.sh install --method systemd --server-name edinburgh --apply
systemctl --user list-timers allerac-units-collector.timer
scripts/units/install-collector-timer.sh uninstall --method systemd --apply
```

The paths written into the schedule are absolute paths of the repository and
the home directory at install time. Paths with characters other than letters,
digits, `/`, `.`, `_` and `-` are refused. If the repository moves, run
`install --apply` again from the new location.

### Unit branches

`unit/<name>` is what that Unit runs. It is never deleted and never developed
on directly:

1. **Fixes and features go to `main` only**, through a PR from a feature
   branch, never straight to a Unit branch. That way every Unit gets them and
   the branches do not drift. `main` is the trunk and is what the primary
   Unit runs. (Until 2026-12-02 this role belonged to `development`, which was
   merged into `main` and retired.)
2. To update a Unit, open a PR `main` → `unit/<name>` and merge it
   (merge, not rebase: the branch is shared history).
3. On the host, run `cd ~/allerac-units/<name> && ./update.sh`, or let a
   host-side poller run it whenever the branch moves. It backs the Unit up
   and pulls `DEPLOY_BRANCH`, i.e. `unit/<name>`. `update.sh` refuses to run
   in a `unit/*` checkout whose `DEPLOY_BRANCH` points elsewhere, so it can
   never merge `main` into a Unit branch by accident.
4. Roll back: `git checkout` the previous commit printed by `update.sh` and
   restore the pre-update backup.

The only commits that belong on a Unit branch alone are that Unit's skill
files. **Skill file divergence:** the skills loader rewrites file-backed
system skills (e.g. `skills/openworld.md`) from the checkout on every start.
If a bot's skill was edited in the database (or `import-domain.sh` warns that
the file differs), commit the database text to `skills/<file>` on
`unit/<name>` by PR, then restart and run `import-domain.sh --verify-only`.
Otherwise the next restart silently reverts the bot's behaviour. When a later
`main` → `unit/<name>` PR conflicts on such a file, keep the Unit's
version unless the change is meant for that bot too.

The GitHub webhook auto-deploy stays on the primary Unit only.

### Cloudflare hostname

In Cloudflare Zero Trust → *Networks → Tunnels* → the host's tunnel →
*Public hostnames* → *Add*: subdomain `openworld`, domain `allerac.ai`, service
`http://localhost:<APP_PORT of the Unit>`. One tunnel serves every Unit; do
not start a second `cloudflared` per Unit. See *One hostname per Unit* below.

## Move a domain into a Unit

`scripts/units/export-domain.sh` and `import-domain.sh` move a public bot
(the service account behind `openworld` or `alleracweb`) from one Unit's database
to another. Conversation history is not copied.

```bash
cd ~/allerac-one   # source Unit
scripts/units/export-domain.sh --domain openworld --account <bot email> --unit-dir . --dry-run
scripts/units/export-domain.sh --domain openworld --account <bot email> --unit-dir . --out /tmp/openworld.json
cd ~/allerac-units/openworld
scripts/units/import-domain.sh /tmp/openworld.json --unit-dir . --dry-run
scripts/units/import-domain.sh /tmp/openworld.json --unit-dir .
scripts/units/import-domain.sh /tmp/openworld.json --unit-dir . --verify-only
shred -u /tmp/openworld.json   # it contains the account's password hash
```

(`--db-url postgresql://...` instead of `--unit-dir` talks to a database directly.)

Copied: the account (same id, email and password hash, never admin), its
domain access (remapped by slug), its API key **hash** rows (the widget token
keeps working), non-secret settings, domain model settings, instructions and
their versions, learned domain instructions (without conversation links),
the domain rate limit, the domain's default skill, every skill the account
owns or enabled, with their tool grants.

Not copied: conversations, memories, documents, and anything encrypted with
the source Unit's key (provider API keys, Telegram bot tokens, GitHub tokens).
Re-enter those in the new Unit.

Skills define the bot's behaviour, so the import compares a fingerprint of
each skill (content, metadata and tool grants) with the export and rolls back
on any difference; `--verify-only` repeats the check later. File-backed system
skills (e.g. `skills/openworld.md`) are matched by file name and overwritten
with the exported text. The loader rewrites them from the file on the next
start, so when the import warns that a file differs, commit the exported text
to that Unit branch's `skills/<file>` first. The importer refuses an account
that already exists in the target, and always creates the account as
**non-admin**: `export-domain.sh --allow-admin` only allows exporting an admin
account; the import demotes it and says so. Give the Unit its own admin
(the first account registered on it).

### Example: the alleracweb Unit

The same steps as openworld, for the text-only `alleracweb` bot (the allerac.ai
website chatbot; port offset and hostname are examples; `new-unit.sh` picks the
first free offset). Unit names starting with `allerac` are reserved for the
primary Unit, so the Unit is named `web` and its branch is set explicitly:

```bash
cd ~/allerac-one && git fetch origin
scripts/units/new-unit.sh web --profile alleracweb --hostname alleracweb.allerac.ai --branch unit/alleracweb --dry-run
scripts/units/new-unit.sh web --profile alleracweb --hostname alleracweb.allerac.ai --branch unit/alleracweb
cd ~/allerac-units/web
docker compose up -d --build
git push -u origin unit/alleracweb        # publish the Unit branch once
# move the bot from the Unit that hosts it today
(cd ~/allerac-one && scripts/units/export-domain.sh --domain alleracweb --account <bot email> --unit-dir . --out /tmp/alleracweb.json)
scripts/units/import-domain.sh /tmp/alleracweb.json --unit-dir .
scripts/units/import-domain.sh /tmp/alleracweb.json --unit-dir . --verify-only
shred -u /tmp/alleracweb.json
```

Then add the `alleracweb` public hostname to the tunnel, register the Unit's own
admin, re-enter the provider key, point the website Worker's
`ALLERAC_ONE_BASE_URL` at the new hostname (the imported key hash keeps the
widget token valid), and smoke-test the widget.

### Example: the academy Unit

The text-only `academy` bot answers lesson questions for the Allerac Academy
site. It is a fresh Unit (nothing to move), named `tutor` so it is not confused
with the site itself:

```bash
cd ~/allerac-one && git fetch origin
scripts/units/new-unit.sh tutor --profile academy --hostname tutor.allerac.ai --dry-run
scripts/units/new-unit.sh tutor --profile academy --hostname tutor.allerac.ai
cd ~/allerac-units/tutor
docker compose up -d --build
```

Then add the public hostname to the tunnel, register the Unit's own admin,
create the bot account with access to the `academy` domain only, enter the
provider key, and generate the bot's `chat:write` key from `/academy`. The
daily request cap of the shared bot account is `RATE_LIMIT_PUBLIC_CHAT_REQUESTS`
(see `deploy/profiles/academy.env`) or the per-domain value on `/academy`.

### Retire a public domain on the old Unit

Once the widget answers from the new Unit, set the old Unit's profile so the
module is off there (e.g. `ALLERAC_PROFILE=personal`) and run `./update.sh`.
The domain then disappears from the hub, taskbar, `/domains` and the tool
list, `/alleracweb` or `/openworld` answer 404 and the old bot key can no longer
chat in that domain. Its conversation history stays in the old database,
read-only; nothing is deleted.

## Lean public profile

`docker-compose.public.yml` is an override file. A Unit selects it with
`COMPOSE_FILE=docker-compose.yml:docker-compose.public.yml` in its env file.
It:

- moves the **executor** behind the `executor` profile and sets
  `EXECUTOR_ENABLED=false` and an empty `EXECUTOR_URL` for `app`,
  `agent-worker` and the Telegram bot. The app then never offers the
  `execute_shell` / `edit_file` tools, the `/api/workspace/*` routes answer
  `403`, the workspace page is not found, and nobody (admins included) can
  reach a shell. `app`, `agent-worker` and the Telegram bot no longer wait
  for the executor to be healthy;
- moves **Portainer** (Docker socket) behind the `ops` profile;
- moves **promtail** (Docker socket) and **node-exporter** (host root
  filesystem), plus **prometheus** and **loki**, behind the `monitoring`
  profile;
- moves the **docs** server behind the `docs` profile.

What remains: `db`, `migrations`, `app`, `agent-worker`, `health-worker`,
`redis`, `notifier`, `ollama`, `ollama-setup` and the Telegram bot.

The base file is not changed by this override, so a normal install keeps every
service without any new setting. The override needs Docker Compose v2.24.4 or
newer (it uses the `!override` tag); check with `docker compose version`.

Public domains (`alleracweb`, `openworld`) already refuse shell, GitHub and log
tools at the application level; the lean profile also removes the executor
and the Docker socket from the Unit, so there is nothing to reach.

### Units without Ollama (cloud provider)

`docker-compose.no-ollama.yml` runs a Unit without a local Ollama:

```
COMPOSE_FILE=docker-compose.yml:docker-compose.public.yml:docker-compose.no-ollama.yml
```

It moves `ollama` and `ollama-setup` behind the `ollama` profile, so no
Ollama container runs and **no model is downloaded** at install or update
(`install.sh` skips the model download step when `ollama-setup` is not in the
Unit's services), it turns off the note and memory embedding sweeps, and it
sets `GRAMPEADOR_ENABLED=false` so the Hub's Grampeador shows static phrases
instead of generating them with Ollama every minute.
Chat runs on a cloud provider; local models and document/note embeddings are
not available in that Unit.

Choosing the provider and model of a Unit:

- **Key**: `ANTHROPIC_API_KEY` in the Unit's `.env` (env fallback), or the
  Unit admin's *Settings → API keys* (stored encrypted, takes precedence; a
  user's own key wins over both). OpenAI (`OPENAI_API_KEY`) and Gemini work
  the same way through settings.
- **Model**: the domain's model setting (`user_domain_model_settings.model_id`,
  e.g. a `claude-*` model; the provider follows from the model), set in the
  domain's model settings. The import carries this choice but never the key.

Switch back to Ollama later: remove `docker-compose.no-ollama.yml` from
`COMPOSE_FILE`, set `OLLAMA_MODELS`, `docker compose up -d` (the models are
downloaded once), and pick a local model for the domain. Nothing else changes:
the Ollama services and settings stay in the base file.

A single Ollama shared by several Units is a possible future option; it is not
needed while public Units use a cloud provider.

## One hostname per Unit (Cloudflare Tunnel)

Give each Unit its own hostname, for example `website.example.com` for the
website Unit and the primary Unit on its own hostname. In Cloudflare Zero
Trust, add one public hostname per Unit pointing to that Unit's local app
port:

| Public hostname | Service |
|---|---|
| `app.example.com` | `http://localhost:8080` (primary Unit, `APP_PORT=8080`) |
| `website.example.com` | `http://localhost:8081` (website Unit, `APP_PORT=8081`) |

Either run one tunnel connector for the whole host (the primary Unit's
`cloud` profile) and add every hostname to that tunnel, or give a Unit its own
connector with `COMPOSE_PROFILES=cloud` and its own `TUNNEL_TOKEN` in its env
file. The `tunnel` service uses host networking, so `localhost:<APP_PORT>` is
reachable from it either way. Set `APP_URL` and `NEXT_PUBLIC_API_URL` in each
Unit's env file to that Unit's public URL.

Only `caddy` (the `local` profile) binds ports 80/443, so normally only the
primary Unit uses it. A second Unit that also needs Caddy must set
`CADDY_HTTP_PORT` / `CADDY_HTTPS_PORT`.

## Federation manifest per Unit

Each Unit serves a public [federation manifest](../api/federation-manifest.md)
at `/.well-known/allerac`. Set `ALLERAC_UNIT_NAME` (or rely on `ALLERAC_UNIT`)
and `ALLERAC_PUBLIC_URL` in each Unit's env file so the manifest names the Unit
and its hostname correctly. Pairing is off by default; public Units (profile
`openworld` or `alleracweb`) keep it off unless `ALLERAC_PAIRING_ACCEPT_PUBLIC=true`.

## Sessions and cookies

The login cookie (`session_token`) is set without a `Domain` attribute (see
`src/app/actions/auth.ts` and `src/app/api/auth/google/callback/route.ts`), so
browsers keep it host-only: a session from `website.example.com` is never sent
to `app.example.com`, and the reverse.

- Do not add a `Domain=.example.com` (parent domain) to that cookie, and do not
  have a proxy rewrite it that way. A parent-domain cookie would be sent to
  every Unit under that domain.
- Cookies ignore ports. Two Units opened as `http://localhost:8080` and
  `http://localhost:8081` share one cookie jar, so logging into one logs you
  out of the other. Use one hostname per Unit (or separate browser profiles)
  when you work with several Units on the same machine.

## Backups, per Unit

Each Unit has its own database volume (`<unit>_db_data`), so back up each one
separately:

```bash
# Primary Unit (unchanged): files land in ./backups
./allerac.sh backup

# Another Unit: files land in ./backups/<unit>
ALLERAC_ENV_FILE=.env.website ./allerac.sh backup
ALLERAC_ENV_FILE=.env.website ./allerac.sh restore <file>

# Plain Compose, same result:
docker compose --env-file .env.website exec -T db sh -c \
  'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
  | gzip > backups/website-$(date +%F).sql.gz
```

Keep each Unit's env file backed up too (it holds that Unit's encryption keys;
without them its stored tokens cannot be decrypted).

## Updating

A Unit in its own worktree is updated from its directory (`./update.sh`, see
*Unit branches*). A Unit sharing the primary checkout is updated with:

```bash
./update.sh                                          # primary Unit (as before)
ALLERAC_ENV_FILE=.env.website ./update.sh            # another Unit
```

`update.sh` reads `ALLERAC_UNIT`, `COMPOSE_FILE`, `COMPOSE_PROFILES` and
`ALLERAC_PROFILE`/`ALLERAC_MODULES` (to derive module profiles) from the given env file, backs that Unit up first, only rebuilds services the Unit
actually runs (a lean Unit has no executor), and skips the `allerac.home`
hostname setup for non-primary Units. On the primary Unit, step 0
(`[0/9]`) only adds the `allerac.home`, `allerac.grafana` and
`allerac.portainer` entries to `/etc/hosts` and generates the local HTTPS
certificates when they are missing. When everything is already in place it
changes nothing and does not use sudo. When something is missing and the user
cannot run sudo without a password, it prints a warning with the commands to
run as a user with sudo and continues: this step is only needed for local
HTTPS, not for the app itself. Note that `update.sh` also runs
`git pull`, so the second run usually finds nothing new to pull.

### Update history

Each run of `update.sh`, successful or not, is recorded in the Unit's database
(`system_updates`, migration 162). Admins see the latest ten in
**System → Recent updates**: when it ran, from which commit to which, the PRs
it brought (first-parent commits, linked to GitHub) and, for a failed run, the
phase that failed and the pre-update backup.

- A scheduler can set `ALLERAC_UPDATE_TRIGGER` (e.g. `nightly`) so the list
  says how the update started. Without it, a self-triggered deploy reads
  `webhook`, a run started by a systemd service reads `autodeploy` (shown as
  "automatic"; systemd sets `INVOCATION_ID`, which `update.sh` inherits), and
  any other run reads `manual`.
- Recording is best effort: it never changes the outcome of an update.
- Only runs after migration 162 appear. A run that fails before its
  migrations have created the table is not recorded.
- Restoring a database backup also restores the history of that time.

## Resource limits

Optional, per Unit, in its env file:

```bash
APP_MEM_LIMIT=768M
APP_CPUS=1
DB_MEM_LIMIT=384M
DB_CPUS=0.5
OLLAMA_MEM_LIMIT=4g
OLLAMA_CPUS=2
```

Unset values keep the defaults (`1G`, `512M`, `10g`, no CPU limit).

## Smoke test

`scripts/smoke/multi-unit-smoke.sh` brings up a throwaway lean Unit next to
your existing install, checks it, and removes it again (containers, volumes,
network and the images it built):

```bash
bash scripts/smoke/multi-unit-smoke.sh                 # full run (builds images)
SMOKE_DRY_RUN=1 bash scripts/smoke/multi-unit-smoke.sh # config checks only
```

It checks that the resolved config has no executor, Portainer, host-monitoring
or docs service and only uses the throwaway Unit's names. It checks that `app`
and `agent-worker` become healthy without an executor and that the Unit's
volume and network are its own. Over HTTP it expects `/login` → 200,
`/api/v1/version` → 200 and `/api/v1/me` → 401. With an admin session created
in the throwaway database, `POST /api/workspace/run` must answer 403 and
`/workspace` 404. Finally it checks that the default Unit's containers did not
change.

It refuses to run with an empty Unit name, `allerac`, a name starting with
`allerac`, the `ALLERAC_UNIT` of `./.env`, or a project or volume that already
exists. Compose runs in a clean environment with explicit `-p`, `-f` and
`--env-file`, so exported shell variables cannot point it at another Unit.
`SMOKE_KEEP=1` leaves the Unit running for inspection. `SMOKE_IMAGES_FROM=allerac`
reuses the images already built for the default Unit instead of building again.

CI runs this on every pull request (`.github/workflows/integration.yml`), after
`scripts/ci/security-integration.sh` has checked the default Unit; see
`docs/tests/ci-and-versioning.md`.

## Removing a Unit

```bash
docker compose --env-file .env.website down          # stop, keep data
docker compose --env-file .env.website down -v       # stop and DELETE its volumes
```

`uninstall.sh` only handles the primary Unit.
