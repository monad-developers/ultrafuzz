import { closeSync, openSync, readdirSync, readlinkSync } from "node:fs"
import { Effect } from "effect"
import { type Command, type RunOutput, Subprocess, type SubprocessError } from "../../../src/subprocess"

const [name = "", directory = ""] = process.argv.slice(2)

const shown = Subprocess.use((subprocess) =>
  subprocess.run(["sh", "-c", "echo shown-out; echo shown-err >&2; exit 6"], { output: { _tag: "ParentStderr" } })
)

const left = Subprocess.use((subprocess) =>
  subprocess.detached(["sh", "-c", "sleep 2; echo done > finished; sleep 300"], { cwd: directory })
)

const inherited = Effect.gen(function*() {
  const subprocess = yield* Subprocess
  const ran = yield* subprocess.run(["sh", "-c", "echo \"$UF_INHERITED\""])
  yield* subprocess.detached(["sh", "-c", "echo \"$UF_INHERITED\" > partial; mv partial inherited"], { cwd: directory })
  return ran.stdout
})

const target = (descriptor: string): string => {
  try {
    return readlinkSync(`/proc/self/fd/${descriptor}`)
  } catch {
    return ""
  }
}

const heldFiles = (): ReadonlyArray<string> =>
  readdirSync("/proc/self/fd").map(target).filter((file) => file.startsWith(`${directory}/`))

const heldWhileOpen = (file: string): ReadonlyArray<string> => {
  const descriptor = openSync(file, "r")
  try {
    return heldFiles()
  } finally {
    closeSync(descriptor)
  }
}

const outcome = (command: Command, output: RunOutput) =>
  Subprocess.use((subprocess) => subprocess.run(command, { input: { file: `${directory}/in` }, output })).pipe(
    Effect.match({ onSuccess: (result) => result.cutoff, onFailure: (error) => error._tag })
  )

const redirectedRuns = Effect.all([
  outcome(["cat"], { _tag: "File", file: `${directory}/out` }),
  outcome(["cat"], { _tag: "BoundedFile", file: `${directory}/bounded`, limit: 1000 }),
  outcome(["cat"], { _tag: "BoundedFile", file: `${directory}/bounded`, limit: 5 }),
  outcome(["cat"], { _tag: "File", file: `${directory}/no-directory/out` }),
  outcome(["ultrafuzz-no-such-program"], { _tag: "File", file: `${directory}/out` })
], { concurrency: 1 })

const descriptors = Effect.gen(function*() {
  const seenWhileOpen = heldWhileOpen(`${directory}/in`)
  const outcomes = yield* redirectedRuns
  yield* Effect.forEach(Array.from({ length: 19 }), () => redirectedRuns, { concurrency: 1, discard: true })
  return { seenWhileOpen, outcomes, heldAfterTheRuns: heldFiles() }
})

const programs: Readonly<Record<string, Effect.Effect<unknown, SubprocessError, Subprocess>>> = { shown, left, inherited, descriptors }

const program = programs[name] ?? Effect.die(new Error(`There is no program ${name}.`))

const result = await Effect.runPromise(program.pipe(Effect.provide(Subprocess.layer)))

process.stdout.write(JSON.stringify(result))
