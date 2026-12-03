# Optional GitHub publication

Publication is off by default. A run without it needs no GitHub setup. Publication has not been run against a real GitHub repository with this release.

To turn it on:

1. Authenticate the GitHub CLI on the host with `gh auth login`, or set `GH_TOKEN`. Git gets its credentials for `github.com` from the GitHub CLI and never asks at the terminal.
2. Set `results_repository = "owner/name"` under the repository in `ultrafuzz.toml`. The repository must be private and must have a default branch.
3. Launch with `--publish`.

`--publish` without a results repository is refused before launch. A run that was launched without `--publish` stays on your machine until you publish it with `publish <id>`.

## Publish a run after its launch

`publish <id>` publishes a run that has ended. It starts no audit and no harness: it reads the local package of the run. What it does depends on the run:

- The run is collected and was launched without `--publish`: the local package is published. Nothing is downloaded.
- The run has ended and has no local package, because its collection failed or is not done, or because the package was removed: the run is collected first, as `collect` does it, and then it is published. If the collection fails, nothing is published, and the exit code is 1. The publication is then `pending`, or it is still `failed` or `published` when it was that before the command.
- The publication of the run failed or is pending: it is tried again.
- The run is already published: the publication runs again. The same files give no new commit and the same pull request. A closed pull request is opened again. If the pull request was merged and the local package differs from the merged files, the run stays published and the command does not fail, as described below.
- The run is still active: the command is refused with `Run <id> is still active. Publish it when it has ended.` The command asks the executor first, so a run that has just ended is collected and published, one time. A publication that fails then is not tried a second time by the same command.
- The run never started: the command is refused with `Run <id> did not start, so there is nothing to publish.`

The destination of a run does not move. `launch` records the results repository of the configuration also without `--publish`, and `publish` uses the recorded one. A later change of `results_repository` in `ultrafuzz.toml` changes nothing for a run that has one in its record. Only when the record has none does `publish` read the configuration: it takes the `results_repository` of the repository whose `url` is the source of the run, and it writes it to the record. Two addresses are the same source when they are GitHub addresses of the same owner and name, or when they are the same text. If no repository of the configuration has that source, if the one that has it sets no `results_repository`, or if two of them disagree, the command is refused with `Run <id> has no results repository. Set results_repository under the repository of this run in ultrafuzz.toml, and run publish again.` The branch and the directory always follow from the run ID and the label.

A refusal does not turn publication on. In every other case the run has publication on after the command, as if it was launched with `--publish`: a publication that failed is tried again by the next `status`, `wait`, `collect`, `watch` or `publish`. `publish` prints what `collect` prints, and its exit code is 1 when the collection or the publication failed.

## The results repository is never an audited repository

Ultrafuzz writes a branch and a pull request to the results repository, and it never writes to a repository that it audits. So the results repository of a table must not be the repository of any `url` in `ultrafuzz.toml`. Two addresses name the same repository when both are GitHub addresses with the same owner and name. Letter case, a final `.git`, a final slash and the form of the address (`owner/name`, `https://github.com/owner/name`, `ssh://git@github.com/owner/name`, `git@github.com:owner/name`) make no difference.

There are two refusals:

- When the configuration is loaded. Every command but `init` loads it first, so no command that reads a run or launches one works until the file is changed, and a launch is refused before anything is sent to the executor and before a run is recorded. The sentence is `Config repositories.<alias>.results_repository is <value>, the audited repository of repositories.<alias> (<url>). Set it to a private repository that no repository in ultrafuzz.toml audits.`
- At each publication attempt, also a later attempt and the attempt for a run that `recover` wrote. The publisher compares the results repository of the run record with the source of the same record, and it also compares the name that GitHub answers for the results repository, which is another name after a rename or a transfer. The sentence is `Results repository <owner/name> is the audited repository of this run (<source>). Nothing was published. Set results_repository in ultrafuzz.toml to another private repository and launch again.` When only the name that GitHub answers is the source, the sentence starts `Results repository <owner/name> is <name on GitHub> on GitHub, the audited repository of this run`.

The second refusal is a failed publication: the run stays collected, the local package is complete, and nothing was cloned or pushed. The run record keeps its results repository, so a later attempt for the same run fails in the same way. Set `results_repository` to another private repository and launch a new run. [Security](security.md) states what the comparison cannot see.

A published run has the branch `ultrafuzz/<run-id>` and one pull request. The result package is copied to `attempts/<label>/runs/<run-id>/`. Publication replaces only the files that it wrote before, keeps files that other tools added, and never force-pushes. It checks out only the directory of the run, and it adds each file of the package also when an ignore rule of the results repository matches it. The published copy is the whole package: publication compresses nothing and leaves out nothing for its size. A failed publication does not start a new download or a new audit. The next `status`, `wait`, `collect` or `publish` tries it again from the local package.

GitHub refuses a file above 100 MB. The publication of a package with such a file fails with the sentence of GitHub, and `status` shows it in the line `Publication failed`. The run stays collected, and the local package and its report are complete.

Merged results are never changed. A later collection of a published run can give another package: a completion record showed late, or you used `collect --force`. If the pull request was merged before that, the run stays published and the merged files stay as they are. `publish` finds the same when it runs again for such a run. This is not a failed publication, so the command does not fail and `watch` does not try again. The command writes one line to standard error, `status` shows the line `Not published again`, and the record keeps the reason in `publication.error`. The new package is only on your machine. This also holds when the record has no address of the pull request, for example after `recover`: the publisher finds the merged request by the branch of the run and records its address.

A run that has its pull request can have a later publication that fails for another reason. Then `status` shows both lines, `Results PR` and `Publication failed`, and the next `status`, `wait`, `collect` or `publish` tries again.
