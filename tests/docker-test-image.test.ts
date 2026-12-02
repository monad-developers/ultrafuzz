import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join } from "node:path"
import { Effect, FileSystem } from "effect"
import { create as createArchive } from "tar"
import * as it from "./support/effect"
import { stagedJob, workerOn } from "./support/worker"

const live = it.liveLayer(BunFileSystem.layer)

live("the fake harness of the image of the Docker integration test gives the worker a session, a report and a link to drop", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const dockerfile = yield* fs.readFileString(join(import.meta.dir, "fixtures/docker/Dockerfile"))
    const script = /^COPY <<'EOF' \/usr\/local\/bin\/opencode\n([\s\S]*?)\nEOF$/m.exec(dockerfile)?.[1] ?? ""
    expect(script).toStartWith("#!/bin/sh\n")
    const { root, job } = yield* stagedJob()
    const bin = join(root, "bin")
    const source = join(root, "source")
    yield* fs.makeDirectory(bin)
    yield* fs.makeDirectory(source)
    yield* fs.writeFileString(join(source, "Vault.sol"), "contract Vault {}\n")
    createArchive({ gzip: true, cwd: source, file: join(root, "source.tar.gz"), sync: true }, ["Vault.sol"])
    yield* fs.writeFileString(join(bin, "opencode"), `${script}\n`, { mode: 0o755 })
    yield* fs.writeFileString(join(bin, "sync"), "#!/bin/sh\n", { mode: 0o755 })
    yield* fs.writeFileString(join(root, "job.json"), JSON.stringify(job))
    const ended = yield* workerOn({ root, bin })
    expect(ended).toMatchObject({ state: "finished", status: "succeeded", end: "completed", exit_code: 0, session_id: "ses_dockertest", continuation: null })
    expect(ended.harness.version).toBe("0.0.0-test")
    const report = yield* fs.readFileString(join(job.output_dir, "raw/report.md"))
    expect(report).toContain("Solidity files: 1")
    expect(report).toContain("Vault.sol")
    expect(yield* fs.readLink(join(job.output_dir, "raw/outside-link"))).toBe("/etc/hostname")
    expect(yield* fs.exists(join(root, "complete.json"))).toBe(true)
  }))
