import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect, spyOn } from "bun:test"
import { dirname, join } from "node:path"
import { Cause, Clock, Effect, Exit, Fiber, FileSystem, Option, Schedule, type Scope } from "effect"
import lockfile from "proper-lockfile"
import { lock, LockFailed, type LockPolicy, operationPolicy, registryPolicy } from "../src/lock"
import * as it from "./support/effect"
import { TestTime } from "./support/time"

const live = it.liveLayer(BunFileSystem.layer)
const timed = it.layer(BunFileSystem.layer)

const quick: LockPolicy = { stale: "10 seconds", update: "5 seconds", retries: 5, every: "40 millis" }

const isHeld = (file: string) => Effect.promise(() => lockfile.check(file, { realpath: false }))

const lockTarget = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  return join(yield* fs.makeTempDirectoryScoped(), "operation")
})

const unlockableTarget = Effect.map(lockTarget, (file) => join(file, "no-such-directory/operation"))

const during = <A, E, R, LE>(taken: Effect.Effect<void, LE, Scope.Scope>, body: Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.andThen(taken, body))

live("the lock is a directory next to the path, held inside the scope and gone after it", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const file = yield* lockTarget
    const inside = yield* during(lock(file, quick), Effect.all([isHeld(file), fs.exists(`${file}.lock`)], { concurrency: 1 }))
    expect(inside).toEqual([true, true])
    expect([yield* isHeld(file), yield* fs.exists(`${file}.lock`)]).toEqual([false, false])
  }))

live("the lock is released when the work in the scope fails", () =>
  Effect.gen(function*() {
    const file = yield* lockTarget
    const failure = yield* Effect.flip(during(lock(file, quick), Effect.fail("the work failed")))
    expect(failure).toBe("the work failed")
    expect(yield* isHeld(file)).toBe(false)
  }))

live("a held lock fails a second taker with LockBusy after its tries, in the words of the library", () =>
  Effect.gen(function*() {
    const file = yield* lockTarget
    yield* lock(file, quick)
    const started = performance.now()
    const error = yield* Effect.flip(during(lock(file, quick), Effect.void))
    const waited = performance.now() - started
    expect(error).toMatchObject({ _tag: "LockBusy", file, message: "Lock file is already being held" })
    expect(waited).toBeGreaterThanOrEqual(190)
    expect(waited).toBeLessThan(1500)
    expect(yield* isHeld(file)).toBe(true)
  }))

live("a waiter gets the lock when the holder releases it", () =>
  Effect.gen(function*() {
    const file = yield* lockTarget
    const holder = yield* Effect.forkChild(during(lock(file, quick), Effect.sleep("100 millis")))
    yield* isHeld(file).pipe(Effect.repeat({ until: (taken) => taken }))
    expect(yield* during(lock(file, quick), isHeld(file))).toBe(true)
    yield* Fiber.join(holder)
    expect(yield* isHeld(file)).toBe(false)
  }))

live("an interrupted waiter stops at once and leaves the lock with its holder", () =>
  Effect.gen(function*() {
    const file = yield* lockTarget
    yield* lock(file, quick)
    const waiter = yield* Effect.forkChild(during(lock(file, { ...quick, retries: 120, every: "250 millis" }), Effect.void))
    yield* Effect.sleep("300 millis")
    const started = performance.now()
    yield* Fiber.interrupt(waiter)
    expect(performance.now() - started).toBeLessThan(200)
    expect(yield* isHeld(file)).toBe(true)
  }))

live("an interrupted holder releases the lock", () =>
  Effect.gen(function*() {
    const file = yield* lockTarget
    const holder = yield* Effect.forkChild(during(lock(file, quick), Effect.never))
    yield* isHeld(file).pipe(Effect.repeat({ until: (taken) => taken }))
    yield* Fiber.interrupt(holder)
    expect(yield* isHeld(file)).toBe(false)
  }))

live("a release that fails ends the scope with a defect: the LockFailed error in the words and with the code of the library", () =>
  Effect.gen(function*() {
    const file = yield* lockTarget
    const releasedByAnother = Effect.promise(() => lockfile.unlock(file, { realpath: false }))
    const exit = yield* Effect.exit(during(lock(file, quick), Effect.as(releasedByAnother, "the work was done")))
    const cause = Exit.isFailure(exit) ? exit.cause : Cause.empty
    const defect = Cause.squash(cause)
    expect([Cause.hasDies(cause), Cause.hasFails(cause)]).toEqual([true, false])
    expect(defect).toBeInstanceOf(LockFailed)
    expect(defect).toMatchObject({ _tag: "LockFailed", file, code: "ERELEASED", message: "Lock is already released" })
  }))

live("a release that fails after work that failed does not replace the failure of the work", () =>
  Effect.gen(function*() {
    const file = yield* lockTarget
    const releasedByAnother = Effect.promise(() => lockfile.unlock(file, { realpath: false }))
    const exit = yield* Effect.exit(during(lock(file, quick), Effect.andThen(releasedByAnother, Effect.fail("the work failed"))))
    const cause = Exit.isFailure(exit) ? exit.cause : Cause.empty
    expect([Cause.hasDies(cause), Cause.hasFails(cause)]).toEqual([false, true])
    expect(Cause.squash(cause)).toBe("the work failed")
  }))

live("a lock directory that was removed inside the scope does not fail the release", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const file = yield* lockTarget
    const result = yield* during(lock(file, quick), Effect.as(fs.remove(`${file}.lock`, { recursive: true }), "the work was done"))
    expect(result).toBe("the work was done")
    expect([yield* isHeld(file), yield* fs.exists(`${file}.lock`)]).toEqual([false, false])
  }))

live("a path that cannot be locked fails with LockFailed after the tries of its policy, in the words and with the code of the system", () =>
  Effect.gen(function*() {
    const file = yield* unlockableTarget
    const started = performance.now()
    const error = yield* Effect.flip(during(lock(file, quick), Effect.void))
    const waited = performance.now() - started
    expect(error).toBeInstanceOf(LockFailed)
    expect(error).toMatchObject({ _tag: "LockFailed", file, code: "ENOENT" })
    expect(error.message).toStartWith("ENOENT: no such file or directory")
    expect(waited).toBeGreaterThanOrEqual(190)
    expect(waited).toBeLessThan(1500)
  }))

it.effect("the two policies have the numbers of the locks before the migration", () =>
  Effect.sync(() => {
    expect(registryPolicy).toEqual({ stale: "10 seconds", update: "5 seconds", retries: 50, every: "20 millis" })
    expect(operationPolicy).toEqual({ stale: "30 seconds", update: "10 seconds", retries: 120, every: "250 millis" })
  }))

live("the stale time of a policy reaches the library: a lock that its holder left 20 seconds ago is busy for the operation policy and is taken by the registry policy", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const file = yield* lockTarget
    const leftByItsHolder = `${file}.lock`
    const twentySecondsAgo = (yield* Clock.currentTimeMillis) / 1000 - 20
    yield* fs.makeDirectory(leftByItsHolder)
    yield* fs.utimes(leftByItsHolder, twentySecondsAgo, twentySecondsAgo)
    const refusal = yield* Effect.flip(during(lock(file, { ...operationPolicy, retries: 0 }), Effect.void))
    expect(refusal).toMatchObject({ _tag: "LockBusy", message: "Lock file is already being held" })
    expect(yield* during(lock(file, { ...registryPolicy, retries: 0 }), isHeld(file))).toBe(true)
    expect(yield* fs.exists(leftByItsHolder)).toBe(false)
  }))

const lastRenewal = Effect.fn("lastRenewal")(function*(file: string) {
  const fs = yield* FileSystem.FileSystem
  return Option.getOrThrow((yield* fs.stat(`${file}.lock`)).mtime).getTime()
})

live("the update time of a policy reaches the library: a holder with 1.2 seconds renews its lock directory in the time in which a holder with 5 seconds does not", () =>
  Effect.gen(function*() {
    const renewedSoon = yield* lockTarget
    const renewedLater = yield* lockTarget
    yield* lock(renewedSoon, { ...quick, update: "1200 millis" })
    yield* lock(renewedLater, { ...quick, update: "5 seconds" })
    const taken = { soon: yield* lastRenewal(renewedSoon), later: yield* lastRenewal(renewedLater) }
    const renewed = yield* lastRenewal(renewedSoon).pipe(
      Effect.repeat({ until: (modified) => modified > taken.soon, schedule: Schedule.spaced("50 millis") }),
      Effect.timeoutOption("4 seconds")
    )
    expect(Option.isSome(renewed)).toBe(true)
    expect(yield* lastRenewal(renewedLater)).toBe(taken.later)
  }))

interface GivingUp {
  readonly file: string
  readonly policy: LockPolicy
  readonly every: number
}

const pausesBeforeGivingUp = Effect.fn("pausesBeforeGivingUp")(function*({ file, policy, every }: GivingUp) {
  const time = yield* TestTime
  const pauses = { count: 0 }
  const error = yield* time.intercept(Effect.flip(during(lock(file, policy), Effect.void)), {
    every,
    between: () =>
      Effect.sync(() => {
        pauses.count++
      })
  })
  return { tag: error._tag, pauses: pauses.count }
})

timed("a busy registry lock is given up after 50 pauses of 20 ms, and a busy operation lock after 120 pauses of 250 ms", () =>
  Effect.gen(function*() {
    const registry = yield* lockTarget
    const operation = yield* lockTarget
    yield* lock(registry, registryPolicy)
    yield* lock(operation, operationPolicy)
    expect(yield* pausesBeforeGivingUp({ file: registry, policy: registryPolicy, every: 20 })).toEqual({ tag: "LockBusy", pauses: 50 })
    expect(yield* pausesBeforeGivingUp({ file: operation, policy: operationPolicy, every: 250 })).toEqual({ tag: "LockBusy", pauses: 120 })
  }))

timed("a path that cannot be locked is tried as often as a busy lock: 50 pauses of 20 ms for the registry lock, 120 pauses of 250 ms for the operation lock", () =>
  Effect.gen(function*() {
    const file = yield* unlockableTarget
    expect(yield* pausesBeforeGivingUp({ file, policy: registryPolicy, every: 20 })).toEqual({ tag: "LockFailed", pauses: 50 })
    expect(yield* pausesBeforeGivingUp({ file, policy: operationPolicy, every: 250 })).toEqual({ tag: "LockFailed", pauses: 120 })
  }))

timed("a taker whose tries fail for another reason than a held lock gets the lock when the reason is gone", () =>
  Effect.gen(function*() {
    const time = yield* TestTime
    const fs = yield* FileSystem.FileSystem
    const file = yield* unlockableTarget
    const tries = { failed: 0 }
    const held = yield* time.intercept(during(lock(file, registryPolicy), isHeld(file)), {
      every: 20,
      between: (cycle) => {
        tries.failed = cycle
        return cycle === 3 ? Effect.orDie(fs.makeDirectory(dirname(file), { recursive: true })) : Effect.void
      }
    })
    expect({ held, failedTries: tries.failed }).toEqual({ held: true, failedTries: 3 })
  }))

timed("a release of the lock that gets no answer is given up after 10 seconds, and the scope closes", () =>
  Effect.gen(function*() {
    const time = yield* TestTime
    const file = yield* lockTarget
    const releaseThatNeverAnswers = (): Promise<void> => new Promise<void>(() => {})
    const library = spyOn(lockfile, "lock").mockImplementation(async () => releaseThatNeverAnswers)
    yield* Effect.addFinalizer(() => Effect.sync(() => library.mockRestore()))
    const started = yield* Clock.currentTimeMillis
    const result = yield* time.pace(during(lock(file, quick), Effect.succeed("the work was done")), 10_000)
    expect([result, (yield* Clock.currentTimeMillis) - started]).toEqual(["the work was done", 10_000])
  }))
