import { Duration, Effect, Exit, Predicate, Schedule, Schema } from "effect"
import lockfile from "proper-lockfile"

export class LockBusy extends Schema.TaggedError<LockBusy>()("LockBusy", { file: Schema.String }) {
  override get message() {
    return "Lock file is already being held"
  }
}

export class LockFailed extends Schema.TaggedError<LockFailed>()("LockFailed", {
  file: Schema.String,
  reason: Schema.String,
  code: Schema.optional(Schema.String),
  cause: Schema.Defect()
}) {
  override get message() {
    return this.reason
  }
}

export interface LockPolicy {
  readonly stale: Duration.Input
  readonly update: Duration.Input
  readonly retries: number
  readonly every: Duration.Input
}

export const registryPolicy: LockPolicy = { stale: "10 seconds", update: "5 seconds", retries: 50, every: "20 millis" }

export const operationPolicy: LockPolicy = { stale: "30 seconds", update: "10 seconds", retries: 120, every: "250 millis" }

const RELEASE_LIMIT: Duration.Input = "10 seconds"

const systemCode = (cause: unknown): string | undefined =>
  Predicate.hasProperty(cause, "code") && Predicate.isString(cause.code) ? cause.code : undefined

const failed = (file: string, cause: unknown): LockFailed =>
  new LockFailed({ file, reason: cause instanceof Error ? cause.message : String(cause), code: systemCode(cause), cause })

const refused = (file: string, cause: unknown): LockBusy | LockFailed =>
  systemCode(cause) === "ELOCKED" ? new LockBusy({ file }) : failed(file, cause)

export const lock = Effect.fn("Lock.lock")((file: string, policy: LockPolicy) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        lockfile.lock(file, {
          realpath: false,
          stale: Duration.toMillis(policy.stale),
          update: Duration.toMillis(policy.update),
          retries: 0
        }),
      catch: (cause) => refused(file, cause)
    }),
    (release, exit) => {
      const released = Effect.tryPromise({ try: () => release(), catch: (cause) => failed(file, cause) })
      return (Exit.isSuccess(exit) ? Effect.orDie(released) : Effect.ignore(released)).pipe(Effect.timeoutOption(RELEASE_LIMIT))
    }
  ).pipe(
    Effect.retry({ times: policy.retries, schedule: Schedule.spaced(policy.every) }),
    Effect.asVoid
  )
)
