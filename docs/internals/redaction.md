# Redaction and the result package

`src/redaction.ts` removes secrets from text and from the files of a run, in the worker and on the host. `src/artifacts.ts` builds the result package on the host; the reconciler calls its `packageOutputs`. This page states the facts that both rest on. [Results](../results.md) describes the package for a user.

## What is replaced in a text

`redactText(text, secrets)` returns the new text and the number of replacements. It works in this order:

1. Each exact secret that the caller gives becomes `[REDACTED]`. The longest secret is replaced first, so a secret that holds another one is replaced whole. An exact secret is always replaced, also when it is one of the public development fixtures below.
2. A 64-digit hexadecimal value after the label `private key` or `secret key` (with a space, a hyphen, an underscore or nothing between the words) becomes `[REDACTED PRIVATE KEY]`. The first ten accounts of Anvil's documented development mnemonic are left alone. A 64-digit value without the label is a hash and stays.
3. An OpenRouter key, an Anthropic credential, an OpenAI key, a Google API key and a Modal token ID or secret become `[REDACTED]`. An OpenRouter key is `sk-or-v1-` and 32 or more characters. An Anthropic credential is `sk-ant-`, a kind of lower-case letters with optional digits (such as `api03`), a hyphen, and 20 or more characters. An OpenAI key is `sk-proj-`, `sk-svcacct-` or `sk-admin-` and 20 or more characters, or `sk-` and 40 or more characters. The characters are letters, digits, `_` and `-`. The floor of 40 keeps ordinary words and short slugs that start with `sk-`, such as `sk-learn`. A slug of 40 or more such characters after `sk-` at a word boundary is replaced. A Modal token has letters and digits only after `ak-` or `as-`, and no letter, digit, hyphen or underscore stands before the prefix: a slug such as `used-as-collateral-without-a-health-check` is ordinary text.
4. A token of three base64url parts becomes `[REDACTED JWT]` when its first two parts decode to JSON and the header names an algorithm.
5. A run of 12, 15, 18, 21 or 24 words of the BIP39 list, separated by white space only, becomes `[REDACTED MNEMONIC]` when its checksum is valid. Twelve words that only look like a mnemonic stay. Three public development mnemonics stay.

The function finds positive matches only. It is no proof that a text has no secret.

## Secrets from the environment of the host

- `environmentSecrets` returns the values of the variables whose name holds `TOKEN`, `KEY`, `PASSWORD` or `SECRET`, in any case. A caller can name more variables, and their values are returned whatever their names are.
- The reconciler names the variables of every `key_env` of the configuration, of all three provider tables, and of `anthropic.token_env`, for the package of a collection. These are the credential sources of the rows of the route table. It reads the configuration when its layer is built and the environment at each collection. So a key in a variable such as `OPENAI_PROD` is replaced when a provider table names that variable.
- A variable that only `--key-env` named at launch is not known at a later collection, unless its name holds one of the four words. The redaction of a failed host command (`src/host-command.ts`) and of a failure sentence knows variables by the four words only. In these cases the forms above still match a provider key.
- A value shorter than eight characters is not taken. A value such as `1` or `false` is an ordinary word, and its replacement would change reports, transcripts and file names.
- A key that a caller knows exactly, such as the key of a run, is given to `redactText` directly and has no length limit.

## The redaction pass of the worker

- The worker redacts its output directory before the completion record, so the first copy to durable storage is redacted. The harness logs and the exported OpenCode sessions are also redacted as they are written.
- The pass visits the entries of each directory in name order and never follows a link. It reads regular files only.
- A `.gz` file is unpacked, redacted and packed again. A file with that name that does not unpack is redacted as it is.
- A file that is no UTF-8 text is redacted byte for byte: an exact secret is still found, and every other byte stays.
- A file with a match is replaced whole. The new content goes to `<file>.ultrafuzz-redact-<process ID>.tmp`, which is created exclusively so that a link at this name cannot move the write, gets the owner and the mode of the old file, and is renamed. A process that ends during the write leaves the old file whole. A write or a rename that fails removes the temporary file, and that removal is given up after 10 seconds. A file without a match is not touched.
- A file with the name of such a temporary file is skipped. An interrupted pass can leave one, and it is no output.
- The pass asks before each file whether it must stop. The files after that point stay as they are, and the record says that the pass stopped.
- A file that cannot be read fails the pass. The worker records this as a failed collection, not as a failed publication: the host redacts again before it packages.

## The result package

- The host builds the package from the downloaded outputs and never changes them. It builds in a new directory beside the destination and puts it in place by a rename, so a failed build leaves the earlier package as it was. A failed build removes its directory. A removal that fails, or that does not end in 5 minutes, is given up: the build keeps its failure, and the directory `.ultrafuzz-artifacts-<random>` stays beside the destination.
- Every file name and every text is redacted again, with the secrets that the host environment holds at that time and with the patterns. A key that was rotated or unset since the launch is not among those secrets, and then only its form is found. A worker that was stopped before its own pass leaves outputs that only this second pass redacts.
- A report, a prompt, a transcript, a session file, a file of the profile snapshot, `run.yml` and `usage.yml` are mandatory. When one of them cannot be packaged, the whole build fails with `Cannot package mandatory artifact <path>: <reason>. Original outputs remain in the run store.`
- Every other file that cannot be packaged is left out and listed in `omitted` with its reason: a link or a special file, a fuzz corpus, Git metadata, a credential store, a binary file, a gzip file that does not unpack, a file of an interrupted redaction pass.
- A file with the name of a credential store is never mandatory. The names are `.env` and `.env.<suffix>`, `credentials`, `credentials.json`, `.credentials.json` (the store of a Claude Code login), `auth.json` (the store of a Codex login), `id_rsa` and `id_ed25519`. Such a file below `raw/profile/` or `raw/sessions/` is left out with the reason `credential store excluded`, and the package is built. The worker copies the whole native home of the harness to `raw/profile/installed/<harness>`, so a store that a harness wrote there would otherwise be packaged or would fail every collection of the run.
- The package has no size rule. No file is compressed, left out or cut for its size, and the package has no largest size. A `.gz` file of the outputs is unpacked, redacted and packed again under its own name.
- Two files whose names are the same after redaction fail the build with `compressed path collides with <path>`, so that neither replaces the other. The sentence says `compressed`, and no file is compressed: records and tools that hold the sentence keep it.
- `run.yml` holds the record without the fields `publication`, `collection`, `last_observed_at` and `usage`. Those change with every status call and hold paths of the host, while the package describes the execution. A second collection of the same outputs therefore gives the same file. `usage.yml` holds the usage.
- `run.yml` also holds `prompt`, the redacted text of `prompt.txt`, after the keys of the record, and `prompt_redactions` when that redaction replaced something. The record itself has no prompt. The prompt is written as a literal block, so its lines are not folded. The file is parsed again before it is written: when the parsed prompt is not the text, which the YAML library does for a block that has white space only, the prompt is written as a double-quoted scalar instead. A reader of `run.yml` therefore gets the text of the packaged `prompt.txt` exactly.
