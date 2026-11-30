import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { Context, type Duration, Effect, FileSystem, Layer, Option, Schema, type Scope } from "effect"
import { failInSystemWords, type FileSystemFailure, ifPresent, isMissing, textWithByteOrderMarkKept } from "./files"
import { WorkspaceHome } from "./home"
import { lock, type LockFailed, type LockPolicy, operationPolicy, registryPolicy } from "./lock"
import { checked, Collection, ExecutorName, RunId, RunRecord } from "./types"

export class InvalidRunId extends Schema.TaggedError<InvalidRunId>()("InvalidRunId", { id: Schema.String }) {
  override get message() {
    return `Invalid run ID: ${this.id}`
  }
}

export class RunNotFound extends Schema.TaggedError<RunNotFound>()("RunNotFound", { id: Schema.String, registry: Schema.String }) {
  override get message() {
    return `Run ${this.id} was not found in ${this.registry}. Use ultrafuzz list to see the runs of this workspace.`
  }
}

export class RunRecordDamaged extends Schema.TaggedError<RunRecordDamaged>()("RunRecordDamaged", {
  id: Schema.String,
  message: Schema.String
}) {}

export class RunRegistryDamaged extends Schema.TaggedError<RunRegistryDamaged>()("RunRegistryDamaged", { message: Schema.String }) {}

export class RunBusy extends Schema.TaggedError<RunBusy>()("RunBusy", {
  id: Schema.String,
  lock: Schema.Literals(["registry", "operation"])
}) {
  override get message() {
    return "Lock file is already being held"
  }
}

const RECORD_FILE = "run.json"
const OWNER_ONLY_DIRECTORY = 0o700
const OWNER_ONLY_FILE = 0o600
const CLEANUP_LIMIT: Duration.Input = "10 seconds"

export const isRunId = Schema.is(RunId)

const Truthy = Schema.Unknown.check(Schema.makeFilter((value: unknown) => Boolean(value)))

const PropertiesThatTheRegistryChecks = Schema.Struct({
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
})

const hasTheCheckedProperties = checked(PropertiesThatTheRegistryChecks)

const isTrustedAsRunRecord = (stored: unknown): stored is RunRecord => hasTheCheckedProperties(stored)

const recordOf = (stored: unknown, id: string): Effect.Effect<RunRecord, RunRecordDamaged> =>
  isTrustedAsRunRecord(stored) && stored.id === id ? Effect.succeed(stored) : Effect.fail(new RunRecordDamaged({ id, message: `Invalid run record: ${id}` }))

const notARealDirectory = (path: string): RunRegistryDamaged =>
  new RunRegistryDamaged({ message: `Run registry path must be a directory, not a symlink: ${path}` })

const newestFirst = (a: RunRecord, b: RunRecord): number => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id)

export type SynchronousRecordUpdate = (record: RunRecord) => RunRecord

type Unusable = RunRegistryDamaged | FileSystemFailure
type Locking = RunBusy | LockFailed

export class RunRegistry extends Context.Service<RunRegistry, {
  readonly read: (id: string) => Effect.Effect<RunRecord, InvalidRunId | RunNotFound | RunRecordDamaged | Unusable>
  readonly list: Effect.Effect<Array<RunRecord>, RunRecordDamaged | Unusable>
  readonly write: (record: RunRecord) => Effect.Effect<void, InvalidRunId | RunNotFound | RunRecordDamaged | Unusable | Locking>
  readonly update: (id: string, update: SynchronousRecordUpdate) => Effect.Effect<RunRecord, InvalidRunId | RunNotFound | RunRecordDamaged | Unusable | Locking>
  readonly operation: (id: string) => Effect.Effect<void, InvalidRunId | RunNotFound | Unusable | Locking, Scope.Scope>
  readonly operationOnNewRun: (id: string) => Effect.Effect<void, InvalidRunId | RunNotFound | Unusable | Locking, Scope.Scope>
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
        if (!isRunId(id)) return yield* new InvalidRunId({ id })
        if (missing === "is-created") yield* fs.makeDirectory(registry, { recursive: true, mode: OWNER_ONLY_DIRECTORY })
        yield* realDirectory(registry, id)
        if (missing === "is-created") yield* fs.makeDirectory(join(registry, id), { recursive: true, mode: OWNER_ONLY_DIRECTORY })
        return yield* realDirectory(join(registry, id), id)
      })

      const readIn = Effect.fn("RunRegistry.readIn")(function*(directory: string, id: string) {
        const path = join(directory, RECORD_FILE)
        const absent = () => Effect.fail(new RunNotFound({ id, registry }))
        const info = yield* Effect.catchIf(fs.lstat(path), isMissing, absent)
        if (info.type === "SymbolicLink") return yield* new RunRecordDamaged({ id, message: `Run record must not be a symlink: ${id}` })
        const text = textWithByteOrderMarkKept(yield* Effect.catchIf(fs.readFile(path), isMissing, absent))
        const stored = yield* Effect.try({
          try: (): unknown => JSON.parse(text),
          catch: (cause) => new RunRecordDamaged({ id, message: cause instanceof Error ? cause.message : String(cause) })
        })
        return yield* recordOf(stored, id)
      })

      const replaceRecord = Effect.fn("RunRegistry.replaceRecord")(function*(directory: string, record: RunRecord) {
        const temporary = join(directory, `.run-${randomUUID()}.tmp`)
        const removeTemporary = fs.remove(temporary, { force: true }).pipe(failInSystemWords, Effect.orDie, Effect.timeoutOption(CLEANUP_LIMIT))
        yield* fs.writeFileString(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: OWNER_ONLY_FILE, flag: "wx" }).pipe(
          Effect.andThen(fs.rename(temporary, join(directory, RECORD_FILE))),
          Effect.ensuring(removeTemporary),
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
        for (const entry of Option.getOrElse(entries, () => [])) {
          if (!isRunId(entry.name)) continue
          if (entry.type !== "Directory") return yield* new RunRegistryDamaged({ message: `Invalid run registry directory: ${entry.name}` })
          const directory = join(registry, entry.name)
          const found = Effect.asSome(Effect.flatMap(realDirectory(directory, entry.name), () => readIn(directory, entry.name)))
          const record = yield* Effect.catchTag(found, "RunNotFound", () => Effect.succeedNone)
          if (Option.isSome(record)) records.push(record.value)
        }
        return records.sort(newestFirst)
      }).pipe(failInSystemWords, Effect.withSpan("RunRegistry.list"))

      const write = Effect.fn("RunRegistry.write")(function*(record: RunRecord) {
        if (!isRunId(record.id)) return yield* new InvalidRunId({ id: String(record.id) })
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
