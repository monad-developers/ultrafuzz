# Profile catalog

A profile catalog is a directory of profiles. `src/profiles.ts` holds the `ProfileCatalog` service, which lists, loads and stages profiles and renders the prompt of a run. This page states the facts that the service rests on. [Profiles and inputs](../profiles.md) describes the bundled profiles for a user.

## Catalog and names

- The catalog of a workspace is `<home>/prompts`. `ProfileCatalog.layer` reads the workspace from `WorkspaceHome`. `ProfileCatalog.at(root)` is a catalog in another directory. No environment variable selects a catalog.
- A profile is a directory with a manifest `profile.json` and a prompt `prompt.mdx`. Its name is its path below the root of the catalog, with lower-case letters, digits, dots, underscores and hyphens in each part.
- The manifest must have the name of its directory, a description that is not blank, a boolean `available`, and a list of harnesses that is not empty and has no harness twice. `requires_properties` is optional and counts as false when it is absent. Other keys are ignored. One sentence, with the path of the manifest, refuses a manifest with any other content.
- A manifest that is not JSON is refused in the words of the JSON parser. A byte order mark at the start of the file stays in the text, so such a manifest is not JSON. A profile without a manifest or without a prompt fails in the words of the system.
- `load` checks each part of the path of a profile. None may be a symbolic link, so a catalog cannot reach outside its root.
- A symbolic link and a special file inside a profile are refused. A profile is regular files and directories only.
- `list` reads the manifests one after the other, in the order of the walk. Of two manifests with a fault it reports the first.

## Files that are no part of a profile

Tools leave files in a profile directory: Python writes `__pycache__` directories and `.pyc` files, and macOS writes `.DS_Store`. These names are not listed, not hashed, not staged, and not installed into a workspace.

## Staging and the digest

- `stage` copies every file of a profile to a directory and returns a SHA-256 digest. The engine stores the digest in the run record as `profile.sha256`.
- For each file, in the order of the walk, the digest takes the relative path with forward slashes, a zero byte, the size in bytes as decimal text, a zero byte, and the bytes of the file.
- The walk sorts the entries of each directory with `localeCompare(name, "en")` and goes into a directory at its place in that order. This is not the order of the code points: `a.md` comes before `B.md`. Any other order gives another digest for the same profile, so the order cannot change.
- A profile holds text only. A file with a zero byte, or one that is not UTF-8, fails the staging. The collector accepts only text below `raw/profile`, so such a file would fail the collection after the audit has run. The launch fails instead and names the file.
- A staged file gets the default mode, not the mode of the profile file.
- The destination must be empty and must be outside the profile directory. Staging is not atomic: a failure leaves the files that were written.

## Prompt

- The prompt of a run is a heading, the run context as JSON, the working rules, and the body of `prompt.mdx`.
- MDX is a distribution format here, not a template language. The body is trimmed and copied as text. Nothing in it is evaluated or replaced.
- The run context names the repository, the commit, the scope, the paths of the run, the time, a suggested fuzzing budget, the inputs, and then the harness, the model and the effort of the run. The scope of a repository without one is the text `Entire supplied repository`. An input without a source run has no `source_run` key.
- `harness` and `model` are the values of the run record, so the model is the text that the configuration or the launch gave. A run without an effort has no `effort` key: the harness then uses its own default, and no text stands for it. A profile whose workflow starts subagents reads these three values to tell each subagent what runs it.
- The suggested fuzzing budget is a third of the time of the harness, at most four hours and at least one second.
- `renderPrompt` reads `prompt.mdx` from the directory of the profile that it is given. The engine gives it the staged copy of the profile, so the prompt of a run is made from the bytes that the digest of the run covers. A prompt file of the catalog that is edited after the staging does not change the prompt of that run.
- A profile with `requires_properties` needs an input with the name `properties`.
