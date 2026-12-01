import { dirname, join, resolve } from "node:path"
import { Context, type Duration, Effect, FileSystem, Layer, Option, Result, Schema } from "effect"
import { failInSystemWords, type FileSystemFailure, ifPresent, textWithByteOrderMarkKept } from "./files"
import { Git, type GitCall } from "./git"
import { GitHubCli, type GitHubCliFailure, type PullRequest } from "./github"
import { PUBLICATION_FAILURE_TAIL, redactedTail, whatTheCommandSaid } from "./host-command"
import type { RunRecord } from "./types"

export class PublicationRefused extends Schema.TaggedError<PublicationRefused>()("PublicationRefused", { message: Schema.String }) {}

export class OwnershipManifestNotJson extends Schema.TaggedError<OwnershipManifestNotJson>()("OwnershipManifestNotJson", { cause: Schema.Defect() }) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

export class ResultsMerged extends Schema.TaggedError<ResultsMerged>()("ResultsMerged", {
  message: Schema.String,
  pr_url: Schema.optional(Schema.String)
}) {}

export class PublicationFailed extends Schema.TaggedError<PublicationFailed>()("PublicationFailed", { cause: Schema.Defect() }) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

type StepFailure = PublicationRefused | OwnershipManifestNotJson | GitHubCliFailure | FileSystemFailure

export const mergedResultsDiffer = (run: { readonly id: string; readonly pr_url?: string | undefined }): ResultsMerged =>
  new ResultsMerged({
    message: `Results for ${run.id} were already merged; these artifacts differ. Preserve the merged result and publish a new run.`,
    pr_url: run.pr_url
  })

const OWNERSHIP_MANIFEST = ".ultrafuzz-files.json"
const OWNERSHIP_SCHEMA = "ultrafuzz.files.v1"
const PUSH_ATTEMPTS = 3
const PACKAGE_FILE_MODE = 0o644
const TREE_REMOVAL_LIMIT: Duration.Input = "5 minutes"
const A_COMPETING_PUSH_WON = /(non-fast-forward|fetch first|stale info|cannot lock ref|\[rejected\])/

const isPathInsideItsRoot = (path: string): boolean =>
  path.length > 0 && !path.startsWith("/") && !path.includes("\\") && !/[\x00-\x1f\x7f]/.test(path) &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== "..")

const Ownership = Schema.Struct({
  schema: Schema.Literal(OWNERSHIP_SCHEMA),
  run_id: Schema.String,
  files: Schema.Array(Schema.String.check(Schema.makeFilter((file: string) => isPathInsideItsRoot(file) && file !== OWNERSHIP_MANIFEST)))
})

const isOwnership = Schema.is(Ownership)

const failureText = (text: string): string => redactedTail(text, PUBLICATION_FAILURE_TAIL)

const refused = (message: string): Result.Result<never, PublicationRefused> => Result.fail(new PublicationRefused({ message }))

const isSimpleName = (name: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && name !== ".."

interface Destination {
  readonly repository: string
  readonly branch: string
  readonly runDirectory: string
}

const destinationOf = (record: RunRecord): Result.Result<Destination, PublicationRefused> => {
  const repository = record.publication.repository
  if (!repository) return refused("No results repository is recorded for this run. Set results_repository in ultrafuzz.toml and launch with --publish.")
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(repository)) return refused("Results repository must be owner/name")
  if (!isSimpleName(record.id) || !isSimpleName(record.label)) return refused("Unsafe run id or label")
  const branch = `ultrafuzz/${record.id}`
  const runDirectory = `attempts/${record.label}/runs/${record.id}`
  if (record.publication.branch !== branch || record.publication.path !== runDirectory) {
    return refused("Publication branch or directory does not match the run identity")
  }
  return Result.succeed({ repository, branch, runDirectory })
}

const pullRequestBody = (record: RunRecord, runDirectory: string): string =>
  `Results for run \`${record.id}\`, grouped under \`${record.label}\`.\n\nThe run record, report, prompt, usage and retained evidence are in \`${runDirectory}/\`. External evaluation files can be added alongside them.\n`

const refToBuildOn = (state: {
  readonly newest: PullRequest | undefined
  readonly branch: string
  readonly branchIsOnRemote: boolean
  readonly defaultBranch: string
}): string => {
  const { newest, branch, branchIsOnRemote, defaultBranch } = state
  if (newest?.status === "merged") return newest.baseBranch ?? defaultBranch
  if (branchIsOnRemote) return branch
  return newest === undefined ? defaultBranch : `refs/pull/${newest.number}/head`
}

type BranchUpdate =
  | { readonly _tag: "MergedWithTheSameFiles"; readonly pr_url: string }
  | { readonly _tag: "BranchHoldsThePackage" }
  | { readonly _tag: "PushRejected"; readonly output: string; readonly aCompetingPushWon: boolean }

const BRANCH_HOLDS_THE_PACKAGE: BranchUpdate = { _tag: "BranchHoldsThePackage" }

const inPublicationWords = (failure: StepFailure | ResultsMerged): ResultsMerged | PublicationFailed =>
  failure._tag === "ResultsMerged" ? failure : new PublicationFailed({ cause: failure })

const withRedactedTailOfTheSentence = (failure: StepFailure | ResultsMerged): StepFailure | ResultsMerged =>
  failure._tag === "ResultsMerged" ? failure : new PublicationRefused({ message: failureText(failure.message) })

export class Publisher extends Context.Service<Publisher, {
  readonly publish: (request: {
    readonly record: RunRecord
    readonly packageDirectory: string
  }) => Effect.Effect<{ readonly pr_url: string }, ResultsMerged | PublicationFailed>
}>()("ultrafuzz/Publisher") {
  static readonly layer: Layer.Layer<Publisher, never, Git | GitHubCli | FileSystem.FileSystem> = Layer.effect(
    Publisher,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const git = yield* Git
      const gh = yield* GitHubCli

      const gitForPublication = (call: Omit<GitCall, "use">) => git.run({ ...call, use: "results-publication" })

      const temporaryDirectory = Effect.acquireRelease(
        fs.makeTempDirectory({ prefix: "ultrafuzz-publish-" }),
        (path) => fs.remove(path, { recursive: true, force: true }).pipe(failInSystemWords, Effect.orDie, Effect.timeoutOption(TREE_REMOVAL_LIMIT))
      )

      const packageFilesBelow: (root: string, prefix: string) => Effect.Effect<Array<string>, PublicationRefused | FileSystemFailure> = Effect.fn(
        "Publisher.packageFilesBelow"
      )(
        function*(root, prefix) {
          const found: Array<string> = []
          for (const entry of yield* fs.readDirectoryEntries(join(root, prefix))) {
            const path = prefix ? `${prefix}/${entry.name}` : entry.name
            if (!isPathInsideItsRoot(path)) return yield* new PublicationRefused({ message: `Unsafe artifact path: ${path}` })
            if (entry.type === "Directory") found.push(...(yield* packageFilesBelow(root, path)))
            else if (entry.type === "File") found.push(path)
            else return yield* new PublicationRefused({ message: `Cannot publish non-regular artifact: ${path}` })
          }
          return found.sort()
        },
        failInSystemWords
      )

      const targetWithNoLinkOnPath = Effect.fn("Publisher.targetWithNoLinkOnPath")(function*(checkout: string, path: string) {
        if (!isPathInsideItsRoot(path)) return yield* new PublicationRefused({ message: `Unsafe publication path: ${path}` })
        const parts = path.split("/")
        for (let length = 1; length <= parts.length; length++) {
          const info = yield* ifPresent(fs.lstat(join(checkout, ...parts.slice(0, length))))
          if (Option.isNone(info)) continue
          if (info.value.type === "SymbolicLink" || (length < parts.length && info.value.type !== "Directory")) {
            return yield* new PublicationRefused({ message: `Unsafe repository path: ${path}` })
          }
        }
        return join(checkout, path)
      }, failInSystemWords)

      const filesOwnedByRun = Effect.fn("Publisher.filesOwnedByRun")(function*(place: {
        readonly checkout: string
        readonly runDirectory: string
        readonly id: string
      }) {
        const path = yield* targetWithNoLinkOnPath(place.checkout, `${place.runDirectory}/${OWNERSHIP_MANIFEST}`)
        const bytes = yield* ifPresent(fs.readFile(path))
        if (Option.isNone(bytes)) return new Set<string>()
        const manifest = yield* Effect.try({
          try: (): unknown => JSON.parse(textWithByteOrderMarkKept(bytes.value)),
          catch: (cause) => new OwnershipManifestNotJson({ cause })
        })
        if (!isOwnership(manifest) || manifest.run_id !== place.id) {
          return yield* new PublicationRefused({ message: "Existing publication ownership manifest is invalid" })
        }
        return new Set(manifest.files)
      }, failInSystemWords)

      const refuseUnownedCollisions = Effect.fn("Publisher.refuseUnownedCollisions")(function*(plan: {
        readonly checkout: string
        readonly runDirectory: string
        readonly incoming: ReadonlyArray<string>
        readonly owned: ReadonlySet<string>
      }) {
        for (const file of plan.incoming) {
          const destination = yield* targetWithNoLinkOnPath(plan.checkout, `${plan.runDirectory}/${file}`)
          if (Option.isSome(yield* ifPresent(fs.lstat(destination))) && !plan.owned.has(file)) {
            return yield* new PublicationRefused({ message: `Publication would overwrite an external file: ${plan.runDirectory}/${file}` })
          }
        }
      }, failInSystemWords)

      const removeOwnedFilesThatLeftThePackage = Effect.fn("Publisher.removeOwnedFilesThatLeftThePackage")(function*(plan: {
        readonly checkout: string
        readonly runDirectory: string
        readonly incoming: ReadonlyArray<string>
        readonly owned: ReadonlySet<string>
      }) {
        const incoming = new Set(plan.incoming)
        for (const file of plan.owned) {
          if (incoming.has(file)) continue
          const path = yield* targetWithNoLinkOnPath(plan.checkout, `${plan.runDirectory}/${file}`)
          const info = yield* ifPresent(fs.lstat(path))
          if (Option.isNone(info)) continue
          if (info.value.type !== "File") {
            return yield* new PublicationRefused({ message: `Owned artifact is no longer a regular file: ${plan.runDirectory}/${file}` })
          }
          yield* fs.remove(path)
        }
      }, failInSystemWords)

      const writePackageFiles = Effect.fn("Publisher.writePackageFiles")(function*(plan: {
        readonly checkout: string
        readonly runDirectory: string
        readonly incoming: ReadonlyArray<string>
        readonly packageDirectory: string
      }) {
        for (const file of plan.incoming) {
          const destination = yield* targetWithNoLinkOnPath(plan.checkout, `${plan.runDirectory}/${file}`)
          const info = yield* ifPresent(fs.lstat(destination))
          if (Option.isSome(info) && info.value.type !== "File") {
            return yield* new PublicationRefused({ message: `Artifact destination is not a file: ${plan.runDirectory}/${file}` })
          }
          yield* fs.makeDirectory(dirname(destination), { recursive: true })
          yield* fs.writeFile(destination, yield* fs.readFile(join(plan.packageDirectory, file)), { mode: PACKAGE_FILE_MODE })
        }
      }, failInSystemWords)

      const writeOwnershipManifest = Effect.fn("Publisher.writeOwnershipManifest")(function*(plan: {
        readonly checkout: string
        readonly runDirectory: string
        readonly id: string
        readonly incoming: ReadonlyArray<string>
      }) {
        const manifest: typeof Ownership.Type = { schema: OWNERSHIP_SCHEMA, run_id: plan.id, files: plan.incoming }
        const path = yield* targetWithNoLinkOnPath(plan.checkout, `${plan.runDirectory}/${OWNERSHIP_MANIFEST}`)
        yield* fs.makeDirectory(dirname(path), { recursive: true })
        yield* fs.writeFileString(path, `${JSON.stringify(manifest, null, 2)}\n`)
      }, failInSystemWords)

      const stagePackageInRunDirectory = Effect.fn("Publisher.stagePackageInRunDirectory")(function*(place: {
        readonly checkout: string
        readonly runDirectory: string
        readonly id: string
        readonly packageDirectory: string
      }) {
        const { checkout, runDirectory } = place
        const owned = yield* filesOwnedByRun(place)
        const incoming = (yield* packageFilesBelow(place.packageDirectory, "")).filter((file) => file !== OWNERSHIP_MANIFEST)
        yield* refuseUnownedCollisions({ checkout, runDirectory, incoming, owned })
        yield* removeOwnedFilesThatLeftThePackage({ checkout, runDirectory, incoming, owned })
        yield* writePackageFiles({ checkout, runDirectory, incoming, packageDirectory: place.packageDirectory })
        yield* writeOwnershipManifest({ checkout, runDirectory, id: place.id, incoming })
        yield* gitForPublication({ args: ["add", "--force", "--", runDirectory], cwd: checkout })
        const staged = yield* gitForPublication({ args: ["diff", "--cached", "--quiet"], cwd: checkout, allowFailure: true })
        if (staged.code > 1) return yield* new PublicationRefused({ message: `Cannot compare staged artifacts: ${failureText(staged.stderr)}` })
        return { differsFromFetchedFiles: staged.code === 1 }
      })

      const checkOutOnlyRunDirectory = Effect.fn("Publisher.checkOutOnlyRunDirectory")(function*(checkout: string, runDirectory: string) {
        const sparse = yield* gitForPublication({ args: ["sparse-checkout", "set", "--cone", runDirectory], cwd: checkout, allowFailure: true })
        if (sparse.code !== 0) yield* gitForPublication({ args: ["sparse-checkout", "disable"], cwd: checkout, allowFailure: true })
        yield* gitForPublication({ args: ["checkout", "--detach", "--force", "FETCH_HEAD"], cwd: checkout })
      })

      const applyPackageOnNewestRemoteFiles = Effect.fn("Publisher.applyPackageOnNewestRemoteFiles")(function*(work: {
        readonly record: RunRecord
        readonly destination: Destination
        readonly defaultBranch: string
        readonly checkout: string
        readonly packageDirectory: string
      }) {
        const { record, checkout } = work
        const { repository, branch, runDirectory } = work.destination
        const newest = (yield* gh.pullRequestsNewestFirst({ repository, head: branch }))[0]
        const remoteBranch = yield* gitForPublication({ args: ["ls-remote", "--heads", "origin", `refs/heads/${branch}`], cwd: checkout })
        const ref = refToBuildOn({ newest, branch, branchIsOnRemote: remoteBranch.stdout.trim() !== "", defaultBranch: work.defaultBranch })
        yield* gitForPublication({ args: ["fetch", "--no-tags", "origin", ref], cwd: checkout })
        yield* checkOutOnlyRunDirectory(checkout, runDirectory)
        const staged = yield* stagePackageInRunDirectory({ checkout, runDirectory, id: record.id, packageDirectory: work.packageDirectory })
        if (newest?.status === "merged") {
          if (staged.differsFromFetchedFiles) return yield* mergedResultsDiffer({ id: record.id, pr_url: newest.url })
          const unchanged: BranchUpdate = { _tag: "MergedWithTheSameFiles", pr_url: newest.url }
          return unchanged
        }
        if (!staged.differsFromFetchedFiles) return BRANCH_HOLDS_THE_PACKAGE
        yield* gitForPublication({
          args: ["-c", "user.name=Ultrafuzz", "-c", "user.email=ultrafuzz@localhost", "commit", "-m", `Collect run ${record.id}`],
          cwd: checkout
        })
        const push = yield* gitForPublication({ args: ["push", "origin", `HEAD:refs/heads/${branch}`], cwd: checkout, allowFailure: true })
        if (push.code === 0) return BRANCH_HOLDS_THE_PACKAGE
        const rejected: BranchUpdate = { _tag: "PushRejected", output: whatTheCommandSaid(push), aCompetingPushWon: A_COMPETING_PUSH_WON.test(push.stderr) }
        return rejected
      })

      const findOrCreatePullRequest = Effect.fn("Publisher.findOrCreatePullRequest")(function*(work: {
        readonly record: RunRecord
        readonly destination: Destination
        readonly defaultBranch: string
        readonly temporary: string
      }) {
        const { record } = work
        const { repository, branch, runDirectory } = work.destination
        const existing = (yield* gh.pullRequestsNewestFirst({ repository, head: branch }))[0]
        if (existing?.status === "merged") {
          return yield* new PublicationRefused({ message: "Results PR was merged during publication; recollect to verify the merged artifacts" })
        }
        if (existing?.status === "closed") yield* gh.reopenPullRequest({ repository, number: existing.number })
        if (existing !== undefined) return { pr_url: existing.url }
        const bodyFile = join(work.temporary, "body.md")
        yield* failInSystemWords(fs.writeFileString(bodyFile, pullRequestBody(record, runDirectory)))
        const creation = yield* gh.createPullRequest({
          repository,
          head: branch,
          base: work.defaultBranch,
          title: `Run ${record.id}: ${record.label}`,
          bodyFile
        })
        const openedByAnotherCollector = (yield* gh.pullRequestsNewestFirst({ repository, head: branch }))[0]
        if (openedByAnotherCollector !== undefined) return { pr_url: openedByAnotherCollector.url }
        switch (creation._tag) {
          case "Created":
            return { pr_url: creation.url }
          case "Refused":
            return yield* new PublicationRefused({ message: `Result PR creation failed: ${failureText(creation.output)}` })
          case "AnsweredWithoutUrl":
            return yield* new PublicationRefused({ message: "GitHub did not return a result PR URL; retry collection to look it up" })
          default:
            return creation satisfies never
        }
      })

      const pushAndRequest = Effect.fn("Publisher.pushAndRequest")(function*(work: {
        readonly record: RunRecord
        readonly destination: Destination
        readonly defaultBranch: string
        readonly packageDirectory: string
        readonly temporary: string
      }) {
        const checkout = join(work.temporary, "repository")
        yield* gh.cloneWithoutCheckout({ repository: work.destination.repository, destination: checkout })
        for (let attempt = 1;; attempt++) {
          const update = yield* applyPackageOnNewestRemoteFiles({ ...work, checkout })
          if (update._tag === "MergedWithTheSameFiles") return { pr_url: update.pr_url }
          if (update._tag === "BranchHoldsThePackage") break
          if (update.aCompetingPushWon && attempt < PUSH_ATTEMPTS) continue
          return yield* new PublicationRefused({ message: `Result publication push failed: ${failureText(update.output)}` })
        }
        return yield* findOrCreatePullRequest(work)
      })

      const publish = Effect.fn("Publisher.publish")(function*(request: { readonly record: RunRecord; readonly packageDirectory: string }) {
        const { record } = request
        const destination = yield* Effect.fromResult(destinationOf(record))
        const repository = yield* gh.viewRepository(destination.repository)
        if (!repository.isPrivate) return yield* new PublicationRefused({ message: "Results repository must be private" })
        const { defaultBranch } = repository
        if (defaultBranch === undefined) return yield* new PublicationRefused({ message: "Results repository must have an initialized default branch" })
        const packageDirectory = resolve(request.packageDirectory)
        if ((yield* failInSystemWords(fs.lstat(packageDirectory))).type === "SymbolicLink") {
          return yield* new PublicationRefused({ message: "Artifact directory cannot be a symbolic link" })
        }
        const temporary = yield* failInSystemWords(temporaryDirectory)
        return yield* Effect.mapError(pushAndRequest({ record, destination, defaultBranch, packageDirectory, temporary }), withRedactedTailOfTheSentence)
      }, (publishing) => Effect.mapError(publishing, inPublicationWords), Effect.scoped)

      return Publisher.of({ publish })
    })
  )
}
