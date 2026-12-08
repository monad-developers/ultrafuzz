# Source staging and publication

This page states the facts behind four modules: `src/host-command.ts`, `src/git.ts` and `src/github.ts` run `git` and `gh` on the host, `src/source.ts` stages the audited source and the reference inputs of a run, and `src/publish.ts` publishes a result package to a GitHub repository. [Security](../security.md) and [Optional GitHub publication](../publication.md) say what a user sees. This page says why the code is as it is.

## Commands on the host

`git` and `gh` run through the `Subprocess` service of `src/subprocess.ts`.

- Each call reads the environment of the process again. A change of `PATH` or of a token between two calls is seen by the next call. The tests rely on this: they put a recording `git` or `gh` first on `PATH`.
- Both tools run in the process group of ultrafuzz and keep its terminal. A Ctrl-C at the terminal reaches them directly, and `ssh` can ask for a passphrase.
- No call has a time limit. A `gh` or `git` that hangs holds its caller. In a collection the caller holds the operation lock of the run.
- When the fiber of a call is interrupted, the tool gets SIGTERM, and SIGKILL after 5 seconds. Only the tool itself is signalled, not its group, because the group is the one of ultrafuzz.
- The exit code is a number. A tool that a signal from 1 to 31 ended has 128 plus the signal number, as in a shell. A tool that a signal from 32 to 64 ended has the code 0 and counts as a success with the output that it wrote ([Platform modules](platform-modules.md), "Child processes").
- A tool that cannot start fails with the sentence of the system, for example `Executable not found in $PATH: "git"`.

### The two option sets of git

Every `git` call starts with a fixed list of `-c` options. The caller cannot leave one out.

| Option or variable | Source snapshot | Results publication | Reason |
| --- | --- | --- | --- |
| `core.hooksPath=/dev/null` | yes | yes | No hook of the host or of a cloned repository runs. |
| `protocol.ext.allow=never` | yes | no | A submodule address of the audited repository cannot start a command on the host. |
| `commit.gpgsign=false` | no | yes | The commit of a publication has a fixed author and is never signed with a key of the user. |
| `credential.https://github.com.helper=` then `=!gh auth git-credential` | yes | yes | The helper list for `github.com` is emptied and then set to the GitHub CLI. Other hosts and local remotes keep the configuration of the user. |
| `GIT_TERMINAL_PROMPT=0` | yes | yes | A missing credential is an error and not a question at the terminal. |
| `GIT_LFS_SKIP_SMUDGE=1` | yes | no | A clone and a checkout leave LFS pointers as they are. The large files are fetched in one later step. |

### Failure sentences

- A failed `git` call of a source snapshot reads `Git <verb> failed: ` and then the last 2000 characters of what git wrote.
- A failed `gh` call names the first two words of its command line, then the exit code, then the last 3000 characters: `gh repo failed (1): ...`.
- A failed `git` call of a publication names git and the verb of the call, then the exit code, then the last 3000 characters: `git fetch failed (128): ...`. The options that every git call of a publication starts with are not in the sentence, and neither are the settings that one call adds: the commit gets its author name and address as settings, and a commit that fails reads `git commit failed (<code>): ...`. The sentence is stored in the run record as the error of the publication.
- The text is what the tool wrote to standard error, or what it wrote to standard output when standard error is empty. The value of each environment variable whose name holds `TOKEN`, `KEY`, `PASSWORD` or `SECRET` and that has 8 or more characters is replaced first, as are texts with the form of a known key.

### Answers of gh

`gh repo view` and `gh pr list` are asked for named JSON fields, and a Schema decodes the answer.

- An answer that is not JSON fails with the sentence of the JSON parser.
- `gh repo view` is asked for `isPrivate`, `defaultBranchRef` and `nameWithOwner`. `nameWithOwner` is the name that GitHub has for the repository now, which differs from the name that was asked after a rename or a transfer.
- An answer that is JSON without the fields fails with `gh repo view did not return the fields that were asked for (...)`. This holds for each field, so an answer without `nameWithOwner` is no answer and nothing is published.
- A pull request is `merged` when its state is `MERGED` or when it has a merge time. Otherwise it is `closed` when its state is `CLOSED`, and `open` for every other state.
- An empty name of the default branch and an empty base branch count as no branch.
- The result of `gh pr create` is a value with three cases: created with a pull request address, answered without an address, or refused with what gh wrote. A refusal is not a failure of the call, because the publication first looks for a pull request that another collector opened.

## Source staging

### The snapshot

A snapshot is the tree of one commit without each file and directory whose name is in `NAMES_LEFT_OUT_AT_ANY_DEPTH`. The names are those of credential stores, caches and Git metadata.

- The tree is copied by a walk in `src/source.ts`, not with the copy of `FileSystem`. That copy turns a relative link target into an absolute path of the host and has no filter.
- A directory gets mode 0755. A file gets 0755 when it has any execute bit, and 0644 otherwise. A link is made again with the same target. A device, a pipe or a socket is refused.
- Names are copied in sorted order, and each entry of the archive has the time stamp 0. Two archives of one commit that are made on one machine are equal byte for byte.
- The walk returns each path that it left out of a fresh clone, one entry for a directory. `.git` is not in that list, because Git writes it and the commit does not hold it.
- The scope of a repository in `ultrafuzz.toml` limits the prompt. It does not limit the snapshot, because a build or a test can need files outside the scope.

### Two kinds of tree

The walk knows whether it copies a fresh clone or a directory of the host.

- A fresh clone holds no file of this machine, and the snapshot leaves the listed names out. So a link to such a name, for example into `node_modules`, only has no target, and it is kept. A project can track such a link, for example the Foundry library of a project that uses both Hardhat and Foundry, and an `npm install` during the audit gives the link its target. A link into `.git` is refused.
- A host directory is a path input or the checkout of a dependency. There a link to any listed name is refused.
- In both, a link is refused when it is absolute, leaves the tree or needs more than 40 steps to resolve. The check follows link components only to validate them. It never reads a target.

### Clone and checkout

- Without a revision, the default branch is cloned with its submodules.
- With a revision, the clone checks out nothing. The revision is fetched and checked out into the empty tree, and only then are its own submodules fetched. A clone of the default branch first would leave the submodules of that branch in the snapshot and would need each of them to be reachable.
- Git LFS is used only when a tracked path of the commit has the `lfs` filter. Then `git lfs` must be installed, the files are pulled, and a path that is still a pointer afterwards fails the launch.
- The repository and its submodules are checked for LFS files one after another: the repository first, then the submodules in the order of their paths, where the names of one directory are compared as JavaScript compares strings (by UTF-16 code unit, without a locale). The order in which the file system lists a directory plays no part, so of two submodules with a file that stays a pointer, the launch fails with the path of the one that is first in that order.

### Where the result goes

- The clone, the clean tree and the archive are made in a temporary directory inside the destination. The directory is removed on every path, also after an interruption. A removal that fails, or that does not end in 5 minutes, is given up: the directory stays, and the staging keeps its result or its failure. The engine hands on only the archive and the workspace, so a clone that stays does not reach the sandbox.
- For the audited source, `workspace/` is put in place first and `source.tar.gz` second. The two steps are not one atomic step, but an interruption cannot fall between them.
- The archive is written with `tar` as a gzip archive, in portable form, with the time stamp 0, and with entries relative to `.`. The worker unpacks it.
- The archive names a directory before what the directory holds, and the entries of one directory together, in the order of their names. The names are compared as JavaScript compares strings, by UTF-16 code unit and without a locale. The order in which the file system lists a directory plays no part. The compressed bytes also depend on the zlib library of the runtime, so two machines can write different files for the same entries.
- A path that is gone when the archive is written, or that became another file or directory since the tar library looked at it, fails the snapshot. The tar library would leave such a path out with a warning, so the archive is written in its strict mode. The archive of a staged run, which `tarOfDirectory` in `src/executor.ts` writes for both executors, has the same order below each name that it packs and the same strict mode.
- A dependency input gets `workspace/` only. Its checkout is staged as a reference input, with the link rules of a host directory.

### Reference inputs

- All inputs are copied to a temporary directory next to the destination. The destination is replaced only after every input passed, so a refused input leaves the earlier destination as it was.
- An input cannot be a link, cannot have a listed name, and cannot overlap the destination.
- The hash of a file input is the SHA-256 of its bytes. The hash of a directory input covers sorted names, link targets, the execute bit and the bytes of each file, and nothing else, so it does not change with time stamps or owners.
- The recorded path of an input is its path in the worker, `/run-data/reference/<name>`.

## Publication

### Checks before the clone

The record must name a results repository in the form `owner/name`, and its branch and directory must be `ultrafuzz/<run-id>` and `attempts/<label>/runs/<run-id>`. The results repository must not be the source of the run. This is checked two times with the GitHub identity of `src/config.ts` ([Workspace and configuration](configuration.md), "Loading"): first the name in the record against `source.repository` of the record, before `gh` is called, and then the `nameWithOwner` that `gh repo view` answers against the same source, before the privacy check. Both checks are in the publisher and not in the engine, because every attempt goes through the publisher: the first one, a retry, an attempt of `publish`, and the attempt for a recovered record, whose source and results repository come from the run store and not from the configuration. No second `gh` call resolves the source, because that call can fail for a reason that is no identity, for example a token that cannot read a private source. The repository must be private and must have a default branch. The package directory must not be a link. `publish` adds no check of its own: it writes a results repository only into a record that has none, and the attempt that follows goes through these checks. A failure of these checks is given whole.

From the clone on, a failure keeps the last 3000 characters of its sentence, with secrets of the environment replaced. `ResultsMerged` is the exception: it is passed on as it is, because its sentence holds no text of git or gh and names only the run ID.

### The run directory in the results repository

- `gh repo clone` makes the checkout, without files. Then only the directory of the run is checked out, so the cost of a publication does not grow with the runs that the repository already holds. The checkout is a sparse checkout in cone form, which also holds the files that lie directly in each parent directory, so a link on the path to the run directory is still seen and refused. A git that cannot do this checks out the whole tree. A git that has the sparse checkout command but fails to set the directory of the run can leave a sparse checkout of another directory behind, so the publication then turns the sparse checkout off and works with the whole tree.
- The contents of the results repository are not trusted. A path is written only when no component of it is a link and each parent is a directory.
- The package is walked before anything is written. An entry that is no regular file and no directory fails the publication with `Cannot publish non-regular artifact: <path>`. The entries of each directory are visited in the order of their names, compared as JavaScript compares strings (by UTF-16 code unit, without a locale), so of two such entries the sentence names the one whose name is first. The package can be one that an earlier `collect` wrote, so the order in which the file system lists a directory must play no part in the sentence, which is stored as the error of the publication.
- The file `.ultrafuzz-files.json` in the run directory lists the files that ultrafuzz wrote. A file that is not on the list belongs to another tool.
- Every collision with a file of another tool is found before any file is changed.
- A listed file that the package no longer has is removed. A file of the package that is new in the run directory is created with mode 0644.
- The run directory is added with `--force`, so an ignore rule of the results repository or of the host cannot leave a file of the package out of the commit without an error.

### Push and pull request

- The package is applied on the newest remote state: the base branch of a merged pull request, else the branch of the run when the remote has it, else the head of the newest pull request, else the default branch.
- A push is never forced. When the remote rejects it because another push won, the remote state is fetched again and the package is applied on top. There are three attempts.
- A merged pull request is compared with its base branch. The same files give the old address. Other files fail with `ResultsMerged`, which carries the address of the merged pull request, because the local record can be without it.
- A pull request that was merged between the push and the lookup is a plain failure. The next collection compares the files.
- A closed pull request is opened again. When no pull request exists, one is created, and the list is read once more: a pull request that another collector opened in between is used, and the refused creation is then no failure.

### Interruption

The temporary checkout is removed on every path, also after an interruption. A removal that fails, or that does not end in 5 minutes, is given up: the checkout stays in the temporary directory of the system, and the publication keeps its pull request or its failure. The engine runs a whole collection without interruption, so a publication that it started runs to its end. A publication that fails after an interruption was requested is not recorded, and the collection before it is not recorded either (`docs/internals/run-lifecycle.md`, "Collection and publication").
