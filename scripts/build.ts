import { chmod, mkdir, rm } from "node:fs/promises"

const OUTPUT_DIRECTORY = "dist"
const COMMAND_LINE = { entry: "src/cli.ts", lazyModulesAsOwnFiles: true }
const WORKER = { entry: "src/worker.ts", lazyModulesAsOwnFiles: false }

await rm(OUTPUT_DIRECTORY, { recursive: true, force: true })
await mkdir(OUTPUT_DIRECTORY, { recursive: true })
for (const bundle of [COMMAND_LINE, WORKER]) {
  const result = await Bun.build({
    entrypoints: [bundle.entry],
    outdir: OUTPUT_DIRECTORY,
    target: "bun",
    external: ["modal"],
    splitting: bundle.lazyModulesAsOwnFiles
  })
  if (!result.success) throw new Error(result.logs.join("\n"))
}
await chmod(`${OUTPUT_DIRECTORY}/cli.js`, 0o755)
