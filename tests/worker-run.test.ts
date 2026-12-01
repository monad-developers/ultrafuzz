import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { Database } from "bun:sqlite"
import { expect, spyOn } from "bun:test"
import { join } from "node:path"
import { Clock, DateTime, Effect, FileSystem } from "effect"
import { boundRecord } from "../src/worker"
import * as it from "./support/effect"
import { FIXTURE_KEY, stagedJob, stagedRun, workerOn } from "./support/worker"

const live = it.liveLayer(BunFileSystem.layer)

const SESSION = `echo '{"type":"text","sessionID":"ses_test"}'`
const CODEX_THREAD = `echo '{"type":"thread.started","thread_id":"0199c0de-0000-7000-8000-00000000e902"}'`

const modeOf = Effect.fn("modeOf")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return (yield* fs.stat(path)).mode & 0o777
})

const openCodeSessions = Effect.fn("openCodeSessions")(function*(root: string, ids: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const directory = join(root, "state/home/.local/share/opencode")
  yield* fs.makeDirectory(directory, { recursive: true })
  yield* Effect.sync(() => {
    const database = new Database(join(directory, "opencode.db"))
    database.exec("CREATE TABLE session (id TEXT); CREATE TABLE part (data TEXT)")
    for (const id of ids) database.query("INSERT INTO session (id) VALUES (?)").run(id)
    database.close()
  })
})

live("a key that arrives in two chunks never reaches the log", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const halves = `"\${OPENROUTER_API_KEY:0:10}"; sleep 0.4; printf '%s\\n' "\${OPENROUTER_API_KEY:10} end"`
    const staged = yield* stagedRun({
      afterVersion: ({ raw }) => `cat >/dev/null\n${SESSION}\nprintf 'split %s' ${halves}\n{ printf 'split %s' ${halves}; } >&2\necho '# Report' > '${raw}/report.md'`
    })
    const record = yield* workerOn(staged)
    const transcript = yield* fs.readFileString(join(staged.raw, "transcript.jsonl"))
    const errors = yield* fs.readFileString(join(staged.raw, "stderr.log"))
    expect(transcript).toBe('{"type":"text","sessionID":"ses_test"}\nsplit [REDACTED] end\n')
    expect(errors).toBe("split [REDACTED] end\n")
    expect(`${transcript}${errors}`).not.toContain(FIXTURE_KEY.slice(0, 10))
    expect(record.redactions).toBe(2)
    expect(record.status).toBe("succeeded")
  }), 20_000)

live("descendants that hold the output pipes do not keep the invocation open", () =>
  Effect.gen(function*() {
    const staged = yield* stagedRun({
      afterVersion: ({ raw }) => `cat >/dev/null\n${SESSION}\necho '# Report' > '${raw}/report.md'\nsleep 30 &\nexit 0`
    })
    const started = yield* Clock.currentTimeMillis
    const record = yield* workerOn(staged)
    expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(10_000)
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed", exit_code: 0, session_id: "ses_test" })
  }), 20_000)

live("a last write that the system refuses ends the worker in the words of the system, without a completion record", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({
      afterVersion: ({ root, raw }) => `cat >/dev/null\n${SESSION}\necho '# Report' > '${raw}/report.md'\nmkdir '${root}/outputs/usage.yml'`
    })
    const failure = yield* Effect.flip(workerOn(staged, { limits: { exit: () => {} } }))
    expect(failure.message).toBe(`EISDIR: illegal operation on a directory, open '${join(staged.job.output_dir, "usage.yml")}'`)
    expect(yield* fs.exists(join(staged.root, "complete.json"))).toBe(false)
    expect(JSON.parse(yield* fs.readFileString(join(staged.root, "run.json")))).toMatchObject({ state: "running", status: "pending" })
  }), 20_000)

live("an exported session is written as the harness printed it, with a leading byte order mark", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({
      afterVersion: ({ raw }) =>
        `if [ "$1" = "export" ]; then printf '\\357\\273\\277{"id":"%s"}\\n' "$2"; exit 0; fi\ncat >/dev/null\n${SESSION}\necho '# Report' > '${raw}/report.md'`
    })
    yield* openCodeSessions(staged.root, ["ses_marked"])
    const record = yield* workerOn(staged)
    const exported = join(staged.raw, "sessions/ses_marked.json")
    expect([...(yield* fs.readFile(exported))]).toEqual([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{"id":"ses_marked"}\n')])
    expect(yield* modeOf(exported)).toBe(0o600)
    expect(record.omitted).toEqual([])
    expect(record.usage).toEqual({ input_tokens: null, output_tokens: null, cost_usd: null, cost_provenance: "unavailable" })
  }), 20_000)

const ROLLOUT = [
  '{"type":"session_meta","payload":{"id":"0199c0de-0000-7000-8000-00000000e902","model":"vendor/model"}}',
  '{"type":"token_usage_record","payload":{"response_id":"resp_1","usage":{"input_tokens":1000,"cached_input_tokens":200,"output_tokens":100}}}'
]

const codexRun = stagedRun({
  harness: "codex",
  afterVersion: ({ raw }) =>
    `cat >/dev/null\n${CODEX_THREAD}\nmkdir -p "$CODEX_HOME/sessions"\nprintf '%s\\n' ${ROLLOUT.map((line) => `'${line}'`).join(" ")} > "$CODEX_HOME/sessions/rollout-a.jsonl"\necho '# Report' > '${raw}/report.md'`
})

const catalogAnswers = (answer: () => Promise<Response>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const requests: Array<{ readonly url: string; readonly timed: boolean }> = []
      const answered = (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
        requests.push({ url: String(input), timed: init?.signal instanceof AbortSignal })
        return answer()
      }
      const spy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(answered, { preconnect: fetch.preconnect }))
      return { requests, spy }
    }),
    ({ spy }) => Effect.sync(() => spy.mockRestore())
  )

const catalog = (pricing: Readonly<Record<string, string>>) => () =>
  Promise.resolve(Response.json({ data: [{ id: "vendor/other", pricing: { prompt: "9", completion: "9" } }, { id: "vendor/model", pricing }] }))

const TOKENS_ONLY = { input_tokens: 1000, output_tokens: 100, cost_usd: null, cost_provenance: "Codex native response usage across sessions; catalog cost unavailable" }

live("the cost of a Codex run is its native tokens at the catalog prices, and the prices are kept beside the outputs", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const pricing = { prompt: "0.000002", completion: "0.00001", input_cache_read: "0.0000005" }
    const { requests } = yield* catalogAnswers(catalog(pricing))
    const staged = yield* codexRun
    const record = yield* workerOn(staged)
    expect(requests).toEqual([{ url: "https://openrouter.ai/api/v1/models", timed: true }])
    expect(record.usage).toEqual({
      input_tokens: 1000,
      output_tokens: 100,
      cost_usd: 800 * 0.000002 + 200 * 0.0000005 + 100 * 0.00001,
      cost_provenance: "Codex native response tokens × captured OpenRouter catalog prices; estimate"
    })
    const kept = yield* fs.readFileString(join(staged.raw, "pricing.json"))
    const { observed_at, ...rest } = JSON.parse(kept)
    expect(rest).toEqual({ model: "vendor/model", source: "https://openrouter.ai/api/v1/models", pricing })
    expect(kept).toBe(JSON.stringify({ model: "vendor/model", observed_at, source: "https://openrouter.ai/api/v1/models", pricing }, null, 2))
    expect(DateTime.formatIso(DateTime.makeUnsafe(observed_at))).toBe(observed_at)
    expect(yield* modeOf(join(staged.raw, "pricing.json"))).toBe(0o600)
  }), 20_000)

live("cached Codex tokens cost the prompt price when the catalog has no price for a cache read", () =>
  Effect.gen(function*() {
    yield* catalogAnswers(catalog({ prompt: "0.000002", completion: "0.00001" }))
    const record = yield* workerOn(yield* codexRun)
    expect(record.usage.cost_usd).toBe(800 * 0.000002 + 200 * 0.000002 + 100 * 0.00001)
  }), 20_000)

for (const [title, answer] of [
  ["a request that fails", () => Promise.reject(new Error("offline"))],
  ["an answer that is not a success", () => Promise.resolve(new Response("unavailable", { status: 503 }))],
  ["an answer that is not JSON", () => Promise.resolve(new Response("<html>"))],
  ["a catalog without the model", () => Promise.resolve(Response.json({ data: [{ id: "vendor/other", pricing: { prompt: "1", completion: "1" } }] }))],
  ["a price that is not a number", catalog({ prompt: "free", completion: "0.00001" })],
  ["a negative price", catalog({ prompt: "0.000002", completion: "-1" })]
] as const) {
  live(`a failed price lookup leaves the cost unavailable: ${title}`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const { requests } = yield* catalogAnswers(answer)
      const staged = yield* codexRun
      const record = yield* workerOn(staged)
      expect(requests.length).toBe(1)
      expect(record.usage).toEqual(TOKENS_ONLY)
      expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
      expect(yield* fs.exists(join(staged.raw, "pricing.json"))).toBe(false)
    }), 20_000)
}

live("a record that is too large with no omitted path left to cut keeps one line that counts them, and a long error is cut", () =>
  Effect.gen(function*() {
    const { job } = yield* stagedJob()
    const omitted = Array.from({ length: 4 }, (_, index) => ({ path: `raw/workspace/${index}`, reason: "kept in the run store" }))
    const heavy = boundRecord({ ...structuredClone(job.record), label: "l".repeat(2 * 1024 * 1024), omitted })
    expect(heavy.omitted).toEqual([{ path: ".", reason: "4 more omitted entries are not listed; the files stay in the run store" }])
    expect(heavy.label.length).toBe(2 * 1024 * 1024)
    const failed = boundRecord({ ...structuredClone(job.record), error: "e".repeat(3 * 1024 * 1024), omitted })
    expect(failed.error).toBe(`${"e".repeat(4000)} [shortened]`)
    expect(failed.omitted).toEqual(omitted)
    const short = boundRecord({ ...structuredClone(job.record), error: "e".repeat(4000), label: "l".repeat(2 * 1024 * 1024), omitted: [] })
    expect(short.error).toBe("e".repeat(4000))
    expect(short.omitted).toEqual([])
  }))
