import { createHash } from "node:crypto"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { Context, type Duration, Effect, FileSystem, Layer, Option, Result, Schema, Stream } from "effect"
import { create as createTar } from "tar"
import { RUN_STORE_MOUNT } from "./executor"
import { failInSystemWords, type FileSystemFailure, ifPresent, textWithByteOrderMarkKept } from "./files"
import { Git, type GitCall } from "./git"
import type { CommandFailed, CommandNotCompleted } from "./host-command"
import type { InputRecord } from "./types"

export class SourceRefused extends Schema.TaggedError<SourceRefused>()("SourceRefused", { message: Schema.String }) {}

export class ArchiveNotWritten extends Schema.TaggedError<ArchiveNotWritten>()("ArchiveNotWritten", { cause: Schema.Defect() }) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

export type SourceFailure = SourceRefused | ArchiveNotWritten | CommandFailed | CommandNotCompleted | FileSystemFailure

export class SourceStagingFailed extends Schema.TaggedError<SourceStagingFailed>()("SourceStagingFailed", { cause: Schema.Defect() }) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

export interface InputToStage {
  readonly name: string
  readonly path: string
  readonly source_run?: string
}

const GIT_METADATA = ".git"

const NAMES_LEFT_OUT_AT_ANY_DEPTH: ReadonlySet<string> = new Set([
  GIT_METADATA,
  ".git-credentials",
  ".netrc",
  ".ssh",
  ".aws",
  ".env",
  ".npmrc",
  ".pypirc",
  ".cache",
  ".npm",
  "node_modules",
  "__pycache__",
  ".pytest_cache"
])

const LFS_POINTER_START = "version https://git-lfs.github.com/spec/v1\n"
const LARGEST_LFS_POINTER_BYTES = 1024n
const LONGEST_LINK_CHAIN = 40
const ARCHIVE_FILE = "source.tar.gz"
const WORKSPACE_DIRECTORY = "workspace"
const UNIX_EPOCH = new Date(0)
const TREE_REMOVAL_LIMIT: Duration.Input = "5 minutes"
const DIRECTORY_MODE = 0o755
const EXECUTABLE_FILE_MODE = 0o755
const PLAIN_FILE_MODE = 0o644
const ANY_EXECUTE_BIT = 0o111

type Tree = "fresh-clone" | "host-directory"

const isInside = (root: string, path: string): boolean => {
  const fromRoot = relative(root, path)
  return fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot)
}

const refused = (message: string): Result.Result<never, SourceRefused> => Result.fail(new SourceRefused({ message }))

const isAllowedUrl = (url: URL): boolean =>
  ["https:", "ssh:", "file:"].includes(url.protocol) && !url.password && (!url.username || (url.protocol === "ssh:" && url.username === "git"))

const cloneAddress = (repository: string): Result.Result<string, SourceRefused> => {
  if (!repository || /[\x00-\x20\x7f]/.test(repository) || repository.startsWith("-")) return refused("Invalid source repository")
  if (/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(repository)) return Result.succeed(`https://github.com/${repository}.git`)
  if (isAbsolute(repository) || repository.startsWith("./") || repository.startsWith("../")) return Result.succeed(resolve(repository))
  if (/^git@[A-Za-z0-9.-]+:[A-Za-z0-9_./-]+$/.test(repository)) return Result.succeed(repository)
  if (!URL.canParse(repository)) return refused("Source must be a Git URL, GitHub owner/repo, or local repository path")
  const url = new URL(repository)
  if (!isAllowedUrl(url)) return refused("Source URL must not contain credentials; use the host Git credential helper")
  if (url.search || url.hash) return refused("Source repository URL must not contain a query or fragment")
  return Result.succeed(repository)
}

const isRevision = (revision: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(revision) && !revision.includes("..")

const isInputName = (name: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && name !== ".." && !NAMES_LEFT_OUT_AT_ANY_DEPTH.has(name)

const firstInvalidOrRepeatedName = (inputs: ReadonlyArray<InputToStage>): string | undefined => {
  const seen = new Set<string>()
  for (const { name } of inputs) {
    if (!isInputName(name) || seen.has(name)) return name
    seen.add(name)
  }
  return undefined
}

const pathsWithLfsFilter = (attributesOfTrackedPaths: string): Array<string> => {
  const fields = attributesOfTrackedPaths.split("\0")
  const paths: Array<string> = []
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const path = fields[index]
    if (fields[index + 2] === "lfs" && path !== undefined) paths.push(path)
  }
  return paths
}

const gitItselfWrote = (name: string): boolean => name === GIT_METADATA

const mayNotBeOnTheWayOfALink = (tree: Tree, name: string): boolean =>
  tree === "fresh-clone" ? name === GIT_METADATA : NAMES_LEFT_OUT_AT_ANY_DEPTH.has(name)

export const stagingOperations = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const git = yield* Git

  const gitForSource = (call: Omit<GitCall, "use">) => Effect.map(git.run({ ...call, use: "source-snapshot" }), (completed) => completed.stdout)

  const temporaryDirectoryIn = (directory: string, prefix: string) =>
    Effect.acquireRelease(
      fs.makeTempDirectory({ directory, prefix }),
      (path) => fs.remove(path, { recursive: true, force: true }).pipe(failInSystemWords, Effect.orDie, Effect.timeoutOption(TREE_REMOVAL_LIMIT))
    )

  const refuseLinkThatLeavesOrLoops = Effect.fn("SourceStaging.refuseLinkThatLeavesOrLoops")(function*(link: {
    readonly root: string
    readonly path: string
    readonly tree: Tree
  }) {
    const name = relative(link.root, link.path)
    let path = link.path
    for (let followed = 0;; followed++) {
      const fromRoot = relative(link.root, path)
      if (followed > LONGEST_LINK_CHAIN || !isInside(link.root, path) || fromRoot.split(sep).some((part) => mayNotBeOnTheWayOfALink(link.tree, part))) {
        return yield* new SourceRefused({ message: `Input symlink ${name} escapes its tree, loops, or points into excluded metadata` })
      }
      const parts = fromRoot.split(sep).filter(Boolean)
      let cursor = link.root
      let whereTheLinkLeads: string | undefined
      for (const [index, part] of parts.entries()) {
        cursor = join(cursor, part)
        const info = yield* ifPresent(fs.lstat(cursor))
        if (Option.isNone(info) || info.value.type !== "SymbolicLink") continue
        const target = yield* fs.readLink(cursor)
        if (isAbsolute(target)) return yield* new SourceRefused({ message: `Input contains an absolute symlink: ${name}` })
        whereTheLinkLeads = resolve(dirname(cursor), target, ...parts.slice(index + 1))
        break
      }
      if (whereTheLinkLeads === undefined) return
      path = whereTheLinkLeads
    }
  }, failInSystemWords)

  const copyWithoutLeftOutNames: (
    copy: { readonly source: string; readonly destination: string; readonly root: string; readonly tree: Tree }
  ) => Effect.Effect<Array<string>, SourceRefused | FileSystemFailure> = Effect.fn("SourceStaging.copyWithoutLeftOutNames")(
    function*({ source, destination, root, tree }) {
      const info = yield* fs.lstat(source)
      if (info.type === "SymbolicLink") {
        yield* refuseLinkThatLeavesOrLoops({ root, path: source, tree })
        yield* fs.symlink(yield* fs.readLink(source), destination)
        return []
      }
      if (info.type === "Directory") {
        const leftOutPathsOfCommit: Array<string> = []
        yield* fs.makeDirectory(destination, { recursive: true })
        for (const name of [...(yield* fs.readDirectory(source))].sort()) {
          if (!NAMES_LEFT_OUT_AT_ANY_DEPTH.has(name)) {
            leftOutPathsOfCommit.push(...(yield* copyWithoutLeftOutNames({ source: join(source, name), destination: join(destination, name), root, tree })))
          } else if (tree === "fresh-clone" && !gitItselfWrote(name)) leftOutPathsOfCommit.push(relative(root, join(source, name)))
        }
        yield* fs.chmod(destination, DIRECTORY_MODE)
        return leftOutPathsOfCommit
      }
      if (info.type === "File") {
        yield* fs.makeDirectory(dirname(destination), { recursive: true })
        yield* fs.copyFile(source, destination)
        yield* fs.chmod(destination, info.mode & ANY_EXECUTE_BIT ? EXECUTABLE_FILE_MODE : PLAIN_FILE_MODE)
        return []
      }
      return yield* new SourceRefused({ message: `Input contains a device or unsupported file: ${relative(root, source)}` })
    },
    failInSystemWords
  )

  const gitRootsBelow: (directory: string) => Effect.Effect<Array<string>, FileSystemFailure> = Effect.fn("SourceStaging.gitRootsBelow")(
    function*(directory) {
      const children = yield* fs.readDirectoryEntries(directory)
      const roots = children.some((child) => child.name === GIT_METADATA) ? [directory] : []
      for (const child of children) {
        if (child.type === "Directory" && !NAMES_LEFT_OUT_AT_ANY_DEPTH.has(child.name)) roots.push(...(yield* gitRootsBelow(join(directory, child.name))))
      }
      return roots
    },
    failInSystemWords
  )

  const isStillLfsPointer = Effect.fn("SourceStaging.isStillLfsPointer")(function*(path: string) {
    const info = yield* fs.lstat(path)
    if (info.type !== "File") return true
    return info.size < LARGEST_LFS_POINTER_BYTES && textWithByteOrderMarkKept(yield* fs.readFile(path)).startsWith(LFS_POINTER_START)
  })

  const materializeLfsFiles = Effect.fn("SourceStaging.materializeLfsFiles")(function*(checkout: string) {
    for (const directory of yield* gitRootsBelow(checkout)) {
      const tracked = yield* gitForSource({ args: ["ls-files", "-z"], cwd: directory })
      if (!tracked) continue
      const paths = pathsWithLfsFilter(yield* gitForSource({ args: ["check-attr", "-z", "--stdin", "filter"], cwd: directory, input: tracked }))
      if (paths.length === 0) continue
      yield* Effect.catch(
        gitForSource({ args: ["lfs", "version"], cwd: directory }),
        () => Effect.fail(new SourceRefused({ message: "Source uses Git LFS; install git-lfs on the host before launching" }))
      )
      yield* gitForSource({ args: ["lfs", "pull", "--include=", "--exclude="], cwd: directory })
      for (const path of paths) {
        if (yield* isStillLfsPointer(join(directory, path))) return yield* new SourceRefused({ message: `Git LFS did not materialize ${path}` })
      }
    }
  }, failInSystemWords)

  const cloneDefaultBranchWithSubmodules = (clone: { readonly remote: string; readonly checkout: string; readonly cwd: string }) =>
    gitForSource({ args: ["clone", "--recursive", "--", clone.remote, clone.checkout], cwd: clone.cwd })

  const clonePinnedRevisionWithItsOwnSubmodules = Effect.fn("SourceStaging.clonePinnedRevisionWithItsOwnSubmodules")(function*(clone: {
    readonly remote: string
    readonly checkout: string
    readonly cwd: string
    readonly revision: string
  }) {
    yield* gitForSource({ args: ["clone", "--no-checkout", "--", clone.remote, clone.checkout], cwd: clone.cwd })
    yield* gitForSource({ args: ["fetch", "--no-tags", "origin", clone.revision], cwd: clone.checkout })
    yield* gitForSource({ args: ["checkout", "--detach", "FETCH_HEAD"], cwd: clone.checkout })
    yield* gitForSource({ args: ["submodule", "sync", "--recursive"], cwd: clone.checkout })
    yield* gitForSource({ args: ["submodule", "update", "--init", "--recursive"], cwd: clone.checkout })
  })

  const writeArchive = (tree: string, file: string) =>
    Effect.tryPromise({
      try: () => createTar({ cwd: tree, file, gzip: true, portable: true, mtime: UNIX_EPOCH }, ["."]),
      catch: (cause) => new ArchiveNotWritten({ cause })
    })

  const cleanTreeOfCommit = Effect.fn("SourceStaging.cleanTreeOfCommit")(function*(request: {
    readonly repository: string
    readonly revision: string | undefined
    readonly destination: string
    readonly tree: Tree
  }) {
    const remote = yield* Effect.fromResult(cloneAddress(request.repository))
    const { revision, tree } = request
    if (revision && !isRevision(revision)) return yield* new SourceRefused({ message: "Invalid repository revision" })
    const destination = resolve(request.destination)
    yield* fs.makeDirectory(destination, { recursive: true })
    const temporary = yield* temporaryDirectoryIn(destination, ".ultrafuzz-source-")
    const checkout = join(temporary, "checkout")
    const clean = join(temporary, "clean")
    if (revision) yield* clonePinnedRevisionWithItsOwnSubmodules({ remote, checkout, cwd: destination, revision })
    else yield* cloneDefaultBranchWithSubmodules({ remote, checkout, cwd: destination })
    const commit = (yield* gitForSource({ args: ["rev-parse", "HEAD"], cwd: checkout })).trim()
    yield* materializeLfsFiles(checkout)
    const leftOutPaths = yield* copyWithoutLeftOutNames({ source: checkout, destination: clean, root: checkout, tree })
    return { destination, temporary, clean, commit, leftOutPaths }
  })

  const replaceWorkspace = Effect.fn("SourceStaging.replaceWorkspace")(function*(staged: { readonly destination: string; readonly clean: string }) {
    const workspace = join(staged.destination, WORKSPACE_DIRECTORY)
    yield* fs.remove(workspace, { recursive: true, force: true })
    yield* fs.rename(staged.clean, workspace)
    return workspace
  })

  const prepareSource = Effect.fn("SourceStaging.prepareSource")(function*(request: {
    readonly repository: string
    readonly revision: string | undefined
    readonly destination: string
  }) {
    const staged = yield* cleanTreeOfCommit({ ...request, tree: "fresh-clone" })
    const archive = join(staged.destination, ARCHIVE_FILE)
    const stagedArchive = join(staged.temporary, ARCHIVE_FILE)
    yield* writeArchive(staged.clean, stagedArchive)
    yield* Effect.uninterruptible(Effect.andThen(replaceWorkspace(staged), fs.rename(stagedArchive, archive)))
    return { archive, commit: staged.commit, excluded: staged.leftOutPaths }
  }, failInSystemWords, Effect.scoped)

  const prepareDependency = Effect.fn("SourceStaging.prepareDependency")(function*(request: {
    readonly repository: string
    readonly revision: string | undefined
    readonly destination: string
  }) {
    const staged = yield* cleanTreeOfCommit({ ...request, tree: "host-directory" })
    const checkout = yield* Effect.uninterruptible(replaceWorkspace(staged))
    return { commit: staged.commit, checkout }
  }, failInSystemWords, Effect.scoped)

  const sha256OfFile = Effect.fn("SourceStaging.sha256OfFile")(function*(path: string) {
    const hash = createHash("sha256")
    yield* Stream.runForEach(fs.stream(path), (chunk) => Effect.sync(() => hash.update(chunk)))
    return hash.digest("hex")
  })

  const sha256OfTree = Effect.fn("SourceStaging.sha256OfTree")(function*(root: string) {
    const hash = createHash("sha256")
    const add: (path: string, name: string) => Effect.Effect<void, FileSystemFailure> = Effect.fn("SourceStaging.sha256OfTree.add")(
      function*(path, name) {
        const info = yield* fs.lstat(path)
        if (info.type === "SymbolicLink") hash.update(`L\0${name}\0${yield* fs.readLink(path)}\0`)
        else if (info.type === "File") hash.update(`F\0${name}\0${info.mode & ANY_EXECUTE_BIT ? "x" : "-"}\0${yield* sha256OfFile(path)}\0`)
        else {
          hash.update(`D\0${name}\0`)
          for (const child of [...(yield* fs.readDirectory(path))].sort()) yield* add(join(path, child), name ? `${name}/${child}` : child)
        }
      },
      failInSystemWords
    )
    yield* add(root, "")
    return hash.digest("hex")
  })

  const sha256OfInput = Effect.fn("SourceStaging.sha256OfInput")(function*(path: string) {
    return (yield* fs.lstat(path)).type === "File" ? yield* sha256OfFile(path) : yield* sha256OfTree(path)
  })

  const refuseInputThatCannotBeStaged = Effect.fn("SourceStaging.refuseInputThatCannotBeStaged")(function*(input: InputToStage, destination: string) {
    const source = resolve(input.path)
    const info = yield* fs.lstat(source)
    if (NAMES_LEFT_OUT_AT_ANY_DEPTH.has(basename(source))) {
      return yield* new SourceRefused({ message: "An explicitly supplied input cannot be a credential store or cache" })
    }
    if (info.type === "SymbolicLink") return yield* new SourceRefused({ message: "An explicitly supplied input cannot itself be a symlink" })
    if (isInside(source, destination) || isInside(destination, source)) {
      return yield* new SourceRefused({ message: "Input sources and destination must not overlap" })
    }
  })

  const stageInputs = Effect.fn("SourceStaging.stageInputs")(function*(request: {
    readonly inputs: ReadonlyArray<InputToStage>
    readonly destination: string
  }) {
    const { inputs } = request
    const unusable = firstInvalidOrRepeatedName(inputs)
    if (unusable !== undefined) return yield* new SourceRefused({ message: `Invalid or duplicate input name: ${unusable}` })
    const destination = resolve(request.destination)
    for (const input of inputs) yield* refuseInputThatCannotBeStaged(input, destination)
    yield* fs.makeDirectory(dirname(destination), { recursive: true })
    const temporary = yield* temporaryDirectoryIn(dirname(destination), ".ultrafuzz-inputs-")
    const records: Array<InputRecord> = []
    for (const input of inputs) {
      const staged = join(temporary, input.name)
      const source = resolve(input.path)
      yield* copyWithoutLeftOutNames({ source, destination: staged, root: source, tree: "host-directory" })
      records.push({
        name: input.name,
        path: `${RUN_STORE_MOUNT}/reference/${input.name}`,
        sha256: yield* sha256OfInput(staged),
        ...(input.source_run ? { source_run: input.source_run } : {})
      })
    }
    yield* Effect.uninterruptible(Effect.gen(function*() {
      yield* fs.remove(destination, { recursive: true, force: true })
      yield* fs.rename(temporary, destination)
    }))
    return records
  }, failInSystemWords, Effect.scoped)

  return { prepareSource, prepareDependency, stageInputs }
})

const failedStaging = <A>(staging: Effect.Effect<A, SourceFailure>): Effect.Effect<A, SourceStagingFailed> =>
  Effect.mapError(staging, (cause) => new SourceStagingFailed({ cause }))

export class SourceStaging extends Context.Service<SourceStaging, {
  readonly snapshot: (request: {
    readonly repository: string
    readonly destination: string
    readonly revision: string | undefined
  }) => Effect.Effect<{ readonly archive: string; readonly commit: string; readonly excluded: ReadonlyArray<string> }, SourceStagingFailed>
  readonly dependency: (request: {
    readonly repository: string
    readonly revision: string | undefined
    readonly destination: string
  }) => Effect.Effect<{ readonly checkout: string }, SourceStagingFailed>
  readonly stageInputs: (inputs: ReadonlyArray<InputToStage>, destination: string) => Effect.Effect<Array<InputRecord>, SourceStagingFailed>
}>()("ultrafuzz/SourceStaging") {
  static readonly layer: Layer.Layer<SourceStaging, never, Git | FileSystem.FileSystem> = Layer.effect(
    SourceStaging,
    Effect.map(stagingOperations, (operations) =>
      SourceStaging.of({
        snapshot: (request) => failedStaging(operations.prepareSource(request)),
        dependency: (request) => failedStaging(operations.prepareDependency(request)),
        stageInputs: (inputs, destination) => failedStaging(operations.stageInputs({ inputs, destination }))
      }))
  )
}
