import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect, test } from "bun:test"
import { join } from "node:path"
import { gunzipSync, gzipSync } from "node:zlib"
import { Clock, Effect, FileSystem, Option, PlatformError } from "effect"
import { directoryHeldOpen } from "../src/files"
import { environmentSecrets, exactSecretsReplacedInFile, isRedactionTemporary, redactDirectory, redactText } from "../src/redaction"
import { collectedOutputs, redactedInPlace } from "./support/artifacts"
import * as it from "./support/effect"
import { TestTime } from "./support/time"

const live = it.liveLayer(BunFileSystem.layer)
const timed = it.layer(BunFileSystem.layer)

const DEVELOPMENT_MNEMONIC = "test test test test test test test test test test test junk"
const ANVIL_FIRST_KEY = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"

const bytes = (...parts: ReadonlyArray<string | ReadonlyArray<number>>): Uint8Array =>
  Buffer.concat(parts.map((part) => typeof part === "string" ? Buffer.from(part, "latin1") : Buffer.from(part)))

live("an exact secret is replaced even when it is a public development fixture", () =>
  Effect.sync(() => {
    expect(redactText(`seed: ${DEVELOPMENT_MNEMONIC}`)).toEqual({ text: `seed: ${DEVELOPMENT_MNEMONIC}`, count: 0 })
    expect(redactText(`seed: ${DEVELOPMENT_MNEMONIC}`, [DEVELOPMENT_MNEMONIC])).toEqual({ text: "seed: [REDACTED]", count: 1 })
    expect(redactText(`private_key: 0x${ANVIL_FIRST_KEY}`)).toEqual({ text: `private_key: 0x${ANVIL_FIRST_KEY}`, count: 0 })
    expect(redactText(`private_key: 0x${ANVIL_FIRST_KEY}`, [ANVIL_FIRST_KEY])).toEqual({ text: "private_key: 0x[REDACTED]", count: 1 })
  }))

live("of two exact secrets where one holds the other, the longer one is replaced whole, and an empty or repeated one counts for nothing", () =>
  Effect.sync(() => {
    expect(redactText("a long-secret-value and a secret", ["secret", "long-secret-value", "", "secret"])).toEqual({ text: "a [REDACTED] and a [REDACTED]", count: 2 })
  }))

live("a binary file is redacted by exact bytes", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { source } = yield* collectedOutputs
    const binary = join(source, "raw/data.bin")
    yield* fs.writeFile(binary, bytes("bin", [0], "ary known-secret ", [0xff, 0xfe, 0x80], " end known-secret", [0xc3]))
    yield* fs.chmod(binary, 0o640)
    expect(yield* redactedInPlace(source, ["known-secret"])).toBe(2)
    expect([...(yield* fs.readFile(binary))]).toEqual([...bytes("bin", [0], "ary [REDACTED] ", [0xff, 0xfe, 0x80], " end [REDACTED]", [0xc3])])
    expect((yield* fs.stat(binary)).mode & 0o777).toBe(0o640)
  }))

live("a gzip file is redacted inside, and a file with that name that is no gzip file is redacted as it is", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { source } = yield* collectedOutputs
    yield* fs.writeFile(join(source, "raw/packed.bin.gz"), gzipSync(bytes("known-secret", [0, 0xff], "tail")))
    yield* fs.writeFileString(join(source, "raw/fake.gz"), "not really gzip known-secret\n")
    yield* fs.writeFile(join(source, "raw/clean.txt.gz"), gzipSync("nothing to find\n"))
    const cleanBefore = yield* fs.readFile(join(source, "raw/clean.txt.gz"))
    expect(yield* redactedInPlace(source, ["known-secret"])).toBe(2)
    expect([...gunzipSync(yield* fs.readFile(join(source, "raw/packed.bin.gz")))]).toEqual([...bytes("[REDACTED]", [0, 0xff], "tail")])
    expect(yield* fs.readFileString(join(source, "raw/fake.gz"))).toBe("not really gzip [REDACTED]\n")
    expect([...(yield* fs.readFile(join(source, "raw/clean.txt.gz")))]).toEqual([...cleanBefore])
  }))

live("a redaction pass that meets a file it cannot read fails in the words of the system and leaves no temporary file", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { source } = yield* collectedOutputs
    yield* fs.writeFileString(join(source, "raw/a-first.txt"), "known-secret\n")
    yield* fs.writeFileString(join(source, "raw/locked.txt"), "known-secret\n")
    yield* fs.chmod(join(source, "raw/locked.txt"), 0)
    const failure = yield* Effect.flip(redactedInPlace(source, ["known-secret"]))
    yield* fs.chmod(join(source, "raw/locked.txt"), 0o600)
    expect(String(failure.cause)).toBe(`Error: EACCES: permission denied, open '${join(source, "raw/locked.txt")}'`)
    expect(yield* fs.readFileString(join(source, "raw/a-first.txt"))).toBe("[REDACTED]\n")
    expect((yield* fs.readDirectory(join(source, "raw"))).sort()).toEqual(["a-first.txt", "locked.txt", "report.md", "transcript.jsonl"])
  }))

timed("the removal of the temporary file of a redacted file that could not be put in place is given up after 10 seconds, and the failure stays", () =>
  Effect.gen(function*() {
    const time = yield* TestTime
    const fs = yield* FileSystem.FileSystem
    const { source } = yield* collectedOutputs
    yield* fs.writeFileString(join(source, "raw/a-first.txt"), "known-secret\n")
    const renames = { refused: 0 }
    const refusedRename = Effect.suspend(() => {
      renames.refused++
      return Effect.fail(PlatformError.systemError({
        _tag: "Unknown",
        module: "FileSystem",
        method: "rename",
        cause: Object.assign(new Error("ENOSPC: no space left on device, rename"), { code: "ENOSPC" })
      }))
    })
    const whoseTemporaryFileStays: FileSystem.FileSystem = {
      ...fs,
      rename: (from, to) => isRedactionTemporary(from) ? refusedRename : fs.rename(from, to),
      remove: (path, options) => renames.refused > 0 && isRedactionTemporary(path) ? Effect.never : fs.remove(path, options)
    }
    const started = yield* Clock.currentTimeMillis
    const pass = Effect.flip(Effect.provideService(redactedInPlace(source, ["known-secret"]), FileSystem.FileSystem, whoseTemporaryFileStays))
    const failure = yield* time.pace(pass, 10_000)
    expect(failure.message).toBe("ENOSPC: no space left on device, rename")
    expect((yield* Clock.currentTimeMillis) - started).toBe(10_000)
    expect(yield* fs.readFileString(join(source, "raw/a-first.txt"))).toBe("known-secret\n")
  }))

const linkOnceInPlaceOf = (fs: FileSystem.FileSystem, swap: { readonly path: string; readonly target: string }) => {
  const made = { times: 0 }
  return Effect.suspend(() => made.times++ > 0 ? Effect.void : Effect.andThen(fs.rename(swap.path, `${swap.path}.moved`), fs.symlink(swap.target, swap.path)))
}

const VALID_MNEMONIC = "legal winner thank year wave sausage worth useful legal winner thank yellow"

const TWELVE_WORDS_THAT_ARE_NO_MNEMONIC = "abandon ".repeat(12).trim()

const KEY_OF_64_HEX_DIGITS = "9".repeat(64)

test("a valid mnemonic is redacted, and the public development mnemonic and twelve words that are no mnemonic stay", () => {
  expect(redactText(`${VALID_MNEMONIC}\n${DEVELOPMENT_MNEMONIC}\n${TWELVE_WORDS_THAT_ARE_NO_MNEMONIC}`)).toEqual({
    text: `[REDACTED MNEMONIC]\n${DEVELOPMENT_MNEMONIC}\n${TWELVE_WORDS_THAT_ARE_NO_MNEMONIC}`,
    count: 1
  })
})

test("a private key is redacted behind its label, with 0x or without, and a hash without such a label and the first Anvil key stay", () => {
  const kept = `hash: ${KEY_OF_64_HEX_DIGITS}\nprivate_key: 0x${ANVIL_FIRST_KEY}`
  expect(redactText(`private_key: 0x${KEY_OF_64_HEX_DIGITS}\nprivate_key: ${KEY_OF_64_HEX_DIGITS}\n${kept}`)).toEqual({
    text: `private_key: [REDACTED PRIVATE KEY]\nprivate_key: [REDACTED PRIVATE KEY]\n${kept}`,
    count: 2
  })
})

test("an exact secret of the caller is redacted beside the secrets that the patterns find, and each one counts", () => {
  const text = `${VALID_MNEMONIC}\nprivate_key: 0x${KEY_OF_64_HEX_DIGITS}\nknown-secret`
  expect(redactText(text, ["known-secret"])).toEqual({ text: "[REDACTED MNEMONIC]\nprivate_key: [REDACTED PRIVATE KEY]\n[REDACTED]", count: 3 })
})

test("a Google key, a Modal token ID, a Modal token secret and a signed token are redacted, and text that only starts like a signed token stays", () => {
  const signed = `${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from('{"sub":"user"}').toString("base64url")}.abcdef0123456789`
  expect(redactText(`AIza${"a".repeat(35)} ak-${"x".repeat(30)} as-${"y".repeat(30)} ${signed} eyJbad.notjson.signature`)).toEqual({
    text: "[REDACTED] [REDACTED] [REDACTED] [REDACTED JWT] eyJbad.notjson.signature",
    count: 4
  })
})

test("an OpenRouter key is redacted without the launch environment, and the first letters of such a key in a sentence stay", () => {
  expect(redactText(`Bearer sk-or-v1-${"a1".repeat(32)}`)).toEqual({ text: "Bearer [REDACTED]", count: 1 })
  expect(redactText("Set sk-or-v1-... in your environment").count).toBe(0)
})

test("an Anthropic credential of each kind is redacted without the launch environment, with the hyphens and underscores of its body", () => {
  const apiKey = `sk-ant-api03-${"aB3_x-".repeat(15)}AA`
  const subscriptionToken = `sk-ant-oat01-${"Zy9-".repeat(24)}`
  const adminKey = `sk-ant-admin01-${"Kq2_".repeat(24)}`
  expect(redactText(`x-api-key: ${apiKey}`)).toEqual({ text: "x-api-key: [REDACTED]", count: 1 })
  expect(redactText(`CLAUDE_CODE_OAUTH_TOKEN=${subscriptionToken}\n`)).toEqual({ text: "CLAUDE_CODE_OAUTH_TOKEN=[REDACTED]\n", count: 1 })
  expect(redactText(`{"key":"${adminKey}"}`)).toEqual({ text: '{"key":"[REDACTED]"}', count: 1 })
  expect(redactText("Set sk-ant-api03-... in your environment").count).toBe(0)
})

test("an Anthropic credential that is shorter than a plain OpenAI key is redacted by its own shape: a body of 20 characters goes and a body of 19 stays", () => {
  const atTheFloor = `sk-ant-api03-${"aB3_".repeat(5)}`
  const underTheFloor = `sk-ant-api03-${"aB3_".repeat(4)}aB3`
  expect(atTheFloor.length - "sk-".length).toBeLessThan(40)
  expect(redactText(`x-api-key: ${atTheFloor}`)).toEqual({ text: "x-api-key: [REDACTED]", count: 1 })
  expect(redactText(`CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-${"Zy9-".repeat(5)}`)).toEqual({ text: "CLAUDE_CODE_OAUTH_TOKEN=[REDACTED]", count: 1 })
  expect(redactText(`x-api-key: ${underTheFloor}`)).toEqual({ text: `x-api-key: ${underTheFloor}`, count: 0 })
})

test("an OpenAI key of each shape is redacted without the launch environment: project, service account, admin and the plain form of 40 characters or more", () => {
  const body = "Qw7_Er5-Ty4u".repeat(10)
  for (const key of [`sk-proj-${body}`, `sk-svcacct-${body}`, `sk-admin-${body}`, `sk-${"Ty4uQw7e".repeat(6)}`, `sk-${"a".repeat(40)}`, `sk-proj-${"b".repeat(20)}`]) {
    expect([key, redactText(`Authorization: Bearer ${key}`)]).toEqual([key, { text: "Authorization: Bearer [REDACTED]", count: 1 }])
    expect([key, redactText(`OPENAI_API_KEY="${key}", next`)]).toEqual([key, { text: 'OPENAI_API_KEY="[REDACTED]", next', count: 1 }])
  }
})

test("an OpenAI key of each scoped prefix is redacted by its own shape when it is shorter than the plain form: a body of 20 characters goes and a body of 19 stays", () => {
  for (const prefix of ["sk-proj-", "sk-svcacct-", "sk-admin-"]) {
    const atTheFloor = `${prefix}${"Qw7_".repeat(5)}`
    const underTheFloor = `${prefix}${"Qw7_".repeat(4)}Qw7`
    expect(atTheFloor.length - "sk-".length).toBeLessThan(40)
    expect([prefix, redactText(`Authorization: Bearer ${atTheFloor}`)]).toEqual([prefix, { text: "Authorization: Bearer [REDACTED]", count: 1 }])
    expect([prefix, redactText(`Authorization: Bearer ${underTheFloor}`)]).toEqual([prefix, { text: `Authorization: Bearer ${underTheFloor}`, count: 0 }])
  }
})

test("the patterns of the provider keys leave ordinary words alone: a package name, a short name, a slug and a word that only ends like a key prefix", () => {
  const texts = [
    "pip install sk-learn and scikit-learn",
    "the sk-proj-alpha board and the sk-admin-panel page",
    `sk-${"a".repeat(39)}`,
    "sk-ant-api03-short",
    "see task-proj-0123456789abcdefghijklmnopqrstuvwxyz0123456789 in the tracker",
    `risk-${"a".repeat(48)}`,
    "https://example.org/findings/a-flask-proj-with-a-very-long-name-that-goes-on-and-on-for-a-while"
  ]
  expect(texts.map((text) => redactText(text))).toEqual(texts.map((text) => ({ text, count: 0 })))
})

test("the pattern of an OpenRouter key keeps its replacement beside the patterns of the other providers", () => {
  const openRouter = `sk-or-v1-${"a1".repeat(32)}`
  const anthropic = `sk-ant-api03-${"aB3_".repeat(20)}`
  const openai = `sk-proj-${"Qw7_".repeat(30)}`
  expect(redactText(`${openRouter} ${anthropic} ${openai}`)).toEqual({ text: "[REDACTED] [REDACTED] [REDACTED]", count: 3 })
})

test("the pattern of a Modal token leaves words with hyphens alone", () => {
  const texts = [
    "See https://example.org/findings/shares-can-be-used-as-collateral-without-a-health-check",
    "treats-as-settled-any-pending-withdrawal",
    "the-loan-is-marked-ak-collateralised-before-the-check-runs",
    "known_as-abcdefghijklmnopqrstuvwxyz"
  ]
  expect(texts.map((text) => redactText(text))).toEqual(texts.map((text) => ({ text, count: 0 })))
})

test("the pattern of a Modal token finds a token ID and a token secret in each usual place", () => {
  const id = `ak-${"A1b2C3d4E5".repeat(2)}xy`
  const secret = `as-${"Z9y8X7w6V5".repeat(2)}uv`
  const places = [`MODAL_TOKEN_ID=${id}`, `token_secret: "${secret}"`, `'${secret}'`, `(${id})`, `id ${id}, secret ${secret}.`, `${id}\n${secret}`]
  for (const text of places) {
    const result = redactText(text)
    expect(result.text).not.toContain(id.slice(3))
    expect(result.text).not.toContain(secret.slice(3))
    expect([text, result.count]).toEqual([text, text.split(/a[ks]-[A-Z]/).length - 1])
  }
})

test("a value of the host environment whose variable the caller names is a secret too, whatever the name, when it has eight characters or more", () => {
  const environment = { MODEL_ACCESS: "12345678", OTHER_ACCESS: "abcdefgh", SHORT_ACCESS: "1234567", GH_TOKEN: "ghp_example", UNSET_ACCESS: undefined }
  expect(environmentSecrets(environment).sort()).toEqual(["ghp_example"])
  expect(environmentSecrets(environment, ["MODEL_ACCESS", "SHORT_ACCESS", "UNSET_ACCESS", "ABSENT"]).sort()).toEqual(["12345678", "ghp_example"])
})

test("a value of the host environment is a secret only when its variable names a credential and it has eight characters or more", () => {
  const environment = {
    KEYTIMEOUT: "1",
    TOKENIZERS_PARALLELISM: "false",
    ANSIBLE_HOST_KEY_CHECKING: "False",
    PASSWORD_STORE_CLIP_TIME: "45",
    SHORT_SECRET: "1234567",
    OPENROUTER_API_KEY: "sk-or-v1-example",
    MODAL_TOKEN_ID: "ak-example-id",
    MODAL_TOKEN_SECRET: "as-example-secret",
    GH_TOKEN: "ghp_example",
    GITHUB_TOKEN: "github_pat_example",
    AWS_SECRET_ACCESS_KEY: "aws-secret-example",
    DB_PASSWORD: "12345678",
    PATH: "/usr/bin:/bin",
    HOME: "/home/operator",
    EMPTY_KEY: "",
    UNSET_TOKEN: undefined
  }
  expect(environmentSecrets(environment).sort()).toEqual([
    "12345678",
    "ak-example-id",
    "as-example-secret",
    "aws-secret-example",
    "ghp_example",
    "github_pat_example",
    "sk-or-v1-example"
  ])
})

test("an exact secret of the caller is redacted also when it is shorter than eight characters", () => {
  expect(redactText("key=short", ["short"]).text).toBe("key=[REDACTED]")
})

const SECRET_FILES = ["a.txt", "b.txt", "c.txt"]

const stoppedBeforeTheThirdFile = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const { source } = yield* collectedOutputs
  for (const name of SECRET_FILES) yield* fs.writeFileString(join(source, name), "known-secret\n")
  yield* fs.chmod(join(source, "a.txt"), 0o644)
  const inodes = Effect.forEach([...SECRET_FILES, "prompt.txt"], (name) => Effect.map(fs.stat(join(source, name)), (info) => Option.getOrThrow(info.ino)), { concurrency: 1 })
  const before = yield* inodes
  const asked = { times: 0 }
  const redacted = yield* redactDirectory({ root: source, secrets: ["known-secret"], stopBeforeNextFile: Effect.sync(() => ++asked.times > 2) })
  return { source, redacted, before, after: yield* inodes }
})

live("a redaction pass tells its caller the path and the count of each file that it replaced, and nothing for a file that it left", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { source } = yield* collectedOutputs
    yield* fs.writeFileString(join(source, "prompt.txt"), "Use known-secret to read the fork.\nThen forget known-secret.\n")
    yield* fs.writeFileString(join(source, "raw/notes.txt"), "known-secret\n")
    const replaced: Array<readonly [string, number]> = []
    const all = yield* redactDirectory({
      root: source,
      secrets: ["known-secret"],
      stopBeforeNextFile: Effect.succeed(false),
      onReplaced: (path, count) => {
        replaced.push([path, count])
      }
    })
    expect(replaced).toEqual([["prompt.txt", 2], ["raw/notes.txt", 1]])
    expect(all).toBe(3)
  }))

live("a redaction pass that is told to stop before a file redacts the files before it and leaves that file and the later ones as they are", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { source, redacted } = yield* stoppedBeforeTheThirdFile
    expect(redacted).toBe(2)
    expect(yield* Effect.forEach(SECRET_FILES, (name) => fs.readFileString(join(source, name)), { concurrency: 1 })).toEqual(["[REDACTED]\n", "[REDACTED]\n", "known-secret\n"])
    expect((yield* fs.readDirectory(source)).sort()).toEqual(["a.txt", "b.txt", "c.txt", "prompt.txt", "raw"])
  }))

live("a redacted file is replaced whole by a new file with the mode of the old one, and a file that needs no redaction is not replaced", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { source, before, after } = yield* stoppedBeforeTheThirdFile
    expect(after.map((inode, index) => inode !== before[index])).toEqual([true, true, false, false])
    expect((yield* fs.stat(join(source, "a.txt"))).mode & 0o777).toBe(0o644)
  }))

live("a redaction pass does not write through a link at the name of its temporary file", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { root, source } = yield* collectedOutputs
    const outside = join(root, "outside.txt")
    yield* fs.writeFileString(join(source, "c.txt"), "known-secret\n")
    yield* fs.writeFileString(outside, "untouched")
    yield* fs.symlink(outside, join(source, `c.txt.ultrafuzz-redact-${process.pid}.tmp`))
    expect(yield* redactedInPlace(source, ["known-secret"])).toBe(1)
    expect(yield* fs.readFileString(outside)).toBe("untouched")
    expect(yield* fs.readFileString(join(source, "c.txt"))).toBe("[REDACTED]\n")
  }))

live("a file that takes the name of the temporary file after the pass cleared that name is not written: the pass fails, and a file that shares its content with that name keeps its bytes", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { root, source } = yield* collectedOutputs
    const outside = join(root, "outside.txt")
    const temporary = join(source, `c.txt.ultrafuzz-redact-${process.pid}.tmp`)
    yield* fs.writeFileString(join(source, "c.txt"), "known-secret\n")
    yield* fs.writeFileString(outside, "of another owner\n")
    const taken = { times: 0 }
    const takenOnce = (path: string) => Effect.suspend(() => isRedactionTemporary(path) && taken.times++ === 0 ? fs.link(outside, path) : Effect.void)
    const whereTheNameIsTakenAgain: FileSystem.FileSystem = { ...fs, remove: (path, options) => Effect.tap(fs.remove(path, options), () => takenOnce(path)) }
    const failure = yield* Effect.flip(Effect.provideService(redactedInPlace(source, ["known-secret"]), FileSystem.FileSystem, whereTheNameIsTakenAgain))
    expect(failure).toMatchObject({ code: "EEXIST", message: `EEXIST: file already exists, open '${temporary}'` })
    expect(yield* fs.readFileString(outside)).toBe("of another owner\n")
    expect(yield* fs.readFileString(join(source, "c.txt"))).toBe("known-secret\n")
    expect((yield* fs.readDirectory(source)).sort()).toEqual(["c.txt", "prompt.txt", "raw"])
  }))

live("a file that a link replaces after the pass opened it is not read through the link: the file that was opened is redacted, and the file behind the link stays", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { root, source } = yield* collectedOutputs
    const outside = join(root, "outside.txt")
    yield* fs.writeFileString(outside, "another known-secret in a file of another owner\n")
    yield* fs.writeFileString(join(source, "c.txt"), "key = known-secret\n")
    const beforeTheRead = linkOnceInPlaceOf(fs, { path: join(source, "c.txt"), target: outside })
    const whereTheFileChanges: FileSystem.FileSystem = { ...fs, readFile: (path) => Effect.andThen(beforeTheRead, fs.readFile(path)) }
    expect(yield* Effect.provideService(redactedInPlace(source, ["known-secret"]), FileSystem.FileSystem, whereTheFileChanges)).toBe(1)
    expect(yield* fs.readFileString(outside)).toBe("another known-secret in a file of another owner\n")
    expect(yield* fs.readFileString(join(source, "c.txt"))).toBe("key = [REDACTED]\n")
    expect((yield* fs.readDirectory(source)).sort()).toEqual(["c.txt", "c.txt.moved", "prompt.txt", "raw"])
  }))

live("a redaction pass does not follow a symbolic link to a file outside the directory", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { root, source } = yield* collectedOutputs
    yield* fs.writeFileString(join(root, "outside.txt"), "known-secret")
    yield* fs.symlink(join(root, "outside.txt"), join(source, "outside-link"))
    yield* fs.writeFileString(join(source, "raw/session.jsonl"), '{"key":"known-secret"}\n')
    expect(yield* redactedInPlace(source, ["known-secret"])).toBe(1)
    expect(yield* fs.readFileString(join(root, "outside.txt"))).toBe("known-secret")
  }))

live("a directory that a link replaces after the pass read a file in it is not followed: the file is rewritten in the directory that was there, and the file behind the link stays", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { root, source } = yield* collectedOutputs
    const outside = join(root, "outside")
    yield* fs.makeDirectory(outside)
    yield* fs.makeDirectory(join(source, "a"))
    yield* fs.writeFileString(join(outside, "settings.conf"), "of another owner\n")
    yield* fs.writeFileString(join(source, "a/settings.conf"), "key = known-secret\n")
    const afterTheFirstRead = linkOnceInPlaceOf(fs, { path: join(source, "a"), target: outside })
    const whereTheDirectoryChanges: FileSystem.FileSystem = { ...fs, readFile: (path) => Effect.tap(fs.readFile(path), () => afterTheFirstRead) }
    expect(yield* Effect.provideService(redactedInPlace(source, ["known-secret"]), FileSystem.FileSystem, whereTheDirectoryChanges)).toBe(1)
    expect(yield* fs.readFileString(join(outside, "settings.conf"))).toBe("of another owner\n")
    expect(yield* fs.readDirectory(outside)).toEqual(["settings.conf"])
    expect(yield* fs.readFileString(join(source, "a.moved/settings.conf"))).toBe("key = [REDACTED]\n")
  }))

live("a directory that a link replaces after the pass listed it is not entered: the files behind the link stay as they are", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { root, source } = yield* collectedOutputs
    const outside = join(root, "outside")
    yield* fs.makeDirectory(outside)
    yield* fs.makeDirectory(join(source, "a"))
    yield* fs.writeFileString(join(outside, "settings.conf"), "key = known-secret\n")
    const afterTheFirstListing = linkOnceInPlaceOf(fs, { path: join(source, "a"), target: outside })
    const whereTheDirectoryChanges: FileSystem.FileSystem = { ...fs, readDirectoryEntries: (path) => Effect.tap(fs.readDirectoryEntries(path), () => afterTheFirstListing) }
    expect(yield* Effect.provideService(redactedInPlace(source, ["known-secret"]), FileSystem.FileSystem, whereTheDirectoryChanges)).toBe(0)
    expect(yield* fs.readFileString(join(outside, "settings.conf"))).toBe("key = known-secret\n")
    expect(yield* fs.readDirectory(outside)).toEqual(["settings.conf"])
  }))

live("a redaction pass gives the new file its owner and its mode through the open file and never by a path, so a link at the name of its temporary file gets neither", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { source } = yield* collectedOutputs
    yield* fs.writeFileString(join(source, "c.txt"), "known-secret\n")
    yield* fs.chmod(join(source, "c.txt"), 0o640)
    const changedByPath: Array<string> = []
    const noted = (path: string) => Effect.sync(() => changedByPath.push(path))
    const whereEachChangeByPathIsNoted: FileSystem.FileSystem = {
      ...fs,
      chmod: (path, mode) => Effect.andThen(noted(path), fs.chmod(path, mode)),
      chown: (path, uid, gid) => Effect.andThen(noted(path), fs.chown(path, uid, gid))
    }
    expect(yield* Effect.provideService(redactedInPlace(source, ["known-secret"]), FileSystem.FileSystem, whereEachChangeByPathIsNoted)).toBe(1)
    expect(changedByPath).toEqual([])
    expect(yield* fs.readFileString(join(source, "c.txt"))).toBe("[REDACTED]\n")
    expect((yield* fs.stat(join(source, "c.txt"))).mode & 0o777).toBe(0o640)
  }))

live("a link that takes the place of a log before the log is read is not read: the log that was opened is rewritten, and the file behind the link stays", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { root, source } = yield* collectedOutputs
    const outside = join(root, "outside.txt")
    const log = join(source, "raw/transcript.jsonl")
    yield* fs.writeFileString(outside, "known-token in a file of another owner\n")
    yield* fs.writeFileString(log, '{"message":"known-token"}\n')
    const beforeTheRead = linkOnceInPlaceOf(fs, { path: log, target: outside })
    const whereTheLogChanges: FileSystem.FileSystem = { ...fs, readFile: (path) => Effect.andThen(beforeTheRead, fs.readFile(path)) }
    const belowRawItself = Effect.flatMap(directoryHeldOpen(join(source, "raw")), (held) => exactSecretsReplacedInFile({ held, name: "transcript.jsonl" }, ["known-token"]))
    expect(yield* Effect.provideService(Effect.scoped(belowRawItself), FileSystem.FileSystem, whereTheLogChanges)).toBe(1)
    expect(yield* fs.readFileString(outside)).toBe("known-token in a file of another owner\n")
    expect(yield* fs.readFileString(log)).toBe('{"message":"[REDACTED]"}\n')
    expect((yield* fs.readDirectory(join(source, "raw"))).sort()).toEqual(["report.md", "transcript.jsonl", "transcript.jsonl.moved"])
  }))
