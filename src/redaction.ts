import { constants } from "node:buffer"
import { join } from "node:path"
import { gunzipSync, gzipSync } from "node:zlib"
import { validateMnemonic } from "@scure/bip39"
import { wordlist } from "@scure/bip39/wordlists/english.js"
import { Effect, FileSystem, Option, Predicate } from "effect"
import {
  byName,
  directoryHeldOpen,
  failInSystemWords,
  fileHeldOpenIfRegular,
  type FileSystemFailure,
  isText,
  namedByItsPath,
  newFileWithOwnerAndMode,
  type OwnerAndMode,
  TEMPORARY_FILE_REMOVAL_LIMIT
} from "./files"
import { sentenceOf, systemCode } from "./thrown"

const bip39Words = new Set(wordlist)

const publicDevelopmentMnemonics = new Set([
  "test test test test test test test test test test test junk",
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
  "myth like bonus scare over problem client lizard pioneer submit female collect"
])

const anvilDefaultAccountKeys = new Set([
  "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  "8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
  "92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e",
  "4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356",
  "dbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97",
  "2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6"
])

const MIN_SECRET_LENGTH = 8
const NAME_OF_A_CREDENTIAL = /TOKEN|KEY|PASSWORD|SECRET/i

export function environmentSecrets(environment: Record<string, string | undefined> = process.env, alsoCredentials: ReadonlyArray<string> = []): string[] {
  return Object.entries(environment).flatMap(([name, value]) =>
    value !== undefined && value.length >= MIN_SECRET_LENGTH && (NAME_OF_A_CREDENTIAL.test(name) || alsoCredentials.includes(name)) ? [value] : []
  )
}

const LABELLED_PRIVATE_KEY = /((?:private[_ -]?key|secret[_ -]?key)["']?\s*[:=]\s*["']?)(?:0x)?([a-f0-9]{64})\b/gi
const OPENROUTER_KEY = /\bsk-or-v1-[A-Za-z0-9_-]{32,}\b/g
const ANTHROPIC_CREDENTIAL = /\bsk-ant-[a-z]+[0-9]*-[A-Za-z0-9_-]{20,}/g
const OPENAI_SCOPED_KEY = /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/g
const OPENAI_KEY = /\bsk-[A-Za-z0-9_-]{40,}/g
const GOOGLE_API_KEY = /\bAIza[0-9A-Za-z_-]{35}\b/g
const MODAL_TOKEN = /(?<![A-Za-z0-9_-])(?:ak|as)-[A-Za-z0-9]{20,}(?![A-Za-z0-9_-])/g
const JWT_SHAPE = /\b(eyJ[A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+\b/g
const WORD = /\b[a-z]+\b/gi
const ONLY_WHITE_SPACE = /^\s+$/
const MNEMONIC_LENGTHS_LONGEST_FIRST = [24, 21, 18, 15, 12]
const SHORTEST_MNEMONIC = 12
const LONGEST_MNEMONIC = 24

interface Redaction {
  readonly text: string
  readonly count: number
}

const decodedJson = (segment: string): unknown => JSON.parse(Buffer.from(segment, "base64url").toString())

const isSignedTokenHeader = (head: string, body: string): boolean => {
  try {
    const header = decodedJson(head)
    decodedJson(body)
    return Predicate.hasProperty(header, "alg") && typeof header.alg === "string"
  } catch {
    return false
  }
}

export const exactSecretsReplaced = (text: string, secrets: ReadonlyArray<string>): Redaction => {
  const longestFirst = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length)
  return longestFirst.reduce<Redaction>((redacted, secret) => {
    const pieces = redacted.text.split(secret)
    return pieces.length > 1 ? { text: pieces.join("[REDACTED]"), count: redacted.count + pieces.length - 1 } : redacted
  }, { text, count: 0 })
}

const patternsReplaced = (text: string): Redaction => {
  const found = { count: 0 }
  const marked = (marker: string) => (): string => {
    found.count++
    return marker
  }
  const withoutPrivateKeys = text.replace(LABELLED_PRIVATE_KEY, (match, prefix: string, key: string) => {
    if (anvilDefaultAccountKeys.has(key.toLowerCase())) return match
    found.count++
    return `${prefix}[REDACTED PRIVATE KEY]`
  })
  const withoutServiceKeys = [OPENROUTER_KEY, ANTHROPIC_CREDENTIAL, OPENAI_SCOPED_KEY, OPENAI_KEY, GOOGLE_API_KEY, MODAL_TOKEN].reduce(
    (kept, pattern) => kept.replace(pattern, marked("[REDACTED]")),
    withoutPrivateKeys
  )
  const withoutTokens = withoutServiceKeys.replace(JWT_SHAPE, (token, head: string, body: string) => {
    if (!isSignedTokenHeader(head, body)) return token
    found.count++
    return "[REDACTED JWT]"
  })
  return { text: withoutTokens, count: found.count }
}

interface PlacedWord {
  readonly word: string
  readonly start: number
  readonly end: number
}

interface Span {
  readonly start: number
  readonly end: number
}

const mnemonicSpans = (text: string): ReadonlyArray<Span> => {
  const spans: Array<Span> = []
  const run: Array<PlacedWord> = []
  const takeMnemonicOrDropFirstWord = (): void => {
    for (const size of MNEMONIC_LENGTHS_LONGEST_FIRST) {
      if (run.length < size) continue
      const candidate = run.slice(0, size)
      const mnemonic = candidate.map((placed) => placed.word).join(" ")
      if (!validateMnemonic(mnemonic, wordlist)) continue
      const first = candidate.at(0)
      const last = candidate.at(-1)
      if (!publicDevelopmentMnemonics.has(mnemonic) && first !== undefined && last !== undefined) spans.push({ start: first.start, end: last.end })
      run.splice(0, size)
      return
    }
    run.shift()
  }
  const endRun = (): void => {
    while (run.length >= SHORTEST_MNEMONIC) takeMnemonicOrDropFirstWord()
    run.length = 0
  }
  for (const token of text.matchAll(WORD)) {
    const start = token.index
    const end = start + token[0].length
    if (!bip39Words.has(token[0].toLowerCase())) {
      endRun()
      continue
    }
    const previous = run.at(-1)
    if (previous !== undefined && !ONLY_WHITE_SPACE.test(text.slice(previous.end, start))) endRun()
    run.push({ word: token[0].toLowerCase(), start, end })
    if (run.length === LONGEST_MNEMONIC) takeMnemonicOrDropFirstWord()
  }
  endRun()
  return spans
}

const mnemonicsReplaced = (text: string): Redaction => {
  const spans = mnemonicSpans(text)
  return {
    text: [...spans].reverse().reduce((kept, span) => `${kept.slice(0, span.start)}[REDACTED MNEMONIC]${kept.slice(span.end)}`, text),
    count: spans.length
  }
}

export function redactText(text: string, secrets: string[] = []): { text: string; count: number } {
  const exact = exactSecretsReplaced(text, secrets)
  const patterns = patternsReplaced(exact.text)
  const mnemonics = mnemonicsReplaced(patterns.text)
  return { text: mnemonics.text, count: exact.count + patterns.count + mnemonics.count }
}

export const redactedSentence = (failure: unknown): string => redactText(sentenceOf(failure), environmentSecrets()).text

const REDACTION_TEMPORARY = /\.ultrafuzz-redact-\d+\.tmp$/

export const isRedactionTemporary = (path: string): boolean => REDACTION_TEMPORARY.test(path)

const redactionTemporaryPath = (path: string): string => `${path}.ultrafuzz-redact-${process.pid}.tmp`

export type Unpacked =
  | { readonly _tag: "Unpacked"; readonly bytes: Buffer }
  | { readonly _tag: "NoGzip" }
  | { readonly _tag: "LongerThanTheLimit" }

const OUTPUT_ABOVE_ITS_LIMIT = "ERR_BUFFER_TOO_LARGE"

export const gunzippedUpTo = (bytes: Buffer, limitBytes: number): Unpacked => {
  try {
    return { _tag: "Unpacked", bytes: gunzipSync(bytes, { maxOutputLength: limitBytes }) }
  } catch (cause) {
    return { _tag: systemCode(cause) === OUTPUT_ABOVE_ITS_LIMIT ? "LongerThanTheLimit" : "NoGzip" }
  }
}

const gunzipped = (bytes: Buffer): Option.Option<Buffer> => {
  const unpacked = gunzippedUpTo(bytes, constants.MAX_LENGTH)
  return unpacked._tag === "Unpacked" ? Option.some(unpacked.bytes) : Option.none()
}

export const asBuffer = (bytes: Uint8Array): Buffer => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)

type OutputKind = "file" | "symlink" | "other"

export interface OutputEntry {
  readonly path: string
  readonly kind: OutputKind
}

const kindOf = (type: FileSystem.File.Type): OutputKind => type === "File" ? "file" : type === "SymbolicLink" ? "symlink" : "other"

export type WalkStep = "continue" | "stop"

const inNameOrder = <Entry extends { readonly name: string }>(listed: ReadonlyArray<Entry>): Array<Entry> =>
  [...listed].sort((a, b) => a.name.localeCompare(b.name) || byName(a, b))

export const eachOutputInNameOrder = <E, R>(
  root: string,
  visit: (entry: OutputEntry) => Effect.Effect<WalkStep, E, R>
): Effect.Effect<WalkStep, E | FileSystemFailure, R | FileSystem.FileSystem> => {
  const below: (prefix: string) => Effect.Effect<WalkStep, E | FileSystemFailure, R | FileSystem.FileSystem> = Effect.fn("Redaction.eachOutputInNameOrder")(
    function*(prefix: string) {
      const fs = yield* FileSystem.FileSystem
      const listed = yield* failInSystemWords(fs.readDirectoryEntries(join(root, prefix)))
      for (const entry of inNameOrder(listed)) {
        const path = prefix ? `${prefix}/${entry.name}` : entry.name
        const step = entry.type === "Directory" ? yield* below(path) : yield* visit({ path, kind: kindOf(entry.type) })
        if (step === "stop") return "stop"
      }
      return "continue"
    }
  )
  return below("")
}

interface Decoded {
  readonly text: string
  readonly encoding: "utf8" | "latin1"
  readonly insideGzip: boolean
}

const decodedForRedaction = (bytes: Buffer, path: string): Decoded => {
  const unpacked = path.endsWith(".gz") ? gunzipped(bytes) : Option.none()
  const content = Option.getOrElse(unpacked, () => bytes)
  const encoding = isText(content) ? "utf8" : "latin1"
  return { text: content.toString(encoding), encoding, insideGzip: Option.isSome(unpacked) }
}

const encodedAsBefore = (text: string, decoded: Decoded): Buffer => {
  const content = Buffer.from(text, decoded.encoding)
  return decoded.insideGzip ? gzipSync(content) : content
}

interface FileBelow {
  readonly held: string
  readonly name: string
}

const replacedWhole = Effect.fn("Redaction.replacedWhole")(function*(file: FileBelow, replacement: { readonly content: Buffer; readonly like: OwnerAndMode }) {
  const fs = yield* FileSystem.FileSystem
  const path = join(file.held, file.name)
  const temporary = redactionTemporaryPath(path)
  yield* fs.remove(temporary, { force: true })
  yield* newFileWithOwnerAndMode(temporary, replacement).pipe(
    Effect.andThen(fs.rename(temporary, path)),
    Effect.onError(() => fs.remove(temporary, { force: true }).pipe(Effect.timeoutOption(TEMPORARY_FILE_REMOVAL_LIMIT), Effect.ignore)),
    Effect.uninterruptible
  )
}, failInSystemWords)

const CODES_OF_AN_ENTRY_THAT_CHANGED = new Set(["ELOOP", "ENOTDIR", "ENOENT", "ENXIO"])

const changedSinceItWasListed = (failure: FileSystemFailure): boolean => failure.code !== undefined && CODES_OF_AN_ENTRY_THAT_CHANGED.has(failure.code)

const unlessItChanged = <A, R>(opened: Effect.Effect<A, FileSystemFailure, R>) =>
  Effect.catchIf(Effect.asSome(opened), changedSinceItWasListed, () => Effect.succeedNone)

const regularFileBelow = (file: FileBelow) => Effect.map(unlessItChanged(fileHeldOpenIfRegular(join(file.held, file.name))), Option.flatten)

export const exactSecretsReplacedInFile = Effect.fn("Redaction.exactSecretsReplacedInFile")(function*(file: FileBelow, secrets: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const opened = yield* regularFileBelow(file)
  if (Option.isNone(opened)) return 0
  const decoded = decodedForRedaction(asBuffer(yield* failInSystemWords(fs.readFile(opened.value.path))), file.name)
  const replaced = exactSecretsReplaced(decoded.text, secrets)
  if (replaced.count > 0) yield* replacedWhole(file, { content: encodedAsBefore(replaced.text, decoded), like: opened.value })
  return replaced.count
}, Effect.scoped)

export const redactDirectory = Effect.fn("Redaction.redactDirectory")(function*(pass: {
  readonly root: string
  readonly secrets: ReadonlyArray<string>
  readonly stopBeforeNextFile: Effect.Effect<boolean>
  readonly onReplaced?: (path: string, count: number) => void
}) {
  const fs = yield* FileSystem.FileSystem
  const found = { count: 0 }
  const namedBelowTheRoot = (held: string, path: string) => namedByItsPath(join(pass.root, path), held)

  const redactOne = Effect.fn("Redaction.redactOne")(function*(file: FileBelow, path: string) {
    const opened = yield* regularFileBelow(file)
    if (Option.isNone(opened)) return
    const read = Effect.mapError(failInSystemWords(fs.readFile(opened.value.path)), namedBelowTheRoot(opened.value.path, path))
    const decoded = decodedForRedaction(asBuffer(yield* read), path)
    const redacted = redactText(decoded.text, [...pass.secrets])
    if (redacted.count === 0) return
    found.count += redacted.count
    yield* replacedWhole(file, { content: encodedAsBefore(redacted.text, decoded), like: opened.value })
    pass.onReplaced?.(path, redacted.count)
  }, Effect.scoped)

  const below: (held: string, prefix: string) => Effect.Effect<WalkStep, FileSystemFailure, FileSystem.FileSystem> = Effect.fn("Redaction.redactBelow")(
    function*(held: string, prefix: string) {
      const directoryBelow = Effect.fn("Redaction.directoryBelow")(function*(name: string, path: string) {
        const inner = yield* unlessItChanged(directoryHeldOpen(join(held, name)))
        return Option.isNone(inner) ? "continue" : yield* Effect.mapError(below(inner.value, path), namedBelowTheRoot(inner.value, path))
      }, Effect.scoped)
      for (const entry of inNameOrder(yield* failInSystemWords(fs.readDirectoryEntries(held)))) {
        const path = prefix ? `${prefix}/${entry.name}` : entry.name
        if (entry.type === "Directory") {
          if ((yield* directoryBelow(entry.name, path)) === "stop") return "stop"
          continue
        }
        if (yield* pass.stopBeforeNextFile) return "stop"
        if (entry.type === "File" && !isRedactionTemporary(path)) yield* redactOne({ held, name: entry.name }, path)
      }
      return "continue"
    }
  )

  yield* Effect.scoped(Effect.flatMap(directoryHeldOpen(pass.root), (held) => Effect.mapError(below(held, ""), namedBelowTheRoot(held, ""))))
  return found.count
})
