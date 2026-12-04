# Roadmap

This section tracks implementation plans for major Allerac One platform milestones.

Roadmaps are operational documents. They answer:

- what we are building;
- why this phase exists;
- what should be done first;
- how we know a phase is complete;
- what can wait.

Architecture Decision Records explain decisions and tradeoffs. Roadmaps track the
sequence of implementation.

## Active Roadmaps

| Roadmap | Status | Purpose |
|---|---|---|
| [Control API v1](control-api-v1.md) | Beta baseline complete | Stable `/api/v1` control plane delivered; deferred contracts and UI migrations remain evolutionary work |
| [Portable Allerac Backup and Restore](portable-backup-restore.md) | Proposed — high priority for beta | Reconstruct application state on a clean, provider-independent Docker host |
| [Sustain Agent](sustain-agent.md) | Proposed | Two-tier production monitoring (external Cloudflare health check + internal ticket-raising agent) scoped to maintenance, not feature work |
| [Multi-Cloud Environment Provisioning](multi-cloud-environment-provisioning.md) | Proposed | Provision, restore, validate, and safely cut over Allerac environments across supported clouds |
| [Ambient Instructions, Memory, and Tasks](ambient-instructions-memory-tasks.md) | Completed | Retired manual Instructions/Memory/Tasks management in favor of agent-driven, cross-domain tools |
| [Knowledge](knowledge.md) | Proposed | Evolve Memory into a private-first typed personal knowledge graph with local semantic relationships |
| [Unified Knowledge Graph Execution](unified-knowledge-graph-execution.md) | Proposed | Step-by-step delivery plan for showing memories and crawler/uploaded documents in one explainable graph |
| [Detailed Health Activities and Maps](health-detailed-activities.md) | Proposed | Import complete Garmin activity metrics, routes, time series, and privacy-safe maps |
| [Strava Integration for Health](health-strava-integration.md) | Proposed | Add OAuth, webhooks, streams, and Garmin/Strava activity reconciliation to Health |
| [Read-Only External Connectors for Notes](notes-external-connectors.md) | Proposed | Import OneNote/Google Drive content into the Notes vault via read-only OAuth connectors, generic across providers |
| [Provider-Independent Local Embeddings](provider-independent-local-embeddings.md) | Completed | Replace the retired GitHub Models integration with benchmarked local embeddings behind a provider-neutral contract |
| [GitHub Models Chat Retirement](github-models-chat-retirement.md) | Proposed | Migrate the still-unmigrated chat-completions side of the GitHub Models retirement (`gpt-4o`, `ministral-3b`) — likely to an Azure AI Foundry project |
| [Federation Protocol](federation-protocol.md) | Proposed | Phased plan for Unit-to-Unit pairing, federation client and tools, unified inbox, cross-unit agent runs, and published memory |
| [Federation Unified Inbox](federation-unified-inbox.md) | In progress (P4a implemented) | Chat with remote agents of paired Units from the home Unit's sidebar |
| [Multi-bot per Unit](multi-bot-per-unit.md) | Proposed | Several specialized bots (persona, tools, memory, channels, routines) inside one Unit, created by an admin |
| [Unit Terminal Container](unit-terminal-container.md) | Proposed | Run the Claude Code and Codex terminals as Unit containers shared by users granted the `terminal` domain |
| [Per-user Unit Terminal](unit-terminal-per-user.md) | Proposed | One terminal container per person and provider: own CLI login, workspace and API identity |
| [n8n Workflow Integration](n8n-workflow-integration.md) | Completed | Run n8n self-hosted alongside Allerac as an optional automation layer for multi-step logic and external-service integration |

## Long-Term Architecture

| Document | Status | Purpose |
|---|---|---|
| [Allerac Units](../architecture/allerac-units.md) | Directional | Define how one Allerac deployment hosts many people and agents: agent identity, scoped memory, call policies, approval gates, and quotas |
| [Allerac Federation](../architecture/allerac-federation.md) | Directional | Define the long-term model for Allerac Units, including specialized domain cells, cooperating through stable contracts |
