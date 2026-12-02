# Security

This page describes which credentials enter the worker and what the runner limits. It also links the security notes of the other pages.

## Credentials and limits

Only the OpenRouter key enters the worker. GitHub and Modal credentials stay on the host. The host clones the source and sends a snapshot to the worker. The snapshot is the tree of the commit without each file and directory that has one of these names, at any depth: `.git`, `.git-credentials`, `.netrc`, `.ssh`, `.aws`, `.env`, `.npmrc`, `.pypirc`, `.cache`, `.npm`, `node_modules`, `__pycache__` and `.pytest_cache`. These are names of credential stores and caches. A path with such a name is left out also when the commit tracks it, so a build that needs it (for example a tracked `.npmrc`) can fail or change in the worker. `launch` writes one line to standard error when it left out a tracked path, and the run record lists the paths in `omitted` with the prefix `source/` (50 at most, then a count). A tracked link to such a name is kept; it has no target until the run makes one. A launch fails, and names the link, when a tracked link is absolute, points out of the tree or points into `.git`. The same names are left out of each `--input`; there a link to such a name is refused. A public target needs no login. A private GitHub target over HTTPS uses the credentials of the GitHub CLI, so run `gh auth login` on the host first.

Ultrafuzz enforces timeouts. It does not enforce a spending limit, so use an OpenRouter key that has one. The network of the worker is not restricted.

## Audited repositories get no write

The only writes of Ultrafuzz to GitHub are the branch and the pull request of a published run in the results repository. A results repository that is an audited repository is refused: when the configuration is loaded, and again at each publication attempt, before the clone. [Optional GitHub publication](publication.md) has the sentences.

The comparison has these limits:

- It compares GitHub identities, which are the owner and the name of an address of `github.com`. A local path, a `file:` address and an address on another host have no identity and are never equal to a results repository. A local clone of the results repository as `url` is not seen.
- The audited repository is not looked up on GitHub. The results repository is: a results name that GitHub answers under the name of the source of the run is refused. A `url` that is an old name of the results repository is not seen.
- At a publication the run record is compared with the source of its own run only. The other audited repositories of the configuration are compared when the configuration is loaded, which every command but `init` does first.

## Related notes

- Docker: [the key is readable through Docker](executors.md#docker-default).
- Modal: [the Volume is sensitive](executors.md#modal).
- Profiles: [a profile is trusted](profiles.md).
- Collected outputs: what [redaction](results.md) replaces.
