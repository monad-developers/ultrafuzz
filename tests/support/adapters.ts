import { Effect } from "effect"

export type Promised<S> = {
  [K in keyof S]: S[K] extends (...args: infer P) => Effect.Effect<infer A, infer _E, infer _R> ? (...args: P) => Promise<A>
    : S[K] extends Effect.Effect<infer A, infer _E, infer _R> ? () => Promise<A>
    : S[K]
}

export type Asynchronous<S> = {
  [K in keyof S]: S[K] extends (...args: infer P) => Effect.Effect<infer A, infer _E, infer _R> ? (...args: P) => Promise<A> | A : never
}

type Failure<S> = { [K in keyof S]: S[K] extends (...args: never) => Effect.Effect<infer _A, infer E, infer _R> ? E : never }[keyof S]

type Runnable = Effect.Effect<unknown, unknown>

const isRunnable = (value: unknown): value is Runnable => Effect.isEffect(value)

const isCallable = (value: unknown): value is (...args: ReadonlyArray<unknown>) => unknown => typeof value === "function"

export function promised<S extends object>(service: S, run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>): Promised<S>
export function promised(service: object, run: (effect: Runnable) => Promise<unknown>): object {
  return new Proxy(service, {
    get: (target, key) => {
      const member: unknown = Reflect.get(target, key)
      if (isRunnable(member)) return () => run(member)
      if (!isCallable(member)) return member
      return (...args: ReadonlyArray<unknown>) => {
        const result = Reflect.apply(member, target, args)
        return isRunnable(result) ? run(result) : result
      }
    }
  })
}

export function effectful<S extends object>(fake: Asynchronous<S>, fail: (cause: unknown) => Failure<S>): S
export function effectful<F>(fake: object, fail: (cause: unknown) => F): object {
  return new Proxy({}, {
    get: (_, key) => (...args: ReadonlyArray<unknown>) =>
      Effect.tryPromise({
        try: async () => {
          const member: unknown = Reflect.get(fake, key)
          if (!isCallable(member)) throw new TypeError(`The fake has no method ${String(key)}.`)
          return Reflect.apply(member, fake, args)
        },
        catch: fail
      })
  })
}
