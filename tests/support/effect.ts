import { afterAll, onTestFinished, test } from "bun:test"
import { Cause, Effect, Exit, Fiber, Layer, ManagedRuntime, type Scope } from "effect"
import { TestConsole } from "effect/testing"
import * as TestTime from "./time"

export const TestEnv = Layer.mergeAll(TestTime.layer, TestConsole.layer)

export const unwrap = <A, E>(exit: Exit.Exit<A, E>): A => {
  if (Exit.isSuccess(exit)) return exit.value
  const error = Cause.squash(exit.cause)
  if (exit.cause.reasons.length === 1 && error instanceof Error) throw error
  throw new Error(Cause.pretty(exit.cause))
}

const neverSettles = <A>(): Promise<A> => new Promise<A>(() => {})

export const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>): Promise<A> => {
  const fiber = Effect.runFork(Effect.scoped(effect))
  let abandoned = false
  onTestFinished(() => {
    abandoned = true
    const asleep = TestTime.parked()
    if (fiber.pollUnsafe() === undefined && asleep.length > 0) {
      console.error(`The test ended with fibers asleep for ${asleep.join(", ")} ms. Nothing advanced the clock: use TestTime.pace, intercept or advance.`)
    }
    return Effect.runPromise(Fiber.interrupt(fiber))
  })
  return Effect.runPromise(Fiber.await(fiber)).then((exit) => abandoned ? neverSettles<A>() : unwrap(exit))
}

type Provide<R, LE = never> = <A, E>(effect: Effect.Effect<A, E, R | Scope.Scope>) => Effect.Effect<A, E | LE, Scope.Scope>

const tester = <R, LE = never>(provide: Provide<R, LE>) => {
  const register = (define: (name: string, fn: () => Promise<unknown>, timeout?: number) => unknown) =>
    <A, E>(name: string, body: () => Effect.Effect<A, E, R | Scope.Scope>, timeout?: number) => {
      define(name, () => run(provide(Effect.suspend(body))), timeout)
    }
  return Object.assign(register(test), { only: register(test.only), skip: register(test.skip), todo: register(test.todo) })
}

type Env = Layer.Success<typeof TestEnv>

export const effect = tester<Env>(Effect.provide(TestEnv))

export const live = tester<never>((self) => self)

export const liveLayer = <R, LE>(services: Layer.Layer<R, LE>) => tester<R, LE>((self) => Effect.provide(self, services))

export const layer = <R, LE>(services: Layer.Layer<R, LE>) =>
  tester<R | Env, LE>((self) => Effect.provide(self, Layer.provideMerge(services, TestEnv)))

export const sharedLayer = <R, LE>(services: Layer.Layer<R, LE>) => {
  const runtime = ManagedRuntime.make(Layer.provideMerge(services, TestEnv))
  afterAll(() => runtime.dispose())
  return tester<R | Env, LE>((self) => Effect.flatMap(runtime.contextEffect, (context) => Effect.provide(self, context)))
}

const text = (lines: ReadonlyArray<unknown>): string => lines.map((line) => `${String(line)}\n`).join("")

export const printed = Effect.gen(function*() {
  return { out: text(yield* TestConsole.logLines), err: text(yield* TestConsole.errorLines) }
})
