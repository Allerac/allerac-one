# Moving an install to another machine

How to move a running Allerac One install to a new host with all its data. That
covers users, conversations, memory, notes, embeddings, skills, domains,
Telegram bots and the tokens the install has stored. The move has five parts:

1. stop the old host;
2. back up its database;
3. copy the backup and the `.env` to the new host;
4. restore there;
5. switch the traffic over.

**Moving versus disaster recovery.** In a move the old host is alive and you
choose when to switch. [Disaster recovery](../database-backup-restore.md)
assumes the old host may be gone. Its package (`allerac disaster-backup`) can
replace step 3: it adds checksums and an inventory. It never carries `.env`
values, so step 4 is the same either way.

The commands use the primary install's names: containers `allerac-*`, volumes
`allerac_*`. For another Unit ([multi-unit.md](multi-unit.md)), replace
`allerac` with the Unit's name, and run `allerac.sh` with that Unit's
`ALLERAC_ENV_FILE`.

## What moves, and how

| State | Where it lives | How it moves |
|---|---|---|
| Users, conversations, memory, notes, embeddings, skills, domains, Telegram bots, stored OAuth tokens and API keys | PostgreSQL (`allerac_db_data`) | Database backup and restore (steps 3 and 6) |
| Secrets and settings | `.env` | Copied over a secure channel (steps 4 and 5). **Never regenerate the encryption keys.** |
| System skills | `skills/`, tracked in git | Come back with the checkout. Copy any `.md` file you added there yourself |
| Shell and terminal files | `allerac_executor_workspace`, `allerac_terminal_workspace` (or the host folders set in `EXECUTOR_WORKSPACE` / `TERMINAL_WORKSPACE`) | Copy them if they are not empty (step 8) |
| Terminal CLI logins (Claude Code, Codex) | `allerac_terminal_claude_home`, `allerac_terminal_codex_home` | Log in again on the new host. They are credentials, so do not copy them |
| n8n workflows (`automation` profile) | `allerac_n8n_data` | Copy the volume if you use n8n (step 8) |
| `telegram-bots.json` (older bot setup) | install folder | Copy it if it exists and has content. Bots set up in the app live in the database |
| Ollama models | `allerac_ollama_data` | Downloaded again on the new host (step 7) |
| Monitoring history (Grafana, Prometheus, Loki) and Redis | their volumes | Not moved: they start fresh |
| `allerac.home` HTTPS certificates (local line) | install folder | `update.sh` creates new ones |

To see which volumes hold data on the old host:

```bash
docker system df -v | grep -E '^allerac_'
```

## Before you start

- **The new host.** It needs Linux, Docker Engine and the Compose plugin. For
  Ollama on an NVIDIA GPU, it also needs the driver and the NVIDIA Container
  Toolkit. Check them with `docker run --rm --gpus all ubuntu nvidia-smi`.
- **The checkout on the new host.** Clone this repository into `~/allerac-one`.
  Check out the same commit as the old host, or a newer one, **never an older
  one**. The dump carries the old host's schema, and `update.sh` only
  migrates forward. `bash install.sh` also works, but read the next point.
- **Nothing started on the new host yet.** The database volume is created with
  the `POSTGRES_PASSWORD` from the `.env` it first starts with. If the new host
  already ran a test install, its database has its own password and will not
  accept the old one. Remove it first, once you are sure nothing in it matters:
  `docker compose down`, then `docker volume rm allerac_db_data`.
- **Downtime.** The install is down from step 2 until the traffic moves in
  step 9. The first build on a new host builds every image, so plan some time
  for it.

## Steps

### 1. Look at the old host's `.env`

Note which keys it sets. These matter most:

- `ENCRYPTION_KEY` and `TELEGRAM_TOKEN_ENCRYPTION_KEY`. They decrypt the OAuth
  tokens, API keys and bot tokens stored in the database. With a different
  value, all of those are lost.
- `POSTGRES_USER`, `POSTGRES_PASSWORD` and `POSTGRES_DB`.
- `COMPOSE_PROFILES`: which optional services run (`terminal`, `automation`,
  ...).
- `TUNNEL_TOKEN` and `APP_URL`, if the install is reached through a Cloudflare
  Tunnel and a public hostname.

### 2. Take a snapshot, then stop the old install, except its database

First, with the app still running, record what the install holds:

```bash
cd ~/allerac-one
./allerac.sh migrate-check snapshot
```

It writes `backups/migrate-check-<date>.txt`. That file holds:

- the row count of every table and the applied migrations;
- how many encrypted values each column holds, and how many decrypt with the
  current keys;
- the names, never the values, of the `.env` keys that are set;
- the Ollama models.

Step 10 compares the new host against it. If the app is not running, the
snapshot still counts the encrypted values but cannot decrypt them.

Then stop everything but the database:

```bash
docker ps --filter label=com.docker.compose.project=allerac --format '{{.Names}}' \
  | grep -v -x allerac-db | xargs -r docker stop
docker ps --filter label=com.docker.compose.project=allerac --format '{{.Names}}\t{{.Status}}'
```

Only `allerac-db` should still be up. Stopping everything else first matters
for three reasons:

- **Telegram:** two bots polling the same token fight each other.
- **Background agents and scheduled jobs:** they would run on both hosts.
- **Lost writes:** anything written after the backup would be lost.

If the old host's tunnel container also serves other Units, keep it running
(add `| grep -v -x allerac-tunnel` to the filter) and move only this install's
hostnames in step 9.

### 3. Back up the database

```bash
./allerac.sh backup migration
```

It writes a checked dump and ends with
`Backup saved: .../backups/allerac-migration-<date>.sql.gz`.

### 4. Copy the backup and the `.env`

The `.env` holds every secret of the install. Copy it over SSH, never through
chat, e-mail or a shared folder. From a computer that can reach both hosts,
`scp -3` passes the files through without storing them there:

```bash
scp -3 old-host:allerac-one/backups/allerac-migration-<date>.sql.gz new-host:allerac-one/backups/
scp -3 old-host:allerac-one/.env new-host:allerac-one/.env
scp -3 old-host:allerac-one/backups/migrate-check-<date>.txt new-host:allerac-one/backups/
```

On the new host, run `chmod 600 ~/allerac-one/.env`.

### 5. Adapt the `.env` to the new host

Keep every secret as it is. Change only what belongs to the machine:

- **GPU.** Compose reads `OLLAMA_RUNTIME=nvidia`, `NVIDIA_VISIBLE_DEVICES=all`
  and `NVIDIA_DRIVER_CAPABILITIES=compute,utility`. On a CPU-only host, leave
  them out. `ENABLE_GPU` is read only by `install.sh`.
- **Tunnel.** Choose one of two ways:
  - **Same tunnel.** Keep `TUNNEL_TOKEN` (and the `cloud` profile). The
    tunnel's hostnames stay the same and simply follow the connector to the
    new host, so nothing else changes. In step 9 you remove the tunnel
    container from the old host.
  - **Different tunnel or other ingress.** Remove `TUNNEL_TOKEN`. If both
    hosts run a connector with the same token, Cloudflare splits the requests
    between them.
- **Leftovers.** Remove duplicated keys, which make it unclear which value
  wins. `HOST_WORKSPACE` is no longer used.
- **Ports and profiles.** Review the `*_PORT`, `*_BIND` and `COMPOSE_PROFILES`
  values against what the new host runs.

Check that the secrets survived:

```bash
diff <(grep -E '^(ENCRYPTION_KEY|TELEGRAM_TOKEN_ENCRYPTION_KEY|POSTGRES_PASSWORD)=' old.env) \
     <(grep -E '^(ENCRYPTION_KEY|TELEGRAM_TOKEN_ENCRYPTION_KEY|POSTGRES_PASSWORD)=' .env) \
  && echo "secrets identical"
```

(`old.env` is an untouched copy you keep until the end. Delete it with `shred -u`
when you are done.)

### 6. Restore and start on the new host

```bash
cd ~/allerac-one
docker compose up -d --wait db
./allerac.sh restore allerac-migration-<date>.sql.gz      # answer y
ALLERAC_PRODUCT_LINE=cloud ./update.sh                    # or =local
```

- **`up -d --wait db`** starts only the empty database and waits until it is
  healthy.
- **`restore`** saves a safety backup of the empty database, loads the dump
  and starts the app.
- **`update.sh`** does the rest, in order:
  - takes a backup;
  - applies the migrations the old host did not have yet;
  - builds every image;
  - starts every service;
  - checks the app's health.

**Set `ALLERAC_PRODUCT_LINE` on this first run.** `update.sh` reads it from
the environment, not from `.env`. Without it, it guesses from whether an
`allerac-tunnel` container is running, and on a new host nothing is running
yet. A cloud install is then treated as local: `update.sh` tries to add
`allerac.home` to `/etc/hosts` and to install mkcert with `sudo`, which fails
for a user without sudo.

### 7. Check the Ollama models

```bash
docker exec allerac-ollama ollama list
```

The `ollama-setup` container downloads `OLLAMA_MODELS` and `EMBEDDING_MODEL`
when the stack starts. If the list is empty, run it again in the foreground:

```bash
docker start -a allerac-ollama-setup
```

The embeddings stored in the database stay valid as long as
`EMBEDDING_MODEL` and `EMBEDDING_VERSION` do not change. If you change them,
see [embeddings.md](embeddings.md).

### 8. Copy the file volumes, if they have data

Do this for each volume that `docker system df -v` showed with data, with the
app stopped on both sides. On the old host:

```bash
docker run --rm -v allerac_executor_workspace:/v:ro alpine tar -C /v -czf - . > executor_workspace.tgz
```

On the new host, after copying the file over:

```bash
docker compose stop app executor
docker run --rm -v allerac_executor_workspace:/v alpine tar -C /v -xzf - < executor_workspace.tgz
docker run --rm -v allerac_executor_workspace:/v alpine ls -ln /v | head   # owner must be 10001
docker compose start executor app
```

Use the same commands for `allerac_terminal_workspace` (stop the `terminal-*`
services instead) and for `allerac_n8n_data` (stop `n8n`).

### 9. Move the traffic

- **Same tunnel.** On the old host, remove the tunnel container. A plain stop
  is not enough: it uses `restart: always`, so it comes back after a reboot.
  ```bash
  docker rm -f allerac-tunnel
  ```
  Also delete `TUNNEL_TOKEN` from the old host's `.env`.
- **Different tunnel.** In the Cloudflare dashboard, remove each public
  hostname from the old tunnel and add it to the new one, pointing at
  `http://localhost:8080` (your `APP_PORT`). Move **every** hostname of the
  install at once, including any you plan to retire. A hostname left behind
  stops working the moment the old host goes down.
- **If the hostname changes**, update these too:
  - `APP_URL` and `ALLERAC_PUBLIC_URL` (paired Units know you by that URL:
    see [federation-pairing.md](../api/federation-pairing.md));
  - every `*_REDIRECT_URI`, in `.env` and in each provider's console (Google,
    Strava, Spotify, OneNote, TikTok).

  Then run `update.sh` again.
- **Login proxies.** If you put the app behind a login proxy such as
  Cloudflare Access, leave these paths open, because machines call them:
  - `/api/v1/*`, which needs an API key;
  - `/.well-known/allerac`;
  - `/api/strava/webhook` and `/api/instagram/webhook`, which check each
    service's token.

### 10. Verify

Compare the new host with the snapshot from step 2:

```bash
./allerac.sh migrate-check compare migrate-check-<date>.txt
```

It fails, and names the table or column, in these cases:

| Check | It fails when |
|---|---|
| **Data** | a table is missing or has fewer rows than before. More rows is fine: that is new activity or migrations. |
| **Migrations** | a migration applied before is missing. |
| **Secrets** | there are fewer encrypted values, or more of them fail to decrypt with this host's `ENCRYPTION_KEY` and `TELEGRAM_TOKEN_ENCRYPTION_KEY` than before. A value that already failed before is reported, not counted as a failure. |
| **The app** | it is not healthy. |
| **Embeddings** | the embedding model does not answer, or answers with a different number of dimensions than `EMBEDDING_DIMENSIONS`. |

It only warns about the rest:

- `.env` keys that were set before and are not now;
- models that are gone;
- a checkout that does not include the old commit;
- ports published on every interface.

Fix each one, or make sure it was intended. With Docker, a firewall such as
ufw does not filter published ports.

`./allerac.sh migrate-check live` runs the live checks alone, on any install
and at any time.

Then, through the public hostname, check what only a person can:

- log in and open a conversation and a note you know;
- send a message to each Telegram bot;
- log in again in the terminal, for Claude Code and Codex;
- use one OAuth integration (Strava, Google Drive, ...).

### 11. Afterwards, on the old host

- Leave it stopped, and do not run `docker compose up` there.
- Containers stopped by hand stay down after a reboot, except the tunnel (see
  step 9).
- Keep its data for a few days as the rollback. Then stop the database too:
  `docker compose stop db`.

**Rollback.** Stop the new host, then `docker compose up -d` on the old one, and
move the traffic back. Anything written on the new host since the move is not
there. To keep it, take a backup on the new host and restore it on the old one.
