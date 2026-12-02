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

- No other module knows which harness belongs to which provider. The engine, the worker and the reconciler read the table, and the executors and the harness adapters get the variable of the route from their caller. A new route is a new row, and a row with a new source key needs the three places of [Outside the table](#outside-the-table).
- The module is pure and imports nothing that only the host has, because the worker bundle imports it. `src/types.ts` takes the provider names and the auth modes of the record schema from it.
- The harness is the selector. Each provider has one harness, so no configuration key and no flag names a provider: a second selector would have to agree with the first.

## Lookup

- `routeOf({ harness, auth })` returns the row, or the sentence of the refusal. An absent auth mode means `api-key`.
- The refusal names the harness, the mode that was asked for and the modes that the harness has rows for: `The harness <harness> does not offer the auth mode <mode>. It offers: <modes>.`
- Both auth modes are legal words of the configuration schema, of the `--auth` flag and of the record schema. No row has the mode `subscription`, so a launch refuses it for every harness.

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
- The reconciler reads the provider names from the module to find every `key_env` of the configuration for the redaction at collection ([Redaction](redaction.md)).

## Outside the table

- Every row of today has the source key `key_env`, and three places rest on that. A row whose credential source has another key needs a change in each of them:
  - The type of a row in `src/routes.ts` allows `key_env` as the only key of a source.
  - The schema of `src/config.ts` has one shape for the three provider tables, with `key_env` as a required key, and its frozen check order lists `<table>.key_env` only. A provider table that holds only another key is refused today.
  - `credentialVariablesOf` in `src/reconciler.ts` reads `key_env` of each provider table for the redaction at collection, and not the source key of the rows.
- A new row also needs the environment of its harness in `src/harness-adapters.ts`, where the adapter decides what the harness gets beside the variable of the row.
- Three texts name the harness of each provider by hand and do not read the table: the comments of the configuration template in `src/config.ts`, the description of `--model` in `src/commands/launch.ts`, and the user pages. A new row needs a look at them.
