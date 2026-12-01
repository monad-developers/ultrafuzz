import { Context, Effect, Layer, Schema } from "effect"
import { type CommandFailed, type CommandNotCompleted, completedOnHost, firstTwoWordsFailed, whatTheCommandSaid } from "./host-command"
import { type Command, Subprocess } from "./subprocess"

export class GitHubAnswerNotJson extends Schema.TaggedError<GitHubAnswerNotJson>()("GitHubAnswerNotJson", { cause: Schema.Defect() }) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

export class GitHubAnswerIncomplete extends Schema.TaggedError<GitHubAnswerIncomplete>()("GitHubAnswerIncomplete", {
  command: Schema.String,
  fields: Schema.String
}) {
  override get message() {
    return `${this.command} did not return the fields that were asked for (${this.fields}).`
  }
}

export type GitHubCliFailure = CommandFailed | CommandNotCompleted | GitHubAnswerNotJson | GitHubAnswerIncomplete

const REPOSITORY_FIELDS = "isPrivate,defaultBranchRef"

const RepositoryAnswer = Schema.Struct({
  isPrivate: Schema.Boolean,
  defaultBranchRef: Schema.NullOr(Schema.Struct({ name: Schema.String }))
})

const PULL_REQUEST_FIELDS = "number,state,url,mergedAt,baseRefName"

const PullRequestsAnswer = Schema.Array(Schema.Struct({
  number: Schema.Number,
  state: Schema.String,
  url: Schema.String,
  mergedAt: Schema.NullOr(Schema.String),
  baseRefName: Schema.String
}))

const PullRequestUrl = Schema.String.check(Schema.isPattern(/^https:\/\/[^\s]+\/pull\/\d+$/))

const isPullRequestUrl = Schema.is(PullRequestUrl)

export interface Repository {
  readonly isPrivate: boolean
  readonly defaultBranch: string | undefined
}

export interface PullRequest {
  readonly number: number
  readonly url: string
  readonly status: "open" | "closed" | "merged"
  readonly baseBranch: string | undefined
}

export type PullRequestCreation =
  | { readonly _tag: "Created"; readonly url: string }
  | { readonly _tag: "AnsweredWithoutUrl" }
  | { readonly _tag: "Refused"; readonly output: string }

const nonEmpty = (text: string | undefined): string | undefined => text === "" ? undefined : text

const repositoryOf = (answer: typeof RepositoryAnswer.Type): Repository => ({
  isPrivate: answer.isPrivate,
  defaultBranch: nonEmpty(answer.defaultBranchRef?.name)
})

const statusOf = (answer: typeof PullRequestsAnswer.Type[number]): PullRequest["status"] => {
  if (answer.state === "MERGED" || answer.mergedAt) return "merged"
  return answer.state === "CLOSED" ? "closed" : "open"
}

const newestFirst = (a: PullRequest, b: PullRequest): number => b.number - a.number

const pullRequestsOf = (answer: typeof PullRequestsAnswer.Type): Array<PullRequest> =>
  answer
    .map((request): PullRequest => ({ number: request.number, url: request.url, status: statusOf(request), baseBranch: nonEmpty(request.baseRefName) }))
    .sort(newestFirst)

export class GitHubCli extends Context.Service<GitHubCli, {
  readonly viewRepository: (repository: string) => Effect.Effect<Repository, GitHubCliFailure>
  readonly cloneWithoutCheckout: (clone: { readonly repository: string; readonly destination: string }) => Effect.Effect<void, GitHubCliFailure>
  readonly pullRequestsNewestFirst: (
    query: { readonly repository: string; readonly head: string }
  ) => Effect.Effect<Array<PullRequest>, GitHubCliFailure>
  readonly reopenPullRequest: (request: { readonly repository: string; readonly number: number }) => Effect.Effect<void, GitHubCliFailure>
  readonly createPullRequest: (request: {
    readonly repository: string
    readonly head: string
    readonly base: string
    readonly title: string
    readonly bodyFile: string
  }) => Effect.Effect<PullRequestCreation, GitHubCliFailure>
}>()("ultrafuzz/GitHubCli") {
  static readonly layer = Layer.effect(
    GitHubCli,
    Effect.gen(function*() {
      const subprocess = yield* Subprocess

      const completed = (command: Command) => completedOnHost(subprocess, { command })

      const succeeded = Effect.fn("GitHubCli.succeeded")(function*(command: Command) {
        const result = yield* completed(command)
        if (result.code !== 0) return yield* firstTwoWordsFailed(command, result)
        return result
      })

      const answered = Effect.fn("GitHubCli.answered")(function*<S extends Schema.Codec<unknown, unknown, never, never>>(
        question: { readonly command: Command; readonly fields: string; readonly answer: S }
      ) {
        const { stdout } = yield* succeeded([...question.command, "--json", question.fields])
        const parsed = yield* Effect.try({ try: (): unknown => JSON.parse(stdout), catch: (cause) => new GitHubAnswerNotJson({ cause }) })
        return yield* Effect.mapError(
          Schema.decodeUnknownEffect(question.answer)(parsed),
          () => new GitHubAnswerIncomplete({ command: `${question.command[0]} ${question.command[1]} ${question.command[2]}`, fields: question.fields })
        )
      })

      return GitHubCli.of({
        viewRepository: (repository) =>
          Effect.map(answered({ command: ["gh", "repo", "view", repository], fields: REPOSITORY_FIELDS, answer: RepositoryAnswer }), repositoryOf),
        cloneWithoutCheckout: ({ repository, destination }) =>
          Effect.asVoid(succeeded(["gh", "repo", "clone", repository, destination, "--", "--no-checkout", "--filter=blob:none"])),
        pullRequestsNewestFirst: ({ repository, head }) =>
          Effect.map(
            answered({
              command: ["gh", "pr", "list", "--repo", repository, "--head", head, "--state", "all", "--limit", "100"],
              fields: PULL_REQUEST_FIELDS,
              answer: PullRequestsAnswer
            }),
            pullRequestsOf
          ),
        reopenPullRequest: ({ repository, number }) => Effect.asVoid(succeeded(["gh", "pr", "reopen", String(number), "--repo", repository])),
        createPullRequest: Effect.fn("GitHubCli.createPullRequest")(function*({ repository, head, base, title, bodyFile }) {
          const result = yield* completed(["gh", "pr", "create", "--repo", repository, "--head", head, "--base", base, "--title", title, "--body-file", bodyFile])
          if (result.code !== 0) return { _tag: "Refused", output: whatTheCommandSaid(result) }
          const url = result.stdout.trim()
          return isPullRequestUrl(url) ? { _tag: "Created", url } : { _tag: "AnsweredWithoutUrl" }
        })
      })
    })
  )
}
