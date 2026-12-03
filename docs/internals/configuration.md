# Workspace and configuration

A workspace is one directory with the configuration file, the profile catalog and the run registry. `src/config.ts` holds the `Workspace` service, which makes a workspace and loads its configuration. This page states the facts that the service rests on. [Configuration](../config.md) describes the file for a user.

## The workspace directory

- `WorkspaceHome` in `src/home.ts` holds the absolute path of the workspace. The services of a workspace read it from there, so two workspaces in one process do not share anything.
- `resolveHome` gives the default: the value of `ULTRAFUZZ_HOME`, taken against the working directory when it is relative, or `.ultrafuzz` in the home directory of the user when the variable is unset or empty. Only the command line reads it, and only when `--home` is absent.

## Init

- `init` makes the workspace directory, `runs` and `prompts` with mode 0700. A directory that exists keeps its mode.
- `init` installs the bundled profiles into `prompts`. It adds what is missing and changes nothing that exists. So a file that the user edited is kept, and a file that is new in the package is added, also inside a profile that the user edited.
- A profile that changed in the package is therefore not updated in a workspace that has it. The copy keeps its old manifest and prompt and gets the new files, so it is a mix of two versions with a digest of its own. `init` has no switch that overwrites. The way to the new profile is to remove its directory below `prompts` and to run `init` again.
- Whether an entry exists is decided without following a symbolic link. An entry of any kind at the place of a bundled file or link is kept, and nothing is written through a link, also when the target of the link does not exist.
- A bundled directory needs a real directory at its place, or nothing. A file or a symbolic link there makes `init` fail with a `ConfigError`, and nothing is installed through the link. A directory at the place of a bundled file or link fails in the same way. The rule holds for `prompts` itself. The message is frozen, because the command line prints it and a script can hold it. It is the sentence of the recursive copy (`cp`) of the runtime.
- `init` goes through the entries of each bundled directory in the order of their names, compared as JavaScript compares strings (by UTF-16 code unit, without a locale), and not in the order in which the file system lists the directory. Of two entries that it must refuse, the message names the one whose name is first, and the entries before it in that order are installed.
- A new file and a new directory get the mode that they have in the package. A symbolic link of the package is installed as a link to the full path of its target. Files that tools leave in the package ([Profile catalog](profiles.md)) are not installed.
- `init` writes the configuration template with mode 0600, and only when no `ultrafuzz.toml` exists. An existing file is never changed.
- Two inits of one workspace at the same time both succeed.
- `BundledProfiles` holds the directory of the bundled profiles. Its default is `profiles` next to the directory of the module, which is right both for `src/` and for the bundle in `dist/`.

## Loading

- The file is parsed as TOML. A syntax fault is reported in the words of the TOML parser.
- The parsed document is decoded with a Schema. A key that the schema does not have is a fault: a typing error in a key must not be ignored, because `modle = "..."` would start a run with another model.
- A file with a fault is refused with one sentence for one fault: `Config <table>.<key> must be <rule>.`, `Unknown config <table> field: <keys>`, `Invalid repository alias: <alias>` or `Config has no [<executor>] table, ...`.
- Of several faults, one is reported, and which one is frozen. Scripts and stored run records hold these sentences, so a file with two faults must keep its sentence. The Schema reports the faults of the whole file in its own order, and `FROZEN_CHECK_ORDER` in `src/config.ts` puts them in the frozen order.
- The order is:
  1. The unknown keys of the root.
  2. `defaults` is a table. Then `openrouter`, `openai` and `anthropic`, in this order: each one that is present is a table.
  3. The unknown keys of `defaults`, then those of `openrouter`, of `openai` and of `anthropic`.
  4. `defaults.harness`, then `defaults.auth`, then `defaults.executor`.
  5. `[docker]`, then `[modal]`. For each: it is a table, its unknown keys, `timeout_seconds` is a positive integer, `timeout_seconds` is in its range, `cpu`, `memory_mib`, `image`.
  6. The selected executor has a table.
  7. `repositories` is a table.
  8. Each repository, in the order of the file. For each: its alias, it is a table, its unknown keys, `results_repository`, `url`, `scope`, `revision`, then its `results_repository` is no audited repository.
  9. `openrouter.key_env`, then `openai.key_env`, then `anthropic.key_env`, then `anthropic.token_env`, then `openai.auth_file`.
  10. The profile catalog is a real directory.
  11. `defaults.model`, `defaults.effort`, `defaults.audit_profile`, `modal.app`, `modal.environment`.
  12. `[retention]`: it is a table, its unknown keys, `days`.
- The five keys of step 11 and the table of step 12 are checked after the profile catalog. So a file with a fault in one of them and no other fault gives the sentence of the catalog when `<home>/prompts` is missing or is not a directory.
- The retention table came after the order was frozen, so it is the last step: a file that had a fault before still gives the sentence that it gave.
- Every rule of the file is a check of the text as it is in the file. The Schema does not report a rule on a changed value when another key of the file has a fault. So the `owner/name` rule of `results_repository` tests the text without the address parts, and the change that removes them comes after it.
- A table that is present is always checked, also the table of the executor that is not selected. Only the table of the selected executor must be present. A launch can name the other executor when its table is present.
- The three provider tables `[openrouter]`, `[openai]` and `[anthropic]` are optional, and a file without any of them loads. A value of another type at one of these names is refused with `Config <table> must be a TOML table.` `[openrouter]` must have `key_env` when it is present. `[anthropic]` takes `key_env` and `token_env` and must have at least one of them: a table with `token_env` alone loads, and a table with neither gives the sentence of a missing `key_env`. `[openai]` takes `key_env` and `auth_file` by the same rule. Every other table refuses `token_env` and `auth_file` as an unknown key. Each table is checked, also the table of a provider that no launch uses. A launch needs the table of the provider of its harness only, and no table when `--key-env` is given. The launch reports a missing table, not the load ([Model routes](model-routes.md)).
- `key_env` is the name of an environment variable: a letter or an underscore, then letters, digits and underscores. A missing, empty or non-string value gives `Config <table>.key_env must be a non-empty string.` Another text gives `Config <table>.key_env must name an environment variable.` `anthropic.token_env` has the same rule and the same two sentences with its own name, and an absent `token_env` is no fault. So a key that was pasted into the file is refused, because the forms of the provider keys have a hyphen. A key under another name, such as `api_key`, is refused as an unknown key of the table.
- `openai.auth_file` is the path of a file on the host and never its content. It is a non-empty string that starts with `/` or with `~/` and has a character after that. A missing value is no fault. An empty or non-string value gives `Config openai.auth_file must be a non-empty string.` Another text, such as a relative path, `~user/...` or pasted JSON, gives `Config openai.auth_file must be an absolute path or a path that starts with ~/.` The loaded value is the text as it was written: `~/` is resolved when the file is read ([Model routes](model-routes.md#the-chatgpt-subscription-row)). The load does not look at the file.
- `defaults.auth` is optional and is `api-key` or `subscription`. Another value gives `Config defaults.auth must be one of api-key, subscription.` The file accepts both words for every harness. Whether the harness offers the mode is a check of the launch, and so is whether the table has the key that the mode reads.
- Docker is the default executor. A file that has a `[modal]` table, no `[docker]` table and no `executor` key selects Modal.
- A string value must have a character that is not white space. `defaults.model` is the exception: it can be empty, because a launch can name the model.
- A number must be finite and greater than zero. TOML can write `inf` and `nan`, and both are refused.
- `timeout_seconds` is between 3600 and 86400. It covers the continuation and the export of the results.
- An omitted `defaults.auth` is not filled in: the loaded value has no `auth` key, and the route lookup of a launch reads an absent mode as `api-key`.
- An omitted `defaults.audit_profile` selects `v2/pareto`. The template of `init` names `v2/pareto` too, so a new workspace and a file without the key use the same profile.
- The template has the resources of the completed Pareto runs: 8 CPUs and 65536 MiB in both executor tables, and 86100 seconds in the `[modal]` table, which is the longest run that Modal gives. The `[docker]` table has 21600 seconds. All of them are inside the ranges of the checks above.
- The template has the three provider tables, each with the conventional variable of its provider: `OPENROUTER_API_KEY`, `OPENAI_API_KEY` and `ANTHROPIC_API_KEY`. Its comments say which harness uses which table, that the model ID has the form of the provider of the harness, and that Ultrafuzz sets no spending limit, so the key should have one at the provider. `auth` is a comment line there, and so are `token_env` of the `[anthropic]` table and `auth_file` of the `[openai]` table.
- `results_repository` can be a GitHub address. The prefix `https://github.com/`, then the final slashes, then a final `.git`, then the slashes before it are removed, and the rest must be `owner/name`. The final slashes go first, so an address that ends in `.git/` gives the name without `.git`. An address that ends in `/.git` gives the same name.
- The `results_repository` of a table must not be the repository of the `url` of any table, its own or another. Of several such tables, the first in the order of the file is named. The fault is found in the parsed document and not in the decoded value, so it keeps its place in the order when a key that is checked later has a fault too.
- Two addresses are the same repository when both have a GitHub identity and the identities are equal. `gitHubIdentity` in `src/config.ts` gives the identity: the owner and the name in lower case. It reads a plain `owner/name`, an `https`, `http` or `ssh` address of `github.com`, `www.github.com` or `ssh.github.com` with any port, any user information and a final dot of the host, and the form `git@github.com:owner/name`, each with or without a final `.git` and final slashes, in any letter case. Every other text has no identity: a local path, a `file:` address, an address on another host. The reading is wide on purpose, because an identity is only ever used to refuse. A plain `owner/name` is a GitHub repository here because the source staging reads it as one before it reads anything as a path.
- The sentence of this fault prints the two values as the file has them. User information in the `url` other than the user `git` is left out, because it can be a credential. The address parser that gives the identity also decides what the user information is: it removes white space around the address, reads a scheme with any number of slashes and ends the user information at the last `@` before the host. An address that holds user information other than a lone `git` is printed in the normal form of that parser, without it.
- `retention.days` is a number above zero, and not only a whole number: a part of a day lets a test and a first trial of `cleanup` remove a store without a wait of days. An omitted `[retention]` table, and a table without `days`, give 7. The period is not copied into a run record: `cleanup` reads it from the file each time.
- `<home>/prompts` must be a real directory. A symbolic link there is refused.

## The loaded value

- The keys of the loaded value have a fixed order, whatever the order in the file: `executor`, `harness`, `model`, `effort`, `audit_profile`, `auth` in the defaults, and `cpu`, `memory_mib`, `timeout_seconds`, `image`, `app`, `environment` in an executor table. The executor table is copied into the `executor` block of each new run record, so this order is the key order in `run.json`. The tables of the root are in the order `defaults`, `docker`, `modal`, `openrouter`, `openai`, `anthropic`, `repositories`. The repositories keep the order of the file. `retention` is the last key of the loaded value, and it is always there.
- An optional key that the file does not have is absent from the loaded value.
- The table of the repositories has no inherited keys. A lookup of an alias such as `toString` or `constructor` finds nothing unless the file has that alias, so a launch for such a name is an unknown repository.

## Failures

- `ConfigError`: the file or the catalog is missing or has a fault, or an entry of the wrong kind is at the place of a bundled profile entry. The message is the sentence for the user.
- `FileSystemFailure`: every other failure of the file system, in the words and with the code of the system.
