import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { Clock, Effect, Exit, Fiber, Option, Predicate, Result } from "effect"
import { ClientError, Status } from "nice-grpc"
import type { Config } from "../src/config"
import { Engine, HostEnvironment } from "../src/engine"
import { type Executor, ExecutorRegistry, type Observation, type RunResource, type StoreIdentity, WORKER_COMMAND } from "../src/executor"
import { HARNESSES, type RunRecord, type WorkerJob } from "../src/types"
import { processOutput } from "./support/capture"
import { workspaceWithSource } from "./support/cloud"
import { chatGptLogin, LOGIN_TOKENS } from "./support/codex-login"
import * as it from "./support/effect"
import { engineWith } from "./support/engine"
import { withEnvironment } from "./support/host-tools"
import {
  contents,
  type FakeModal,
  type FakeSandbox,
  filesWhoseRemovalNeverEnds,
  finished,
  grpcFailure,
  ID,
  KEY,
  listing,
  modalWorld,
  OTHER_ID,
  record,
  sdk,
  sdkOverTransport,
  type StoreFiles
} from "./support/fake-modal"
import * as TestTime from "./support/time"
import { routeFor } from "./support/worker"
import { registryAt, temporaryDirectory } from "./support/workspace"

const test = it.layer(BunFileSystem.layer)

const live = it.liveLayer(BunFileSystem.layer)

const REPOSITORY = resolve(import.meta.dir, "..")

const BUILD_NOTICE = "Building the worker image on Modal from example/base:1. The first build can take a long time; later runs reuse it.\n"

const BUILT_COMMANDS = ["ARG TOOL=1", "RUN install    tool", "WORKDIR /run-data"]

const LOOKUP_BY_NAME = { app: "ultrafuzz", name: ID, params: { environment: "main", includeTerminated: true } }

const DOCKER_RECORD: RunRecord = {
  ...record(),
  executor: { name: "docker", cpu: 1, memory_mib: 1024, timeout_seconds: 3600, container_name: `ultrafuzz-${ID}`, volume_name: `ultrafuzz-${ID}`, runtime_id: null }
}

const isoAt = (millis: number): string => new Date(millis).toISOString()

const withVolumeId = (run: RunRecord, volumeId = `vo-${run.id}`): RunRecord =>
  run.executor.name === "modal" ? { ...run, executor: { ...run.executor, volume_id: volumeId } } : run

const madeOlder = (path: string, age: { readonly now: number; readonly seconds: number }): void => {
  const written = age.now / 1000 - age.seconds
  utimesSync(path, written, written)
}

const realPause = (millis: number) => Effect.promise(() => Bun.sleep(millis))

const eventually = Effect.fn("eventually")(function*(reached: () => boolean) {
  for (let turn = 0; turn < 400 && !reached(); turn++) yield* realPause(5)
})

const gate = () => {
  const lock = { open: (): void => {} }
  const passed = new Promise<void>((resolve) => {
    lock.open = resolve
  })
  return { passed, open: (): void => lock.open() }
}

const heldRequest = () => {
  const reached = gate()
  const answered = gate()
  return {
    reached: Effect.promise(() => reached.passed),
    answer: answered.open,
    hold: async (): Promise<void> => {
      reached.open()
      await answered.passed
    }
  }
}

const neverAnswered = (): Promise<void> => new Promise<void>(() => {})

const noticesOf = Effect.fn("noticesOf")(function*<A, E, R>(work: Effect.Effect<A, E, R>) {
  const before = (yield* it.printed).err.length
  const value = yield* work
  return { value, printed: (yield* it.printed).err.slice(before) }
})

const firstCause = (failure: unknown): unknown => Predicate.hasProperty(failure, "cause") ? firstCause(failure.cause) : failure

const jobIn = (store: string): WorkerJob => JSON.parse(readFileSync(join(store, "job.json"), "utf8"))

const expectReader = (box: FakeSandbox, volume = ID): void => {
  expect(box.mounts).toEqual({ "/run-data": `${volume}:ro` })
  expect(box.terminated).toEqual([{ wait: false }])
  expect(box.detached).toBe(1)
}

const expectNoRequest = (modal: FakeModal): void => {
  expect(modal.appRequests).toEqual([])
  expect(modal.builds).toEqual([])
  expect(modal.imageIds).toEqual([])
  expect(modal.secretEntries).toEqual([])
  expect(modal.volumeRequests).toEqual([])
  expect(modal.deleted).toEqual([])
  expect(modal.boxes).toEqual([])
  expect(modal.lookups).toEqual([])
  expect(modal.listRequests).toEqual([])
}

const refusingNamedSandboxes = (failure: Error) => (params: { readonly name?: string }): Error | undefined => params.name ? failure : undefined

test("prepare builds the worker image once from the Dockerfile of the package, and the launch after it builds nothing", () =>
  Effect.gen(function*() {
    const { executor, launch, modal } = yield* modalWorld
    yield* executor.prepare(record())
    yield* launch()
    expect(modal.builds).toEqual([{ base: "example/base:1", commands: BUILT_COMMANDS, app: "ap-ultrafuzz" }])
    expect((yield* it.printed).err).toBe(BUILD_NOTICE)
    expect(modal.appRequests.length).toBeGreaterThan(0)
    for (const request of modal.appRequests) expect(request).toEqual({ name: "ultrafuzz", params: { environment: "main", createIfMissing: true } })
  }))

test("a launch fills a new Volume of version 2 through one small helper sandbox, which is stopped with a wait before the worker is requested", () =>
  Effect.gen(function*() {
    const { executor, modal, submission } = yield* modalWorld
    const submitted = submission()
    yield* executor.launch(submitted)
    expect(modal.volumeRequests[0]).toEqual({ name: ID, params: { environment: "main", createIfMissing: true, version: 2 } })
    expect(modal.helpers()).toHaveLength(1)
    const helper = modal.helperAt(0)
    expect(helper.options).toEqual({
      command: ["sleep", "1800"],
      cpu: 0.25,
      memoryMiB: 256,
      timeoutMs: 1_800_000,
      app: "ap-ultrafuzz",
      image: expect.objectContaining({ base: "debian:bookworm-slim", commands: [] })
    })
    expect(helper.mounts).toEqual({ "/run-data": `${ID}:rw` })
    expect(modal.uploads).toHaveLength(1)
    expect(helper.execs).toHaveLength(2)
    expect(helper.execs[0]?.slice(0, 2)).toEqual(["sh", "-c"])
    expect(helper.execs[0]?.slice(3)).toEqual(["sh", createHash("sha256").update(Buffer.concat(modal.uploads)).digest("hex"), "/tmp/ultrafuzz-staging.tar", "/run-data"])
    expect(helper.execs[1]).toEqual(["sync", "/run-data"])
    expect(helper.execOptions).toEqual([{ stdout: "ignore", timeoutMs: 900_000 }, { stdout: "ignore", timeoutMs: 900_000 }])
    expect(modal.log).toEqual(["create helper", "exec helper script", "write helper job.json", "write helper run.json", "exec helper sync", "terminate helper", "create worker"])
    expect(helper.terminated).toEqual([{ wait: true }])
    expect(helper.detached).toBe(1)
    expect(existsSync(helper.local("/tmp/ultrafuzz-staging.tar"))).toBe(false)
    expect(existsSync(`${submitted.stagingDirectory}.tar`)).toBe(false)
  }))

test("the store of a launch holds the staged inputs with modes that the harness user can read, the runtime, and the job with its deadline and its record as launching", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    const now = yield* Clock.currentTimeMillis
    yield* launch()
    const store = modal.directoryOf(ID)
    expect(listing(store)).toEqual([
      "job.json",
      "profile/",
      "profile/alias.mdx",
      "profile/prompt.mdx",
      "profile/skills/",
      "profile/skills/check.sh",
      "prompt.txt",
      "run.json",
      "runtime/",
      "runtime/plugins/",
      "runtime/plugins/plugin.js",
      "runtime/worker.js",
      "source.tar.gz"
    ])
    expect(lstatSync(join(store, "profile/skills/check.sh")).mode & 0o777).toBe(0o755)
    expect(lstatSync(join(store, "profile/prompt.mdx")).mode & 0o777).toBe(0o644)
    expect(readlinkSync(join(store, "profile/alias.mdx"))).toBe("prompt.mdx")
    expect(readFileSync(join(store, "runtime/worker.js"), "utf8")).toBe("// worker bundle\n")
    const job = jobIn(store)
    expect(job.record).toMatchObject({ id: ID, state: "launching", started_at: isoAt(now) })
    expect(job.deadline_at).toBe(isoAt(now + 3_600_000))
    expect(JSON.parse(readFileSync(join(store, "run.json"), "utf8"))).toEqual(job.record)
  }))

test("the job and the record in the store of a launch have the SHA-256 of the worker bundle in that store, in the build that the launch wrote, and a record without that build gets none", () =>
  Effect.gen(function*() {
    const { executor, modal, staged, submission } = yield* modalWorld
    const launching = record({ ultrafuzz_build: { command_line: { kind: "source" }, worker_sha256: "" } })
    const stagingDirectory = staged()
    writeFileSync(join(stagingDirectory, "job.json"), JSON.stringify({ ...jobIn(stagingDirectory), record: launching }))
    yield* executor.launch({ ...submission(launching), stagingDirectory })
    const store = modal.directoryOf(ID)
    const uploaded = createHash("sha256").update(readFileSync(join(store, "runtime/worker.js"))).digest("hex")
    const stored = jobIn(store).record
    expect(stored.ultrafuzz_build).toEqual({ command_line: { kind: "source" }, worker_sha256: uploaded })
    expect(JSON.parse(readFileSync(join(store, "run.json"), "utf8")).ultrafuzz_build).toEqual(stored.ultrafuzz_build)
    yield* executor.launch(submission(record({ run: OTHER_ID })))
    expect(Object.keys(jobIn(modal.directoryOf(OTHER_ID)).record)).not.toContain("ultrafuzz_build")
  }))

test("a launch starts one worker sandbox under the name of the run, with the limits of the record and the store, and answers with its ID", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    const runtimeId = yield* launch()
    expect(modal.workers()).toHaveLength(1)
    const worker = modal.workerAt(0)
    expect(runtimeId).toBe(worker.sandboxId)
    expect<unknown>(worker.options).toEqual({
      name: ID,
      runtime: "vm",
      command: WORKER_COMMAND,
      secrets: [{ secret: 1 }],
      cpu: 4,
      cpuLimit: 4,
      memoryMiB: 8192,
      memoryLimitMiB: 8192,
      timeoutMs: 3_900_000,
      app: "ap-ultrafuzz",
      image: { imageId: "im-built-1", base: "example/base:1", commands: BUILT_COMMANDS }
    })
    expect(worker.mounts).toEqual({ "/run-data": `${ID}:rw` })
    expect(worker.execs).toEqual([])
    expect(worker.terminated).toEqual([])
  }))

test("a launch answers with the ID of its worker sandbox and the ID of its Volume, and the job and the record in the store end with that Volume ID", () =>
  Effect.gen(function*() {
    const { executor, modal, submission } = yield* modalWorld
    const launched = yield* executor.launch(submission())
    expect(launched).toEqual({ runtimeId: modal.workerAt(0).sandboxId, storeId: `vo-${ID}` })
    const store = modal.directoryOf(ID)
    const stored = jobIn(store).record.executor
    expect(stored).toEqual(withVolumeId(record()).executor)
    expect(Object.keys(stored).slice(-2)).toEqual(["runtime_id", "volume_id"])
    expect(JSON.parse(readFileSync(join(store, "run.json"), "utf8")).executor).toEqual(stored)
  }))

for (const harness of HARNESSES) {
  test(`the credential of a ${harness} run travels as a secret with the one variable of its route`, () =>
    Effect.gen(function*() {
      const { executor, modal, submission } = yield* modalWorld
      const { variable } = routeFor(harness)
      yield* executor.launch({ ...submission(), credential: { variable, value: KEY } })
      expect(modal.secretEntries).toEqual([{ [variable]: KEY }])
    }))
}

test("the token of a Claude Code run on a subscription travels as a secret with the one variable CLAUDE_CODE_OAUTH_TOKEN", () =>
  Effect.gen(function*() {
    const { executor, modal, submission } = yield* modalWorld
    const { variable } = routeFor("claude-code", "subscription")
    yield* executor.launch({ ...submission(), credential: { variable, value: KEY } })
    expect(modal.secretEntries).toEqual([{ CLAUDE_CODE_OAUTH_TOKEN: KEY }])
  }))

test("the login of a Codex run on a ChatGPT subscription travels as a secret with the one variable ULTRAFUZZ_CODEX_AUTH_JSON, and no token of it is in a request, an upload or a stored file", () =>
  Effect.gen(function*() {
    const { executor, modal, submission } = yield* modalWorld
    const { variable } = routeFor("codex", "subscription")
    const login = chatGptLogin({ refreshedAt: "2026-12-03T11:00:00.000Z" })
    yield* executor.launch({ ...submission(), credential: { variable, value: login } })
    expect(modal.secretEntries).toEqual([{ ULTRAFUZZ_CODEX_AUTH_JSON: login }])
    const requests = JSON.stringify([modal.boxes.map((box) => [box.options, box.mounts, box.execs]), modal.log, modal.volumeRequests, modal.builds])
    const stored = `${Buffer.concat(modal.uploads).toString("latin1")}\n${contents(modal.directoryOf(ID))}`
    expect(Object.values(LOGIN_TOKENS).filter((token) => requests.includes(token) || stored.includes(token))).toEqual([])
  }))

test("the API key of a launch travels as a secret and is in no request, no upload, no stored file and no notice", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    const runtimeId = yield* launch()
    const requests = [modal.boxes.map((box) => [box.options, box.mounts, box.execs]), modal.log, modal.volumeRequests, modal.builds, runtimeId, (yield* it.printed).err]
    expect(modal.secretEntries).toEqual([{ OPENROUTER_API_KEY: KEY }])
    expect(JSON.stringify(requests)).not.toContain(KEY)
    expect(Buffer.concat(modal.uploads).toString("latin1")).not.toContain(KEY)
    expect(contents(modal.directoryOf(ID))).not.toContain(KEY)
  }))

test("a run of 24 hours gets the longest sandbox of Modal and a deadline that ends 300 seconds before it", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    const now = yield* Clock.currentTimeMillis
    yield* launch(record({ modal: { timeout_seconds: 86_400 } }))
    expect(modal.workerAt(0).options.timeoutMs).toBe(86_400_000)
    expect(jobIn(modal.directoryOf(ID)).deadline_at).toBe(isoAt(now + 86_100_000))
  }))

test("a configured image tag is prepared as it is, without the instructions of the Dockerfile, and with its own notice", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    yield* launch(record({ modal: { image: "example/worker:1" } }))
    expect(modal.builds).toEqual([{ base: "example/worker:1", commands: [], app: "ap-ultrafuzz" }])
    expect((yield* it.printed).err).toBe("Preparing worker image example/worker:1 on Modal.\n")
    expect(modal.workerAt(0).options.image).toMatchObject({ base: "example/worker:1" })
  }))

test("a configured image ID is looked up: nothing is built and nothing is announced", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    yield* launch(record({ modal: { image: "im-0123456789" } }))
    expect((yield* it.printed).err).toBe("")
    expect(modal.imageIds).toEqual(["im-0123456789"])
    expect(modal.builds).toEqual([])
    expect(modal.workerAt(0).options.image).toEqual({ imageId: "im-0123456789" })
  }))

test("a failed image build says where the build log is, and nothing is created", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.buildFailure = new Error("Image build for im-1 failed with the exception:\nexit 1")
    const failure = yield* Effect.flip(executor.prepare(record()))
    expect(failure.message).toBe("Image build for im-1 failed with the exception:\nexit 1 The build log is on the page of app ultrafuzz in the Modal dashboard.")
    expect(modal.volumeRequests).toEqual([])
    expect(modal.boxes).toEqual([])
  }))

test("a failed image build is not kept: the next prepare builds again", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.buildFailure = new Error("Image build for im-1 failed with the exception:\nexit 1")
    yield* Effect.flip(executor.prepare(record()))
    modal.buildFailure = undefined
    yield* executor.prepare(record())
    expect(modal.builds).toHaveLength(2)
  }))

test("a build stream that breaks two times is joined again, with one announcement", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.buildFailures.push(new ClientError("/modal.client.ModalClient/ImageJoinStreaming", Status.UNAVAILABLE, "connection reset"), grpcFailure(13, "INTERNAL: stream closed"))
    yield* executor.prepare(record())
    expect(modal.builds).toHaveLength(3)
    expect((yield* it.printed).err).toBe(BUILD_NOTICE)
  }))

test("a connection that fails five times ends the build with the sentence that a new launch joins it, and without a pointer to the build log", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.buildFailure = grpcFailure(14, "UNAVAILABLE: connection refused")
    const failure = yield* Effect.flip(executor.prepare(record()))
    expect(failure.message).toEndWith("UNAVAILABLE: connection refused The connection to Modal failed 5 times. The build can still run on Modal; a new launch joins it.")
    expect(failure.message).not.toContain("build log")
    expect(modal.builds).toHaveLength(5)
  }))

test("a build request that Modal refuses fails at once with the words of Modal", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    const refusal = grpcFailure(7, "PERMISSION_DENIED: no access to the app")
    modal.buildFailure = refusal
    const failure = yield* Effect.flip(executor.prepare(record()))
    expect(failure.message).toBe(refusal.message)
    expect(firstCause(failure)).toBe(refusal)
    expect(modal.builds).toHaveLength(1)
  }))

test("a package without the worker bundle or without the plugin directory fails prepare before the app is asked for", () =>
  Effect.gen(function*() {
    for (const missing of ["dist/worker.js", "plugins"]) {
      const { executor, modal, packageRoot } = yield* modalWorld
      rmSync(join(packageRoot, missing), { recursive: true })
      expect((yield* Effect.flip(executor.prepare(record()))).message).toBe("Worker bundle missing. Run bun run build before launching.")
      expect(modal.builds).toEqual([])
      expect(modal.appRequests).toEqual([])
    }
  }))

test("a store that the helper cannot persist stops the helper and removes the new Volume after a lookup of the name of the run: no secret, no worker, and the launch did not start", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    modal.exits.set("sync", 1)
    modal.stderr = "sync: error syncing '/run-data': Input/output error\n"
    const failure = yield* Effect.flip(launch())
    expect(failure.message).toBe("Could not persist run inputs (exit 1): sync: error syncing '/run-data': Input/output error")
    expect(failure._tag).toBe("LaunchNotStarted")
    expect(modal.helpers()).toHaveLength(1)
    expect(modal.helperAt(0).terminated).toEqual([{ wait: true }])
    expect(modal.workers()).toEqual([])
    expect(modal.secretEntries).toEqual([])
    expect(modal.lookups).toEqual([LOOKUP_BY_NAME])
    expect(modal.deleted).toEqual([{ name: ID, params: { environment: "main", allowMissing: true } }])
  }))

test("a helper that cannot be stopped after a failed launch is named in a notice, and the launch keeps its own error", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    modal.exits.set("sync", 1)
    modal.terminateFailure = new Error("terminate failed")
    const failure = yield* Effect.flip(launch())
    expect(failure.message).toBe("Could not persist run inputs (exit 1)")
    expect(failure._tag).toBe("LaunchNotStarted")
    expect((yield* it.printed).err).toBe(`${BUILD_NOTICE}Could not stop Modal helper sandbox sb-1; Modal ends it within 30 minutes. terminate failed\n`)
    expect(modal.helperAt(0).terminated).toEqual([{ wait: true }])
    expect(modal.deleted.map((item) => item.name)).toEqual([ID])
  }))

test("a helper that cannot be stopped does not fail a launch that worked", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    modal.terminateFailure = new Error("terminate failed")
    expect(yield* launch()).toBe(modal.workerAt(0).sandboxId)
    expect((yield* it.printed).err).toContain("Could not stop Modal helper sandbox sb-1")
    expect(modal.deleted).toEqual([])
  }))

test("an archive that changed on the way to the helper is not unpacked: the store stays empty and is removed, and no worker starts", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    modal.corrupt = true
    expect((yield* Effect.flip(launch())).message).toBe("Could not unpack the run inputs in the store (exit 1)")
    expect(listing(modal.directoryOf(ID))).toEqual([])
    expect(modal.deleted.map((item) => item.name)).toEqual([ID])
    expect(modal.helperAt(0).execs).toHaveLength(1)
    expect(modal.helperAt(0).terminated).toHaveLength(1)
    expect(modal.workers()).toEqual([])
  }))

test("a worker request that Modal refuses leaves a stopped helper and no Volume, and the launch did not start", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    modal.createFailure = refusingNamedSandboxes(new Error("Insufficient capacity to create sandbox."))
    const failure = yield* Effect.flip(launch())
    expect(failure.message).toBe("Insufficient capacity to create sandbox.")
    expect(failure._tag).toBe("LaunchNotStarted")
    expect(modal.helperAt(0).terminated).toEqual([{ wait: true }])
    expect(modal.workers()).toEqual([])
    expect(modal.deleted.map((item) => item.name)).toEqual([ID])
  }))

test("a Volume that cannot be removed after a refused worker request leaves the launch unconfirmed, with the error of the request", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    modal.createFailure = refusingNamedSandboxes(new Error("Insufficient capacity to create sandbox."))
    modal.deleteFailure = new Error("delete failed")
    const failure = yield* Effect.flip(launch())
    expect(failure.message).toBe("Insufficient capacity to create sandbox.")
    expect(failure._tag).toBe("LaunchUnconfirmed")
  }))

test("a launch with a ready image and without the worker bundle did not start: no Volume is asked for, and nothing is created or removed", () =>
  Effect.gen(function*() {
    const { launch, modal, packageRoot } = yield* modalWorld
    rmSync(join(packageRoot, "dist/worker.js"))
    const failure = yield* Effect.flip(launch(record({ modal: { image: "im-ready" } })))
    expect(failure.message).toBe("Worker bundle missing. Run bun run build before launching.")
    expect(failure._tag).toBe("LaunchNotStarted")
    expect([modal.volumeRequests, modal.boxes, modal.deleted]).toEqual([[], [], []])
  }))

test("the Volume is kept when a sandbox with the name of the run exists after a failed worker request, and the launch is unconfirmed", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    modal.createFailure = (params) => {
      if (!params.name) return undefined
      modal.worker()
      return new Error("connection reset")
    }
    const failure = yield* Effect.flip(launch())
    expect(failure.message).toBe("connection reset")
    expect(failure._tag).toBe("LaunchUnconfirmed")
    expect(modal.deleted).toEqual([])
    expect(modal.stores.has(ID)).toBe(true)
  }))

test("the Volume is kept when the lookup of a sandbox with the name of the run fails", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    modal.createFailure = refusingNamedSandboxes(new Error("connection reset"))
    modal.lookupFailure = grpcFailure(14, "UNAVAILABLE: connection refused")
    expect((yield* Effect.flip(launch())).message).toBe("connection reset")
    expect(modal.lookups).toHaveLength(1)
    expect(modal.deleted).toEqual([])
  }))

test("a worker request whose answer was lost keeps the Volume with the job, without a lookup, and the launch is unconfirmed", () =>
  Effect.gen(function*() {
    for (const code of [1, 2, 4, 13, 14]) {
      const { launch, modal } = yield* modalWorld
      modal.createFailure = refusingNamedSandboxes(grpcFailure(code, "the answer was lost"))
      const failure = yield* Effect.flip(launch())
      expect(failure.message).toContain("the answer was lost")
      expect(failure._tag).toBe("LaunchUnconfirmed")
      expect(modal.lookups).toEqual([])
      expect(modal.deleted).toEqual([])
      expect(listing(modal.directoryOf(ID))).toContain("job.json")
    }
  }))

test("a helper request whose answer was lost removes the Volume: no worker was asked for", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    modal.createFailure = (params) => params.name ? undefined : grpcFailure(14, "UNAVAILABLE: connection reset")
    expect((yield* Effect.flip(launch())).message).toContain("UNAVAILABLE")
    expect(modal.deleted.map((item) => item.name)).toEqual([ID])
    expect(modal.workers()).toEqual([])
    expect(modal.secretEntries).toEqual([])
  }))

test("a worker request that Modal refuses with a status removes the Volume", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    modal.createFailure = refusingNamedSandboxes(grpcFailure(3, "INVALID_ARGUMENT: bad size"))
    expect((yield* Effect.flip(launch())).message).toContain("INVALID_ARGUMENT")
    expect(modal.deleted.map((item) => item.name)).toEqual([ID])
  }))

test("a staged link that leaves the staged run is refused before a Volume is asked for", () =>
  Effect.gen(function*() {
    for (const target of ["../../outside", "/etc/hostname"]) {
      const { executor, modal, submission } = yield* modalWorld
      const submitted = submission()
      symlinkSync(target, join(submitted.stagingDirectory, "profile/escape"))
      expect((yield* Effect.flip(executor.launch(submitted))).message).toBe("Input symlink escapes the staged run")
      expect(modal.volumeRequests).toEqual([])
      expect(modal.boxes).toEqual([])
    }
  }))

test("a staged entry that is no file, directory or link is refused before a sandbox is created", () =>
  Effect.gen(function*() {
    const { executor, modal, submission } = yield* modalWorld
    const submitted = submission()
    expect(Bun.spawnSync(["mkfifo", join(submitted.stagingDirectory, "pipe")]).exitCode).toBe(0)
    expect((yield* Effect.flip(executor.launch(submitted))).message).toBe("Cannot upload non-regular input: pipe")
    expect(modal.boxes).toEqual([])
  }))

test("a launch of a record of the Docker executor is refused before any request", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    expect((yield* Effect.flip(launch(DOCKER_RECORD))).message).toBe(`Run ${ID} belongs to the docker executor, not Modal.`)
    expectNoRequest(modal)
  }))

test("an observation of a record whose Volume name has a space is refused before any request", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    expect((yield* Effect.flip(executor.observe(record({ modal: { volume_name: "bad name" } })))).message).toBe(`Run ${ID} has invalid Modal resource names.`)
    expectNoRequest(modal)
  }))

test("a download for a run ID that is a path is refused before any request", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    const escaping = { record: { ...record(), id: "../escape" }, destination: (yield* temporaryDirectory) }
    expect((yield* Effect.flip(executor.downloadOutputs(escaping))).message).toBe("Run ../escape has invalid Modal resource names.")
    expectNoRequest(modal)
  }))

test("a secret that cannot be made, also with an error that a new try can repair, leaves no worker request: the Volume is removed, and the launch did not start", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    modal.secretFailure = grpcFailure(14, "UNAVAILABLE: connection refused")
    const failure = yield* Effect.flip(launch())
    expect(failure.message).toContain("UNAVAILABLE: connection refused")
    expect(failure._tag).toBe("LaunchNotStarted")
    expect(modal.workers()).toEqual([])
    expect(modal.helperAt(0).terminated).toEqual([{ wait: true }])
    expect(modal.lookups).toHaveLength(1)
    expect(modal.deleted.map((item) => item.name)).toEqual([ID])
  }))

const bothAtTheBuild = Effect.fn("bothAtTheBuild")(function*(modal: FakeModal) {
  yield* eventually(() => modal.appRequests.length === 2)
  yield* realPause(20)
})

test("two prepares at the same time share one image build and one announcement", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    const build = heldRequest()
    modal.beforeBuild = build.hold
    const both = yield* Effect.forkChild(Effect.all([executor.prepare(record()), executor.prepare(record({ run: OTHER_ID }))], { concurrency: 2 }))
    yield* bothAtTheBuild(modal)
    build.answer()
    yield* Fiber.join(both)
    expect(modal.builds).toHaveLength(1)
    expect((yield* it.printed).err).toBe(BUILD_NOTICE)
  }))

test("two prepares at the same time get the failure of the one build that they share, and the next prepare builds again", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    const refusal = grpcFailure(7, "PERMISSION_DENIED: no access to the app")
    const build = heldRequest()
    modal.buildFailure = refusal
    modal.beforeBuild = build.hold
    const prepares = [record(), record({ run: OTHER_ID })].map((run) => Effect.flip(executor.prepare(run)))
    const both = yield* Effect.forkChild(Effect.all(prepares, { concurrency: 2 }))
    yield* bothAtTheBuild(modal)
    build.answer()
    const failures = yield* Fiber.join(both)
    expect(failures.map((failure) => failure.message)).toEqual([refusal.message, refusal.message])
    for (const failure of failures) expect(firstCause(failure)).toBe(refusal)
    expect(modal.builds).toHaveLength(1)
    modal.buildFailure = undefined
    yield* executor.prepare(record())
    expect(modal.builds).toHaveLength(2)
  }))

test("a helper that wrote the store and whose stop is not answered is given up after 15 minutes, and the launch returns its worker", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    const time = yield* TestTime.TestTime
    modal.helperStop = neverAnswered()
    const sandboxId = yield* time.pace(launch(), 900_000)
    expect((yield* it.printed).err).toBe(`${BUILD_NOTICE}Could not stop Modal helper sandbox sb-1; Modal ends it within 30 minutes. The stop request was not answered in 15 minutes.\n`)
    expect(modal.helperAt(0).terminated).toEqual([{ wait: true }])
    expect(modal.workers()).toHaveLength(1)
    expect(sandboxId).toBe(modal.workerAt(0).sandboxId)
  }))

test("a removal of the local archive that never ends is given up after one minute, and the launch returns its worker", () =>
  Effect.gen(function*() {
    const { executorWith, modal, submission } = yield* modalWorld
    const time = yield* TestTime.TestTime
    const submitted = submission()
    const executor = yield* executorWith({ files: filesWhoseRemovalNeverEnds(`${submitted.stagingDirectory}.tar`) })
    const sandboxId = yield* time.pace(Effect.map(executor.launch(submitted), (launched) => launched.runtimeId), 60_000)
    expect(existsSync(`${submitted.stagingDirectory}.tar`)).toBe(true)
    expect(modal.workers()).toHaveLength(1)
    expect(sandboxId).toBe(modal.workerAt(0).sandboxId)
  }))

test("a running worker is alive whatever its store holds: its store is looked at once, no helper is started, and nothing is stopped", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID, { "run.json": record() })
    const { box, run } = modal.worker()
    const alive: Observation = { _tag: "Alive", runtimeId: box.sandboxId }
    expect(yield* executor.observe(run)).toEqual(alive)
    writeFileSync(join(modal.directoryOf(ID), "complete.json"), JSON.stringify(finished()))
    expect(yield* executor.observe(run)).toEqual(alive)
    modal.unavailable = true
    expect(yield* executor.observe(run)).toEqual(alive)
    expect(modal.helpers()).toEqual([])
    expect(box.terminated).toEqual([])
    expect(box.detached).toBe(3)
    expect(modal.lookups).toEqual([])
    expect(box.stats).toEqual(["/run-data/complete.json"])
    expect(box.execs).toEqual([])
  }))

test("a look at the store of a cancelled worker that gets no answer is given up after 30 seconds for each file, the worker stays alive, and a late failure of the look breaks nothing", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    const time = yield* TestTime.TestTime
    modal.store(ID, { "complete.json": finished() })
    const { box, run } = modal.worker()
    const failLate: Array<(failure: Error) => void> = []
    modal.beforeStat = () =>
      new Promise<void>((_answered, fail) => {
        failLate.push(fail)
      })
    const started = yield* Clock.currentTimeMillis
    expect(yield* time.pace(executor.observe({ ...run, end: "cancelled" }), 30_000)).toEqual({ _tag: "Alive", runtimeId: box.sandboxId })
    expect((yield* Clock.currentTimeMillis) - started).toBe(60_000)
    expect(box.terminated).toEqual([])
    expect(failLate).toHaveLength(2)
    for (const fail of failLate) {
      fail(new Error("The sandbox has ended."))
      yield* realPause(1)
    }
  }))

test("a worker that wrote its completion record less than a minute ago is left alive", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID, { "complete.json": finished() })
    const { box, run } = modal.worker()
    expect(yield* executor.observe(run)).toEqual({ _tag: "Alive", runtimeId: box.sandboxId })
    expect(box.stats).toEqual(["/run-data/complete.json"])
    expect(box.terminated).toEqual([])
  }))

const storeWithOldRecord = Effect.fn("storeWithOldRecord")(function*(modal: FakeModal) {
  const store = modal.store(ID, { "complete.json": finished() })
  madeOlder(join(store, "complete.json"), { now: yield* Clock.currentTimeMillis, seconds: 120 })
  return store
})

test("a sandbox that is alive two minutes after its completion record is stopped with a wait, and the record is read through a reader", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    yield* storeWithOldRecord(modal)
    const { box, run } = modal.worker()
    expect(yield* executor.observe(run)).toEqual({ _tag: "Completed", record: finished(), runtimeId: box.sandboxId })
    expect(box.terminated).toEqual([{ wait: true }])
    expectReader(modal.helperAt(0))
  }))

test("a completion record that Modal commits after the stop of its sandbox is found after one reload, and no output is asked for", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    const store = modal.store(ID)
    writeFileSync(join(store, "complete.json"), JSON.stringify(finished()))
    madeOlder(join(store, "complete.json"), { now: yield* Clock.currentTimeMillis, seconds: 120 })
    modal.delayed = true
    const { box, run } = modal.worker()
    expect(yield* executor.observe(run)).toEqual({ _tag: "Completed", record: finished(), runtimeId: box.sandboxId })
    expect(modal.helperAt(0).reloads).toBe(1)
    expect(box.tails).toEqual([])
  }))

test("a sandbox that cannot be stopped after its completion record stays alive for this look, and no reader is started", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    yield* storeWithOldRecord(modal)
    const { box, run } = modal.worker()
    modal.terminateFailure = new Error("terminate failed")
    expect(yield* executor.observe(run)).toEqual({ _tag: "Alive", runtimeId: box.sandboxId })
    expect(box.terminated).toHaveLength(1)
    expect(modal.helpers()).toEqual([])
  }))

test("an ended worker with a completion record is read through one read-only helper without a reload, and its Volume is looked up, never created", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID, { "complete.json": finished() })
    const { box, run } = modal.worker({ exit: 0 })
    expect(yield* executor.observe(run)).toEqual({ _tag: "Completed", record: finished(), runtimeId: box.sandboxId })
    expect(modal.helpers()).toHaveLength(1)
    expectReader(modal.helperAt(0))
    expect(modal.helperAt(0).reloads).toBe(0)
    expect(box.execs).toEqual([])
    expect(box.tails).toEqual([])
    expect(modal.volumeRequests).toEqual([{ name: ID, params: { environment: "main" } }])
  }))

const commitsAtTheSecondReload = (modal: FakeModal): void => {
  writeFileSync(join(modal.directoryOf(ID), "complete.json"), JSON.stringify(finished()))
  modal.onReload = (count) => {
    if (count === 2) modal.commit(ID)
  }
}

test("after a clean exit the store is reloaded until the completion record is visible", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID, { "run.json": record() })
    const { box, run } = modal.worker({ exit: 0 })
    commitsAtTheSecondReload(modal)
    expect(yield* executor.observe(run)).toEqual({ _tag: "Completed", record: finished(), runtimeId: box.sandboxId })
    expect(modal.helperAt(0).reloads).toBe(2)
  }))

test("a clean exit whose completion record never shows is an exit with code 0 after five reloads, and no output is asked for", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID)
    const { box, run } = modal.worker({ exit: 0 })
    expect(yield* executor.observe(run)).toEqual({ _tag: "Exited", code: 0, runtimeId: box.sandboxId })
    expect(modal.helperAt(0).reloads).toBe(5)
    expectReader(modal.helperAt(0))
    expect(box.tails).toEqual([])
  }))

test("a worker that ended with an error and whose completion record is committed late gets the record after two reloads, and nothing is printed", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID, { "run.json": record() })
    const { box, run } = modal.worker({ exit: 124 })
    commitsAtTheSecondReload(modal)
    expect(yield* executor.observe(run)).toEqual({ _tag: "Completed", record: finished(), runtimeId: box.sandboxId })
    expect((yield* it.printed).err).toBe("")
    expect(modal.helperAt(0).reloads).toBe(2)
    expect(box.tails).toEqual([])
  }))

test("a worker that ended with an error and without a completion record is an exit with its code after five reloads, and the last 40 entries of its output are printed", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID, { "run.json": record() })
    modal.output = ["cp: cannot stat '/run-data/runtime/.'", ": No such file or directory\n"]
    const { box, run } = modal.worker({ exit: 137 })
    expect(yield* executor.observe(run)).toEqual({ _tag: "Exited", code: 137, runtimeId: box.sandboxId })
    expect(modal.helperAt(0).reloads).toBe(5)
    expect(box.tails).toEqual([{ entries: 40 }])
    expect((yield* it.printed).err).toBe(
      `Run ${ID} ended with code 137 and without a completion record. The last output of its sandbox:\ncp: cannot stat '/run-data/runtime/.': No such file or directory\n`
    )
  }))

test("a worker that ended with an error prints nothing when it has no output and when its output cannot be read", () =>
  Effect.gen(function*() {
    for (const logFailure of [undefined, new Error("logs are not available")]) {
      const { executor, modal } = yield* modalWorld
      modal.store(ID)
      modal.logFailure = logFailure
      const { box, run } = modal.worker({ exit: 3 })
      expect(yield* executor.observe(run)).toEqual({ _tag: "Exited", code: 3, runtimeId: box.sandboxId })
      expect(box.tails).toHaveLength(1)
    }
    expect((yield* it.printed).err).toBe("")
  }))

const FORGOTTEN = record({ state: "running", modal: { runtime_id: "sb-forgotten" } })

const notKnown = (run: { readonly sandbox: string; readonly id: string }): string =>
  `Modal does not know sandbox ${run.sandbox} of run ${run.id} in app ultrafuzz, environment main. A run that was launched from another Modal workspace or environment is not visible with this profile.\n`

test("when Modal no longer knows the sandbox, the completion record is read from the store, and nothing is printed", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID, { "complete.json": finished() })
    expect(yield* executor.observe(FORGOTTEN)).toEqual({ _tag: "Completed", record: finished(), runtimeId: "sb-forgotten" })
    expect((yield* it.printed).err).toBe("")
    expectReader(modal.helperAt(0))
  }))

test("a runtime ID that Modal does not know is followed by one lookup by the name of the run, and the worker that is found there is alive, later exited, without a helper", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID, { "run.json": record() })
    const { box } = modal.worker()
    expect(yield* executor.observe(FORGOTTEN)).toEqual({ _tag: "Alive", runtimeId: box.sandboxId })
    expect(modal.lookups).toEqual([LOOKUP_BY_NAME])
    expect(modal.helpers()).toEqual([])
    box.exit = 0
    expect(yield* executor.observe(FORGOTTEN)).toMatchObject({ _tag: "Exited", code: 0, runtimeId: box.sandboxId })
  }))

test("a worker that Modal forgot and that wrote its record 20 seconds ago is alive, and nothing is printed", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    const now = yield* Clock.currentTimeMillis
    modal.store(ID, { "run.json": record({ state: "running", last_observed_at: isoAt(now - 20_000) }) })
    expect(yield* executor.observe(FORGOTTEN)).toEqual({ _tag: "Alive", runtimeId: "sb-forgotten" })
    expect((yield* it.printed).err).toBe("")
    expect(modal.lookups).toEqual([LOOKUP_BY_NAME])
    expectReader(modal.helperAt(0))
  }))

test("a sandbox that Modal forgot and whose store shows no live worker is unknown, and the notice about it is printed once for each run", () =>
  Effect.gen(function*() {
    const now = yield* Clock.currentTimeMillis
    const stores: ReadonlyArray<StoreFiles> = [
      { "run.json": record({ state: "running", last_observed_at: isoAt(now - 600_000) }) },
      { "run.json": record() },
      { "run.json": "{not json" },
      {}
    ]
    const other = record({ run: OTHER_ID, state: "running", modal: { runtime_id: "sb-other" } })
    for (const files of stores) {
      const { executor, modal } = yield* modalWorld
      modal.store(ID, files)
      const first = yield* noticesOf(executor.observe(FORGOTTEN))
      expect(first.value).toEqual({ _tag: "Unknown" })
      expect(first.printed).toBe(notKnown({ sandbox: "sb-forgotten", id: ID }))
      const later = yield* noticesOf(Effect.all([executor.observe(FORGOTTEN), executor.observe(FORGOTTEN), executor.observe(FORGOTTEN)], { concurrency: 1 }))
      expect(later.value).toEqual([{ _tag: "Unknown" }, { _tag: "Unknown" }, { _tag: "Unknown" }])
      expect(later.printed).toBe("")
      const second = yield* noticesOf(Effect.andThen(executor.observe(other), executor.observe(other)))
      expect(second.printed).toBe(notKnown({ sandbox: "sb-other", id: OTHER_ID }))
    }
  }))

test("the notice about a forgotten sandbox is printed again after the worker was seen alive in between", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    const now = yield* Clock.currentTimeMillis
    const beat = (age: number) => modal.store(ID, { "run.json": record({ state: "running", last_observed_at: isoAt(now - age) }) })
    const twoLooks = noticesOf(Effect.andThen(executor.observe(FORGOTTEN), executor.observe(FORGOTTEN)))
    beat(600_000)
    expect((yield* twoLooks).printed).toBe(notKnown({ sandbox: "sb-forgotten", id: ID }))
    beat(20_000)
    const alive = yield* noticesOf(executor.observe(FORGOTTEN))
    expect(alive.value).toEqual({ _tag: "Alive", runtimeId: "sb-forgotten" })
    expect(alive.printed).toBe("")
    beat(600_000)
    expect((yield* twoLooks).printed).toBe(notKnown({ sandbox: "sb-forgotten", id: ID }))
  }))

test("a lookup by name that fails is an error, not an unknown run", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.lookupFailure = grpcFailure(14, "UNAVAILABLE: connection refused")
    expect((yield* Effect.flip(executor.observe(FORGOTTEN))).message).toContain("UNAVAILABLE")
  }))

test("a launch that left no sandbox and no store is unknown to Modal after one lookup by name", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    expect(yield* executor.observe(record())).toEqual({ _tag: "Unknown" })
    expect(modal.lookups).toEqual([LOOKUP_BY_NAME])
    expect(modal.boxes).toEqual([])
  }))

test("the store of a launch without a sandbox is read once a minute at most, without a reload", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID, { "run.json": record() })
    for (const _look of [1, 2, 3]) expect(yield* executor.observe(record())).toEqual({ _tag: "Unknown" })
    expect(modal.lookups).toHaveLength(3)
    expect(modal.helpers()).toHaveLength(1)
    expectReader(modal.helperAt(0))
    expect(modal.helperAt(0).reloads).toBe(0)
  }))

test("the completion record of a launch without a sandbox is found in its store", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID, { "complete.json": finished() })
    expect(yield* executor.observe(record())).toEqual({ _tag: "Completed", record: finished(), runtimeId: undefined })
  }))

test("the store of a run whose sandbox Modal forgot is read at every look, without a reload", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID)
    yield* executor.observe(FORGOTTEN)
    yield* executor.observe(FORGOTTEN)
    expect(modal.helpers().map((box) => box.reloads)).toEqual([0, 0])
  }))

test("a run that the host has already ended gets one look at its store for each status, without the reloads for a late commit, and a record that shows later is taken", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    const store = modal.store(ID, { "run.json": record() })
    const { box, run } = modal.worker({ exit: 124 })
    const ended: RunRecord = { ...run, state: "finished", status: "failed", end: "error", exit_code: 124, unrecorded: true }
    for (const _look of [1, 2]) expect(yield* executor.observe(ended)).toEqual({ _tag: "Exited", code: 124, runtimeId: box.sandboxId })
    expect(modal.helpers().map((helper) => helper.reloads)).toEqual([0, 0])
    for (const helper of modal.helpers()) expectReader(helper)
    writeFileSync(join(store, "complete.json"), JSON.stringify(finished()))
    modal.commit(ID)
    expect(yield* executor.observe(ended)).toEqual({ _tag: "Completed", record: finished(), runtimeId: box.sandboxId })
    expect(modal.helperAt(2).reloads).toBe(0)
  }))

test("a completion record of another run is rejected, and the reader is stopped", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID, { "complete.json": finished(OTHER_ID) })
    expect((yield* Effect.flip(executor.observe(modal.worker({ exit: 0 }).run))).message).toBe("Completion record belongs to another run")
    expectReader(modal.helperAt(0))
  }))

const UNUSABLE_RECORDS: ReadonlyArray<{ readonly plant: (path: string) => void; readonly reason: string }> = [
  { plant: (path) => writeFileSync(path, "{not json"), reason: "" },
  { plant: (path) => writeFileSync(path, JSON.stringify({ ...finished(), schema: "ultrafuzz.run.v1" })), reason: "Invalid v0.2 run record" },
  { plant: (path) => mkdirSync(path), reason: "Invalid stored run record" },
  {
    plant: (path) => {
      writeFileSync(path, "")
      truncateSync(path, 16 * 1024 * 1024 + 1)
    },
    reason: "Invalid stored run record"
  }
]

test("a completion record that is damaged, of another version, no file or larger than 16 MiB ends the run as a run without one, with one notice and without a reload, and with no notice for a run that the host has ended", () =>
  Effect.gen(function*() {
    for (const { plant, reason } of UNUSABLE_RECORDS) {
      for (const exit of [0, 1]) {
        const { executor, modal } = yield* modalWorld
        plant(join(modal.store(ID), "complete.json"))
        const { box, run } = modal.worker({ exit })
        const exited: Observation = { _tag: "Exited", code: exit, runtimeId: box.sandboxId }
        const first = yield* noticesOf(executor.observe(run))
        expect(first.value).toEqual(exited)
        expect(first.printed).toStartWith(`The completion record of run ${ID} cannot be used (${reason}`)
        expect(first.printed.match(/cannot be used/g)).toHaveLength(1)
        expect(first.printed).toEndWith("The run is handled as a run without one.\n")
        expect(modal.helperAt(0).reloads).toBe(0)
        expectReader(modal.helperAt(0))
        const afterTheEnd = yield* noticesOf(executor.observe({ ...run, state: "finished" }))
        expect(afterTheEnd.value).toEqual(exited)
        expect(afterTheEnd.printed).toBe("")
      }
    }
  }))

test("a reader that cannot reach its sandbox is an error, and the reader is stopped", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID, { "complete.json": finished() })
    const { run } = modal.worker({ exit: 0 })
    modal.unavailable = true
    expect((yield* Effect.flip(executor.observe(run))).message).toBe("The Sandbox is unavailable. This Sandbox may have already shut down.")
    expectReader(modal.helperAt(0))
  }))

test("a poll that fails for another reason than an unknown sandbox is an error, and no helper is started", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID, { "complete.json": finished() })
    const { run } = modal.worker()
    modal.pollFailure = grpcFailure(14, "UNAVAILABLE: connection refused")
    expect((yield* Effect.flip(executor.observe(run))).message).toContain("UNAVAILABLE")
    expect(modal.helpers()).toEqual([])
  }))

const cancelledSecondsAgo = Effect.fn("cancelledSecondsAgo")(function*(modal: FakeModal, seconds: number) {
  const marker = join(modal.store(ID), "cancelled")
  writeFileSync(marker, "")
  madeOlder(marker, { now: yield* Clock.currentTimeMillis, seconds })
  return modal.worker()
})

test("a cancelled worker that is alive 600 seconds after the request is stopped by Modal with a wait, and its store is read", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    const { box, run } = yield* cancelledSecondsAgo(modal, 600)
    expect(yield* executor.observe({ ...run, end: "cancelled" })).toEqual({ _tag: "Exited", code: 137, runtimeId: box.sandboxId })
    expect(box.terminated).toEqual([{ wait: true }])
    expectReader(modal.helperAt(0))
  }))

test("a cancelled worker is left alone in its grace period of 300 seconds and in the 60 seconds after it, after a look at both files", () =>
  Effect.gen(function*() {
    for (const seconds of [120, 330]) {
      const { executor, modal } = yield* modalWorld
      const { box, run } = yield* cancelledSecondsAgo(modal, seconds)
      yield* executor.observe({ ...run, end: "cancelled" })
      expect(box.stats).toEqual(["/run-data/complete.json", "/run-data/cancelled"])
      expect(box.terminated).toEqual([])
    }
  }))

test("an old cancellation marker does not stop a worker whose record is not cancelled", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    const { box, run } = yield* cancelledSecondsAgo(modal, 600)
    yield* executor.observe(run)
    expect(box.terminated).toEqual([])
  }))

test("the store of a running worker is looked at again after a minute", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    const time = yield* TestTime.TestTime
    modal.store(ID, { "run.json": record() })
    const { box, run } = modal.worker()
    yield* executor.observe(run)
    yield* executor.observe(run)
    expect(box.stats).toEqual(["/run-data/complete.json"])
    yield* time.advance(61_000)
    yield* executor.observe(run)
    expect(box.stats).toEqual(["/run-data/complete.json", "/run-data/complete.json"])
  }))

test("the store of a launch without a sandbox is read again after a minute", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    const time = yield* TestTime.TestTime
    modal.store(ID, { "run.json": record() })
    yield* executor.observe(record())
    yield* executor.observe(record())
    expect(modal.helpers()).toHaveLength(1)
    yield* time.advance(61_000)
    yield* executor.observe(record())
    expect(modal.helpers()).toHaveLength(2)
  }))

test("a stop that failed is tried again after a minute, not before, and the record is then read", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    const time = yield* TestTime.TestTime
    yield* storeWithOldRecord(modal)
    const { box, run } = modal.worker()
    modal.terminateFailure = new Error("terminate failed")
    yield* executor.observe(run)
    yield* executor.observe(run)
    expect(box.terminated).toHaveLength(1)
    yield* time.advance(61_000)
    modal.terminateFailure = undefined
    expect(yield* executor.observe(run)).toEqual({ _tag: "Completed", record: finished(), runtimeId: box.sandboxId })
    expect(box.terminated).toHaveLength(2)
  }))

test("a request for the completion record that fails stays an error with its own words, also when it fails like a parser: nothing is printed, and the reader is stopped", () =>
  Effect.gen(function*() {
    for (const fault of [new SyntaxError("Unexpected token < in JSON at position 0"), new Error("Invalid file descriptor: 7")]) {
      const { executor, modal } = yield* modalWorld
      modal.store(ID, { "complete.json": finished() })
      const { run } = modal.worker({ exit: 0 })
      modal.beforeStat = () => Promise.reject(fault)
      const failure = yield* Effect.flip(executor.observe(run))
      expect(failure.message).toBe(fault.message)
      expect(firstCause(failure)).toBe(fault)
      expectReader(modal.helperAt(0))
    }
    expect((yield* it.printed).err).toBe("")
  }))

test("a reader whose stop is not answered is given up after two minutes, and the observation keeps its answer", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    const time = yield* TestTime.TestTime
    modal.store(ID, { "complete.json": finished() })
    const { box, run } = modal.worker({ exit: 0 })
    const stop = gate()
    modal.helperStop = stop.passed
    expect(yield* time.pace(executor.observe(run), 120_000)).toEqual({ _tag: "Completed", record: finished(), runtimeId: box.sandboxId })
    expect((yield* it.printed).err).toBe("Could not stop Modal helper sandbox sb-2; Modal ends it within 30 minutes. The stop request was not answered in 2 minutes.\n")
    expectReader(modal.helperAt(0))
    stop.open()
    yield* realPause(1)
  }))

const OUTPUTS: StoreFiles = {
  "complete.json": finished(),
  "prompt.txt": "not an output",
  "outputs/run.yml": "id: run\n",
  "outputs/raw/report.md": "# Report\n",
  "outputs/raw/sessions/a/b.json": '{"deep":true}',
  "outputs/raw/empty.txt": ""
}

const NOT_REGULAR = "non-regular file excluded; the original stays in the Modal Volume"

const UNSUPPORTED_NAME = "unsupported file name (backslash or control character); the original stays in the Modal Volume"

const COPY_LIMIT_MS = 21_300_000

const byPath = (omitted: RunRecord["omitted"]): RunRecord["omitted"] => [...omitted].sort((a, b) => a.path < b.path ? -1 : 1)

const downloadTo = (executor: Executor, destination: string) => executor.downloadOutputs({ record: record({ state: "finished" }), destination })

const outsideOf = (collected: string): Array<string> => readdirSync(dirname(collected)).filter((name) => name !== "collected")

const collectedOddOutputs = Effect.gen(function*() {
  const world = yield* modalWorld
  const store = world.modal.store(ID, OUTPUTS)
  mkdirSync(join(store, "outputs/raw/hollow"))
  symlinkSync("/etc/hostname", join(store, "outputs/raw/outside-link"))
  symlinkSync("sessions", join(store, "outputs/raw/sessions-link"))
  linkSync(join(store, "outputs/raw/report.md"), join(store, "outputs/raw/same-report.md"))
  writeFileSync(join(store, "outputs/raw/tool.sh"), "#!/bin/sh\n")
  chmodSync(join(store, "outputs/raw/tool.sh"), 0o4777)
  chmodSync(join(store, "outputs/raw/sessions"), 0o700)
  expect(Bun.spawnSync(["mkfifo", join(store, "outputs/raw/pipe")]).exitCode).toBe(0)
  world.modal.commit(ID)
  const destination = join(world.scratch(), "collected")
  return { ...world, destination, omitted: yield* downloadTo(world.executor, destination) }
})

test("a download brings regular files, empty files, both names of a hard link and nested directories, and records links and pipes as omitted", () =>
  Effect.gen(function*() {
    const { destination, omitted } = yield* collectedOddOutputs
    expect(byPath(omitted)).toEqual([
      { path: "raw/outside-link", reason: NOT_REGULAR },
      { path: "raw/pipe", reason: NOT_REGULAR },
      { path: "raw/sessions-link", reason: NOT_REGULAR }
    ])
    expect(listing(destination)).toEqual([
      "raw/",
      "raw/empty.txt",
      "raw/hollow/",
      "raw/report.md",
      "raw/same-report.md",
      "raw/sessions/",
      "raw/sessions/a/",
      "raw/sessions/a/b.json",
      "raw/tool.sh",
      "run.yml"
    ])
    for (const path of listing(destination)) expect(lstatSync(join(destination, path)).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(destination, "raw/report.md"), "utf8")).toBe("# Report\n")
    expect(readFileSync(join(destination, "raw/same-report.md"), "utf8")).toBe("# Report\n")
    expect(readFileSync(join(destination, "raw/sessions/a/b.json"), "utf8")).toBe('{"deep":true}')
    expect(readFileSync(join(destination, "raw/empty.txt"), "utf8")).toBe("")
  }))

test("downloaded files get mode 644 and directories mode 755, whatever their modes in the store were", () =>
  Effect.gen(function*() {
    const { destination } = yield* collectedOddOutputs
    expect(lstatSync(join(destination, "raw/tool.sh")).mode & 0o7777).toBe(0o644)
    expect(lstatSync(join(destination, "raw/sessions")).mode & 0o7777).toBe(0o755)
  }))

test("a download packs the outputs once in a reader that lives six hours and copies the parts of the archive until one is missing, and no archive stays beside the destination", () =>
  Effect.gen(function*() {
    const { destination, modal } = yield* collectedOddOutputs
    expect(modal.helpers()).toHaveLength(1)
    const helper = modal.helperAt(0)
    expectReader(helper)
    expect(helper.execs).toHaveLength(1)
    expect(helper.execs[0]?.slice(0, 2)).toEqual(["sh", "-c"])
    expect(helper.execs[0]?.slice(3)).toEqual(["sh", "/tmp/ultrafuzz-outputs.tar", "/run-data/outputs"])
    expect(helper.execOptions).toEqual([{ stdout: "ignore", timeoutMs: 7_200_000 }])
    expect(helper.options).toMatchObject({ command: ["sleep", "21600"], timeoutMs: 21_600_000, cpu: 0.25, memoryMiB: 256 })
    expect(modal.copies).toEqual(["/tmp/ultrafuzz-outputs.tar.0000", "/tmp/ultrafuzz-outputs.tar.0001"])
    expect(outsideOf(destination)).toEqual([])
  }))

const LONG_NAME = `raw/${"d".repeat(120)}/${"f".repeat(130)}.txt`

const SPACED_NAME = "raw/two words/naïve файл.txt"

const manyFiles = (): StoreFiles => {
  const files: Record<string, string> = { [`outputs/${LONG_NAME}`]: "long", [`outputs/${SPACED_NAME}`]: "spaced" }
  for (let index = 0; index < 300; index++) files[`outputs/raw/part-${index % 40}/file-${index}.txt`] = `content ${index}`
  return files
}

const expectManyFiles = (destination: string): void => {
  expect(listing(destination).filter((path) => !path.endsWith("/"))).toHaveLength(302)
  for (let index = 0; index < 300; index++) expect(readFileSync(join(destination, `raw/part-${index % 40}/file-${index}.txt`), "utf8")).toBe(`content ${index}`)
  expect(readFileSync(join(destination, LONG_NAME), "utf8")).toBe("long")
  expect(readFileSync(join(destination, SPACED_NAME), "utf8")).toBe("spaced")
}

test("302 files, among them names longer than 100 bytes, with spaces and in other alphabets, arrive unchanged with one pack command and two copy requests", () =>
  Effect.gen(function*() {
    const { executor, modal, scratch } = yield* modalWorld
    modal.store(ID, manyFiles())
    const destination = join(scratch(), "collected")
    expect(yield* downloadTo(executor, destination)).toEqual([])
    expectManyFiles(destination)
    expect(modal.helperAt(0).execs).toHaveLength(1)
    expect(modal.copies).toHaveLength(2)
  }))

test("an archive that is larger than the part size is copied in numbered parts and gives the same files", () =>
  Effect.gen(function*() {
    const { executorWith, modal, scratch } = yield* modalWorld
    modal.store(ID, manyFiles())
    const destination = join(scratch(), "collected")
    expect(yield* downloadTo(yield* executorWith({ settings: { copyPartSize: "64K" } }), destination)).toEqual([])
    expect(modal.copies.length).toBeGreaterThan(3)
    expect(modal.copies.at(-1)).toBe(`/tmp/ultrafuzz-outputs.tar.${String(modal.copies.length - 1).padStart(4, "0")}`)
    expectManyFiles(destination)
  }))

test("a part size that is more than a size is refused when the executor is made", () =>
  Effect.gen(function*() {
    const { executorWith } = yield* modalWorld
    expect((yield* Effect.flip(executorWith({ settings: { copyPartSize: "1M; rm -rf /" } }))).message).toBe("Invalid archive part size")
  }))

interface TarEntry {
  readonly name: string
  readonly type?: string
  readonly body?: string
  readonly target?: string
}

const tarEntry = ({ body = "", name, target = "", type = "0" }: TarEntry): Buffer => {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, "latin1")
  header.write(target, 157, 100, "latin1")
  header.write("0000644\0", 100)
  header.write("0000000\0", 108)
  header.write("0000000\0", 116)
  header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124)
  header.write("00000000000\0", 136)
  header.write("        ", 148)
  header.write(type, 156)
  header.write("ustar\x0000", 257)
  header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148)
  return Buffer.concat([header, Buffer.from(body), Buffer.alloc((512 - body.length % 512) % 512)])
}

const TAR_END = Buffer.alloc(1024)

const REPORT_ENTRY = tarEntry({ name: "./raw/report.md", body: "# Report\n" })

const downloadOfArchive = Effect.fn("downloadOfArchive")(function*(archive: Buffer) {
  const world = yield* modalWorld
  world.modal.store(ID, OUTPUTS)
  world.modal.archive = archive
  const parent = world.scratch()
  return { ...world, parent, destination: join(parent, "collected"), download: downloadTo(world.executor, join(parent, "collected")) }
})

test("an archive with a name that leaves the destination is rejected before anything is written, and the reader is stopped", () =>
  Effect.gen(function*() {
    const leaving = [
      tarEntry({ name: "../escape" }),
      tarEntry({ name: "/etc/absolute" }),
      tarEntry({ name: "./raw/../../escape" }),
      tarEntry({ name: "raw/..", type: "5" }),
      tarEntry({ name: "..", type: "5" }),
      tarEntry({ name: "./raw/back\\slash/../../../escape" })
    ]
    for (const entry of leaving) {
      const { download, modal, parent } = yield* downloadOfArchive(Buffer.concat([REPORT_ENTRY, entry, TAR_END]))
      expect((yield* Effect.flip(download)).message).toBe("Invalid remote artifact path")
      expect(listing(parent)).toEqual(["collected/"])
      expectReader(modal.helperAt(0))
    }
  }))

test("entries whose names have a backslash or a control character are left out and recorded with their names escaped, and the other files arrive", () =>
  Effect.gen(function*() {
    const { destination, download, parent } = yield* downloadOfArchive(Buffer.concat([
      REPORT_ENTRY,
      tarEntry({ name: "line\nbreak", body: "a" }),
      tarEntry({ name: "./raw/workspace/my\\ notes.txt", body: "b" }),
      tarEntry({ name: "./raw/tab\tname", body: "c" }),
      tarEntry({ name: "./raw/odd\\dir/", type: "5" }),
      tarEntry({ name: "./raw/odd\\dir/inside.txt", body: "d" }),
      tarEntry({ name: "./raw/transcript\t.jsonl", body: "{}" }),
      TAR_END
    ]))
    expect(byPath(yield* download)).toEqual([
      { path: "line\\nbreak", reason: UNSUPPORTED_NAME },
      { path: "raw/odd\\\\dir", reason: UNSUPPORTED_NAME },
      { path: "raw/odd\\\\dir/inside.txt", reason: UNSUPPORTED_NAME },
      { path: "raw/tab\\tname", reason: UNSUPPORTED_NAME },
      { path: "raw/transcript\\t.jsonl", reason: UNSUPPORTED_NAME },
      { path: "raw/workspace/my\\\\ notes.txt", reason: UNSUPPORTED_NAME }
    ])
    expect(listing(parent)).toEqual(["collected/", "collected/raw/", "collected/raw/report.md"])
    expect(readFileSync(join(destination, "raw/report.md"), "utf8")).toBe("# Report\n")
  }))

test("a symbolic link and a hard link in the archive are recorded and not made, and a later entry under the name of the link becomes a file in a directory of its own", () =>
  Effect.gen(function*() {
    const { destination, download, parent } = yield* downloadOfArchive(Buffer.concat([
      REPORT_ENTRY,
      tarEntry({ name: "./raw/link", type: "2", target: "/etc" }),
      tarEntry({ name: "./raw/hard", type: "1", target: "/etc/hostname" }),
      tarEntry({ name: "./raw/link/inside.txt", body: "inside" }),
      TAR_END
    ]))
    expect(byPath(yield* download)).toEqual([{ path: "raw/hard", reason: NOT_REGULAR }, { path: "raw/link", reason: NOT_REGULAR }])
    expect(listing(parent)).toEqual(["collected/", "collected/raw/", "collected/raw/link/", "collected/raw/link/inside.txt", "collected/raw/report.md"])
    expect(lstatSync(join(destination, "raw/link")).isDirectory()).toBe(true)
  }))

test("an archive that is cut off, one that is only zeros and a file that is no archive are rejected in the words of the tar library before anything is written", () =>
  Effect.gen(function*() {
    const broken = [
      Buffer.concat([REPORT_ENTRY, tarEntry({ name: "./raw/cut.txt", body: "x".repeat(2000) }).subarray(0, 900)]),
      Buffer.alloc(10240),
      Buffer.from("not an archive")
    ]
    for (const bytes of broken) {
      const { download, parent } = yield* downloadOfArchive(bytes)
      expect((yield* Effect.flip(download)).message).toContain("TAR_")
      expect(listing(parent)).toEqual(["collected/"])
    }
  }))

test("a worker that wrote no outputs gives an empty directory", () =>
  Effect.gen(function*() {
    const { executor, modal, scratch } = yield* modalWorld
    modal.store(ID, { "run.json": record() })
    const destination = join(scratch(), "collected")
    expect(yield* downloadTo(executor, destination)).toEqual([])
    expect(listing(destination)).toEqual([])
    expectReader(modal.helperAt(0))
  }))

test("an outputs entry that is a link is not followed: the download gives an empty directory", () =>
  Effect.gen(function*() {
    const { executor, modal, scratch } = yield* modalWorld
    symlinkSync("/etc", join(modal.store(ID), "outputs"))
    modal.commit(ID)
    const destination = join(scratch(), "collected")
    expect(yield* downloadTo(executor, destination)).toEqual([])
    expect(listing(destination)).toEqual([])
  }))

test("a download from a Volume that does not exist is an error that names the Volume and the run, and no sandbox is made", () =>
  Effect.gen(function*() {
    const { executor, modal, scratch } = yield* modalWorld
    const failure = yield* Effect.flip(downloadTo(executor, join(scratch(), "collected")))
    expect(failure.message).toBe(`Modal Volume ${ID} was not found. The outputs of run ${ID} cannot be collected.`)
    expect(modal.boxes).toEqual([])
  }))

const FAILED_DOWNLOADS: ReadonlyArray<{ readonly arrange: (modal: FakeModal) => void; readonly message: string }> = [
  {
    arrange: (modal) => {
      modal.exits.set("sh", 2)
      modal.stderr = "tar: /run-data/outputs: Cannot open: Input/output error\n"
    },
    message: "Could not pack the run outputs (exit 2): tar: /run-data/outputs: Cannot open: Input/output error"
  },
  {
    arrange: (modal) => {
      modal.copyFailure = new Error("copy failed")
    },
    message: "copy failed"
  },
  {
    arrange: (modal) => {
      modal.copyFailure = new sdk.SandboxFilesystemFileTooLargeError("File too large: /tmp/ultrafuzz-outputs.tar.0000")
    },
    message: `A part of the outputs archive of run ${ID} is too large to copy. The outputs stay in Modal Volume ${ID}.`
  },
  {
    arrange: (modal) => {
      modal.exits.set("sh", 2)
      modal.stderr = "tar: /run-data/outputs/raw: Cannot read: Deadline exceeded\n"
    },
    message: "Could not pack the run outputs (exit 2): tar: /run-data/outputs/raw: Cannot read: Deadline exceeded"
  },
  {
    arrange: (modal) => {
      modal.waitFailure = new Error("Deadline exceeded while waiting for exec 0123")
    },
    message: `The outputs of run ${ID} were not packed in 120 minutes. They stay in Modal Volume ${ID}.`
  }
]

test("a pack that fails, also with the words of a time limit in its output, a pack that the SDK ends at its time limit, a copy that fails and a part that is too large are errors with their own sentences: the destination stays empty, and the reader is stopped", () =>
  Effect.gen(function*() {
    for (const { arrange, message } of FAILED_DOWNLOADS) {
      const { executor, modal, scratch } = yield* modalWorld
      modal.store(ID, OUTPUTS)
      arrange(modal)
      const parent = scratch()
      expect((yield* Effect.flip(downloadTo(executor, join(parent, "collected")))).message).toBe(message)
      expect(listing(parent)).toEqual(["collected/"])
      expectReader(modal.helperAt(0))
    }
  }))

test("a copy that does not end in 355 minutes is an error that names the run and the Volume, and the part that arrives later is removed", () =>
  Effect.gen(function*() {
    const { executor, modal, scratch } = yield* modalWorld
    const time = yield* TestTime.TestTime
    modal.store(ID, OUTPUTS)
    const arrival = gate()
    modal.copyWait = arrival.passed
    const parent = scratch()
    const failure = yield* Effect.flip(time.pace(downloadTo(executor, join(parent, "collected")), COPY_LIMIT_MS))
    expect(failure.message).toBe(`The outputs of run ${ID} were not copied in 355 minutes. They stay in Modal Volume ${ID}.`)
    expectReader(modal.helperAt(0))
    expect(listing(parent)).toEqual(["collected/"])
    arrival.open()
    yield* eventually(() => modal.arrived === 1)
    yield* eventually(() => readdirSync(parent).length === 1)
    expect(listing(parent)).toEqual(["collected/"])
  }))

test("a download removes the part files and the copy files of the SDK that an earlier download left beside the destination, and no other file", () =>
  Effect.gen(function*() {
    const { executor, modal, scratch } = yield* modalWorld
    modal.store(ID, OUTPUTS)
    const destination = join(scratch(), "collected")
    writeFileSync(`${destination}.tar.0a1b2c3d.part`, "old part")
    writeFileSync(join(dirname(destination), ".modal-sandbox-fs-tmp-0011223344556677"), "old copy")
    writeFileSync(join(dirname(destination), "run.json"), "{}")
    yield* downloadTo(executor, destination)
    expect(outsideOf(destination)).toEqual(["run.json"])
  }))

test("each download has its own part file: the late copy of an earlier download does not change a later download, and no part stays", () =>
  Effect.gen(function*() {
    const { executor, modal, scratch } = yield* modalWorld
    const time = yield* TestTime.TestTime
    const store = modal.store(ID, OUTPUTS)
    const destination = join(scratch(), "collected")
    const firstArrival = gate()
    modal.copyWait = firstArrival.passed
    const givenUp = yield* Effect.flip(time.pace(downloadTo(executor, destination), COPY_LIMIT_MS))
    expect(givenUp.message).toBe(`The outputs of run ${ID} were not copied in 355 minutes. They stay in Modal Volume ${ID}.`)
    writeFileSync(join(store, "outputs/raw/report.md"), "# Second report\n")
    modal.commit(ID)
    const secondArrival = gate()
    modal.copyWait = secondArrival.passed
    const second = yield* Effect.forkChild(downloadTo(executor, destination))
    yield* eventually(() => modal.copies.length === 2)
    expect(modal.copies).toEqual(["/tmp/ultrafuzz-outputs.tar.0000", "/tmp/ultrafuzz-outputs.tar.0000"])
    secondArrival.open()
    firstArrival.open()
    expect(yield* Fiber.join(second)).toEqual([])
    expect(readFileSync(join(destination, "raw/report.md"), "utf8")).toBe("# Second report\n")
    yield* eventually(() => modal.arrived === 2)
    yield* eventually(() => outsideOf(destination).length === 0)
    expect(outsideOf(destination)).toEqual([])
  }))

test("a cancellation of a run for which Modal has no sandbox, with or without a runtime ID, answers that the runtime is unknown after a lookup by name", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    expect(yield* executor.cancel(record())).toBe("runtime-unknown")
    expect(yield* executor.cancel(FORGOTTEN)).toBe("runtime-unknown")
    expect(modal.lookups).toHaveLength(2)
    expect(modal.boxes).toEqual([])
  }))

test("a cancellation of a worker that has ended sends nothing and stops nothing", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID)
    const { box, run } = modal.worker({ exit: 0 })
    expect(yield* executor.cancel(run)).toBe("stop-requested")
    expect(box.execs).toEqual([])
    expect(box.terminated).toEqual([])
    expect(box.detached).toBe(1)
  }))

test("a cancellation with a runtime ID that Modal does not know reaches the worker that still runs under the name of the run", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID)
    const { box } = modal.worker()
    expect(yield* executor.cancel(FORGOTTEN)).toBe("stop-requested")
    expect(modal.lookups).toEqual([LOOKUP_BY_NAME])
    expect(box.execs).toHaveLength(1)
    expect(box.execs[0]?.[2]).toContain("touch /run-data/cancelled")
    expect(box.detached).toBe(1)
  }))

test("a cancellation runs one stop script in the worker with a limit of 60 seconds: the sandbox is not terminated, the Volume is kept, and no helper is started", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID)
    const { box, run } = modal.worker()
    expect(yield* executor.cancel(run)).toBe("stop-requested")
    expect(box.execs).toHaveLength(1)
    expect(box.execs[0]?.slice(0, 2)).toEqual(["sh", "-c"])
    expect(box.execs[0]).toHaveLength(3)
    expect(box.execs[0]?.[2]).toContain("touch /run-data/cancelled")
    expect(box.execOptions).toEqual([{ stdout: "ignore", stderr: "ignore", timeoutMs: 60_000 }])
    expect(box.terminated).toEqual([])
    expect(box.detached).toBe(1)
    expect(modal.deleted).toEqual([])
    expect(modal.helpers()).toEqual([])
  }))

const stopScriptFor = Effect.fn("stopScriptFor")(function*(store: (modal: FakeModal) => string) {
  const { executor, modal } = yield* modalWorld
  const directory = store(modal)
  const { box, run } = modal.worker()
  yield* executor.cancel(run)
  return { directory, script: (box.execs[0]?.[2] ?? "").replaceAll("/run-data", directory) }
})

const processThatIgnoresTerm = (store: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.spawn(["sh", "-c", `trap 'echo term > "${store}/signal"' TERM; echo ready; while :; do sleep 0.05; done`], { stdout: "pipe", stderr: "ignore" })
    ),
    (worker) => Effect.sync(() => worker.kill("SIGKILL"))
  )

test("the stop script marks the store, sends TERM to the worker and, after the grace period of 300 seconds, KILL to a worker that ignores it", () =>
  Effect.gen(function*() {
    const { directory, script } = yield* stopScriptFor((modal) => modal.store(ID))
    const shortened = script.replace("sleep 300;", "sleep 1;")
    expect(shortened).not.toContain("/run-data")
    expect(shortened).toContain("sleep 1; kill -KILL")
    const worker = yield* processThatIgnoresTerm(directory)
    const reader = worker.stdout.getReader()
    expect(new TextDecoder().decode((yield* Effect.promise(() => reader.read())).value)).toBe("ready\n")
    reader.releaseLock()
    writeFileSync(join(directory, "worker.pid"), `${worker.pid}\n`)
    expect(Bun.spawnSync(["sh", "-c", shortened], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0)
    yield* Effect.promise(() => worker.exited)
    expect(readFileSync(join(directory, "signal"), "utf8")).toBe("term\n")
    expect(worker.signalCode).toBe("SIGKILL")
    expect(existsSync(join(directory, "cancelled"))).toBe(true)
  }))

test("the stop script marks the store and fails without a signal when worker.pid is no number", () =>
  Effect.gen(function*() {
    const { directory, script } = yield* stopScriptFor((modal) => modal.store(ID))
    writeFileSync(join(directory, "worker.pid"), "12x4\n")
    const stopped = Bun.spawnSync(["sh", "-c", script], { stdout: "ignore", stderr: "pipe" })
    expect(stopped.exitCode).toBe(1)
    expect(stopped.stderr.toString()).toBe("")
    expect(existsSync(join(directory, "cancelled"))).toBe(true)
  }))

test("a sandbox that ends before the stop script runs is a cancellation that worked", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID)
    const { box, run } = modal.worker()
    modal.onExec = (sandbox) => {
      sandbox.exit = 0
      throw new Error("Sandbox has already finished")
    }
    expect(yield* executor.cancel(run)).toBe("stop-requested")
    expect(box.detached).toBe(1)
  }))

test("a stop script that cannot be started in a sandbox that still runs is an error", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID)
    const { run } = modal.worker()
    modal.onExec = () => {
      throw new Error("exec failed")
    }
    expect((yield* Effect.flip(executor.cancel(run))).message).toBe("exec failed")
  }))

test("a cancellation of a worker whose poll fails is an error", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID)
    const { run } = modal.worker()
    modal.pollFailure = grpcFailure(14, "UNAVAILABLE: connection refused")
    expect((yield* Effect.flip(executor.cancel(run))).message).toContain("UNAVAILABLE")
  }))

interface Held {
  readonly reached: Effect.Effect<void>
  readonly answer: () => void
}

const interruptedAt = Effect.fn("interruptedAt")(function*<A, E, R>(work: Effect.Effect<A, E, R>, held: Held) {
  const fiber = yield* Effect.forkChild(work)
  yield* held.reached
  const interruption = yield* Effect.forkChild(Fiber.interrupt(fiber))
  yield* realPause(50)
  const stillWorks = fiber.pollUnsafe() === undefined
  held.answer()
  yield* Fiber.join(interruption)
  return { stillWorks, exit: yield* Fiber.await(fiber) }
})

const interruptedWhenReached = Effect.fn("interruptedWhenReached")(function*<A, E, R>(work: Effect.Effect<A, E, R>, reached: Promise<void>) {
  const fiber = yield* Effect.forkChild(work)
  yield* Effect.promise(() => reached)
  yield* Fiber.interrupt(fiber)
  return yield* Fiber.await(fiber)
})

const heldWorkerRequest = (modal: FakeModal) => {
  const request = heldRequest()
  modal.beforeCreate = (params) => params.name ? request.hold() : Promise.resolve()
  return request
}

const unpackThatNeverEnds = (modal: FakeModal): Promise<void> => {
  const unpacking = gate()
  modal.beforeWait = () => {
    unpacking.open()
    return neverAnswered()
  }
  return unpacking.passed
}

const asTheEngineCalls = <A, E, R>(launch: Effect.Effect<A, E, R>) => {
  const handedBack: Array<A> = []
  return { handedBack, launch: Effect.uninterruptible(Effect.tap(launch, (launched) => Effect.sync(() => handedBack.push(launched)))) }
}

test("an interruption during the worker request waits for the answer of Modal, and nothing of the run is removed", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    const request = heldWorkerRequest(modal)
    const workersBeforeTheAnswer: Array<number> = []
    const interrupted = yield* interruptedAt(launch(), {
      reached: request.reached,
      answer: () => {
        workersBeforeTheAnswer.push(modal.workers().length)
        request.answer()
      }
    })
    expect(interrupted.stillWorks).toBe(true)
    expect(workersBeforeTheAnswer).toEqual([0])
    expect(Exit.hasInterrupts(interrupted.exit)).toBe(true)
    expect(modal.workers()).toHaveLength(1)
    expect(modal.secretEntries).toEqual([{ OPENROUTER_API_KEY: KEY }])
    expect(modal.deleted).toEqual([])
    expect(modal.lookups).toEqual([])
    expect(listing(modal.directoryOf(ID))).toContain("job.json")
  }))

test("an interruption while the helper fills the store stops the helper with a wait, removes the local archive and keeps the Volume", () =>
  Effect.gen(function*() {
    const { executor, modal, submission } = yield* modalWorld
    const submitted = submission()
    const archive = `${submitted.stagingDirectory}.tar`
    const unpacking = unpackThatNeverEnds(modal)
    const fiber = yield* Effect.forkChild(executor.launch(submitted))
    yield* Effect.promise(() => unpacking)
    expect(existsSync(archive)).toBe(true)
    yield* Fiber.interrupt(fiber)
    expect(modal.helpers()).toHaveLength(1)
    expect(modal.helperAt(0).terminated).toEqual([{ wait: true }])
    expect(modal.helperAt(0).detached).toBe(1)
    expect(existsSync(archive)).toBe(false)
    expect(modal.workers()).toEqual([])
    expect(modal.secretEntries).toEqual([])
    expect(modal.lookups).toEqual([])
    expect(modal.deleted).toEqual([])
  }))

test("a caller that allows no interruption, as the engine, gets the sandbox ID of a worker request that was asked to stop", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    const request = heldWorkerRequest(modal)
    const engine = asTheEngineCalls(launch())
    const handedBackBeforeTheAnswer: Array<number> = []
    yield* interruptedAt(engine.launch, {
      reached: request.reached,
      answer: () => {
        handedBackBeforeTheAnswer.push(engine.handedBack.length)
        request.answer()
      }
    })
    expect(handedBackBeforeTheAnswer).toEqual([0])
    expect(modal.workers()).toHaveLength(1)
    expect(engine.handedBack).toEqual([modal.workerAt(0).sandboxId])
  }))

test("an interruption while the helper fills the store ends the launch also for a caller that allows no interruption", () =>
  Effect.gen(function*() {
    const { executor, modal, submission } = yield* modalWorld
    const submitted = submission()
    const engine = asTheEngineCalls(executor.launch(submitted))
    yield* interruptedWhenReached(engine.launch, unpackThatNeverEnds(modal))
    expect(engine.handedBack).toEqual([])
    expect(modal.helperAt(0).terminated).toEqual([{ wait: true }])
    expect(existsSync(`${submitted.stagingDirectory}.tar`)).toBe(false)
    expect(modal.workers()).toEqual([])
    expect(modal.secretEntries).toEqual([])
    expect(modal.deleted).toEqual([])
  }))

test("an interruption during an image build that never ends ends the launch also for a caller that allows no interruption, and no Volume is asked for", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    const building = gate()
    modal.beforeBuild = () => {
      building.open()
      return neverAnswered()
    }
    const engine = asTheEngineCalls(launch())
    yield* interruptedWhenReached(engine.launch, building.passed)
    expect(engine.handedBack).toEqual([])
    expect(modal.volumeRequests).toEqual([])
    expect(modal.workers()).toEqual([])
  }))

test("a worker request that Modal refuses after an interruption was requested ends the launch as interrupted: nothing is looked up, and the Volume stays", () =>
  Effect.gen(function*() {
    const { launch, modal } = yield* modalWorld
    const request = heldWorkerRequest(modal)
    modal.createFailure = refusingNamedSandboxes(new Error("Insufficient capacity to create sandbox."))
    const engine = asTheEngineCalls(launch())
    const { exit } = yield* interruptedAt(engine.launch, request)
    expect([Exit.hasInterrupts(exit), Exit.hasFails(exit), Exit.hasDies(exit)]).toEqual([true, false, false])
    expect(engine.handedBack).toEqual([])
    expect(modal.lookups).toEqual([])
    expect(modal.deleted).toEqual([])
    expect(listing(modal.directoryOf(ID))).toContain("job.json")
    expect(modal.workers()).toEqual([])
  }))

const VOLUME: StoreIdentity = { kind: "modal-volume", name: ID, id: `vo-${ID}`, createdAt: null }

const NO_IDENTITY = "launched before store identities were recorded; remove the Volume by hand"

const endedRunWithStore = Effect.map(modalWorld, (world) => {
  world.modal.store(ID, { "complete.json": finished() })
  const { box } = world.modal.worker({ exit: 0 })
  return { ...world, box, run: withVolumeId(record({ state: "finished", modal: { runtime_id: box.sandboxId } })) }
})

test("the look at the store of a run asks for the Volume by name in the environment of the record and never creates it, and a run without a Volume has no store", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    expect(yield* executor.inspectStore(record())).toEqual(Option.none())
    modal.store(ID)
    expect(yield* executor.inspectStore(record())).toEqual(Option.some(VOLUME))
    modal.volumeIds.set(ID, "vo-made-again")
    expect(yield* executor.inspectStore(record())).toEqual(Option.some({ ...VOLUME, id: "vo-made-again" }))
    expect(modal.volumeRequests).toEqual(Array.from({ length: 3 }, () => ({ name: ID, params: { environment: "main" } })))
    expect([modal.boxes, modal.lookups, modal.deletesById, modal.deleted]).toEqual([[], [], [], []])
  }))

test("the removal of a store polls the sandbox, looks the Volume up by name again without creating it, and deletes it by its ID, never by its name", () =>
  Effect.gen(function*() {
    const { box, executor, modal, run } = yield* endedRunWithStore
    expect(yield* executor.removeStore({ record: run, expected: VOLUME })).toEqual([{ kind: "modal-volume", name: ID, id: `vo-${ID}`, outcome: "deleted" }])
    expect(modal.deletesById).toEqual([{ volumeId: `vo-${ID}` }])
    expect(modal.deleted).toEqual([])
    expect(modal.volumeRequests).toEqual([{ name: ID, params: { environment: "main" } }])
    expect(modal.stores.has(ID)).toBe(false)
    expect([modal.helpers(), modal.lookups, box.terminated, box.execs]).toEqual([[], [], [], []])
    expect(box.detached).toBe(1)
  }))

test("a Volume whose ID is not the ID in the record, or not the ID of the look before, is retained with both IDs, and no delete request is sent", () =>
  Effect.gen(function*() {
    const madeAgain = yield* endedRunWithStore
    madeAgain.modal.volumeIds.set(ID, "vo-made-again")
    expect(yield* madeAgain.executor.removeStore({ record: madeAgain.run, expected: VOLUME })).toEqual([
      { kind: "modal-volume", name: ID, id: `vo-${ID}`, outcome: "retained", error: `Modal Volume ${ID} has ID vo-made-again, not vo-${ID}. It is left alone.` }
    ])
    const otherRecord = yield* endedRunWithStore
    expect(yield* otherRecord.executor.removeStore({ record: withVolumeId(otherRecord.run, "vo-of-the-launch"), expected: VOLUME })).toEqual([
      { kind: "modal-volume", name: ID, id: `vo-${ID}`, outcome: "retained", error: `Modal Volume ${ID} has ID vo-${ID}, not vo-of-the-launch. It is left alone.` }
    ])
    const otherLook = yield* endedRunWithStore
    expect(yield* otherLook.executor.removeStore({ record: otherLook.run, expected: { ...VOLUME, id: "vo-of-the-look" } })).toEqual([
      { kind: "modal-volume", name: ID, id: "vo-of-the-look", outcome: "retained", error: `Modal Volume ${ID} has ID vo-${ID}, not vo-of-the-look. It is left alone.` }
    ])
    for (const { modal } of [madeAgain, otherRecord, otherLook]) {
      expect([modal.deletesById, modal.deleted, modal.stores.has(ID)]).toEqual([[], [], true])
    }
  }))

test("a sandbox that still runs, found by its ID or by the name of the run, keeps the Volume with the words that it still runs: the Volume is not asked for, and the sandbox is not stopped", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID)
    const { box, run } = modal.worker()
    const volume: RunResource = { kind: "modal-volume", name: ID, id: `vo-${ID}` }
    const stillRuns = [{ ...volume, outcome: "retained" as const, error: "the sandbox still runs", runtime: "alive" as const }]
    expect(yield* executor.removeStore({ record: withVolumeId(run), expected: VOLUME })).toEqual(stillRuns)
    expect(modal.lookups).toEqual([])
    expect(yield* executor.removeStore({ record: withVolumeId(record({ state: "finished", modal: { runtime_id: "sb-forgotten" } })), expected: VOLUME })).toEqual(stillRuns)
    expect(modal.lookups).toEqual([LOOKUP_BY_NAME])
    expect([modal.volumeRequests, modal.deletesById, modal.deleted, box.terminated, box.execs]).toEqual([[], [], [], [], []])
    expect(modal.stores.has(ID)).toBe(true)
  }))

test("the removal of a store uses the app and the environment of the record, and for a record without an environment it names none", () =>
  Effect.gen(function*() {
    const elsewhere = yield* modalWorld
    elsewhere.modal.store(ID)
    const moved = withVolumeId(record({ state: "finished", modal: { app: "app-of-the-record", environment: "staging" } }))
    expect((yield* elsewhere.executor.removeStore({ record: moved, expected: VOLUME })).map((resource) => resource.outcome)).toEqual(["deleted"])
    expect(elsewhere.modal.lookups).toEqual([{ app: "app-of-the-record", name: ID, params: { environment: "staging", includeTerminated: true } }])
    expect(elsewhere.modal.volumeRequests).toEqual([{ name: ID, params: { environment: "staging" } }])
    expect(elsewhere.modal.appRequests).toEqual([])
    const unnamed = yield* modalWorld
    unnamed.modal.store(ID)
    const inTheDefault = withVolumeId(record({ state: "finished", modal: { app: "app-of-the-record", environment: undefined } }))
    yield* unnamed.executor.removeStore({ record: inTheDefault, expected: VOLUME })
    expect(unnamed.modal.lookups).toEqual([{ app: "app-of-the-record", name: ID, params: { includeTerminated: true } }])
    expect(unnamed.modal.volumeRequests).toEqual([{ name: ID, params: {} }])
  }))

test("a Modal record without a Volume ID keeps its Volume, with the advice to remove it by hand, and Modal is asked for nothing", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID, { "complete.json": finished() })
    expect(yield* executor.removeStore({ record: finished(), expected: VOLUME })).toEqual([{ kind: "modal-volume", name: ID, id: `vo-${ID}`, outcome: "retained", error: NO_IDENTITY }])
    expectNoRequest(modal)
    expect(modal.deletesById).toEqual([])
    expect(modal.stores.has(ID)).toBe(true)
  }))

test("a Volume that Modal no longer has is absent, also when it goes between the lookup and the delete request, and a delete request that fails keeps the Volume with the words of Modal", () =>
  Effect.gen(function*() {
    const gone = yield* endedRunWithStore
    gone.modal.stores.delete(ID)
    expect(yield* gone.executor.removeStore({ record: gone.run, expected: VOLUME })).toEqual([{ kind: "modal-volume", name: ID, id: `vo-${ID}`, outcome: "absent" }])
    expect(gone.modal.deletesById).toEqual([])
    const racing = yield* endedRunWithStore
    racing.modal.deleteFailure = grpcFailure(5, "NOT_FOUND: Volume not found")
    expect((yield* racing.executor.removeStore({ record: racing.run, expected: VOLUME })).map((resource) => resource.outcome)).toEqual(["absent"])
    const refused = yield* endedRunWithStore
    const refusal = grpcFailure(14, "UNAVAILABLE: connection refused")
    refused.modal.deleteFailure = refusal
    expect(yield* refused.executor.removeStore({ record: refused.run, expected: VOLUME })).toEqual([
      { kind: "modal-volume", name: ID, id: `vo-${ID}`, outcome: "retained", error: refusal.message }
    ])
    expect(refused.modal.stores.has(ID)).toBe(true)
  }))

test("a sandbox or a Volume that Modal cannot be asked for fails the removal and deletes nothing, and a record of the Docker executor is refused before any request", () =>
  Effect.gen(function*() {
    const noSandboxAnswer = yield* endedRunWithStore
    noSandboxAnswer.modal.pollFailure = grpcFailure(14, "UNAVAILABLE: connection refused")
    expect((yield* Effect.flip(noSandboxAnswer.executor.removeStore({ record: noSandboxAnswer.run, expected: VOLUME }))).message).toContain("UNAVAILABLE")
    expect([noSandboxAnswer.modal.volumeRequests, noSandboxAnswer.modal.deletesById]).toEqual([[], []])
    const noVolumeAnswer = yield* endedRunWithStore
    noVolumeAnswer.modal.volumeFailure = grpcFailure(7, "PERMISSION_DENIED: the Volume cannot be read")
    const unanswered = [
      yield* Effect.flip(noVolumeAnswer.executor.inspectStore(noVolumeAnswer.run)),
      yield* Effect.flip(noVolumeAnswer.executor.removeStore({ record: noVolumeAnswer.run, expected: VOLUME }))
    ]
    expect(unanswered.map((failure) => [failure._tag, failure.message.includes("PERMISSION_DENIED")])).toEqual([["ExecutorFailure", true], ["ExecutorFailure", true]])
    expect([noVolumeAnswer.modal.volumeRequests.length, noVolumeAnswer.modal.deletesById, noVolumeAnswer.modal.stores.has(ID)]).toEqual([2, [], true])
    const { executor, modal } = yield* modalWorld
    for (const failure of [yield* Effect.flip(executor.inspectStore(DOCKER_RECORD)), yield* Effect.flip(executor.removeStore({ record: DOCKER_RECORD, expected: VOLUME }))]) {
      expect(failure.message).toBe(`Run ${ID} belongs to the docker executor, not Modal.`)
    }
    expectNoRequest(modal)
  }))

const SETTINGS: Config = {
  defaults: { executor: "modal", harness: "opencode", model: "example/model", audit_profile: "v2/pareto" },
  modal: { app: "ultrafuzz", environment: "main", cpu: 4, memory_mib: 8192, timeout_seconds: 3600 },
  openrouter: { key_env: "EXAMPLE_KEY" },
  repositories: {},
  retention: { days: 7 }
}

test("recover of a named run reads its completion record through one reader, without a listing, and looks its Volume up without creating it", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID, { "complete.json": finished(), "run.json": record() })
    expect(yield* executor.recoverRecords({ config: SETTINGS, id: ID })).toEqual({ records: [withVolumeId(finished())], failures: [] })
    expect(modal.listRequests).toEqual([])
    expect(modal.helpers()).toHaveLength(1)
    expectReader(modal.helperAt(0))
    expect(modal.volumeRequests).toEqual([{ name: ID, params: { environment: "main" } }])
  }))

test("recover of a named run that has not finished reads run.json", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID, { "run.json": record({ state: "running" }) })
    expect(yield* executor.recoverRecords({ config: SETTINGS, id: ID })).toEqual({ records: [withVolumeId(record({ state: "running" }))], failures: [] })
  }))

test("recover writes the ID of the Volume into a record that names none, and leaves a Volume ID that the record names as it is", () =>
  Effect.gen(function*() {
    const before = yield* modalWorld
    before.modal.store(ID, { "complete.json": finished() })
    const [rebuilt] = (yield* before.executor.recoverRecords({ config: SETTINGS, id: ID })).records
    expect(rebuilt?.executor).toEqual(withVolumeId(finished()).executor)
    expect(Object.keys(rebuilt?.executor ?? {}).at(-1)).toBe("volume_id")
    const after = yield* modalWorld
    after.modal.store(ID, { "complete.json": withVolumeId(finished(), "vo-of-the-launch") })
    after.modal.listed.push({ name: ID, createdAt: 1_800_000_000 })
    expect(yield* after.executor.recoverRecords({ config: SETTINGS })).toEqual({ records: [withVolumeId(finished(), "vo-of-the-launch")], failures: [] })
  }))

test("recover of a named run without a Volume gives nothing and makes no sandbox", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    expect(yield* executor.recoverRecords({ config: SETTINGS, id: ID })).toEqual({ records: [], failures: [] })
    expect(modal.boxes).toEqual([])
  }))

test("recover leaves out a stored record of another run, of another Volume and of another executor", () =>
  Effect.gen(function*() {
    const differing = ["id, executor.volume_name", "executor.volume_name", "executor.name"]
    for (const [index, foreign] of [finished(OTHER_ID), record({ modal: { volume_name: OTHER_ID } }), { ...DOCKER_RECORD, executor: { ...DOCKER_RECORD.executor, volume_name: ID } }].entries()) {
      const { executor, modal } = yield* modalWorld
      modal.store(ID, { "complete.json": foreign })
      expect(yield* executor.recoverRecords({ config: SETTINGS, id: ID })).toEqual({
        records: [],
        failures: [{ store: ID, reason: `The stored run record does not match its store (${differing[index]})` }]
      })
    }
  }))

test("recover refuses a name that is no run ID, and a workspace without a modal table", () =>
  Effect.gen(function*() {
    const { executor } = yield* modalWorld
    expect((yield* Effect.flip(executor.recoverRecords({ config: SETTINGS, id: "../escape" }))).message).toBe("Invalid run id")
    const unconfigured = yield* Effect.flip(executor.recoverRecords({ config: { ...SETTINGS, modal: undefined } }))
    expect(unconfigured.message).toBe("Executor modal is not configured. Add a [modal] table to ultrafuzz.toml.")
  }))

test("recover follows the listing over more than 100 Volumes, mounts only the Volumes that are named like a run, each in one reader, and asks for the app once", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    const runs = new Map([[4, "20261126-000004-aaaaaaaa"], [150, "20261126-000150-bbbbbbbb"], [229, "20261126-000229-cccccccc"]])
    for (let index = 0; index < 230; index++) {
      modal.listed.push({ name: runs.get(index) ?? `dataset-${index}`, createdAt: 1_800_000_000 - index * 10, legacy: index === 150 || index === 99 })
    }
    for (const run of runs.values()) modal.store(run, { "complete.json": finished(run) })
    const recovered = yield* executor.recoverRecords({ config: SETTINGS })
    expect(recovered.records.map((run) => run.id).sort()).toEqual([...runs.values()])
    expect(modal.listRequests).toEqual([
      { environmentName: "main", pagination: { maxObjects: 100, createdBefore: 0 } },
      { environmentName: "main", pagination: { maxObjects: 100, createdBefore: 1_800_000_000 - 99 * 10 } },
      { environmentName: "main", pagination: { maxObjects: 100, createdBefore: 1_800_000_000 - 199 * 10 } }
    ])
    expect(modal.helpers()).toHaveLength(3)
    for (const [index, run] of [...runs.values()].entries()) expectReader(modal.helperAt(index), run)
    expect(modal.appRequests).toHaveLength(1)
  }))

test("a listing of exactly one full page ends at the empty page that follows it", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    for (let index = 0; index < 100; index++) modal.listed.push({ name: `dataset-${index}`, createdAt: 1_800_000_000 - index })
    expect(yield* executor.recoverRecords({ config: SETTINGS })).toEqual({ records: [], failures: [] })
    expect(modal.listRequests.map((request) => request.pagination.createdBefore)).toEqual([0, 1_800_000_000 - 99])
    expect(modal.boxes).toEqual([])
  }))

const GOOD_RUN = "20261126-000001-aaaaaaaa"
const GARBLED_RUN = "20261126-000002-bbbbbbbb"
const OLD_RUN = "20261126-000003-cccccccc"

const storesOfThreeRuns = Effect.gen(function*() {
  const world = yield* modalWorld
  world.modal.store(GOOD_RUN, { "complete.json": finished(GOOD_RUN) })
  world.modal.store(GARBLED_RUN, { "complete.json": "{not json" })
  world.modal.store(OLD_RUN, { "run.json": JSON.stringify({ ...record({ run: OLD_RUN }), schema: "ultrafuzz.run.v1" }) })
  world.modal.listed.push({ name: GARBLED_RUN, createdAt: 30 }, { name: OLD_RUN, createdAt: 20 }, { name: GOOD_RUN, createdAt: 10 }, { name: "20261126-000004-dddddddd", createdAt: 5 })
  return world
})

test("a listing skips a store with a record that cannot be used, with one line for each, and stops every reader", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* storesOfThreeRuns
    expect(yield* executor.recoverRecords({ config: SETTINGS })).toEqual({
      records: [withVolumeId(finished(GOOD_RUN))],
      failures: [{ store: GARBLED_RUN, reason: "JSON Parse error: Expected '}'" }, { store: OLD_RUN, reason: "Invalid v0.2 run record" }]
    })
    const printed = (yield* it.printed).err
    expect(printed).toContain(`Skipped Modal Volume ${GARBLED_RUN}: `)
    expect(printed).toContain(`Skipped Modal Volume ${OLD_RUN}: Invalid v0.2 run record`)
    expect(printed.match(/Skipped Modal Volume/g)).toHaveLength(2)
    expect(modal.helpers()).toHaveLength(3)
    for (const helper of modal.helpers()) expect(helper.terminated).toEqual([{ wait: false }])
  }))

test("recover of a named run with a record that cannot be used fails with the fault of the record", () =>
  Effect.gen(function*() {
    const { executor } = yield* storesOfThreeRuns
    expect((yield* Effect.flip(executor.recoverRecords({ config: SETTINGS, id: GARBLED_RUN }))).message).toContain("JSON Parse error")
    expect((yield* Effect.flip(executor.recoverRecords({ config: SETTINGS, id: OLD_RUN }))).message).toBe("Invalid v0.2 run record")
  }))

const SANDBOX_UNAVAILABLE = "The Sandbox is unavailable. This Sandbox may have already shut down."

test("recover of a named run fails when its reader cannot reach its sandbox, and a listing reports each such store and reads on", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* storesOfThreeRuns
    modal.unavailable = true
    expect((yield* Effect.flip(executor.recoverRecords({ config: SETTINGS, id: GOOD_RUN }))).message).toBe(SANDBOX_UNAVAILABLE)
    expect(yield* executor.recoverRecords({ config: SETTINGS })).toEqual({
      records: [],
      failures: [GARBLED_RUN, OLD_RUN, GOOD_RUN].map((store) => ({ store, reason: SANDBOX_UNAVAILABLE }))
    })
    for (const helper of modal.helpers()) expect(helper.terminated).toEqual([{ wait: false }])
  }))

const EMPTY_RUN = "20261126-000005-eeeeeeee"
const FOREIGN_RUN = "20261126-000006-ffffffff"
const UNREAD_RUN = "20261126-000007-abababab"
const NO_CAPACITY = "Insufficient capacity to create sandbox."

test("a listing reports a record that cannot be used, a store without a record, a record of another store and a store whose reader was refused, each once, and still reads the other stores", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(OLD_RUN, { "run.json": JSON.stringify({ ...record({ run: OLD_RUN }), schema: "ultrafuzz.run.v1" }) })
    modal.store(EMPTY_RUN)
    modal.store(FOREIGN_RUN, { "complete.json": record({ run: FOREIGN_RUN, modal: { volume_name: OTHER_ID } }) })
    modal.store(UNREAD_RUN, { "complete.json": finished(UNREAD_RUN) })
    modal.store(GOOD_RUN, { "complete.json": finished(GOOD_RUN) })
    modal.listed.push(...[OLD_RUN, EMPTY_RUN, FOREIGN_RUN, UNREAD_RUN, GOOD_RUN].map((name, index) => ({ name, createdAt: 50 - index })))
    const readers = { asked: 0 }
    modal.createFailure = () => ++readers.asked === 4 ? new Error(NO_CAPACITY) : undefined
    const failures = [
      { store: OLD_RUN, reason: "Invalid v0.2 run record" },
      { store: EMPTY_RUN, reason: "The store has no run record" },
      { store: FOREIGN_RUN, reason: "The stored run record does not match its store (executor.volume_name)" },
      { store: UNREAD_RUN, reason: NO_CAPACITY }
    ]
    expect(yield* executor.recoverRecords({ config: SETTINGS })).toEqual({ records: [withVolumeId(finished(GOOD_RUN))], failures })
    expect((yield* it.printed).err).toBe(failures.map(({ store, reason }) => `Skipped Modal Volume ${store}: ${reason}\n`).join(""))
    for (const helper of modal.helpers()) expect(helper.terminated).toEqual([{ wait: false }])
  }))

const NAME_OF_A_HOST_CREDENTIAL = "ULTRAFUZZ_MODAL_TEST_HOST_TOKEN"

const HOST_SECRET = "host-secret-of-the-recover-test"

test("a listing replaces a secret of the host in the reason of a store whose reader was refused, in the line on stderr and in the failure that it returns", () =>
  Effect.gen(function*() {
    yield* withEnvironment({ [NAME_OF_A_HOST_CREDENTIAL]: HOST_SECRET })
    const { executor, modal } = yield* modalWorld
    modal.store(UNREAD_RUN, { "complete.json": finished(UNREAD_RUN) })
    modal.listed.push({ name: UNREAD_RUN, createdAt: 50 })
    modal.createFailure = () => new Error(`The token ${HOST_SECRET} was refused.`)
    const reason = "The token [REDACTED] was refused."
    expect(yield* executor.recoverRecords({ config: SETTINGS })).toEqual({ records: [], failures: [{ store: UNREAD_RUN, reason }] })
    expect((yield* it.printed).err).toBe(`Skipped Modal Volume ${UNREAD_RUN}: ${reason}\n`)
  }))

test("recover of a named run reports a store without a record and a record of another store", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    modal.store(ID)
    expect(yield* executor.recoverRecords({ config: SETTINGS, id: ID })).toEqual({ records: [], failures: [{ store: ID, reason: "The store has no run record" }] })
    modal.store(ID, { "complete.json": finished(OTHER_ID) })
    expect((yield* executor.recoverRecords({ config: SETTINGS, id: ID })).failures).toEqual([
      { store: ID, reason: "The stored run record does not match its store (id, executor.volume_name)" }
    ])
  }))

const KEY_VARIABLE = "ULTRAFUZZ_MODAL_UNIT_KEY"

const workspaceWith = Effect.fn("workspaceWith")(function*(config: (source: string) => string) {
  const { home, source } = yield* workspaceWithSource()
  writeFileSync(join(home, "ultrafuzz.toml"), config(source))
  return home
})

const engineOver = (home: string, executor: Executor) =>
  <A, E>(work: Effect.Effect<A, E, Engine>) =>
    processOutput(work.pipe(
      Effect.provide(engineWith({ home, executors: ExecutorRegistry.loadedOnceBy(() => Effect.succeed(executor)) })),
      Effect.provideService(HostEnvironment, { [KEY_VARIABLE]: KEY })
    ))

const configOfLocalSource = (source: string): string =>
  `[defaults]\nexecutor="modal"\nharness="opencode"\nmodel="provider/example"\naudit_profile="v2/pareto"\n[openrouter]\nkey_env="${KEY_VARIABLE}"\n[modal]\napp="ultrafuzz"\ncpu=2\nmemory_mib=2048\ntimeout_seconds=3600\n[repositories.example]\nurl=${JSON.stringify(source)}\n`

const OUTPUTS_OF_A_WORKER = {
  "outputs/prompt.txt": "Audit.",
  "outputs/raw/report.md": "# Report\nNo findings.\n",
  "outputs/raw/transcript.jsonl": '{"text":"work"}\n',
  "outputs/raw/profile/prompt.mdx": "Audit."
}

live("a run goes through launch, status, cancel, collection and recover of the engine with Modal calls only: no worker is terminated, no Volume is deleted, every helper is stopped, and the key is only in the secret", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    const home = yield* workspaceWith(configOfLocalSource)
    yield* engineOver(home, executor)(Effect.gen(function*() {
      const engine = yield* Engine
      const run = yield* engine.launch({ repository: "example", label: "cloud" })
      const worker = modal.workerAt(modal.workers().length - 1)
      const store = modal.directoryOf(run.id)
      expect(run).toMatchObject({ state: "running", executor: { name: "modal", app: "ultrafuzz", volume_name: run.id, runtime_id: worker.sandboxId } })
      expect(worker.options).toMatchObject({ name: run.id, cpu: 2, cpuLimit: 2, memoryMiB: 2048, memoryLimitMiB: 2048, timeoutMs: 3_900_000 })
      expect((yield* engine.status(run.id)).state).toBe("running")
      expect(modal.helpers().every((helper) => helper.terminated.length === 1)).toBe(true)

      expect((yield* engine.cancel(run.id)).end).toBe("cancelled")
      expect(worker.execs).toHaveLength(1)
      expect(worker.terminated).toEqual([])

      for (const [path, text] of Object.entries(OUTPUTS_OF_A_WORKER)) {
        mkdirSync(dirname(join(store, path)), { recursive: true })
        writeFileSync(join(store, path), text)
      }
      symlinkSync("/etc/hostname", join(store, "outputs/raw/outside-link"))
      const ended = { ...jobIn(store).record, state: "finished", status: "succeeded", end: "cancelled", exit_code: 0, finished_at: isoAt(yield* Clock.currentTimeMillis) }
      writeFileSync(join(store, "complete.json"), JSON.stringify(ended))
      modal.commit(run.id)
      worker.exit = 0
      const done = yield* engine.status(run.id)
      expect(done).toMatchObject({ state: "finished", status: "succeeded", end: "cancelled", collection: { state: "collected" }, publication: { state: "disabled" } })
      expect(readFileSync(done.collection.report ?? "", "utf8")).toContain("No findings.")
      expect(done.omitted.map((item) => item.path)).toContain("raw/outside-link")
      expect(contents(join(home, "runs", run.id))).not.toContain(KEY)

      rmSync(join(home, "runs", run.id), { recursive: true })
      modal.listed.push({ name: run.id, createdAt: 1_800_000_000 })
      expect((yield* engine.recover()).runs.map((found) => found.id)).toEqual([run.id])
      expect((yield* engine.status(run.id)).collection.state).toBe("collected")

      expect(modal.helpers().length).toBeGreaterThanOrEqual(4)
      for (const helper of modal.helpers()) expect(helper.terminated).toHaveLength(1)
      expect(worker.terminated).toEqual([])
      expect(modal.deleted).toEqual([])
      expect(modal.secretEntries).toEqual([{ OPENROUTER_API_KEY: KEY }])
      expect(JSON.stringify([modal.boxes.map((box) => [box.options, box.mounts, box.execs]), modal.log, modal.volumeRequests, modal.builds])).not.toContain(KEY)
      expect(contents(store)).not.toContain(KEY)
    }))
  }), 30_000)

live("the engine writes the Volume ID of a launch on Modal as the last handle of the local record, and the record in the store names the same Volume", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    const home = yield* workspaceWith(configOfLocalSource)
    yield* engineOver(home, executor)(Effect.gen(function*() {
      const run = yield* (yield* Engine).launch({ repository: "example", label: "identity" })
      const local: unknown = JSON.parse(readFileSync(join(home, "runs", run.id, "run.json"), "utf8"))
      expect(run.executor).toMatchObject({ name: "modal", volume_name: run.id, volume_id: `vo-${run.id}` })
      expect(at(local, "executor")).toEqual(run.executor)
      expect(Object.keys(run.executor).slice(-3)).toEqual(["volume_name", "runtime_id", "volume_id"])
      expect(jobIn(modal.directoryOf(run.id)).record.executor).toMatchObject({ volume_name: run.id, volume_id: `vo-${run.id}` })
    }))
  }), 30_000)

test("a launch on Modal that fails with the Volume left names the ID of that Volume in its failure, whether the answer of the worker request was lost or the lookup of the sandbox failed", () =>
  Effect.gen(function*() {
    const { executor, modal, submission } = yield* modalWorld
    modal.createFailure = refusingNamedSandboxes(grpcFailure(14, "the answer was lost"))
    const lost = yield* Effect.flip(executor.launch(submission()))
    modal.createFailure = refusingNamedSandboxes(new Error("connection reset"))
    modal.lookupFailure = grpcFailure(14, "UNAVAILABLE: connection refused")
    const unseen = yield* Effect.flip(executor.launch(submission()))
    for (const failure of [lost, unseen]) {
      expect(failure._tag).toBe("LaunchUnconfirmed")
      expect(failure._tag === "LaunchUnconfirmed" ? failure.storeId : undefined).toBe(`vo-${ID}`)
    }
    expect(modal.lookups).toHaveLength(1)
    expect(modal.stores.has(ID)).toBe(true)
  }))

live("a run on Modal whose launch answer was lost has the Volume ID as the last handle of its local record from the failed launch on, keeps it through the status checks that find the sandbox and the completion record, and its store can then be removed", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    const home = yield* workspaceWith(configOfLocalSource)
    modal.createFailure = (params) => {
      if (!params.name) return undefined
      modal.worker({ run: params.name })
      return new Error("connection reset")
    }
    yield* engineOver(home, executor)(Effect.gen(function*() {
      const engine = yield* Engine
      const failure = yield* Effect.flip(engine.launch({ repository: "example", label: "lost-answer" }))
      const [unconfirmed] = yield* engine.list
      const id = unconfirmed?.id ?? ""
      expect(failure.message).toBe(`Run ${id}: connection reset Use status to reconcile a possibly accepted launch.`)
      const handles = { volume_name: id, runtime_id: null, volume_id: `vo-${id}` }
      expect(unconfirmed).toMatchObject({ state: "launching", error: "connection reset", executor: handles })
      expect(Object.keys(unconfirmed?.executor ?? {}).slice(-3)).toEqual(Object.keys(handles))
      expect(jobIn(modal.directoryOf(id)).record.executor).toMatchObject(handles)

      const running = yield* engine.status(id)
      expect(running).toMatchObject({ state: "running", executor: { ...handles, runtime_id: `sb-worker-${id}` } })

      const store = modal.directoryOf(id)
      for (const [path, text] of Object.entries(OUTPUTS_OF_A_WORKER)) {
        mkdirSync(dirname(join(store, path)), { recursive: true })
        writeFileSync(join(store, path), text)
      }
      const ended = { ...jobIn(store).record, state: "finished", status: "succeeded", end: "completed", exit_code: 0, finished_at: isoAt(yield* Clock.currentTimeMillis) }
      writeFileSync(join(store, "complete.json"), JSON.stringify(ended))
      modal.commit(id)
      modal.workerAt(modal.workers().length - 1).exit = 0
      const done = yield* engine.status(id)
      expect(done).toMatchObject({ state: "finished", status: "succeeded", collection: { state: "collected" }, executor: { ...handles, runtime_id: `sb-worker-${id}` } })
      expect(Object.keys(done.executor).slice(-3)).toEqual(Object.keys(handles))
      expect(at(JSON.parse(readFileSync(join(home, "runs", id, "run.json"), "utf8")), "executor")).toEqual(done.executor)

      const expected = Option.getOrThrow(yield* executor.inspectStore(done))
      expect(yield* executor.removeStore({ record: done, expected })).toEqual([{ kind: "modal-volume", name: id, id: `vo-${id}`, outcome: "deleted" }])
      expect(modal.deletesById).toEqual([{ volumeId: `vo-${id}` }])
    }))
  }), 30_000)

const at = (value: unknown, ...path: ReadonlyArray<string>): unknown =>
  path.reduce<unknown>((inner, key) => Predicate.hasProperty(inner, key) ? inner[key] : undefined, value)

const BASICS = {
  appGetOrCreate: () => ({ appId: "ap-test" }),
  environmentGetOrCreate: () => ({ environmentId: "en-test", metadata: { name: "main", settings: { imageBuilderVersion: "2025.06", webhookSuffix: "" } } }),
  imageGetOrCreate: () => ({ imageId: "im-test", result: { status: 1 } }),
  volumeGetOrCreate: () => ({ volumeId: "vo-test", metadata: { version: 2, name: ID } }),
  sandboxCreateV2: () => ({ sandboxId: "sb-test", taskId: "ta-test", tunnels: [] })
}

const notFound = (): never => {
  throw new ClientError("/modal.client.ModalClient/Example", Status.NOT_FOUND, "not found")
}

test("through the real SDK, prepare sends the app lookup and one image build with the instructions of the Dockerfile", () =>
  Effect.gen(function*() {
    const { executorWith } = yield* modalWorld
    const { calls, client } = sdkOverTransport(BASICS)
    yield* (yield* executorWith({ client: () => client })).prepare(record())
    expect(calls.map((call) => call.method)).toEqual(["appGetOrCreate", "environmentGetOrCreate", "imageGetOrCreate", "imageGetOrCreate"])
    expect(calls[0]?.request).toMatchObject({ appName: "ultrafuzz", environmentName: "main", objectCreationType: 1 })
    expect(calls[2]?.request).toMatchObject({
      appId: "ap-test",
      builderVersion: "2025.06",
      forceBuild: false,
      image: { dockerfileCommands: ["FROM example/base:1"], contextFiles: [], baseImages: [], secretIds: [] }
    })
    expect(calls[3]?.request).toMatchObject({
      image: {
        dockerfileCommands: ["FROM base", "ARG TOOL=1", "RUN install    tool", "WORKDIR /run-data"],
        contextFiles: [],
        secretIds: [],
        baseImages: [{ dockerTag: "base", imageId: "im-test" }]
      }
    })
  }))

const launchForTheRealSdk = Effect.gen(function*() {
  const { launch, modal } = yield* modalWorld
  yield* launch(record({ modal: { timeout_seconds: 86_400 } }))
  const { calls, client } = sdkOverTransport(BASICS)
  const app = yield* Effect.promise(() => client.apps.fromName("ultrafuzz", { environment: "main", createIfMissing: true }))
  const volume = yield* Effect.promise(() => client.volumes.fromName(ID, { environment: "main", createIfMissing: true, version: 2 }))
  const volumeRequest = calls.at(-1)?.request
  const replay = (box: FakeSandbox, given: { readonly mount: typeof volume; readonly secrets: ReadonlyArray<Record<string, string>> }) =>
    Effect.promise(async () => {
      const { app: _app, image: _image, secrets: _secrets, ...options } = box.options
      const secrets = await Promise.all(given.secrets.map((entries) => client.secrets.fromObject(entries)))
      const sandbox = await client.sandboxes.create(app, client.images.fromRegistry("example/base:1"), { ...options, volumes: { "/run-data": given.mount }, secrets })
      return { sandboxId: sandbox.sandboxId, call: calls.at(-1), methods: calls.map((call) => call.method) }
    })
  return { modal, volume, volumeRequest, replay }
})

test("the real SDK asks for the Volume of a launch by its name, to be created with version 2", () =>
  Effect.gen(function*() {
    const { volumeRequest } = yield* launchForTheRealSdk
    expect(volumeRequest).toMatchObject({ deploymentName: ID, environmentName: "main", objectCreationType: 1, version: 2 })
  }))

test("the real SDK accepts the worker options of a launch of 24 hours, and the key travels only as a secret of the request", () =>
  Effect.gen(function*() {
    const { modal, replay, volume } = yield* launchForTheRealSdk
    const worker = yield* replay(modal.workerAt(0), { mount: volume, secrets: modal.secretEntries })
    expect(worker.sandboxId).toBe("sb-test")
    expect(worker.call?.method).toBe("sandboxCreateV2")
    expect(at(worker.call?.request, "appId")).toBe("ap-test")
    expect(at(worker.call?.request, "definition")).toMatchObject({
      name: ID,
      runtime: "vm",
      entrypointArgs: WORKER_COMMAND,
      imageId: "im-test",
      timeoutSecs: 86_400,
      secretIds: [],
      resources: { milliCpu: 4000, memoryMb: 8192 },
      volumeMounts: [{ volumeId: "vo-test", mountPath: "/run-data", allowBackgroundCommits: true, readOnly: false }]
    })
    expect(at(worker.call?.request, "definition", "idleTimeoutSecs")).toBeUndefined()
    expect(at(worker.call?.request, "secretSources")).toEqual([{ env: { contents: { OPENROUTER_API_KEY: KEY } } }])
    expect(JSON.stringify(at(worker.call?.request, "definition"))).not.toContain(KEY)
    expect(worker.methods).not.toContain("secretGetOrCreate")
  }))

test("the real SDK accepts the helper options of a launch, without a name and without a secret, and mounts the Volume of a reader read-only", () =>
  Effect.gen(function*() {
    const { modal, replay, volume } = yield* launchForTheRealSdk
    const helper = yield* replay(modal.helperAt(0), { mount: volume, secrets: [] })
    expect(helper.sandboxId).toBe("sb-test")
    expect(at(helper.call?.request, "definition")).toMatchObject({
      entrypointArgs: ["sleep", "1800"],
      timeoutSecs: 1800,
      resources: { milliCpu: 250, memoryMb: 256 },
      volumeMounts: [{ mountPath: "/run-data", readOnly: false }]
    })
    expect(at(helper.call?.request, "definition", "name")).toBeUndefined()
    expect(at(helper.call?.request, "secretSources")).toEqual([])
    const reader = yield* replay(modal.helperAt(0), { mount: volume.withMountOptions({ readOnly: true }), secrets: [] })
    expect(reader.sandboxId).toBe("sb-test")
    expect(at(reader.call?.request, "definition", "volumeMounts")).toMatchObject([{ volumeId: "vo-test", mountPath: "/run-data", readOnly: true }])
  }))

const RUN_WITH_SANDBOX = record({ state: "running", modal: { runtime_id: "sb-0123456789" } })

const observedThroughTheSdk = Effect.fn("observedThroughTheSdk")(function*(wait: () => unknown) {
  const { executorWith } = yield* modalWorld
  const { calls, client } = sdkOverTransport({ ...BASICS, sandboxWaitV2: wait, sandboxGetFromNameV2: notFound, volumeGetOrCreate: notFound })
  const seen = yield* noticesOf((yield* executorWith({ client: () => client })).observe(RUN_WITH_SANDBOX))
  return { calls, seen: seen.value, printed: seen.printed }
})

test("through the real SDK, a sandbox without a result is alive after one wait request with no time, and its Volume is not asked for", () =>
  Effect.gen(function*() {
    const running = yield* observedThroughTheSdk(() => ({ result: undefined }))
    expect(running.seen).toEqual({ _tag: "Alive", runtimeId: "sb-0123456789" })
    expect(running.calls[0]).toEqual({ method: "sandboxWaitV2", request: { sandboxId: "sb-0123456789", timeout: 0 } })
    expect(running.calls.filter((call) => call.method === "sandboxWaitV2")).toHaveLength(1)
    expect(running.calls.map((call) => call.method)).not.toContain("volumeGetOrCreate")
  }))

test("through the real SDK, the exit code of a sandbox arrives as reported, a time limit as 124 and a stop as 137", () =>
  Effect.gen(function*() {
    const results = [
      { result: { status: 1, exitcode: 0 }, code: 0 },
      { result: { status: 2, exitcode: 3 }, code: 3 },
      { result: { status: 4, exitcode: 0 }, code: 124 },
      { result: { status: 3, exitcode: 0 }, code: 137 }
    ]
    for (const { code, result } of results) {
      expect((yield* observedThroughTheSdk(() => ({ result }))).seen).toEqual({ _tag: "Exited", code, runtimeId: "sb-0123456789" })
    }
  }))

test("through the real SDK, a sandbox ID that is not found is followed by a lookup by name among ended sandboxes too and by a lookup of the Volume without creation, and the run is unknown with a notice", () =>
  Effect.gen(function*() {
    const unknown = yield* observedThroughTheSdk(notFound)
    expect(unknown.seen).toEqual({ _tag: "Unknown" })
    expect(unknown.calls.map((call) => call.method)).toEqual(["sandboxWaitV2", "sandboxGetFromNameV2", "volumeGetOrCreate"])
    expect(unknown.calls[1]?.request).toEqual({ sandboxName: ID, appName: "ultrafuzz", environmentName: "main", includeTerminated: true })
    expect(unknown.calls[2]?.request).toMatchObject({ deploymentName: ID, environmentName: "main", objectCreationType: 0 })
    expect(unknown.printed).toContain("Modal does not know sandbox sb-0123456789")
  }))

test("through the real SDK, the removal of a store sends one wait request for the sandbox, a lookup of the Volume without creation and one delete request that holds the Volume ID alone, and a delete request that finds nothing is an absent store", () =>
  Effect.gen(function*() {
    const { executorWith } = yield* modalWorld
    const ended = { sandboxWaitV2: () => ({ result: { status: 1, exitcode: 0 } }) }
    const removal = { record: withVolumeId(RUN_WITH_SANDBOX, "vo-test"), expected: { ...VOLUME, id: "vo-test" } }
    const deleting = sdkOverTransport({ ...BASICS, ...ended, volumeDelete: () => ({}) })
    expect(yield* (yield* executorWith({ client: () => deleting.client })).removeStore(removal)).toEqual([{ kind: "modal-volume", name: ID, id: "vo-test", outcome: "deleted" }])
    expect(deleting.calls.map((call) => call.method)).toEqual(["sandboxWaitV2", "volumeGetOrCreate", "volumeDelete"])
    expect(deleting.calls[1]?.request).toMatchObject({ deploymentName: ID, environmentName: "main", objectCreationType: 0 })
    expect(deleting.calls[2]?.request).toEqual({ volumeId: "vo-test" })
    const lost = sdkOverTransport({ ...BASICS, ...ended, volumeDelete: notFound })
    expect((yield* (yield* executorWith({ client: () => lost.client })).removeStore(removal)).map((resource) => resource.outcome)).toEqual(["absent"])
    const noVolume = sdkOverTransport({ ...BASICS, ...ended, volumeGetOrCreate: notFound })
    const looking = yield* executorWith({ client: () => noVolume.client })
    expect(yield* looking.inspectStore(removal.record)).toEqual(Option.none())
    expect((yield* looking.removeStore(removal)).map((resource) => resource.outcome)).toEqual(["absent"])
    expect(noVolume.calls.map((call) => call.method)).not.toContain("volumeDelete")
  }))

test("through the real SDK, a wait request that fails for another reason than a sandbox that is not found is an error", () =>
  Effect.gen(function*() {
    const unavailable = observedThroughTheSdk(() => {
      throw new ClientError("/modal.client.ModalClient/SandboxWaitV2", Status.UNAVAILABLE, "connection refused")
    })
    expect((yield* Effect.flip(unavailable)).message).toContain("UNAVAILABLE")
  }))

test("through the real SDK, a run without a runtime ID is looked up by name, also among ended sandboxes, for an observation and for a cancellation", () =>
  Effect.gen(function*() {
    const { executorWith } = yield* modalWorld
    const { calls, client } = sdkOverTransport({ ...BASICS, sandboxGetFromNameV2: notFound, volumeGetOrCreate: notFound })
    const executor = yield* executorWith({ client: () => client })
    expect(yield* executor.observe(record())).toEqual({ _tag: "Unknown" })
    expect(calls[0]).toEqual({ method: "sandboxGetFromNameV2", request: { sandboxName: ID, appName: "ultrafuzz", environmentName: "main", includeTerminated: true } })
    yield* executor.cancel(record())
    expect(calls.map((call) => call.method)).toEqual(["sandboxGetFromNameV2", "volumeGetOrCreate", "sandboxGetFromNameV2"])
  }))

const NO_CREDENTIALS =
  "Modal credentials were not found. Set MODAL_TOKEN_ID and MODAL_TOKEN_SECRET, or run `modal token new` to write them to ~/.modal.toml. To run on this machine instead, use --executor docker."

test("without a whole pair of credentials, prepare, observe and recover fail with one sentence that holds no part of a credential, and no request is sent", () =>
  Effect.gen(function*() {
    const halves: ReadonlyArray<Record<string, string>> = [
      {},
      { tokenId: "ak-only-half-of-a-token" },
      { tokenSecret: "as-only-half-of-a-token" },
      { oauthRefreshToken: "refresh-without-client" }
    ]
    for (const profile of halves) {
      const { executor, modal } = yield* modalWorld
      modal.profile = profile
      const failure = yield* Effect.flip(executor.prepare(record()))
      expect(failure.message).toBe(NO_CREDENTIALS)
      for (const value of Object.values(profile)) expect(failure.message).not.toContain(value)
      expect(modal.appRequests).toEqual([])
      expect(modal.builds).toEqual([])
      expect((yield* Effect.flip(executor.observe(record()))).message).toBe(NO_CREDENTIALS)
      expect((yield* Effect.flip(executor.recoverRecords({ config: SETTINGS }))).message).toBe(NO_CREDENTIALS)
      expectNoRequest(modal)
    }
  }))

test("a token pair and an OAuth pair both count as credentials", () =>
  Effect.gen(function*() {
    for (const profile of [{ tokenId: "ak-test", tokenSecret: "as-test" }, { oauthRefreshToken: "refresh", oauthClientId: "client" }]) {
      const { executor, modal } = yield* modalWorld
      modal.profile = profile
      yield* executor.prepare(record())
      expect(modal.builds).toHaveLength(1)
    }
  }))

test("the credentials check reads the profile of the real client, where the SDK keeps the token pair", () =>
  Effect.gen(function*() {
    const { executorWith } = yield* modalWorld
    const executor = yield* executorWith({ client: () => new sdk.ModalClient({ tokenId: "", tokenSecret: "" }) })
    expect((yield* Effect.flip(executor.prepare(record()))).message).toBe(NO_CREDENTIALS)
    expect(new sdk.ModalClient({ tokenId: "ak-example", tokenSecret: "as-example" }).profile).toMatchObject({ tokenId: "ak-example", tokenSecret: "as-example" })
  }))

const configOfRemoteSource = (): string =>
  [
    "[defaults]",
    'executor = "modal"',
    'harness = "opencode"',
    'model = "example/model"',
    'audit_profile = "v2/property-specification-collaborative"',
    "[modal]",
    'app = "ultrafuzz"',
    "cpu = 1",
    "memory_mib = 1024",
    "timeout_seconds = 3600",
    "[openrouter]",
    `key_env = "${KEY_VARIABLE}"`,
    "[repositories.target]",
    'url = "https://example.invalid/never-cloned"',
    ""
  ].join("\n")

live("a launch of the engine without Modal credentials fails before the source is cloned, and leaves a settled run with the sentence and without the key", () =>
  Effect.gen(function*() {
    const { executor, modal } = yield* modalWorld
    const home = yield* workspaceWith(configOfRemoteSource)
    modal.profile = {}
    yield* engineOver(home, executor)(Effect.gen(function*() {
      const engine = yield* Engine
      const failure = yield* Effect.flip(engine.launch({ repository: "target", label: "baseline" }))
      const runs = yield* engine.list
      expect(runs).toHaveLength(1)
      for (const run of runs) {
        expect(failure.message).toBe(`Run ${run.id}: ${NO_CREDENTIALS}`)
        expect(run).toMatchObject({ state: "finished", status: "failed", end: "error", error: NO_CREDENTIALS, collection: { state: "collected", path: null } })
        expect((yield* (yield* registryAt(home)).read(run.id)).source.commit).toBe("")
        expect(existsSync(join(home, "runs", run.id, "source"))).toBe(false)
        expect(contents(join(home, "runs", run.id))).not.toContain(KEY)
      }
      expect(modal.appRequests).toEqual([])
    }))
  }), 30_000)

const preparedFrom = Effect.fn("preparedFrom")(function*(dockerfile: string) {
  const { executor, modal, packageRoot } = yield* modalWorld
  writeFileSync(join(packageRoot, "Dockerfile"), dockerfile)
  const prepared = yield* Effect.result(executor.prepare(record()))
  return { prepared, builds: modal.builds }
})

const instructionsOf = Effect.fn("instructionsOf")(function*(dockerfile: string) {
  const { prepared, builds } = yield* preparedFrom(dockerfile)
  expect([Result.isSuccess(prepared), builds.length]).toEqual([true, 1])
  return { base: builds[0]?.base ?? "", commands: builds[0]?.commands ?? [] }
})

const refusalOf = Effect.fn("refusalOf")(function*(dockerfile: string) {
  const { prepared, builds } = yield* preparedFrom(dockerfile)
  expect(builds).toEqual([])
  return Result.match(prepared, { onFailure: (failure) => failure.message, onSuccess: () => "" })
})

test("the worker Dockerfile of the repository gives only instructions that Modal builds without a context", () =>
  Effect.gen(function*() {
    const text = readFileSync(join(REPOSITORY, "Dockerfile"), "utf8")
    const { base, commands } = yield* instructionsOf(text)
    expect(`FROM ${base}`).toBe(text.split("\n").find((line) => line.startsWith("FROM "))?.trim() ?? "")
    expect(base).toMatch(/^\S+:\S+$/)
    expect(commands.length).toBeGreaterThan(0)
    for (const command of commands) {
      expect(command).toMatch(/^(ARG|RUN|ENV|WORKDIR|USER) \S/)
      expect(command).not.toMatch(/[\r\n]/)
      expect(command).not.toMatch(/\\$/)
      expect(command).not.toMatch(/<<-?\s*['"]?\w/)
    }
    expect(commands.filter((command) => /^(COPY|CMD|ENTRYPOINT|ADD|FROM)\b/i.test(command))).toEqual([])
    const instructions = text.replace(/\\\r?\n/g, " ").split(/\r?\n/).map((line) => line.trim()).filter((line) => /^[A-Z]+\s/.test(line))
    expect(commands).toEqual(instructions.filter((line) => !/^(FROM|COPY|CMD|ENTRYPOINT)\s/.test(line)))
    expect(commands.filter((command) => command.startsWith("RUN ")).length).toBe(text.match(/^RUN /gm)?.length ?? 0)
    expect(commands).toContain("WORKDIR /run-data")
  }))

test("the test image of the Modal integration test passes the same check, and its install line gives back the fake command as a script that runs", () =>
  Effect.gen(function*() {
    const script = readFileSync(join(REPOSITORY, "tests/fixtures/modal/opencode"))
    const codex = readFileSync(join(REPOSITORY, "tests/fixtures/routes/codex"))
    const claude = readFileSync(join(REPOSITORY, "tests/fixtures/routes/claude"))
    const text = readFileSync(join(REPOSITORY, "tests/fixtures/modal/Dockerfile"), "utf8")
      .replace("@OPENCODE_BASE64@", script.toString("base64"))
      .replace("@CODEX_BASE64@", codex.toString("base64"))
      .replace("@CLAUDE_BASE64@", claude.toString("base64"))
    expect(text).not.toContain("_BASE64@")
    const { base, commands } = yield* instructionsOf(text)
    expect(base).toBe("oven/bun:1.4.4-slim")
    for (const command of commands) expect(command).toMatch(/^(RUN|WORKDIR) \S/)
    const install = commands.find((command) => command.includes("base64 -d")) ?? ""
    const target = join(yield* temporaryDirectory, "opencode")
    const shell = install.slice(4).replaceAll("/usr/local/bin/opencode", target).replace(/&& test .*$/, "")
    expect(Bun.spawnSync(["sh", "-c", shell]).exitCode).toBe(0)
    expect(readFileSync(target).equals(script)).toBe(true)
    expect(lstatSync(target).mode & 0o777).toBe(0o755)
    expect(Bun.spawnSync([target, "--version"]).stdout.toString()).toBe("0.0.0-test\n")
    const bin = yield* temporaryDirectory
    const routeHarnesses = commands.find((command) => command.includes("/usr/local/bin/codex")) ?? ""
    expect(Bun.spawnSync(["sh", "-c", routeHarnesses.slice(4).replaceAll("/usr/local/bin", bin).replace(/&& test .*$/, "")]).exitCode).toBe(0)
    for (const command of ["codex", "claude"]) expect(Bun.spawnSync([join(bin, command), "--version"]).stdout.toString()).toBe("0.0.0-test\n")
    expect([readFileSync(join(bin, "codex")).equals(codex), readFileSync(join(bin, "claude")).equals(claude)]).toEqual([true, true])
    expect([lstatSync(join(bin, "codex")).mode & 0o777, lstatSync(join(bin, "claude")).mode & 0o777]).toEqual([0o755, 0o755])
  }))

test("the instructions that a Modal image takes from a Dockerfile are its base and its RUN commands, without COPY and CMD", () =>
  Effect.gen(function*() {
    const dockerfile = "FROM debian:bookworm-slim\nRUN apt-get update \\\n && true\nCOPY dist/worker.js /opt/ultrafuzz/worker.js\nCMD [\"bun\"]\n"
    expect(yield* instructionsOf(dockerfile)).toEqual({ base: "debian:bookworm-slim", commands: ["RUN apt-get update   && true"] })
  }))

test("comment lines, blank lines and the ENTRYPOINT are left out of the instructions for Modal", () =>
  Effect.gen(function*() {
    expect(yield* instructionsOf("# comment\nFROM debian:bookworm-slim\n\nENV A=1\nUSER root\nENTRYPOINT [\"sh\"]\n")).toEqual({ base: "debian:bookworm-slim", commands: ["ENV A=1", "USER root"] })
  }))

test("a Dockerfile that does not start with FROM is refused before anything is built", () =>
  Effect.gen(function*() {
    expect(yield* refusalOf("RUN true\n")).toBe("Worker Dockerfile must start with FROM")
  }))

test("an instruction that Modal cannot build without a context, a second stage and a line that is no instruction are refused by name, before anything is built", () =>
  Effect.gen(function*() {
    for (const line of ["ADD https://example.com/file /file", "FROM debian:bookworm-slim AS second", "VOLUME /data", "EXPOSE 80", "echo body of a here-document"]) {
      expect(yield* refusalOf(`FROM debian:bookworm-slim\nRUN true\n${line}\n`)).toBe(`Unsupported worker Dockerfile instruction: ${line}`)
    }
  }))
