import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { Console, DateTime, Effect, FileSystem, Option, Ref, Result, Schema } from "effect"
import { failInSystemWords, ifPresent, OWNER_ONLY_FILE, TEMPORARY_FILE_REMOVAL_LIMIT } from "./files"
import { WorkspaceHome } from "./home"
import { HostTimer, timerUnitOf } from "./host-timer"
import { lock, type LockPolicy, registryPolicy } from "./lock"
import { Operator } from "./operator"
import { OutputFormatInUse } from "./output"
import { sentenceOf } from "./thrown"

const DECISION_FILE = "automatic-cleanup.json"

const AutomaticCleanup = Schema.Struct({
  schema: Schema.Literal("ultrafuzz.automatic-cleanup.v2"),
  decision: Schema.Literals(["accepted", "declined"]),
  decided_at: Schema.String,
  timer: Schema.NullOr(Schema.Struct({ kind: Schema.Literal("systemd-user"), unit: Schema.String, installed_at: Schema.String })),
  error: Schema.optionalKey(Schema.String)
})

type AutomaticCleanup = typeof AutomaticCleanup.Type

const storedDecision = Schema.decodeUnknownOption(Schema.fromJsonString(AutomaticCleanup))

class AutomaticCleanupBusy extends Schema.TaggedError<AutomaticCleanupBusy>()("AutomaticCleanupBusy", {}) {
  override get message() {
    return "Another command works on the decision about automatic cleanup. Try again when it has ended."
  }
}

const OFF =
  "Automatic cleanup is off: the stores of runs stay at the executor until ultrafuzz cleanup is run. Turn it on with ultrafuzz cleanup --timer install."

const QUESTION =
  "Remove the stores of old runs automatically? An hourly timer of this user then runs ultrafuzz cleanup, and ultrafuzz watch does the same in each cycle. The store of a run is removed at its executor when the retention period after its end is over, also when the run was not collected. The local reports stay. [y/N] "

const YES = /^y(es)?$/i

const ONE_QUESTION_AT_A_TIME: LockPolicy = { ...registryPolicy, retries: 0 }

const inBrackets = (sentence: string): string => `(${sentence.replace(/\.$/, "")})`

const lineAbout = (stored: Omit<AutomaticCleanup, "schema">, unit: string): string => {
  if (stored.decision === "declined") {
    return stored.error === undefined
      ? "Automatic cleanup is off."
      : `Automatic cleanup is off, but the timer ${unit} could not be removed ${inBrackets(stored.error)}. Disable it with systemctl --user disable --now ${unit}.`
  }
  return stored.timer === null
    ? `Automatic cleanup is on, but the timer is not installed ${inBrackets(stored.error ?? "unknown error")}. ultrafuzz watch still runs the cleanup pass in each cycle.`
    : `Automatic cleanup is on. The timer ${stored.timer.unit} runs ultrafuzz cleanup every hour, and ultrafuzz watch runs it in each cycle.`
}

export const automaticCleanupLine = (stored: Omit<AutomaticCleanup, "schema">) =>
  Effect.map(WorkspaceHome, (home) => lineAbout(stored, timerUnitOf(home)))

const fileOf = Effect.map(WorkspaceHome, (home) => join(home, DECISION_FILE))

const stored = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const text = yield* ifPresent(fs.readFileString(yield* fileOf))
  return { present: Option.isSome(text), decision: Option.flatMap(text, storedDecision) }
})

export const remembered = Effect.orElseSucceed(Effect.map(stored, (file) => file.decision), () => Option.none<AutomaticCleanup>())

const now = Effect.map(DateTime.now, DateTime.formatIso)

const write = Effect.fn("AutomaticCleanup.write")(function*(decided: Omit<AutomaticCleanup, "schema" | "decided_at">) {
  const fs = yield* FileSystem.FileSystem
  const file = yield* fileOf
  const temporary = `${file}.${randomUUID()}.tmp`
  const decision: AutomaticCleanup = { schema: "ultrafuzz.automatic-cleanup.v2", decision: decided.decision, decided_at: yield* now, timer: decided.timer, ...(decided.error === undefined ? {} : { error: decided.error }) }
  yield* fs.writeFileString(temporary, `${JSON.stringify(decision, null, 2)}\n`, { mode: OWNER_ONLY_FILE, flag: "wx" }).pipe(
    Effect.andThen(fs.rename(temporary, file)),
    Effect.onError(() => fs.remove(temporary, { force: true }).pipe(Effect.timeoutOption(TEMPORARY_FILE_REMOVAL_LIMIT), Effect.ignore)),
    Effect.uninterruptible
  )
  return decision
}, failInSystemWords)

const accepted = Effect.uninterruptible(Effect.gen(function*() {
  const installed = yield* Effect.result((yield* HostTimer).install(yield* WorkspaceHome))
  return yield* Result.isSuccess(installed)
    ? write({ decision: "accepted", timer: { kind: "systemd-user", unit: installed.success.unit, installed_at: yield* now } })
    : write({ decision: "accepted", timer: null, error: installed.failure.message })
}))

const declinedWithoutTimer = Effect.uninterruptible(Effect.gen(function*() {
  const removed = yield* Effect.result((yield* HostTimer).remove(yield* WorkspaceHome))
  return yield* write({ decision: "declined", timer: null, ...(Result.isSuccess(removed) ? {} : { error: removed.failure.message }) })
}))

const underLockOfDecision = <A, E, R>(work: Effect.Effect<A, E, R>, policy: LockPolicy) =>
  Effect.scoped(Effect.andThen(Effect.flatMap(fileOf, (file) => lock(file, policy)), work)).pipe(
    Effect.catchTag("LockBusy", () => Effect.fail(new AutomaticCleanupBusy()))
  )

export const turnedOn = underLockOfDecision(accepted, registryPolicy)

export const turnedOff = underLockOfDecision(declinedWithoutTimer, registryPolicy)

const saidUnlessAccepted = (decision: Option.Option<AutomaticCleanup>) =>
  Option.exists(decision, (known) => known.decision === "accepted") ? Effect.void : Console.error(OFF)

const askedUnderLock = Effect.gen(function*() {
  const meanwhile = yield* stored
  if (meanwhile.present) return yield* saidUnlessAccepted(meanwhile.decision)
  const answer = yield* (yield* Operator).answer(QUESTION)
  if (!YES.test(answer.trim())) {
    const declined = yield* declinedWithoutTimer
    return yield* Console.error(declined.error === undefined ? OFF : yield* automaticCleanupLine(declined))
  }
  yield* Console.error(yield* automaticCleanupLine(yield* accepted))
})

const notOffered = (failure: unknown) => Console.error(`Automatic cleanup was not set up ${inBrackets(sentenceOf(failure))}. ${OFF}`)

export const offeredOnce = Effect.gen(function*() {
  const file = yield* stored
  const operator = yield* Operator
  const format = yield* Ref.get(yield* OutputFormatInUse)
  const canBeAsked = operator.stdinIsTerminal && operator.stderrIsTerminal && !operator.inCi && format === "text"
  if (file.present || !canBeAsked) return yield* saidUnlessAccepted(file.decision)
  yield* Effect.catchTag(underLockOfDecision(askedUnderLock, ONE_QUESTION_AT_A_TIME), "AutomaticCleanupBusy", () => Console.error(OFF))
}).pipe(Effect.catch(notOffered), Effect.catchDefect(notOffered))
