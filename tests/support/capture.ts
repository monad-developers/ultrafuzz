import { Effect } from "effect"

interface Captured {
  out: string
  err: string
}

const swap = Effect.acquireRelease(
  Effect.sync(() => {
    const original = { stdout: process.stdout.write, stderr: process.stderr.write }
    const captured: Captured = { out: "", err: "" }
    process.stdout.write = (chunk: string | Uint8Array): boolean => {
      captured.out += chunk.toString()
      return true
    }
    process.stderr.write = (chunk: string | Uint8Array): boolean => {
      captured.err += chunk.toString()
      return true
    }
    return { original, captured }
  }),
  ({ original }) =>
    Effect.sync(() => {
      process.stdout.write = original.stdout
      process.stderr.write = original.stderr
    })
)

export const processOutput = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.gen(function*() {
    const { captured } = yield* swap
    const value = yield* body
    return { value, out: captured.out, err: captured.err }
  }))
