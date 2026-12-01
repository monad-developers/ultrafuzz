import { expect } from "bun:test"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import * as it from "./support/effect"

const fixture = join(import.meta.dir, "fixtures/modal/sdk-layer.ts")

const MODAL_VARIABLE = /^MODAL_/

const environmentWithoutModal = (): Record<string, string> =>
  Object.fromEntries(Object.entries(process.env).flatMap(([name, value]) => value === undefined || MODAL_VARIABLE.test(name) ? [] : [[name, value]]))

const sdkLayerIn = Effect.fn("sdkLayerIn")(function*(modalEnvironment: Record<string, string>) {
  const child = Bun.spawn(["bun", fixture], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...environmentWithoutModal(), MODAL_CONFIG_PATH: join(tmpdir(), "ultrafuzz-test-no-modal-profile.toml"), ...modalEnvironment }
  })
  const [out, err, code] = yield* Effect.promise(() => Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]))
  expect([code, err]).toEqual([0, ""])
  const report: unknown = JSON.parse(out)
  return report
})

it.live("the layer of the SDK loads the modal package, and the first use makes the one client of the process", () =>
  Effect.gen(function*() {
    expect(yield* sdkLayerIn({ MODAL_TOKEN_ID: "ak-test", MODAL_TOKEN_SECRET: "as-test" })).toEqual({
      loadedBeforeTheLayer: false,
      loadedByTheLayer: true,
      clientsMade: 3,
      distinctClients: 1,
      refusals: []
    })
  }), 30_000)

it.live("a client that the SDK refuses to make fails each use with the sentence of the SDK, and the layer is built all the same", () =>
  Effect.gen(function*() {
    const refusal = "ModalClientRefused: Modal token credentials and OAuth credentials cannot both be configured."
    expect(yield* sdkLayerIn({ MODAL_TOKEN_ID: "ak-test", MODAL_TOKEN_SECRET: "as-test", MODAL_OAUTH_REFRESH_TOKEN: "refresh" })).toEqual({
      loadedBeforeTheLayer: false,
      loadedByTheLayer: true,
      clientsMade: 0,
      distinctClients: 0,
      refusals: [refusal, refusal, refusal]
    })
  }), 30_000)

it.live("the bundle of the command line has no import of the modal package that runs at its start", () =>
  Effect.gen(function*() {
    const built = yield* Effect.promise(() =>
      Bun.build({ entrypoints: [join(import.meta.dir, "../src/cli.ts")], target: "bun", external: ["modal"] })
    )
    expect(built.success).toBe(true)
    const bundles = yield* Effect.promise(() => Promise.all(built.outputs.map((output) => output.text())))
    expect(bundles).toHaveLength(1)
    const text = bundles.join("\n")
    expect(text.match(/\bfrom\s*["']modal["']/g)).toBeNull()
    expect(text.match(/\brequire\(["']modal["']\)/g)).toBeNull()
    expect(text.match(/\bimport\(["']modal["']\)/g)).toHaveLength(1)
  }), 60_000)
