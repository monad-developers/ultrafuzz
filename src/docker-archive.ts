import { dirname, join } from "node:path"
import { Effect, FileSystem, Schema, Stream } from "effect"
import { extract, ReadEntry } from "tar"
import type { OmittedOutput } from "./executor"
import { failInSystemWords } from "./files"

export class ArchiveRefused extends Schema.TaggedError<ArchiveRefused>()("ArchiveRefused", { cause: Schema.Defect() }) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

export class UnexpectedArchiveEntry extends Schema.TaggedError<UnexpectedArchiveEntry>()("UnexpectedArchiveEntry", { path: Schema.String }) {
  override get message() {
    return `Unexpected entry in the archive from Docker: ${this.path}`
  }
}

export type CopiedPath =
  | { readonly _tag: "RecordFile"; readonly name: string }
  | { readonly _tag: "Directory"; readonly name: string }

const DIRECTORY_MODE = 0o755
const FILE_MODE = 0o644
const EXCLUSIVE_CREATE = "wx"
const failOnAnyEntryThatTarWouldSkip = { strict: true } as const
const neverTheOwnerOfTheArchive = { preserveOwner: false } as const

const SYMBOLIC_LINK_EXCLUDED = "symbolic link excluded; the original stays in the Docker volume"
const SPECIAL_FILE_EXCLUDED = "special file excluded; the original stays in the Docker volume"
const HARD_LINK_EXCLUDED = "hard link excluded; the original stays in the Docker volume"
const HARD_LINK_COPIES_REACHED_LIMIT =
  "hard link excluded: the copies of hard-linked files reached their size limit; the original stays in the Docker volume"

interface HardLinkEntry {
  readonly path: string
  readonly target: string | null
}

interface Sorted {
  readonly omitted: Array<OmittedOutput>
  readonly foreign: Array<string>
  readonly regularFilesWritten: Set<string>
  readonly hardLinkEntries: Array<HardLinkEntry>
}

const namedParts = (path: string): Array<string> => path.split("/").filter((part) => part !== "" && part !== ".")

const isRegularFile = (entry: ReadEntry): boolean => entry.type === "File" || entry.type === "OldFile" || entry.type === "ContiguousFile"

const sorterOf = (copied: CopiedPath) => {
  const partsAboveTheDestination = copied._tag === "Directory" ? 1 : 0
  const pathBelowDestination = (path: string): string | null => {
    const parts = namedParts(path)
    const leavesTheCopiedPath = path.startsWith("/") || parts[0] !== copied.name || parts.includes("..")
    return leavesTheCopiedPath || parts.length <= partsAboveTheDestination ? null : parts.slice(partsAboveTheDestination).join("/")
  }
  const placeOf = (path: string): string => namedParts(path).slice(partsAboveTheDestination).join("/") || "."
  const sorted: Sorted = { omitted: [], foreign: [], regularFilesWritten: new Set(), hardLinkEntries: [] }

  const writesEntry = (path: string, entry: unknown): boolean => {
    if (!(entry instanceof ReadEntry) || namedParts(path)[0] !== copied.name) {
      sorted.foreign.push(path)
      return false
    }
    if (entry.type === "Directory") {
      entry.mode = DIRECTORY_MODE
      return true
    }
    if (isRegularFile(entry)) {
      entry.mode = FILE_MODE
      const name = pathBelowDestination(path)
      if (name) sorted.regularFilesWritten.add(name)
      return true
    }
    if (entry.type === "Link") {
      sorted.hardLinkEntries.push({ path: placeOf(path), target: pathBelowDestination(path) && pathBelowDestination(entry.linkpath ?? "") })
      return false
    }
    sorted.omitted.push({ path: placeOf(path), reason: entry.type === "SymbolicLink" ? SYMBOLIC_LINK_EXCLUDED : SPECIAL_FILE_EXCLUDED })
    return false
  }

  return { partsAboveTheDestination, sorted, writesEntry }
}

export const unpackDockerCopy = Effect.fn("DockerArchive.unpackDockerCopy")(function*(request: {
  readonly archive: string
  readonly destination: string
  readonly copied: CopiedPath
}) {
  const fs = yield* FileSystem.FileSystem
  const { archive, copied, destination } = request
  const { partsAboveTheDestination, sorted, writesEntry } = sorterOf(copied)
  yield* fs.makeDirectory(destination, { recursive: true })
  yield* Effect.tryPromise({
    try: () =>
      extract({
        file: archive,
        cwd: destination,
        strip: partsAboveTheDestination,
        ...neverTheOwnerOfTheArchive,
        ...failOnAnyEntryThatTarWouldSkip,
        filter: writesEntry
      }),
    catch: (cause) => new ArchiveRefused({ cause })
  })
  const [firstForeign] = sorted.foreign
  if (firstForeign !== undefined) return yield* new UnexpectedArchiveEntry({ path: firstForeign })

  const sizeOfRegularFile = (path: string) =>
    Effect.match(fs.lstat(path), { onFailure: () => null, onSuccess: (info) => info.type === "File" ? Number(info.size) : null })

  const copyAsNewRegularFile = Effect.fn("DockerArchive.copyAsNewRegularFile")(function*(copy: { readonly from: string; readonly to: string }) {
    yield* fs.makeDirectory(dirname(copy.to), { recursive: true })
    yield* Stream.run(fs.stream(copy.from), fs.sink(copy.to, { flag: EXCLUSIVE_CREATE, mode: FILE_MODE }))
    yield* fs.chmod(copy.to, FILE_MODE)
  }, Effect.match({ onFailure: () => false, onSuccess: () => true }), Effect.catchDefect(() => Effect.succeed(false)))

  const copiesHardLinks = copied._tag === "Directory"
  const hardLinkCopyBytes = { left: copiesHardLinks && sorted.hardLinkEntries.length > 0 ? Number((yield* fs.stat(archive)).size) : 0 }
  for (const link of sorted.hardLinkEntries) {
    const from = copiesHardLinks && link.target !== null && sorted.regularFilesWritten.has(link.target) ? join(destination, link.target) : null
    const size = from === null ? null : yield* sizeOfRegularFile(from)
    if (from !== null && size !== null && size <= hardLinkCopyBytes.left && (yield* copyAsNewRegularFile({ from, to: join(destination, link.path) }))) {
      sorted.regularFilesWritten.add(link.path)
      hardLinkCopyBytes.left -= size
    } else {
      sorted.omitted.push({
        path: link.path,
        reason: size !== null && size > hardLinkCopyBytes.left ? HARD_LINK_COPIES_REACHED_LIMIT : HARD_LINK_EXCLUDED
      })
    }
  }
  return sorted.omitted
}, failInSystemWords)
