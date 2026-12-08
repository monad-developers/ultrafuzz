# Start here

These pages document Ultrafuzz v0.2. The [README](../README.md) has the summary and the shortest path to a first run.

The specification is [issue #1342](https://github.com/monad-developers/ultrafuzz/issues/1342). This release has no compatibility with v0.1. It has no workflow graph, no evaluator and no autoresearch loop.

## Pages

To run an audit:

- [Quick start with Docker](quick-start.md): the first run, from a checkout to the report.
- [Example launches](examples.md): three public repositories and the commands that audit them.
- [Configuration](config.md): the configuration file and the workspace directory.
- [Profiles and inputs](profiles.md): the three bundled profiles, their inputs and their files.
- [Executors](executors.md): Docker and Modal, what a run leaves there and how to remove it.
- [Tools in the worker image](worker-image.md): the pinned tools of the image and its Debian base.

To follow and collect runs:

- [Command line](cli.md): every command and option, and what the commands do when a step fails.
- [Watch many runs](watch.md): the `watch` command.
- [Completion and timeouts](completion.md): when a run ends and what its outcome fields mean.
- [Result package](results.md): the files of a collected run and redaction.
- [Optional GitHub publication](publication.md): a pull request with the result package.

To judge and change this release:

- [Security](security.md): credentials, limits and the other security notes.
- [Status](status.md): the evidence matrix of the real runs, what the tests cover, what is not proven and what is not included.
- [Development and tests](development.md): the checks, the layout of the source with its internals pages, the two live tests and the CI workflows.
