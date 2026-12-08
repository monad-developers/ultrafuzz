import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { Console, Context, Effect, FileSystem, Layer, Option, Schema, type Scope } from "effect"
import {
  byName,
  failInSystemWords,
  type FileSystemFailure,
  ifPresent,
  isMissing,
  OWNER_ONLY_DIRECTORY,
  OWNER_ONLY_FILE,
  TEMPORARY_FILE_REMOVAL_LIMIT,
  textWithByteOrderMarkKept
} from "./files"
import { WorkspaceHome } from "./home"
import { lock, LOCK_HELD, type LockFailed, type LockPolicy, operationPolicy, registryPolicy } from "./lock"
import { environmentSecrets, redactText } from "./redaction"
import { parsedJson } from "./thrown"
import { checked, Collection, ExecutorName, isRunId, RunId, RunRecord } from "./types"

export class RunRegistryFailure extends Schema.TaggedError<RunRegistryFailure>()("RunRegistryFailure", { message: Schema.String }) {}

export const invalidRunId = (id: string): RunRegistryFailure => new RunRegistryFailure({ message: `Invalid run ID: ${id}` })

export class RunNotFound extends Schema.TaggedError<RunNotFound>()("RunNotFound", { id: Schema.String, registry: Schema.String }) {
  override get message() {
    return `Run ${this.id} was not found in ${this.registry}. Use ultrafuzz list to see the runs of this workspace.`
  }
}

export class RunBusy extends Schema.TaggedError<RunBusy>()("RunBusy", {
  id: Schema.String,
  lock: Schema.Literals(["registry", "operation"])
}) {
  override get message() {
    return LOCK_HELD
  }
}

const RECORD_FILE = "run.json"

const Truthy = Schema.Unknown.check(Schema.makeFilter((value: unknown) => Boolean(value)))

const hasRegistryFields = checked(Schema.Struct({
  id: RunId,
  schema: RunRecord.fields.schema,
  state: RunRecord.fields.state,
  status: RunRecord.fields.status,
  label: Schema.String,
  created_at: Schema.String,
  source: Schema.Struct({ repository: Schema.String }),
  publication: Truthy,
  usage: Truthy,
  executor: Schema.Struct({ name: ExecutorName, volume_name: Schema.String }),
  collection: Schema.Struct({ state: Collection.fields.state })
}))

const isTrustedAsRunRecord = (stored: unknown): stored is RunRecord => hasRegistryFields(stored)

const failed = (message: string): RunRegistryFailure => new RunRegistryFailure({ message })

const recordOf = (stored: unknown, id: string): Effect.Effect<RunRecord, RunRegistryFailure> =>
  isTrustedAsRunRecord(stored) && stored.id === id ? Effect.succeed(stored) : Effect.fail(failed(`Invalid run record: ${id}`))

const notARealDirectory = (path: string): RunRegistryFailure => failed(`Run registry path must be a directory, not a symlink: ${path}`)

const leftOutOfTheList = (id: string, failure: RunRegistryFailure): Effect.Effect<Option.Option<RunRecord>> =>
  Effect.as(
    Console.error(`Run ${id}: the record cannot be read (${redactText(failure.message, environmentSecrets()).text}). The list does not show this run.`),
    Option.none()
  )

const newestFirst = (a: RunRecord, b: RunRecord): number => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id)

type SynchronousRecordUpdate = (record: RunRecord) => RunRecord

type Unusable = RunRegistryFailure | FileSystemFailure
type Locking = RunBusy | LockFailed

export class RunRegistry extends Context.Service<RunRegistry, {
  readonly read: (id: string) => Effect.Effect<RunRecord, RunNotFound | Unusable>
  readonly list: Effect.Effect<Array<RunRecord>, Unusable>
  readonly write: (record: RunRecord) => Effect.Effect<void, RunNotFound | Unusable | Locking>
  readonly update: (id: string, update: SynchronousRecordUpdate) => Effect.Effect<RunRecord, RunNotFound | Unusable | Locking>
  readonly operation: (id: string) => Effect.Effect<void, RunNotFound | Unusable | Locking, Scope.Scope>
  readonly operationOnNewRun: (id: string) => Effect.Effect<void, RunNotFound | Unusable | Locking, Scope.Scope>
}>()("ultrafuzz/RunRegistry") {
  static readonly layer = Layer.effect(
    RunRegistry,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const registry = join(yield* WorkspaceHome, "runs")

      const realDirectory = Effect.fn("RunRegistry.realDirectory")(function*(path: string, id: string) {
        const info = yield* Effect.catchIf(fs.lstat(path), isMissing, () => Effect.fail(new RunNotFound({ id, registry })))
        if (info.type !== "Directory") return yield* notARealDirectory(path)
        return path
      })

      const runDirectory = Effect.fn("RunRegistry.runDirectory")(function*(id: string, missing: "is-not-found" | "is-created") {
        if (!isRunId(id)) return yield* invalidRunId(id)
        if (missing === "is-created") yield* fs.makeDirectory(registry, { recursive: true, mode: OWNER_ONLY_DIRECTORY })
        yield* realDirectory(registry, id)
        if (missing === "is-created") yield* fs.makeDirectory(join(registry, id), { recursive: true, mode: OWNER_ONLY_DIRECTORY })
        return yield* realDirectory(join(registry, id), id)
      })

      const readIn = Effect.fn("RunRegistry.readIn")(function*(directory: string, id: string) {
        const path = join(directory, RECORD_FILE)
        const absent = () => Effect.fail(new RunNotFound({ id, registry }))
        const info = yield* Effect.catchIf(fs.lstat(path), isMissing, absent)
        if (info.type === "SymbolicLink") return yield* failed(`Run record must not be a symlink: ${id}`)
        const text = textWithByteOrderMarkKept(yield* Effect.catchIf(fs.readFile(path), isMissing, absent))
        const stored = yield* parsedJson(text, failed)
        return yield* recordOf(stored, id)
      })

      const replaceRecord = Effect.fn("RunRegistry.replaceRecord")(function*(directory: string, record: RunRecord) {
        const temporary = join(directory, `.run-${randomUUID()}.tmp`)
        const removeTemporary = fs.remove(temporary, { force: true }).pipe(Effect.timeoutOption(TEMPORARY_FILE_REMOVAL_LIMIT), Effect.ignore)
        yield* fs.writeFileString(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: OWNER_ONLY_FILE, flag: "wx" }).pipe(
          Effect.andThen(fs.rename(temporary, join(directory, RECORD_FILE))),
          Effect.onError(() => removeTemporary),
          Effect.uninterruptible
        )
      })

      const held = (wanted: { readonly file: string; readonly policy: LockPolicy; readonly busy: RunBusy }) =>
        Effect.catchTag(lock(wanted.file, wanted.policy), "LockBusy", () => Effect.fail(wanted.busy))

      const underRegistryLock = Effect.fn("RunRegistry.underRegistryLock")(function*<A, E>(id: string, work: (directory: string) => Effect.Effect<A, E>) {
        const directory = yield* runDirectory(id, "is-created")
        yield* held({ file: join(directory, "registry"), policy: registryPolicy, busy: new RunBusy({ id, lock: "registry" }) })
        return yield* work(directory)
      }, Effect.scoped)

      const read = Effect.fn("RunRegistry.read")(function*(id: string) {
        return yield* readIn(yield* runDirectory(id, "is-not-found"), id)
      }, failInSystemWords)

      const list = Effect.gen(function*() {
        const root = yield* ifPresent(fs.lstat(registry))
        if (Option.isNone(root)) return []
        if (root.value.type !== "Directory") return yield* notARealDirectory(registry)
        const entries = yield* ifPresent(fs.readDirectoryEntries(registry))
        const records: Array<RunRecord> = []
        for (const entry of [...Option.getOrElse(entries, () => [])].sort(byName)) {
          if (!isRunId(entry.name)) continue
          if (entry.type !== "Directory") return yield* failed(`Invalid run registry directory: ${entry.name}`)
          const directory = join(registry, entry.name)
          const found = Effect.asSome(Effect.flatMap(realDirectory(directory, entry.name), () => readIn(directory, entry.name)))
          const record = yield* found.pipe(
            Effect.catchTag("RunNotFound", () => Effect.succeedNone),
            Effect.catchTag("RunRegistryFailure", (failure) => leftOutOfTheList(entry.name, failure))
          )
          if (Option.isSome(record)) records.push(record.value)
        }
        return records.sort(newestFirst)
      }).pipe(failInSystemWords, Effect.withSpan("RunRegistry.list"))

      const write = Effect.fn("RunRegistry.write")(function*(record: RunRecord) {
        if (!isRunId(record.id)) return yield* invalidRunId(String(record.id))
        const valid = yield* recordOf(record, record.id)
        yield* underRegistryLock(valid.id, (directory) => replaceRecord(directory, valid))
      }, failInSystemWords)

      const update = Effect.fn("RunRegistry.update")(function*(id: string, change: SynchronousRecordUpdate) {
        return yield* underRegistryLock(id, (directory) =>
          Effect.gen(function*() {
            const current = yield* readIn(directory, id)
            const next = yield* recordOf(change(current), id)
            yield* replaceRecord(directory, next)
            return next
          }))
      }, failInSystemWords)

      const operationIn = Effect.fn("RunRegistry.operationIn")(function*(id: string, missing: "is-not-found" | "is-created") {
        const directory = yield* runDirectory(id, missing)
        yield* held({ file: join(directory, "operation"), policy: operationPolicy, busy: new RunBusy({ id, lock: "operation" }) })
      }, failInSystemWords)

      return RunRegistry.of({
        read,
        list,
        write,
        update,
        operation: (id) => operationIn(id, "is-not-found"),
        operationOnNewRun: (id) => operationIn(id, "is-created")
      })
    })
  )
}
