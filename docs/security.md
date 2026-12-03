# Security

This page describes which credentials enter the worker and what the runner limits. It also links the security notes of the other pages.

## Credentials and limits

Only the credential of the model route of the run enters the worker, under one variable: `OPENROUTER_API_KEY` for a run with OpenCode, `CODEX_API_KEY` (the OpenAI API key) for a run with Codex, and `ANTHROPIC_API_KEY` for a run with Claude Code. A run with Claude Code on a Claude subscription gets the token as `CLAUDE_CODE_OAUTH_TOKEN` and no API key. The keys of the other providers and the credential of the other auth mode stay on the host, also when the configuration names them. The harness gets a new environment with this one credential, and it inherits no other credential from the worker. GitHub and Modal credentials stay on the host. The host clones the source and sends a snapshot to the worker. The snapshot is the tree of the commit without each file and directory that has one of these names, at any depth: `.git`, `.git-credentials`, `.netrc`, `.ssh`, `.aws`, `.env`, `.npmrc`, `.pypirc`, `.cache`, `.npm`, `node_modules`, `__pycache__` and `.pytest_cache`. These are names of credential stores and caches. A path with such a name is left out also when the commit tracks it, so a build that needs it (for example a tracked `.npmrc`) can fail or change in the worker. `launch` writes one line to standard error when it left out a tracked path, and the run record lists the paths in `omitted` with the prefix `source/` (50 at most, then a count). A tracked link to such a name is kept; it has no target until the run makes one. A launch fails, and names the link, when a tracked link is absolute, points out of the tree or points into `.git`. The same names are left out of each `--input`; there a link to such a name is refused. A public target needs no login. A private GitHub target over HTTPS uses the credentials of the GitHub CLI, so run `gh auth login` on the host first.

Ultrafuzz enforces timeouts. It does not enforce a spending limit and does not watch the cost of a run. So use a key that has a spending limit at the provider. This holds for an OpenRouter key, an OpenAI key and an Anthropic key alike. A subscription token has no spending limit of this kind: a run uses the allowance of the plan, and the cost that the run records is an estimate at the token prices of the API and no charge. The network of the worker is not restricted.

The configuration file holds the name of the variable of each key and never a key. `--key-env` names another variable for one run. The key is not in a command argument, in the run record or in `job.json`.

## Audited repositories get no write

The only writes of Ultrafuzz to GitHub are the branch and the pull request of a published run in the results repository. A results repository that is an audited repository is refused: when the configuration is loaded, and again at each publication attempt, before the clone. [Optional GitHub publication](publication.md) has the sentences.

The comparison has these limits:

- It compares GitHub identities, which are the owner and the name of an address of `github.com`. A local path, a `file:` address and an address on another host have no identity and are never equal to a results repository. A local clone of the results repository as `url` is not seen.
- The audited repository is not looked up on GitHub. The results repository is: a results name that GitHub answers under the name of the source of the run is refused. A `url` that is an old name of the results repository is not seen.
- At a publication the run record is compared with the source of its own run only. The other audited repositories of the configuration are compared when the configuration is loaded, which every command but `init` does first.

## Automatic cleanup

Automatic cleanup is off until you say yes to the question of the first `launch` or run `cleanup --timer install` ([Automatic cleanup](executors.md#automatic-cleanup)).

- **What it may remove.** The timer and the pass of `watch` remove what `cleanup` removes, and nothing else: the container and the volume of a Docker run, and the Volume of a Modal run, for runs in the registry of the workspace that ended longer ago than the retention period. On Docker this also removes the container that holds the key of the run in its environment. A store is removed only when it is still the one that the run made. Local files, published results, the worker image, the Modal app and stores without a local record are never removed. A run that was not collected loses its report.
- **No credential in a unit.** The service unit holds three paths: the `bun` program, the command-line file and the workspace. It has no `Environment=` line and no token, and Ultrafuzz writes no token to any other file. The timer finds Modal credentials only in `~/.modal.toml`, through the Modal client library. Without them it leaves the Modal runs.
- **Rights.** The timer is a systemd unit of your user. It runs with your rights and needs no root, and Ultrafuzz does not turn lingering on for your user. The two unit files have the mode 0644 and hold no secret. The file `automatic-cleanup.json` has the mode 0600 and holds the answer, its time and the name of the timer unit.
- **The program that the timer runs.** The unit names the `bun` program and the command-line file by their paths at the install. Whoever can replace one of these two files decides what the timer runs each hour, as for every program that you start from that checkout.

## Claude subscription token

A run with the auth mode `subscription` uses a token that `claude setup-token` made. Ultrafuzz has no login, makes no token and does not renew or refresh one. It reads the token from the variable that `anthropic.token_env` or `--key-env` names, and from no file: `~/.claude/.credentials.json` is never read and never copied.

- The token is long-lived. Anthropic documents a life of one year, and the token works for the account until it ends or is revoked. Whoever has it can use the subscription, so keep it like an API key. The agent in the worker runs with the token in its environment, as it does with an API key.
- The token is handled like a key: it is in no command argument, not in the run record and not in `job.json`. Its value is replaced in the transcript, the logs, the record and every other output of the run, in the worker. It is replaced again at collection when the host still holds it in a variable that `anthropic.token_env` names, or in a variable whose name holds `TOKEN`, `KEY`, `PASSWORD` or `SECRET`. A variable that only `--key-env` named, with a name without one of these words, is not known at collection. The form `sk-ant-...`, which a token from `claude setup-token` has, is replaced also when the value is not known.
- Ultrafuzz writes no credential file into the home of Claude Code. The result package leaves out every file with the name of a credential store, also where it otherwise must hold every file: `.credentials.json`, `credentials.json`, `credentials`, `auth.json`, `.env` and its variants, `id_rsa` and `id_ed25519`. Such a file is listed in `omitted` with the reason `credential store excluded`, and the package is still built.
- The bare mode of Claude Code does not read `CLAUDE_CODE_OAUTH_TOKEN`. The worker does not use that mode. A later version of Claude Code can make it the default of `--print`, and the route would then need a change.

## Related notes

- Model routes: [which harness uses which key or token](config.md#model-routes).
- Docker: [the key is readable through Docker](executors.md#docker-default).
- Modal: [the Volume is sensitive](executors.md#modal).
- Profiles: [a profile is trusted](profiles.md).
- Collected outputs: what [redaction](results.md) replaces.
