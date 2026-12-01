import { Effect, Predicate, Schema } from "effect"

export const sentenceOf = (thrown: unknown): string => thrown instanceof Error ? thrown.message : String(thrown)

export const systemCode = (thrown: unknown): string | undefined =>
  Predicate.hasProperty(thrown, "code") && Predicate.isString(thrown.code) ? thrown.code : undefined

export class Thrown extends Schema.TaggedError<Thrown>()("Thrown", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

export const defectAsFailure = Effect.fn("Thrown.defectAsFailure")(<A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.catchDefect(self, (cause) => Effect.fail(new Thrown({ cause })))
)
