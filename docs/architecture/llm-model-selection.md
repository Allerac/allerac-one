# LLM Model Selection

Which model answers a chat, where that is configured, and how it shows. The
server decides; the browser never sends a model.

The catalog of models is `src/app/services/llm/models.ts`.

---

## Where a model is set

| Place | Stored in | Who |
|-------|-----------|-----|
| Settings → Preferences → **Main model** | `user_settings.selected_model` | each user |
| Domains page → **Model** (optional, per domain) | `user_domain_model_settings` | each user |
| Admin → API Keys → **Default chat model** | `system_settings.default_chat_model` | Unit admin |

Nothing else picks the chat model: the chat input, the domain panels, Clippy
and Telegram (`/model` only shows it) have no picker. Tools that compare or
edit (Benchmark, the Domains page's Skill Assistant) keep their own picker,
which starts from the main model and is not saved.

A Domains page "Save" writes the domain's model only when "Model" was changed.
Settings lists the domains that have their own model and can drop one (except
a local-only domain, whose rule lives in that row: change it on the Domains
page).

---

## The rule

`src/app/services/llm/chat-model-resolver.ts`:

1. a bot's own model, when the chat is with a bot (`resolveBotModel`, applied by `/api/chat`);
2. the user's model for this domain;
3. the user's main model;
4. the Unit's default model.

The first one that can run wins. A model is skipped, and the skip is reported,
when:

- it is not in the catalog (`unknown_model`);
- its provider has no API key: user key, else the Unit key, else env (`missing_key`);
- it is a local model Ollama has not pulled (`not_installed`; `/api/tags`,
  cached 30 s; when Ollama does not answer, the model is tried);
- it is a cloud model in a local-only domain (`local_only`).

If none can run, the chat answers with `NoChatModelError`'s message: what was
skipped and why, and where to fix it.

**Fallback.** If the chosen model fails mid-answer, the pipeline switches to
the domain's fallback model, else the Unit's default. That may move a local
conversation to a cloud model: allowed, and shown to the user. A local-only
domain never falls back to a cloud model.

---

## What the user sees

`/api/chat` streams, before any text:

```json
{ "type": "model", "model": { "id": "qwen2.5:3b", "name": "Qwen 2.5 3B (Local)", "provider": "ollama", "local": true },
  "source": "user", "skipped": [{ "modelId": "gpt-5.6-luna", "source": "domain", "reason": "missing_key" }] }
```

and, if the fallback takes over:

```json
{ "type": "model_fallback", "model": "claude-haiku-4-5-20251001", "name": "Claude Haiku 4.5", "provider": "anthropic", "local": false, "failedModel": "qwen2.5:3b" }
```

Each assistant reply stores `chat_messages.model_id` and `model_fallback`
(migration 163), so the label under the reply (`components/chat/ModelBadge.tsx`)
survives a reload. The taskbar and sidebars show the configured model for the
page's domain (`hooks/useChatModel.ts`).

---

## Surfaces

| Surface | Model |
|---------|-------|
| Web chat, domain panels, Clippy, Search | the rule, in the page's domain |
| Agent runs (`/api/agents`) | the rule, in the run's domain |
| Telegram | the rule without a domain step (main model → Unit default) |
| Scheduled jobs | the job's own model if it has one; else the rule in the job's domain; else the pre-2026-12 automatic choice (logged) |
| Control API `POST /api/v1/conversations/:id/messages` | `model`+`provider` when sent; else the rule for the calling account |
| Federation asks | the rule; else the provider-derived default in `federation/model-resolution.ts` |
| Domain test chat, public agent metrics | the rule for the domain's bot account |

Not covered (fixed models, see `llm-calls-map.md`): conversation memory,
instruction distiller, skill router, orchestrator, skill evaluation,
Instagram DM replies.

---

## Before deploying to a Unit

Set Admin → API Keys → Default chat model. A user with no main model (or whose
main model cannot run) then gets that model instead of "No model is set for
this chat."
