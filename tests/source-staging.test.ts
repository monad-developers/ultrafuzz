import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join } from "node:path"
import { Effect, Fiber, FileSystem, Layer } from "effect"
import { SourceStaging } from "../src/engine"
import { Git } from "../src/git"
import { sourceStagingLayer, stagingOperations } from "../src/source"
import { KillGrace, Subprocess } from "../src/subprocess"
import * as it from "./support/effect"
import { fakeTool, isAlive } from "./support/host-tools"

const hostTools = Layer.mergeAll(Layer.provide(Git.layer, Subprocess.layer), Subprocess.layer, BunFileSystem.layer)

const live = it.liveLayer(Layer.provideMerge(sourceStagingLayer, hostTools))

const fixtureGit = Effect.fn("fixtureGit")(function*(args: ReadonlyArray<string>, cwd: string) {
  const subprocess = yield* Subprocess
  const result = yield* subprocess.run(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", ...args], { cwd })
  if (result.ending._tag !== "Exited" || result.ending.code !== 0) return yield* Effect.die(new Error(result.stderr))
  return result.stdout.trim()
})

const repositoryWith = Effect.fn("repositoryWith")(function*(files: Readonly<Record<string, string>>) {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-source-staging-test-" })
  const repository = join(root, "repository")
  yield* fs.makeDirectory(repository)
  yield* fixtureGit(["init", "--initial-branch=main"], repository)
  for (const [path, text] of Object.entries(files)) yield* fs.writeFileString(join(repository, path), text)
  yield* fixtureGit(["add", "-f", "."], repository)
  yield* fixtureGit(["commit", "-m", "Fixture"], repository)
  return { root, repository, commit: yield* fixtureGit(["rev-parse", "HEAD"], repository) }
})

const sorted = (names: ReadonlyArray<string>): ReadonlyArray<string> => [...names].sort()

live("a snapshot leaves the archive and the workspace, and a later snapshot of another commit replaces both", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staging = yield* stagingOperations
    const { root, repository, commit } = yield* repositoryWith({ "contract.sol": "contract A {}\n", "old.sol": "contract Old {}\n" })
    const destination = join(root, "source")
    const first = yield* staging.prepareSource({ repository, revision: undefined, destination })
    expect(first).toEqual({ archive: join(destination, "source.tar.gz"), commit, excluded: [] })
    yield* fs.remove(join(repository, "old.sol"))
    yield* fs.writeFileString(join(repository, "contract.sol"), "contract B {}\n")
    yield* fixtureGit(["commit", "-a", "-m", "Second"], repository)
    const firstArchive = yield* fs.readFile(first.archive)
    const second = yield* staging.prepareSource({ repository, revision: undefined, destination })
    expect(second.commit).toBe(yield* fixtureGit(["rev-parse", "HEAD"], repository))
    expect(sorted(yield* fs.readDirectory(destination))).toEqual(["source.tar.gz", "workspace"])
    expect(yield* fs.readDirectory(join(destination, "workspace"))).toEqual(["contract.sol"])
    expect(yield* fs.readFileString(join(destination, "workspace/contract.sol"))).toBe("contract B {}\n")
    expect(Buffer.from(yield* fs.readFile(second.archive)).equals(Buffer.from(firstArchive))).toBe(false)
  }))

live("a dependency is a checkout of the commit with the rules of a host directory, and it has no archive", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staging = yield* stagingOperations
    const { root, repository, commit } = yield* repositoryWith({ "contract.sol": "contract A {}\n", ".env": "RPC_URL=http://localhost:8545\n" })
    const destination = join(root, "dependency-0")
    expect(yield* staging.prepareDependency({ repository, revision: undefined, destination })).toEqual({ commit, checkout: join(destination, "workspace") })
    expect(yield* fs.readDirectory(destination)).toEqual(["workspace"])
    expect(yield* fs.readDirectory(join(destination, "workspace"))).toEqual(["contract.sol"])
    yield* fs.writeFileString(join(repository, "contract.sol"), "contract B {}\n")
    yield* fixtureGit(["commit", "-a", "-m", "Second"], repository)
    yield* staging.prepareDependency({ repository, revision: undefined, destination })
    expect(yield* fs.readFileString(join(destination, "workspace/contract.sol"))).toBe("contract B {}\n")
    expect(yield* fs.readDirectory(destination)).toEqual(["workspace"])
  }))

live("two snapshots of one commit give the same archive, byte for byte", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staging = yield* stagingOperations
    const { root, repository } = yield* repositoryWith({ "b.sol": "contract B {}\n", "a.sol": "contract A {}\n", "run.sh": "#!/bin/sh\n" })
    const one = yield* staging.prepareSource({ repository, revision: undefined, destination: join(root, "one") })
    yield* Effect.sleep("1100 millis")
    const two = yield* staging.prepareSource({ repository, revision: undefined, destination: join(root, "two") })
    expect(Buffer.from(yield* fs.readFile(one.archive)).equals(Buffer.from(yield* fs.readFile(two.archive)))).toBe(true)
  }))

live("a snapshot that is refused leaves no temporary directory, and the earlier archive and workspace stay", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staging = yield* stagingOperations
    const { root, repository } = yield* repositoryWith({ "contract.sol": "contract A {}\n" })
    const destination = join(root, "source")
    const first = yield* staging.prepareSource({ repository, revision: undefined, destination })
    const archive = yield* fs.readFile(first.archive)
    yield* fs.symlink("../outside", join(repository, "leaves"))
    yield* fixtureGit(["add", "."], repository)
    yield* fixtureGit(["commit", "-m", "A link that leaves the tree"], repository)
    const refused = yield* Effect.flip(staging.prepareSource({ repository, revision: undefined, destination }))
    expect([refused._tag, refused.message]).toEqual(["SourceRefused", "Input symlink leaves escapes its tree, loops, or points into excluded metadata"])
    expect(sorted(yield* fs.readDirectory(destination))).toEqual(["source.tar.gz", "workspace"])
    expect(Buffer.from(yield* fs.readFile(first.archive)).equals(Buffer.from(archive))).toBe(true)
    expect(yield* fs.readDirectory(join(destination, "workspace"))).toEqual(["contract.sol"])
  }))

live("staged inputs replace what an earlier staging left at the destination", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staging = yield* stagingOperations
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-source-staging-test-" })
    const destination = join(root, "staging/reference")
    yield* fs.writeFileString(join(root, "notes.md"), "notes\n")
    yield* fs.writeFileString(join(root, "other.md"), "other\n")
    yield* staging.stageInputs({ inputs: [{ name: "notes", path: join(root, "notes.md") }], destination })
    const records = yield* staging.stageInputs({ inputs: [{ name: "other", path: join(root, "other.md") }], destination })
    expect(records.map((record) => [record.name, record.path])).toEqual([["other", "/run-data/reference/other"]])
    expect(yield* fs.readDirectory(destination)).toEqual(["other"])
    expect(yield* fs.readDirectory(join(root, "staging"))).toEqual(["reference"])
  }))

live("the engine gets each failure of the staging as SourceStagingFailed with the sentence of its cause", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const sources = yield* SourceStaging
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-source-staging-test-" })
    const told = <A>(staging: Effect.Effect<A, { readonly _tag: string; readonly message: string }>) =>
      Effect.match(staging, { onSuccess: () => "no failure", onFailure: (failure) => `${failure._tag}: ${failure.message}` })
    expect(yield* told(sources.snapshot({ repository: "-option", revision: undefined, destination: join(root, "a") }))).toBe(
      "SourceStagingFailed: Invalid source repository"
    )
    expect(yield* told(sources.dependency({ repository: join(root, "no-repository"), revision: "--upload-pack=x", destination: join(root, "b") }))).toBe(
      "SourceStagingFailed: Invalid repository revision"
    )
    expect(yield* told(sources.stageInputs([{ name: "gone", path: join(root, "gone") }], join(root, "reference")))).toBe(
      `SourceStagingFailed: ENOENT: no such file or directory, lstat '${join(root, "gone")}'`
    )
    expect(yield* told(sources.snapshot({ repository: join(root, "no-repository"), revision: undefined, destination: join(root, "c") }))).toStartWith(
      "SourceStagingFailed: Git clone failed: fatal: repository"
    )
  }))

live("an interrupted snapshot ends its git and removes its temporary directory", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staging = yield* stagingOperations
    const fake = yield* fakeTool({ name: "git" })
    yield* fake.behaves(`echo $$ > "$home/pid"; exec sleep 300`)
    const destination = join(fake.directory, "source")
    const fiber = yield* Effect.forkChild(staging.prepareSource({ repository: "owner/name", revision: undefined, destination }))
    const pid = Number(yield* fake.appears("pid"))
    expect([isAlive(pid), (yield* fs.readDirectory(destination)).length]).toEqual([true, 1])
    yield* Fiber.interrupt(fiber)
    expect([isAlive(pid), yield* fs.readDirectory(destination)]).toEqual([false, []])
    expect((yield* fake.calls).map((call) => call.args.slice(-5, -1))).toEqual([["clone", "--recursive", "--", "https://github.com/owner/name.git"]])
  }).pipe(Effect.provideService(KillGrace, "2 seconds")))
