import { createHash } from "node:crypto"
import { dirname, join, relative } from "node:path"
import { Cause, Clock, Console, Deferred, Duration, Effect, FileSystem, Option, Result, Schema, Stream } from "effect"
import { copyOneFileOrLink, failInSystemWords, FileSystemFailure, ifPresent, notRegularFile } from "./files"
import { asThrownByTheSystem, pathExists } from "./harnesses"
import type { WalkStep } from "./redaction"
import { FAILURE_EXIT_CODE, ProcessExit, Stop } from "./runtime"
import { Subprocess } from "./subprocess"
import { defectAsFailure, sentenceOf, systemCode } from "./thrown"

export const EXPORT_CHILD_FLAG = "--export-as-harness-user"

const FileStep = Schema.Union([
  Schema.TaggedStruct("MakeDirectory", { path: Schema.String }),
  Schema.TaggedStruct("CopyTree", { from: Schema.String, to: Schema.String }),
  Schema.TaggedStruct("WriteText", { path: Schema.String, text: Schema.String, mode: Schema.optionalKey(Schema.Number) })
])

export type FileStep = typeof FileStep.Type

const WorkspaceRequest = Schema.TaggedStruct("Workspace", {
  below: Schema.String,
  workspace: Schema.String,
  raw: Schema.String,
  baseline: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
  stopAt: Schema.Number
})

const ExportRequest = Schema.fromJsonString(Schema.Union([
  Schema.TaggedStruct("Files", { below: Schema.String, steps: Schema.Array(FileStep) }),
  WorkspaceRequest
]))

const Refusal = Schema.Struct({ message: Schema.String, printed: Schema.String, code: Schema.optionalKey(Schema.String) })

const WorkspaceExported = Schema.TaggedStruct("WorkspaceExported", {
  stopped: Schema.Boolean,
  uncopied: Schema.Number,
  firstFailure: Schema.optionalKey(Schema.String),
  keptInStore: Schema.Array(Schema.Tuple([Schema.String, Schema.Number])),
  agents: Schema.optionalKey(Refusal)
})

type WorkspaceExported = typeof WorkspaceExported.Type

const ExportAnswer = Schema.fromJsonString(Schema.Union([
  Schema.TaggedStruct("Written", {}),
  Schema.TaggedStruct("Refused", Refusal.fields),
  WorkspaceExported
]))

type ExportRequest = typeof ExportRequest.Type
type ExportAnswer = typeof ExportAnswer.Type

export class ExportChildFailure extends Schema.TaggedError<ExportChildFailure>()("ExportChildFailure", { message: Schema.String }) {}

export const directoriesThatAreNotSource = new Set([".git", "node_modules"])

export const eachWorkspaceFile = <E, R>(walk: {
  readonly root: string
  readonly onUnreadable: (failure: FileSystemFailure) => Effect.Effect<void, E, R>
  readonly visit: (path: string) => Effect.Effect<WalkStep, E, R>
}): Effect.Effect<WalkStep, E, R | FileSystem.FileSystem> => {
  const below: (directory: string) => Effect.Effect<WalkStep, E, R | FileSystem.FileSystem> = Effect.fn("ExportChild.eachWorkspaceFile")(function*(directory: string) {
    const fs = yield* FileSystem.FileSystem
    const listed = yield* Effect.result(failInSystemWords(fs.readDirectory(directory)))
    if (Result.isFailure(listed)) yield* walk.onUnreadable(listed.failure)
    for (const name of Result.isSuccess(listed) ? [...listed.success].sort() : []) {
      if (directoriesThatAreNotSource.has(name)) continue
      const path = join(directory, name)
      const info = yield* Effect.result(failInSystemWords(fs.lstat(path)))
      if (Result.isFailure(info)) {
        yield* walk.onUnreadable(info.failure)
        continue
      }
      const step = info.success.type === "Directory" ? yield* below(path) : info.success.type === "File" ? yield* walk.visit(path) : "continue"
      if (step === "stop") return "stop"
    }
    return "continue"
  })
  return below(walk.root)
}

export const digest = Effect.fn("ExportChild.digest")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return createHash("sha256").update(yield* fs.readFile(path)).digest("hex")
}, failInSystemWords)

const storeOnlyDirectoryNames = new Set(["corpus", "corpus-replay", "cache", "cache_forge", "out", "artifacts", "crytic-export", "typechain-types", ".venv", "venv", ".tox", "__pycache__", "site-packages"])

const linkRefused = (path: string): FileSystemFailure => {
  const reason = `Refused to write through a link: ${path}`
  return new FileSystemFailure({ reason, code: "ELOOP", cause: new Error(reason) })
}

const typesLeftToTheOpen = new Set<FileSystem.File.Type>(["File", "Directory"])

const typeUnlessLink = Effect.fn("ExportChild.typeUnlessLink")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  const found = yield* ifPresent(fs.lstat(path))
  if (Option.isSome(found) && found.value.type === "SymbolicLink") return yield* linkRefused(path)
  return Option.map(found, (info) => info.type)
}, failInSystemWords)

const directoryWithoutLinks = Effect.fn("ExportChild.directoryWithoutLinks")(function*(below: string, directory: string) {
  const fs = yield* FileSystem.FileSystem
  const reached = { path: below }
  for (const part of relative(below, directory).split("/").filter(Boolean)) {
    reached.path = join(reached.path, part)
    const type = yield* typeUnlessLink(reached.path)
    if (Option.getOrUndefined(type) !== "Directory") yield* fs.makeDirectory(reached.path)
  }
}, failInSystemWords)

const copyFileWithoutLinks = Effect.fn("ExportChild.copyFileWithoutLinks")(function*(below: string, copy: { readonly from: string; readonly to: string }) {
  yield* directoryWithoutLinks(below, dirname(copy.to))
  yield* typeUnlessLink(copy.to)
  yield* copyOneFileOrLink(copy.from, copy.to)
})

const copyTreeWithoutLinks: (
  below: string,
  copy: { readonly from: string; readonly to: string }
) => Effect.Effect<void, FileSystemFailure, FileSystem.FileSystem> = Effect.fn("ExportChild.copyTreeWithoutLinks")(
  function*(below: string, copy: { readonly from: string; readonly to: string }) {
    const fs = yield* FileSystem.FileSystem
    if (!(yield* pathExists(copy.from))) return
    yield* directoryWithoutLinks(below, copy.to)
    for (const name of [...(yield* fs.readDirectory(copy.from))].sort()) {
      const entry = { from: join(copy.from, name), to: join(copy.to, name) }
      const info = yield* fs.lstat(entry.from)
      if (info.type === "Directory") yield* copyTreeWithoutLinks(below, entry)
      else if (info.type === "File") yield* copyFileWithoutLinks(below, entry)
    }
  },
  failInSystemWords
)

const writeTextWithoutLinks = Effect.fn("ExportChild.writeTextWithoutLinks")(
  function*(below: string, step: Extract<FileStep, { readonly _tag: "WriteText" }>) {
    const fs = yield* FileSystem.FileSystem
    yield* directoryWithoutLinks(below, dirname(step.path))
    const seen = yield* typeUnlessLink(step.path)
    if (Option.isSome(seen) && !typesLeftToTheOpen.has(seen.value)) return yield* notRegularFile(step.path)
    const file = yield* fs.open(step.path, { flag: "w+", noFollow: true, ...(step.mode === undefined ? {} : { mode: step.mode }) })
    if ((yield* file.stat).type !== "File") return yield* notRegularFile(step.path)
    yield* file.writeAll(new TextEncoder().encode(step.text))
  },
  Effect.scoped,
  failInSystemWords
)

const performed = (below: string, step: FileStep): Effect.Effect<void, FileSystemFailure, FileSystem.FileSystem> => {
  switch (step._tag) {
    case "MakeDirectory":
      return directoryWithoutLinks(below, step.path)
    case "CopyTree":
      return copyTreeWithoutLinks(below, step)
    case "WriteText":
      return writeTextWithoutLinks(below, step)
  }
}

const refusalOf = (failure: unknown): typeof Refusal.Type => {
  const code = systemCode(failure)
  return { message: sentenceOf(failure), printed: String(asThrownByTheSystem(failure)), ...(code === undefined ? {} : { code }) }
}

const exportedWorkspace = Effect.fn("ExportChild.exportedWorkspace")(function*(request: typeof WorkspaceRequest.Type, stopRequested: Effect.Effect<boolean>) {
  const baseline = new Map(request.baseline)
  const keptInStore = new Map<string, number>()
  const uncopied: { count: number; first: string | undefined } = { count: 0, first: undefined }
  const countFailure = (failure: unknown) =>
    Effect.sync(() => {
      uncopied.count++
      uncopied.first ??= String(asThrownByTheSystem(failure))
    })
  const unchangedSinceBaseline = (name: string, path: string) => {
    const before = baseline.get(name)
    return before === undefined ? Effect.succeed(false) : Effect.map(digest(path), (now) => now === before)
  }
  const copyOne = Effect.fn("ExportChild.copyOne")(function*(path: string) {
    const name = relative(request.workspace, path)
    const parts = name.split("/")
    const storeOnlyAt = parts.findIndex((part) => storeOnlyDirectoryNames.has(part))
    if (yield* unchangedSinceBaseline(name, path)) return
    if (storeOnlyAt >= 0) {
      const directory = parts.slice(0, storeOnlyAt + 1).join("/")
      keptInStore.set(directory, (keptInStore.get(directory) ?? 0) + 1)
      return
    }
    yield* copyFileWithoutLinks(request.below, { from: path, to: join(request.raw, "workspace", name) })
  })
  const walked = yield* eachWorkspaceFile({
    root: request.workspace,
    onUnreadable: countFailure,
    visit: (path) =>
      Effect.gen(function*() {
        if ((yield* stopRequested) || (yield* Clock.currentTimeMillis) >= request.stopAt) return "stop"
        yield* Effect.catch(defectAsFailure(copyOne(path)), countFailure)
        return "continue"
      })
  })
  const stopped = walked === "stop"
  const agents = stopped
    ? Result.succeed(undefined)
    : yield* Effect.result(defectAsFailure(copyTreeWithoutLinks(request.below, { from: join(request.workspace, "agents"), to: join(request.raw, "agents") })))
  const answer: WorkspaceExported = {
    _tag: "WorkspaceExported",
    stopped,
    uncopied: uncopied.count,
    ...(uncopied.first === undefined ? {} : { firstFailure: uncopied.first }),
    keptInStore: [...keptInStore],
    ...(Result.isFailure(agents) ? { agents: refusalOf(agents.failure) } : {})
  }
  return answer
})

const answerTo = (request: ExportRequest, stopRequested: Effect.Effect<boolean>): Effect.Effect<ExportAnswer, never, FileSystem.FileSystem> => {
  if (request._tag === "Workspace") return exportedWorkspace(request, stopRequested)
  const written: ExportAnswer = { _tag: "Written" }
  return Effect.forEach(request.steps, (step) => defectAsFailure(performed(request.below, step)), { concurrency: 1, discard: true }).pipe(
    Effect.as(written),
    Effect.catch((failure) => Effect.succeed<ExportAnswer>({ _tag: "Refused", ...refusalOf(failure) }))
  )
}

const decodeRequest = Schema.decodeUnknownEffect(ExportRequest)
const encodeRequest = Schema.encodeSync(ExportRequest)
const decodeAnswer = Schema.decodeUnknownEffect(ExportAnswer)
const encodeAnswer = Schema.encodeSync(ExportAnswer)

export const exportChildEntry = Effect.gen(function*() {
  const stopSignal = yield* (yield* Stop).claim
  const asked = yield* Effect.tryPromise({ try: () => Bun.stdin.text(), catch: (cause) => new ExportChildFailure({ message: sentenceOf(cause) }) })
  const request = yield* decodeRequest(asked)
  yield* Console.log(encodeAnswer(yield* answerTo(request, Deferred.isDone(stopSignal))))
}).pipe(
  Effect.scoped,
  Effect.catchCause((cause) =>
    Effect.gen(function*() {
      if (Cause.hasInterruptsOnly(cause)) return yield* Effect.failCause(cause)
      yield* Console.error(sentenceOf(Cause.squash(cause)))
      return yield* new ProcessExit({ code: FAILURE_EXIT_CODE })
    })
  )
)

export interface ExportChild {
  readonly program: readonly [runtime: string, entry: string]
  readonly below: string
  readonly user: { readonly uid?: number; readonly gid?: number }
}

interface StopWatch {
  readonly isDue: Effect.Effect<boolean>
  readonly lookEvery: Duration.Duration
  readonly killAfter: Duration.Duration
}

const OUTPUT_WAIT_AFTER_EXIT = Duration.seconds(1)

type Asked =
  | { readonly _tag: "Answered"; readonly answer: ExportAnswer }
  | { readonly _tag: "StoppedBeforeAnAnswer" }

const asWholeText = (stream: Stream.Stream<Uint8Array, { readonly reason: string }>) =>
  Effect.mapError(Stream.mkString(Stream.decodeText(stream)), (failure) => new ExportChildFailure({ message: failure.reason }))

interface Question {
  readonly request: ExportRequest
  readonly limit?: Duration.Duration
  readonly stop?: StopWatch
}

const askChild = Effect.fn("ExportChild.askChild")(function*(child: ExportChild, question: Question) {
  const subprocess = yield* Subprocess
  const handle = yield* Effect.mapError(
    subprocess.spawn([...child.program, EXPORT_CHILD_FLAG], { cwd: dirname(child.program[1]), env: {}, input: encodeRequest(question.request), ...child.user }),
    (failure) => new ExportChildFailure({ message: failure.reason })
  )
  yield* Effect.forkScoped(Effect.andThen(handle.exited, Effect.andThen(Effect.sleep(OUTPUT_WAIT_AFTER_EXIT), handle.leaveOutput)))
  const stop: { asked: boolean; since: number | undefined } = { asked: false, since: undefined }
  const ended = { atLimit: false }
  const { limit, stop: watch } = question
  if (limit !== undefined) {
    const endAtLimit = Effect.suspend(() => {
      ended.atLimit = true
      return handle.signal("SIGKILL")
    })
    yield* Effect.forkScoped(Effect.andThen(Effect.sleep(limit), endAtLimit))
  }
  if (watch !== undefined) {
    const look = Effect.gen(function*() {
      if (!(yield* watch.isDue)) return
      const now = yield* Clock.currentTimeMillis
      stop.asked = true
      stop.since ??= now
      yield* handle.signal(now - stop.since >= Duration.toMillis(watch.killAfter) ? "SIGKILL" : "SIGTERM")
    })
    yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(watch.lookEvery), look)))
  }
  const [stdout, stderr] = yield* Effect.all([asWholeText(handle.stdout), asWholeText(handle.stderr)], { concurrency: "unbounded" })
  const ending = yield* handle.closed
  const answer = yield* Effect.option(decodeAnswer(stdout))
  if (Option.isSome(answer)) return { _tag: "Answered", answer: answer.value } satisfies Asked
  if (stop.asked) return { _tag: "StoppedBeforeAnAnswer" } satisfies Asked
  if (limit !== undefined && ended.atLimit) {
    return yield* new ExportChildFailure({ message: `The export process gave no answer in ${Duration.toSeconds(limit)} seconds and was ended.` })
  }
  const how = ending._tag === "Exited" ? `exit code ${ending.code}` : ending.signal
  return yield* new ExportChildFailure({ message: `The export process gave no answer (${how}): ${stderr.trim() || "no error output"}` })
}, Effect.scoped)

const misanswered = (request: string): ExportChildFailure => new ExportChildFailure({ message: `The export process gave no answer to ${request}.` })

export const writeByChild = Effect.fn("ExportChild.writeByChild")(function*(
  child: ExportChild,
  write: { readonly steps: ReadonlyArray<FileStep>; readonly limit: Duration.Duration }
) {
  const asked = yield* askChild(child, { request: { _tag: "Files", below: child.below, steps: write.steps }, limit: write.limit })
  if (asked._tag === "Answered" && asked.answer._tag === "Written") return
  if (asked._tag === "Answered" && asked.answer._tag === "Refused") {
    return yield* new FileSystemFailure({ reason: asked.answer.message, code: asked.answer.code, cause: asked.answer.printed })
  }
  return yield* misanswered("a write request")
})

export const workspaceByChild = Effect.fn("ExportChild.workspaceByChild")(function*(
  child: ExportChild,
  workspace: { readonly path: string; readonly raw: string; readonly baseline: ReadonlyMap<string, string>; readonly stopAt: number; readonly stop: StopWatch }
) {
  const request: ExportRequest = { _tag: "Workspace", below: child.below, workspace: workspace.path, raw: workspace.raw, baseline: [...workspace.baseline], stopAt: workspace.stopAt }
  const asked = yield* askChild(child, { request, stop: workspace.stop })
  if (asked._tag === "StoppedBeforeAnAnswer") return { _tag: "WorkspaceExported", stopped: true, uncopied: 0, keptInStore: [] } satisfies WorkspaceExported
  if (asked.answer._tag === "WorkspaceExported") return asked.answer
  return yield* misanswered("a workspace request")
})
