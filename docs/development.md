# Development and tests

This page describes the checks, the layout of the source, the two live tests and the CI workflows.

```sh
bun run check
```

`check` runs six steps in this order and stops at the first one that fails. It needs Bun, Git and Python 3.11 or later. It needs no Docker, no Modal account and no key. Every step runs under Bun, so the host needs no Node.

| Step | Command | What it checks |
|---|---|---|
| Types | `bun run typecheck` | The TypeScript compiler with the strict flags of `tsconfig.json`, over `src`, `scripts` and `tests`. |
| Lint | `bun run lint` | The rules of the table under [Rules](#rules), over every file that Git knows. No file can switch a rule off. |
| Effect diagnostics | `bun run lint:effect` | The diagnostics of the Effect language service over the whole project. Errors and warnings fail the step. The step also fails when the language service did not check every file. |
| Unit tests | `CI=true bun test` | The tests in `tests/`. Some start real child processes: `sh`, `ps`, `id` and other standard tools, and Bun itself. `CI=true` gives the rules of the CI runner on your machine too: Bun then refuses `test.only`. |
| Pareto tests | `bun run test:pareto` | The Python tests of the Pareto tools. |
| Build | `bun run build` | The bundles in `dist/`: `cli.js` with the files that it loads when a command needs them, and `worker.js`, which is one file. |

You can run each step alone. `bun scripts/lint.ts <path>...` checks the files and directories that you name, and in a directory it checks every file.

The list `effectDiagnosticsBaseline` in `package.json` names diagnostics of the Effect language service that are accepted. It is empty. Each entry would accept one diagnostic of one rule in one file, and an entry whose diagnostic is gone fails the step. To change how strict an Effect diagnostic is, change its severity in the `plugins` block of `tsconfig.json`.

## Rules

This table holds every rule that `bun run check` and the CI workflows apply. The column "Step" names the step of `check`, or the workflow, that fails. No file can switch a rule off: a comment is itself refused, so no comment can silence a rule.

`bun run lint` reads every file that Git knows in the repository: the tracked files, and the new files that `.gitignore` does not leave out. It needs no list of directories, so a new file is checked from its first commit. Outside a Git work tree it fails and asks for paths. It reads regular files only: no rule checks a symbolic link, whatever its name and its target, so a link is not checked for comments and is never a file of an unknown type.

| Rule | Step | What it forbids | Where | Why |
|---|---|---|---|---|
| `strict` | Types | An implicit `any`, a value that can be `null` or `undefined` used without a check, and the other errors of the strict mode of TypeScript. | `src/`, `scripts/`, `tests/`. | A wrong assumption about a value is found before the program runs. |
| `noUncheckedIndexedAccess` | Types | An element of an array or of a record used as if it were always there. | `src/`, `scripts/`, `tests/`. | An index can miss, and the type must say so. |
| `exactOptionalPropertyTypes` | Types | `undefined` given to an optional property whose type does not name it. | `src/`, `scripts/`, `tests/`. | An absent key and a key with the value `undefined` differ in a stored record and in JSON output. |
| `noImplicitOverride` | Types | A method that replaces one of the base class without the word `override`. | `src/`, `scripts/`, `tests/`. | A rename in the base class must not leave a method that replaces nothing. |
| `noImplicitReturns` | Types | A function with a path that returns nothing. | `src/`, `scripts/`, `tests/`. | A forgotten branch gives `undefined` without a word. |
| `noFallthroughCasesInSwitch` | Types | A `case` with code that runs on into the next `case`. | `src/`, `scripts/`, `tests/`. | A missing `break` is a defect that looks like an intention. |
| `noUnusedLocals`, `noUnusedParameters` | Types | A local name, an import or a parameter that nothing reads. | `src/`, `scripts/`, `tests/`. | Dead code misleads the reader. |
| `allowUnreachableCode: false` | Types | Code that can never run, such as a statement after a `return`. | `src/`, `scripts/`, `tests/`. | Dead code misleads the reader. |
| `verbatimModuleSyntax`, `isolatedModules` | Types | An import of a type without the word `type`, and code that cannot be compiled one file at a time. | `src/`, `scripts/`, `tests/`. | Bun compiles each file alone and keeps the imports as they are written. |
| `erasableSyntaxOnly` | Types | Syntax that is more than a type and is not JavaScript: an `enum`, a `namespace` with code, a parameter property. | `src/`, `scripts/`, `tests/`. | Bun removes the types and changes nothing else. |
| `no-comment` | Lint | A comment. | Every text file: TypeScript, JavaScript (also the forms `<!--` and `-->`), JSON, YAML, the Dockerfiles, shell scripts, `.gitignore`, `.dockerignore`, `CODEOWNERS` and SVG. | A comment is not checked by anything and goes stale. The code says it with a name, a type or a test, and a reason that no name can carry is on a page under `docs/`. |
| `no-unknown-file-type` | Lint | A file of a type for which the lint knows no comment form. | Every file. | A new kind of file must not escape the comment rule without a decision. |
| `no-type-assertion` | Lint | `as` and `<Type>value`, except `as const`. | TypeScript and JavaScript. | An assertion switches the type check off for one value. |
| `no-non-null` | Lint | The `!` after an expression, a variable or a field. | TypeScript and JavaScript. | It hides a missing value from the type check. |
| `no-any` | Lint | The type `any`. | TypeScript and JavaScript. | It switches the type check off for everything that the value reaches. |
| `no-console` | Lint | The global `console`. | `src/`. | Output goes through the `Console` service, so that a stray line cannot break `--json` and a test can read what was printed. |
| `no-long-name` | Lint | A name of more than 40 characters, where it is declared and where it is used. The `#` of a private field counts. A member name in quotes counts when it could be written without them. | TypeScript and JavaScript. | A name that needs a sentence is a comment in disguise: the code needs another shape, such as a type, a smaller function or a table. |
| `no-third-parameter` | Lint | A third positional parameter of a named function. | `src/`, `scripts/`, `tests/support/`. | The reader of a call with three bare values must look up which is which, and two values of one type can change places without an error. An object argument names each value. |
| `no-boolean-parameter` | Lint | A parameter of a named function whose written type is `boolean`, `Boolean`, `true`, `false` or a union with one of them, or whose default is `true` or `false`. | `src/`, `scripts/`, `tests/support/`. | `stop(run, true)` does not say what is true. A field of an object argument, or a union of two words, does. |
| `no-focused-test` | Lint | `.only`, also written as `["only"]` or taken out with `const { only } = test`. | `tests/`. | A focused test turns every other test of its file off, and the suite stays green. Bun refuses it only when `CI` is set. |
| `no-unconditional-skip` | Lint | `.skip` and `.todo`, except as one side of a `condition ? a : b` whose condition reads `process`; `.skipIf` and `.todoIf`; `.if` of `test`, `it` and `describe`; each of these written as `["skip"]` or taken out with `const { skip } = test`; the names `xit`, `xtest` and `xdescribe`. | `tests/`. | A skipped test proves nothing and looks like a test. Only a property of the host may skip one: the switch of a live test, the user, the platform. |
| `no-test-only-export` | Lint | An export that only files outside `src/` import and that is not on the list of excepted exports, also when another file of `src/` passes it on with `export ... from`. | `src/`. | Nothing in the source exists for a test. A test goes through the entry that the program uses, so it still passes when the inside changes. |
| `no-unused-export` | Lint | An export that no other file imports. | `src/`. | It is dead code, or a name that is public for no reader. |
| `no-stale-exception` | Lint | An entry of the list of excepted exports that needs no exception any more. | `src/`. | The list must not grow old. |
| `no-open-record` | Lint | A record of unknown values: `Record<string, unknown>`, `ReadonlyRecord<string, unknown>` and an index signature whose value type is `unknown`. | `src/`, except the two files at a boundary of free JSON. | Past the boundary a value has a type that says what it holds. |
| `outdatedApi` | Effect diagnostics | A function of Effect 3 that Effect 4 removed or renamed. | `src/`, `scripts/`, `tests/`. | The source is Effect 4 code, and much written knowledge is about Effect 3. |
| `tryCatchInEffectGen` | Effect diagnostics | `try` and `catch` inside an Effect generator. | `src/`, `scripts/`, `tests/`. | The failure of an effect is a value and is not thrown, so the `catch` would not see it. |
| `runEffectInsideEffect` | Effect diagnostics | `Effect.runPromise`, `Effect.runSync` and their kin inside Effect code. | `src/`, `scripts/`, `tests/`. | The inner run loses the services, the interruption and the scope of the outer one. |
| `returnEffectInGen`, `nestedEffectGenYield`, `unnecessaryEffectGen`, `unnecessaryFailYieldableError` | Effect diagnostics | A generator that returns an effect instead of its result, a `yield*` of a bare inner `Effect.gen`, a generator around one single effect, and `Effect.fail` around an error that can be yielded. | `src/`, `scripts/`, `tests/`. | Each is a wrapper that adds a layer and no meaning, and the first one is an effect that never runs. |
| `catchUnfailableEffect` | Effect diagnostics | Error handling on an effect that cannot fail. | `src/`, `scripts/`, `tests/`. | The handler is dead code. |
| `unsafeEffectTypeAssertion`, `anyUnknownInErrorContext` | Effect diagnostics | A type assertion that narrows the errors or the requirements of an effect, and `any` or `unknown` as the error type or the requirement type. | `src/`, `scripts/`, `tests/`. | The type of an effect is the list of what can go wrong and of what it needs. |
| `extendsNativeError` | Effect diagnostics | A class that extends `Error`. | `src/`, `scripts/`, `tests/`. | An expected failure is a tagged error, which the source can handle by its tag. |
| `serviceNotAsClass` | Effect diagnostics | A service that is a variable and not a class. | `src/`, `scripts/`, `tests/`. | One form for every seam: a class with its production layer as the member `layer`. |
| `effectDoNotation` | Effect diagnostics | The `Effect.Do` helpers. | `src/`, `scripts/`, `tests/`. | One style for a sequence of steps: `Effect.gen` or `Effect.fn`. |
| `globalConsoleInEffect`, `globalDateInEffect`, `globalTimersInEffect`, `globalRandomInEffect`, `globalFetchInEffect`, `processEnvInEffect` | Effect diagnostics | The global `console`, `Date`, `setTimeout` and `setInterval`, `Math.random`, `fetch` and `process.env` inside Effect code. | `src/`, `scripts/`, `tests/`. | Each has a service that a test can replace: the test clock, a console that records, an environment that the test gives. |
| Other diagnostics | Effect diagnostics | Every other diagnostic of the Effect language service that is an error or a warning at its default level, such as an effect that is made and never run. | `src/`, `scripts/`, `tests/`. | The defaults of the language service are kept. |
| A failing test | Unit tests, Pareto tests | A test of `tests/` or of the Pareto tools that fails. With `CI=true`, Bun also refuses `test.only`. | `tests/`, `profiles/v2/pareto/`. | The tests state the behaviour that must stay. |
| A broken build | Build | Source that Bun cannot bundle into `dist/cli.js` and `dist/worker.js`. | `src/`. | The package ships the bundles, not the source. |
| The built command line starts | `Check` workflow | A built command line that does not start, and one that loads the `modal` package for `--version`, `init`, `profiles` or `list`. | `dist/`, in a folder without `node_modules`. | The tests import the source, and a user runs the bundle. Only a command that works on a Modal run may need the Modal client. |
| Title of a pull request | `Pull request` workflow | A title that is not a conventional-commit title: a type, an optional scope in parentheses, an optional `!`, a colon, one space and a subject. A scope is lower-case letters, digits, `.`, `_`, `/` and `-`, and starts with a letter or a digit. The types are `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style` and `test`. | A pull request, when it is opened, edited, reopened or gets a commit. | The title of a pull request becomes the title of its merge commit, and the history is read by type. |

The title check is a shell script in `.github/workflows/pull-request.yml`, with no action of another party and no permission. The title reaches the script as the environment variable `TITLE` and is never part of the script text, so a title cannot run a command. `tests/pull-request-title.test.ts` runs the script of the workflow file with titles that pass and titles that fail. There is no rule about the size of a pull request.

The `Check` workflow also runs the Docker integration test, and the `Worker image` workflow builds the worker image and starts its tools. They are tests against real systems and not rules; see [Live tests](#live-tests) and [CI](#ci).

**What the lint does not check.** Three rules of the kind that `dmmulroy/anti-slop` has were measured on this source and left out. Each would make the code worse, or no program can decide it.

- A `_tag` compared by hand. `src/` has about 60 such comparisons. Nearly all choose between the two or three members of a union of this repository, and TypeScript narrows the type on each side. A `Match` in each place is longer and says the same.
- A tagged object built by hand. `src/` has about 60 such objects. They are the unions with one discriminant name that the source uses for an outcome (`{ _tag: "Alive", runtimeId }`), and TypeScript checks each one against its union. A constructor for each union adds a declaration and no check. An expected failure is never built by hand: it is a tagged error class.
- A type guard on external data. `src/` has 9 functions with a type predicate. Six are the checks of a stored record or of a staged job, which keep the parsed object so that unknown keys and the key order survive. A program cannot tell these from a guard that should be a Schema.

**Records of unknown values.** Two files of `src/` may write the type of a record of unknown values, because each reads JSON whose keys the program does not choose: `src/commands/arguments.ts` checks the entries of the `--inputs` file, and `src/harness-adapters.ts` declares `JsonObject`, the type of the configuration and of the events of a harness. The rule reads the type where it is written. It does not follow a name, so a file that imports `JsonObject` is not checked for where it passes the value. It refuses the three forms of the table and no other: a value type that holds `unknown` as one member of a union (`Record<string, unknown | undefined>`) passes, and so does another container of unknown values, such as `Map<string, unknown>`.

**Names.** The rule of the long name reads a name that is written as a name, and a member name in quotes where the member is declared (`{ "name": 1 }`). A member name in brackets is a text for it, of any length: a computed key (`{ ["name"]: 1 }`) and an element access (`value["name"]`) pass.

**Comments.** Two kinds of comment are allowed. One is `// @ts-expect-error: <reason>` in `tests/`. The other is a block of comments in `plugins/` that holds a link to a GitHub issue or pull request; the header of `plugins/ultrafuzz-task-guard.js` is the only one. Such a block is refused in every other directory. A shebang line and a parser directive at the top of a Dockerfile (`# syntax=`, `# escape=`, `# check=`) are not comments. The lint does not read the text after `@ts-expect-error:`, and it does not read what follows the `=` of a parser directive, so a sentence in one of these two places is not found.

**Named functions.** The two parameter rules read a function declaration, a constructor, a method of a class, a function that is the value of a constant, of a class field or of `export default` (also inside `Effect.fn`, in parentheses and before `satisfies`), a function that one of these returns, a method of an interface, and a function type that is the whole type of a member or of a type alias. They do not read a function that is an argument of a call, or a function in an object literal: the interface that the object implements gives its shape, and the rules read that interface when it is in this repository. So the fake of the Modal client in `tests/support/fake-modal.ts` can have the three parameters of `sandboxes.create` of the Modal package. One file is excepted by name from the rule of the third parameter, for the functions that it returns: `tests/support/effect.ts` makes the test functions, and they take the name, the body and the time limit of a test in the order of `test` of Bun, so that a test here reads like any test of Bun. The rules read the type that is written. They do not follow a type alias (`type Flag = boolean`), they do not look into the tuple type of a rest parameter, they do not see a type that TypeScript infers, and they know `Effect.fn` only under the name `Effect`. They read a function through parentheses and `satisfies` and through no other expression: a function that is one side of `||` or of `? :` is not read.

**Skipped tests.** A test may be skipped only by a property of the host, and only in this form: `const integration = process.env["ULTRAFUZZ_DOCKER_TEST"] === "1" ? it.live : it.live.skip`. The condition reads `process` itself, or it is a constant of the same file whose value does. The tree has five such switches: the two live tests, two tests that cannot fail as root, and one test that needs `/dev/full` of Linux. One file is excepted by name: `tests/support/effect.ts` makes the skipped form of each test function, so it must name `test.skip` of Bun without a condition. The lint cannot tell whether a condition on `process` can ever be true, and it does not refuse `test.failing`, which is no skip: the body runs, and the test is red when the body passes.

**Exports.** The three export rules need the whole tree, so they run only when no path is named. A file imports a name with an `import` line, through a namespace (`Module.name`), or through a dynamic `import()`; for a dynamic import, each member name that the importing file mentions counts. An `export ... from` line imports nothing: the name that it passes on is judged like an export of its own file, and the importers of that name count for the file that declares it. The rules count an import, not a use: a file of `src/` that imports a name and does nothing with it, or an exported object that holds a helper as a member, hides a helper for tests from them.

An export that only tests import must be on the list `exportsThatOnlyTestsImport` in `scripts/lint-exports.ts`. No kind of export is free: a new service, a new tagged error or a new type that only tests import fails the lint until its name is on the list, so each one is a decision, and its reason belongs here. The list has 22 names for 23 exports: `ModalSettings` in `src/modal.ts` is a reference and a type.

19 of the 23 are of three kinds that a test or the composition must name:

- a service or a reference (`Context.Service`, `Context.Reference`): it is the place where a test, or the program, puts another implementation or another limit;
- a tagged error class (`Schema.TaggedError`, `Data.TaggedError`) that a test builds: the source handles it by its tag, without an import, and a part that a test puts in must fail in the same way as the real part. The fake of the Docker command line fails with `DockerCliFailure`, the Modal integration test fails with `ModalFailure` in the service that it builds around the real client, and the fake of `systemctl` fails with `SpawnError` as a host without the program does. A tagged error that no test builds is no export: its test asserts the tag and the sentence of the failure;
- a type or an interface: it is erased, and a fake needs it to have the shape of the real part.

| Kind | Exports that only tests import |
|---|---|
| Service or reference (10) | `BundledProfiles` in `src/config.ts`; `CleanupTimeLimit` in `src/docker.ts`; `FirstRetryDelayMs`, `HostEnvironment`, `WaitLimits`, `WatchLimits` in `src/engine.ts`; `ModalSettings` in `src/modal.ts`; `KillGrace`, `OutputWrite` in `src/subprocess.ts`; `WorkerLimits` in `src/worker.ts` |
| Tagged error (3) | `DockerCliFailure` in `src/docker-cli.ts`; `ModalFailure` in `src/modal.ts`; `SpawnError` in `src/subprocess.ts` |
| Type (6) | `WaitLimitValues`, `WatchLimitValues` in `src/engine.ts`; `PullRequestCreation` in `src/github.ts`; `ModalSettings` in `src/modal.ts`; `OutputFormat` in `src/output.ts`; `RunOptions` in `src/subprocess.ts` |

The four other exports are of none of these kinds. Two are entries of the program, and two are rules of the worker whose test through the entry would be weaker:

| Export | Reason |
|---|---|
| `runWorker`, `workerEntry` in `src/worker.ts` | They are the entries of the program of the sandbox. No module of `src/` may import the entry module, so only tests start them: `runWorker` in the test process, `workerEntry` in a child process. |
| `deadlines` in `src/worker.ts` | The cutoffs of a run: the first call, the continuation and the export, as shares of the configured time. The worker runs its harness as a real process in real time, so a test through `runWorker` sees a cutoff only as a moment that it measures, with a tolerance, and it cannot run for an hour. The test of the function pins the three cutoffs of a run of an hour and of a run of a minute to the millisecond. |
| `splitAtSafeCut` in `src/worker.ts` | The part of the output of a harness that is held back because its end could be the start of the key. Through `runWorker` the held part shows only in the output file while the harness still runs, at a moment that a test must wait for in real time, and the file is the same at the end whatever was held. A text that is shorter than the key leaves nothing in the file to wait for, and the worker refuses a run without a key, so the row of the function for an empty key cannot be reached at all. |

An entry that the tree does not need any more fails the lint: a name that a file of `src/` imports, that nothing imports, or that its file does not export. The lint does not find an entry whose file is gone.

In a shell script a comment is a line whose first character after the indentation is `#`, and a `#` that starts a word outside quotes. The first form is also refused inside a quoted text that spans lines, because such a text is a script for another program (`sh -c '...'`, `bun -e '...'`); a comment in the form of that other language, such as `//`, is not found there. The body of a here-document of a shell script is data and is not read. Four forms of `<<` start no here-document. The first is a here-string (`cat <<<word`). The second is a left shift in shell arithmetic, between double parentheses (`$((a<<b))`, `((a<<b))`) or between `$[` and its `]` (`$[a<<b]`), also when the arithmetic ends on a later line than the one on which it starts. The third is a `<<` between `${` and its `}` (`${text:1<<n}`, `${list[1<<n]}`, `${text:-<<EOF}`) or in the index of a list behind a name that starts a word (`flags[1<<n]=on`), on one line or on more. The fourth is a `<<` that is text for the shell: inside quotes (`let "c = a<<b"`, `echo 'a << b'`), or with a backslash before one of its two characters. Without quotes, `let c=a<<b` is a here-document with the end word `b` for the shell, and the lint reads it as one. Outside quotes, not behind a backslash and not inside another of these four, the lint takes every `((` and every `$[` for the start of arithmetic, every `${` for the start of an expansion, and every `[` directly behind a name that starts a word for the start of an index. It does so also in a script for `dash`, which has no `$[` form and reads `c=$[a<<b]` as a here-document, and where the shell reads the `[` in another way: an index starts only where an assignment can stand, so `echo list[1<<n]` is a here-document with the end word `n]` for the shell. Each of the four ends where its closing character is in balance again, on that line or on a later one: `)` against `(`, `]` against `[`, and `}` against `${`. A character inside quotes or behind a backslash does not count. Where the lint does not see the start of a here-document that the shell sees, it reads the body as code and not as data, and a line of the body that starts with `#` is refused. This is so for a here-document inside or behind a `((`, a `$[`, a `${` or a `[` that the shell reads in another way than the lint, up to the line on which the lint finds its end, such as a command inside two subshells that open without a space (`((cat <<EOF) | wc)`); for a here-document on a line at whose end one of the four or a quoted text is still open (`cat <<EOF; c=$[ a`); for a command substitution inside double quotes (`text="$(cat <<EOF`) or inside one of the four; and for a here-document whose end word is more than a name of letters, digits and `_`, bare or in quotes: the lint knows `<<EOF`, `<<-EOF`, `<<'EOF'` and `<<"EOF"`, and it does not know `<<END-TEXT`, `<<\EOF` or `<<'END TEXT'`. The lint reads these things as a shell script: a file without an extension whose first line is a shebang of `sh`, `bash` or `dash`; the block text of a `run:` key in a YAML file, and of no other key; the text of a `RUN` instruction of a Dockerfile; the here-document of an instruction that starts with `RUN <<`, which Docker runs as a script; and any other here-document of a Dockerfile that starts with a shebang. A here-document that a command of `RUN` reads (`RUN cat <<EOF`) is data. The block text of a `run:` key is read without the indentation of the block, as the shell gets it, so the end word of a here-document is found there when no space of the script stands before it. The first line of that text is no shebang: a line `#!` there is refused. A script that is not a block text, on the line of its `run:` key, is read as YAML only: there a `#` inside quotes is text, so a shell comment in `run: 'echo a # note'` passes. In a Dockerfile a comment is also a line that starts with `#`. In `.gitignore` and `.dockerignore` it is a line whose first character is `#`.

Files that the comment rule does not read, each with its reason:

| Files | Reason |
|---|---|
| `profiles/**` | Profile content. The digest of a profile is part of every run record, so an edit of one of its files makes a new profile version. |
| `*.md` | Markdown is the place for the sentences that the code may not hold. This includes `LICENSE.md`, which is legal text that stays word for word. |
| `bun.lock` | Bun writes the lock file. |

What the deleted comments said is on these pages: the reasons of the worker Dockerfile are under [How the image is built](worker-image.md#how-the-image-is-built), and the reasons of the workflows and of the test images are under [Live tests](#live-tests) and [CI](#ci) below.

The type check does not read `plugins/`, because `tsconfig.json` includes only `src`, `scripts` and `tests`. The tests of the task guard therefore load the file with a dynamic import and give it a type of their own.

## Layout of the source

All of `src/` is Effect code (effect 4.1.7). An expected failure is a tagged error whose message is the sentence that the user reads. A seam that tests replace is a service. Its production layer is the member `layer` of the service class; the layer of the executor registry is in `src/application.ts`.

| Part | Modules in `src/` | Page |
|---|---|---|
| Entry and composition | `cli.ts`, `application.ts`, `runtime.ts`, `console.ts` | [Platform modules](internals/platform-modules.md) |
| Command line | `command-line.ts`, `commands/`, `output.ts` | [Command line](internals/command-line.md) |
| Run lifecycle | `engine.ts`, `reconciler.ts`, `executor.ts` | [Run lifecycle](internals/run-lifecycle.md) |
| Retention | `retention.ts` | [Retention](internals/retention.md) |
| Automatic cleanup | `automatic-cleanup.ts`, `host-timer.ts`, `operator.ts` | [Automatic cleanup](internals/automatic-cleanup.md), [Platform modules](internals/platform-modules.md) |
| Run record and registry | `types.ts`, `store.ts`, `lock.ts` | [Run record](internals/run-record.md), [Run registry](internals/run-registry.md) |
| Model routes | `routes.ts` | [Model routes](internals/model-routes.md) |
| Workspace and profiles | `home.ts`, `config.ts`, `profiles.ts` | [Workspace and configuration](internals/configuration.md), [Profile catalog](internals/profiles.md) |
| Docker executor | `docker.ts`, `docker-cli.ts`, `docker-archive.ts` | [Docker executor](internals/docker-executor.md) |
| Modal executor | `modal.ts` | [Modal executor](internals/modal-executor.md) |
| Source and publication | `source.ts`, `publish.ts`, `git.ts`, `github.ts`, `host-command.ts` | [Source and publication](internals/source-and-publication.md) |
| Result package and redaction | `artifacts.ts`, `redaction.ts` | [Redaction](internals/redaction.md) |
| Worker | `worker.ts`, `harnesses.ts`, `harness-adapters.ts`, `export-child.ts`, `source-archive.ts`, and `plugins/` | [Worker](internals/worker.md) |
| Child processes, files and thrown values | `subprocess.ts`, `files.ts`, `thrown.ts` | [Platform modules](internals/platform-modules.md) |

- `src/application.ts` is the only module that connects the services of the command line with their production layers. `src/worker.ts` has the layer of the worker.
- `dist/worker.js` runs inside the sandbox. `src/worker.ts` imports no module of the host, such as the engine or an executor.
- Only the layer `ModalSdk.layer` in `src/modal.ts` loads the `modal` package, and only the executor registry asks for it, when a command works on a Modal run.

`tests/support/` holds the helpers of the tests: the Effect test functions and the test clock, and fakes of the platforms. Nothing in `src/` exists for a test; the export rules under [Rules](#rules) check it.

## Live tests

Two live tests are not part of `check`. **They create and delete real resources.** Each one cleans up only what it launched.

The Docker integration test needs a real Docker Engine. It builds a small test image with a fake harness, clones one public repository, calls no model and uses no secret. It removes the containers and volumes of its own runs and leaves the test image on the host. This includes a launch that failed half-way: the engine writes the registry entry before the launch, so the cleanup finds the run in the registry of the test. The cleanup never touches a run that the listing form of `recover` registered and that the test did not launch. One case makes a volume without labels, under the name of a run that does not exist, to show that the removal of a store leaves it alone. The cleanup removes that volume too. Another case runs a `cleanup` pass with a retention period of about one second. The pass works in a workspace of its own, whose registry holds only a run of this test and the record for the volume without labels, so it cannot reach a run that `recover` brought from another workspace.

```sh
bun run build
bun run test:docker
```

The Modal integration test needs a real Modal account and its credentials (see [Modal](executors.md#modal)). It builds a small test image with a fake harness on Modal, clones the same public repository, calls no model and uses no real key. It starts small sandboxes in the app `ultrafuzz-test`; `ULTRAFUZZ_MODAL_TEST_APP` names another app. One case deletes the Volume of the first run through the executor, by its ID. Another runs a `cleanup` pass with a retention period of about one second, in a third workspace whose registry holds only the cancelled run of this test, and the pass deletes the Volume of that run. At the end it stops the sandboxes and deletes the Volumes of its own runs. The app and the test image stay on Modal. One of its tests calls `recover` without an ID, which reads every Volume of the environment that is named like a run ID. That test uses a second workspace. The cleanup deletes the Volume of every run in the registry of the first workspace, so a run of another person that the listing found must never be written there. Set `MODAL_ENVIRONMENT` to a test environment when the default one holds many retained runs. A pass took about 90 seconds.

```sh
bun run build
bun run test:modal
```

### The test images and the fake harness

Each live test builds a test image of its own, which is not the worker image. It has Bun, Git and fake OpenCode, Codex and Claude Code commands, so a run calls no model and needs no real key.

- `tests/fixtures/docker/Dockerfile` is the image of the Docker test. The Docker executor builds it the same way as the real Dockerfile: the build context holds this file, `dist/worker.js` and `plugins/`. Its last lines are the `COPY` lines of the real Dockerfile, so the build proves that the context holds the worker runtime. The fake OpenCode command is a here-document in this file. So are the fake Codex and Claude Code commands, which are the same text as `tests/fixtures/routes/codex` and `tests/fixtures/routes/claude`.
- `tests/fixtures/modal/Dockerfile` is the image of the Modal test. Modal builds its lines without a build context, so no file can be copied in. The test puts `tests/fixtures/modal/opencode`, `tests/fixtures/routes/codex` and `tests/fixtures/routes/claude` into the lines with `@OPENCODE_BASE64@`, `@CODEX_BASE64@` and `@CLAUDE_BASE64@` as base64 text.

The fake Codex and Claude Code commands each write into the report which credential variables they were started with. The fake OpenCode command is the same script in both images, apart from the session ID and one behaviour that only the copy of the Docker image has. It reads the prompt, prints JSON events and writes files. `tests/docker-test-image.test.ts` runs the copy of the Docker image under the real worker without Docker.

- The model name selects the behaviour: a name with `slow` writes a note and waits for a stop signal. In the Docker image, a name with `links` leaves a link at `raw/agents` that points to `/usr/local/bin`, puts a `sync` of its own into the directory that the worker exports there, changes one file of the workspace and writes a report of one line. The Docker test then checks that the worker wrote nothing through the link and did not run that `sync`. Every other name writes a report, and the points below describe that report.
- Like the real command, every call appends to a log in the home directory. A call as another user leaves a file that the next call cannot open, and the script then fails with code 13.
- Like the real command, `export` opens the session database for writing, as the user of the harness, after the worker has read it.
- The script finds the outputs through `HOME`, which the worker sets to `<run root>/state/home`.
- The report says what the real command and its tools need from the file system of the run store. `executes` writes a script into a directory and runs it from there, because the tools of a real audit run from the workspace and from the home. `locks` takes a file lock and checks that a second holder is refused while it is held.
- The script makes a link that points out of the outputs. The collection must drop it and record it.
- The script makes the session database in the place and in the journal mode of the real command, with the tables that the worker reads at the end. The usage numbers in the database differ from those of the `step_finish` event, so a test can tell the two sources apart.

## CI

Three GitHub workflows run in CI. `Pull request` checks the title of a pull request (see [Rules](#rules)). `Check` runs `bun run check` and then the built command line (`--version`, `init` and `profiles`, all offline): the tests import the source, and every command in the README and in `docs/` uses the built command line. Then it runs the built command line in a folder that holds only `dist/` and `profiles/`, because a command that works on no Modal run must not load the Modal client. The step first shows that the `modal` package cannot be loaded there. `--version`, `init`, `profiles` and `list` must work there all the same, so these commands do not load the Modal client. In a second job it runs the Docker integration test against a real Docker Engine; no model is called and no secret is used. `Worker image` builds the bundles, because the Dockerfile copies `dist/worker.js` and `plugins/` from the build context. Then it builds the real worker image with `docker build` and starts most pinned tools in it, each with `--version` or `--help`. Each installed Vyper compiler compiles a contract that requires its own version. It does not start the five Traverse tools (`sol2cg`, `sol2test`, `sol2bnd`, `sol-storage-analyzer`, `storage-trace`), `roundme`, `jq`, `rg` and `git-lfs`: for these it only checks that the file is there. So this workflow cannot show that one of them starts. The harness runs as an unprivileged user, without root. As that user, the workflow also compiles with each Vyper version, builds a Python environment with `uv` and selects a Solidity compiler. That environment uses the Python of the image, which is Python 3.13 on Debian 13. It installs Vyper 0.3.9 and `pyethash`, two old packages that may not install on this Python. The fallback is Python 3.11 from `uv`: `uv venv --seed --python 3.11 venv`. The workflow runs `crytic-compile` with Vyper 0.3 first on `PATH`, because `crytic-compile` reads the output of Vyper 0.3 only, and Slither, Echidna and Medusa compile with it. The Python environment installs `pyethash`, which has no wheel: its C extension needs the C compiler and the Python headers of the image. `solc-select` puts a compiler into the home directory, and `solc` on `PATH` then runs that version. Its last step checks Chimera and Recon with the pinned Forge, again as the unprivileged user: it makes a new Foundry project, fetches forge-std, Chimera and setup-helpers each at one full commit, generates a harness with `recon-generate`, builds it and fuzzes it with `recon` for a short time. `forge init` runs without Git and without the network, so it writes the project and installs no library. `recon-generate` would install a missing library from its default branch, so all three are in place before it runs, and the submodules of each come at the commits that its commit records. The three commits are values at the top of that step. The step fails before it starts a container when one of them is not a full commit. They are release 1.17.0 of forge-std and the commits at the heads of the default branches of Chimera and setup-helpers on 2026-12-03. Before the fuzzing run the step prints the help text of `recon`, so that the log shows the real options if the command line of the run is wrong. The run must end by itself with exit code 0: a run that does not end is stopped after ten minutes and fails the step. The workflow runs on a pull request that changes the Dockerfile, and on request. No workflow runs the Modal integration test.

`CODEOWNERS` gives every file of the repository, the file itself included, to the security team of the Monad Foundation.

These tests do not replace live runs. The acceptance list in section 12 of the [specification](https://github.com/monad-developers/ultrafuzz/issues/1342) is still open.
