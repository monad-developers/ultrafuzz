import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RunNotFound } from "../../src/store"
import type { RunRecord } from "../../src/types"
import { catalogPromises, initWorkspace, listRuns, loadConfig, profilesOfWorkspace, readRun, updateRun, withRunOperation, writeRun } from "./workspace"

const ID = "20261103-120000-aabbccdd"

const record: RunRecord = {
  schema: "ultrafuzz.run.v2",
  id: ID,
  label: "first",
  ultrafuzz_version: "0.2.0",
  source: { repository: "https://github.com/example/source", commit: "a".repeat(40) },
  profile: { name: "v2/stateful-fuzzing", sha256: "b".repeat(64) },
  harness: { name: "opencode", model: "example/model" },
  state: "prepared",
  status: "pending",
  end: null,
  exit_code: null,
  created_at: "2026-11-03T12:00:00Z",
  started_at: null,
  finished_at: null,
  last_observed_at: null,
  session_id: null,
  continuation: null,
  inputs: [],
  omitted: [],
  redactions: 0,
  usage: { input_tokens: null, output_tokens: null, cost_usd: null, cost_provenance: "unknown" },
  executor: { name: "docker", cpu: 1, memory_mib: 1024, timeout_seconds: 3600, container_name: `ultrafuzz-${ID}`, volume_name: `ultrafuzz-${ID}`, runtime_id: null },
  collection: { state: "pending", path: null, report: null },
  publication: { state: "disabled", repository: null, branch: `ultrafuzz/${ID}`, path: `attempts/test/runs/${ID}`, pr_url: null }
}

const home = mkdtempSync(join(tmpdir(), "ultrafuzz-support-"))

afterAll(() => rmSync(home, { recursive: true, force: true }))

test("the Promise helpers with the old names reach the workspace, the registry and the catalog of a home", async () => {
  await initWorkspace(home)
  expect((await loadConfig(home)).defaults.harness).toBe("opencode")
  await writeRun(home, record)
  expect((await readRun(home, ID)).label).toBe("first")
  expect((await listRuns(home)).map((run) => run.id)).toEqual([ID])
  expect((await profilesOfWorkspace(home)).map((profile) => profile.name).sort()).toEqual(["v2/pareto", "v2/property-specification-collaborative", "v2/stateful-fuzzing"])
  const { loadProfile } = catalogPromises(() => join(home, "prompts"))
  expect((await loadProfile("v2/pareto", "opencode")).directory).toBe(join(home, "prompts", "v2/pareto"))
})

test("a home that an earlier test used is served again after the runtime of that test is gone", async () => {
  expect((await updateRun(home, ID, (current) => ({ ...current, label: "second" }))).label).toBe("second")
  expect(await withRunOperation(home, ID, async () => (await readRun(home, ID)).label)).toBe("second")
})

test("a helper rejects with the tagged error of the service itself", async () => {
  const absent = "20261103-120000-00000000"
  const rejection = await readRun(home, absent).then(() => undefined, (error: unknown) => error)
  expect(rejection).toBeInstanceOf(RunNotFound)
  expect(rejection).toMatchObject({ message: `Run ${absent} was not found in ${join(home, "runs")}. Use ultrafuzz list to see the runs of this workspace.` })
  await expect(loadConfig(join(home, "nothing"))).rejects.toThrow(`No config at ${join(home, "nothing", "ultrafuzz.toml")}. Run ultrafuzz init first.`)
})
