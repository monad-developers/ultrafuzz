import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join } from "node:path"
import { Effect, FileSystem, Sink } from "effect"
import { create as createArchive } from "tar"
import { unpackDockerCopy } from "../src/docker-archive"
import { listing } from "./support/docker"
import * as it from "./support/effect"

const live = it.liveLayer(BunFileSystem.layer)

const temporaryDirectory = Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-docker-archive-test-" }))

live("an archive that the tar library wrote is unpacked with its files, and a link in it is left out and named", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const source = join(home, "source/outputs/raw")
    const destination = join(home, "out")
    yield* fs.makeDirectory(source, { recursive: true })
    yield* fs.writeFileString(join(source, "report.md"), "real", { mode: 0o600 })
    yield* fs.writeFileString(join(home, "secret.txt"), "outside")
    yield* fs.symlink("../../../secret.txt", join(source, "leak.txt"))
    createArchive({ file: join(home, "outputs.tar"), cwd: join(home, "source"), sync: true }, ["outputs"])
    const omitted = yield* unpackDockerCopy({ archive: join(home, "outputs.tar"), destination, copied: { _tag: "Directory", name: "outputs" } })
    expect(omitted).toEqual([{ path: "raw/leak.txt", reason: "symbolic link excluded; the original stays in the Docker volume" }])
    expect(yield* listing(destination)).toEqual(["raw/", "raw/report.md"])
  }))

live("a second name of a hard-linked file whose copy ends with a defect is left out, as a copy that fails: the other outputs are unpacked", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    yield* fs.makeDirectory(join(home, "outputs/raw"), { recursive: true })
    yield* fs.writeFileString(join(home, "outputs/raw/a-first-name.md"), "# Report\n")
    yield* fs.link(join(home, "outputs/raw/a-first-name.md"), join(home, "outputs/raw/b-second-name.md"))
    yield* fs.link(join(home, "outputs/raw/a-first-name.md"), join(home, "outputs/raw/c-third-name.md"))
    const archive = join(home, "outputs.tar")
    const inArchiveOrder = ["outputs", "outputs/raw", "outputs/raw/a-first-name.md", "outputs/raw/b-second-name.md", "outputs/raw/c-third-name.md"]
    createArchive({ cwd: home, file: archive, sync: true, noDirRecurse: true }, inArchiveOrder)
    const destination = join(home, "collected")
    const copyThatEndsWithADefect = join(destination, "raw/b-second-name.md")
    const files: FileSystem.FileSystem = {
      ...fs,
      sink: (path, options) =>
        path === copyThatEndsWithADefect
          ? Sink.unwrap(Effect.as(Effect.addFinalizer(() => Effect.die(new Error("EIO: i/o error, close"))), fs.sink(path, options)))
          : fs.sink(path, options)
    }
    const omitted = yield* Effect.provideService(unpackDockerCopy({ archive, destination, copied: { _tag: "Directory", name: "outputs" } }), FileSystem.FileSystem, files)
    expect(omitted).toEqual([{ path: "raw/b-second-name.md", reason: "hard link excluded; the original stays in the Docker volume" }])
    expect(yield* fs.readFileString(join(destination, "raw/a-first-name.md"))).toBe("# Report\n")
    expect(yield* fs.readFileString(join(destination, "raw/c-third-name.md"))).toBe("# Report\n")
  }))
