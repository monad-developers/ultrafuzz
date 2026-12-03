import { relative, resolve } from "node:path"
import { Schema } from "effect"

const Report = Schema.fromJsonString(Schema.Struct({
  diagnostics: Schema.Array(Schema.Struct({
    file: Schema.String,
    line: Schema.Number,
    column: Schema.Number,
    severity: Schema.String,
    name: Schema.String,
    message: Schema.String
  })),
  summary: Schema.Struct({ filesChecked: Schema.Number, totalFiles: Schema.Number })
}))

const Accepted = Schema.Struct({ file: Schema.String, rule: Schema.String })

const Manifest = Schema.fromJsonString(Schema.Struct({
  effectDiagnosticsBaseline: Schema.optionalKey(Schema.Array(Accepted))
}))

const root = process.cwd()

const run = Bun.spawnSync({
  cmd: [
    process.execPath,
    "node_modules/@effect/language-service/cli.js",
    "diagnostics",
    "--project",
    "tsconfig.json",
    "--format",
    "json"
  ],
  cwd: root,
  stdout: "pipe",
  stderr: "inherit"
})
const report = Schema.decodeUnknownSync(Report)(run.stdout.toString())
const manifest = Schema.decodeUnknownSync(Manifest)(await Bun.file(resolve(root, "package.json")).text())

const found = report.diagnostics
  .filter((entry) => entry.severity === "error" || entry.severity === "warning")
  .map((entry) => ({ ...entry, file: relative(root, entry.file) }))

const unused: Array<typeof Accepted.Type> = [...(manifest.effectDiagnosticsBaseline ?? [])]
const problems = found.filter((entry) => {
  const match = unused.findIndex((item) => item.file === entry.file && item.rule === entry.name)
  if (match === -1) return true
  unused.splice(match, 1)
  return false
})

for (const entry of problems) {
  process.stderr.write(`${entry.file}:${entry.line}:${entry.column} ${entry.severity} effect(${entry.name}) ${entry.message}\n`)
}
for (const item of unused) {
  process.stderr.write(`${item.file} effect(${item.rule}) is in effectDiagnosticsBaseline of package.json, but the diagnostic is gone: remove the entry\n`)
}
const { filesChecked, totalFiles } = report.summary
const unchecked = filesChecked !== totalFiles || totalFiles === 0
if (unchecked) {
  process.stderr.write(`effect diagnostics checked ${filesChecked} of ${totalFiles} files: the plugin entry in tsconfig.json does not reach all of them\n`)
}
process.stderr.write(`effect diagnostics: ${filesChecked} files, ${problems.length} problems\n`)
process.exitCode = problems.length > 0 || unused.length > 0 || unchecked ? 1 : 0
