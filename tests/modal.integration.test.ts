import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ModalClient as ModalSdkClient } from "modal";
import { modalExecutorOfTests } from "./support/modal";
import { initWorkspace } from "./support/workspace";
import { engineOverPromiseExecutors as createEngine } from "./support/engine";
import type { RunRecord } from "../src/types";

const { ModalClient, NotFoundError, SandboxFilesystemFileTooLargeError, SandboxFilesystemNotFoundError } = await import("modal");

const enabled = process.env.ULTRAFUZZ_MODAL_TEST === "1";
const repository = resolve(import.meta.dir, "..");
const app = process.env.ULTRAFUZZ_MODAL_TEST_APP || "ultrafuzz-test";
const target = { url: "https://github.com/rheo-xyz/very-liquid-vaults", revision: "e50384709a696c86ab0440bbbc3dd14a5f4ff6ec" };
const key = "fake-openrouter-key-for-the-modal-integration-test";
const minutes = 60_000;

const root = enabled ? mkdtempSync(join(tmpdir(), "ultrafuzz-modal-integration-")) : "";
const home = join(root, "home"), listingHome = join(root, "listing-home");
const launched: string[] = [];
let passed = 0, first: RunRecord | undefined;
let connection: ModalSdkClient | undefined;
const client = () => connection ??= new ModalClient();

async function command(program: string, args: string[], cwd: string): Promise<string> {
  const child = Bun.spawn([program, ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`${program} ${args.join(" ")} failed (exit ${code}): ${stderr.slice(-2000)}`);
  return stdout.trim();
}
function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(join(directory, entry.name)) : [join(directory, entry.name)]);
}
function expectNoKey(directory: string): void {
  for (const path of files(directory)) if (lstatSync(path).isFile()) expect(readFileSync(path, "latin1").includes(key) ? path : "").toBe("");
}
const exitCode = async (run: RunRecord) => (await client().sandboxes.fromId(run.executor.runtime_id!)).poll();

function packageRoot(): string {
  const directory = join(root, "package");
  if (!existsSync(join(repository, "dist/worker.js"))) throw new Error("dist/worker.js is missing. Run bun run build before the Modal integration test.");
  mkdirSync(join(directory, "dist"), { recursive: true });
  const script = readFileSync(join(repository, "tests/fixtures/modal/opencode")).toString("base64");
  writeFileSync(join(directory, "Dockerfile"), readFileSync(join(repository, "tests/fixtures/modal/Dockerfile"), "utf8").replace("@OPENCODE_BASE64@", script));
  cpSync(join(repository, "dist/worker.js"), join(directory, "dist/worker.js"));
  cpSync(join(repository, "plugins"), join(directory, "plugins"), { recursive: true });
  return directory;
}
async function pinnedTarget(): Promise<string> {
  const directory = join(root, "target");
  await command("git", ["clone", "--quiet", target.url, directory], root);
  await command("git", ["fetch", "--quiet", "origin", target.revision], directory);
  await command("git", ["-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", "FETCH_HEAD"], directory);
  expect(await command("git", ["rev-parse", "HEAD"], directory)).toBe(target.revision);
  return directory;
}
async function smallTarget(): Promise<string> {
  const directory = join(root, "small");
  mkdirSync(directory);
  writeFileSync(join(directory, "Counter.sol"), "contract Counter { uint256 public count; }\n");
  for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture"]]) await command("git", args, directory);
  return directory;
}

let shared: Promise<Awaited<ReturnType<typeof createEngine>>> | undefined;
let listing: ReturnType<typeof createEngine> | undefined;
function engine() {
  shared ??= (async () => {
    const executor = modalExecutorOfTests({ NotFoundError, SandboxFilesystemFileTooLargeError, SandboxFilesystemNotFoundError })({ connect: client, packageRoot: packageRoot(), lives: "until-the-process-ends" });
    const [pinned, small] = [await pinnedTarget(), await smallTarget()];
    await initWorkspace(home);
    writeFileSync(join(home, "ultrafuzz.toml"), [
      "[defaults]", 'executor = "modal"', 'harness = "opencode"', 'model = "fake/fast"', 'audit_profile = "v2/property-specification-collaborative"',
      "[modal]", `app = ${JSON.stringify(app)}`, "cpu = 1", "memory_mib = 1024", "timeout_seconds = 3600",
      "[openrouter]", 'key_env = "ULTRAFUZZ_MODAL_TEST_KEY"',
      "[repositories.target]", `url = ${JSON.stringify(pinned)}`,
      "[repositories.small]", `url = ${JSON.stringify(small)}`, "",
    ].join("\n"));
    process.env.ULTRAFUZZ_MODAL_TEST_KEY = key;
    await initWorkspace(listingHome);
    cpSync(join(home, "ultrafuzz.toml"), join(listingHome, "ultrafuzz.toml"));
    listing = createEngine(listingHome, async () => executor);
    return createEngine(home, async () => executor);
  })();
  return shared;
}

afterAll(async () => {
  if (!enabled) return;
  const registered = existsSync(join(home, "runs")) ? readdirSync(join(home, "runs")).filter(name => /^\d{8}-\d{6}-[a-f0-9]{8}$/.test(name)) : [];
  for (const id of new Set([...launched, ...registered])) {
    let sandbox;
    try { sandbox = await client().sandboxes.fromName(app, id, { includeTerminated: true }); } catch {}
    if (passed < 3) {
      const state = sandbox ? await sandbox.poll().then(code => code === null ? "running" : `ended with code ${code}`, error => `unknown: ${error}`) : "no sandbox";
      const printed: string[] = [];
      try { if (sandbox) for await (const entry of sandbox.logs.tail({ entries: 80 })) printed.push(entry.message); } catch (error) { printed.push(`(no logs: ${error})\n`); }
      const local = [join(home, "runs", id, "run.json"), join(home, "runs", id, "collected/raw/worker.log")].filter(path => existsSync(path)).map(path => `${path}:\n${readFileSync(path, "utf8").slice(-4000)}`);
      console.error(`--- run ${id}, sandbox ${sandbox?.sandboxId ?? "none"}: ${state}\n${printed.join("")}\n${local.join("\n")}`);
    }
    try { if (sandbox && await sandbox.poll() === null) await sandbox.terminate(); } catch (error) { console.error(`Could not stop the sandbox of run ${id}: ${error}`); }
    await client().volumes.delete(id, { allowMissing: true }).catch(error => console.error(`Could not delete Modal Volume ${id}: ${error}`));
  }
  delete process.env.ULTRAFUZZ_MODAL_TEST_KEY;
  rmSync(root, { recursive: true, force: true });
}, 10 * minutes);

describe.skipIf(!enabled)("Modal executor on a real Modal account", () => {
  test("a run on a real public target ends with a local report and no publication", async () => {
    const ultrafuzz = await engine();
    const run = await ultrafuzz.launch({ repository: "target", label: "smoke" });
    launched.push(run.id);
    expect(run.source.commit).toBe(target.revision);
    expect(run).toMatchObject({ state: "running", executor: { name: "modal", app, volume_name: run.id }, publication: { state: "disabled" } });
    expect(run.executor.runtime_id).toMatch(/^sb-/);
    expect((await client().sandboxes.fromName(app, run.id, { includeTerminated: true })).sandboxId).toBe(run.executor.runtime_id!);
    expect((await client().volumes.fromName(run.id, { version: 2 })).name).toBe(run.id);

    const done = await ultrafuzz.wait(run.id);
    first = done;
    expect(done).toMatchObject({ state: "finished", status: "succeeded", end: "completed", exit_code: 0, session_id: "ses_modaltest", publication: { state: "disabled", pr_url: null } });
    expect(done.harness.version).toBe("0.0.0-test");
    expect(done.collection).toMatchObject({ state: "collected", path: join(home, "runs", run.id, "artifacts") });
    const report = readFileSync(done.collection.report!, "utf8");
    expect(report).toContain("# Test report");
    expect(report).toContain("foundry.toml");
    expect(Number(report.match(/Solidity files: (\d+)/)?.[1])).toBeGreaterThan(0);
    expect(report).toContain("User: 10001");
    expect(report).toContain("Link: made");
    expect(done.omitted.map(item => item.path)).toContain("raw/outside-link");
    expect(readdirSync(join(home, "runs", run.id, "collected/raw"))).not.toContain("outside-link");
    expect(readdirSync(join(home, "runs", run.id, "collected/raw"))).toContain("report.md");
    expect(report).toContain("Exec in workspace: ok");
    expect(report).toContain("Exec in home: ok");
    expect(report).toContain("Lock: ok");
    expect(report).toContain("Database: wal");
    expect(done.usage).toEqual({ input_tokens: 10, output_tokens: 5, cost_usd: 0.25, cost_provenance: expect.stringContaining("OpenCode native") });
    expect(readFileSync(join(home, "runs", run.id, "collected/raw/sessions/ses_modaltest.json"), "utf8")).toContain('"type":"step-finish"');
    expect(done.omitted.map(item => item.path).filter(path => path.startsWith("raw/sessions"))).toEqual([]);
    expectNoKey(join(home, "runs", run.id));
    expect(await exitCode(done)).toBe(0);
    expect((await client().volumes.fromName(run.id)).name).toBe(run.id);
    passed++;
  }, 30 * minutes);

  test("recover rebuilds a lost registry entry from the Volume", async () => {
    expect(first).toBeDefined();
    const ultrafuzz = await engine(), id = first!.id;
    rmSync(join(home, "runs", id), { recursive: true });
    expect((await ultrafuzz.list()).map(run => run.id)).not.toContain(id);
    const [recovered] = await ultrafuzz.recover(id);
    expect(recovered).toMatchObject({ id, state: "finished", status: "succeeded", end: "completed", collection: { state: "pending", path: null, report: null } });
    const collected = await ultrafuzz.status(id);
    expect(collected.collection.state).toBe("collected");
    expect(readFileSync(collected.collection.report!, "utf8")).toContain("foundry.toml");
    expect(collected.omitted.map(item => item.path)).toContain("raw/outside-link");

    const other = await listing!;
    expect((await other.recover()).map(run => run.id)).toContain(id);
    expect((await other.list()).map(run => run.id)).toContain(id);
    expect(readdirSync(join(home, "runs")).filter(name => /^\d{8}-\d{6}-[a-f0-9]{8}$/.test(name)).sort()).toEqual([...launched].sort());
    expect((await client().volumes.fromName(id)).name).toBe(id);
    passed++;
  }, 20 * minutes);

  test("a run that is cancelled in flight ends as cancelled and still collects its evidence", async () => {
    const ultrafuzz = await engine();
    const run = await ultrafuzz.launch({ repository: "small", label: "cancel", model: "fake/slow" });
    launched.push(run.id);
    const sandbox = await client().sandboxes.fromId(run.executor.runtime_id!);
    let started = false;
    for (let attempt = 0; attempt < 90 && !started; attempt++) {
      started = await sandbox.filesystem.stat("/run-data/outputs/raw/notes.md").then(() => true, () => false);
      if (!started) await Bun.sleep(2000);
    }
    expect(started).toBe(true);
    expect((await ultrafuzz.status(run.id)).state).toBe("running");

    const requested = Date.now();
    expect((await ultrafuzz.cancel(run.id)).end).toBe("cancelled");
    const done = await ultrafuzz.wait(run.id);
    expect(Date.now() - requested).toBeLessThan(4 * minutes);
    expect(done).toMatchObject({ state: "finished", status: "failed", end: "cancelled", continuation: null, collection: { state: "collected", report: null } });
    expect(readFileSync(join(home, "runs", run.id, "collected/raw/notes.md"), "utf8")).toBe("started\n");
    expect(readFileSync(join(home, "runs", run.id, "collected/raw/transcript.jsonl"), "utf8")).toContain("ses_modaltest");
    expectNoKey(join(home, "runs", run.id));
    expect(await exitCode(done)).toBe(0);
    expect((await client().volumes.fromName(run.id)).name).toBe(run.id);
    passed++;
  }, 20 * minutes);
});
