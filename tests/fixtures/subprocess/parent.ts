import { Effect } from "effect"
import { Subprocess, type SubprocessError } from "../../../src/subprocess"

const [name = "", directory = ""] = process.argv.slice(2)

const shown = Subprocess.use((subprocess) =>
  subprocess.run(["sh", "-c", "echo shown-out; echo shown-err >&2; exit 6"], { output: { _tag: "ParentStderr" } })
)

const left = Subprocess.use((subprocess) =>
  subprocess.detached(["sh", "-c", "sleep 2; echo done > finished; sleep 300"], { cwd: directory })
)

const programs: Readonly<Record<string, Effect.Effect<unknown, SubprocessError, Subprocess>>> = { shown, left }

const program = programs[name] ?? Effect.die(new Error(`There is no program ${name}.`))

const result = await Effect.runPromise(program.pipe(Effect.provide(Subprocess.layer)))

process.stdout.write(JSON.stringify(result))
