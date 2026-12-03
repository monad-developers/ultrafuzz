import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { resolve } from "node:path"
import { Effect, FileSystem, Predicate, Schema } from "effect"
import * as it from "./support/effect"

const Hooks = Schema.Struct({ "tool.execute.after": Schema.declare((input): input is (input: unknown, output: unknown) => Promise<void> => Predicate.isFunction(input)) })
const Guard = Schema.Struct({ default: Schema.declare((input): input is (context: { readonly client: unknown }) => Promise<unknown> => Predicate.isFunction(input)) })

interface Message {
  readonly info: {
    readonly role: "user" | "assistant"
    readonly finish?: string
    readonly error?: unknown
    readonly agent?: string
    readonly model?: { readonly providerID: string; readonly modelID: string; readonly variant?: string }
  }
  readonly parts?: ReadonlyArray<{ readonly type: string; readonly text?: string; readonly synthetic?: boolean }>
}

interface Prompt {
  readonly path: { readonly id: string }
  readonly body: { readonly agent?: string; readonly model?: unknown; readonly variant?: string; readonly parts: ReadonlyArray<{ readonly type: string; readonly text: string }> }
}

interface Output {
  output?: string
  metadata?: { readonly [key: string]: unknown }
}

const CONTINUE = "Your previous response ended at the output token limit before you returned a result. Continue the same task from where you stopped. Keep reasoning brief and return your complete findings as text now."
const RETURN = "Your previous response contained no result text. Return your complete findings as text now."

const completed = '<task id="ses_child" state="completed">\n<task_result>\n\n</task_result>\n</task>'
const answer = (text: string, finish = "stop"): Message => ({ info: { role: "assistant", finish }, parts: text ? [{ type: "text", text }] : [] })

const PLUGINS = resolve(import.meta.dir, "../plugins")

const loadedPlugin = Effect.promise((): Promise<unknown> => import(resolve(PLUGINS, "ultrafuzz-task-guard.js")))

interface Session {
  readonly start: ReadonlyArray<Message>
  readonly afterPrompt: (prompts: number) => ReadonlyArray<Message>
  readonly promptAnswer?: unknown
  readonly messagesAnswer?: unknown
}

const guarded = Effect.fn("guarded")(function*(session: Session) {
  const messages = [...session.start]
  const prompts: Array<Prompt> = []
  const reads: Array<string> = []
  const client = {
    session: {
      messages: async (request: { readonly path: { readonly id: string } }) => {
        reads.push(request.path.id)
        return session.messagesAnswer ?? { data: [...messages] }
      },
      prompt: async (request: Prompt) => {
        prompts.push(request)
        messages.push(...session.afterPrompt(prompts.length))
        return session.promptAnswer ?? { data: {} }
      }
    }
  }
  const guard = yield* Schema.decodeUnknownEffect(Guard)(yield* loadedPlugin)
  const hooks = yield* Schema.decodeUnknownEffect(Hooks)(yield* Effect.promise(() => guard.default({ client })))
  const run = (input: unknown, output: Output) => Effect.tryPromise({ try: () => hooks["tool.execute.after"](input, output), catch: (cause) => cause instanceof Error ? cause.message : String(cause) })
  return { run, prompts, reads }
})

const HUNTER: Message = { info: { role: "user", agent: "hunter" } }

const answering = (first: Message, ...later: ReadonlyArray<Message>): Session => ({
  start: [HUNTER, first],
  afterPrompt: (prompts) => [HUNTER, later[prompts - 1] ?? later.at(-1) ?? first]
})

it.liveLayer(BunFileSystem.layer)("the task guard has one export, so OpenCode registers it once, and it is the only file of plugins/", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    expect(Object.keys(yield* Schema.decodeUnknownEffect(Guard)(yield* loadedPlugin))).toEqual(["default"])
    expect(yield* fs.readDirectory(PLUGINS)).toEqual(["ultrafuzz-task-guard.js"])
  }))

it.live("a subagent result with text is left as it is, and nothing is asked", () =>
  Effect.gen(function*() {
    const { run, prompts } = yield* guarded(answering(answer("Findings: none.")))
    const output: Output = { output: completed.replace("\n\n", "\nFindings: none.\n"), metadata: { sessionId: "ses_child" } }
    yield* run({ tool: "task" }, output)
    expect(prompts).toEqual([])
    expect(output.output).toBe('<task id="ses_child" state="completed">\n<task_result>\nFindings: none.\n</task_result>\n</task>')
    expect(output.metadata).toEqual({ sessionId: "ses_child", ultrafuzz_guard: { continuations: [], final_finish: "stop" } })
  }))

it.live("another tool, a task without a session and a task that did not complete are left alone: the messages are not read", () =>
  Effect.gen(function*() {
    const { run, prompts, reads } = yield* guarded(answering(answer("")))
    yield* run({ tool: "bash" }, { output: completed, metadata: { sessionId: "ses_child" } })
    yield* run({ tool: "task" }, { output: completed, metadata: {} })
    yield* run({ tool: "task" }, { output: '<task id="ses_child" state="running">', metadata: { sessionId: "ses_child" } })
    expect([reads, prompts]).toEqual([[], []])
  }))

it.live("an empty result is continued two times at most, and then the task fails with the reason", () =>
  Effect.gen(function*() {
    const { run, prompts } = yield* guarded(answering(answer("")))
    const output: Output = { output: completed, metadata: { sessionId: "ses_child" } }
    expect(yield* Effect.flip(run({ tool: "task" }, output))).toBe(
      "Subagent hunter (session ses_child) returned no result text after 2 continuation(s). This task failed; it produced no usable result."
    )
    expect(prompts.map((prompt) => prompt.body.parts)).toEqual([[{ type: "text", text: RETURN }], [{ type: "text", text: RETURN }]])
    expect(output.metadata).toEqual({ sessionId: "ses_child", ultrafuzz_guard: { continuations: ["empty", "empty"], final_finish: "stop" } })
  }))

it.live("a result that comes with the second continuation takes the place of the task result", () =>
  Effect.gen(function*() {
    const { run, prompts } = yield* guarded(answering(answer(""), answer("", "length"), answer("Late findings.")))
    const output: Output = { output: completed, metadata: { sessionId: "ses_child" } }
    yield* run({ tool: "task" }, output)
    expect(prompts.map((prompt) => prompt.body.parts)).toEqual([[{ type: "text", text: RETURN }], [{ type: "text", text: CONTINUE }]])
    expect(output.output).toBe('<task id="ses_child" state="completed">\n<task_result>\nLate findings.\n</task_result>\n</task>')
  }))

it.live("an error answer of the client to the read of the messages fails the task, and is not taken for an empty result", () =>
  Effect.gen(function*() {
    const { run, prompts } = yield* guarded({ start: [], afterPrompt: () => [], messagesAnswer: { error: { name: "NotFound" } } })
    expect(yield* Effect.flip(run({ tool: "task" }, { output: completed, metadata: { sessionId: "ses_child" } }))).toStartWith(
      "Ultrafuzz task guard could not read messages for session ses_child"
    )
    expect(prompts).toEqual([])
  }))

it.live("a subagent without any answer is asked for its result, and the task fails after two tries", () =>
  Effect.gen(function*() {
    const { run, prompts } = yield* guarded({ start: [{ info: { role: "user", agent: "hunter" } }], afterPrompt: () => [{ info: { role: "user", agent: "hunter" } }] })
    const output: Output = { output: completed, metadata: { sessionId: "ses_child" } }
    expect(yield* Effect.flip(run({ tool: "task" }, output))).toBe(
      "Subagent hunter (session ses_child) has no assistant response after 2 continuation(s). This task failed; it produced no usable result."
    )
    expect(prompts.map((prompt) => prompt.body.parts)).toEqual([[{ type: "text", text: RETURN }], [{ type: "text", text: RETURN }]])
    expect(output.metadata).toEqual({ sessionId: "ses_child", ultrafuzz_guard: { continuations: ["missing", "missing"], final_finish: null } })
    expect(output.output).toBe(completed)
  }))

it.live("an answer that stopped at the output token limit is continued once in the same session with the same agent, model and variant, and the continued answer replaces the result", () =>
  Effect.gen(function*() {
    const { run, prompts } = yield* guarded({
      start: [{ info: { role: "user", agent: "hunter", model: { providerID: "openrouter", modelID: "vendor/model", variant: "max" } } }, answer("Half a fin", "length")],
      afterPrompt: () => [{ info: { role: "user", agent: "hunter" } }, answer("Findings: one.")]
    })
    const output: Output = { output: completed, metadata: { sessionId: "ses_child" } }
    yield* run({ tool: "task" }, output)
    expect(prompts).toEqual([
      { path: { id: "ses_child" }, body: { agent: "hunter", model: { providerID: "openrouter", modelID: "vendor/model" }, variant: "max", parts: [{ type: "text", text: CONTINUE }] } }
    ])
    expect(output.output).toBe('<task id="ses_child" state="completed">\n<task_result>\nFindings: one.\n</task_result>\n</task>')
    expect(output.metadata).toEqual({ sessionId: "ses_child", ultrafuzz_guard: { continuations: ["length"], final_finish: "stop" } })
  }))

it.live("the model of the task and the agent type of the call stand in when the last user message names none", () =>
  Effect.gen(function*() {
    const { run, prompts } = yield* guarded({ start: [{ info: { role: "user" } }, answer("")], afterPrompt: () => [{ info: { role: "user" } }, answer("")] })
    const output: Output = { output: completed, metadata: { sessionId: "ses_child", model: { providerID: "openrouter", modelID: "vendor/fallback", variant: "ignored" } } }
    expect(yield* Effect.flip(run({ tool: "task", args: { subagent_type: "scout" } }, output))).toBe(
      "Subagent scout (session ses_child) returned no result text after 2 continuation(s). This task failed; it produced no usable result."
    )
    expect(prompts[0]).toEqual({ path: { id: "ses_child" }, body: { agent: "scout", model: { providerID: "openrouter", modelID: "vendor/fallback" }, parts: [{ type: "text", text: RETURN }] } })
    const bare = yield* guarded({ start: [{ info: { role: "user" } }, answer("")], afterPrompt: () => [{ info: { role: "user" } }, answer("")] })
    expect(yield* Effect.flip(bare.run({ tool: "task" }, { output: completed, metadata: { sessionId: "ses_child", model: { providerID: "openrouter" } } }))).toBe(
      "Subagent subagent (session ses_child) returned no result text after 2 continuation(s). This task failed; it produced no usable result."
    )
    expect(bare.prompts[0]).toEqual({ path: { id: "ses_child" }, body: { parts: [{ type: "text", text: RETURN }] } })
  }))

it.live("a prompt that the client refuses ends the task with the answer of the client", () =>
  Effect.gen(function*() {
    const { run, prompts } = yield* guarded({ start: [{ info: { role: "user", agent: "hunter" } }, answer("")], afterPrompt: () => [], promptAnswer: { error: { name: "Busy", data: { message: "session is busy" } } } })
    const output: Output = { output: completed, metadata: { sessionId: "ses_child" } }
    expect(yield* Effect.flip(run({ tool: "task" }, output))).toBe(
      'Ultrafuzz task guard could not continue the subagent for session ses_child: {"name":"Busy","data":{"message":"session is busy"}}'
    )
    expect(prompts.length).toBe(1)
    expect(output.metadata).toEqual({ sessionId: "ses_child" })
    const silent = yield* guarded({ start: [{ info: { role: "user" } }, answer("")], afterPrompt: () => [], promptAnswer: { status: 204 } })
    expect(yield* Effect.flip(silent.run({ tool: "task" }, { output: completed, metadata: { sessionId: "ses_child" } }))).toBe(
      'Ultrafuzz task guard could not continue the subagent for session ses_child: {"status":204}'
    )
  }))

it.live("an answer that ended with a model error is left to OpenCode, and so is a synthetic text part", () =>
  Effect.gen(function*() {
    const failed: Message = { info: { role: "assistant", error: { name: "ProviderError" } }, parts: [] }
    const { run, prompts } = yield* guarded({ start: [{ info: { role: "user" } }, failed], afterPrompt: () => [] })
    const output: Output = { output: completed, metadata: { sessionId: "ses_child" } }
    yield* run({ tool: "task" }, output)
    expect(prompts).toEqual([])
    expect(output.metadata).toEqual({ sessionId: "ses_child", ultrafuzz_guard: { continuations: [], final_finish: null } })
    const synthetic: Message = { info: { role: "assistant", finish: "stop" }, parts: [{ type: "text", text: "made by the client", synthetic: true }, { type: "tool", text: "ignored" }] }
    const asked = yield* guarded({ start: [{ info: { role: "user" } }, synthetic], afterPrompt: () => [{ info: { role: "user" } }, answer("Real text.")] })
    const second: Output = { output: completed, metadata: { sessionId: "ses_child" } }
    yield* asked.run({ tool: "task" }, second)
    expect(asked.prompts.length).toBe(1)
    expect(second.output).toContain("<task_result>\nReal text.\n</task_result>")
  }))
