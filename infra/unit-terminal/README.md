# Unit terminal (Claude Code and Codex)

Runs the unmodified Claude Code and Codex CLIs in pseudoterminals inside
containers of the Unit. The browser talks only to authenticated Allerac routes
(`/api/terminal/*`); those routes proxy to these services over the Unit network
with a server-side secret. The services have no host ports, and each sits on its
own network shared only with the app (`<unit>_terminal_claude`,
`<unit>_terminal_codex`): the CLIs reach `app:8080` and the internet, not the
database, Redis, Ollama, Portainer, the webhook or each other.

Design and decisions: [docs/roadmap/unit-terminal-container.md](../../docs/roadmap/unit-terminal-container.md).

## Model

- One image, two compose services: `terminal-claude` (port 3015) and
  `terminal-codex` (port 3016), profile `terminal`.
- **One shared session per provider.** Every authorized user and tab on the
  same provider sees and types in the same session; the last resize wins.
  Closing a tab does not end it. Without any attached tab it ends after 30
  minutes. Claude and Codex are independent processes.
- **Access** is an admin-granted permission (`user_terminal_access`, Admin →
  user → *Unit terminal*). Admins need it too: being an admin does not open
  the shared session by itself. It is checked by the app
  on every request, so revocation applies on the next poll or keystroke. The
  services trust only their bearer secret and reject browser (`Origin`)
  requests.
- **Recent sign-in**: reading output and controlling a session (and granting
  API access) also need a password confirmation bound to the browser session
  (`/api/terminal/unlock`, admins included). It lapses after 15 minutes without
  terminal activity or 8 hours at most, and on sign-out or app restart.
  Accounts without a password unlock only within 15 minutes of signing in.
- **Logins** are the CLIs' own, made once inside the container and kept in the
  provider's home volume (`terminal_claude_home`, `terminal_codex_home`). All
  users with access share them, and anyone with access can log out or change
  CLI settings. Grant the terminal only to people trusted with the whole Unit
  workspace. Check the provider's plan terms before sharing an individual plan.
- **Workspace**: `/workspace`, the `terminal_workspace` volume shared by both
  providers (or `TERMINAL_WORKSPACE`, a host folder owned by uid 10001).
- **History**: the app records who started, reconnected or stopped a session
  and how it ended (`terminal_session_events`, admin view in `/connections`,
  90 days). Input and output are never recorded.

## Setup

1. Make sure the Unit is private (see *Private Units only* below) and set
   `UNIT_PUBLIC=false` in its env file. Then set `CLAUDE_TERMINAL_SECRET` and
   `CODEX_TERMINAL_SECRET` (each `openssl rand -hex 32`) and add `terminal` to
   `COMPOSE_PROFILES`. Leave `CLAUDE_TERMINAL_URL` / `CODEX_TERMINAL_URL` unset
   (they default to the compose services); remove any values left from the old
   host-bridge pilot (`host.docker.internal`, `*_TERMINAL_USER_ID`).
2. `docker compose up -d --build` (or `./update.sh`). The migration adds the
   permission, the history table and the service-account flag.
3. As an admin, grant *Unit terminal* to the users who should use it,
   yourself included (admins do not have it implicitly).
4. Open `/terminal`, choose the provider and **Abrir / reconectar**.
5. First login, once per Unit and provider:
   - **Claude Code** shows a login link in the session (or type `/login`). Open
     it in your browser and paste the code back into the terminal.
   - **Codex** is restricted to ChatGPT login. Use the device-code option if the
     login screen offers it; otherwise run on the server
     `docker exec -it <unit>-terminal-codex codex login --device-auth`.
   The status card in `/connections` and the banner on `/terminal` show whether
   the provider is logged in.

CLI versions are pinned in the `Dockerfile` (`CLAUDE_CODE_VERSION`,
`CODEX_VERSION`); rebuild the image to upgrade. Self-update is disabled and the
root filesystem is read-only.

Codex runs with `--sandbox workspace-write` by default. If its Linux sandbox
cannot start inside the hardened container, set
`CODEX_TERMINAL_SANDBOX=danger-full-access`: the container (non-root, no
capabilities, read-only root, only the home and workspace volumes writable) is
then the only sandbox.

## Private Units only

The terminal is a pilot for private Units. `install.sh`, `update.sh` and
`allerac start|restart` refuse the `terminal` profile unless the Unit's env
file says `UNIT_PUBLIC=false` (`scripts/lib/unit-terminal-guard.sh`):

- `UNIT_PUBLIC` unset, empty or any other value: the Unit is treated as
  public and the profile is refused. Failing closed means a Unit that is
  reachable from the internet and never set the flag cannot get a terminal by
  accident.
- A lean Unit (`COMPOSE_FILE` includes `docker-compose.public.yml`) is always
  public, whatever `UNIT_PUBLIC` says.

Never set `UNIT_PUBLIC=false` on a Unit with a public hostname, a Cloudflare
Tunnel route or open ports. A plain `docker compose up` does not run the
guard; use the scripts.

## Network reach

Each provider container sits on its own bridge network shared only with the
app, so it cannot resolve or reach `db`, `redis`, `ollama`, `executor` or the
other provider by name. It does reach:

- `app:8080` on purpose (the `allerac_unit` MCP), always through the API's own
  authentication and scopes;
- the internet, which Claude Code and Codex need for their APIs, logins and
  updates of their own state;
- the Docker host through the network gateway, and with it every port the
  host publishes on all interfaces: by default `APP_PORT` (8080),
  `OLLAMA_PORT` (11434), `GARMIN_WORKER_PORT` (8787), `DOCS_PORT`,
  `WEBHOOK_PORT`, Caddy's 80/443, plus any service running directly on the
  host, and the host's LAN.

The terminal networks are not `internal: true` because that also removes
internet access, which the CLIs need. A clean fix would be an egress proxy
with an allowlist of provider domains (the CLIs' login and API hosts change
over time), which is not done yet. Until then, on a Unit that runs the
terminal:

- bind the ports that only the host needs to loopback, e.g.
  `OLLAMA_PORT=127.0.0.1:11434` and `GARMIN_WORKER_PORT=127.0.0.1:8787` in the
  env file (Compose then publishes `127.0.0.1:<port>`, which containers
  cannot reach through the gateway). Check first that nothing else uses them
  from the LAN or through `host.docker.internal` (e.g. another Unit's
  `OLLAMA_BASE_URL`);
- optionally block the terminal bridges from the host and private ranges with
  a host firewall rule (`DOCKER-USER` chain for published ports, `INPUT` for
  services on the host), keeping DNS and outbound internet open.

These are host changes; make them deliberately, Unit by Unit.

## Allerac API tools (allerac_unit MCP)

Each new CLI session gets an `allerac_unit` MCP server (`allerac_help`,
`allerac_status`, `allerac_request`). The tools act as one account, chosen by
an admin per provider, never as the user who typed:

- **The Unit's terminal service account** (the default):
  `terminal@service.allerac.invalid`, with no password, no sessions, not
  admin, hidden from user management. It has its own data, so notes, memories
  and health read through the tools are the account's own, empty at first.
- **The admin's own account** ("Minha conta"): the tools read and change that
  admin's data within the chosen scopes, for everyone with terminal access.
  Meant for a Unit where that admin is the only terminal user; the card shows
  how many other people have access. The admin's own domain access is never
  changed.

In `/connections`, only an admin can **Conectar API** for a provider: choose
the account and the scope groups. The app then:
- creates a 7-day key owned by that account;
- installs it on that terminal service;
- for the service account only, grants exactly the domains those scopes need.

The browser receives only metadata, including which account the key acts as. **Desconectar API**
revokes the keys before clearing the file, so revocation works even when the
terminal is down. Reconnecting rotates (renews) the key, and revokes the
previous one whichever account owned it. A failed installation revokes the new
key. The key name `Terminal API · <provider>` is reserved for these keys.

The token is stored in `/home/terminal/.config/allerac/terminal/allerac-api-<provider>.json` (mode 0600)
on the provider's home volume, not in the shared workspace. Treat the home
volumes as secrets in backups. Command arguments contain only the MCP command
and the file path. Requests go only to `ALLERAC_TERMINAL_API_URL`
(`http://app:8080`) under `/api/v1`, without following redirects; the API
enforces scopes and domain checks. The MCP process rereads the file on every
call, so rotation and disconnection apply to running sessions. After the first
connection, open a new session to load the MCP server.

## Threat model

The agent is untrusted input-driven code: anything it reads (a note, a ticket,
a web page) can try to instruct it. Inside its container it runs with the same
uid as the bridge, so it **can** read the bridge's environment
(`/proc/1/environ`, including the provider secret) and the API token file.
Separating them would need `CAP_SETUID` or `hidepid` (`CAP_SYS_ADMIN`), which
the hardening drops on purpose. What that buys it:

- **Bridge secret**: control of the session it already runs in. The other
  provider's bridge has a different secret and is not reachable on its network.
- **API token**: what the `allerac_unit` tools already allow, plus the ability
  to exfiltrate the token (the CLIs have internet access) and use it elsewhere
  until it expires. Treat the token as exposed to the model: grant only the
  scope groups you need, keep the 7-day expiry, and **Desconectar API** to revoke
  it at once. With the service account, the token never reaches the data of
  the people who use the terminal. With an admin's own account, it reaches
  that admin's data within the chosen scopes until it expires or is revoked.

## Behaviour details

The service does not start a CLI until **Abrir / reconectar** is selected.
**Encerrar sessão** kills the process for everyone; Ctrl+C is passed through.
Restarting the container ends the live session (logins and workspace persist).
Output is kept only in bounded process memory (2 MiB); after that a fresh page
cannot replay the whole screen and asks to open a new session. The web client
batches keystrokes over an 8 ms window and while a request is in flight; output
reads wake on input and poll every 16 ms during activity, 250 ms when idle.

The child environment excludes inherited Anthropic/OpenAI API credentials,
cloud-provider overrides and the service secrets, so the CLIs use their native
subscription login (this is hygiene, not a boundary; see Threat model). Confirm account, plan and extra-usage settings inside each
CLI; this service does not limit spending or inspect billing.
`tui.disable_paste_burst=true` keeps network-batched typing from being taken as
an unbracketed paste in Codex.

Run `npm test --prefix infra/unit-terminal` for service authentication and
lifecycle tests. The main Jest suite covers the app's authorization, proxy,
history and service account.
