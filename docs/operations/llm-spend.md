# LLM spend

How Allerac One measures what cloud models cost, how to cap a domain's spend,
and how to stop a provider bill from going past what you loaded. Cloud
providers here are paid with prepaid credits. The app keeps the books per call;
the provider's own key limits are the hard stop.

## What is recorded

Every LLM call goes through `services/llm` (`LLMService`, or `recordLlmUsage`
for the few calls that cannot: image edits, OpenAI embeddings, benchmarks). A
guard test (`provider-calls-guard.test.ts`) fails if code elsewhere talks to a
provider directly.

Each call writes one `tokens_usage` row with:

| Column | Meaning |
|---|---|
| `provider`, `model` | Who answered |
| `prompt_tokens` | All input, cached included |
| `completion_tokens` | All output, reasoning included |
| `cache_read_tokens`, `cache_write_tokens`, `reasoning_tokens` | The parts of the above that are priced differently |
| `usage_estimated` | `true` when the provider sent no counts and they were estimated from text length (about 4 characters a token) |
| `estimated_cost_usd`, `cost_status` | The price, and whether it is `priced`, `free` (Ollama, GitHub Models) or `unpriced` (model unknown: counted as $0) |
| `purpose` | `chat`, `agent`, `job`, `orchestrator`, `summary`, `memory`, `distill`, `social`, `eval`, `benchmark`, `image` or `embedding` |
| `user_id`, `conversation_id`, `domain_slug` | Who and what the call served |

Streamed replies are counted too. OpenAI and Gemini are asked for their usage
at the end of the stream (`stream_options.include_usage`), Anthropic and Ollama
send it anyway. A stream that fails before producing any text is counted only
if the provider reported usage for it.

## How the price is found

1. **A price set by hand** in Logs → Metrics → Model Pricing (`model_pricing`
   rows with `manual_override = TRUE`).
2. Otherwise **the catalog bundled with the app** (`@pydantic/genai-prices`).
   It knows cache and tiered prices. It is read offline: updating prices means
   updating the package.
3. Otherwise the call is `unpriced`, recorded at $0, and Metrics flags the
   model with "no price". Set a price by hand for it.

A hand-set price applies its input price to every input token, cached or not.
"Use catalog" in Model Pricing drops it. Rows that were in `model_pricing`
before this change are not hand-set: they only override the catalog once an
admin saves them again.

### Keeping prices current

New prices reach the Units as new releases of `@pydantic/genai-prices`
(about one a week):

1. Dependabot (`.github/dependabot.yml`) opens a PR each Monday when there is
   a new release. It watches only this package.
2. Merge it. Each Unit gets the new prices on its next update (`update.sh`,
   nightly or by webhook). Units never fetch prices at runtime.
3. For something urgent, set the price by hand in Model Pricing. It applies at
   once, but only on the Unit where you set it: each Unit has its own
   database.

`model-prices.test.ts` fails when a paid model in the model list
(`services/llm/models.ts`) is unknown to the catalog, so no model reaches the
picker without a price. The test says what to do: update the package, or
list the model as known-unpriced and set its price by hand.

`.npmrc` sets `legacy-peer-deps`, as CI and the Dockerfile do, so a local
`npm install` or a Dependabot PR changes only the package it updates in
`package-lock.json`.

## Where to see it

Logs → Metrics: cost today and this month, and this month's spend by model,
user, purpose and domain. A `~` before a model's tokens means some of its calls
were estimated. Each Unit has its own database, so this is the spend of the
Unit you are looking at only.

Every Unit of a server at once: Monitor → Units on the main installation shows
each Unit's spend this month and in the last 24 hours, the total of all of
them, and, when a Unit is expanded, its spend by provider. The host collector
reads it from each Unit's database (see `multi-unit.md`, *Units inventory*),
so it is as fresh as the last collector run (every 5 minutes when scheduled).
This is the number to compare with a provider's bill when several Units share
one key.

The `tokens_usage` table answers anything else, e.g. the cost of each domain
today:

```sql
SELECT domain_slug, purpose, SUM(estimated_cost_usd)
FROM tokens_usage
WHERE timestamp >= date_trunc('day', NOW())
GROUP BY 1, 2 ORDER BY 3 DESC;
```

## Spend caps per domain

A public-facing domain's settings page (e.g. `/openworld`, `/alleracweb`) has,
under Rate Limit, two caps in US dollars: the last 24 hours and the calendar
month. Empty means no cap. They are stored in `domain_rate_limit_settings`
(`daily_spend_usd`, `monthly_spend_usd`).

Before each paid call for that domain, the app compares the domain's recorded
spend with the caps. At the cap:

- in the web chat (`/api/chat`), the domain's fallback model answers if it has
  one (pick a local one so the chat keeps working); otherwise the user sees the
  error;
- through the Control API (`POST /api/v1/conversations/:id/messages`, used by
  the site's sales chat and by openworld), the call is refused with
  `429 spend_limit_exceeded`;
- local Ollama calls are never blocked.

The domain's Telegram alert (same panel) also fires on spend, at the same
percentages as the request alerts (by default 50% and 90%).

The cap is **soft**: spend is cached for up to 15 seconds and calls running in
parallel, or in another container, can pass it by a little. If the spend
cannot be read, the call goes through. The hard stop is the provider's own
limit, below.

## Hard limits at the provider

Credentials are resolved per call: the user's own key, then the Unit's
(Admin → API keys), then the environment. Each Unit can therefore have its own
key, and a key can carry its own limit at the provider. For a public Unit
(e.g. the one serving openworld or the site's chat), give it its own key with
a limit, so a runaway domain cannot spend the credits of the others:

- **OpenAI**: create a project per Unit, make the key in that project, and set
  the project's monthly budget in the dashboard.
- **Anthropic**: per-key or per-workspace spend limits need workspaces, and
  workspaces need an organization in the Anthropic Console. An individual
  account has to be turned into an organization first. Until then the account
  balance is the only limit.
- **Google (Gemini)**: limits are set on the Google Cloud project's billing
  (budgets and quotas). Use a project per Unit for the same separation.

The screens for these change often; check the provider's console for where the
setting lives today.

**Turn off auto-reload of credits** at each provider. With prepaid credits and
no auto-reload, an empty balance is the final hard stop: calls fail instead of
charging the card again.

## When the credits run out

When a provider refuses calls for billing, the app classifies the error:

| Provider error | Recorded as |
|---|---|
| Anthropic "credit balance is too low" | `CreditExhaustedError` |
| OpenAI `insufficient_quota` | `CreditExhaustedError` |
| OpenAI `project_spend_limit_exceeded`, `billing_hard_limit_reached` | `ProviderSpendLimitError` |

It shows in `api_logs.error_type`, and a Telegram message goes to:

- the operator channel, if set in `.env`:
  ```
  LLM_ALERT_TELEGRAM_BOT_TOKEN=
  LLM_ALERT_TELEGRAM_CHAT_ID=
  ```
  (the app, the agent worker and the Telegram container read them);
- the alert channel of the domain the call served, if it has one.

At most one message per provider and kind of error per hour. In the web chat a
domain with a fallback model switches to it, as with any other error.

## What it does not do

- It does not read the provider's real bill. The numbers are the app's
  estimate from token counts and list prices; the provider's dashboard is the
  source of truth.
- Calls made outside the app with the same key (scripts, other tools) are not
  seen. Give those their own key.
- The catalog may underprice image output from image models.
