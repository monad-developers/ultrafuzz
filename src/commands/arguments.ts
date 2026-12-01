import { resolve } from "node:path"
import { Effect, FileSystem, Option, Predicate, Schema, SchemaGetter, SchemaIssue } from "effect"
import { failInSystemWords } from "../files"
import { InvalidRunId, isRunId } from "../store"
import { EXECUTORS, ExecutorName, Harness, HARNESSES, type LaunchInput } from "../types"

export class ArgumentRefused extends Schema.TaggedError<ArgumentRefused>()("ArgumentRefused", { message: Schema.String }) {}

const sentenceOf = (thrown: unknown): string => thrown instanceof Error ? thrown.message : String(thrown)

const standardIssues = SchemaIssue.makeFormatterStandardSchemaV1()

const inTheWordsOfItsCheck = (error: Schema.SchemaError): ArgumentRefused =>
  new ArgumentRefused({ message: standardIssues(error.issue).issues[0]?.message ?? error.message })

const DecimalDigits = Schema.String.check(Schema.isPattern(/^[0-9]+$/))

const PositiveInteger = DecimalDigits.pipe(
  Schema.decodeTo(Schema.Number.check(Schema.makeFilter((value: number) => Number.isInteger(value) && value > 0)), {
    decode: SchemaGetter.transform((digits: string) => Number(digits)),
    encode: SchemaGetter.transform((value: number) => String(value))
  })
)

const decodePositiveInteger = Schema.decodeUnknownOption(PositiveInteger)

export const positiveInteger = Effect.fn("Arguments.positiveInteger")(function*(flag: string, given: Option.Option<string>) {
  if (Option.isNone(given)) return Option.none<number>()
  const decoded = decodePositiveInteger(given.value)
  if (Option.isNone(decoded)) return yield* new ArgumentRefused({ message: `${flag} must be a positive integer.` })
  return decoded
})

const oneOf = <A>(choice: { readonly flag: string; readonly names: ReadonlyArray<string>; readonly decode: (given: string) => Option.Option<A> }) =>
  Effect.fn(`Arguments.${choice.flag}`)(function*(given: Option.Option<string>) {
    if (Option.isNone(given)) return undefined
    const decoded = choice.decode(given.value)
    if (Option.isNone(decoded)) return yield* new ArgumentRefused({ message: `${choice.flag} must be one of ${choice.names.join(", ")}.` })
    return decoded.value
  })

export const executorName = oneOf({ flag: "--executor", names: EXECUTORS, decode: Schema.decodeUnknownOption(ExecutorName) })

export const harnessName = oneOf({ flag: "--harness", names: HARNESSES, decode: Schema.decodeUnknownOption(Harness) })

export const runId = Effect.fn("Arguments.runId")(function*(id: string) {
  if (!isRunId(id)) return yield* new InvalidRunId({ id })
  return id
})

const INPUT_FIELDS: ReadonlyArray<string> = ["name", "path", "repository", "revision"]

type Fields = Readonly<Record<string, unknown>>

const isNonBlankText = (value: unknown): value is string => Predicate.isString(value) && value.trim() !== ""

const refusedUnless = (holds: (input: Fields) => boolean, sentence: (input: Fields) => string) =>
  Schema.makeFilter((input: Fields) => holds(input) || sentence(input), undefined, true)

const nameOf = (input: Fields): string => String(input["name"])

const InputFields = Schema.Record(Schema.String, Schema.Unknown).annotate({ message: "An input must be an object." }).check(
  refusedUnless((input) => !Array.isArray(input), () => "An input must be an object."),
  refusedUnless(
    (input) => Object.keys(input).every((key) => INPUT_FIELDS.includes(key)),
    () => "Unknown input field; use name, path, repository and revision."
  ),
  refusedUnless(
    (input) => Predicate.isString(input["name"]) && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(input["name"]),
    () => "Input name must be a simple name without slashes."
  ),
  refusedUnless(
    (input) => (input["path"] === undefined) !== (input["repository"] === undefined),
    (input) => `Input ${nameOf(input)} needs exactly one of path or repository.`
  ),
  refusedUnless(
    (input) => input["path"] === undefined || (isNonBlankText(input["path"]) && input["revision"] === undefined),
    (input) => `File input ${nameOf(input)} needs a non-empty path and no revision.`
  ),
  refusedUnless(
    (input) =>
      input["repository"] === undefined ||
      (isNonBlankText(input["repository"]) && (input["revision"] === undefined || isNonBlankText(input["revision"]))),
    (input) => `Repository input ${nameOf(input)} needs a repository and an optional revision.`
  )
)

const AbsolutePath = Schema.String.pipe(
  Schema.decodeTo(Schema.String, { decode: SchemaGetter.transform((path: string) => resolve(path)), encode: SchemaGetter.passthrough() })
)

const FileInput = Schema.Struct({ name: Schema.String, path: AbsolutePath })

const RepositoryInput = Schema.Struct({ name: Schema.String, repository: Schema.String, revision: Schema.optional(Schema.String) })

const InputRecord = InputFields.pipe(
  Schema.decodeTo(Schema.Union([FileInput, RepositoryInput]), {
    decode: SchemaGetter.passthrough({ strict: false }),
    encode: SchemaGetter.passthrough({ strict: false })
  })
)

const refusal = (message: string): SchemaIssue.Issue => new SchemaIssue.InvalidValue({ message })

const parsedAsJson = (text: string) => Effect.try({ try: (): unknown => JSON.parse(text), catch: (cause) => refusal(sentenceOf(cause)) })

const NameEqualsPathOrJson = Schema.String.pipe(
  Schema.decodeTo(Schema.Unknown, {
    decode: SchemaGetter.transformEffect((text: string) => {
      if (text.trimStart().startsWith("{")) return parsedAsJson(text)
      const separator = text.indexOf("=")
      return separator < 1
        ? Effect.fail(refusal("An input must be name=path or a JSON object."))
        : Effect.succeed<unknown>({ name: text.slice(0, separator), path: text.slice(separator + 1) })
    }),
    encode: SchemaGetter.forbidden(() => "An input is not written back as text.")
  })
)

const decodeInputArgument = Schema.decodeUnknownEffect(NameEqualsPathOrJson.pipe(Schema.decodeTo(InputRecord)))

const decodeInputRecord = Schema.decodeUnknownEffect(InputRecord)

export const launchInput = Effect.fn("Arguments.launchInput")(function*(given: unknown) {
  const input: LaunchInput = yield* Effect.mapError(Predicate.isString(given) ? decodeInputArgument(given) : decodeInputRecord(given), inTheWordsOfItsCheck)
  return input
})

const InputsDocument = Schema.Array(Schema.Unknown).annotate({ message: "--inputs must name a JSON file containing an array." })

const decodeInputsDocument = Schema.decodeUnknownEffect(InputsDocument)

export const launchInputsOfFile = Effect.fn("Arguments.launchInputsOfFile")(function*(file: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* failInSystemWords(fs.readFileString(resolve(file)))
  const document = yield* Effect.try({ try: (): unknown => JSON.parse(text), catch: (cause) => new ArgumentRefused({ message: sentenceOf(cause) }) })
  const records = yield* Effect.mapError(decodeInputsDocument(document), inTheWordsOfItsCheck)
  return yield* Effect.forEach(records, launchInput, { concurrency: 1 })
})
