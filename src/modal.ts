import { createHash, randomBytes } from "node:crypto"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { Clock, Console, Context, Deferred, Duration, Effect, Exit, FileSystem, Layer, Option, Result, Schema, Stream } from "effect"
import type { App, Image, ModalClient, Sandbox, Volume } from "modal"
import { c as createTar, ReadEntry, t as listTar, x as extractTar } from "tar"
import type { Config } from "./config"
import {
  type CancelAnswer,
  type Executor,
  ExecutorFailure,
  jobWithDeadlineFromNow,
  LaunchNotStarted,
  LaunchUnconfirmed,
  MODAL_MAX_RUN_SECONDS,
  type Observation,
  type OmittedOutput,
  RUN_STORE_MOUNT,
  stageRuntime,
  type StoredRecordInvalid,
  type StagedJobInvalid,
  type StoredRecordNotJson,
  storedRunRecord,
  type Submission,
  unansweredRequest,
  WORKER_COMMAND,
  WorkerBundleMissing
} from "./executor"
import { failInSystemWords, type FileSystemFailure, textWithByteOrderMarkKept } from "./files"
import { type ExecutorRecord, RunId, type RunRecord } from "./types"

const MODAL_OBJECT_NAME = /^[A-Za-z0-9._-]{1,64}$/
const COPY_PART_SIZE = /^[1-9]\d*[KMG]?$/
const BACKSLASH_OR_CONTROL_CHARACTER = /[\\\x00-\x1f]/

const COMPLETION_RECORD_SLACK = Duration.seconds(300)
const CANCEL_GRACE = Duration.seconds(300)
const EXIT_AFTER_RECORD_SLACK = Duration.seconds(60)
const STORE_LOOK_INTERVAL = Duration.seconds(60)
const LIVE_WORKER_RECORD_MAX_AGE = Duration.seconds(120)
const HELPER_SANDBOX_LIFETIME = Duration.minutes(30)
const COLLECT_HELPER_LIFETIME = Duration.hours(6)
const HELPER_COMMAND_TIMEOUT = Duration.minutes(15)
const PACK_TIMEOUT = Duration.hours(2)
const COPY_ENDS_BEFORE_HELPER_BY = Duration.minutes(5)
const STOP_WORKER_COMMAND_TIMEOUT = Duration.seconds(60)
const AWAITED_HELPER_STOP_TIMEOUT = Duration.minutes(15)
const UNAWAITED_HELPER_STOP_TIMEOUT = Duration.minutes(2)
const LOCAL_CLEANUP_TIMEOUT = Duration.minutes(1)

const IMAGE_BUILD_ATTEMPTS = 5
const LATE_COMMIT_RELOADS = 5
const LOG_TAIL_ENTRIES = 40
const LOG_TAIL_CHARACTERS = 4000
const COMMAND_STDERR_CHARACTERS = 500
const STORED_RECORD_MAX_BYTES = 16 * 1024 * 1024
const VOLUME_LIST_PAGE = 100

const HELPER_IMAGE = "debian:bookworm-slim"
const STAGING_ARCHIVE_ON_HELPER_DISK = "/tmp/ultrafuzz-staging.tar"
const OUTPUTS_ARCHIVE_ON_HELPER_DISK = "/tmp/ultrafuzz-outputs.tar"
const SDK_COPY_TEMPORARY_FILE_PREFIX = ".modal-sandbox-fs-tmp-"

const UNPACK_VERIFIED_ARCHIVE =
  'umask 022 && echo "$1  $2" | sha256sum -c - >/dev/null && tar -xmf "$2" -C "$3" --no-same-owner --no-same-permissions && rm -f "$2"'

const unpackVerifiedArchiveCommand = (unpack: { readonly sha256: string; readonly archive: string; readonly store: string }): Array<string> => [
  "sh",
  "-c",
  UNPACK_VERIFIED_ARCHIVE,
  "sh",
  unpack.sha256,
  unpack.archive,
  unpack.store
]

const packOutputsInPartsCommand = (pack: { readonly partSize: string; readonly archive: string; readonly outputs: string }): Array<string> => [
  "sh",
  "-c",
  `[ -d "$2" ] && [ ! -L "$2" ] || { mkdir -p "$1.empty" && set -- "$1" "$1.empty"; }; tar -cf "$1" --hard-dereference -C "$2" . && split -b ${pack.partSize} -d -a 4 "$1" "$1." && rm -f "$1"`,
  "sh",
  pack.archive,
  pack.outputs
]

const partOnHelperDisk = (index: number): string => `${OUTPUTS_ARCHIVE_ON_HELPER_DISK}.${String(index).padStart(4, "0")}`

const STOP_WORKER_COMMAND = [
  "sh",
  "-c",
  `touch ${RUN_STORE_MOUNT}/cancelled; if [ -f ${RUN_STORE_MOUNT}/worker.pid ]; then worker_pid=$(cat ${RUN_STORE_MOUNT}/worker.pid); case "$worker_pid" in ''|*[!0-9]*) exit 1;; esac; (sleep ${
    Duration.toSeconds(CANCEL_GRACE)
  }; kill -KILL "$worker_pid") </dev/null >/dev/null 2>&1 & kill -TERM "$worker_pid"; fi`
]

const GRPC_CANCELLED = 1
const GRPC_UNKNOWN = 2
const GRPC_DEADLINE_EXCEEDED = 4
const GRPC_NOT_FOUND = 5
const GRPC_INTERNAL = 13
const GRPC_UNAVAILABLE = 14
const GRPC_STATUSES_OF_A_REQUEST_THAT_MAY_HAVE_REACHED_MODAL: ReadonlySet<number> = new Set([
  GRPC_CANCELLED,
  GRPC_UNKNOWN,
  GRPC_DEADLINE_EXCEEDED,
  GRPC_INTERNAL,
  GRPC_UNAVAILABLE
])

const UntranslatedGrpcError = Schema.Struct({ name: Schema.Literal("ClientError"), code: Schema.Number })
const untranslatedGrpcStatus = Schema.decodeUnknownOption(UntranslatedGrpcError)

const isBuildFailureInWordsOfSdk = Schema.is(Schema.TemplateLiteral(["Image build for ", Schema.String]))
const isTimeLimitInWordsOfSdk = Schema.is(Schema.String.check(Schema.isPattern(/deadline exceeded/i)))

const sentenceOf = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)

export class ModalSdkNotLoaded extends Schema.TaggedError<ModalSdkNotLoaded>()("ModalSdkNotLoaded", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

export class ModalClientRefused extends Schema.TaggedError<ModalClientRefused>()("ModalClientRefused", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

class ModalObjectNotFound extends Schema.TaggedError<ModalObjectNotFound>()("ModalObjectNotFound", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

class UntranslatedGrpcFailure extends Schema.TaggedError<UntranslatedGrpcFailure>()("UntranslatedGrpcFailure", {
  status: Schema.Number,
  cause: Schema.Defect()
}) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

class SandboxFileNotFound extends Schema.TaggedError<SandboxFileNotFound>()("SandboxFileNotFound", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

class SandboxFileTooLarge extends Schema.TaggedError<SandboxFileTooLarge>()("SandboxFileTooLarge", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

class ModalRequestFailed extends Schema.TaggedError<ModalRequestFailed>()("ModalRequestFailed", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

class ArchiveFailed extends Schema.TaggedError<ArchiveFailed>()("ArchiveFailed", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

class ModalCredentialsMissing extends Schema.TaggedError<ModalCredentialsMissing>()("ModalCredentialsMissing", {}) {
  override get message() {
    return "Modal credentials were not found. Set MODAL_TOKEN_ID and MODAL_TOKEN_SECRET, or run `modal token new` to write them to ~/.modal.toml. To run on this machine instead, use --executor docker."
  }
}

class ModalRecordRefused extends Schema.TaggedError<ModalRecordRefused>()("ModalRecordRefused", { message: Schema.String }) {}

class WorkerDockerfileRefused extends Schema.TaggedError<WorkerDockerfileRefused>()("WorkerDockerfileRefused", { message: Schema.String }) {}

class ImageNotBuilt extends Schema.TaggedError<ImageNotBuilt>()("ImageNotBuilt", { message: Schema.String }) {}

class StagedInputRefused extends Schema.TaggedError<StagedInputRefused>()("StagedInputRefused", { message: Schema.String }) {}

class HelperCommandFailed extends Schema.TaggedError<HelperCommandFailed>()("HelperCommandFailed", {
  step: Schema.String,
  exitCode: Schema.Number,
  lastStderr: Schema.String
}) {
  override get message() {
    return `${this.step} (exit ${this.exitCode})${this.lastStderr ? `: ${this.lastStderr}` : ""}`
  }
}

class StoredRecordUnusable extends Schema.TaggedError<StoredRecordUnusable>()("StoredRecordUnusable", {}) {
  override get message() {
    return "Invalid stored run record"
  }
}

class CompletionRecordOfAnotherRun extends Schema.TaggedError<CompletionRecordOfAnotherRun>()("CompletionRecordOfAnotherRun", {}) {
  override get message() {
    return "Completion record belongs to another run"
  }
}

class OutputsNotCollected extends Schema.TaggedError<OutputsNotCollected>()("OutputsNotCollected", { message: Schema.String }) {}

class ModalRecoveryRefused extends Schema.TaggedError<ModalRecoveryRefused>()("ModalRecoveryRefused", { message: Schema.String }) {}

class ArchivePartSizeInvalid extends Schema.TaggedError<ArchivePartSizeInvalid>()("ArchivePartSizeInvalid", {}) {
  override get message() {
    return "Invalid archive part size"
  }
}

type SdkFailure = ModalObjectNotFound | UntranslatedGrpcFailure | SandboxFileNotFound | SandboxFileTooLarge | ModalRequestFailed

type DamagedStoredRecord = StoredRecordUnusable | StoredRecordNotJson | StoredRecordInvalid

type ModalFailure =
  | SdkFailure
  | ModalClientRefused
  | ArchiveFailed
  | DamagedStoredRecord
  | ModalCredentialsMissing
  | ModalRecordRefused
  | WorkerDockerfileRefused
  | ImageNotBuilt
  | StagedInputRefused
  | HelperCommandFailed
  | CompletionRecordOfAnotherRun
  | OutputsNotCollected
  | ModalRecoveryRefused
  | WorkerBundleMissing
  | StagedJobInvalid
  | FileSystemFailure

const thrownValueOrOwnFailure = (failure: ModalFailure): unknown => {
  switch (failure._tag) {
    case "ModalObjectNotFound":
    case "UntranslatedGrpcFailure":
    case "SandboxFileNotFound":
    case "SandboxFileTooLarge":
    case "ModalRequestFailed":
    case "ModalClientRefused":
    case "ArchiveFailed":
      return failure.cause
    default:
      return failure
  }
}

const failingAsExecutor = Effect.fn("ModalExecutor.failingAsExecutor")(<A, R>(self: Effect.Effect<A, ModalFailure, R>) =>
  Effect.mapError(self, (failure) => new ExecutorFailure({ cause: thrownValueOrOwnFailure(failure) }))
)

type SdkPackage = typeof import("modal")

type SdkErrorClasses = Pick<SdkPackage, "NotFoundError" | "SandboxFilesystemNotFoundError" | "SandboxFilesystemFileTooLargeError">

const failureOfSdk = (errors: SdkErrorClasses) => (cause: unknown): SdkFailure => {
  if (cause instanceof errors.NotFoundError) return new ModalObjectNotFound({ cause })
  if (cause instanceof errors.SandboxFilesystemNotFoundError) return new SandboxFileNotFound({ cause })
  if (cause instanceof errors.SandboxFilesystemFileTooLargeError) return new SandboxFileTooLarge({ cause })
  return Option.match(untranslatedGrpcStatus(cause), {
    onNone: () => new ModalRequestFailed({ cause }),
    onSome: (error) => new UntranslatedGrpcFailure({ status: error.code, cause })
  })
}

const modalDoesNotKnowIt = (failure: SdkFailure): boolean =>
  failure._tag === "ModalObjectNotFound" || (failure._tag === "UntranslatedGrpcFailure" && failure.status === GRPC_NOT_FOUND)

const mayHaveReachedModal = (failure: SdkFailure): boolean =>
  failure._tag === "UntranslatedGrpcFailure" && GRPC_STATUSES_OF_A_REQUEST_THAT_MAY_HAVE_REACHED_MODAL.has(failure.status)

const isTimeLimitOfSdkCommand = (failure: SdkFailure | HelperCommandFailed): boolean =>
  failure._tag !== "HelperCommandFailed" && failure.cause instanceof Error && isTimeLimitInWordsOfSdk(failure.cause.message)

const oneClientForTheProcess: { client?: ModalClient } = {}

export class ModalSdk extends Context.Service<ModalSdk, {
  readonly client: Effect.Effect<ModalClient, ModalClientRefused>
  readonly errors: SdkErrorClasses
}>()("ultrafuzz/ModalSdk") {
  static readonly layer: Layer.Layer<ModalSdk, ModalSdkNotLoaded> = Layer.effect(
    ModalSdk,
    Effect.gen(function*() {
      const sdk = yield* Effect.tryPromise({ try: () => import("modal"), catch: (cause) => new ModalSdkNotLoaded({ cause }) })
      return ModalSdk.of({
        client: Effect.try({
          try: () => oneClientForTheProcess.client ??= new sdk.ModalClient(),
          catch: (cause) => new ModalClientRefused({ cause })
        }),
        errors: sdk
      })
    })
  )
}

export interface ModalSettings {
  readonly retryPause: Duration.Duration
  readonly fileLookTimeout: Duration.Duration
  readonly copyTimeout: Duration.Duration
  readonly copyPartSize: string
}

export const ModalSettings = Context.Reference<ModalSettings>("ultrafuzz/Modal/Settings", {
  defaultValue: () => ({
    retryPause: Duration.seconds(5),
    fileLookTimeout: Duration.seconds(30),
    copyTimeout: Duration.subtract(COLLECT_HELPER_LIFETIME, COPY_ENDS_BEFORE_HELPER_BY),
    copyPartSize: "4000M"
  })
})

export const PackageRoot = Context.Reference<string>("ultrafuzz/Modal/PackageRoot", {
  defaultValue: () => resolve(import.meta.dir, "..")
})

type ModalRecord = Extract<ExecutorRecord, { name: "modal" }>

interface Place {
  readonly app: string
  readonly environment?: string | undefined
}

const environmentOf = (place: Place): { environment?: string } => place.environment === undefined ? {} : { environment: place.environment }

const isRunId = Schema.is(RunId)

const modalRecordOf = (record: RunRecord): Result.Result<ModalRecord, ModalRecordRefused> => {
  if (record.executor.name !== "modal") {
    return Result.fail(new ModalRecordRefused({ message: `Run ${record.id} belongs to the ${record.executor.name} executor, not Modal.` }))
  }
  if (!isRunId(record.id) || !MODAL_OBJECT_NAME.test(record.executor.volume_name)) {
    return Result.fail(new ModalRecordRefused({ message: `Run ${record.id} has invalid Modal resource names.` }))
  }
  return Result.succeed(record.executor)
}

interface DockerInstructions {
  readonly base: string
  readonly commands: Array<string>
}

const contextFreeDockerInstructions = (text: string): Result.Result<DockerInstructions, WorkerDockerfileRefused> => {
  const lines = text.replace(/\\\r?\n/g, " ").split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"))
  const from = lines.shift()
  if (!from?.startsWith("FROM ")) return Result.fail(new WorkerDockerfileRefused({ message: "Worker Dockerfile must start with FROM" }))
  const commands = lines.filter((line) => !/^(COPY|CMD|ENTRYPOINT)\s/i.test(line))
  const unsupported = commands.find((line) => !/^(ARG|ENV|RUN|USER|WORKDIR)\s/i.test(line))
  if (unsupported) {
    return Result.fail(new WorkerDockerfileRefused({ message: `Unsupported worker Dockerfile instruction: ${unsupported.slice(0, 80)}` }))
  }
  return Result.succeed({ base: from.slice(5).trim(), commands })
}

export const dockerInstructions = (text: string): DockerInstructions => Result.getOrThrow(contextFreeDockerInstructions(text))

type SandboxLookup = { readonly _tag: "ById"; readonly sandboxId: string } | { readonly _tag: "ByNameOfRun" }

const lookupOrder = (config: ModalRecord): ReadonlyArray<SandboxLookup> =>
  config.runtime_id ? [{ _tag: "ById", sandboxId: config.runtime_id }, { _tag: "ByNameOfRun" }] : [{ _tag: "ByNameOfRun" }]

type Liveness =
  | { readonly _tag: "Running" }
  | { readonly _tag: "Ended"; readonly exitCode: number }
  | { readonly _tag: "NotKnownToModal" }

const livenessOf = (exitCode: number | null): Liveness => exitCode === null ? { _tag: "Running" } : { _tag: "Ended", exitCode }

const observationOf = (seen: {
  readonly liveness: Liveness
  readonly complete: Option.Option<RunRecord>
  readonly runtimeId: string | undefined
}): Observation => {
  if (Option.isSome(seen.complete)) return { _tag: "Completed", record: seen.complete.value, runtimeId: seen.runtimeId }
  switch (seen.liveness._tag) {
    case "Running":
      return { _tag: "Alive", runtimeId: seen.runtimeId }
    case "Ended":
      return { _tag: "Exited", code: seen.liveness.exitCode, runtimeId: seen.runtimeId }
    case "NotKnownToModal":
      return { _tag: "Unknown" }
    default:
      return seen.liveness satisfies never
  }
}

type FailedSubmission<F> =
  | { readonly _tag: "StoppedBeforeWorkerRequest"; readonly failure: F }
  | { readonly _tag: "WorkerRequestRefused"; readonly failure: F }
  | { readonly _tag: "WorkerRequestUnanswered"; readonly failure: F }

type StoreAfterFailedSubmission = "remove-unless-sandbox-may-exist" | "keep"

type StoreRemoval = "nothing-left" | "may-remain"

const storeAfter = (failed: FailedSubmission<unknown>): StoreAfterFailedSubmission => {
  switch (failed._tag) {
    case "StoppedBeforeWorkerRequest":
      return "remove-unless-sandbox-may-exist"
    case "WorkerRequestRefused":
      return "remove-unless-sandbox-may-exist"
    case "WorkerRequestUnanswered":
      return "keep"
    default:
      return failed satisfies never
  }
}

const failedLaunchOf = (left: "kept" | StoreRemoval, cause: unknown): LaunchNotStarted | LaunchUnconfirmed => {
  switch (left) {
    case "nothing-left":
      return new LaunchNotStarted({ cause })
    case "may-remain":
      return new LaunchUnconfirmed({ cause })
    case "kept":
      return new LaunchUnconfirmed({ cause })
    default:
      return left satisfies never
  }
}

const stoppedBeforeWorkerRequest = <F>(failure: F): FailedSubmission<F> => ({ _tag: "StoppedBeforeWorkerRequest", failure })

const workerRequestFailed = (failure: SdkFailure): FailedSubmission<SdkFailure> =>
  mayHaveReachedModal(failure) ? { _tag: "WorkerRequestUnanswered", failure } : { _tag: "WorkerRequestRefused", failure }

const hasUnsupportedName = (entry: ReadEntry): boolean => BACKSLASH_OR_CONTROL_CHARACTER.test(entry.path)

const modeOnThisMachine = (entry: ReadEntry): number => {
  if (entry.type === "Directory") return 0o755
  return entry.type === "File" || entry.type === "OldFile" || entry.type === "ContiguousFile" ? 0o644 : 0
}

const escapedForRecord = (name: string): string => JSON.stringify(name).slice(1, -1)

const isOutside = (root: string, path: string): boolean => {
  const fromRoot = relative(root, path)
  return fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)
}

const millisSince = (isoTime: string | null | undefined, now: number): number => now - Date.parse(isoTime ?? "")

const nameOfListedVolume = (item: { readonly label: string; readonly metadata?: { readonly name: string } | undefined }): string =>
  item.metadata?.name || item.label

const creationOfListedVolume = (item: {
  readonly createdAt: number
  readonly metadata?: { readonly creationInfo?: { readonly createdAt: number } | undefined } | undefined
}): number => item.metadata?.creationInfo?.createdAt || item.createdAt

export const makeModalExecutor = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const sdk = yield* ModalSdk
  const settings = yield* ModalSettings
  const packageRoot = yield* PackageRoot
  if (!COPY_PART_SIZE.test(settings.copyPartSize)) return yield* new ExecutorFailure({ cause: new ArchivePartSizeInvalid() })

  const checked: { client?: ModalClient } = {}
  const imageBuilds = new Map<string, Deferred.Deferred<Image, ModalFailure>>()
  const storeLookedAtByRun = new Map<string, number>()
  const runsReportedUnknown = new Set<string>()

  const failureOf = failureOfSdk(sdk.errors)

  const asked = <A>(request: () => Promise<A>): Effect.Effect<A, SdkFailure> => Effect.tryPromise({ try: request, catch: failureOf })

  const withFiles = Effect.provideService(FileSystem.FileSystem, fs)

  const removedQuietly = (path: string): Effect.Effect<void> => Effect.ignore(Effect.timeoutOption(fs.remove(path, { force: true }), LOCAL_CLEANUP_TIMEOUT))

  const clientWithCredentials: Effect.Effect<ModalClient, ModalCredentialsMissing | ModalClientRefused> = Effect.suspend(() =>
    checked.client === undefined
      ? Effect.flatMap(sdk.client, (client) => {
        const profile = client.profile
        if (!(profile.tokenId && profile.tokenSecret) && !(profile.oauthRefreshToken && profile.oauthClientId)) {
          return Effect.fail(new ModalCredentialsMissing())
        }
        checked.client = client
        return Effect.succeed(client)
      })
      : Effect.succeed(checked.client)
  )

  const answeredWithin = Effect.fn("ModalExecutor.answeredWithin")(function*<A>(ask: {
    readonly request: () => Promise<A>
    readonly limit: Duration.Duration
    readonly afterLateAnswer?: Effect.Effect<void> | undefined
  }) {
    const settled = yield* Effect.try({
      try: () => ask.request().then((answer) => Result.succeed(answer), (cause: unknown) => Result.fail(failureOf(cause))),
      catch: failureOf
    })
    const inTime = yield* Effect.timeoutOption(Effect.promise(() => settled), ask.limit)
    if (Option.isSome(inTime)) return Option.some(yield* Effect.fromResult(inTime.value))
    yield* Effect.sync(() => {
      const answered = unansweredRequest()
      void settled.then(answered)
    })
    if (ask.afterLateAnswer !== undefined) yield* Effect.forkDetach(Effect.andThen(Effect.promise(() => settled), ask.afterLateAnswer))
    return Option.none<A>()
  })

  const appOf = (client: ModalClient, place: Place): Effect.Effect<App, SdkFailure> =>
    asked(() => client.apps.fromName(place.app, { ...environmentOf(place), createIfMissing: true }))

  const existingVolume = (sought: {
    readonly client: ModalClient
    readonly place: Place
    readonly name: string
  }): Effect.Effect<Option.Option<Volume>, SdkFailure> =>
    asked(() => sought.client.volumes.fromName(sought.name, environmentOf(sought.place))).pipe(
      Effect.asSome,
      Effect.catchTag("ModalObjectNotFound", () => Effect.succeedNone)
    )

  const buildImage = Effect.fn("ModalExecutor.buildImage")(function*(wanted: {
    readonly client: ModalClient
    readonly config: ModalRecord
    readonly app: App
  }) {
    const { app, client, config } = wanted
    const configured = config.image
    if (configured?.startsWith("im-")) return yield* asked(() => client.images.fromId(configured))
    const specification = configured
      ? { base: configured, commands: [] }
      : yield* Effect.fromResult(
        contextFreeDockerInstructions(textWithByteOrderMarkKept(yield* failInSystemWords(fs.readFile(join(packageRoot, "Dockerfile")))))
      )
    yield* Console.error(
      configured
        ? `Preparing worker image ${configured} on Modal.`
        : `Building the worker image on Modal from ${specification.base}. The first build can take a long time; later runs reuse it.`
    )
    for (let attempt = 1;; attempt++) {
      const built = yield* Effect.result(asked(() => client.images.fromRegistry(specification.base).dockerfileCommands(specification.commands).build(app)))
      if (Result.isSuccess(built)) return built.success
      const failure = built.failure
      if (!mayHaveReachedModal(failure)) {
        if (!isBuildFailureInWordsOfSdk(failure.message)) return yield* failure
        return yield* new ImageNotBuilt({
          message: `${failure.message} The build log is on the page of app ${config.app} in the Modal dashboard.`
        })
      }
      if (attempt === IMAGE_BUILD_ATTEMPTS) {
        return yield* new ImageNotBuilt({
          message: `${failure.message} The connection to Modal failed ${attempt} times. The build can still run on Modal; a new launch joins it.`
        })
      }
      yield* Effect.sleep(settings.retryPause)
    }
  })

  const imageOf = (wanted: {
    readonly client: ModalClient
    readonly config: ModalRecord
    readonly app: App
  }): Effect.Effect<Image, ModalFailure> =>
    Effect.suspend(() => {
      const key = `${wanted.app.appId} ${wanted.config.image ?? ""}`
      const inFlightOrBuilt = imageBuilds.get(key)
      if (inFlightOrBuilt !== undefined) return Deferred.await(inFlightOrBuilt)
      const building = Deferred.makeUnsafe<Image, ModalFailure>()
      imageBuilds.set(key, building)
      return Effect.onExit(buildImage(wanted), (exit) => {
        if (!Exit.isSuccess(exit)) imageBuilds.delete(key)
        return Deferred.done(building, exit)
      })
    })

  const stopHelper = Effect.fn("ModalExecutor.stopHelper")(function*(helper: {
    readonly sandbox: Sandbox
    readonly mount: "read-write" | "read-only"
    readonly lifetime: Duration.Duration
  }) {
    const { sandbox } = helper
    const notStopped = (reason: string) =>
      Console.error(`Could not stop Modal helper sandbox ${sandbox.sandboxId}; Modal ends it within ${Duration.toMinutes(helper.lifetime)} minutes. ${reason}`)
    const limit = helper.mount === "read-write" ? AWAITED_HELPER_STOP_TIMEOUT : UNAWAITED_HELPER_STOP_TIMEOUT
    const request: () => Promise<unknown> = helper.mount === "read-write" ? () => sandbox.terminate({ wait: true }) : () => sandbox.terminate()
    yield* Effect.matchEffect(answeredWithin({ request, limit }), {
      onFailure: (failure) => notStopped(failure.message),
      onSuccess: (answer) =>
        Option.isSome(answer) ? Effect.void : notStopped(`The stop request was not answered in ${Duration.toMinutes(limit)} minutes.`)
    })
    yield* Effect.sync(() => sandbox.detach())
  })

  const helperSandbox = Effect.fn("ModalExecutor.helperSandbox")(function*(helper: {
    readonly client: ModalClient
    readonly app: App
    readonly store: Volume
    readonly mount: "read-write" | "read-only"
    readonly lifetime: Duration.Duration
  }) {
    const { client, lifetime, mount, store } = helper
    return yield* Effect.acquireRelease(
      asked(() =>
        client.sandboxes.create(helper.app, client.images.fromRegistry(HELPER_IMAGE), {
          command: ["sleep", String(Duration.toSeconds(lifetime))],
          cpu: 0.25,
          memoryMiB: 256,
          timeoutMs: Duration.toMillis(lifetime),
          volumes: { [RUN_STORE_MOUNT]: mount === "read-write" ? store : store.withMountOptions({ readOnly: true }) }
        })
      ),
      (sandbox) => stopHelper({ sandbox, mount, lifetime })
    )
  })

  const execOrFail = Effect.fn("ModalExecutor.execOrFail")(function*(run: {
    readonly sandbox: Sandbox
    readonly command: Array<string>
    readonly failure: string
    readonly timeout: Duration.Duration
  }) {
    const child = yield* asked(() => run.sandbox.exec(run.command, { stdout: "ignore", timeoutMs: Duration.toMillis(run.timeout) }))
    const exitCode = yield* asked(() => child.wait())
    if (exitCode === 0) return
    const stderr = yield* Effect.orElseSucceed(asked(() => child.stderr.readText()), () => "")
    return yield* new HelperCommandFailed({ step: run.failure, exitCode, lastStderr: stderr.trim().slice(-COMMAND_STDERR_CHARACTERS) })
  })

  const commitStore = (sandbox: Sandbox) =>
    execOrFail({ sandbox, command: ["sync", RUN_STORE_MOUNT], failure: "Could not persist run inputs", timeout: HELPER_COMMAND_TIMEOUT })

  const readStoredRecord = Effect.fn("ModalExecutor.readStoredRecord")(function*(sandbox: Sandbox, name: "complete.json" | "run.json") {
    const path = `${RUN_STORE_MOUNT}/${name}`
    return yield* Effect.gen(function*() {
      const info = yield* asked(() => sandbox.filesystem.stat(path))
      if (info.type !== "file" || info.size > STORED_RECORD_MAX_BYTES) return yield* new StoredRecordUnusable()
      return yield* Effect.fromResult(storedRunRecord(yield* asked(() => sandbox.filesystem.readText(path))))
    }).pipe(Effect.asSome, Effect.catchTag("SandboxFileNotFound", () => Effect.succeedNone))
  })

  const refuseUnsafeInputsAndSetModes: (
    directory: string,
    root: string
  ) => Effect.Effect<void, StagedInputRefused | FileSystemFailure> = Effect.fn("ModalExecutor.refuseUnsafeInputsAndSetModes")(
    function*(directory: string, root: string) {
      for (const entry of yield* fs.readDirectoryEntries(directory)) {
        const path = join(directory, entry.name)
        if (entry.type === "SymbolicLink") {
          const target = yield* fs.readLink(path)
          if (isAbsolute(target) || isOutside(root, resolve(directory, target))) {
            return yield* new StagedInputRefused({ message: "Input symlink escapes the staged run" })
          }
        } else if (entry.type === "Directory") {
          yield* fs.chmod(path, 0o755)
          yield* refuseUnsafeInputsAndSetModes(path, root)
        } else if (entry.type === "File") {
          yield* fs.chmod(path, (yield* fs.stat(path)).mode & 0o111 ? 0o755 : 0o644)
        } else {
          return yield* new StagedInputRefused({ message: `Cannot upload non-regular input: ${entry.name}` })
        }
      }
    },
    failInSystemWords
  )

  const sha256OfFile = Effect.fn("ModalExecutor.sha256OfFile")(function*(path: string) {
    const hash = createHash("sha256")
    yield* Stream.runForEach(fs.stream(path), (chunk) => Effect.sync(() => hash.update(chunk)))
    return hash.digest("hex")
  }, failInSystemWords)

  const uploadAsOneArchive = Effect.fn("ModalExecutor.uploadAsOneArchive")(function*(sandbox: Sandbox, staging: string) {
    const archive = `${staging}.tar`
    yield* Effect.addFinalizer(() => removedQuietly(archive))
    const names = yield* failInSystemWords(fs.readDirectory(staging))
    yield* Effect.tryPromise({
      try: () => createTar({ file: archive, cwd: staging, portable: true }, names.map((name) => `./${name}`)),
      catch: (cause) => new ArchiveFailed({ cause })
    })
    yield* asked(() => sandbox.filesystem.copyFromLocal(archive, STAGING_ARCHIVE_ON_HELPER_DISK))
    yield* execOrFail({
      sandbox,
      command: unpackVerifiedArchiveCommand({ sha256: yield* sha256OfFile(archive), archive: STAGING_ARCHIVE_ON_HELPER_DISK, store: RUN_STORE_MOUNT }),
      failure: "Could not unpack the run inputs in the store",
      timeout: HELPER_COMMAND_TIMEOUT
    })
  }, Effect.scoped)

  const unpackRegularFilesOnly = Effect.fn("ModalExecutor.unpackRegularFilesOnly")(function*(archive: string, destination: string) {
    const listed = yield* Effect.tryPromise({
      try: async () => {
        const omitted: Array<OmittedOutput> = []
        const names = { leaveTheDestination: false }
        await listTar({
          file: archive,
          strict: true,
          onReadEntry: (entry) => {
            const parts = entry.path.split("/").filter((part) => part && part !== ".")
            if (entry.path.startsWith("/") || parts.includes("..")) names.leaveTheDestination = true
            else if (hasUnsupportedName(entry)) {
              omitted.push({
                path: escapedForRecord(parts.join("/")),
                reason: "unsupported file name (backslash or control character); the original stays in the Modal Volume"
              })
            } else if (!modeOnThisMachine(entry)) {
              omitted.push({ path: parts.join("/"), reason: "non-regular file excluded; the original stays in the Modal Volume" })
            }
          }
        })
        return { omitted, namesLeaveTheDestination: names.leaveTheDestination }
      },
      catch: (cause) => new ArchiveFailed({ cause })
    })
    if (listed.namesLeaveTheDestination) return yield* new OutputsNotCollected({ message: "Invalid remote artifact path" })
    yield* Effect.tryPromise({
      try: () =>
        extractTar({
          file: archive,
          cwd: destination,
          strict: true,
          preserveOwner: false,
          filter: (_path, entry) => {
            if (!(entry instanceof ReadEntry) || hasUnsupportedName(entry)) return false
            const mode = modeOnThisMachine(entry)
            if (mode) entry.mode = mode
            return Boolean(mode)
          }
        }),
      catch: (cause) => new ArchiveFailed({ cause })
    })
    return listed.omitted
  })

  const polledSandbox = Effect.fn("ModalExecutor.polledSandbox")(function*(sought: {
    readonly client: ModalClient
    readonly config: ModalRecord
    readonly id: string
    readonly lookup: SandboxLookup
  }) {
    const { client, config, lookup } = sought
    const polled = Effect.gen(function*() {
      const handle = yield* (lookup._tag === "ById"
        ? asked(() => client.sandboxes.fromId(lookup.sandboxId))
        : asked(() => client.sandboxes.fromName(config.app, sought.id, { ...environmentOf(config), includeTerminated: true })))
      const exitCode = yield* Effect.onError(asked(() => handle.poll()), () => Effect.sync(() => handle.detach()))
      return { handle, exitCode }
    })
    return yield* Effect.acquireRelease(polled, ({ handle }) => Effect.sync(() => handle.detach())).pipe(
      Effect.asSome,
      Effect.catchIf(modalDoesNotKnowIt, () => Effect.succeedNone)
    )
  })

  const sandboxOfRun = Effect.fn("ModalExecutor.sandboxOfRun")(function*(run: {
    readonly client: ModalClient
    readonly config: ModalRecord
    readonly id: string
  }) {
    for (const lookup of lookupOrder(run.config)) {
      const known = yield* polledSandbox({ ...run, lookup })
      if (Option.isSome(known)) return known
    }
    return Option.none<{ readonly handle: Sandbox; readonly exitCode: number | null }>()
  })

  const claimStoreLook = (id: string): Effect.Effect<boolean> =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      if (now - (storeLookedAtByRun.get(id) ?? 0) < Duration.toMillis(STORE_LOOK_INTERVAL)) return false
      storeLookedAtByRun.set(id, now)
      return true
    })

  const secondsSinceWritten = Effect.fn("ModalExecutor.secondsSinceWritten")(function*(sandbox: Sandbox, name: "complete.json" | "cancelled") {
    const look = answeredWithin({ request: () => sandbox.filesystem.stat(`${RUN_STORE_MOUNT}/${name}`), limit: settings.fileLookTimeout })
    const info = yield* Effect.orElseSucceed(look, () => Option.none())
    if (Option.isNone(info)) return 0
    return (yield* Clock.currentTimeMillis) / 1000 - info.value.modifiedTime
  })

  const exitCodeAfterStopOfOverstayingSandbox = Effect.fn("ModalExecutor.exitCodeAfterStopOfOverstayingSandbox")(
    function*(sandbox: Sandbox, record: RunRecord) {
      const recordedLongAgo = (yield* secondsSinceWritten(sandbox, "complete.json")) > Duration.toSeconds(EXIT_AFTER_RECORD_SLACK)
      const cancelGraceIsOver = !recordedLongAgo && record.end === "cancelled" &&
        (yield* secondsSinceWritten(sandbox, "cancelled")) > Duration.toSeconds(Duration.sum(CANCEL_GRACE, EXIT_AFTER_RECORD_SLACK))
      if (!recordedLongAgo && !cancelGraceIsOver) return null
      return yield* Effect.catch(asked(() => sandbox.terminate({ wait: true })), () => asked(() => sandbox.poll()))
    }
  )

  const completionRecordAfterLateCommit = Effect.fn("ModalExecutor.completionRecordAfterLateCommit")(function*(look: {
    readonly reader: Sandbox
    readonly record: RunRecord
    readonly workerHasEnded: boolean
  }) {
    const hostHasNotEndedTheRun = look.record.state !== "finished"
    const reloadsLeft = { count: look.workerHasEnded && hostHasNotEndedTheRun ? LATE_COMMIT_RELOADS : 0 }
    const looks = Effect.gen(function*() {
      while (true) {
        const found = yield* readStoredRecord(look.reader, "complete.json")
        if (Option.isSome(found) || reloadsLeft.count === 0) return found
        reloadsLeft.count--
        yield* Effect.sleep(settings.retryPause)
        yield* Effect.ignore(asked(() => look.reader.reloadVolumes()))
      }
    })
    return yield* Effect.catchTag(looks, ["StoredRecordUnusable", "StoredRecordNotJson", "StoredRecordInvalid"], (damage) =>
      Effect.as(
        hostHasNotEndedTheRun
          ? Console.error(`The completion record of run ${look.record.id} cannot be used (${damage.message}). The run is handled as a run without one.`)
          : Effect.void,
        Option.none<RunRecord>()
      ))
  })

  const workerStillWritesItsRecord = Effect.fn("ModalExecutor.workerStillWritesItsRecord")(function*(reader: Sandbox) {
    const heartbeat = yield* Effect.orElseSucceed(readStoredRecord(reader, "run.json"), () => Option.none<RunRecord>())
    const lastWrite = Option.isSome(heartbeat) ? heartbeat.value.last_observed_at : undefined
    return millisSince(lastWrite, yield* Clock.currentTimeMillis) < Duration.toMillis(LIVE_WORKER_RECORD_MAX_AGE)
  })

  const printLastSandboxOutput = Effect.fn("ModalExecutor.printLastSandboxOutput")(function*(sandbox: Sandbox, run: {
    readonly id: string
    readonly exitCode: number
  }) {
    const text = yield* asked(async () => {
      const printed = { text: "" }
      for await (const entry of sandbox.logs.tail({ entries: LOG_TAIL_ENTRIES })) printed.text += entry.message
      return printed.text
    })
    if (!text.trim()) return
    yield* Console.error(
      `Run ${run.id} ended with code ${run.exitCode} and without a completion record. The last output of its sandbox:\n${text.trimEnd().slice(-LOG_TAIL_CHARACTERS)}`
    )
  }, (printing) => Effect.ignore(printing))

  const removeStoreUnlessSandboxMayExist = Effect.fn("ModalExecutor.removeStoreUnlessSandboxMayExist")(
    function*(run: { readonly client: ModalClient; readonly config: ModalRecord; readonly id: string }) {
      const { client, config, id } = run
      const sandboxWithNameOfRun = Effect.acquireRelease(
        asked(() => client.sandboxes.fromName(config.app, id, { ...environmentOf(config), includeTerminated: true })),
        (handle) => Effect.sync(() => handle.detach())
      )
      const removal: Effect.Effect<StoreRemoval, SdkFailure> = Effect.scoped(Effect.as(sandboxWithNameOfRun, "may-remain" as const)).pipe(
        Effect.catchTag("ModalObjectNotFound", () =>
          Effect.as(asked(() => client.volumes.delete(config.volume_name, { ...environmentOf(config), allowMissing: true })), "nothing-left" as const))
      )
      return yield* Effect.orElseSucceed(removal, (): StoreRemoval => "may-remain")
    }
  )

  const prepare = Effect.fn("ModalExecutor.prepare")(function*(record: RunRecord) {
    const config = yield* Effect.fromResult(modalRecordOf(record))
    const isBundled = yield* Effect.match(fs.stat(join(packageRoot, "dist/worker.js")), { onFailure: () => false, onSuccess: (info) => info.type === "File" })
    const hasPlugins = isBundled &&
      (yield* Effect.match(fs.stat(join(packageRoot, "plugins")), { onFailure: () => false, onSuccess: (info) => info.type === "Directory" }))
    if (!hasPlugins) return yield* new WorkerBundleMissing()
    const client = yield* clientWithCredentials
    yield* imageOf({ client, config, app: yield* appOf(client, config) })
  }, failingAsExecutor)

  const launch = Effect.fn("ModalExecutor.launch")(function*(submission: Submission) {
    const { record } = submission
    const config = yield* Effect.mapError(Effect.fromResult(modalRecordOf(record)), (cause) => new LaunchUnconfirmed({ cause }))
    const staging = resolve(submission.stagingDirectory)
    const runSecondsThatEndBeforeTheSandbox = Math.min(config.timeout_seconds, MODAL_MAX_RUN_SECONDS)

    const beforeAnythingIsCreated = Effect.gen(function*() {
      const client = yield* clientWithCredentials
      const app = yield* appOf(client, config)
      const image = yield* imageOf({ client, config, app })
      yield* withFiles(stageRuntime({ stagingDirectory: staging, packageRoot }))
      yield* refuseUnsafeInputsAndSetModes(staging, staging)
      return { client, app, image }
    })
    const { app, client, image } = yield* Effect.mapError(beforeAnythingIsCreated, (failure) => new LaunchNotStarted({ cause: thrownValueOrOwnFailure(failure) }))

    const fillStore = Effect.gen(function*() {
      const store = yield* asked(() => client.volumes.fromName(config.volume_name, { ...environmentOf(config), createIfMissing: true, version: 2 }))
      const helper = yield* helperSandbox({ client, app, store, mount: "read-write", lifetime: HELPER_SANDBOX_LIFETIME })
      yield* uploadAsOneArchive(helper, staging)
      const job = yield* withFiles(jobWithDeadlineFromNow({ stagingDirectory: staging, timeoutSeconds: runSecondsThatEndBeforeTheSandbox }))
      yield* asked(() => helper.filesystem.writeText(JSON.stringify(job), `${RUN_STORE_MOUNT}/job.json`))
      yield* asked(() => helper.filesystem.writeText(JSON.stringify(job.record), `${RUN_STORE_MOUNT}/run.json`))
      yield* commitStore(helper)
      return store
    }).pipe(Effect.scoped)

    const submitted: Effect.Effect<string, FailedSubmission<ModalFailure>> = Effect.gen(function*() {
      const store = yield* Effect.mapError(fillStore, stoppedBeforeWorkerRequest)
      return yield* Effect.uninterruptible(Effect.gen(function*() {
        const secret = yield* Effect.mapError(asked(() => client.secrets.fromObject({ OPENROUTER_API_KEY: submission.apiKey })), stoppedBeforeWorkerRequest)
        const worker = yield* Effect.mapError(
          asked(() =>
            client.sandboxes.create(app, image, {
              name: record.id,
              runtime: "vm",
              command: WORKER_COMMAND,
              volumes: { [RUN_STORE_MOUNT]: store },
              secrets: [secret],
              cpu: config.cpu,
              cpuLimit: config.cpu,
              memoryMiB: config.memory_mib,
              memoryLimitMiB: config.memory_mib,
              timeoutMs: Duration.toMillis(Duration.sum(Duration.seconds(runSecondsThatEndBeforeTheSandbox), COMPLETION_RECORD_SLACK))
            })
          ),
          workerRequestFailed
        )
        return worker.sandboxId
      }))
    })

    return yield* Effect.catch(submitted, (failed) => {
      const cause = thrownValueOrOwnFailure(failed.failure)
      const store = storeAfter(failed)
      switch (store) {
        case "keep":
          return Effect.fail(failedLaunchOf("kept", cause))
        case "remove-unless-sandbox-may-exist":
          return Effect.flatMap(removeStoreUnlessSandboxMayExist({ client, config, id: record.id }), (left) => Effect.fail(failedLaunchOf(left, cause)))
        default:
          return store satisfies never
      }
    })
  })

  const observe = Effect.fn("ModalExecutor.observe")(function*(record: RunRecord) {
    const config = yield* Effect.fromResult(modalRecordOf(record))
    const client = yield* clientWithCredentials

    const seen = yield* Effect.gen(function*() {
      const sandbox = yield* sandboxOfRun({ client, config, id: record.id })
      const handle = Option.isSome(sandbox) ? sandbox.value.handle : undefined
      const atFirst: Liveness = Option.isSome(sandbox) ? livenessOf(sandbox.value.exitCode) : { _tag: "NotKnownToModal" }
      const afterStop: Liveness = handle !== undefined && atFirst._tag === "Running" && (yield* claimStoreLook(record.id))
        ? livenessOf(yield* exitCodeAfterStopOfOverstayingSandbox(handle, record))
        : atFirst
      const readsStore = afterStop._tag === "Ended" ||
        (afterStop._tag === "NotKnownToModal" && (Boolean(config.runtime_id) || (yield* claimStoreLook(record.id))))
      const store = readsStore ? yield* existingVolume({ client, place: config, name: config.volume_name }) : Option.none<Volume>()
      const fromStore = Option.isNone(store) ? { complete: Option.none<RunRecord>(), liveness: afterStop } : yield* Effect.gen(function*() {
        const reader = yield* helperSandbox({
          client,
          app: yield* appOf(client, config),
          store: store.value,
          mount: "read-only",
          lifetime: HELPER_SANDBOX_LIFETIME
        })
        const complete = yield* completionRecordAfterLateCommit({ reader, record, workerHasEnded: afterStop._tag === "Ended" })
        const modalForgotALiveWorker = Option.isNone(complete) && afterStop._tag === "NotKnownToModal" && Boolean(config.runtime_id) &&
          (yield* workerStillWritesItsRecord(reader))
        const liveness: Liveness = modalForgotALiveWorker ? { _tag: "Running" } : afterStop
        return { complete, liveness }
      }).pipe(Effect.scoped)
      if (handle !== undefined && fromStore.liveness._tag === "Ended" && fromStore.liveness.exitCode && Option.isNone(fromStore.complete)) {
        yield* printLastSandboxOutput(handle, { id: record.id, exitCode: fromStore.liveness.exitCode })
      }
      return { ...fromStore, runtimeId: handle?.sandboxId ?? config.runtime_id ?? undefined }
    }).pipe(Effect.scoped)

    if (Option.isSome(seen.complete) && seen.complete.value.id !== record.id) return yield* new CompletionRecordOfAnotherRun()
    if (seen.liveness._tag !== "NotKnownToModal" || !config.runtime_id || Option.isSome(seen.complete)) runsReportedUnknown.delete(record.id)
    else if (!runsReportedUnknown.has(record.id)) {
      runsReportedUnknown.add(record.id)
      yield* Console.error(
        `Modal does not know sandbox ${config.runtime_id} of run ${record.id} in app ${config.app}, environment ${
          config.environment ?? client.profile.environment ?? "(default)"
        }. A run that was launched from another Modal workspace or environment is not visible with this profile.`
      )
    }
    return observationOf(seen)
  }, failingAsExecutor)

  const makeDestinationSoThatAFailedCopyRemovesNothing = (directory: string) => failInSystemWords(fs.makeDirectory(directory, { recursive: true }))

  const removeLeftoverCopyFiles = Effect.fn("ModalExecutor.removeLeftoverCopyFiles")(function*(archive: string) {
    const directory = dirname(archive)
    const partPrefix = `${basename(archive)}.`
    yield* removedQuietly(archive)
    for (const name of yield* Effect.orElseSucceed(fs.readDirectory(directory), (): Array<string> => [])) {
      if (name.startsWith(SDK_COPY_TEMPORARY_FILE_PREFIX) || (name.startsWith(partPrefix) && name.endsWith(".part"))) {
        yield* removedQuietly(join(directory, name))
      }
    }
  })

  const downloadOutputs = Effect.fn("ModalExecutor.downloadOutputs")(function*(request: {
    readonly record: RunRecord
    readonly destination: string
  }) {
    const { destination, record } = request
    const config = yield* Effect.fromResult(modalRecordOf(record))
    const client = yield* clientWithCredentials
    const store = yield* existingVolume({ client, place: config, name: config.volume_name })
    if (Option.isNone(store)) {
      return yield* new OutputsNotCollected({
        message: `Modal Volume ${config.volume_name} was not found. The outputs of run ${record.id} cannot be collected.`
      })
    }
    const stayInVolume = `They stay in Modal Volume ${config.volume_name}.`
    const copyEndsAt = (yield* Clock.currentTimeMillis) + Duration.toMillis(settings.copyTimeout)
    const helper = yield* helperSandbox({
      client,
      app: yield* appOf(client, config),
      store: store.value,
      mount: "read-only",
      lifetime: COLLECT_HELPER_LIFETIME
    })
    const archive = `${destination}.tar`
    const part = `${archive}.${randomBytes(4).toString("hex")}.part`
    yield* Effect.addFinalizer(() => Effect.ignore(Effect.timeoutOption(removeLeftoverCopyFiles(archive), LOCAL_CLEANUP_TIMEOUT)))
    yield* makeDestinationSoThatAFailedCopyRemovesNothing(destination)

    const packedCopiedAndUnpacked = Effect.gen(function*() {
      yield* Effect.catchIf(
        execOrFail({
          sandbox: helper,
          command: packOutputsInPartsCommand({
            partSize: settings.copyPartSize,
            archive: OUTPUTS_ARCHIVE_ON_HELPER_DISK,
            outputs: `${RUN_STORE_MOUNT}/outputs`
          }),
          failure: "Could not pack the run outputs",
          timeout: PACK_TIMEOUT
        }),
        isTimeLimitOfSdkCommand,
        () =>
          Effect.fail(
            new OutputsNotCollected({
              message: `The outputs of run ${record.id} were not packed in ${Duration.toMinutes(PACK_TIMEOUT)} minutes. ${stayInVolume}`
            })
          )
      )
      for (let index = 0;; index++) {
        const timeLeft = Duration.millis(Math.max(0, copyEndsAt - (yield* Clock.currentTimeMillis)))
        const copied = yield* Effect.result(
          answeredWithin({
            request: () => helper.filesystem.copyToLocal(partOnHelperDisk(index), part),
            limit: timeLeft,
            afterLateAnswer: removedQuietly(part)
          })
        )
        if (Result.isFailure(copied)) {
          if (index > 0 && copied.failure._tag === "SandboxFileNotFound") break
          return yield* copied.failure
        }
        if (Option.isNone(copied.success)) {
          return yield* new OutputsNotCollected({
            message: `The outputs of run ${record.id} were not copied in ${Math.round(Duration.toMinutes(settings.copyTimeout))} minutes. ${stayInVolume}`
          })
        }
        yield* failInSystemWords(Stream.run(fs.stream(part), fs.sink(archive, { flag: index === 0 ? "w" : "a" })))
      }
      return yield* unpackRegularFilesOnly(archive, destination)
    })

    return yield* Effect.catchTag(packedCopiedAndUnpacked, "SandboxFileTooLarge", () =>
      Effect.fail(
        new OutputsNotCollected({
          message: `A part of the outputs archive of run ${record.id} is too large to copy. The outputs stay in Modal Volume ${config.volume_name}.`
        })
      ))
  }, Effect.scoped, failingAsExecutor)

  const cancel = Effect.fn("ModalExecutor.cancel")(function*(record: RunRecord) {
    const config = yield* Effect.fromResult(modalRecordOf(record))
    const client = yield* clientWithCredentials
    for (const lookup of lookupOrder(config)) {
      const answer = yield* Effect.gen(function*() {
        const known = yield* polledSandbox({ client, config, id: record.id, lookup })
        if (Option.isNone(known)) return Option.none<CancelAnswer>()
        const { exitCode, handle } = known.value
        if (exitCode !== null) return Option.some<CancelAnswer>("stop-requested")
        const stopRequest = Effect.gen(function*() {
          const child = yield* asked(() =>
            handle.exec(STOP_WORKER_COMMAND, { stdout: "ignore", stderr: "ignore", timeoutMs: Duration.toMillis(STOP_WORKER_COMMAND_TIMEOUT) })
          )
          yield* asked(() => child.wait())
        })
        yield* Effect.catch(stopRequest, (failure) =>
          Effect.flatMap(
            Effect.orElseSucceed(asked(() => handle.poll()), () => null),
            (exitCodeAfterFailure) => exitCodeAfterFailure === null ? Effect.fail(failure) : Effect.void
          ))
        return Option.some<CancelAnswer>("stop-requested")
      }).pipe(Effect.scoped)
      if (Option.isSome(answer)) return answer.value
    }
    const noRuntime: CancelAnswer = "runtime-unknown"
    return noRuntime
  }, failingAsExecutor)

  const namesOfListedRunVolumes = Effect.fn("ModalExecutor.namesOfListedRunVolumes")(function*(client: ModalClient, place: Place) {
    const names = new Set<string>()
    const listing = { createdBefore: 0 }
    while (true) {
      const createdBefore = listing.createdBefore
      const page = yield* asked(() =>
        client.cpClient.volumeList({
          environmentName: client.environmentName(place.environment),
          pagination: { maxObjects: VOLUME_LIST_PAGE, createdBefore }
        })
      )
      for (const item of page.items) {
        const name = nameOfListedVolume(item)
        if (isRunId(name)) names.add(name)
      }
      const oldest = Math.min(...page.items.map(creationOfListedVolume))
      if (page.items.length < VOLUME_LIST_PAGE || !(oldest > 0) || oldest === createdBefore) return names
      listing.createdBefore = oldest
    }
  })

  const recoverRecords = Effect.fn("ModalExecutor.recoverRecords")(function*(request: {
    readonly config: Config
    readonly id?: string | undefined
  }) {
    const place = request.config.modal
    if (!place) return yield* new ModalRecoveryRefused({ message: "Executor modal is not configured. Add a [modal] table to ultrafuzz.toml." })
    const named = request.id ? request.id : undefined
    if (named !== undefined && !isRunId(named)) return yield* new ModalRecoveryRefused({ message: "Invalid run id" })
    const client = yield* clientWithCredentials
    const names = named === undefined ? yield* namesOfListedRunVolumes(client, place) : new Set([named])
    const app = yield* Effect.cached(appOf(client, place))
    const records: Array<RunRecord> = []
    for (const name of names) {
      const stored = Effect.gen(function*() {
        const store = yield* existingVolume({ client, place, name })
        if (Option.isNone(store)) return Option.none<RunRecord>()
        const reader = yield* helperSandbox({ client, app: yield* app, store: store.value, mount: "read-only", lifetime: HELPER_SANDBOX_LIFETIME })
        const complete = yield* readStoredRecord(reader, "complete.json")
        return Option.isSome(complete) ? complete : yield* readStoredRecord(reader, "run.json")
      }).pipe(Effect.scoped)
      const record = yield* (named === undefined
        ? Effect.catchTag(stored, ["StoredRecordUnusable", "StoredRecordNotJson", "StoredRecordInvalid"], (damage) =>
          Effect.as(Console.error(`Skipped Modal Volume ${name}: ${damage.message}`), Option.none<RunRecord>()))
        : stored)
      if (Option.isSome(record) && record.value.id === name && record.value.executor.name === "modal" && record.value.executor.volume_name === name) {
        records.push(record.value)
      }
    }
    return records
  }, failingAsExecutor)

  const executor: Executor = { prepare, launch, observe, downloadOutputs, cancel, recoverRecords }
  return executor
})

export const liveModalExecutor = Effect.mapError(Effect.provide(makeModalExecutor, ModalSdk.layer), (failure) =>
  failure instanceof ExecutorFailure ? failure : new ExecutorFailure({ cause: failure.cause }))
