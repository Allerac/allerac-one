# Per-user Unit Terminal

## Status

Proposed (2026-12-04). Not started.

## Why

Today a Unit has one terminal session per provider, shared by everyone granted
the terminal ([Unit Terminal Container](unit-terminal-container.md)). They all
share:
- one CLI login, so one person's Claude or ChatGPT subscription serves
  everyone (check the provider's plan terms), and one `/logout` signs everyone
  out;
- one screen, so everyone sees what everyone types and pastes;
- one workspace;
- one API identity: the Unit's service account, or one admin ("Minha conta").

With a single terminal user, "Minha conta" already gives the tools that
person's data. This roadmap is for a Unit where **several people** use the
terminal.

## Goal

Each person granted the terminal gets, per provider, a session of their own:
- their own CLI login;
- their own workspace;
- `allerac_unit` tools that act as themselves.

## Isolation: one container per person and provider

| Option | Isolation | Verdict |
|---|---|---|
| One container, one session per person | None in practice. Same uid, so any person's agent can read the others' CLI logins, API tokens and the bridge secret with a plain `cat`. | Rejected |
| One container, one uid per person | Needs `CAP_SETUID` or root to switch users. That breaks the hardening (`cap_drop: [ALL]`, `no-new-privileges`, read-only root). | Rejected |
| One container per person and provider | Real. Each container has its own home and workspace volumes, its own secret and its own network shared only with the app. | **Chosen** |

## How the containers are created

The app must **not** get the Docker socket, which is root on the host. The
containers are declared, not created on demand:

1. `allerac terminal add-user <email>` (allerac.sh) adds, for that person and
   each enabled provider:
   - a service `terminal-<provider>-<id>` from the same image;
   - volumes `<unit>_terminal_<provider>_home_<id>` and
     `<unit>_terminal_workspace_<id>`;
   - a network shared only with the app;
   - a secret, in an override compose file
     (`docker-compose.terminal-users.yml`) and the Unit's env file.
   It then runs `docker compose up -d`.
2. The app reads the map from person to service URL and secret from a mounted
   file (`TERMINAL_USERS_FILE`). The secrets are never in the database.
3. `allerac terminal remove-user <email>` stops and removes that person's
   containers. Their volumes are kept until `--purge`.

The `user_terminal_access` grant stays as it is. A person with the grant but no
declared container sees "terminal not set up for you".

**Later, maybe:** a small controller with a narrow Docker API proxy (only
create/start/stop of the terminal image, with fixed options), so admins could
add people from the UI. It is deferred because it adds a privileged component.

## App changes

- `terminalConfiguration(provider)` becomes
  `terminalConfiguration(provider, userId)`.
- Every `/api/terminal/*` route resolves the caller's own service. There is
  no access to another person's session, admins included.
- **`/connections`:** each person connects the API for their own terminal.
  - The key is owned by that person and limited by their own domain access.
  - It has the same 7-day expiry, and connecting needs no admin.
  - The admin-only card remains for the shared mode.
- Session history and the status cards become per person (history already
  records the user).

## Resources

Each container has a 2 GB memory limit. That is a cap, not a reservation:
measure what an idle CLI uses before sizing the host. Logins and workspaces
take disk per person and belong in backups as secrets, as today.

## Adoption

- Shared mode stays the default. A Unit switches when its first person is
  added with `add-user`.
- The shared workspace can be copied into one person's workspace.

## Done when

- Two people in one Unit each open their own Claude session, logged in to
  different accounts.
- From person A's session, B's home, workspace, token and terminal service
  are unreachable, both as files and over the network (tested).
- `allerac_status` in each session reports that person.
- `remove-user` stops that person's containers and revokes their API key.

## Can wait

- Adding people from the UI (the controller above).
- Per-person quotas or spending limits.
- Two people joining one session on purpose (pairing).
