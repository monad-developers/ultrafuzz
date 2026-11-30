import { setSystemTime } from "bun:test"
import { Clock, Context, Duration, Effect, Fiber, Latch, Layer } from "effect"
import { TestClock } from "effect/testing"

type Between = (cycle: number, ms: number) => Effect.Effect<unknown>

interface Intercepted {
  readonly every: number
  readonly between: Between
}

interface Sleeper {
  readonly ms: number
  readonly latch: Latch.Latch
}

interface Driven {
  readonly every: number
  readonly end: (cycle: number, reached: ReadonlyArray<Sleeper>) => Effect.Effect<unknown>
}

export class TestTime extends Context.Service<TestTime, {
  readonly asleep: (ms: number) => Effect.Effect<void>
  readonly advance: (duration: Duration.Input) => Effect.Effect<void>
  readonly pace: <A, E, R>(program: Effect.Effect<A, E, R>, ms: number) => Effect.Effect<A, E, R>
  readonly intercept: <A, E, R>(program: Effect.Effect<A, E, R>, pauses: Intercepted) => Effect.Effect<A, E, R>
}>()("ultrafuzz/tests/TestTime") {}

const systemMillis = (): number => Date.now()

const systemNanos = (): bigint => BigInt(systemMillis()) * 1_000_000n

const moveSystemTime = (passed: number): void => {
  setSystemTime(new Date(systemMillis() + passed))
}

const freezeSystemTime = (): void => {
  setSystemTime(new Date())
}

const clocks = new Set<Set<Sleeper>>()

export const parked = (): ReadonlyArray<number> => [...clocks].flatMap((sleepers) => [...sleepers].map((sleeper) => sleeper.ms))

const make = Effect.gen(function*() {
  const queue = yield* TestClock.testClockWith(Effect.succeed)
  const sleepers = new Set<Sleeper>()
  const waiters = new Set<() => void>()
  let seen = queue.currentTimeMillisUnsafe()
  const follow = Effect.sync(() => {
    const passed = queue.currentTimeMillisUnsafe() - seen
    seen += passed
    if (passed > 0) moveSystemTime(passed)
  })
  const clock: TestClock.TestClock = {
    ...queue,
    currentTimeMillisUnsafe: systemMillis,
    currentTimeMillis: Effect.sync(systemMillis),
    currentTimeNanosUnsafe: systemNanos,
    currentTimeNanos: Effect.sync(systemNanos),
    sleep: (duration) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const sleeper: Sleeper = { ms: Duration.toMillis(duration), latch: Latch.makeUnsafe() }
          sleepers.add(sleeper)
          for (const check of [...waiters]) check()
          return sleeper
        }),
        (sleeper) => Effect.raceFirst(Effect.andThen(queue.sleep(duration), follow), sleeper.latch.await),
        (sleeper) => Effect.sync(() => sleepers.delete(sleeper))
      ),
    adjust: (duration) => Effect.andThen(queue.adjust(duration), follow),
    setTime: (timestamp) => Effect.andThen(queue.setTime(timestamp), follow)
  }
  yield* queue.adjust(0)
  freezeSystemTime()
  clocks.add(sleepers)
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      clocks.delete(sleepers)
      setSystemTime()
    })
  )
  const pending = (ms: number): ReadonlyArray<Sleeper> => [...sleepers].filter((sleeper) => sleeper.ms === ms)
  const asleep = (ms: number) =>
    Effect.callback<void>((resume) => {
      const check = (): void => {
        if (pending(ms).length === 0) return
        waiters.delete(check)
        resume(Effect.void)
      }
      waiters.add(check)
      check()
      return Effect.sync(() => waiters.delete(check))
    })
  const take = (ms: number): ReadonlyArray<Sleeper> => {
    const reached = pending(ms)
    for (const sleeper of reached) sleepers.delete(sleeper)
    return reached
  }
  const wake = (reached: ReadonlyArray<Sleeper>) =>
    Effect.sync(() => {
      for (const sleeper of reached) sleeper.latch.openUnsafe()
    })
  const drive = Effect.fn("TestTime.drive")(function*<A, E, R>(program: Effect.Effect<A, E, R>, { every, end }: Driven) {
    const fiber = yield* Effect.forkChild(program)
    for (let cycle = 1;; cycle++) {
      const state = yield* Effect.raceFirst(
        Effect.as(Fiber.await(fiber), "done" as const),
        Effect.as(asleep(every), "asleep" as const)
      )
      if (state === "done") return yield* Fiber.join(fiber)
      yield* end(cycle, take(every))
    }
  })
  return Context.make(Clock.Clock, clock).pipe(
    Context.add(TestTime, TestTime.of({
      asleep,
      advance: clock.adjust,
      pace: (program, ms) => drive(program, { every: ms, end: () => clock.adjust(ms) }),
      intercept: (program, { every, between }) =>
        drive(program, { every, end: (cycle, reached) => Effect.andThen(between(cycle, every), wake(reached)) })
    }))
  )
})

export const layer = Layer.effectContext(make).pipe(Layer.provideMerge(TestClock.layer()))
