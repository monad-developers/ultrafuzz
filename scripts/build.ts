import { chmod, mkdir, realpath, rm } from "node:fs/promises"
import type { ProgramBuild } from "../src/build"

const OUTPUT_DIRECTORY = "dist"
const COMMAND_LINE = { entry: "src/cli.ts", lazyModulesAsOwnFiles: true }
const WORKER = { entry: "src/worker.ts", lazyModulesAsOwnFiles: false }

const WITHOUT_COMMIT: ProgramBuild = { kind: "bundle", commit: null }

const answerOfGit = (args: ReadonlyArray<string>): string | undefined => {
  try {
    const asked = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "ignore" })
    return asked.exitCode === 0 ? asked.stdout.toString() : undefined
  } catch {
    return undefined
  }
}

const buildOfThisTree = async (): Promise<ProgramBuild> => {
  const workTree = answerOfGit(["rev-parse", "--show-toplevel"])?.replace(/\n$/, "")
  if (workTree !== await realpath(".")) return WITHOUT_COMMIT
  const commit = answerOfGit(["rev-parse", "--verify", "HEAD^{commit}"])?.trim()
  const changes = answerOfGit(["status", "--porcelain", "--untracked-files=normal"])
  if (commit === undefined || changes === undefined) return WITHOUT_COMMIT
  return { kind: "bundle", commit, tree: changes === "" ? "clean" : "modified" }
}

const build = await buildOfThisTree()
await rm(OUTPUT_DIRECTORY, { recursive: true, force: true })
await mkdir(OUTPUT_DIRECTORY, { recursive: true })
for (const bundle of [COMMAND_LINE, WORKER]) {
  const result = await Bun.build({
    entrypoints: [bundle.entry],
    outdir: OUTPUT_DIRECTORY,
    target: "bun",
    external: ["modal"],
    splitting: bundle.lazyModulesAsOwnFiles,
    define: { ULTRAFUZZ_BUILD: JSON.stringify(build) }
  })
  if (!result.success) throw new Error(result.logs.join("\n"))
}
await chmod(`${OUTPUT_DIRECTORY}/cli.js`, 0o755)
