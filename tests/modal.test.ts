import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Cause, Duration, Effect, Exit, Fiber, Layer } from "effect";
import { dockerInstructions, filesWhoseRemovalNeverEnds, modalExecutorOfTests, type ModalWorld, type ObservationAsBefore } from "./support/modal";
import * as TestTime from "./support/time";
import { ProcessConsole } from "../src/console";
import { initWorkspace } from "./support/workspace";
import { engineOverPromiseExecutors as createEngine } from "./support/engine";
import { LaunchNotStarted, WORKER_COMMAND } from "../src/executor";
import { readRun } from "./support/workspace";
import type { Config } from "../src/config";
import type { RunRecord, WorkerJob } from "../src/types";

const savedProfilePath = process.env.MODAL_CONFIG_PATH;
process.env.MODAL_CONFIG_PATH = join(tmpdir(), "ultrafuzz-test-no-modal-profile.toml");
const { ModalClient, NotFoundError, SandboxFilesystemFileTooLargeError, SandboxFilesystemNotFoundError } = await import("modal");
const { ClientError, Status } = await import("nice-grpc");
const executorOverSdk = modalExecutorOfTests({ NotFoundError, SandboxFilesystemFileTooLargeError, SandboxFilesystemNotFoundError });
const modalExecutor = (world: ModalWorld) => executorOverSdk({ ...world, settings: { retryPause: Duration.zero, ...world.settings } });
if (savedProfilePath === undefined) delete process.env.MODAL_CONFIG_PATH; else process.env.MODAL_CONFIG_PATH = savedProfilePath;

const repository = resolve(import.meta.dir, "..");
const temporary: string[] = [];
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
  delete process.env.ULTRAFUZZ_MODAL_UNIT_KEY;
});
const scratch = (): string => { const path = mkdtempSync(join(tmpdir(), "ultrafuzz-modal-test-")); temporary.push(path); return path; };
async function notices(action: () => Promise<unknown>): Promise<string> {
  const write = process.stderr.write; let printed = "";
  process.stderr.write = ((chunk: string) => { printed += chunk; return true; }) as typeof process.stderr.write;
  try { await action(); } finally { process.stderr.write = write; }
  return printed;
}

const id = "20261126-120000-ab12cd34", other = "20261126-130000-11223344";
const key = "test-key-that-must-stay-out-of-everything-but-the-secret";
const settings: Config = {
  defaults: { executor: "modal", harness: "opencode", model: "example/model", audit_profile: "v2/pareto" },
  modal: { app: "ultrafuzz", environment: "main", cpu: 4, memory_mib: 8192, timeout_seconds: 3600 },
  openrouter: { key_env: "EXAMPLE_KEY" }, repositories: {},
};

function record(changes: Partial<RunRecord> = {}, run = id, executor: Record<string, unknown> = {}): RunRecord {
  return {
    schema: "ultrafuzz.run.v2", id: run, label: "baseline", ultrafuzz_version: "0.2.0",
    source: { repository: "https://github.com/example/source", commit: "a".repeat(40) },
    profile: { name: "v2/pareto", sha256: "b".repeat(64) }, harness: { name: "opencode", model: "example/model" },
    state: "launching", status: "pending", end: null, exit_code: null, created_at: "2026-11-26T12:00:00Z", started_at: null, finished_at: null, last_observed_at: null, session_id: null, continuation: null, inputs: [], omitted: [],
    usage: { input_tokens: null, output_tokens: null, cost_usd: null, cost_provenance: "unknown" },
    executor: { name: "modal", app: "ultrafuzz", environment: "main", cpu: 4, memory_mib: 8192, timeout_seconds: 3600, volume_name: run, runtime_id: null, ...executor } as RunRecord["executor"],
    collection: { state: "pending", path: null, report: null },
    publication: { state: "disabled", repository: null, branch: `ultrafuzz/${run}`, path: `attempts/baseline/runs/${run}`, pr_url: null },
    ...changes,
  };
}
const finished = (run = id): RunRecord => record({ state: "finished", status: "succeeded", end: "completed", exit_code: 0 }, run);

function listing(directory: string, prefix = ""): string[] {
  return readdirSync(join(directory, prefix), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(item => {
    const path = prefix ? `${prefix}/${item.name}` : item.name;
    return item.isDirectory() ? [`${path}/`, ...listing(directory, path)] : [path];
  });
}
function contents(directory: string): string {
  return listing(directory).filter(path => !path.endsWith("/") && lstatSync(join(directory, path)).isFile()).map(path => readFileSync(join(directory, path), "latin1")).join("\n");
}

type Files = Record<string, string | RunRecord>;
const grpc = (code: number, text: string) => Object.assign(new Error(`/modal.client.ModalClient/SandboxWaitV2 ${text}`), { name: "ClientError", code });

function mirror(from: string, to: string): void {
  rmSync(to, { recursive: true, force: true });
  if (Bun.spawnSync(["cp", "-a", from, to]).exitCode !== 0) throw new Error(`Could not copy ${from}`);
}
function tarEntry(name: string, type = "0", body = "", target = ""): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "latin1"); header.write(target, 157, 100, "latin1");
  header.write("0000644\0", 100); header.write("0000000\0", 108); header.write("0000000\0", 116);
  header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124); header.write("00000000000\0", 136);
  header.write("        ", 148); header.write(type, 156); header.write("ustar\x0000", 257);
  header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([header, Buffer.from(body), Buffer.alloc((512 - body.length % 512) % 512)]);
}
const tarEnd = Buffer.alloc(1024);

class FakeSandbox {
  private modal: FakeModal;
  readonly sandboxId: string;
  readonly options: Record<string, any>;
  private store: string | null;
  private readOnly: boolean;
  private volume: string | null;
  execs: string[][] = [];
  execOptions: Array<Record<string, unknown> | undefined> = [];
  terminated: Array<{ wait: boolean }> = [];
  detached = 0;
  reloads = 0;
  exit: number | null = null;
  private disk = scratch();
  constructor(modal: FakeModal, sandboxId: string, options: Record<string, any>, store: string | null, readOnly: boolean, volume: string | null = null) {
    this.modal = modal; this.sandboxId = sandboxId; this.options = options; this.store = store; this.readOnly = readOnly; this.volume = volume;
  }

  handle(): FakeSandbox {
    let attached = true;
    return new Proxy(this, { get: (box, key) => {
      if (key === "detach") return () => { attached = false; box.detached++; };
      if (!attached && ["poll", "exec", "terminate", "filesystem", "reloadVolumes"].includes(String(key))) throw new Error(`ClientClosedError: ${String(key)} was used after detach()`);
      const value = Reflect.get(box, key, box);
      return typeof value === "function" ? value.bind(box) : value;
    } });
  }
  local(path: string, write = false): string {
    if (path === "/run-data" || path.startsWith("/run-data/")) {
      if (!this.store) throw new Error(`No Volume is mounted at /run-data in ${this.sandboxId}`);
      if (write && this.readOnly) throw new Error("Read-only file system");
      return join(this.store, path.slice("/run-data".length));
    }
    if (path.startsWith("/tmp/")) return join(this.disk, path.slice(5));
    throw new Error(`The fake sandbox has no path ${path}`);
  }
  private get kind() { return this.options.name ? "worker" : "helper"; }
  private info(path: string, name: string) {
    const stat = lstatSync(path);
    const type = stat.isFile() ? "file" : stat.isDirectory() ? "directory" : stat.isSymbolicLink() ? "symlink" : "fifo";
    return { name, path, type, size: stat.size, mode: stat.mode & 0o7777, permissions: "", owner: "root", group: "root", modifiedTime: Math.floor(stat.mtimeMs / 1000), symlinkTarget: stat.isSymbolicLink() ? readlinkSync(path) : null };
  }
  private present(path: string): string {
    if (this.modal.unavailable) throw new NotFoundError("The Sandbox is unavailable. This Sandbox may have already shut down.");
    const local = this.local(path);
    if (!lstatSync(local, { throwIfNoEntry: false })) throw new SandboxFilesystemNotFoundError(`No such file or directory: ${path}`);
    return local;
  }
  stats: string[] = [];
  tails: unknown[] = [];
  filesystem = {
    stat: async (path: string) => { this.stats.push(path); return this.info(this.present(path), path.split("/").pop()!); },
    readText: async (path: string) => readFileSync(this.present(path), "utf8"),
    writeText: async (data: string, path: string) => {
      const local = this.local(path, true);
      this.modal.log.push(`write ${this.kind} ${path.split("/").pop()}`);
      mkdirSync(dirname(local), { recursive: true });
      writeFileSync(local, data);
    },
    copyFromLocal: async (from: string, path: string) => {
      const local = this.local(path, true);
      copyFileSync(from, local);
      this.modal.uploads.push(readFileSync(local));
      if (this.modal.corrupt) writeFileSync(local, "x", { flag: "a" });
    },
    copyToLocal: async (path: string, to: string) => {
      this.modal.copies.push(path);
      const from = this.present(path);
      if (this.modal.copyFailure) throw this.modal.copyFailure;
      await this.modal.copyWait;
      mkdirSync(dirname(to), { recursive: true });
      if (this.modal.archive) writeFileSync(to, this.modal.archive); else copyFileSync(from, to);
    },
  };
  logs = {
    tail: (params?: unknown) => {
      const modal = this.modal;
      this.tails.push(params);
      return (async function* () { if (modal.logFailure) throw modal.logFailure; for (const message of modal.output) yield { message }; })();
    },
  };
  async exec(command: string[], options?: Record<string, unknown>) {
    this.execs.push(command);
    this.execOptions.push(options);
    this.modal.log.push(`exec ${this.kind} ${command[0] === "sh" ? "script" : command[0]}`);
    let code = this.modal.exits.get(command[0]!) ?? 0;
    const run = (...paths: string[]) => Bun.spawnSync(["sh", "-c", command[2]!, command[3]!, ...paths], { stdout: "ignore", stderr: "ignore" }).exitCode;
    if (code === 0 && command[0] === "sh" && command.length === 7) code = run(command[4]!, this.local(command[5]!), this.local(command[6]!, true));
    else if (code === 0 && command[0] === "sh" && command.length === 6) code = run(this.local(command[4]!), this.local(command[5]!));
    if (code === 0 && command[0] === "sync" && this.volume && !this.readOnly) this.modal.commit(this.volume);
    return { wait: async () => { if (this.modal.waitFailure) throw this.modal.waitFailure; return code; }, stderr: { readText: async () => this.modal.stderr } };
  }
  async poll() { if (this.modal.pollFailure) throw this.modal.pollFailure; return this.exit; }
  async terminate(params?: { wait?: boolean }) {
    this.terminated.push({ wait: !!params?.wait });
    this.modal.log.push(`terminate ${this.kind}`);
    if (this.modal.terminateFailure) throw this.modal.terminateFailure;
    this.exit ??= 137;
    if (this.volume && !this.readOnly) { if (params?.wait && !this.modal.delayed) this.modal.commit(this.volume); else this.modal.pending.add(this.volume); }
    return params?.wait ? this.exit : undefined;
  }
  async reloadVolumes() {
    this.reloads++;
    for (const name of this.modal.pending) this.modal.commit(name);
    this.modal.onReload?.(this.reloads);
  }
}

class FakeModal {
  profile: Record<string, string | undefined> = { tokenId: "ak-test", tokenSecret: "as-test" };
  log: string[] = [];
  stores = new Map<string, string>();
  directories = new Map<string, string>();
  committed = new Map<string, string>();
  pending = new Set<string>();
  delayed = false;
  volumeRequests: Array<{ name: string; params?: Record<string, unknown> | undefined }> = [];
  deleted: Array<{ name: string; params?: Record<string, unknown> | undefined }> = [];
  appRequests: Array<{ name: string; params?: Record<string, unknown> | undefined }> = [];
  boxes: FakeSandbox[] = [];
  named = new Map<string, FakeSandbox>();
  lookups: Array<{ app: string; name: string; params?: Record<string, unknown> | undefined }> = [];
  builds: Array<{ base: string; commands: string[]; app: string }> = [];
  imageIds: string[] = [];
  secretEntries: Array<Record<string, string>> = [];
  uploads: Buffer[] = [];
  listed: Array<{ name: string; createdAt: number; legacy?: boolean }> = [];
  listRequests: Array<{ environmentName: string; pagination: { maxObjects: number; createdBefore: number } }> = [];
  copies: string[] = [];
  archive?: Buffer;
  output: string[] = [];
  logFailure?: Error | undefined;
  exits = new Map<string, number>();
  stderr = "";
  corrupt = false;
  unavailable = false;
  buildFailure?: Error | undefined;
  buildFailures: Error[] = [];
  copyFailure?: Error;
  copyWait?: Promise<void> | undefined;
  waitFailure?: Error;
  pollFailure?: Error;
  lookupFailure?: Error;
  terminateFailure?: Error;
  createFailure?: (params: Record<string, any>) => Error | undefined;
  onReload?: (count: number) => void;

  get client() { return this as unknown as InstanceType<typeof ModalClient>; }
  workers() { return this.boxes.filter(box => box.options.name); }
  helpers() { return this.boxes.filter(box => !box.options.name); }
  store(name: string, files: Files = {}): string {
    const directory = scratch();
    this.stores.set(name, directory); this.directories.set(name, directory); this.committed.set(name, scratch());
    for (const [path, value] of Object.entries(files)) {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      writeFileSync(join(directory, path), typeof value === "string" ? value : JSON.stringify(value));
    }
    this.commit(name);
    return directory;
  }
  commit(name: string): void { this.pending.delete(name); mirror(this.directories.get(name)!, this.committed.get(name)!); }
  worker(run = id, exit: number | null = null): { box: FakeSandbox; run: RunRecord } {
    const box = new FakeSandbox(this, `sb-worker-${run}`, { name: run }, this.stores.get(run) ?? null, false, this.stores.has(run) ? run : null);
    box.exit = exit;
    if (exit !== null && this.stores.has(run)) this.commit(run);
    this.boxes.push(box); this.named.set(run, box);
    return { box, run: record({ state: "running" }, run, { runtime_id: box.sandboxId }) };
  }
  private volume(name: string, readOnly: boolean): Record<string, unknown> {
    return { volumeId: `vo-${name}`, name, readOnly, withMountOptions: (options: { readOnly?: boolean }) => this.volume(name, !!options.readOnly) };
  }
  private image(base: string, commands: string[]): Record<string, unknown> {
    return {
      base, commands, dockerfileCommands: (more: string[]) => this.image(base, [...commands, ...more]),
      build: async (app: { appId: string }) => {
        this.builds.push({ base, commands, app: app.appId });
        const failure = this.buildFailures.shift() ?? this.buildFailure;
        if (failure) throw failure;
        return { imageId: `im-built-${this.builds.length}`, base, commands };
      },
    };
  }

  environmentName = (environment?: string) => environment || "";
  apps = { fromName: async (name: string, params?: Record<string, unknown>) => { this.appRequests.push({ name, params }); return { appId: `ap-${name}`, name }; } };
  images = {
    fromRegistry: (tag: string) => this.image(tag, []),
    fromId: async (imageId: string) => { this.imageIds.push(imageId); return { imageId }; },
  };
  secrets = { fromObject: async (entries: Record<string, string>) => { this.secretEntries.push(entries); return { secret: this.secretEntries.length }; } };
  volumes = {
    fromName: async (name: string, params?: { createIfMissing?: boolean }) => {
      this.volumeRequests.push({ name, params });
      if (!this.stores.has(name)) {
        if (!params?.createIfMissing) throw new NotFoundError(`Volume '${name}' not found`);
        this.store(name);
      }
      return this.volume(name, false);
    },
    delete: async (name: string, params?: Record<string, unknown>) => { this.deleted.push({ name, params }); this.stores.delete(name); },
  };
  sandboxes = {
    create: async (app: { appId: string }, image: Record<string, unknown>, params: Record<string, any>) => {
      const failure = this.createFailure?.(params);
      if (failure) throw failure;
      const mount = params.volumes?.["/run-data"] as { name: string; readOnly: boolean } | undefined;
      const volume = mount && this.stores.has(mount.name) ? mount.name : null;
      if (volume && !mount!.readOnly) mirror(this.committed.get(volume)!, this.stores.get(volume)!);
      const box = new FakeSandbox(this, `sb-${this.boxes.length + 1}`, { ...params, app: app.appId, image }, volume && (mount!.readOnly ? this.committed : this.stores).get(volume)!, !!mount?.readOnly, volume);
      this.boxes.push(box);
      if (params.name) this.named.set(params.name, box);
      this.log.push(`create ${params.name ? "worker" : "helper"}`);
      return box.handle();
    },
    fromId: async (sandboxId: string) => this.boxes.find(box => box.sandboxId === sandboxId)?.handle()
      ?? { sandboxId, poll: async () => { throw grpc(5, "NOT_FOUND: Sandbox not found"); }, detach: () => {} },
    fromName: async (app: string, name: string, params?: Record<string, unknown>) => {
      this.lookups.push({ app, name, params });
      if (this.lookupFailure) throw this.lookupFailure;
      const box = this.named.get(name);
      if (!box) throw new NotFoundError(`Sandbox with name '${name}' not found in App '${app}'`);
      return box.handle();
    },
  };
  cpClient = {
    volumeList: async (request: { environmentName: string; pagination: { maxObjects: number; createdBefore: number } }) => {
      this.listRequests.push(request);
      const { maxObjects, createdBefore } = request.pagination;
      const items = [...this.listed].sort((a, b) => b.createdAt - a.createdAt).filter(item => !createdBefore || item.createdAt < createdBefore).slice(0, maxObjects);
      return { environmentName: request.environmentName, items: items.map(item => item.legacy
        ? { label: item.name, volumeId: `vo-${item.name}`, createdAt: item.createdAt, metadata: undefined }
        : { label: "", volumeId: `vo-${item.name}`, createdAt: 0, metadata: { version: 2, name: item.name, creationInfo: { createdAt: item.createdAt, createdBy: "test" } } }) };
    },
  };
}

function packageRoot(dockerfile = 'FROM example/base:1\nARG TOOL=1\nRUN install \\\n  tool\nCOPY dist/worker.js /opt/ultrafuzz/worker.js\nWORKDIR /run-data\nCMD ["bun"]\n'): string {
  const directory = join(scratch(), "package");
  mkdirSync(join(directory, "dist"), { recursive: true });
  mkdirSync(join(directory, "plugins"));
  writeFileSync(join(directory, "Dockerfile"), dockerfile);
  writeFileSync(join(directory, "dist/worker.js"), "// worker bundle\n");
  writeFileSync(join(directory, "plugins/plugin.js"), "// plugin\n");
  return directory;
}
function staged(run = id): string {
  const directory = join(scratch(), "staging");
  mkdirSync(join(directory, "profile/skills"), { recursive: true });
  writeFileSync(join(directory, "source.tar.gz"), "source archive");
  writeFileSync(join(directory, "prompt.txt"), "Audit this source.");
  writeFileSync(join(directory, "profile/skills/check.sh"), "#!/bin/sh\n", { mode: 0o700 });
  chmodSync(join(directory, "profile/skills/check.sh"), 0o700);
  writeFileSync(join(directory, "profile/prompt.mdx"), "Audit.");
  chmodSync(join(directory, "profile/prompt.mdx"), 0o600);
  symlinkSync("prompt.mdx", join(directory, "profile/alias.mdx"));
  const job: WorkerJob = { record: record({ state: "prepared" }, run), deadline_at: "2000-01-01T00:00:00.000Z", workspace: "/run-data/workspace", output_dir: "/run-data/outputs", profile_dir: "/run-data/profile", reference_dir: "/run-data/reference", prompt_path: "/run-data/prompt.txt" };
  writeFileSync(join(directory, "job.json"), JSON.stringify(job));
  return directory;
}
function world() {
  const modal = new FakeModal();
  return { modal, executor: modalExecutor({ connect: () => modal.client, packageRoot: packageRoot() }) };
}
const mounts = (box: FakeSandbox) => Object.fromEntries(Object.entries(box.options.volumes as Record<string, { name: string; readOnly: boolean }>).map(([path, volume]) => [path, `${volume.name}:${volume.readOnly ? "ro" : "rw"}`]));
function expectReader(box: FakeSandbox, volume = id): void {
  expect(mounts(box)).toEqual({ "/run-data": `${volume}:ro` });
  expect(box.terminated).toEqual([{ wait: false }]);
  expect(box.detached).toBe(1);
}

describe("launch", () => {
  test("the image is built once, a helper fills the store, and one named worker sandbox starts", async () => {
    const { modal, executor } = world(), run = record(), staging = staged();
    const before = Date.now();
    let runtime = "";
    const printed = await notices(async () => { await executor.prepare(run); runtime = await executor.launch(run, staging, key); });

    expect(modal.builds).toEqual([{ base: "example/base:1", commands: ["ARG TOOL=1", "RUN install    tool", "WORKDIR /run-data"], app: "ap-ultrafuzz" }]);
    expect(printed.match(/Building the worker image on Modal from example\/base:1\./g)).toHaveLength(1);
    expect(modal.appRequests.length).toBeGreaterThan(0);
    for (const request of modal.appRequests) expect(request).toEqual({ name: "ultrafuzz", params: { environment: "main", createIfMissing: true } });

    expect(modal.volumeRequests[0]).toEqual({ name: id, params: { environment: "main", createIfMissing: true, version: 2 } });
    expect(modal.helpers()).toHaveLength(1);
    const helper = modal.helpers()[0]!;
    const { volumes: _helperVolumes, ...helperOptions } = helper.options;
    expect(helperOptions).toEqual({ command: ["sleep", "1800"], cpu: 0.25, memoryMiB: 256, timeoutMs: 1_800_000, app: "ap-ultrafuzz", image: expect.objectContaining({ base: "debian:bookworm-slim", commands: [] }) });
    expect(mounts(helper)).toEqual({ "/run-data": `${id}:rw` });
    expect(modal.uploads).toHaveLength(1);
    expect(helper.execs).toHaveLength(2);
    expect(helper.execs[0]!.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(helper.execs[0]!.slice(3)).toEqual(["sh", createHash("sha256").update(modal.uploads[0]!).digest("hex"), "/tmp/ultrafuzz-staging.tar", "/run-data"]);
    expect(helper.execs[1]).toEqual(["sync", "/run-data"]);
    expect(helper.execOptions).toEqual([{ stdout: "ignore", timeoutMs: 900_000 }, { stdout: "ignore", timeoutMs: 900_000 }]);
    const at = (entry: string) => modal.log.indexOf(entry);
    expect(at("exec helper script")).toBeGreaterThanOrEqual(0);
    expect(at("write helper job.json")).toBeGreaterThan(at("exec helper script"));
    expect(at("write helper run.json")).toBeGreaterThan(at("write helper job.json"));
    expect(at("exec helper sync")).toBeGreaterThan(at("write helper run.json"));
    expect(helper.terminated).toEqual([{ wait: true }]);
    expect(helper.detached).toBe(1);
    expect(existsSync(helper.local("/tmp/ultrafuzz-staging.tar"))).toBe(false);
    expect(existsSync(`${staging}.tar`)).toBe(false);

    const store = modal.stores.get(id)!;
    expect(listing(store)).toEqual(["job.json", "profile/", "profile/alias.mdx", "profile/prompt.mdx", "profile/skills/", "profile/skills/check.sh", "prompt.txt", "run.json", "runtime/", "runtime/plugins/", "runtime/plugins/plugin.js", "runtime/worker.js", "source.tar.gz"]);
    expect(lstatSync(join(store, "profile/skills/check.sh")).mode & 0o777).toBe(0o755);
    expect(lstatSync(join(store, "profile/prompt.mdx")).mode & 0o777).toBe(0o644);
    expect(readlinkSync(join(store, "profile/alias.mdx"))).toBe("prompt.mdx");
    expect(readFileSync(join(store, "runtime/worker.js"), "utf8")).toBe("// worker bundle\n");
    const job = JSON.parse(readFileSync(join(store, "job.json"), "utf8")) as WorkerJob;
    expect(job.record).toMatchObject({ id, state: "launching" });
    expect(job.record.started_at).not.toBeNull();
    expect(Date.parse(job.deadline_at)).toBeGreaterThanOrEqual(before + 3600_000);
    expect(Date.parse(job.deadline_at)).toBeLessThanOrEqual(Date.now() + 3600_000);
    expect(JSON.parse(readFileSync(join(store, "run.json"), "utf8"))).toEqual(job.record);

    expect(modal.workers()).toHaveLength(1);
    const worker = modal.workers()[0]!;
    expect(runtime).toBe(worker.sandboxId);
    expect(modal.log.indexOf("terminate helper")).toBeGreaterThan(modal.log.indexOf("exec helper sync"));
    expect(modal.log.indexOf("create worker")).toBeGreaterThan(modal.log.indexOf("terminate helper"));
    const { volumes: _workerVolumes, ...workerOptions } = worker.options;
    expect(workerOptions).toEqual({
      name: id, runtime: "vm", command: WORKER_COMMAND, secrets: [{ secret: 1 }], cpu: 4, cpuLimit: 4, memoryMiB: 8192, memoryLimitMiB: 8192, timeoutMs: 3_900_000,
      app: "ap-ultrafuzz", image: { imageId: "im-built-1", base: "example/base:1", commands: ["ARG TOOL=1", "RUN install    tool", "WORKDIR /run-data"] },
    });
    expect(mounts(worker)).toEqual({ "/run-data": `${id}:rw` });
    expect(worker.execs).toEqual([]);
    expect(worker.terminated).toEqual([]);

    expect(modal.secretEntries).toEqual([{ OPENROUTER_API_KEY: key }]);
    expect(JSON.stringify([modal.boxes.map(box => [box.options, box.execs]), modal.log, modal.volumeRequests, modal.builds, runtime, printed])).not.toContain(key);
    expect(Buffer.concat(modal.uploads).toString("latin1")).not.toContain(key);
    expect(contents(store)).not.toContain(key);
  });

  test("a run of 24 hours gets Modal's longest sandbox and a deadline that ends before it", async () => {
    const { modal, executor } = world(), run = record({}, id, { timeout_seconds: 86_400 });
    const before = Date.now();
    await notices(() => executor.launch(run, staged(), key));
    expect(modal.workers()[0]!.options.timeoutMs).toBe(86_400_000);
    const job = JSON.parse(readFileSync(join(modal.stores.get(id)!, "job.json"), "utf8")) as WorkerJob;
    expect(Date.parse(job.deadline_at)).toBeGreaterThanOrEqual(before + 86_100_000);
    expect(Date.parse(job.deadline_at)).toBeLessThanOrEqual(Date.now() + 86_100_000);
  });

  test("a configured image is used as it is", async () => {
    const tagged = world();
    const printed = await notices(() => tagged.executor.launch(record({}, id, { image: "example/worker:1" }), staged(), key));
    expect(tagged.modal.builds).toEqual([{ base: "example/worker:1", commands: [], app: "ap-ultrafuzz" }]);
    expect(printed).toBe("Preparing worker image example/worker:1 on Modal.\n");
    expect(tagged.modal.workers()[0]!.options.image).toMatchObject({ base: "example/worker:1" });

    const byId = world();
    expect(await notices(() => byId.executor.launch(record({}, id, { image: "im-0123456789" }), staged(), key))).toBe("");
    expect(byId.modal.imageIds).toEqual(["im-0123456789"]);
    expect(byId.modal.builds).toEqual([]);
    expect(byId.modal.workers()[0]!.options.image).toEqual({ imageId: "im-0123456789" });
  });

  test("a failed image build says where the log is, and the next launch builds again", async () => {
    const { modal, executor } = world();
    modal.buildFailure = new Error("Image build for im-1 failed with the exception:\nexit 1");
    await notices(async () => {
      await expect(executor.prepare(record())).rejects.toThrow("exit 1 The build log is on the page of app ultrafuzz in the Modal dashboard.");
    });
    expect(modal.volumeRequests).toEqual([]);
    expect(modal.boxes).toEqual([]);
    modal.buildFailure = undefined;
    await notices(() => executor.prepare(record()));
    expect(modal.builds).toHaveLength(2);
  });

  test("a build stream that breaks is joined again, and only a real build failure points to the build log", async () => {
    const { modal, executor } = world();
    modal.buildFailures = [new ClientError("/modal.client.ModalClient/ImageJoinStreaming", Status.UNAVAILABLE, "connection reset"), grpc(13, "INTERNAL: stream closed")];
    const printed = await notices(() => executor.prepare(record()));
    expect(modal.builds).toHaveLength(3);
    expect(printed.match(/Building the worker image/g)).toHaveLength(1);

    const broken = world();
    broken.modal.buildFailure = grpc(14, "UNAVAILABLE: connection refused");
    let failure: unknown;
    await notices(async () => { failure = await broken.executor.prepare(record()).catch(error => error); });
    expect((failure as Error).message).toEndWith("UNAVAILABLE: connection refused The connection to Modal failed 5 times. The build can still run on Modal; a new launch joins it.");
    expect((failure as Error).message).not.toContain("build log");
    expect(broken.modal.builds).toHaveLength(5);

    const denied = world();
    denied.modal.buildFailure = grpc(7, "PERMISSION_DENIED: no access to the app");
    await notices(async () => { expect(await denied.executor.prepare(record()).catch(error => error)).toBe(denied.modal.buildFailure); });
    expect(denied.modal.builds).toHaveLength(1);
  });

  test("a missing worker bundle or plugin directory fails before the image is built", async () => {
    for (const missing of ["dist/worker.js", "plugins"]) {
      const modal = new FakeModal(), root = packageRoot();
      rmSync(join(root, missing), { recursive: true });
      await expect(modalExecutor({ connect: () => modal.client, packageRoot: root }).prepare(record())).rejects.toThrow("Worker bundle missing. Run bun run build before launching.");
      expect(modal.builds).toEqual([]);
      expect(modal.appRequests).toEqual([]);
    }
  });

  test("a failure in the helper stops the helper, starts no worker and removes the new store", async () => {
    const { modal, executor } = world();
    modal.exits.set("sync", 1);
    modal.stderr = "sync: error syncing '/run-data': Input/output error\n";
    modal.terminateFailure = new Error("terminate failed");
    let failure: unknown;
    const printed = await notices(async () => { failure = await executor.launch(record(), staged(), key).catch(error => error); });
    expect((failure as Error).message).toBe("Could not persist run inputs (exit 1): sync: error syncing '/run-data': Input/output error");
    expect(failure).toBeInstanceOf(LaunchNotStarted);
    expect(printed).toContain("Could not stop Modal helper sandbox sb-1; Modal ends it within 30 minutes. terminate failed");
    expect(modal.helpers()).toHaveLength(1);
    expect(modal.helpers()[0]!.terminated).toEqual([{ wait: true }]);
    expect(modal.workers()).toEqual([]);
    expect(modal.secretEntries).toEqual([]);
    expect(modal.lookups).toEqual([{ app: "ultrafuzz", name: id, params: { environment: "main", includeTerminated: true } }]);
    expect(modal.deleted).toEqual([{ name: id, params: { environment: "main", allowMissing: true } }]);
  });

  test("a helper that cannot be stopped does not fail a launch that worked", async () => {
    const { modal, executor } = world();
    modal.terminateFailure = new Error("terminate failed");
    const printed = await notices(async () => { expect(await executor.launch(record(), staged(), key)).toBe(modal.workers()[0]!.sandboxId); });
    expect(printed).toContain("Could not stop Modal helper sandbox sb-1");
    expect(modal.deleted).toEqual([]);
  });

  test("an archive that changed on the way is not unpacked", async () => {
    const { modal, executor } = world();
    modal.corrupt = true;
    await notices(async () => { await expect(executor.launch(record(), staged(), key)).rejects.toThrow("Could not unpack the run inputs in the store (exit 1)"); });
    expect(listing(modal.directories.get(id)!)).toEqual([]);
    expect(modal.deleted.map(item => item.name)).toEqual([id]);
    expect(modal.helpers()[0]!.execs).toHaveLength(1);
    expect(modal.helpers()[0]!.terminated).toHaveLength(1);
    expect(modal.workers()).toEqual([]);
  });

  test("a worker that Modal does not start leaves no helper and no store", async () => {
    const { modal, executor } = world();
    modal.createFailure = params => params.name ? new Error("Insufficient capacity to create sandbox.") : undefined;
    let failure: unknown;
    await notices(async () => { failure = await executor.launch(record(), staged(), key).catch(error => error); });
    expect((failure as Error).message).toBe("Insufficient capacity to create sandbox.");
    expect(failure).toBeInstanceOf(LaunchNotStarted);
    expect(modal.helpers()[0]!.terminated).toEqual([{ wait: true }]);
    expect(modal.workers()).toEqual([]);
    expect(modal.deleted.map(item => item.name)).toEqual([id]);

    const kept = world();
    kept.modal.createFailure = params => params.name ? new Error("Insufficient capacity to create sandbox.") : undefined;
    kept.modal.volumes.delete = async () => { throw new Error("delete failed"); };
    await notices(async () => { failure = await kept.executor.launch(record(), staged(), key).catch(error => error); });
    expect((failure as Error).message).toBe("Insufficient capacity to create sandbox.");
    expect(failure).not.toBeInstanceOf(LaunchNotStarted);

    const early = new FakeModal(), root = packageRoot();
    rmSync(join(root, "dist/worker.js"));
    failure = await modalExecutor({ connect: () => early.client, packageRoot: root }).launch(record({}, id, { image: "im-ready" }), staged(), key).catch(error => error);
    expect((failure as Error).message).toContain("Worker bundle missing");
    expect(failure).toBeInstanceOf(LaunchNotStarted);
    expect([early.volumeRequests, early.boxes, early.deleted]).toEqual([[], [], []]);
  });

  test("the store is kept when a sandbox with the name of the run exists", async () => {
    const { modal, executor } = world();
    modal.createFailure = params => {
      if (!params.name) return undefined;
      modal.worker(id);
      return new Error("connection reset");
    };
    let failure: unknown;
    await notices(async () => { failure = await executor.launch(record(), staged(), key).catch(error => error); });
    expect((failure as Error).message).toBe("connection reset");
    expect(failure).not.toBeInstanceOf(LaunchNotStarted);
    expect(modal.deleted).toEqual([]);
    expect(modal.stores.has(id)).toBe(true);

    const unsure = world();
    unsure.modal.createFailure = params => params.name ? new Error("connection reset") : undefined;
    unsure.modal.lookupFailure = grpc(14, "UNAVAILABLE: connection refused");
    await notices(async () => { await expect(unsure.executor.launch(record(), staged(), key)).rejects.toThrow("connection reset"); });
    expect(unsure.modal.lookups).toHaveLength(1);
    expect(unsure.modal.deleted).toEqual([]);

    for (const code of [1, 2, 4, 13, 14]) {
      const accepted = world();
      accepted.modal.createFailure = params => params.name ? grpc(code, "the answer was lost") : undefined;
      await notices(async () => { failure = await accepted.executor.launch(record(), staged(), key).catch(error => error); });
      expect((failure as Error).message).toContain("the answer was lost");
      expect(failure).not.toBeInstanceOf(LaunchNotStarted);
      expect(accepted.modal.lookups).toEqual([]);
      expect(accepted.modal.deleted).toEqual([]);
      expect(listing(accepted.modal.stores.get(id)!)).toContain("job.json");
    }
    const early = world();
    early.modal.createFailure = params => params.name ? undefined : grpc(14, "UNAVAILABLE: connection reset");
    await notices(async () => { await expect(early.executor.launch(record(), staged(), key)).rejects.toThrow("UNAVAILABLE"); });
    expect(early.modal.deleted.map(item => item.name)).toEqual([id]);
    const refused = world();
    refused.modal.createFailure = params => params.name ? grpc(3, "INVALID_ARGUMENT: bad size") : undefined;
    await notices(async () => { await expect(refused.executor.launch(record(), staged(), key)).rejects.toThrow("INVALID_ARGUMENT"); });
    expect(refused.modal.deleted.map(item => item.name)).toEqual([id]);
  });

  test("inputs that must not enter the store are refused before anything is created", async () => {
    for (const plant of [
      (staging: string) => symlinkSync("../../outside", join(staging, "profile/escape")),
      (staging: string) => symlinkSync("/etc/hostname", join(staging, "profile/absolute")),
    ]) {
      const { modal, executor } = world(), staging = staged();
      plant(staging);
      await notices(async () => { await expect(executor.launch(record(), staging, key)).rejects.toThrow("Input symlink escapes the staged run"); });
      expect(modal.volumeRequests).toEqual([]);
      expect(modal.boxes).toEqual([]);
    }
    const { modal, executor } = world(), staging = staged();
    expect(Bun.spawnSync(["mkfifo", join(staging, "pipe")]).exitCode).toBe(0);
    await notices(async () => { await expect(executor.launch(record(), staging, key)).rejects.toThrow("Cannot upload non-regular input: pipe"); });
    expect(modal.boxes).toEqual([]);
  });

  test("a record of another executor or with bad names is refused", async () => {
    const { modal, executor } = world();
    const docker = record({ executor: { name: "docker", cpu: 1, memory_mib: 1024, timeout_seconds: 3600, container_name: `ultrafuzz-${id}`, volume_name: `ultrafuzz-${id}`, runtime_id: null } });
    await expect(executor.launch(docker, staged(), key)).rejects.toThrow(`Run ${id} belongs to the docker executor, not Modal.`);
    await expect(executor.observe(record({}, id, { volume_name: "bad name" }))).rejects.toThrow(`Run ${id} has invalid Modal resource names.`);
    await expect(executor.download(record({ id: "../escape" }), scratch())).rejects.toThrow("has invalid Modal resource names.");
    expect(modal.boxes).toEqual([]);
    expect(modal.volumeRequests).toEqual([]);
  });
  test("a secret that cannot be made leaves no worker request: the store is removed, also after an error that a new try can repair", async () => {
    const { modal, executor } = world();
    modal.secrets.fromObject = async () => { throw grpc(14, "UNAVAILABLE: connection refused"); };
    let failure: unknown;
    await notices(async () => { failure = await executor.launch(record(), staged(), key).catch(error => error); });
    expect((failure as Error).message).toContain("UNAVAILABLE: connection refused");
    expect(failure).toBeInstanceOf(LaunchNotStarted);
    expect(modal.workers()).toEqual([]);
    expect(modal.helpers()[0]!.terminated).toEqual([{ wait: true }]);
    expect(modal.lookups).toHaveLength(1);
    expect(modal.deleted.map(item => item.name)).toEqual([id]);
  });

  test("two launches at the same time share one image build and one announcement", async () => {
    const heldBuilds = (modal: FakeModal): () => void => {
      let release!: () => void;
      const released = new Promise<void>(done => { release = done; });
      const fromRegistry = modal.images.fromRegistry;
      const held = (image: Record<string, any>): Record<string, unknown> => ({
        ...image, dockerfileCommands: (more: string[]) => held(image.dockerfileCommands(more)),
        build: async (app: { appId: string }) => { await released; return image.build(app); },
      });
      modal.images.fromRegistry = tag => held(fromRegistry(tag));
      return release;
    };
    const bothWait = async (modal: FakeModal) => {
      for (let turn = 0; turn < 400 && modal.appRequests.length < 2; turn++) await Bun.sleep(5);
      await Bun.sleep(20);
    };
    const { modal, executor } = world();
    const built = heldBuilds(modal);
    const printed = await notices(async () => {
      const both = Promise.all([executor.prepare(record()), executor.prepare(record({}, other))]);
      await bothWait(modal);
      built();
      await both;
    });
    expect(modal.builds).toHaveLength(1);
    expect(printed.match(/Building the worker image/g)).toHaveLength(1);

    const failing = world();
    failing.modal.buildFailure = grpc(7, "PERMISSION_DENIED: no access to the app");
    const failed = heldBuilds(failing.modal);
    let failures: unknown[] = [];
    await notices(async () => {
      const both = Promise.all([record(), record({}, other)].map(run => failing.executor.prepare(run).catch(error => error)));
      await bothWait(failing.modal);
      failed();
      failures = await both;
    });
    expect(failures).toHaveLength(2);
    for (const failure of failures) expect(failure).toBe(failing.modal.buildFailure);
    expect(failing.modal.builds).toHaveLength(1);
    failing.modal.buildFailure = undefined;
    await notices(() => failing.executor.prepare(record()));
    expect(failing.modal.builds).toHaveLength(2);
  });

  test("a helper that wrote the store and whose stop is not answered is given up after 15 minutes, and the launch returns its worker", async () => {
    const { modal, executor } = world();
    const create = modal.sandboxes.create;
    modal.sandboxes.create = async (app, image, params) => {
      const made = await create(app, image, params);
      if (!params.name) { const writer = modal.boxes.at(-1)!; writer.terminate = async (options?: { wait?: boolean }) => { writer.terminated.push({ wait: !!options?.wait }); await new Promise<void>(() => {}); return undefined; }; }
      return made;
    };
    const contract = await executor.contract();
    let sandboxId: unknown;
    const printed = await notices(async () => {
      const paced = Effect.flatMap(TestTime.TestTime, time => time.pace(contract.launch({ record: record(), stagingDirectory: staged(), apiKey: key }), 900_000));
      sandboxId = await Effect.runPromise(Effect.provide(paced, Layer.merge(TestTime.layer, ProcessConsole)));
    });
    expect(printed).toBe("Building the worker image on Modal from example/base:1. The first build can take a long time; later runs reuse it.\nCould not stop Modal helper sandbox sb-1; Modal ends it within 30 minutes. The stop request was not answered in 15 minutes.\n");
    expect(modal.helpers()[0]!.terminated).toEqual([{ wait: true }]);
    expect(modal.workers()).toHaveLength(1);
    expect(sandboxId).toBe(modal.workers()[0]!.sandboxId);
  });

  test("a removal of the local archive that never ends is given up after one minute, and the launch returns its worker", async () => {
    const modal = new FakeModal(), staging = staged();
    const executor = modalExecutor({ connect: () => modal.client, packageRoot: packageRoot(), files: filesWhoseRemovalNeverEnds(`${staging}.tar`) });
    const contract = await executor.contract();
    let sandboxId: unknown;
    await notices(async () => {
      const paced = Effect.flatMap(TestTime.TestTime, time => time.pace(contract.launch({ record: record(), stagingDirectory: staging, apiKey: key }), 60_000));
      sandboxId = await Effect.runPromise(Effect.provide(paced, Layer.merge(TestTime.layer, ProcessConsole)));
    });
    expect(existsSync(`${staging}.tar`)).toBe(true);
    expect(modal.workers()).toHaveLength(1);
    expect(sandboxId).toBe(modal.workers()[0]!.sandboxId);
  });
});

describe("observe", () => {
  test("a running worker is running, whatever its store holds, and no helper is started", async () => {
    const { modal, executor } = world();
    modal.store(id, { "run.json": record() });
    const { box, run } = modal.worker();
    expect(await executor.observe(run)).toEqual({ code: null, runtime_id: box.sandboxId, complete: null });
    writeFileSync(join(modal.stores.get(id)!, "complete.json"), JSON.stringify(finished()));
    expect(await executor.observe(run)).toEqual({ code: null, runtime_id: box.sandboxId, complete: null });
    modal.unavailable = true;
    expect(await executor.observe(run)).toEqual({ code: null, runtime_id: box.sandboxId, complete: null });
    expect(modal.helpers()).toEqual([]);
    expect(box.terminated).toEqual([]);
    expect(box.detached).toBe(3);
    expect(modal.lookups).toEqual([]);
    expect(box.stats).toEqual(["/run-data/complete.json"]);
    expect(box.execs).toEqual([]);

    const hanging = new FakeModal();
    hanging.store(id, { "complete.json": finished() });
    const hung = hanging.worker();
    const pending: Array<(error: Error) => void> = [];
    hung.box.filesystem.stat = () => new Promise((_answer, fail) => { pending.push(fail); });
    const started = Date.now();
    expect(await modalExecutor({ connect: () => hanging.client, packageRoot: packageRoot(), settings: { fileLookTimeout: Duration.millis(50) } }).observe({ ...hung.run, end: "cancelled" })).toEqual({ code: null, runtime_id: hung.box.sandboxId, complete: null });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(hung.box.terminated).toEqual([]);
    expect(pending).toHaveLength(2);
    pending.shift()!(new Error("The sandbox has ended."));
    await Bun.sleep(1);
    pending.shift()!(new Error("The sandbox has ended."));
    await Bun.sleep(1);

    const ending = world();
    ending.modal.store(id, { "complete.json": finished() });
    const last = ending.modal.worker();
    expect(await ending.executor.observe(last.run)).toEqual({ code: null, runtime_id: last.box.sandboxId, complete: null });
    expect(last.box.stats).toEqual(["/run-data/complete.json"]);
    expect(last.box.terminated).toEqual([]);
  });

  test("a sandbox that stays alive after its completion record is stopped, and the record is read", async () => {
    const { modal, executor } = world();
    const store = modal.store(id, { "complete.json": finished() });
    const old = new Date(Date.now() - 120_000);
    utimesSync(join(store, "complete.json"), old, old);
    const { box, run } = modal.worker();
    expect(await executor.observe(run)).toEqual({ code: undefined, runtime_id: box.sandboxId, complete: finished() });
    expect(box.terminated).toEqual([{ wait: true }]);
    expectReader(modal.helpers()[0]!);

    const late = world();
    const uncommitted = late.modal.store(id);
    writeFileSync(join(uncommitted, "complete.json"), JSON.stringify(finished()));
    utimesSync(join(uncommitted, "complete.json"), old, old);
    late.modal.delayed = true;
    const slow = late.modal.worker();
    expect(await late.executor.observe(slow.run)).toEqual({ code: undefined, runtime_id: slow.box.sandboxId, complete: finished() });
    expect(late.modal.helpers()[0]!.reloads).toBe(1);
    expect(slow.box.tails).toEqual([]);

    const failing = world();
    utimesSync(join(failing.modal.store(id, { "complete.json": finished() }), "complete.json"), old, old);
    const stuck = failing.modal.worker();
    failing.modal.terminateFailure = new Error("terminate failed");
    expect(await failing.executor.observe(stuck.run)).toEqual({ code: null, runtime_id: stuck.box.sandboxId, complete: null });
    expect(stuck.box.terminated).toHaveLength(1);
    expect(failing.modal.helpers()).toEqual([]);
  });

  test("an ended worker with a completion record is read through a read-only helper, and its store is looked up, never created", async () => {
    const { modal, executor } = world();
    modal.store(id, { "complete.json": finished() });
    const { box, run } = modal.worker(id, 0);
    expect(await executor.observe(run)).toEqual({ code: undefined, runtime_id: box.sandboxId, complete: finished() });
    expect(modal.helpers()).toHaveLength(1);
    expectReader(modal.helpers()[0]!);
    expect(modal.helpers()[0]!.reloads).toBe(0);
    expect(box.execs).toEqual([]);
    expect(box.tails).toEqual([]);
    expect(modal.volumeRequests).toEqual([{ name: id, params: { environment: "main" } }]);
  });

  test("after a clean exit the store is reloaded until the completion record is visible", async () => {
    const { modal, executor } = world();
    const store = modal.store(id, { "run.json": record() });
    const { run } = modal.worker(id, 0);
    writeFileSync(join(store, "complete.json"), JSON.stringify(finished()));
    modal.onReload = count => { if (count === 2) modal.commit(id); };
    expect((await executor.observe(run)).complete).toEqual(finished());
    expect(modal.helpers()[0]!.reloads).toBe(2);

    const never = world();
    never.modal.store(id);
    expect(await never.executor.observe(never.modal.worker(id, 0).run)).toMatchObject({ code: 0, complete: null });
    expect(never.modal.helpers()[0]!.reloads).toBe(5);
    expectReader(never.modal.helpers()[0]!);
  });

  test("a worker that ended with an error gets the same looks for a late commit; without a record its last output is printed", async () => {
    const late = world();
    const store = late.modal.store(id, { "run.json": record() });
    const stopped = late.modal.worker(id, 124);
    writeFileSync(join(store, "complete.json"), JSON.stringify(finished()));
    late.modal.onReload = count => { if (count === 2) late.modal.commit(id); };
    expect(await notices(async () => { expect(await late.executor.observe(stopped.run)).toEqual({ code: undefined, runtime_id: stopped.box.sandboxId, complete: finished() }); })).toBe("");
    expect(late.modal.helpers()[0]!.reloads).toBe(2);
    expect(stopped.box.tails).toEqual([]);

    const { modal, executor } = world();
    modal.store(id, { "run.json": record() });
    modal.output = ["cp: cannot stat '/run-data/runtime/.'", ": No such file or directory\n"];
    const { box, run } = modal.worker(id, 137);
    const printed = await notices(async () => { expect(await executor.observe(run)).toEqual({ code: 137, runtime_id: box.sandboxId, complete: null }); });
    expect(modal.helpers()[0]!.reloads).toBe(5);
    expect(box.tails).toEqual([{ entries: 40 }]);
    expect(printed).toBe(`Run ${id} ended with code 137 and without a completion record. The last output of its sandbox:\ncp: cannot stat '/run-data/runtime/.': No such file or directory\n`);

    for (const failure of [undefined, new Error("logs are not available")]) {
      const silent = world();
      silent.modal.store(id);
      silent.modal.logFailure = failure;
      const ended = silent.modal.worker(id, 3);
      expect(await notices(async () => { expect(await silent.executor.observe(ended.run)).toEqual({ code: 3, runtime_id: ended.box.sandboxId, complete: null }); })).toBe("");
      expect(ended.box.tails).toHaveLength(1);
    }
    const clean = world();
    clean.modal.store(id);
    const exited = clean.modal.worker(id, 0);
    await clean.executor.observe(exited.run);
    expect(exited.box.tails).toEqual([]);
  });

  test("when Modal no longer knows the sandbox, the store is read", async () => {
    const { modal, executor } = world();
    modal.store(id, { "complete.json": finished() });
    const run = record({ state: "running" }, id, { runtime_id: "sb-forgotten" });
    expect(await notices(async () => { expect(await executor.observe(run)).toEqual({ code: undefined, runtime_id: "sb-forgotten", complete: finished() }); })).toBe("");
    expectReader(modal.helpers()[0]!);
  });

  test("one \"not found\" for a runtime ID does not end a run: the name is asked, and a worker that still writes its record is running", async () => {
    const run = record({ state: "running" }, id, { runtime_id: "sb-forgotten" });
    const lookup = { app: "ultrafuzz", name: id, params: { environment: "main", includeTerminated: true } };
    const { modal, executor } = world();
    modal.store(id, { "run.json": record() });
    const { box } = modal.worker();
    expect(await executor.observe(run)).toEqual({ code: null, runtime_id: box.sandboxId, complete: null });
    expect(modal.lookups).toEqual([lookup]);
    expect(modal.helpers()).toEqual([]);
    box.exit = 0;
    expect(await executor.observe(run)).toMatchObject({ code: 0, runtime_id: box.sandboxId });

    const beating = world();
    beating.modal.store(id, { "run.json": record({ state: "running", last_observed_at: new Date(Date.now() - 20_000).toISOString() }) });
    expect(await notices(async () => { expect(await beating.executor.observe(run)).toEqual({ code: null, runtime_id: "sb-forgotten", complete: null }); })).toBe("");
    expect(beating.modal.lookups).toEqual([lookup]);
    expectReader(beating.modal.helpers()[0]!);

    for (const files of [{ "run.json": record({ state: "running", last_observed_at: new Date(Date.now() - 600_000).toISOString() }) }, { "run.json": record() }, { "run.json": "{not json" }, {}] as Files[]) {
      const silent = world();
      silent.modal.store(id, files);
      const printed = await notices(async () => { expect(await silent.executor.observe(run)).toEqual({ code: undefined, runtime_id: "sb-forgotten", complete: null }); });
      expect(printed).toBe(`Modal does not know sandbox sb-forgotten of run ${id} in app ultrafuzz, environment main. A run that was launched from another Modal workspace or environment is not visible with this profile.\n`);
      expect(await notices(async () => { for (let poll = 0; poll < 3; poll++) expect((await silent.executor.observe(run)).code).toBeUndefined(); })).toBe("");
      const second = record({ state: "running" }, other, { runtime_id: "sb-other" });
      expect(await notices(async () => { await silent.executor.observe(second); await silent.executor.observe(second); })).toBe(printed.replace("sb-forgotten", "sb-other").replace(id, other));
    }
    const again = world();
    const beat = (age: number) => again.modal.store(id, { "run.json": record({ state: "running", last_observed_at: new Date(Date.now() - age).toISOString() }) });
    beat(600_000);
    expect(await notices(async () => { await again.executor.observe(run); await again.executor.observe(run); })).toContain("Modal does not know sandbox sb-forgotten");
    beat(20_000);
    expect(await notices(async () => { expect((await again.executor.observe(run)).code).toBeNull(); })).toBe("");
    beat(600_000);
    expect((await notices(async () => { await again.executor.observe(run); await again.executor.observe(run); })).match(/Modal does not know sandbox/g)).toHaveLength(1);
    const failing = world();
    failing.modal.lookupFailure = grpc(14, "UNAVAILABLE: connection refused");
    await expect(failing.executor.observe(run)).rejects.toThrow("UNAVAILABLE");
  });

  test("a launch that left no sandbox and no store is unknown to Modal", async () => {
    const { modal, executor } = world();
    expect(await executor.observe(record())).toEqual({ code: undefined, runtime_id: undefined, complete: null });
    expect(modal.lookups).toEqual([{ app: "ultrafuzz", name: id, params: { environment: "main", includeTerminated: true } }]);
    expect(modal.boxes).toEqual([]);
  });

  test("the store of a launch without a sandbox is read once a minute at most", async () => {
    const { modal, executor } = world();
    modal.store(id, { "run.json": record() });
    for (let look = 0; look < 3; look++) expect(await executor.observe(record())).toEqual({ code: undefined, runtime_id: undefined, complete: null });
    expect(modal.lookups).toHaveLength(3);
    expect(modal.helpers()).toHaveLength(1);
    expectReader(modal.helpers()[0]!);
    expect(modal.helpers()[0]!.reloads).toBe(0);
    const done = world();
    done.modal.store(id, { "complete.json": finished() });
    expect(await done.executor.observe(record())).toEqual({ code: undefined, runtime_id: undefined, complete: finished() });
    const known = world(), run = record({ state: "running" }, id, { runtime_id: "sb-forgotten" });
    known.modal.store(id);
    await notices(async () => { await known.executor.observe(run); await known.executor.observe(run); });
    expect(known.modal.helpers()).toHaveLength(2);
    expect(known.modal.helpers().map(box => box.reloads)).toEqual([0, 0]);
  });

  test("a run that the host has already ended gets one look at its store for each status, without the wait for a late commit", async () => {
    const { modal, executor } = world();
    const store = modal.store(id, { "run.json": record() });
    const { box, run } = modal.worker(id, 124);
    const ended: RunRecord = { ...run, state: "finished", status: "failed", end: "error", exit_code: 124, unrecorded: true };
    for (let look = 0; look < 2; look++) expect(await executor.observe(ended)).toEqual({ code: 124, runtime_id: box.sandboxId, complete: null });
    expect(modal.helpers().map(helper => helper.reloads)).toEqual([0, 0]);
    for (const helper of modal.helpers()) expectReader(helper);
    writeFileSync(join(store, "complete.json"), JSON.stringify(finished()));
    modal.commit(id);
    expect(await executor.observe(ended)).toEqual({ code: undefined, runtime_id: box.sandboxId, complete: finished() });
    expect(modal.helpers()[2]!.reloads).toBe(0);
    const fresh = world();
    fresh.modal.store(id, { "run.json": record() });
    expect(await fresh.executor.observe(fresh.modal.worker(id, 124).run)).toMatchObject({ code: 124, complete: null });
    expect(fresh.modal.helpers()[0]!.reloads).toBe(5);
  });

  test("a completion record of another run is rejected", async () => {
    const { modal, executor } = world();
    modal.store(id, { "complete.json": finished(other) });
    await expect(executor.observe(modal.worker(id, 0).run)).rejects.toThrow("Completion record belongs to another run");
    expectReader(modal.helpers()[0]!);
  });

  test("a damaged or too large completion record ends the run as a run without one; an unreachable helper is an error", async () => {
    const plants: Array<[(path: string) => void, string]> = [
      [path => writeFileSync(path, "{not json"), ""],
      [path => writeFileSync(path, JSON.stringify({ ...finished(), schema: "ultrafuzz.run.v1" })), "Invalid v0.2 run record"],
      [path => mkdirSync(path), "Invalid stored run record"],
      [path => { writeFileSync(path, ""); truncateSync(path, 16 * 1024 * 1024 + 1); }, "Invalid stored run record"],
    ];
    for (const [plant, reason] of plants) {
      for (const exit of [0, 1]) {
        const { modal, executor } = world();
        plant(join(modal.store(id), "complete.json"));
        const { box, run } = modal.worker(id, exit);
        const printed = await notices(async () => { expect(await executor.observe(run)).toEqual({ code: exit, runtime_id: box.sandboxId, complete: null }); });
        expect(printed).toStartWith(`The completion record of run ${id} cannot be used (${reason}`);
        expect(printed.match(/cannot be used/g)).toHaveLength(1);
        expect(printed).toEndWith("The run is handled as a run without one.\n");
        expect(modal.helpers()[0]!.reloads).toBe(0);
        expectReader(modal.helpers()[0]!);
        expect(await notices(async () => { expect(await executor.observe({ ...run, state: "finished" })).toEqual({ code: exit, runtime_id: box.sandboxId, complete: null }); })).toBe("");
      }
    }

    const { modal, executor } = world();
    modal.store(id, { "complete.json": finished() });
    const { run } = modal.worker(id, 0);
    modal.unavailable = true;
    await expect(executor.observe(run)).rejects.toThrow("The Sandbox is unavailable");
    expectReader(modal.helpers()[0]!);
  });

  test("a request that fails for another reason is not read as a missing sandbox", async () => {
    const { modal, executor } = world();
    modal.store(id, { "complete.json": finished() });
    const { run } = modal.worker();
    modal.pollFailure = grpc(14, "UNAVAILABLE: connection refused");
    await expect(executor.observe(run)).rejects.toThrow("UNAVAILABLE");
    expect(modal.helpers()).toEqual([]);
  });

  test("a cancelled worker that is still alive after the grace period is stopped by Modal", async () => {
    const marker = (store: string, ageSeconds: number) => {
      writeFileSync(join(store, "cancelled"), "");
      const time = new Date(Date.now() - ageSeconds * 1000);
      utimesSync(join(store, "cancelled"), time, time);
    };
    const overdue = world();
    marker(overdue.modal.store(id), 600);
    const hung = overdue.modal.worker();
    expect(await overdue.executor.observe({ ...hung.run, end: "cancelled" })).toEqual({ code: 137, runtime_id: hung.box.sandboxId, complete: null });
    expect(hung.box.terminated).toEqual([{ wait: true }]);
    expectReader(overdue.modal.helpers()[0]!);

    const fresh = world();
    marker(fresh.modal.store(id), 120);
    const stopping = fresh.modal.worker();
    await fresh.executor.observe({ ...stopping.run, end: "cancelled" });
    expect(stopping.box.stats).toEqual(["/run-data/complete.json", "/run-data/cancelled"]);
    expect(stopping.box.terminated).toEqual([]);
    const exporting = world();
    marker(exporting.modal.store(id), 330);
    const pastTheGraceWithinTheSlack = exporting.modal.worker();
    await exporting.executor.observe({ ...pastTheGraceWithinTheSlack.run, end: "cancelled" });
    expect(pastTheGraceWithinTheSlack.box.terminated).toEqual([]);
    const plain = world();
    marker(plain.modal.store(id), 600);
    const working = plain.modal.worker();
    await plain.executor.observe(working.run);
    expect(working.box.terminated).toEqual([]);
  });

  test("the store is looked at again after a minute, and a stop that failed is then tried again", async () => {
    const { modal, executor } = world();
    modal.store(id, { "run.json": record() });
    const { box, run } = modal.worker();
    await executor.observe(run);
    await executor.observe(run);
    expect(box.stats).toEqual(["/run-data/complete.json"]);
    try {
      setSystemTime(new Date(Date.now() + 61_000));
      await executor.observe(run);
      expect(box.stats).toEqual(["/run-data/complete.json", "/run-data/complete.json"]);
    } finally { setSystemTime(); }

    const launching = world();
    launching.modal.store(id, { "run.json": record() });
    await launching.executor.observe(record());
    await launching.executor.observe(record());
    expect(launching.modal.helpers()).toHaveLength(1);
    try {
      setSystemTime(new Date(Date.now() + 61_000));
      await launching.executor.observe(record());
      expect(launching.modal.helpers()).toHaveLength(2);
    } finally { setSystemTime(); }

    const failing = world();
    const old = new Date(Date.now() - 120_000);
    utimesSync(join(failing.modal.store(id, { "complete.json": finished() }), "complete.json"), old, old);
    const stuck = failing.modal.worker();
    failing.modal.terminateFailure = new Error("terminate failed");
    await failing.executor.observe(stuck.run);
    await failing.executor.observe(stuck.run);
    expect(stuck.box.terminated).toHaveLength(1);
    try {
      setSystemTime(new Date(Date.now() + 61_000));
      delete failing.modal.terminateFailure;
      expect(await failing.executor.observe(stuck.run)).toMatchObject({ runtime_id: stuck.box.sandboxId, complete: finished() });
      expect(stuck.box.terminated).toHaveLength(2);
    } finally { setSystemTime(); }
  });

  test("only a fault of the stored record makes a run a run without a record: a fault of the request stays an error", async () => {
    for (const fault of [new SyntaxError("Unexpected token < in JSON at position 0"), new Error("Invalid file descriptor: 7")]) {
      const { modal, executor } = world();
      modal.store(id, { "complete.json": finished() });
      const { run } = modal.worker(id, 0);
      const create = modal.sandboxes.create;
      modal.sandboxes.create = async (app, image, params) => {
        const helper = await create(app, image, params);
        modal.boxes.at(-1)!.filesystem.stat = async () => { throw fault; };
        return helper;
      };
      expect(await notices(async () => { expect(await executor.observe(run).catch(error => error)).toBe(fault); })).toBe("");
      expectReader(modal.helpers()[0]!);
    }
  });

  test("a helper whose stop is not answered is given up after two minutes, and the observation keeps its answer", async () => {
    const { modal, executor } = world();
    modal.store(id, { "complete.json": finished() });
    const { box, run } = modal.worker(id, 0);
    let answer!: () => void;
    const create = modal.sandboxes.create;
    modal.sandboxes.create = async (app, image, params) => {
      const helper = await create(app, image, params), reader = modal.boxes.at(-1)!;
      reader.terminate = async () => { reader.terminated.push({ wait: false }); await new Promise<void>(done => { answer = done; }); return undefined; };
      return helper;
    };
    const contract = await executor.contract();
    let seen: unknown;
    const printed = await notices(async () => {
      const paced = Effect.flatMap(TestTime.TestTime, time => time.pace(contract.observe(run), 120_000));
      seen = await Effect.runPromise(Effect.provide(paced, Layer.merge(TestTime.layer, ProcessConsole)));
    });
    expect(seen).toEqual({ _tag: "Completed", record: finished(), runtimeId: box.sandboxId });
    expect(printed).toBe("Could not stop Modal helper sandbox sb-2; Modal ends it within 30 minutes. The stop request was not answered in 2 minutes.\n");
    expectReader(modal.helpers()[0]!);
    answer();
    await Bun.sleep(1);
  });
});

describe("download", () => {
  const outputs: Files = {
    "complete.json": finished(), "prompt.txt": "not an output",
    "outputs/run.yml": "id: run\n", "outputs/raw/report.md": "# Report\n", "outputs/raw/sessions/a/b.json": '{"deep":true}', "outputs/raw/empty.txt": "",
  };
  const reason = "non-regular file excluded; the original stays in the Modal Volume";
  const byPath = (omitted: RunRecord["omitted"]) => [...omitted].sort((a, b) => a.path < b.path ? -1 : 1);

  test("regular files and nested directories are copied; other entries are recorded as omitted", async () => {
    const { modal, executor } = world();
    const store = modal.store(id, outputs);
    mkdirSync(join(store, "outputs/raw/hollow"));
    symlinkSync("/etc/hostname", join(store, "outputs/raw/outside-link"));
    symlinkSync("sessions", join(store, "outputs/raw/sessions-link"));
    linkSync(join(store, "outputs/raw/report.md"), join(store, "outputs/raw/same-report.md"));
    writeFileSync(join(store, "outputs/raw/tool.sh"), "#!/bin/sh\n");
    chmodSync(join(store, "outputs/raw/tool.sh"), 0o4777);
    chmodSync(join(store, "outputs/raw/sessions"), 0o700);
    expect(Bun.spawnSync(["mkfifo", join(store, "outputs/raw/pipe")]).exitCode).toBe(0);
    modal.commit(id);
    const destination = join(scratch(), "collected");
    const omitted = await executor.download(record({ state: "finished" }), destination);
    expect(byPath(omitted)).toEqual([{ path: "raw/outside-link", reason }, { path: "raw/pipe", reason }, { path: "raw/sessions-link", reason }]);
    expect(listing(destination)).toEqual(["raw/", "raw/empty.txt", "raw/hollow/", "raw/report.md", "raw/same-report.md", "raw/sessions/", "raw/sessions/a/", "raw/sessions/a/b.json", "raw/tool.sh", "run.yml"]);
    for (const path of listing(destination)) expect(lstatSync(join(destination, path)).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(destination, "raw/report.md"), "utf8")).toBe("# Report\n");
    expect(readFileSync(join(destination, "raw/same-report.md"), "utf8")).toBe("# Report\n");
    expect(readFileSync(join(destination, "raw/sessions/a/b.json"), "utf8")).toBe('{"deep":true}');
    expect(readFileSync(join(destination, "raw/empty.txt"), "utf8")).toBe("");
    expect(lstatSync(join(destination, "raw/tool.sh")).mode & 0o7777).toBe(0o644);
    expect(lstatSync(join(destination, "raw/sessions")).mode & 0o7777).toBe(0o755);
    expect(modal.helpers()).toHaveLength(1);
    const helper = modal.helpers()[0]!;
    expectReader(helper);
    expect(helper.execs).toHaveLength(1);
    expect(helper.execs[0]!.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(helper.execs[0]!.slice(3)).toEqual(["sh", "/tmp/ultrafuzz-outputs.tar", "/run-data/outputs"]);
    expect(helper.execOptions).toEqual([{ stdout: "ignore", timeoutMs: 7_200_000 }]);
    expect(helper.options).toMatchObject({ command: ["sleep", "21600"], timeoutMs: 21_600_000, cpu: 0.25, memoryMiB: 256 });
    expect(modal.copies).toEqual(["/tmp/ultrafuzz-outputs.tar.0000", "/tmp/ultrafuzz-outputs.tar.0001"]);
    expect(existsSync(`${destination}.tar.part`)).toBe(false);
    expect(existsSync(`${destination}.tar`)).toBe(false);
  });

  test("the number of requests does not grow with the number of files, and names longer than 100 bytes, with spaces or in other alphabets arrive unchanged", async () => {
    const { modal, executor } = world();
    const files: Files = {};
    for (let index = 0; index < 300; index++) files[`outputs/raw/part-${index % 40}/file-${index}.txt`] = `content ${index}`;
    const long = `raw/${"d".repeat(120)}/${"f".repeat(130)}.txt`, spaced = "raw/two words/na\u00efve \u0444\u0430\u0439\u043b.txt";
    files[`outputs/${long}`] = "long"; files[`outputs/${spaced}`] = "spaced";
    modal.store(id, files);
    const destination = join(scratch(), "collected");
    expect(await executor.download(record({ state: "finished" }), destination)).toEqual([]);
    expect(readFileSync(join(destination, long), "utf8")).toBe("long");
    expect(readFileSync(join(destination, spaced), "utf8")).toBe("spaced");
    expect(listing(destination).filter(path => !path.endsWith("/"))).toHaveLength(302);
    for (let index = 0; index < 300; index++) expect(readFileSync(join(destination, `raw/part-${index % 40}/file-${index}.txt`), "utf8")).toBe(`content ${index}`);
    expect(modal.helpers()[0]!.execs).toHaveLength(1);
    expect(modal.copies).toHaveLength(2);

    const small = modalExecutor({ connect: () => modal.client, packageRoot: packageRoot(), settings: { copyPartSize: "64K" } }), again = join(scratch(), "collected");
    modal.copies.length = 0;
    expect(await small.download(record({ state: "finished" }), again)).toEqual([]);
    expect(modal.copies.length).toBeGreaterThan(3);
    expect(modal.copies.at(-1)).toBe(`/tmp/ultrafuzz-outputs.tar.${String(modal.copies.length - 1).padStart(4, "0")}`);
    for (let index = 0; index < 300; index++) expect(readFileSync(join(again, `raw/part-${index % 40}/file-${index}.txt`), "utf8")).toBe(`content ${index}`);
    expect(readFileSync(join(again, long), "utf8")).toBe("long");
    await expect(modalExecutor({ connect: () => modal.client, packageRoot: packageRoot(), settings: { copyPartSize: "1M; rm -rf /" } }).contract()).rejects.toThrow("Invalid archive part size");
  });

  test("an archive with a name that could leave the destination, an archive that is cut off and a file that is no archive are rejected before anything is written", async () => {
    const good = tarEntry("./raw/report.md", "0", "# Report\n");
    for (const entry of [
      tarEntry("../escape"), tarEntry("/etc/absolute"), tarEntry("./raw/../../escape"), tarEntry("raw/..", "5"), tarEntry("..", "5"),
      tarEntry("./raw/back\\slash/../../../escape"),
    ]) {
      const { modal, executor } = world();
      modal.store(id, outputs);
      modal.archive = Buffer.concat([good, entry, tarEnd]);
      const root = scratch(), destination = join(root, "collected");
      await expect(executor.download(record({ state: "finished" }), destination)).rejects.toThrow("Invalid remote artifact path");
      expect(listing(root)).toEqual(["collected/"]);
      expectReader(modal.helpers()[0]!);
    }
    const odd = world();
    odd.modal.store(id, outputs);
    odd.modal.archive = Buffer.concat([good, tarEntry("line\nbreak", "0", "a"), tarEntry("./raw/workspace/my\\ notes.txt", "0", "b"), tarEntry("./raw/tab\tname", "0", "c"),
      tarEntry("./raw/odd\\dir/", "5"), tarEntry("./raw/odd\\dir/inside.txt", "0", "d"), tarEntry("./raw/transcript\t.jsonl", "0", "{}"), tarEnd]);
    const kept = scratch(), collected = join(kept, "collected");
    const unsupported = "unsupported file name (backslash or control character); the original stays in the Modal Volume";
    expect(byPath(await odd.executor.download(record({ state: "finished" }), collected))).toEqual([
      { path: "line\\nbreak", reason: unsupported }, { path: "raw/odd\\\\dir", reason: unsupported }, { path: "raw/odd\\\\dir/inside.txt", reason: unsupported },
      { path: "raw/tab\\tname", reason: unsupported }, { path: "raw/transcript\\t.jsonl", reason: unsupported }, { path: "raw/workspace/my\\\\ notes.txt", reason: unsupported },
    ]);
    expect(listing(kept)).toEqual(["collected/", "collected/raw/", "collected/raw/report.md"]);
    expect(readFileSync(join(collected, "raw/report.md"), "utf8")).toBe("# Report\n");

    const { modal, executor } = world();
    modal.store(id, outputs);
    modal.archive = Buffer.concat([good, tarEntry("./raw/link", "2", "", "/etc"), tarEntry("./raw/hard", "1", "", "/etc/hostname"), tarEntry("./raw/link/inside.txt", "0", "inside"), tarEnd]);
    const root = scratch(), destination = join(root, "collected");
    expect(byPath(await executor.download(record({ state: "finished" }), destination))).toEqual([{ path: "raw/hard", reason }, { path: "raw/link", reason }]);
    expect(listing(root)).toEqual(["collected/", "collected/raw/", "collected/raw/link/", "collected/raw/link/inside.txt", "collected/raw/report.md"]);
    expect(lstatSync(join(destination, "raw/link")).isDirectory()).toBe(true);

    for (const bytes of [Buffer.concat([good, tarEntry("./raw/cut.txt", "0", "x".repeat(2000)).subarray(0, 900)]), Buffer.alloc(10240), Buffer.from("not an archive")]) {
      const cut = world();
      cut.modal.store(id, outputs);
      cut.modal.archive = bytes;
      const parent = scratch(), target = join(parent, "collected");
      await expect(cut.executor.download(record({ state: "finished" }), target)).rejects.toThrow("TAR_");
      expect(listing(parent)).toEqual(["collected/"]);
    }
  });

  test("a worker that wrote no outputs gives an empty directory, and an outputs entry that is a link is not followed", async () => {
    const { modal, executor } = world();
    modal.store(id, { "run.json": record() });
    const destination = join(scratch(), "collected");
    expect(await executor.download(record({ state: "finished" }), destination)).toEqual([]);
    expect(listing(destination)).toEqual([]);
    expectReader(modal.helpers()[0]!);

    const linked = world();
    symlinkSync("/etc", join(linked.modal.store(id), "outputs"));
    linked.modal.commit(id);
    const target = join(scratch(), "collected");
    expect(await linked.executor.download(record({ state: "finished" }), target)).toEqual([]);
    expect(listing(target)).toEqual([]);
  });

  test("a missing store, a failed pack and a failed copy are errors", async () => {
    const missing = world();
    await expect(missing.executor.download(record({ state: "finished" }), join(scratch(), "collected"))).rejects.toThrow(`Modal Volume ${id} was not found. The outputs of run ${id} cannot be collected.`);
    expect(missing.modal.boxes).toEqual([]);

    const cases: Array<[(modal: FakeModal) => void, string]> = [
      [modal => { modal.exits.set("sh", 2); modal.stderr = "tar: /run-data/outputs: Cannot open: Input/output error\n"; }, "Could not pack the run outputs (exit 2): tar: /run-data/outputs: Cannot open: Input/output error"],
      [modal => { modal.copyFailure = new Error("copy failed"); }, "copy failed"],
      [modal => { modal.copyFailure = new SandboxFilesystemFileTooLargeError("File too large: /tmp/ultrafuzz-outputs.tar.0000"); }, `A part of the outputs archive of run ${id} is too large to copy. The outputs stay in Modal Volume ${id}.`],
    ];
    for (const [arrange, message] of cases) {
      const { modal, executor } = world();
      modal.store(id, outputs);
      arrange(modal);
      const root = scratch(), destination = join(root, "collected");
      const failure = await executor.download(record({ state: "finished" }), destination).catch(error => error) as Error;
      expect(failure.message).toBe(message);
      expect(listing(root)).toEqual(["collected/"]);
      expectReader(modal.helpers()[0]!);
    }
  });

  test("a pack command that failed is not read as a pack that ran out of time, whatever its output says", async () => {
    const { modal, executor } = world();
    modal.store(id, outputs);
    modal.exits.set("sh", 2);
    modal.stderr = "tar: /run-data/outputs/raw: Cannot read: Deadline exceeded\n";
    const root = scratch();
    await expect(executor.download(record({ state: "finished" }), join(root, "collected"))).rejects.toThrow("Could not pack the run outputs (exit 2): tar: /run-data/outputs/raw: Cannot read: Deadline exceeded");
    expect(listing(root)).toEqual(["collected/"]);
  });

  test("a pack or a copy that does not end in its time is an error that names the run and the Volume", async () => {
    const slow = world();
    slow.modal.store(id, outputs);
    slow.modal.waitFailure = new Error("Deadline exceeded while waiting for exec 0123");
    const root = scratch();
    await expect(slow.executor.download(record({ state: "finished" }), join(root, "collected"))).rejects.toThrow(`The outputs of run ${id} were not packed in 120 minutes. They stay in Modal Volume ${id}.`);
    expect(listing(root)).toEqual(["collected/"]);
    expectReader(slow.modal.helpers()[0]!);

    const modal = new FakeModal();
    modal.store(id, outputs);
    let arrive!: () => void;
    modal.copyWait = new Promise(done => { arrive = done; });
    const directory = scratch(), destination = join(directory, "collected"), started = Date.now();
    const failure = await modalExecutor({ connect: () => modal.client, packageRoot: packageRoot(), settings: { fileLookTimeout: Duration.millis(50), copyTimeout: Duration.millis(60) } }).download(record({ state: "finished" }), destination).catch(error => error) as Error;
    expect(failure.message).toBe(`The outputs of run ${id} were not copied in 0 minutes. They stay in Modal Volume ${id}.`);
    expect(Date.now() - started).toBeLessThan(5000);
    expectReader(modal.helpers()[0]!);
    expect(listing(directory)).toEqual(["collected/"]);
    arrive();
    await Bun.sleep(20);
    expect(listing(directory)).toEqual(["collected/"]);
    writeFileSync(`${destination}.tar.0a1b2c3d.part`, "old part");
    writeFileSync(join(directory, ".modal-sandbox-fs-tmp-0011223344556677"), "old copy");
    writeFileSync(join(directory, "run.json"), "{}");
    modal.copyWait = undefined;
    await modalExecutor({ connect: () => modal.client, packageRoot: packageRoot() }).download(record({ state: "finished" }), destination);
    expect(listing(directory).filter(path => !path.startsWith("collected/"))).toEqual(["run.json"]);
  });

  test("each collection has its own part file: a late copy of an earlier collection does not change a later collection", async () => {
    const modal = new FakeModal();
    const store = modal.store(id, outputs);
    let arriveFirst!: () => void;
    modal.copyWait = new Promise(done => { arriveFirst = done; });
    const directory = scratch(), destination = join(directory, "collected");
    await expect(modalExecutor({ connect: () => modal.client, packageRoot: packageRoot(), settings: { fileLookTimeout: Duration.millis(50), copyTimeout: Duration.millis(60) } }).download(record({ state: "finished" }), destination)).rejects.toThrow(`The outputs of run ${id} were not copied in 0 minutes.`);
    writeFileSync(join(store, "outputs/raw/report.md"), "# Second report\n");
    modal.commit(id);
    let arriveSecond!: () => void;
    modal.copyWait = new Promise(done => { arriveSecond = done; });
    const second = modalExecutor({ connect: () => modal.client, packageRoot: packageRoot() }).download(record({ state: "finished" }), destination);
    for (let turn = 0; turn < 400 && modal.copies.length < 2; turn++) await Bun.sleep(5);
    expect(modal.copies).toEqual(["/tmp/ultrafuzz-outputs.tar.0000", "/tmp/ultrafuzz-outputs.tar.0000"]);
    arriveSecond(); arriveFirst();
    expect(await second).toEqual([]);
    expect(readFileSync(join(destination, "raw/report.md"), "utf8")).toBe("# Second report\n");
    await Bun.sleep(20);
    expect(listing(directory).filter(path => !path.startsWith("collected/"))).toEqual([]);
  });
});

describe("cancel", () => {
  test("nothing is done when Modal has no sandbox for the run, or when it has ended, and the result says which", async () => {
    const absent = world();
    expect(await absent.executor.cancel(record())).toBe(false);
    expect(await absent.executor.cancel(record({}, id, { runtime_id: "sb-forgotten" }))).toBe(false);
    expect(absent.modal.lookups).toHaveLength(2);
    expect(absent.modal.boxes).toEqual([]);

    const { modal, executor } = world();
    modal.store(id);
    const { box, run } = modal.worker(id, 0);
    expect(await executor.cancel(run)).toBe(true);
    expect(box.execs).toEqual([]);
    expect(box.terminated).toEqual([]);
    expect(box.detached).toBe(1);
  });

  test("a runtime ID that Modal does not know does not hide a worker that still runs under the name of the run", async () => {
    const { modal, executor } = world();
    modal.store(id);
    const { box } = modal.worker();
    expect(await executor.cancel(record({ state: "running" }, id, { runtime_id: "sb-forgotten" }))).toBe(true);
    expect(modal.lookups).toEqual([{ app: "ultrafuzz", name: id, params: { environment: "main", includeTerminated: true } }]);
    expect(box.execs).toHaveLength(1);
    expect(box.execs[0]![2]).toContain("touch /run-data/cancelled");
    expect(box.detached).toBe(1);
  });

  test("a running worker gets the marker and the signal; the sandbox and the store are kept", async () => {
    const { modal, executor } = world();
    modal.store(id);
    const { box, run } = modal.worker();
    expect(await executor.cancel(run)).toBe(true);
    expect(box.execs).toHaveLength(1);
    expect(box.execs[0]!.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(box.execs[0]).toHaveLength(3);
    expect(box.execs[0]![2]).toContain("touch /run-data/cancelled");
    expect(box.execOptions).toEqual([{ stdout: "ignore", stderr: "ignore", timeoutMs: 60_000 }]);
    expect(box.terminated).toEqual([]);
    expect(box.detached).toBe(1);
    expect(modal.deleted).toEqual([]);
    expect(modal.helpers()).toEqual([]);
  });

  test("the stop script marks the store, signals the worker, later kills a worker that ignores the signal, and never passes a worker.pid that is not a number to kill", async () => {
    const { modal, executor } = world();
    const store = modal.store(id);
    const { box, run } = modal.worker();
    await executor.cancel(run);
    const script = box.execs[0]![2]!.replaceAll("/run-data", store).replace("sleep 300;", "sleep 1;");
    expect(script).not.toContain("/run-data");
    expect(script).toContain("sleep 1; kill -KILL");
    const worker = Bun.spawn(["sh", "-c", `trap 'echo term > "${store}/signal"' TERM; echo ready; while :; do sleep 0.05; done`], { stdout: "pipe", stderr: "ignore" });
    try {
      const reader = worker.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready\n");
      reader.releaseLock();
      writeFileSync(join(store, "worker.pid"), `${worker.pid}\n`);
      expect(Bun.spawnSync(["sh", "-c", script], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
      await worker.exited;
      expect(readFileSync(join(store, "signal"), "utf8")).toBe("term\n");
      expect(worker.signalCode).toBe("SIGKILL");
      expect(existsSync(join(store, "cancelled"))).toBe(true);
    } finally { worker.kill("SIGKILL"); }

    const hostile = modal.store(other);
    writeFileSync(join(hostile, "worker.pid"), "12x4\n");
    expect(Bun.spawnSync(["sh", "-c", box.execs[0]![2]!.replaceAll("/run-data", hostile)], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(1);
    expect(existsSync(join(hostile, "cancelled"))).toBe(true);
  });

  test("a sandbox that ends before the signal is not an error; any other failure is", async () => {
    const { modal, executor } = world();
    modal.store(id);
    const { box, run } = modal.worker();
    box.exec = async () => { box.exit = 0; throw new Error("Sandbox has already finished"); };
    await executor.cancel(run);
    expect(box.detached).toBe(1);

    const failing = world();
    failing.modal.store(id);
    const alive = failing.modal.worker();
    alive.box.exec = async () => { throw new Error("exec failed"); };
    await expect(failing.executor.cancel(alive.run)).rejects.toThrow("exec failed");
    failing.modal.pollFailure = grpc(14, "UNAVAILABLE: connection refused");
    await expect(failing.executor.cancel(alive.run)).rejects.toThrow("UNAVAILABLE");
  });
});

describe("interruption", () => {
  async function launching(executor: ReturnType<typeof world>["executor"], staging: string) {
    const contract = await executor.contract();
    return Effect.runFork(Effect.provide(contract.launch({ record: record(), stagingDirectory: staging, apiKey: key }), ProcessConsole));
  }

  test("an interruption during the worker request waits for the answer of Modal, and nothing of the run is removed", async () => {
    const { modal, executor } = world();
    const create = modal.sandboxes.create;
    let requested!: () => void, answer!: () => void;
    const workerRequested = new Promise<void>(done => { requested = done; }), answered = new Promise<void>(done => { answer = done; });
    modal.sandboxes.create = async (app, image, params) => { if (params.name) { requested(); await answered; } return create(app, image, params); };
    await notices(async () => {
      const fiber = await launching(executor, staged());
      await workerRequested;
      let ended = false;
      const interruption = Effect.runPromise(Fiber.interrupt(fiber)).then(() => { ended = true; });
      await Bun.sleep(50);
      expect(ended).toBe(false);
      expect(modal.workers()).toEqual([]);
      answer();
      await interruption;
      expect(ended).toBe(true);
    });
    expect(modal.workers()).toHaveLength(1);
    expect(modal.secretEntries).toEqual([{ OPENROUTER_API_KEY: key }]);
    expect(modal.deleted).toEqual([]);
    expect(modal.lookups).toEqual([]);
    expect(listing(modal.stores.get(id)!)).toContain("job.json");
  });

  test("an interruption while the helper fills the store stops the helper with a wait, removes the local archive and keeps the store", async () => {
    const { modal, executor } = world(), staging = staged();
    const create = modal.sandboxes.create;
    let started!: () => void;
    const unpacking = new Promise<void>(done => { started = done; });
    modal.sandboxes.create = async (app, image, params) => {
      const helper = await create(app, image, params);
      modal.boxes.at(-1)!.exec = async command => { modal.boxes.at(-1)!.execs.push(command); started(); return { wait: () => new Promise<number>(() => {}), stderr: { readText: async () => "" } }; };
      return helper;
    };
    await notices(async () => {
      const fiber = await launching(executor, staging);
      await unpacking;
      expect(existsSync(`${staging}.tar`)).toBe(true);
      await Effect.runPromise(Fiber.interrupt(fiber));
    });
    expect(modal.helpers()).toHaveLength(1);
    expect(modal.helpers()[0]!.terminated).toEqual([{ wait: true }]);
    expect(modal.helpers()[0]!.detached).toBe(1);
    expect(existsSync(`${staging}.tar`)).toBe(false);
    expect(modal.workers()).toEqual([]);
    expect(modal.secretEntries).toEqual([]);
    expect(modal.lookups).toEqual([]);
    expect(modal.deleted).toEqual([]);
  });

  async function launchingForTheEngine(executor: ReturnType<typeof world>["executor"], staging: string) {
    const contract = await executor.contract();
    const handedBack: Array<string> = [];
    const launch = contract.launch({ record: record(), stagingDirectory: staging, apiKey: key });
    const thenRecorded = Effect.uninterruptible(Effect.tap(launch, sandboxId => Effect.sync(() => handedBack.push(sandboxId))));
    return { fiber: Effect.runFork(Effect.provide(thenRecorded, ProcessConsole)), handedBack };
  }

  test("a caller that allows no interruption, as the engine, gets the sandbox ID of a worker request that was asked to stop", async () => {
    const { modal, executor } = world();
    const create = modal.sandboxes.create;
    let requested!: () => void, answer!: () => void;
    const workerRequested = new Promise<void>(done => { requested = done; }), answered = new Promise<void>(done => { answer = done; });
    modal.sandboxes.create = async (app, image, params) => { if (params.name) { requested(); await answered; } return create(app, image, params); };
    let handedBack: Array<string> = [];
    await notices(async () => {
      const launch = await launchingForTheEngine(executor, staged());
      handedBack = launch.handedBack;
      await workerRequested;
      const interruption = Effect.runPromise(Fiber.interrupt(launch.fiber));
      await Bun.sleep(50);
      expect(handedBack).toEqual([]);
      answer();
      await interruption;
    });
    expect(modal.workers()).toHaveLength(1);
    expect(handedBack).toEqual([modal.workers()[0]!.sandboxId]);
  });

  test("an interruption while the helper fills the store ends the launch also for a caller that allows no interruption", async () => {
    const { modal, executor } = world(), staging = staged();
    const create = modal.sandboxes.create;
    let started!: () => void;
    const unpacking = new Promise<void>(done => { started = done; });
    modal.sandboxes.create = async (app, image, params) => {
      const helper = await create(app, image, params);
      modal.boxes.at(-1)!.exec = async command => { modal.boxes.at(-1)!.execs.push(command); started(); return { wait: () => new Promise<number>(() => {}), stderr: { readText: async () => "" } }; };
      return helper;
    };
    let handedBack: Array<string> = [];
    await notices(async () => {
      const launch = await launchingForTheEngine(executor, staging);
      handedBack = launch.handedBack;
      await unpacking;
      await Effect.runPromise(Fiber.interrupt(launch.fiber));
    });
    expect(handedBack).toEqual([]);
    expect(modal.helpers()[0]!.terminated).toEqual([{ wait: true }]);
    expect(existsSync(`${staging}.tar`)).toBe(false);
    expect(modal.workers()).toEqual([]);
    expect(modal.secretEntries).toEqual([]);
    expect(modal.deleted).toEqual([]);
  });

  test("an interruption during an image build that never ends ends the launch also for a caller that allows no interruption, and no Volume is asked for", async () => {
    const { modal, executor } = world();
    const fromRegistry = modal.images.fromRegistry;
    let started!: () => void;
    const building = new Promise<void>(done => { started = done; });
    const held = (image: Record<string, any>): Record<string, unknown> => ({
      ...image, dockerfileCommands: (more: string[]) => held(image.dockerfileCommands(more)),
      build: async () => { started(); return new Promise(() => {}); },
    });
    modal.images.fromRegistry = tag => held(fromRegistry(tag));
    let handedBack: Array<string> = [];
    await notices(async () => {
      const launch = await launchingForTheEngine(executor, staged());
      handedBack = launch.handedBack;
      await building;
      await Effect.runPromise(Fiber.interrupt(launch.fiber));
    });
    expect(handedBack).toEqual([]);
    expect(modal.volumeRequests).toEqual([]);
    expect(modal.workers()).toEqual([]);
  });

  test("a worker request that Modal refuses after an interruption was requested ends the launch as interrupted: nothing is looked up, and the Volume stays", async () => {
    const { modal, executor } = world();
    const create = modal.sandboxes.create;
    let requested!: () => void, answer!: () => void;
    const workerRequested = new Promise<void>(done => { requested = done; }), answered = new Promise<void>(done => { answer = done; });
    modal.sandboxes.create = async (app, image, params) => { if (params.name) { requested(); await answered; throw new Error("Insufficient capacity to create sandbox."); } return create(app, image, params); };
    let handedBack: Array<string> = [], cause: Cause.Cause<unknown> = Cause.empty;
    await notices(async () => {
      const launch = await launchingForTheEngine(executor, staged());
      handedBack = launch.handedBack;
      await workerRequested;
      const interruption = Effect.runPromise(Fiber.interrupt(launch.fiber));
      await Bun.sleep(50);
      answer();
      await interruption;
      const exit = await Effect.runPromise(Fiber.await(launch.fiber));
      if (Exit.isFailure(exit)) cause = exit.cause;
    });
    expect([Cause.hasInterrupts(cause), Cause.hasFails(cause), Cause.hasDies(cause)]).toEqual([true, false, false]);
    expect(handedBack).toEqual([]);
    expect(modal.lookups).toEqual([]);
    expect(modal.deleted).toEqual([]);
    expect(listing(modal.stores.get(id)!)).toContain("job.json");
    expect(modal.workers()).toEqual([]);
  });
});

describe("recover", () => {
  test("one run is read from its store without a listing, from run.json when it has not finished", async () => {
    const { modal, executor } = world();
    modal.store(id, { "complete.json": finished(), "run.json": record() });
    expect(await executor.recover(settings, id)).toEqual([finished()]);
    expect(modal.listRequests).toEqual([]);
    expectReader(modal.helpers()[0]!);
    expect(modal.volumeRequests).toEqual([{ name: id, params: { environment: "main" } }]);

    const active = world();
    active.modal.store(id, { "run.json": record({ state: "running" }) });
    expect(await active.executor.recover(settings, id)).toEqual([record({ state: "running" })]);

    const absent = world();
    expect(await absent.executor.recover(settings, id)).toEqual([]);
    expect(absent.modal.boxes).toEqual([]);
    for (const foreign of [finished(other), record({}, id, { volume_name: other }), record({ executor: { name: "docker", cpu: 1, memory_mib: 1024, timeout_seconds: 3600, container_name: `ultrafuzz-${id}`, volume_name: id, runtime_id: null } })]) {
      const mismatch = world();
      mismatch.modal.store(id, { "complete.json": foreign });
      expect(await mismatch.executor.recover(settings, id)).toEqual([]);
    }
    await expect(world().executor.recover(settings, "../escape")).rejects.toThrow("Invalid run id");
    await expect(world().executor.recover({ ...settings, modal: undefined })).rejects.toThrow("Executor modal is not configured. Add a [modal] table to ultrafuzz.toml.");
  });

  test("the listing is followed over more than 100 Volumes, and only a Volume that is named like a run is mounted", async () => {
    const { modal, executor } = world();
    const runs = new Map([[4, "20261126-000004-aaaaaaaa"], [150, "20261126-000150-bbbbbbbb"], [229, "20261126-000229-cccccccc"]]);
    for (let index = 0; index < 230; index++) {
      modal.listed.push({ name: runs.get(index) ?? `dataset-${index}`, createdAt: 1_800_000_000 - index * 10, legacy: index === 150 || index === 99 });
    }
    for (const run of runs.values()) modal.store(run, { "complete.json": finished(run) });
    const recovered = await executor.recover(settings);
    expect(recovered.map(run => run.id).sort()).toEqual([...runs.values()]);
    expect(modal.listRequests).toEqual([
      { environmentName: "main", pagination: { maxObjects: 100, createdBefore: 0 } },
      { environmentName: "main", pagination: { maxObjects: 100, createdBefore: 1_800_000_000 - 99 * 10 } },
      { environmentName: "main", pagination: { maxObjects: 100, createdBefore: 1_800_000_000 - 199 * 10 } },
    ]);
    expect(modal.helpers()).toHaveLength(3);
    for (const [index, run] of [...runs.values()].entries()) expectReader(modal.helpers()[index]!, run);
    expect(modal.appRequests).toHaveLength(1);
  });

  test("a listing of exactly one full page ends at the empty page", async () => {
    const { modal, executor } = world();
    for (let index = 0; index < 100; index++) modal.listed.push({ name: `dataset-${index}`, createdAt: 1_800_000_000 - index });
    expect(await executor.recover(settings)).toEqual([]);
    expect(modal.listRequests.map(request => request.pagination.createdBefore)).toEqual([0, 1_800_000_000 - 99]);
    expect(modal.boxes).toEqual([]);
  });

  test("an invalid store is skipped in a listing and fails loudly when it is named", async () => {
    const { modal, executor } = world();
    const [good, garbled, old] = ["20261126-000001-aaaaaaaa", "20261126-000002-bbbbbbbb", "20261126-000003-cccccccc"] as const;
    modal.store(good, { "complete.json": finished(good) });
    modal.store(garbled, { "complete.json": "{not json" });
    modal.store(old, { "run.json": JSON.stringify({ ...record({}, old), schema: "ultrafuzz.run.v1" }) });
    modal.listed.push({ name: garbled, createdAt: 30 }, { name: old, createdAt: 20 }, { name: good, createdAt: 10 }, { name: "20261126-000004-dddddddd", createdAt: 5 });
    let recovered: RunRecord[] = [];
    const printed = await notices(async () => { recovered = await executor.recover(settings); });
    expect(recovered).toEqual([finished(good)]);
    expect(printed).toContain(`Skipped Modal Volume ${garbled}: `);
    expect(printed).toContain(`Skipped Modal Volume ${old}: Invalid v0.2 run record`);
    expect(modal.helpers()).toHaveLength(3);
    for (const helper of modal.helpers()) expect(helper.terminated).toEqual([{ wait: false }]);

    await expect(executor.recover(settings, garbled)).rejects.toThrow();
    await expect(executor.recover(settings, old)).rejects.toThrow("Invalid v0.2 run record");
    modal.unavailable = true;
    await expect(executor.recover(settings)).rejects.toThrow("The Sandbox is unavailable");
  });
});

describe("through the engine", () => {
  test("launch, observe, collect, cancel and recover use Modal calls only", async () => {
    const root = scratch(), home = join(root, "home"), source = join(root, "source");
    mkdirSync(source);
    writeFileSync(join(source, "contract.sol"), "contract Example {}\n");
    for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture"]]) {
      expect(Bun.spawnSync(["git", ...args], { cwd: source, stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
    }
    await initWorkspace(home);
    writeFileSync(join(home, "ultrafuzz.toml"), `[defaults]\nexecutor="modal"\nharness="opencode"\nmodel="provider/example"\naudit_profile="v2/pareto"\n[openrouter]\nkey_env="ULTRAFUZZ_MODAL_UNIT_KEY"\n[modal]\napp="ultrafuzz"\ncpu=2\nmemory_mib=2048\ntimeout_seconds=3600\n[repositories.example]\nurl=${JSON.stringify(source)}\n`);
    process.env.ULTRAFUZZ_MODAL_UNIT_KEY = key;
    const modal = new FakeModal();
    const engine = await createEngine(home, async () => modalExecutor({ connect: () => modal.client, packageRoot: packageRoot() }));

    let run!: RunRecord;
    await notices(async () => { run = await engine.launch({ repository: "example", label: "cloud" }); });
    expect(run).toMatchObject({ state: "running", executor: { name: "modal", app: "ultrafuzz", volume_name: run.id, runtime_id: modal.workers().at(-1)!.sandboxId } });
    const worker = modal.workers().at(-1)!, store = modal.stores.get(run.id)!;
    expect(worker.options).toMatchObject({ name: run.id, cpu: 2, cpuLimit: 2, memoryMiB: 2048, memoryLimitMiB: 2048, timeoutMs: 3_900_000 });
    expect((await engine.status(run.id)).state).toBe("running");
    expect(modal.helpers().every(helper => helper.terminated.length === 1)).toBe(true);

    expect((await engine.cancel(run.id)).end).toBe("cancelled");
    expect(worker.execs).toHaveLength(1);
    expect(worker.terminated).toEqual([]);

    const job = JSON.parse(readFileSync(join(store, "job.json"), "utf8")) as WorkerJob;
    for (const [path, text] of Object.entries({ "outputs/prompt.txt": "Audit.", "outputs/raw/report.md": "# Report\nNo findings.\n", "outputs/raw/transcript.jsonl": '{"text":"work"}\n', "outputs/raw/profile/prompt.mdx": "Audit." })) {
      mkdirSync(dirname(join(store, path)), { recursive: true });
      writeFileSync(join(store, path), text);
    }
    symlinkSync("/etc/hostname", join(store, "outputs/raw/outside-link"));
    writeFileSync(join(store, "complete.json"), JSON.stringify({ ...job.record, state: "finished", status: "succeeded", end: "cancelled", exit_code: 0, finished_at: new Date().toISOString() }));
    modal.commit(run.id);
    worker.exit = 0;
    const done = await engine.status(run.id);
    expect(done).toMatchObject({ state: "finished", status: "succeeded", end: "cancelled", collection: { state: "collected" }, publication: { state: "disabled" } });
    expect(readFileSync(done.collection.report!, "utf8")).toContain("No findings.");
    expect(done.omitted.map(item => item.path)).toContain("raw/outside-link");
    expect(contents(join(home, "runs", run.id))).not.toContain(key);

    rmSync(join(home, "runs", run.id), { recursive: true });
    modal.listed.push({ name: run.id, createdAt: 1_800_000_000 });
    expect((await engine.recover()).map(found => found.id)).toEqual([run.id]);
    expect((await engine.status(run.id)).collection.state).toBe("collected");

    expect(modal.helpers().length).toBeGreaterThanOrEqual(4);
    for (const helper of modal.helpers()) expect(helper.terminated).toHaveLength(1);
    expect(worker.terminated).toEqual([]);
    expect(modal.deleted).toEqual([]);
    expect(modal.secretEntries).toEqual([{ OPENROUTER_API_KEY: key }]);
    expect(JSON.stringify([modal.boxes.map(box => [box.options, box.execs]), modal.log, modal.volumeRequests, modal.builds])).not.toContain(key);
    expect(contents(store)).not.toContain(key);
  });
});

describe("the real SDK", () => {
  function transport(answers: Record<string, (request: any) => unknown>) {
    const calls: Array<{ method: string; request: any }> = [];
    const stub = new Proxy({}, { get: (_target, method: string) => async (request: any) => {
      calls.push({ method, request });
      if (!answers[method]) throw new Error(`The test has no answer for ${method}`);
      return answers[method](request);
    } });
    return { calls, client: new ModalClient({ tokenId: "ak-test", tokenSecret: "as-test", cpClient: stub as never }) };
  }
  const basics = {
    appGetOrCreate: () => ({ appId: "ap-test" }),
    environmentGetOrCreate: () => ({ environmentId: "en-test", metadata: { name: "main", settings: { imageBuilderVersion: "2025.06", webhookSuffix: "" } } }),
    imageGetOrCreate: () => ({ imageId: "im-test", result: { status: 1 } }),
    volumeGetOrCreate: () => ({ volumeId: "vo-test", metadata: { version: 2, name: id } }),
    sandboxCreateV2: () => ({ sandboxId: "sb-test", taskId: "ta-test", tunnels: [] }),
  };
  const notFound = () => { throw new ClientError("/modal.client.ModalClient/Example", Status.NOT_FOUND, "not found"); };

  test("prepare sends the app lookup and one image build with the Dockerfile instructions", async () => {
    const { calls, client } = transport(basics);
    await notices(() => modalExecutor({ connect: () => client, packageRoot: packageRoot() }).prepare(record()));
    expect(calls.map(call => call.method)).toEqual(["appGetOrCreate", "environmentGetOrCreate", "imageGetOrCreate", "imageGetOrCreate"]);
    expect(calls[0]!.request).toMatchObject({ appName: "ultrafuzz", environmentName: "main", objectCreationType: 1 });
    expect(calls[2]!.request).toMatchObject({ appId: "ap-test", builderVersion: "2025.06", forceBuild: false });
    expect(calls[2]!.request.image).toMatchObject({ dockerfileCommands: ["FROM example/base:1"], contextFiles: [], baseImages: [], secretIds: [] });
    expect(calls[3]!.request.image).toMatchObject({
      dockerfileCommands: ["FROM base", "ARG TOOL=1", "RUN install    tool", "WORKDIR /run-data"], contextFiles: [], secretIds: [],
      baseImages: [{ dockerTag: "base", imageId: "im-test" }],
    });
  });

  test("the SDK accepts the sandbox options of a launch, and the key travels only as a secret", async () => {
    const { modal, executor } = world();
    await notices(() => executor.launch(record({}, id, { timeout_seconds: 86_400 }), staged(), key));
    const { calls, client } = transport(basics);
    const app = await client.apps.fromName("ultrafuzz", { environment: "main", createIfMissing: true });
    const volume = await client.volumes.fromName(id, { environment: "main", createIfMissing: true, version: 2 });
    expect(calls.at(-1)!.request).toMatchObject({ deploymentName: id, environmentName: "main", objectCreationType: 1, version: 2 });
    const replay = async (box: FakeSandbox, mount: typeof volume, secrets: Array<Record<string, string>>) => {
      const { app: _app, image: _image, volumes: _volumes, secrets: _secrets, ...options } = box.options;
      const sandbox = await client.sandboxes.create(app, client.images.fromRegistry("example/base:1"), { ...options, volumes: { "/run-data": mount }, secrets: await Promise.all(secrets.map(entries => client.secrets.fromObject(entries))) });
      expect(sandbox.sandboxId).toBe("sb-test");
      return calls.at(-1)!;
    };

    const worker = await replay(modal.workers()[0]!, volume, modal.secretEntries);
    expect(worker.method).toBe("sandboxCreateV2");
    expect(worker.request.appId).toBe("ap-test");
    expect(worker.request.definition).toMatchObject({
      name: id, runtime: "vm", entrypointArgs: WORKER_COMMAND, imageId: "im-test", timeoutSecs: 86_400, secretIds: [],
      resources: { milliCpu: 4000, memoryMb: 8192 },
      volumeMounts: [{ volumeId: "vo-test", mountPath: "/run-data", allowBackgroundCommits: true, readOnly: false }],
    });
    expect(worker.request.definition.idleTimeoutSecs).toBeUndefined();
    expect(worker.request.secretSources).toEqual([{ env: { contents: { OPENROUTER_API_KEY: key } } }]);
    expect(JSON.stringify(worker.request.definition)).not.toContain(key);
    expect(calls.map(call => call.method)).not.toContain("secretGetOrCreate");

    const helper = await replay(modal.helpers()[0]!, volume, []);
    expect(helper.request.definition).toMatchObject({ entrypointArgs: ["sleep", "1800"], timeoutSecs: 1800, resources: { milliCpu: 250, memoryMb: 256 }, volumeMounts: [{ mountPath: "/run-data", readOnly: false }] });
    expect(helper.request.definition.name).toBeUndefined();
    expect(helper.request.secretSources).toEqual([]);
    const reader = await replay(modal.helpers()[0]!, volume.withMountOptions({ readOnly: true }), []);
    expect(reader.request.definition.volumeMounts).toMatchObject([{ volumeId: "vo-test", mountPath: "/run-data", readOnly: true }]);
  });

  test("the exit states of a sandbox arrive as the SDK reports them", async () => {
    const run = record({ state: "running" }, id, { runtime_id: "sb-0123456789" });
    const observe = async (wait: () => unknown) => {
      const { calls, client } = transport({ ...basics, sandboxWaitV2: wait, sandboxGetFromNameV2: notFound, volumeGetOrCreate: notFound });
      let seen!: ObservationAsBefore;
      const printed = await notices(async () => { seen = await modalExecutor({ connect: () => client, packageRoot: packageRoot() }).observe(run); });
      return { calls, seen, printed };
    };
    const running = await observe(() => ({ result: undefined }));
    expect(running.seen).toEqual({ code: null, runtime_id: "sb-0123456789", complete: null });
    expect(running.calls[0]).toEqual({ method: "sandboxWaitV2", request: { sandboxId: "sb-0123456789", timeout: 0 } });
    expect(running.calls.map(call => call.method)).not.toContain("volumeGetOrCreate");
    expect((await observe(() => ({ result: { status: 1, exitcode: 0 } }))).seen).toEqual({ code: 0, runtime_id: "sb-0123456789", complete: null });
    expect((await observe(() => ({ result: { status: 2, exitcode: 3 } }))).seen.code).toBe(3);
    expect((await observe(() => ({ result: { status: 4, exitcode: 0 } }))).seen.code).toBe(124);
    expect((await observe(() => ({ result: { status: 3, exitcode: 0 } }))).seen.code).toBe(137);
    const unknown = await observe(notFound);
    expect(unknown.seen).toEqual({ code: undefined, runtime_id: "sb-0123456789", complete: null });
    expect(unknown.calls.map(call => call.method)).toEqual(["sandboxWaitV2", "sandboxGetFromNameV2", "volumeGetOrCreate"]);
    expect(unknown.calls[1]!.request).toEqual({ sandboxName: id, appName: "ultrafuzz", environmentName: "main", includeTerminated: true });
    expect(unknown.calls[2]!.request).toMatchObject({ deploymentName: id, environmentName: "main", objectCreationType: 0 });
    expect(unknown.printed).toContain("Modal does not know sandbox sb-0123456789");
    await expect(observe(() => { throw new ClientError("/modal.client.ModalClient/SandboxWaitV2", Status.UNAVAILABLE, "connection refused"); })).rejects.toThrow("UNAVAILABLE");
  });

  test("a run without a runtime ID is looked up by name, also among ended sandboxes", async () => {
    const { calls, client } = transport({ ...basics, sandboxGetFromNameV2: notFound, volumeGetOrCreate: notFound });
    const executor = modalExecutor({ connect: () => client, packageRoot: packageRoot() });
    expect(await executor.observe(record())).toEqual({ code: undefined, runtime_id: undefined, complete: null });
    expect(calls[0]).toEqual({ method: "sandboxGetFromNameV2", request: { sandboxName: id, appName: "ultrafuzz", environmentName: "main", includeTerminated: true } });
    await executor.cancel(record());
    expect(calls.map(call => call.method)).toEqual(["sandboxGetFromNameV2", "volumeGetOrCreate", "sandboxGetFromNameV2"]);
  });
});

describe("credentials", () => {
  const message = "Modal credentials were not found. Set MODAL_TOKEN_ID and MODAL_TOKEN_SECRET, or run `modal token new` to write them to ~/.modal.toml. To run on this machine instead, use --executor docker.";

  test("prepare fails with one clear message and without a request when credentials are absent", async () => {
    for (const profile of [{}, { tokenId: "ak-only-half-of-a-token" }, { tokenSecret: "as-only-half-of-a-token" }, { oauthRefreshToken: "refresh-without-client" }]) {
      const { modal, executor } = world();
      modal.profile = profile;
      const failure = await executor.prepare(record()).catch(error => error) as Error;
      expect(failure.message).toBe(message);
      for (const value of Object.values(profile)) expect(failure.message).not.toContain(value);
      expect(modal.appRequests).toEqual([]);
      expect(modal.builds).toEqual([]);
      await expect(executor.observe(record())).rejects.toThrow(message);
      await expect(executor.recover(settings)).rejects.toThrow(message);
      expect(modal.lookups).toEqual([]);
      expect(modal.listRequests).toEqual([]);
    }
  });

  test("a token pair and an OAuth pair both count as credentials", async () => {
    for (const profile of [{ tokenId: "ak-test", tokenSecret: "as-test" }, { oauthRefreshToken: "refresh", oauthClientId: "client" }]) {
      const { modal, executor } = world();
      modal.profile = profile;
      await notices(() => executor.prepare(record()));
      expect(modal.builds).toHaveLength(1);
    }
  });

  test("the check reads the profile of the real client", async () => {
    const executor = modalExecutor({ connect: () => new ModalClient({ tokenId: "", tokenSecret: "" }), packageRoot: packageRoot() });
    await expect(executor.prepare(record())).rejects.toThrow(message);
    const real = new ModalClient({ tokenId: "ak-example", tokenSecret: "as-example" });
    expect(real.profile).toMatchObject({ tokenId: "ak-example", tokenSecret: "as-example" });
  });

  test("a launch without credentials fails before the source is cloned", async () => {
    const home = join(scratch(), "home");
    await initWorkspace(home);
    writeFileSync(join(home, "ultrafuzz.toml"), [
      "[defaults]", 'executor = "modal"', 'harness = "opencode"', 'model = "example/model"', 'audit_profile = "v2/property-specification-collaborative"',
      "[modal]", 'app = "ultrafuzz"', "cpu = 1", "memory_mib = 1024", "timeout_seconds = 3600",
      "[openrouter]", 'key_env = "ULTRAFUZZ_MODAL_UNIT_KEY"',
      "[repositories.target]", 'url = "https://example.invalid/never-cloned"', "",
    ].join("\n"));
    process.env.ULTRAFUZZ_MODAL_UNIT_KEY = key;
    const modal = new FakeModal();
    modal.profile = {};
    const engine = await createEngine(home, async () => modalExecutor({ connect: () => modal.client, packageRoot: packageRoot() }));
    await expect(engine.launch({ repository: "target", label: "baseline" })).rejects.toThrow(message);
    const [run] = await engine.list();
    expect(run).toMatchObject({ state: "finished", status: "failed", end: "error", error: message, collection: { state: "collected", path: null } });
    expect((await readRun(home, run!.id)).source.commit).toBe("");
    expect(existsSync(join(home, "runs", run!.id, "source"))).toBe(false);
    expect(modal.appRequests).toEqual([]);
    expect(contents(join(home, "runs", run!.id))).not.toContain(key);
  });
});

describe("dockerInstructions", () => {
  test("the worker Dockerfile of the repository gives only instructions that Modal builds without a context", () => {
    const text = readFileSync(join(repository, "Dockerfile"), "utf8");
    const { base, commands } = dockerInstructions(text);
    expect(`FROM ${base}`).toBe(text.split("\n").find(line => line.startsWith("FROM "))!.trim());
    expect(base).toMatch(/^\S+:\S+$/);
    expect(commands.length).toBeGreaterThan(0);
    for (const command of commands) {
      expect(command).toMatch(/^(ARG|RUN|ENV|WORKDIR|USER) \S/);
      expect(command).not.toMatch(/[\r\n]/);
      expect(command).not.toMatch(/\\$/);
      expect(command).not.toMatch(/<<-?\s*['"]?\w/);
    }
    expect(commands.filter(command => /^(COPY|CMD|ENTRYPOINT|ADD|FROM)\b/i.test(command))).toEqual([]);
    const instructions = text.replace(/\\\r?\n/g, " ").split(/\r?\n/).map(line => line.trim()).filter(line => /^[A-Z]+\s/.test(line));
    expect(commands).toEqual(instructions.filter(line => !/^(FROM|COPY|CMD|ENTRYPOINT)\s/.test(line)));
    expect(commands.filter(command => command.startsWith("RUN ")).length).toBe(text.match(/^RUN /gm)!.length);
    expect(commands).toContain("WORKDIR /run-data");
  });

  test("the test image of the Modal integration test passes the same check, and its install line gives back the fake command as a script that runs", () => {
    const script = readFileSync(join(repository, "tests/fixtures/modal/opencode"));
    const text = readFileSync(join(repository, "tests/fixtures/modal/Dockerfile"), "utf8").replace("@OPENCODE_BASE64@", script.toString("base64"));
    const { base, commands } = dockerInstructions(text);
    expect(base).toBe("oven/bun:1.4.4-slim");
    for (const command of commands) expect(command).toMatch(/^(RUN|WORKDIR) \S/);
    const install = commands.find(command => command.includes("base64 -d"))!;
    const target = join(scratch(), "opencode");
    const shell = install.slice(4).replaceAll("/usr/local/bin/opencode", target).replace(/&& test .*$/, "");
    expect(Bun.spawnSync(["sh", "-c", shell]).exitCode).toBe(0);
    expect(readFileSync(target).equals(script)).toBe(true);
    expect(lstatSync(target).mode & 0o777).toBe(0o755);
    expect(Bun.spawnSync([target, "--version"]).stdout.toString()).toBe("0.0.0-test\n");
  });

  test("instructions that Modal cannot build from are refused", () => {
    expect(dockerInstructions("# comment\nFROM debian:bookworm-slim\n\nENV A=1\nUSER root\nENTRYPOINT [\"sh\"]\n")).toEqual({ base: "debian:bookworm-slim", commands: ["ENV A=1", "USER root"] });
    expect(() => dockerInstructions("RUN true\n")).toThrow("Worker Dockerfile must start with FROM");
    for (const line of ["ADD https://example.com/file /file", "FROM debian:bookworm-slim AS second", "VOLUME /data", "EXPOSE 80", "echo body of a here-document"]) {
      expect(() => dockerInstructions(`FROM debian:bookworm-slim\nRUN true\n${line}\n`)).toThrow(`Unsupported worker Dockerfile instruction: ${line}`);
    }
  });
});
