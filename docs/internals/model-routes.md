# Model routes

A model route is a harness with the provider of its models and an auth mode. `src/routes.ts` holds the table of the routes. This page states the facts that the table rests on. [Configuration](../config.md#model-routes) describes the routes for a user.

## The table

- `ROUTES` has one row for each route. A row holds the harness, the provider (`openrouter`, `openai` or `anthropic`), the auth mode (`api-key` or `subscription`), the place of the credential source in the configuration (a provider table and its key), the one variable that carries the credential into the worker, and the words that name the credential in a refusal.
- The rows are:

| Harness | Provider | Auth mode | Credential source | Variable in the worker | Words |
| --- | --- | --- | --- | --- | --- |
| `opencode` | `openrouter` | `api-key` | `openrouter.key_env` | `OPENROUTER_API_KEY` | an OpenRouter API key |
| `codex` | `openai` | `api-key` | `openai.key_env` | `CODEX_API_KEY` | an OpenAI API key |
| `claude-code` | `anthropic` | `api-key` | `anthropic.key_env` | `ANTHROPIC_API_KEY` | an Anthropic API key |
| `claude-code` | `anthropic` | `subscription` | `anthropic.token_env` | `CLAUDE_CODE_OAUTH_TOKEN` | a token from claude setup-token |

- No other module knows which harness belongs to which provider. The engine, the worker and the reconciler read the table, and the executors and the harness adapters get the variable of the route from their caller. A new route is a new row, and a row with a new source key needs the places of [Outside the table](#outside-the-table).
- The module is pure and imports nothing that only the host has, because the worker bundle imports it. `src/types.ts` takes the provider names and the auth modes of the record schema from it.
- The harness is the selector. Each provider has one harness, so no configuration key and no flag names a provider: a second selector would have to agree with the first.

## Lookup

- `routeOf({ harness, auth })` returns the row, or the sentence of the refusal. An absent auth mode means `api-key`.
- The refusal names the harness, the mode that was asked for and the modes that the harness has rows for: `The harness <harness> does not offer the auth mode <mode>. It offers: <modes>.`
- Both auth modes are legal words of the configuration schema, of the `--auth` flag and of the record schema. Only `claude-code` has a row with the mode `subscription`, so a launch refuses that mode for `opencode` and for `codex`.

## The form of a model ID

- `modelRefusal(route, model)` checks the form of the ID and nothing more. No catalog is asked, and an ID of the right form can still be unknown to the provider.
- An OpenRouter ID names its vendor: it holds a `/`. An ID for the OpenAI API or the Anthropic API holds none.
- A route of another provider with an ID that holds a `/` is refused: `Model <id> is an OpenRouter model ID. OpenRouter models run with the harness opencode. The harness <harness> runs <provider> models: give the model ID as the <provider> API names it.`
- The OpenRouter route needs a vendor, a `/` and a model, after the optional prefix `openrouter/` that the worker removes ([Worker](worker.md)). So `gpt-5`, `vendor/`, `/model` and `openrouter/gpt-5` are refused, and `openrouter/vendor/model` passes. A model of the vendor `openrouter` needs the prefix twice, for example `openrouter/openrouter/auto`, because the worker removes one. The sentence is: `Model <id> is not an OpenRouter model ID: OpenRouter IDs have the form vendor/model. OpenAI models run with the harness codex, and Anthropic models run with the harness claude-code.` An ID that has only the prefix before its model, such as `openrouter/auto`, gets one more sentence after it: `The prefix openrouter/ is not counted as the vendor: a model of the vendor openrouter is written openrouter/openrouter/auto.`
- The harness names in both sentences come from the rows of the table.

## Where a route is used

- A launch resolves the route from the harness and the auth mode, where `--auth` comes before `defaults.auth`. It then finds the name of the host variable: `--key-env`, or else the key of the row in the configuration. Without both it fails with `Credential source <table>.<key> is not configured. Add an [<table>] table with <key> to ultrafuzz.toml, or pass --key-env at launch.` An unset or empty variable fails with `Set <name> to <words>.` All these refusals come before the record is written and before an executor is asked ([Run lifecycle](run-lifecycle.md)).
- The launch writes `provider` and `auth` of the row into the harness block of the record ([Run record](run-record.md)). The model is recorded as it was given.
- The launch gives the executor a credential with two parts: the variable of the row and the value that it read on the host. The name of the host variable does not travel. So `openai.key_env = "OPENAI_API_KEY"` on the host becomes `CODEX_API_KEY` in the worker.
- The worker looks up the route again from `harness.name` and `harness.auth` of its job and reads the variable of that row ([Worker](worker.md)).
- The reconciler reads the credential source of every row, `CREDENTIAL_SOURCES`, to find each variable that the configuration names for the redaction at collection ([Redaction](redaction.md)). `variableNamedBy` in `src/config.ts` reads the name of the variable of one source from the configuration, for the launch and for the reconciler.

## The Claude subscription row

- The credential is a token that `claude setup-token` prints. Claude Code reads it from `CLAUDE_CODE_OAUTH_TOKEN`. The token is long-lived, and nothing in ultrafuzz makes, renews or refreshes it. The file of an interactive login, `~/.claude/.credentials.json`, is not a source: that login expires and is refreshed by Claude Code, and a copy would put a credential file into the run store.
- In Claude Code, `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_API_KEY` rank above `CLAUDE_CODE_OAUTH_TOKEN`. The harness gets only the variable of the row, so both are absent on this route ([Worker](worker.md)).
- The bare mode of Claude Code does not read `CLAUDE_CODE_OAUTH_TOKEN`. The arguments of the adapter do not have `--bare`. Anthropic states that the bare mode becomes the default of `--print` in a later release, so a newer pin of Claude Code can need a change of the arguments.
- The usage of a run on this row keeps the figure of Claude Code in `cost_usd`, and when Claude Code printed a result line, its provenance starts with the sentence that it is a token-price estimate and no charge. A figure of zero is recorded as `null`. A run without a result line has the cost `null` and the provenance `unavailable` ([Worker](worker.md#sessions-and-usage)).
- No real run has used this row ([Status](../status.md)).

## Outside the table

- A source is a provider table and one of two keys: `key_env`, which every table has, and `token_env`, which only `[anthropic]` has. A row whose credential source has another key, or `token_env` in another table, needs a change in each of these places:
  - The type `CredentialSource` in `src/routes.ts` lists the pairs of a table and a key that a row can name.
  - The schema of `src/config.ts` has one shape for `[openrouter]` and `[openai]`, with `key_env` as a required key, and another for `[anthropic]`, with `key_env` and `token_env` and the rule that one of them is present. Its frozen check order lists `<table>.key_env` and `anthropic.token_env`.
  - `variableNamedBy` in `src/config.ts` reads the key of a source from its table.
- A new row also needs the environment of its harness in `src/harness-adapters.ts`, where the adapter decides what the harness gets beside the variable of the row.
- Three texts name the harness of each provider by hand and do not read the table: the comments of the configuration template in `src/config.ts`, the description of `--model` in `src/commands/launch.ts`, and the user pages. A new row needs a look at them.
