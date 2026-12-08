# Model routes

A model route is a harness with the provider of its models and an auth mode. `src/routes.ts` holds the table of the routes. This page states the facts that the table rests on. [Configuration](../config.md#model-routes) describes the routes for a user.

## The table

- `ROUTES` has one row for each route. A row holds the harness, the provider (`openrouter`, `openai` or `anthropic`), the auth mode (`api-key` or `subscription`), the place of the credential source in the configuration (a provider table and its key), the one variable that carries the credential into the worker, and the words that name the credential in a refusal. The key of the source also says what the credential is: `key_env` and `token_env` name a variable of the host, and `auth_file` names a file of the host. `isLoginFile(route)` is true for a row with `auth_file`.
- The rows are:

| Harness | Provider | Auth mode | Credential source | Variable in the worker | Words |
| --- | --- | --- | --- | --- | --- |
| `opencode` | `openrouter` | `api-key` | `openrouter.key_env` | `OPENROUTER_API_KEY` | an OpenRouter API key |
| `codex` | `openai` | `api-key` | `openai.key_env` | `CODEX_API_KEY` | an OpenAI API key |
| `claude-code` | `anthropic` | `api-key` | `anthropic.key_env` | `ANTHROPIC_API_KEY` | an Anthropic API key |
| `claude-code` | `anthropic` | `subscription` | `anthropic.token_env` | `CLAUDE_CODE_OAUTH_TOKEN` | a token from claude setup-token |
| `codex` | `openai` | `subscription` | `openai.auth_file` | `ULTRAFUZZ_CODEX_AUTH_JSON` | a ChatGPT login of the Codex CLI |

- No other module knows which harness belongs to which provider. The engine, the worker and the reconciler read the table, and the executors and the harness adapters get the variable of the route from their caller. A new route is a new row, and a row with a new source key needs the places of [Outside the table](#outside-the-table).
- The module is pure and imports nothing that only the host has, because the worker bundle imports it. `src/types.ts` takes the provider names and the auth modes of the record schema from it.
- The harness is the selector. Each provider has one harness, so no configuration key and no flag names a provider: a second selector would have to agree with the first.

## Lookup

- `routeOf({ harness, auth })` returns the row, or the sentence of the refusal. An absent auth mode means `api-key`.
- The refusal names the harness, the mode that was asked for and the modes that the harness has rows for: `The harness <harness> does not offer the auth mode <mode>. It offers: <modes>.`
- Both auth modes are legal words of the configuration schema, of the `--auth` flag and of the record schema. `claude-code` and `codex` have a row with the mode `subscription`, and `opencode` has none, so a launch refuses that mode for `opencode`.

## The form of a model ID

- `modelRefusal(route, model)` checks the form of the ID and nothing more. No catalog is asked, and an ID of the right form can still be unknown to the provider.
- An OpenRouter ID names its vendor: it holds a `/`. An ID for the OpenAI API or the Anthropic API holds none.
- A route of another provider with an ID that holds a `/` is refused: `Model <id> is an OpenRouter model ID. OpenRouter models run with the harness opencode. The harness <harness> runs <provider> models: give the model ID as the <provider> API names it.`
- The OpenRouter route needs a vendor, a `/` and a model, after the optional prefix `openrouter/` that the worker removes ([Worker](worker.md)). So `gpt-5`, `vendor/`, `/model` and `openrouter/gpt-5` are refused, and `openrouter/vendor/model` passes. A model of the vendor `openrouter` needs the prefix twice, for example `openrouter/openrouter/auto`, because the worker removes one. The sentence is: `Model <id> is not an OpenRouter model ID: OpenRouter IDs have the form vendor/model. OpenAI models run with the harness codex, and Anthropic models run with the harness claude-code.` An ID that has only the prefix before its model, such as `openrouter/auto`, gets one more sentence after it: `The prefix openrouter/ is not counted as the vendor: a model of the vendor openrouter is written openrouter/openrouter/auto.`
- The harness names in both sentences come from the rows of the table.

## Where a route is used

- A launch resolves the route from the harness and the auth mode, where `--auth` comes before `defaults.auth`. For a row whose credential is a login file it then reads the file ([The ChatGPT subscription row](#the-chatgpt-subscription-row)). For every other row it finds the name of the host variable: `--key-env`, or else the key of the row in the configuration. Without both it fails with `Credential source <table>.<key> is not configured. Add an [<table>] table with <key> to ultrafuzz.toml, or pass --key-env at launch.` An unset or empty variable fails with `Set <name> to <words>.` All these refusals come before the record is written and before an executor is asked ([Run lifecycle](run-lifecycle.md)).
- The launch writes `provider` and `auth` of the row into the harness block of the record ([Run record](run-record.md)). The model is recorded as it was given.
- The launch gives the executor a credential with two parts: the variable of the row and the value that it read on the host. The name of the host variable does not travel. So `openai.key_env = "OPENAI_API_KEY"` on the host becomes `CODEX_API_KEY` in the worker. For the row with a login file the value is the text of the file, and the path does not travel. The executors treat it as every other credential: one variable by name on the Docker create line with the value in the environment of the client, and one entry of the Modal secret.
- The worker looks up the route again from `harness.name` and `harness.auth` of its job and reads the variable of that row ([Worker](worker.md)).
- The reconciler reads the credential source of every row, `CREDENTIAL_SOURCES`, to find each variable that the configuration names for the redaction at collection ([Redaction](redaction.md)). `variableNamedBy` in `src/config.ts` reads the name of the variable of one source from the configuration, for the launch and for the reconciler. It gives nothing for the source `openai.auth_file`, which names no variable: for that source the reconciler reads the token values of the file itself.

## The Claude subscription row

- The credential is a token that `claude setup-token` prints. Claude Code reads it from `CLAUDE_CODE_OAUTH_TOKEN`. The token is long-lived, and nothing in ultrafuzz makes, renews or refreshes it. The file of an interactive login, `~/.claude/.credentials.json`, is not a source: that login expires and is refreshed by Claude Code, and a copy would put a credential file into the run store.
- In Claude Code, `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_API_KEY` rank above `CLAUDE_CODE_OAUTH_TOKEN`. The harness gets only the variable of the row, so both are absent on this route ([Worker](worker.md)).
- The bare mode of Claude Code does not read `CLAUDE_CODE_OAUTH_TOKEN`. The arguments of the adapter do not have `--bare`. Anthropic states that the bare mode becomes the default of `--print` in a later release, so a newer pin of Claude Code can need a change of the arguments.
- The usage of a run on this row keeps the figure of Claude Code in `cost_usd`, and when Claude Code printed a result line, its provenance starts with the sentence that it is a token-price estimate and no charge. A figure of zero is recorded as `null`. A run without a result line has the cost `null` and the provenance `unavailable` ([Worker](worker.md#sessions-and-usage)).
- No real run has used this row ([Status](../status.md#evidence-matrix)).

## The ChatGPT subscription row

- The credential is the login file of the Codex CLI, `auth.json` in the home of Codex. `src/codex-login.ts` owns what ultrafuzz knows of its shape: `auth_mode` is `chatgpt`, `tokens` is an object with a `refresh_token`, and `last_refresh` is a date. Unknown keys are ignored. The secret values of a login are the whole text and each string of 8 characters or more at any depth of `tokens`, also inside an object or a list. The floor is there because the harness can write the file: without it a value such as `a` would blank the outputs.
- `freshLoginText` is the launch check. It looks at the path before it opens it, so a file above 64 KiB is refused by its size and is not read. It fails with `LoginRefused` and one of seven sentences: no file, a path that is no file (a directory, a named pipe), a path that the system refuses to look at or to read (the sentence holds the words of the system), larger than 64 KiB, an API-key login (`auth_mode` is `apikey`, or the file has `OPENAI_API_KEY` and no tokens), no ChatGPT login, and a last refresh more than 6 days before the clock of the launch. A login of exactly 6 days passes, and so does a last refresh in the future. The engine calls it in the place where it reads the variable of another row, so all seven come before the record is written and before an executor is asked. `--key-env` is refused for this row before the file is read, and a configuration without `openai.auth_file` gives the sentence of a source that is not configured, without the words on `--key-env`.
- The reason for the limit of 6 days: the refresh token is single-use, Codex refreshes at about 8 days, and a run lasts 24 hours at most. A worker that refreshes ends the login of the host and of every other run with a copy. The limit lowers the chance and proves nothing, because Codex also refreshes after a refused request ([Security](../security.md#chatgpt-login-file)).
- A path that starts with `~/` is read below `HOME` of the host environment, or below the home directory of the user when `HOME` is unset or empty. It is never read below the working directory. The same function resolves the path for the launch and for the collection.
- The host file is opened for reading only. Nothing writes it, and a copy that a worker changed is never brought back.
- The worker turns the variable into the file and gives the harness no credential variable ([Worker](worker.md)). The adapter of Codex adds `forced_login_method = "chatgpt"` for the auth mode `subscription`, so a key in the file or the environment cannot change the way Codex signs in.
- The usage of a run on this row has the cost `null` and a provenance that starts with `ChatGPT subscription; no charge per token;` ([Worker](worker.md#sessions-and-usage)).
- No real run has used this row, and no test reads a real login ([Status](../status.md#evidence-matrix)).

## Outside the table

- A source is a provider table and one of three keys: `key_env`, which every table has, `token_env`, which only `[anthropic]` has, and `auth_file`, which only `[openai]` has. A row whose credential source has another key, or one of the two last keys in another table, needs a change in each of these places:
  - The type `CredentialSource` in `src/routes.ts` lists the pairs of a table and a key that a row can name.
  - The schema of `src/config.ts` has one shape for `[openrouter]`, with `key_env` as a required key, another for `[anthropic]`, with `key_env` and `token_env`, and a third for `[openai]`, with `key_env` and `auth_file`. Each of the last two has the rule that one of its keys is present. Its frozen check order lists `<table>.key_env`, `anthropic.token_env` and `openai.auth_file`.
  - `variableNamedBy` in `src/config.ts` reads the key of a source from its table, and has one case for each key.
  - A source that is no variable needs its own read in the engine and in the reconciler, as `auth_file` has.
- A new row also needs the environment of its harness in `src/harness-adapters.ts`, where the adapter decides what the harness gets beside the variable of the row.
- Three texts name the harness of each provider by hand and do not read the table: the comments of the configuration template in `src/config.ts`, the description of `--model` in `src/commands/launch.ts`, and the user pages. A new row needs a look at them.
