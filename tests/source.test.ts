import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { createHash } from "node:crypto"
import { basename, dirname, join } from "node:path"
import { Deferred, Effect, Exit, Fiber, FileSystem, Layer, PlatformError } from "effect"
import { extractSync, listSync } from "tar"
import { Git } from "../src/git"
import { stagingOperations } from "../src/source"
import { environmentOfThisProcessWith, KillGrace, Subprocess } from "../src/subprocess"
import * as it from "./support/effect"
import { fakeTool, isAlive, withEnvironment } from "./support/host-tools"
import { listedLastNameFirst } from "./support/listing"
import { temporaryDirectory } from "./support/workspace"

const hostTools = Layer.mergeAll(Layer.provide(Git.layer, Subprocess.layer), Subprocess.layer, BunFileSystem.layer)

const live = it.liveLayer(hostTools)

const REAL_GIT = Bun.which("git") ?? "git"

const LFS_OF_THE_HOST_LEAVES_POINTERS = { GIT_LFS_SKIP_SMUDGE: "1" } as const

const fixtureGit = Effect.fn("fixtureGit")(function*(args: ReadonlyArray<string>, cwd: string) {
  const subprocess = yield* Subprocess
  const identity = ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "-c", "protocol.file.allow=always"]
  const result = yield* subprocess.run([REAL_GIT, ...identity, ...args], { cwd, env: environmentOfThisProcessWith(LFS_OF_THE_HOST_LEAVES_POINTERS) })
  if (result.ending._tag !== "Exited" || result.ending.code !== 0) return yield* Effect.die(new Error(result.stderr))
  return result.stdout.trim()
})

interface Tree {
  readonly files?: Readonly<Record<string, string>>
  readonly links?: Readonly<Record<string, string>>
}

const written = Effect.fn("written")(function*(directory: string, tree: Tree) {
  const fs = yield* FileSystem.FileSystem
  for (const [path, text] of Object.entries(tree.files ?? {})) {
    yield* fs.makeDirectory(dirname(join(directory, path)), { recursive: true })
    yield* fs.writeFileString(join(directory, path), text)
  }
  for (const [path, target] of Object.entries(tree.links ?? {})) {
    yield* fs.makeDirectory(dirname(join(directory, path)), { recursive: true })
    yield* fs.symlink(target, join(directory, path))
  }
})

const committed = Effect.fn("committed")(function*(repository: string, tree: Tree = {}) {
  yield* written(repository, tree)
  yield* fixtureGit(["add", "-f", "."], repository)
  yield* fixtureGit(["commit", "-m", "Fixture"], repository)
  return yield* fixtureGit(["rev-parse", "HEAD"], repository)
})

const repositoryIn = Effect.fn("repositoryIn")(function*(root: string, name: string) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(join(root, name))
  yield* fixtureGit(["init", "--initial-branch=main"], join(root, name))
  return join(root, name)
})

const repositoryOf = Effect.fn("repositoryOf")(function*(tree: Tree) {
  const root = yield* temporaryDirectory
  const repository = yield* repositoryIn(root, "repository")
  return { root, repository, commit: yield* committed(repository, tree) }
})

const repositoryWith = (files: Readonly<Record<string, string>>) => repositoryOf({ files })

const entriesOf = (archive: string): ReadonlyArray<string> => {
  const names: Array<string> = []
  listSync({ file: archive, onEntry: (entry) => names.push(entry.path) })
  return names
}

const unpacked = Effect.fn("unpacked")(function*(archive: string) {
  const directory = yield* temporaryDirectory
  extractSync({ cwd: directory, file: archive })
  return directory
})

const refusalOf = <A, R>(staged: Effect.Effect<A, { readonly message: string }, R>) => Effect.map(Effect.flip(staged), (failure) => failure.message)

const ESCAPES = "escapes its tree, loops, or points into excluded metadata"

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

live("the archive of a snapshot names the entries of one directory together and in the order of their names, and what a directory holds after the directory", () =>
  Effect.gen(function*() {
    const staging = yield* stagingOperations
    const { root, repository } = yield* repositoryWith({
      "lib/z.sol": "contract Z {}\n",
      "a.sol": "contract A {}\n",
      "lib/math/Sum.sol": "library Sum {}\n",
      "Token.sol": "contract Token {}\n",
      "lib/Base.sol": "contract Base {}\n"
    })
    const snapshot = yield* staging.prepareSource({ repository, revision: undefined, destination: join(root, "prepared") })
    expect(entriesOf(snapshot.archive)).toEqual(["./", "./Token.sol", "./a.sol", "./lib/", "./lib/Base.sol", "./lib/math/", "./lib/z.sol", "./lib/math/Sum.sol"])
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

const fileSystemThatHoldsTheRenameTo = Effect.fn("fileSystemThatHoldsTheRenameTo")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  const reached = yield* Deferred.make<void>()
  const released = yield* Deferred.make<void>()
  const files: FileSystem.FileSystem = {
    ...fs,
    rename: (from, to) =>
      to === path ? Effect.andThen(Deferred.succeed(reached, undefined), Effect.andThen(Deferred.await(released), fs.rename(from, to))) : fs.rename(from, to)
  }
  return { files, reached: Deferred.await(reached), release: Deferred.succeed(released, undefined) }
})

const askedToStopWhileTheRenameIsHeld = Effect.fn("askedToStopWhileTheRenameIsHeld")(function*<A, E, R>(
  work: Effect.Effect<A, E, R>,
  held: { readonly reached: Effect.Effect<void>; readonly release: Effect.Effect<boolean> }
) {
  const fiber = yield* Effect.forkChild(work)
  yield* held.reached
  const interruption = yield* Effect.forkChild(Fiber.interrupt(fiber))
  yield* Effect.sleep("50 millis")
  const stillWorks = fiber.pollUnsafe() === undefined
  yield* held.release
  yield* Fiber.join(interruption)
  return { stillWorks, wasInterrupted: Exit.hasInterrupts(yield* Fiber.await(fiber)) }
})

live("a snapshot that was asked to stop between its two renames still moves the archive, so the workspace and the archive are of one commit", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { root, repository } = yield* repositoryWith({ "contract.sol": "contract A {}\n" })
    const destination = join(root, "source")
    const held = yield* fileSystemThatHoldsTheRenameTo(join(destination, "source.tar.gz"))
    const staging = yield* Effect.provideService(stagingOperations, FileSystem.FileSystem, held.files)
    const stopped = yield* askedToStopWhileTheRenameIsHeld(staging.prepareSource({ repository, revision: undefined, destination }), held)
    expect(stopped).toEqual({ stillWorks: true, wasInterrupted: true })
    expect(sorted(yield* fs.readDirectory(destination))).toEqual(["source.tar.gz", "workspace"])
  }))

live("a staging of inputs that was asked to stop after it removed the earlier inputs still puts the new ones in their place", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const root = yield* temporaryDirectory
    const destination = join(root, "staging/reference")
    yield* fs.writeFileString(join(root, "notes.md"), "notes\n")
    yield* fs.writeFileString(join(root, "other.md"), "other\n")
    const held = yield* fileSystemThatHoldsTheRenameTo(destination)
    const staging = yield* Effect.provideService(stagingOperations, FileSystem.FileSystem, held.files)
    yield* (yield* stagingOperations).stageInputs({ inputs: [{ name: "notes", path: join(root, "notes.md") }], destination })
    const stopped = yield* askedToStopWhileTheRenameIsHeld(staging.stageInputs({ inputs: [{ name: "other", path: join(root, "other.md") }], destination }), held)
    expect(stopped).toEqual({ stillWorks: true, wasInterrupted: true })
    expect([yield* fs.readDirectory(destination), yield* fs.readDirectory(join(root, "staging"))]).toEqual([["other"], ["reference"]])
  }))

const filesThatKeepTemporaryClones = Effect.map(FileSystem.FileSystem, (fs): FileSystem.FileSystem => ({
  ...fs,
  remove: (path, options) =>
    basename(path).startsWith(".ultrafuzz-source-")
      ? Effect.fail(PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "remove",
        pathOrDescriptor: path,
        cause: Object.assign(new Error(`EACCES: permission denied, rm '${path}'`), { code: "EACCES" })
      }))
      : fs.remove(path, options)
}))

live("a temporary clone that cannot be removed replaces neither the snapshot nor the refusal of one: the clone stays beside the result", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staging = yield* Effect.provideService(stagingOperations, FileSystem.FileSystem, yield* filesThatKeepTemporaryClones)
    const { root, repository, commit } = yield* repositoryWith({ "contract.sol": "contract A {}\n" })
    const destination = join(root, "source")
    const left = Effect.map(fs.readDirectory(destination), (names) => sorted(names.map((name) => name.startsWith(".ultrafuzz-source-") ? "a temporary clone" : name)))
    expect(yield* staging.prepareSource({ repository, revision: undefined, destination })).toEqual({ archive: join(destination, "source.tar.gz"), commit, excluded: [] })
    expect(yield* left).toEqual(["a temporary clone", "source.tar.gz", "workspace"])
    yield* fs.symlink("../outside", join(repository, "leaves"))
    yield* fixtureGit(["add", "."], repository)
    yield* fixtureGit(["commit", "-m", "A link that leaves the tree"], repository)
    const refused = yield* Effect.flip(staging.prepareSource({ repository, revision: undefined, destination }))
    expect([refused._tag, refused.message]).toEqual(["SourceRefused", "Input symlink leaves escapes its tree, loops, or points into excluded metadata"])
    expect(yield* left).toEqual(["a temporary clone", "a temporary clone", "source.tar.gz", "workspace"])
  }))

const withUmask = (mask: number) =>
  Effect.acquireRelease(
    Effect.sync(() => process.umask(mask)),
    (before) => Effect.sync(() => process.umask(before))
  )

const modeOf = Effect.fn("modeOf")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return ((yield* fs.stat(path)).mode & 0o777).toString(8)
})

live("a staged directory has mode 755 and a staged file 644 or 755, also when the umask of the host would give less", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staging = yield* stagingOperations
    const root = yield* temporaryDirectory
    const destination = join(root, "staging/reference")
    yield* fs.makeDirectory(join(root, "notes/deeper"), { recursive: true })
    yield* fs.writeFileString(join(root, "notes/deeper/note.md"), "note\n")
    yield* fs.writeFileString(join(root, "notes/run.sh"), "#!/bin/sh\n")
    yield* fs.chmod(join(root, "notes/run.sh"), 0o700)
    yield* withUmask(0o077)
    yield* staging.stageInputs({ inputs: [{ name: "notes", path: join(root, "notes") }], destination })
    const staged = join(destination, "notes")
    expect([yield* modeOf(staged), yield* modeOf(join(staged, "deeper")), yield* modeOf(join(staged, "deeper/note.md")), yield* modeOf(join(staged, "run.sh"))])
      .toEqual(["755", "755", "644", "755"])
  }))

const chainOfLinks = Effect.fn("chainOfLinks")(function*(directory: string, links: number) {
  const fs = yield* FileSystem.FileSystem
  const nameOf = (position: number): string => `link-${String(position).padStart(2, "0")}`
  yield* fs.makeDirectory(directory)
  yield* fs.writeFileString(join(directory, "end.md"), "end\n")
  for (let position = 1; position <= links; position++) yield* fs.symlink(position === links ? "end.md" : nameOf(position + 1), join(directory, nameOf(position)))
})

live("a link that reaches its file over 40 links is staged, and one that needs 41 is refused as a loop", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staging = yield* stagingOperations
    const root = yield* temporaryDirectory
    yield* chainOfLinks(join(root, "forty"), 40)
    yield* chainOfLinks(join(root, "forty-one"), 41)
    const staged = yield* staging.stageInputs({ inputs: [{ name: "forty", path: join(root, "forty") }], destination: join(root, "staging/reference") })
    expect(staged.map((record) => record.name)).toEqual(["forty"])
    expect(yield* fs.readLink(join(root, "staging/reference/forty/link-01"))).toBe("link-02")
    const refused = yield* Effect.flip(staging.stageInputs({ inputs: [{ name: "forty-one", path: join(root, "forty-one") }], destination: join(root, "other/reference") }))
    expect([refused._tag, refused.message]).toEqual(["SourceRefused", "Input symlink link-01 escapes its tree, loops, or points into excluded metadata"])
  }))

live("staged inputs replace what an earlier staging left at the destination", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staging = yield* stagingOperations
    const root = yield* temporaryDirectory
    const destination = join(root, "staging/reference")
    yield* fs.writeFileString(join(root, "notes.md"), "notes\n")
    yield* fs.writeFileString(join(root, "other.md"), "other\n")
    yield* staging.stageInputs({ inputs: [{ name: "notes", path: join(root, "notes.md") }], destination })
    const records = yield* staging.stageInputs({ inputs: [{ name: "other", path: join(root, "other.md") }], destination })
    expect(records.map((record) => [record.name, record.path])).toEqual([["other", "/run-data/reference/other"]])
    expect(yield* fs.readDirectory(destination)).toEqual(["other"])
    expect(yield* fs.readDirectory(join(root, "staging"))).toEqual(["reference"])
  }))

live("each failure of the staging has the sentence that the engine records, whatever its class", () =>
  Effect.gen(function*() {
    const staging = yield* stagingOperations
    const root = yield* temporaryDirectory
    const told = <A>(staged: Effect.Effect<A, { readonly message: string }>) => Effect.match(staged, { onSuccess: () => "no failure", onFailure: (failure) => failure.message })
    expect(yield* told(staging.prepareSource({ repository: "-option", revision: undefined, destination: join(root, "a") }))).toBe("Invalid source repository")
    expect(yield* told(staging.prepareDependency({ repository: join(root, "no-repository"), revision: "--upload-pack=x", destination: join(root, "b") }))).toBe(
      "Invalid repository revision"
    )
    expect(yield* told(staging.stageInputs({ inputs: [{ name: "gone", path: join(root, "gone") }], destination: join(root, "reference") }))).toBe(
      `ENOENT: no such file or directory, lstat '${join(root, "gone")}'`
    )
    expect(yield* told(staging.prepareSource({ repository: join(root, "no-repository"), revision: undefined, destination: join(root, "c") }))).toStartWith(
      "Git clone failed: fatal: repository"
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

live("a snapshot records the commit of the default branch, keeps build inputs, links and executable bits, and leaves out credentials and caches, which it names", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staging = yield* stagingOperations
    const { root, repository } = yield* repositoryOf({
      files: { "src/main.txt": "source\n", "package.json": "{}\n", ".env": "SECRET=fixture\n", ".git-credentials": "fixture credentials\n", ".cache/item": "cache\n", "build.sh": "#!/bin/sh\nexit 0\n" },
      links: { "source-link": "src/main.txt" }
    })
    yield* fs.chmod(join(repository, "build.sh"), 0o755)
    const head = yield* committed(repository)
    const destination = join(root, "prepared")
    const snapshot = yield* staging.prepareSource({ repository, revision: undefined, destination })
    expect(snapshot.commit).toBe(head)
    const names = entriesOf(snapshot.archive)
    expect(names).toContain("./package.json")
    expect(names.filter((name) => /(^|\/)\.git(?:\/|$)|\.env$|\.cache|\.git-credentials/.test(name))).toEqual([])
    const tree = yield* unpacked(snapshot.archive)
    expect(yield* fs.readFileString(join(tree, "src/main.txt"))).toBe("source\n")
    expect(yield* fs.readLink(join(tree, "source-link"))).toBe("src/main.txt")
    expect((yield* fs.stat(join(tree, "build.sh"))).mode & 0o111).not.toBe(0)
    expect(sorted(yield* fs.readDirectory(destination))).toEqual(["source.tar.gz", "workspace"])
    expect(snapshot.excluded).toEqual([".cache", ".env", ".git-credentials"])
  }))

live("the paths of the commit that a snapshot leaves out are named at every depth, and the checkout of a dependency leaves the same paths out", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staging = yield* stagingOperations
    const { root, repository } = yield* repositoryWith({
      ".npmrc": "legacy-peer-deps=true\n",
      "packages/a/.env": "RPC_URL=http://localhost:8545\n",
      "packages/a/.cache/fixture.json": "{}\n",
      "packages/a/index.js": "export {};\n",
      "packages/b/node_modules/dep/index.js": "export {};\n"
    })
    const snapshot = yield* staging.prepareSource({ repository, revision: undefined, destination: join(root, "prepared") })
    expect(snapshot.excluded).toEqual([".npmrc", "packages/a/.cache", "packages/a/.env", "packages/b/node_modules"])
    expect(entriesOf(snapshot.archive).filter((name) => !name.endsWith("/"))).toEqual(["./packages/a/index.js"])
    const dependency = yield* staging.prepareDependency({ repository, revision: undefined, destination: join(root, "dependency") })
    expect(sorted(yield* fs.readDirectory(dependency.checkout, { recursive: true }))).toEqual(["packages", "packages/a", "packages/a/index.js", "packages/b"])
  }))

live("a snapshot and a dependency hold the submodules of their commit, without the git directory, and each resolves its own revision", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staging = yield* stagingOperations
    const root = yield* temporaryDirectory
    const child = yield* repositoryIn(root, "child")
    const repository = yield* repositoryIn(root, "repository")
    yield* committed(child, { files: { "library.txt": "library\n" } })
    yield* written(repository, { files: { "version.txt": "old\n" } })
    yield* fixtureGit(["submodule", "add", child, "lib/child"], repository)
    const old = yield* committed(repository)
    const latest = yield* committed(repository, { files: { "version.txt": "new\n" } })
    yield* withEnvironment({ GIT_ALLOW_PROTOCOL: "file" })
    expect((yield* staging.prepareSource({ repository, revision: undefined, destination: join(root, "source") })).commit).toBe(latest)
    expect(yield* fs.readDirectory(join(root, "source/workspace/lib/child"))).toEqual(["library.txt"])
    expect(yield* fs.readFileString(join(root, "source/workspace/lib/child/library.txt"))).toBe("library\n")
    const dependency = yield* staging.prepareDependency({ repository, revision: old, destination: join(root, "dependency") })
    expect(dependency.commit).toBe(old)
    expect(yield* fs.readFileString(join(dependency.checkout, "version.txt"))).toBe("old\n")
    expect(yield* fs.readDirectory(join(dependency.checkout, "lib/child"))).not.toContain(".git")
    expect(yield* fs.readFileString(join(dependency.checkout, "lib/child/library.txt"))).toBe("library\n")
    expect((yield* staging.prepareSource({ repository, revision: old, destination: join(root, "pinned") })).commit).toBe(old)
    expect(yield* fs.readFileString(join(root, "pinned/workspace/version.txt"))).toBe("old\n")
    expect(yield* fs.readFileString(join(root, "pinned/workspace/lib/child/library.txt"))).toBe("library\n")
    expect(yield* refusalOf(staging.prepareSource({ repository, revision: "--upload-pack=x", destination: join(root, "bad") }))).toBe("Invalid repository revision")
  }))

live("the hash of a staged input is of the bytes of a file, or of the names and bytes of a tree without credentials and git metadata, so it is the same at each staging", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staging = yield* stagingOperations
    const root = yield* temporaryDirectory
    const tree = join(root, "input-tree")
    const bare = join(root, "bare-tree")
    yield* written(root, { files: { "report.md": "Prior properties\n" } })
    yield* written(tree, { files: { ".git/config": "credential=fixture\n", ".env": "SECRET=fixture\n" }, links: { "data-link": "data.bin" } })
    yield* written(bare, { links: { "data-link": "data.bin" } })
    for (const directory of [tree, bare]) yield* fs.writeFile(join(directory, "data.bin"), Uint8Array.from([0, 255, 2]))
    const inputs = [
      { name: "properties", path: join(root, "report.md"), source_run: "prior-run" },
      { name: "library", path: tree },
      { name: "bare", path: bare }
    ]
    const first = yield* staging.stageInputs({ inputs, destination: join(root, "reference-one") })
    expect(yield* staging.stageInputs({ inputs, destination: join(root, "reference-two") })).toEqual(first)
    expect(first[0]).toEqual({
      name: "properties",
      path: "/run-data/reference/properties",
      source_run: "prior-run",
      sha256: createHash("sha256").update("Prior properties\n").digest("hex")
    })
    expect(sorted(yield* fs.readDirectory(join(root, "reference-one/library")))).toEqual(["data-link", "data.bin"])
    expect(first[2]?.sha256).toBe(first[1]?.sha256)
    yield* fs.writeFileString(join(tree, "extra"), "new data")
    expect((yield* staging.stageInputs({ inputs, destination: join(root, "reference-three") }))[1]?.sha256).not.toBe(first[1]?.sha256)
    expect(first[1]?.sha256).toMatch(/^[a-f0-9]{64}$/)
  }))

live("an input link that leaves its tree, is absolute, loops or points into left-out metadata is refused by name, at any depth, and what was staged before stays", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staging = yield* stagingOperations
    const root = yield* temporaryDirectory
    const input = join(root, "input")
    const destination = join(root, "reference")
    yield* written(root, { files: { "input/keep": "kept\n", "reference/previous": "retained\n", "host-secret": "fixture\n" } })
    const refusalWith = Effect.fn("refusalWith")(function*(link: string, target: string) {
      yield* written(input, { links: { [link]: target } })
      const refusal = yield* refusalOf(staging.stageInputs({ inputs: [{ name: "input", path: input }], destination }))
      yield* fs.remove(join(input, link.split("/")[0] ?? link), { recursive: true })
      return [refusal, yield* fs.readFileString(join(destination, "previous"))]
    })
    const absolute = join(root, "host-secret")
    expect(yield* refusalWith("link", "../host-secret")).toEqual([`Input symlink link ${ESCAPES}`, "retained\n"])
    expect(yield* refusalWith("deep/inner", "../../host-secret")).toEqual([`Input symlink deep/inner ${ESCAPES}`, "retained\n"])
    expect(yield* refusalWith("link", absolute)).toEqual(["Input contains an absolute symlink: link", "retained\n"])
    expect(yield* refusalWith("deep/inner", absolute)).toEqual(["Input contains an absolute symlink: deep/inner", "retained\n"])
    expect(yield* refusalWith("link", "link")).toEqual([`Input symlink link ${ESCAPES}`, "retained\n"])
    expect(yield* refusalWith("deep/inner", "inner")).toEqual([`Input symlink deep/inner ${ESCAPES}`, "retained\n"])
    for (const target of ["node_modules/forge-std", ".env", ".git/config"]) {
      expect(yield* refusalWith("link", target)).toEqual([`Input symlink link ${ESCAPES}`, "retained\n"])
      expect(yield* refusalWith("deep/inner", `../${target}`)).toEqual([`Input symlink deep/inner ${ESCAPES}`, "retained\n"])
    }
  }))

live("an input with a named pipe is refused as a device or unsupported file", () =>
  Effect.gen(function*() {
    const staging = yield* stagingOperations
    const subprocess = yield* Subprocess
    const root = yield* temporaryDirectory
    yield* written(root, { files: { "input/keep": "kept\n" } })
    expect((yield* subprocess.run(["mkfifo", join(root, "input/pipe")])).ending).toEqual({ _tag: "Exited", code: 0 })
    const refusal = yield* refusalOf(staging.stageInputs({ inputs: [{ name: "input", path: join(root, "input") }], destination: join(root, "reference") }))
    expect(refusal).toBe("Input contains a device or unsupported file: pipe")
  }))

live("a tracked link into the git directory is refused by name, and a source URL with credentials is refused before git is asked", () =>
  Effect.gen(function*() {
    const staging = yield* stagingOperations
    const { root, repository } = yield* repositoryOf({ links: { metadata: ".git/config" } })
    expect(yield* refusalOf(staging.prepareSource({ repository, revision: undefined, destination: join(root, "snapshot") }))).toBe(`Input symlink metadata ${ESCAPES}`)
    const withCredentials = "https://user:fixture-token@example.invalid/source.git"
    const git = yield* fakeTool({ name: "git" })
    expect(yield* refusalOf(staging.prepareSource({ repository: withCredentials, revision: undefined, destination: join(root, "url") }))).toBe(
      "Source URL must not contain credentials; use the host Git credential helper"
    )
    expect(yield* git.calls).toEqual([])
  }))

live("a tracked link into a directory that the snapshot leaves out is kept in a snapshot and refused in a dependency; a link that leaves the tree is refused in a snapshot, by name", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staging = yield* stagingOperations
    const { root, repository } = yield* repositoryOf({
      files: { "foundry.toml": "[profile.default]\n", ".env": "RPC_URL=http://localhost:8545\n" },
      links: { "lib/forge-std": "../node_modules/forge-std", "env.local": ".env" }
    })
    const snapshot = yield* staging.prepareSource({ repository, revision: undefined, destination: join(root, "kept") })
    const tree = yield* unpacked(snapshot.archive)
    expect(yield* fs.readLink(join(tree, "lib/forge-std"))).toBe("../node_modules/forge-std")
    expect(yield* fs.readLink(join(tree, "env.local"))).toBe(".env")
    expect(sorted(yield* fs.readDirectory(tree))).toEqual(["env.local", "foundry.toml", "lib"])
    expect(snapshot.excluded).toEqual([".env"])
    const dependency = staging.prepareDependency({ repository, revision: undefined, destination: join(root, "dependency") })
    expect(yield* refusalOf(dependency)).toBe(`Input symlink env.local ${ESCAPES}`)
    yield* fs.remove(join(repository, "env.local"))
    yield* fixtureGit(["commit", "-a", "-m", "Without the link to the file"], repository)
    expect(yield* refusalOf(dependency)).toBe(`Input symlink lib/forge-std ${ESCAPES}`)
    const refused: ReadonlyArray<readonly [target: string, sentence: string]> = [
      ["../../outside", `Input symlink lib/bad ${ESCAPES}`],
      ["/etc/hostname", "Input contains an absolute symlink: lib/bad"],
      ["../.git/config", `Input symlink lib/bad ${ESCAPES}`],
      ["../node_modules/../.git/config", `Input symlink lib/bad ${ESCAPES}`]
    ]
    for (const [target, sentence] of refused) {
      yield* committed(repository, { links: { "lib/bad": target } })
      expect(yield* refusalOf(staging.prepareSource({ repository, revision: undefined, destination: join(root, "refused") }))).toBe(sentence)
      yield* fs.remove(join(repository, "lib/bad"))
    }
  }))

const gitWhoseLfs = Effect.fn("gitWhoseLfs")(function*(lfs: string) {
  const fake = yield* fakeTool({ name: "git" })
  const realGit = `exec '${REAL_GIT}' "$@" < "$call/input"`
  yield* fake.behaves(`previous=; for argument in "$@"; do if [ "$previous" = lfs ]; then ${lfs}; fi; previous=$argument; done; ${realGit}`)
})

live("a source with files of Git LFS is refused when git has no LFS or when a file stays a pointer, and holds the files that LFS brought", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staging = yield* stagingOperations
    const payload = "large-file-content\n"
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash("sha256").update(payload).digest("hex")}\nsize ${payload.length}\n`
    const { root, repository } = yield* repositoryWith({ ".gitattributes": "payload.txt filter=lfs diff=lfs merge=lfs -text\n", "payload.txt": pointer })
    const snapshotInto = (name: string) => staging.prepareSource({ repository, revision: undefined, destination: join(root, name) })
    yield* gitWhoseLfs("exit 1")
    expect(yield* refusalOf(snapshotInto("missing"))).toBe("Source uses Git LFS; install git-lfs on the host before launching")
    yield* gitWhoseLfs("exit 0")
    expect(yield* refusalOf(snapshotInto("unresolved"))).toBe("Git LFS did not materialize payload.txt")
    yield* gitWhoseLfs(`if [ "$argument" = pull ]; then printf '${payload.trim()}\\n' > payload.txt; fi; exit 0`)
    yield* snapshotInto("materialized")
    expect(yield* fs.readFileString(join(root, "materialized/workspace/payload.txt"))).toBe(payload)
  }))

live("of two submodules whose files of Git LFS stay pointers, the refusal names the file of the submodule whose path is first, not of the one that the file system lists first", () =>
  Effect.gen(function*() {
    const staging = yield* Effect.provide(stagingOperations, listedLastNameFirst)
    const root = yield* temporaryDirectory
    const repository = yield* repositoryIn(root, "repository")
    yield* committed(repository, { files: { "version.txt": "1\n" } })
    for (const name of ["a", "b"]) {
      const library = yield* repositoryIn(root, name)
      const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"0".repeat(64)}\nsize 1\n`
      yield* committed(library, { files: { ".gitattributes": `${name}.bin filter=lfs diff=lfs merge=lfs -text\n`, [`${name}.bin`]: pointer } })
      yield* fixtureGit(["submodule", "add", library, `lib/${name}`], repository)
    }
    yield* committed(repository)
    yield* withEnvironment({ GIT_ALLOW_PROTOCOL: "file" })
    yield* gitWhoseLfs("exit 0")
    expect(yield* refusalOf(staging.prepareSource({ repository, revision: undefined, destination: join(root, "refused") }))).toBe("Git LFS did not materialize a.bin")
  }))

live("a pinned revision is checked out by itself: submodules that the default branch got later are not in the snapshot and are not needed", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staging = yield* stagingOperations
    const root = yield* temporaryDirectory
    const added = yield* repositoryIn(root, "added")
    const vendored = yield* repositoryIn(root, "vendored")
    const repository = yield* repositoryIn(root, "repository")
    yield* committed(added, { files: { "library.txt": "added later\n" } })
    yield* committed(vendored, { files: { "library.txt": "as a submodule\n" } })
    const pin = yield* committed(repository, { files: { "lib/dep/library.txt": "vendored copy\n", "version.txt": "old\n" } })
    yield* fixtureGit(["submodule", "add", added, "lib/new"], repository)
    yield* fixtureGit(["rm", "-r", "-q", "lib/dep"], repository)
    yield* fixtureGit(["submodule", "add", vendored, "lib/dep"], repository)
    const head = yield* committed(repository, { files: { "version.txt": "new\n" } })
    yield* withEnvironment({ GIT_ALLOW_PROTOCOL: "file" })
    const snapshotOf = (revision: string | undefined, name: string) => staging.prepareSource({ repository, revision, destination: join(root, name) })
    expect((yield* snapshotOf(pin, "pinned")).commit).toBe(pin)
    expect(sorted(yield* fs.readDirectory(join(root, "pinned/workspace"), { recursive: true }))).toEqual(["lib", "lib/dep", "lib/dep/library.txt", "version.txt"])
    expect(yield* fs.readFileString(join(root, "pinned/workspace/lib/dep/library.txt"))).toBe("vendored copy\n")
    expect((yield* snapshotOf(undefined, "latest")).commit).toBe(head)
    expect(yield* fs.readFileString(join(root, "latest/workspace/lib/new/library.txt"))).toBe("added later\n")
    expect(yield* fs.readFileString(join(root, "latest/workspace/lib/dep/library.txt"))).toBe("as a submodule\n")
    yield* fs.remove(added, { recursive: true })
    expect((yield* snapshotOf(pin, "pinned-again")).commit).toBe(pin)
    expect(yield* refusalOf(snapshotOf(undefined, "broken"))).toStartWith("Git clone failed")
  }))
