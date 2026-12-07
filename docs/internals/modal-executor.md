# Modal executor

`src/modal.ts` is the executor for Modal. It implements the contract of `src/executor.ts` ([Run lifecycle](run-lifecycle.md) states the contract) with one worker sandbox and one Volume for each run, and with short helper sandboxes that fill or read the Volume. No code of the module runs in a sandbox. It sends shell text there. [Executors](../executors.md) describes what a user sees. This page states the rules that no name in the code carries, and the facts about the Modal SDK that the code depends on.

Line numbers of the SDK are those of `node_modules/modal/dist/index.js` of `modal` 0.11.1, the version that `package.json` pins. Check them again when the version changes.

## The parts

- `ModalSdk` is the service for the SDK. Its value has `client`, an Effect that gives the SDK client, and `errors`, the three error classes of the SDK that the executor tells apart by class.
- `makeModalExecutor` makes one executor from `ModalSdk`, the file system and two references. `src/application.ts` gives it the layer of the real SDK.
- `ModalSettings` is a reference with two values: the pause between two tries (5 seconds), which is a Duration, and the size of one part of the outputs archive (`4000M`). The longest wait for one look at a file in a running worker sandbox (30 seconds) and the longest time for the copy of the outputs (355 minutes, the lifetime of the collect helper less 5 minutes) are constants of `src/modal.ts`. The executor reads the reference once, when it is made, and refuses a part size that is not digits with an optional `K`, `M` or `G`: the size becomes shell text.
- `PackageRoot` is a reference to the directory that holds `Dockerfile`, `dist/worker.js` and `plugins/`.
- An executor keeps three things for its whole life: the image builds by app and image, the time of the last look at the store of each run, and the runs for which it wrote that Modal does not know their sandbox. The registry of the process makes one executor, so this state lives as long as the process. A build that fails is forgotten, and the next launch starts it and writes the line again.

## How the SDK is loaded

- Only the layer `ModalSdk.layer` imports the `modal` package, with `import("modal")` when the layer is built. Every other import of the package in `src` is a type. A static import of a value would load the SDK when the module of the adapter is loaded, also in a test that gives another `ModalSdk`. In a bundle of one file, the bundler of Bun 1.4.4 moves such an import to the top, and every command would then load the SDK. `tests/modal-sdk.test.ts` builds the command line as one file and looks for such an import.
- The SDK reads its profile file when it is loaded (line 74100) and the environment when a client is made (line 79149).
- The layer makes no client. `client` makes it at the first use, so an executor can be made on a machine without credentials, and a check that needs no client (the record, the worker bundle, the run ID) fails first.
- The process has one client. `close()` of the SDK only forgets the token manager (lines 79260 to 79264). The gRPC channel that `createClient` opened (line 79269) stays open. A client for each operation or for each executor would leave one open channel behind each time, so the client is kept in the module and never closed.
- Making the client can fail, for example when a token and OAuth credentials are both set (lines 79214 to 79230). The failure is a `ModalFailure` with the sentence of the SDK. It is not kept: the next operation tries again.
- An executor checks the profile of the client before its first request: a token ID with a token secret, or an OAuth refresh token with a client ID. Without one of the pairs it fails with the credentials sentence. The check is repeated until it passes once.

## Time values and their units

The module holds every time value as a Duration and converts where a foreign interface wants a number.

- The SDK takes the time limit of a command and the lifetime of a sandbox in milliseconds and refuses a value that is not a positive multiple of 1,000 (lines 77543 to 77550 and 76922 to 76929). The limits that go to the SDK are whole seconds: 15 minutes for a command in a helper, 2 hours for the pack command, 60 seconds for the stop command, 30 minutes and 6 hours for the two helper lifetimes. The three values of `ModalSettings` never go to the SDK.
- A helper sleeps for its lifetime in seconds (`sleep 1800`), and the stop command sleeps for the grace period in seconds (`sleep 300`).
- The age of a file in a sandbox is the clock of this machine minus the modification time that the sandbox reports, in seconds. The two clocks can differ.
- The worker sandbox lives for the run time of the record plus 300 seconds for the completion record, and the run time is 86,100 seconds at most, so the sandbox never asks for more than the 86,400 seconds that Modal allows. The deadline of the worker uses the same run time.
- The worker writes `run.json` every 10 seconds (`src/worker.ts`). A `run.json` that is younger than 120 seconds counts as written by a live worker.

## Failures

- A failure of the module is a tagged error whose message is the sentence that the user reads. At the contract each one becomes the cause of an `ExecutorFailure`, a `LaunchNotStarted` or a `LaunchUnconfirmed`.
- What the SDK or the tar library threw is classified once, where it enters. `NotFoundError`, `SandboxFilesystemNotFoundError` and `SandboxFilesystemFileTooLargeError` are told by class. An error of the gRPC library is told by its name `ClientError` and its numeric code, because the class belongs to a package that is not a dependency of this one. Everything else is a plain request failure. Each of these classes keeps the thrown value as its cause, and its message is the sentence of that value.
- "Modal does not know it" is a `NotFoundError` or a gRPC error with code 5. Both forms occur: `volumes.fromName` translates the code (lines 76037 to 76040), `Sandbox.poll` does not (lines 78560 to 78564).
- "The request can have reached Modal" is a gRPC error with code 1, 2, 4, 13 or 14 (cancelled, unknown, deadline exceeded, internal, unavailable).
- A real build failure is told by its text: the SDK throws a plain `Error` that starts with `Image build for ` (lines 69150 to 69165). The time limit of a command is told by its text too: `Deadline exceeded while waiting for exec` (lines 74674 and 74699). The SDK has no class for either. The text of a command that ran and failed is not looked at for this, so a pack command whose error output holds these words is a failed pack.
- A stored record is damaged when it is no file, when it is larger than 16 MiB, when it is not JSON or when it is not a version 2 run record. Only these four faults make `observe` treat a run as a run without a completion record, and make a listing skip a Volume. A fault of the request, such as an answer of the SDK's own stat command that is not JSON (line 75813), stays an error, and the next status call asks again.

## Requests that never settle

- Two calls of the SDK have no time limit of their own and wait for ever when the sandbox ends under them: the look at a file in a running sandbox (`stat` runs a command without a limit, lines 75799 to 75805, and the wait for a command without a deadline retries for ever, line 74692) and the copy of a file out of a sandbox. The module gives each one a limit, and it gives a limit to the stop of a helper.
- A limit cannot cancel the request. When the limit ends, the operation goes on without the answer, and the request stays open. A copy that ends late has written its part file, and the part is removed then. The removal happens outside the operation, so the operation returns at its limit.
- An open request cannot keep a command alive: the entry runner ends the process when the output of the command is written ([Platform modules](platform-modules.md)).
- A look that fails or passes its limit counts as "no file". A sandbox is never stopped because of such a look.

## Launch

The order is: client and credentials, app, image, staged runtime, check of the staged inputs, Volume (version 2), helper, upload and unpack, `job.json`, `run.json`, `sync`, stop of the helper with a wait, secret, worker sandbox.

- The launch answers with the ID of the worker sandbox and the ID of the Volume. Before `job.json` and `run.json` are written, the executor puts the Volume ID into the record as `executor.volume_id`, so the record in the store names the Volume that holds it ([Run record](run-record.md)). The record in the store also gets the SHA-256 of the staged worker bundle in `ultrafuzz_build.worker_sha256`.

- A failure before the Volume is asked for is `LaunchNotStarted`: nothing was created. One case is apart: a record that is not a Modal record with valid names is refused before any of these steps, as `LaunchUnconfirmed`. The engine builds the record itself and never hands over such a record.
- After that, the state of the failed submission decides what happens to the Volume, which holds the inputs of the run:

| State of the failed submission | Volume | End |
|---|---|---|
| stopped before the worker was requested (Volume, helper, upload, commit, secret) | removed, unless a sandbox with the name of the run can exist | `LaunchNotStarted` when it was removed, else `LaunchUnconfirmed` |
| worker request refused (any error that is not one of the five gRPC codes) | removed, unless a sandbox with the name of the run can exist | `LaunchNotStarted` when it was removed, else `LaunchUnconfirmed` |
| worker request unanswered (one of the five gRPC codes) | kept, and Modal is not asked | `LaunchUnconfirmed` |

- "A sandbox with the name of the run can exist" means every answer to the lookup by name except `NotFoundError`: a sandbox was found, or the lookup failed. The Volume is also counted as kept when its removal fails.
- After an unanswered worker request Modal can have accepted the sandbox, and a lookup by name can be too early to show it. So the Volume is kept without a lookup.
- `LaunchNotStarted` lets the engine end the run at once. `LaunchUnconfirmed` keeps the run open.
- A `LaunchUnconfirmed` of a launch that got its Volume from Modal carries the ID of that Volume, and the engine writes it into the local record as `executor.volume_id` together with the error. So the record of a run whose worker request was not answered names its Volume from the failed launch on, as the record of a launch that succeeded does.
- Before the upload each staged directory gets mode 0755, and each staged file gets 0755 when it has an execute bit and 0644 otherwise. A link inside the staged run is kept with its target. A link whose target is absolute or outside the staged run refuses the launch, and so does an entry that is no file, directory or link.
- The steps from the secret to the worker sandbox cannot be interrupted. An interruption that arrives there waits for the answer of Modal. The sandbox ID then reaches the engine, which writes it to the record before the interruption takes effect. The executor marks the steps before the secret as interruptible, also for the engine, which allows no interruption while it asks: an interruption there stops the helper and keeps the Volume. The removal of the Volume after a refused worker request can be interrupted too. An interruption that was requested during the worker request takes effect before that removal starts: Modal is not asked for a sandbox with the name of the run, the Volume stays, and the launch ends as interrupted and not with `LaunchNotStarted`.
- The credential of the run goes to Modal as a secret of the sandbox request only. The secret has one entry: the variable of the model route of the run ([Model routes](model-routes.md)) with the value, for example `ANTHROPIC_API_KEY`.
- The limits of the worker sandbox equal its reservations, so the audit cannot use, and be billed for, more than the configured size.

## Helper sandboxes

- A helper is a resource with a scope. Its release stops it and then detaches the handle, on every path, also after an interruption.
- A helper that wrote to the Volume is stopped with a wait for its end, because Modal commits the Volume when the sandbox ends, and a stop without a wait returns when the stop was requested (`terminate`, lines 78127 to 78135). The commit at the end of a sandbox is one of the facts about Modal's servers below. The fake client of the tests models it; it is not verified against Modal. A helper with a read-only mount is stopped without a wait.
- The release has a limit: 15 minutes for the stop with a wait, 2 minutes for the stop without one. A stop that passes its limit stays an open request.
- A stop that fails or passes its limit writes one line to stderr and does not change the result of the operation: the first error stays the error, and a result stays the result. Modal ends the helper after its lifetime in any case, because its command is `sleep` and its timeout is the same time.
- A helper command has a time limit in every call. Without one the SDK waits for ever when the helper ends under the command.

## Observing a run

- The sandbox is looked up by its ID when the record has one, and then by the name of the run. Only "Modal does not know it" moves on to the next lookup. Every handle is detached once.
- `sandboxes.fromId` of the SDK sends no request (lines 77255 to 77257). So a sandbox that Modal does not know fails at the first request on its handle, which is `poll`.
- The SDK gives 124 as the exit code of a sandbox that Modal ended at its timeout and 137 for a sandbox that was stopped, whatever exit code the result holds (`getReturnCode`, lines 77529 to 77539).
- While the sandbox runs, the executor looks at its store once a minute at most. It stops a sandbox whose completion record is older than 60 seconds, and a cancelled one whose `cancelled` marker is older than 360 seconds. A stop that fails is tried again after the next minute.
- The store is read through a read-only helper when the sandbox has ended, when Modal does not know a sandbox that the record names, and once a minute for a launch that has no sandbox yet.
- After a worker has ended, and while the host has not ended the run, the completion record is looked for up to six times, with the retry pause and a reload of the Volume between two looks. A run that the host has already ended, a launch without a sandbox and a sandbox that Modal does not know get one look. A damaged completion record ends the looks at once, without a reload, because a new read cannot repair it.
- When Modal knows no sandbox but `run.json` in the store is young, the run counts as alive.
- A worker that ended with an error and without a completion record gets the last 40 entries of its sandbox output printed, 4,000 characters at most. A failure to read them changes nothing.
- The line "Modal does not know sandbox ..." is written once for each unbroken row of such answers for a run. An answer that knows the run arms the line again. Without this rule `wait` would write the line at each poll, which is every 5 seconds for the 30 minutes before the run is recorded as lost.

## Collecting outputs

- A helper with a read-only mount packs the `outputs` directory into one archive on its own disk and cuts it into parts. The parts are copied one after the other and joined on this machine. A copy that finds no part after the first one ends the loop.
- The destination directory is created before the first copy. After a failed copy the SDK removes a directory that it had to create (lines 75613 and 75632 to 75634), and that directory would be the directory of the run.
- Each collection writes a part file with its own random name, so a copy of an earlier collection that ends late cannot replace the part of a later one.
- When a collection ends, it removes its archive, every part file beside the destination and every temporary file of the SDK there (`.modal-sandbox-fs-tmp-*`), also what an earlier process left. A removal that fails or takes longer than a minute is given up and does not change the result of the collection.
- The archive is read twice. The first read checks every name and fails the collection for a name that could leave the destination. The second read writes regular files and directories only, with modes 0644 and 0755. A name with a backslash or a control character is left out and recorded. A link in the archive is never created, so an entry below the name of a link is written as a plain file in a plain directory. The first block of zeros is the end of the archive for both reads, and an entry for a sparse file is left out and recorded as a file that is not regular. The helper does not compress the archive; the tar library stops at a compressed one whose content is more than 1,000 times as large as the file, which is its default.

## Recovering runs

- The SDK has no listing of Volumes: `VolumeService` has `fromName`, `ephemeral` and `delete` only (lines 76001 to 76095). The executor calls the typed request `volumeList` of the control-plane client and follows it with `createdBefore`.
- A listing skips a Volume whose record is damaged, or whose read failed, writes one line and returns the Volume as a failure. A run that is named fails loudly in both cases.
- For each Volume `recover` reads `complete.json`, and `run.json` only when the first is absent. A Volume with neither file, and a record that names another run, another Volume or another executor, give no run: each is a failure with one line, also for a run that is named. A listed Volume that no longer exists gives nothing and is no failure, because deleted storage is not recovered.
- A record that names no Volume ID gets the ID of the Volume that held it. A Volume ID that the record names stays as it is.

## Looking at a store and removing it

- The identity of the store of a run is the ID of its Volume. A name is free again when a Volume is deleted, and the ID is not given twice. The second half is one of the facts about Modal's servers below.
- `inspectStore` asks for the Volume by name with `volumes.fromName`, without `createIfMissing`, in the environment of the record. It starts no sandbox. The identity holds the kind `modal-volume`, the name, the Volume ID as `id` and the creation time `null`: the handle of the SDK holds no creation time, and the ID alone is the identity.
- `removeStore` works in this order:
  1. A record without `executor.volume_id` was launched before the ID was recorded, or its launch failed before Modal answered with a Volume. Nothing says which Volume its launch made, so nothing is deleted and no request is sent. The Volume is `retained` with the reason `launched before store identities were recorded; remove the Volume by hand`. A cleanup pass reads the same field first and keeps such a run with the same reason, so it does not reach this step ([Retention](retention.md)).
  2. The sandbox is looked up as for an observation, by its ID and then by the name of the run. A sandbox without an exit code still runs: the Volume is `retained` with the reason `the sandbox still runs` and the mark `runtime: "alive"`, and it is not asked for. A removal never stops a sandbox.
  3. The Volume is asked for by name again, without `createIfMissing`. A Volume that Modal does not know is `absent`. Its ID must be the ID in the record and also the ID of the earlier look. Otherwise it is `retained` with the sentence `Modal Volume <name> has ID <now>, not <recorded>. It is left alone.`
  4. `cpClient.volumeDelete({ volumeId })` deletes the Volume by that ID. A Volume that Modal does not know at this request is `absent`. Every other failure of the request is `retained` with the words of Modal.
- The delete request names the ID and never the name. `volumes.delete(name)` of the SDK looks the name up again and deletes what it finds then (lines 76067 to 76075), which can be another Volume than the one that was checked.
- The answer lists one resource, the Volume. An ended sandbox cannot be deleted through the SDK and holds no storage. The app, the image and the secret of the launch stay.
- The app and the environment are those of the record. A record without an environment names none, and the SDK then uses the environment of its profile.
- The operation fails when the record is not a usable Modal record, without credentials, and when the lookup of the sandbox or of the Volume fails for another reason than "Modal does not know it".
- The removal of the Volume after a failed launch ("Launch" above) is older and deletes by name: it removes the Volume that the same launch just made.

## Image build

- The SDK does not retry the request that waits for a build. Its retry step passes a call with a response stream on without a retry (line 79297), and the wait is the stream `imageJoinStreaming` (lines 66388 to 66395 and 69135). The executor tries a build up to five times when the stream breaks with one of the five gRPC codes.
- One build runs for each app and image of an executor. Callers that arrive while it runs wait for the same build. A failed build is forgotten, so the next launch builds again.
- For an image that is built from the Dockerfile the SDK sends two image requests: the base image first, then all instructions as one layer on top of it.
- The Dockerfile is read line by line, after each line that ends with a backslash is joined with the next one. The body of a here-document would be read as instructions, so the worker Dockerfile of the repository has none, and a test checks that.

## Facts about Modal's servers

The code depends on these facts about the Modal service. The source of the SDK cannot show them, and no test of this repository can. Each one says how it is known.

- `sync` on the mount point of a version 2 Volume commits it, and a sandbox that mounts the Volume later sees the files. Observed in the six runs of 2026-11-26 and 2026-11-27 under `runs/` of the live workspace, each of which started a worker from a store that a helper had filled; not re-verified.
- Modal commits a Volume again when a sandbox with a writable mount ends, and another mount does not always show that commit at once. The code assumes it. No observation with a date is on record; not re-verified.
- A new call to build an image with the same definition joins the build that already runs. The code assumes it. No observation with a date is on record; not re-verified.
- A Volume that is made under the name of a deleted Volume gets another ID. The removal of a store relies on it. The fake client of the tests does not model it: it gives a Volume the same ID each time the name is the same. A test of a Volume that was made again sets the second ID by hand. The fact is not verified against Modal.
- Whether Modal refuses to delete a Volume that a running sandbox mounts is not known. The removal does not depend on it: it asks for the sandbox first and deletes nothing while one runs.
- A page of `volumeList` holds at most 100 Volumes, newest first. The code assumes it. No observation with a date is on record; not re-verified.
- Modal copies one file of at most 5 GiB out of a sandbox. [Results](../results.md) calls this measured, without a date; not re-verified.
- Modal ends every sandbox after 24 hours at most. Stated by [Executors](../executors.md), without a date; not re-verified.
- On a version 2 Volume the harness user can run a new file from the workspace and from its home, can take an exclusive file lock there, and can keep a session database in WAL mode. Build tools and package caches of an audit need the first two, and the test fixture gives the database the place and the journal mode of the OpenCode command. The Modal integration test (`bun run test:modal`) asserts all three. [Executors](../executors.md) says that this test passes on a real account, without a date; not re-verified.
