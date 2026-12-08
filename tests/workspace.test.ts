import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { Effect, FileSystem, Layer, type PlatformError } from "effect"
import { BundledProfiles, Workspace } from "../src/config"
import { resolveHome, WorkspaceHome } from "../src/home"
import { ProfileCatalog } from "../src/profiles"
import * as it from "./support/effect"
import { listedLastNameFirst } from "./support/listing"
import { bundledProfiles, launchAt, temporaryDirectory, workspaceAt } from "./support/workspace"

const live = it.liveLayer(BunFileSystem.layer)

const base = `[defaults]\nharness = "opencode"\nmodel = "example/model"\naudit_profile = "v2/pareto"\n[openrouter]\nkey_env = "EXAMPLE_KEY"\n`
const docker = `[docker]\ncpu = 2\nmemory_mib = 4096\ntimeout_seconds = 3600\n`
const modal = `[modal]\napp = "ultrafuzz"\ncpu = 2\nmemory_mib = 4096\ntimeout_seconds = 86400\n`
const repository = `[repositories.sample]\nurl = "https://github.com/example/source"\n`
const everyKey = `[defaults]\nexecutor = "modal"\nharness = "codex"\nmodel = "m"\neffort = "high"\naudit_profile = "v2/stateful-fuzzing"\n[docker]\nimage = "example/worker:1"\ntimeout_seconds = 3600\nmemory_mib = 4096\ncpu = 2\n[modal]\nenvironment = "main"\nimage = "registry/worker:2"\ntimeout_seconds = 86400\nmemory_mib = 2048\ncpu = 0.5\napp = "ultrafuzz"\n[openrouter]\nkey_env = "EXAMPLE_KEY"\n[repositories.zeta]\nrevision = "v1.2.3"\nscope = "contracts/"\nresults_repository = "https://github.com/example/results.git"\nurl = "https://github.com/example/zeta"\n[repositories.alpha]\nurl = "https://github.com/example/alpha"\n`

const inDefaults = (line: string): string => base.replace("[defaults]\n", `[defaults]\n${line}\n`)

const dockerDefaults = `"defaults":{"executor":"docker","harness":"opencode","model":"example/model","audit_profile":"v2/pareto"}`
const dockerTable = `"docker":{"cpu":2,"memory_mib":4096,"timeout_seconds":3600}`
const modalTable = `"modal":{"cpu":2,"memory_mib":4096,"timeout_seconds":86400,"app":"ultrafuzz"}`
const key = `"openrouter":{"key_env":"EXAMPLE_KEY"}`
const sevenDays = `"retention":{"days":7}`

const loaded: ReadonlyArray<readonly [toml: string, config: string]> = [
  [base + docker, `{${dockerDefaults},${dockerTable},${key},"repositories":{},${sevenDays}}`],
  [base + modal, `{"defaults":{"executor":"modal","harness":"opencode","model":"example/model","audit_profile":"v2/pareto"},${modalTable},${key},"repositories":{},${sevenDays}}`],
  [inDefaults(`executor = "modal"`) + modal, `{"defaults":{"executor":"modal","harness":"opencode","model":"example/model","audit_profile":"v2/pareto"},${modalTable},${key},"repositories":{},${sevenDays}}`],
  [base + docker + modal, `{${dockerDefaults},${dockerTable},${modalTable},${key},"repositories":{},${sevenDays}}`],
  [
    everyKey,
    `{"defaults":{"executor":"modal","harness":"codex","model":"m","effort":"high","audit_profile":"v2/stateful-fuzzing"},"docker":{"cpu":2,"memory_mib":4096,"timeout_seconds":3600,"image":"example/worker:1"},"modal":{"cpu":0.5,"memory_mib":2048,"timeout_seconds":86400,"image":"registry/worker:2","app":"ultrafuzz","environment":"main"},${key},"repositories":{"zeta":{"url":"https://github.com/example/zeta","results_repository":"example/results","scope":"contracts/","revision":"v1.2.3"},"alpha":{"url":"https://github.com/example/alpha"}},${sevenDays}}`
  ],
  [base + docker + repository + `results_repository = "https://github.com/o/n.git/"\n`, `{${dockerDefaults},${dockerTable},${key},"repositories":{"sample":{"url":"https://github.com/example/source","results_repository":"o/n"}},${sevenDays}}`],
  [base + docker + repository + `results_repository = "https://github.com/o/n/"\n`, `{${dockerDefaults},${dockerTable},${key},"repositories":{"sample":{"url":"https://github.com/example/source","results_repository":"o/n"}},${sevenDays}}`],
  [base + docker + repository + `results_repository = "https://github.com/o/n/.git"\n`, `{${dockerDefaults},${dockerTable},${key},"repositories":{"sample":{"url":"https://github.com/example/source","results_repository":"o/n"}},${sevenDays}}`],
  [base + docker + repository + `results_repository = "o/n/.git"\n`, `{${dockerDefaults},${dockerTable},${key},"repositories":{"sample":{"url":"https://github.com/example/source","results_repository":"o/n"}},${sevenDays}}`],
  [base + docker + repository + `results_repository = "https://github.com/o/n.git//"\n`, `{${dockerDefaults},${dockerTable},${key},"repositories":{"sample":{"url":"https://github.com/example/source","results_repository":"o/n"}},${sevenDays}}`],
  [base + docker + repository + `results_repository = "o/n//"\n`, `{${dockerDefaults},${dockerTable},${key},"repositories":{"sample":{"url":"https://github.com/example/source","results_repository":"o/n"}},${sevenDays}}`],
  [base.replace('audit_profile = "v2/pareto"\n', "") + docker, `{${dockerDefaults},${dockerTable},${key},"repositories":{},${sevenDays}}`],
  [base + docker.replace("cpu = 2", "cpu = 0.5"), `{${dockerDefaults},"docker":{"cpu":0.5,"memory_mib":4096,"timeout_seconds":3600},${key},"repositories":{},${sevenDays}}`],
  [base + docker + `[repositories.constructor]\nurl = "https://github.com/example/source"\n`, `{${dockerDefaults},${dockerTable},${key},"repositories":{"constructor":{"url":"https://github.com/example/source"}},${sevenDays}}`],
  [base.replace('model = "example/model"', 'model = ""') + docker, `{"defaults":{"executor":"docker","harness":"opencode","model":"","audit_profile":"v2/pareto"},${dockerTable},${key},"repositories":{},${sevenDays}}`],
  [base + docker + `image = "example/worker:1"\n`, `{${dockerDefaults},"docker":{"cpu":2,"memory_mib":4096,"timeout_seconds":3600,"image":"example/worker:1"},${key},"repositories":{},${sevenDays}}`],
  [base + docker + `[retention]\ndays = 30\n`, `{${dockerDefaults},${dockerTable},${key},"repositories":{},"retention":{"days":30}}`],
  [base + docker + `[retention]\ndays = 0.5\n`, `{${dockerDefaults},${dockerTable},${key},"repositories":{},"retention":{"days":0.5}}`],
  [`[retention]\ndays = 1\n` + base + docker + repository, `{${dockerDefaults},${dockerTable},${key},"repositories":{"sample":{"url":"https://github.com/example/source"}},"retention":{"days":1}}`],
  [base + docker + `[retention]\n`, `{${dockerDefaults},${dockerTable},${key},"repositories":{},${sevenDays}}`],
  [`[defaults]\nharness = "opencode"\nmodel = "example/model"\n` + docker, `{${dockerDefaults},${dockerTable},"repositories":{},${sevenDays}}`],
  [
    `[defaults]\nharness = "codex"\nmodel = "gpt-example"\n[openai]\nkey_env = "OPENAI_EXAMPLE"\n` + docker,
    `{"defaults":{"executor":"docker","harness":"codex","model":"gpt-example","audit_profile":"v2/pareto"},${dockerTable},"openai":{"key_env":"OPENAI_EXAMPLE"},"repositories":{},${sevenDays}}`
  ],
  [
    `[anthropic]\nkey_env = "_anthropic1"\n[openai]\nkey_env = "OPENAI_EXAMPLE"\n` + inDefaults(`auth = "api-key"`) + docker,
    `{"defaults":{"executor":"docker","harness":"opencode","model":"example/model","audit_profile":"v2/pareto","auth":"api-key"},${dockerTable},${key},"openai":{"key_env":"OPENAI_EXAMPLE"},"anthropic":{"key_env":"_anthropic1"},"repositories":{},${sevenDays}}`
  ],
  [
    inDefaults(`auth = "subscription"`).replace('"opencode"', '"claude-code"') + docker,
    `{"defaults":{"executor":"docker","harness":"claude-code","model":"example/model","audit_profile":"v2/pareto","auth":"subscription"},${dockerTable},${key},"repositories":{},${sevenDays}}`
  ]
]

const audited = (results: { readonly alias: string; readonly written: string }, audit: { readonly alias: string; readonly url: string }): string =>
  `Config repositories.${results.alias}.results_repository is ${results.written}, the audited repository of repositories.${audit.alias} (${audit.url}). Set it to a private repository that no repository in ultrafuzz.toml audits.`

const auditing = (alias: string, url: string): string => `[repositories.${alias}]\nurl = "${url}"\n`

const otherSources = `[openai]\nkey_env = "OPENAI_EXAMPLE"\n[anthropic]\nkey_env = "ANTHROPIC_EXAMPLE"\n`

const noTable = (executor: string): string =>
  `Config has no [${executor}] table, but defaults.executor is "${executor}". Add a [${executor}] table, or set executor under [defaults] to a configured executor.`

const timeoutRange = (executor: string): string => `Config ${executor}.timeout_seconds must be between 3600 and 86400, including continuation and export time.`

const refused: ReadonlyArray<readonly [toml: string, sentence: string]> = [
  [base.replace('"v2/pareto"', '""') + docker, "Config defaults.audit_profile must be a non-empty string."],
  [base.replace('"v2/pareto"', '"  "') + docker, "Config defaults.audit_profile must be a non-empty string."],
  [base.replace('"v2/pareto"', "5") + docker, "Config defaults.audit_profile must be a non-empty string."],
  [base, noTable("docker")],
  [inDefaults(`executor = "docker"`) + modal, noTable("docker")],
  [inDefaults(`executor = "modal"`) + docker, noTable("modal")],
  [inDefaults(`executor = "kubernetes"`) + docker, "Config defaults.executor must be one of docker, modal."],
  [inDefaults("executor = 5") + docker, "Config defaults.executor must be one of docker, modal."],
  [base + docker.replace("3600", "86401"), timeoutRange("docker")],
  [base + docker.replace("3600", "60"), timeoutRange("docker")],
  [base + docker + modal.replace("86400", "120"), timeoutRange("modal")],
  [base + docker.replace("3600", "3600.5"), "Config docker.timeout_seconds must be a positive integer."],
  [base + docker.replace("3600", `"3600"`), "Config docker.timeout_seconds must be a positive integer."],
  [base + docker.replace("3600", "inf"), "Config docker.timeout_seconds must be a positive integer."],
  [base + docker.replace("timeout_seconds = 3600\n", ""), "Config docker.timeout_seconds must be a positive integer."],
  [base + docker.replace("cpu = 2", "cpu = 0"), "Config docker.cpu must be a positive number."],
  [base + docker.replace("cpu = 2", "cpu = -1"), "Config docker.cpu must be a positive number."],
  [base + docker.replace("cpu = 2", `cpu = "2"`), "Config docker.cpu must be a positive number."],
  [base + docker.replace("cpu = 2", "cpu = nan"), "Config docker.cpu must be a positive number."],
  [base + docker.replace("cpu = 2", "cpu = inf"), "Config docker.cpu must be a positive number."],
  [base + docker.replace("cpu = 2\n", ""), "Config docker.cpu must be a positive number."],
  [base + docker.replace("memory_mib = 4096", "memory_mib = 1.5"), "Config docker.memory_mib must be a positive integer."],
  [base + docker.replace("memory_mib = 4096\n", ""), "Config docker.memory_mib must be a positive integer."],
  [base + docker + `app = "not-a-docker-key"\n`, "Unknown config docker field: app"],
  [base + docker + modal.replace(`app = "ultrafuzz"\n`, ""), "Config modal.app must be a non-empty string."],
  [base + docker + modal.replace(`"ultrafuzz"`, `""`), "Config modal.app must be a non-empty string."],
  [base + docker + modal + `environment = ""\n`, "Config modal.environment must be a non-empty string."],
  [base + docker + modal + `environment = 5\n`, "Config modal.environment must be a non-empty string."],
  [base + docker + `image = ""\n`, "Config docker.image must be a non-empty string."],
  [base + docker + `image = 5\n`, "Config docker.image must be a non-empty string."],
  [base + `docker = 5\n`, "Unknown config openrouter field: docker"],
  [base.replace("[defaults]", "docker = [1]\n[defaults]"), "Config docker must be a TOML table."],
  [base + docker + repository + `results_repository = "not a repository"\n`, "Config repositories.sample.results_repository must be a GitHub owner/name."],
  [base + docker + repository + `results_repository = ""\n`, "Config repositories.sample.results_repository must be a non-empty string."],
  [base + docker + repository + `results_repository = 5\n`, "Config repositories.sample.results_repository must be a non-empty string."],
  [
    base + docker + auditing("same", "https://github.com/Example/Same.git") + `results_repository = "example/same"\n`,
    audited({ alias: "same", written: "example/same" }, { alias: "same", url: "https://github.com/Example/Same.git" })
  ],
  [
    base + docker + auditing("first", "example/first") + `results_repository = "https://github.com/Example/Second.git/"\n` + auditing("second", "git@github.com:example/second.git"),
    audited({ alias: "first", written: "https://github.com/Example/Second.git/" }, { alias: "second", url: "git@github.com:example/second.git" })
  ],
  [
    base + docker + auditing("first", "example/first") + auditing("second", "example/second") + `results_repository = "example/first"\n`,
    audited({ alias: "second", written: "example/first" }, { alias: "first", url: "example/first" })
  ],
  [
    base + docker + auditing("first", "example/first") + `results_repository = "example/same"\n` + auditing("second", "ssh://git@github.com/example/same") + auditing("third", "example/same"),
    audited({ alias: "first", written: "example/same" }, { alias: "second", url: "ssh://git@github.com/example/same" })
  ],
  [base + docker + `[extra]\nvalue = 1\n`, "Unknown config root field: extra"],
  [`first = 1\nsecond = 2\n` + base + docker, "Unknown config root field: first, second"],
  [inDefaults(`modle = "example/other"`) + docker, "Unknown config defaults field: modle"],
  [base + `timeout = 5\n` + docker, "Unknown config openrouter field: timeout"],
  [base + docker + repository + `branch = "main"\n`, "Unknown config repositories.sample field: branch"],
  [base + docker + repository + `branch = "main"\ntag = "x"\n`, "Unknown config repositories.sample field: branch, tag"],
  [base + docker + `[repositories."bad alias"]\nurl = "https://github.com/example/source"\n`, "Invalid repository alias: bad alias"],
  [base + docker + `[repositories."-option"]\nurl = "https://github.com/example/source"\n`, "Invalid repository alias: -option"],
  [base + docker + `[repositories.__proto__]\nurl = "https://github.com/example/source"\n`, "Invalid repository alias: __proto__"],
  [base.replace('"EXAMPLE_KEY"', '"EXAMPLE KEY"') + docker, "Config openrouter.key_env must name an environment variable."],
  [base.replace('"EXAMPLE_KEY"', '"1KEY"') + docker, "Config openrouter.key_env must name an environment variable."],
  [base.replace('"EXAMPLE_KEY"', '""') + docker, "Config openrouter.key_env must be a non-empty string."],
  [base.replace('"EXAMPLE_KEY"', "5") + docker, "Config openrouter.key_env must be a non-empty string."],
  [base.replace('key_env = "EXAMPLE_KEY"\n', "") + docker, "Config openrouter.key_env must be a non-empty string."],
  [base.replace('harness = "opencode"', 'harness = "cursor"') + docker, "Config defaults.harness must be one of claude-code, opencode, codex."],
  [base.replace('harness = "opencode"\n', "") + docker, "Config defaults.harness must be one of claude-code, opencode, codex."],
  [base.replace('harness = "opencode"', "harness = 5") + docker, "Config defaults.harness must be one of claude-code, opencode, codex."],
  [base.replace('model = "example/model"', "model = 5") + docker, "Config defaults.model must be a string."],
  [base.replace('model = "example/model"\n', "") + docker, "Config defaults.model must be a string."],
  [inDefaults(`effort = ""`) + docker, "Config defaults.effort must be a non-empty string."],
  [inDefaults("effort = 5") + docker, "Config defaults.effort must be a non-empty string."],
  [base + docker + `[repositories.sample]\nscope = "src/"\n`, "Config repositories.sample.url must be a non-empty string."],
  [base + docker + `[repositories.sample]\nurl = ""\n`, "Config repositories.sample.url must be a non-empty string."],
  [base + docker + repository + `scope = ""\n`, "Config repositories.sample.scope must be a non-empty string."],
  [base + docker + repository + `revision = 5\n`, "Config repositories.sample.revision must be a non-empty string."],
  [base + docker + `[retention]\ndays = 0\n`, "Config retention.days must be a positive number."],
  [base + docker + `[retention]\ndays = -1\n`, "Config retention.days must be a positive number."],
  [base + docker + `[retention]\ndays = "7"\n`, "Config retention.days must be a positive number."],
  [base + docker + `[retention]\ndays = inf\n`, "Config retention.days must be a positive number."],
  [base + docker + `[retention]\ndays = nan\n`, "Config retention.days must be a positive number."],
  [base + docker + `[retention]\ndays = 7\nx = 1\n`, "Unknown config retention field: x"],
  [base + docker + `[retention]\nenabled = true\nhours = 1\n`, "Unknown config retention field: enabled, hours"],
  [`retention = 7\n` + base + docker, "Config retention must be a TOML table."],
  [base + docker + `[repositories]\nsample = 5\n`, "Config repositories.sample must be a TOML table."],
  [`repositories = 5\n` + base + docker, "Config repositories must be a TOML table."],
  [docker + `[openrouter]\nkey_env = "EXAMPLE_KEY"\n`, "Config defaults must be a TOML table."],
  [`defaults = 1\n` + docker, "Config defaults must be a TOML table."],
  ["", "Config defaults must be a TOML table."],
  [`openrouter = 1\n[defaults]\nharness = "opencode"\nmodel = "example/model"\n` + docker, "Config openrouter must be a TOML table."],
  [`openai = 1\n` + base + docker, "Config openai must be a TOML table."],
  [`anthropic = "ANTHROPIC_API_KEY"\n` + base + docker, "Config anthropic must be a TOML table."],
  [otherSources.replace('"OPENAI_EXAMPLE"', '"OPENAI EXAMPLE"') + base + docker, "Config openai.key_env must name an environment variable."],
  [otherSources.replace('"OPENAI_EXAMPLE"', '"1KEY"') + base + docker, "Config openai.key_env must name an environment variable."],
  [otherSources.replace('"OPENAI_EXAMPLE"', '"sk-proj-abcdefghijklmnopqrstuvwxyz0123456789"') + base + docker, "Config openai.key_env must name an environment variable."],
  [otherSources.replace('"OPENAI_EXAMPLE"', '""') + base + docker, "Config openai.key_env must be a non-empty string."],
  [otherSources.replace('"OPENAI_EXAMPLE"', "5") + base + docker, "Config openai.key_env must be a non-empty string."],
  [otherSources.replace('key_env = "OPENAI_EXAMPLE"\n', "") + base + docker, "Config openai.key_env must be a non-empty string."],
  [otherSources.replace('"ANTHROPIC_EXAMPLE"', '"ANTHROPIC-EXAMPLE"') + base + docker, "Config anthropic.key_env must name an environment variable."],
  [otherSources.replace('"ANTHROPIC_EXAMPLE"', '"sk-ant-api03-abcdefghijklmnopqrstuvwxyz"') + base + docker, "Config anthropic.key_env must name an environment variable."],
  [otherSources.replace('"ANTHROPIC_EXAMPLE"', '" "') + base + docker, "Config anthropic.key_env must be a non-empty string."],
  [otherSources.replace('key_env = "ANTHROPIC_EXAMPLE"\n', "") + base + docker, "Config anthropic.key_env must be a non-empty string."],
  [base.replace('"EXAMPLE_KEY"', '"sk-or-v1-0123456789abcdef0123456789abcdef"') + docker, "Config openrouter.key_env must name an environment variable."],
  [otherSources.replace("[anthropic]\n", `[anthropic]\napi_key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz"\n`) + base + docker, "Unknown config anthropic field: api_key"],
  [otherSources.replace("[openai]\n", `[openai]\nkey = "sk-proj-abcdefghijklmnopqrstuvwxyz"\nauth_json = "~/.codex/auth.json"\n`) + base + docker, "Unknown config openai field: key, auth_json"],
  [inDefaults(`provider = "openai"`) + docker, "Unknown config defaults field: provider"],
  [inDefaults(`auth = "oauth"`) + docker, "Config defaults.auth must be one of api-key, subscription."],
  [inDefaults("auth = true") + docker, "Config defaults.auth must be one of api-key, subscription."],
  [inDefaults(`auth = ""`) + docker, "Config defaults.auth must be one of api-key, subscription."],
  [base + docker + `this is not toml\n`, "Invalid TOML document: illegal character in key\n\n10:  timeout_seconds = 3600\n11:  this is not toml\n          ^\n"],
  [base + docker + docker, "Invalid TOML document: trying to redefine an already defined table or value\n\n10:  timeout_seconds = 3600\n11:  [docker]\n      ^\n12:  cpu = 2\n"]
]

const configured = Effect.fn("configured")(function*(toml: string) {
  const fs = yield* FileSystem.FileSystem
  const home = yield* temporaryDirectory
  yield* fs.makeDirectory(join(home, "prompts"))
  yield* fs.writeFileString(join(home, "ultrafuzz.toml"), toml)
  return home
})

const loadedFrom = Effect.fn("loadedFrom")(function*(toml: string) {
  const workspace = yield* workspaceAt(yield* configured(toml))
  return yield* workspace.loadConfig
})

const mode = Effect.fn("mode")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return ((yield* fs.stat(path)).mode & 0o777).toString(8)
})

const tree: (root: string) => Effect.Effect<ReadonlyArray<string>, PlatformError.PlatformError, FileSystem.FileSystem> = Effect.fn("tree")(
  function*(root: string) {
    const fs = yield* FileSystem.FileSystem
    const found: Array<string> = []
    for (const name of (yield* fs.readDirectory(root)).sort()) {
      const path = join(root, name)
      const info = yield* fs.stat(path)
      found.push(`${name} ${info.type} ${(info.mode & 0o777).toString(8)}`)
      if (info.type === "Directory") found.push(...(yield* tree(path)).map((entry) => `${name}/${entry}`))
    }
    return found
  }
)

live("a configuration file loads to its frozen value, with its keys in the frozen order", () =>
  Effect.gen(function*() {
    for (const [toml, config] of loaded) {
      expect([toml, JSON.stringify(yield* loadedFrom(toml))]).toEqual([toml, config])
    }
  }))

live("a configuration file with one fault is refused with its frozen sentence", () =>
  Effect.gen(function*() {
    for (const [toml, sentence] of refused) {
      expect([toml, (yield* Effect.flip(loadedFrom(toml))).message]).toEqual([toml, sentence])
    }
  }))

const spellingsOfOneRepository: ReadonlyArray<readonly [url: string, results: string, printed?: string]> = [
  ["example/same", "example/same"],
  ["Example/Same", "example/same"],
  ["example/same.git", "example/same"],
  ["example/same.GIT", "example/same"],
  ["https://github.com/example/same.Git", "example/same"],
  ["https://github.com./example/same", "example/same"],
  ["git@github.com.:example/same.git", "example/same"],
  ["https://github.com//example/same", "example/same"],
  ["https://github.com/example/same", "Example/SAME"],
  ["https://github.com/example/same/", "example/same"],
  ["https://github.com/example/same.git", "example/same"],
  ["https://github.com/example/same.git/", "example/same"],
  ["https://GitHub.com/EXAMPLE/same", "example/same"],
  ["https://www.github.com/example/same", "example/same"],
  ["https://github.com:443/example/same", "example/same"],
  ["http://github.com/example/same", "example/same"],
  ["ssh://git@github.com/example/same", "example/same"],
  ["ssh://git@github.com/example/same.git", "https://github.com/example/same"],
  ["ssh://git@ssh.github.com:443/example/same.git/", "example/same"],
  ["git@github.com:example/same", "example/same"],
  ["git@github.com:Example/Same.git", "https://github.com/example/same.git/"],
  ["git@GitHub.com:example/same.git/", "example/same"],
  ["git@ssh.github.com:example/same.git", "example/same"],
  ["example/same", "https://github.com/example/same/.git"],
  ["https://github.com/example/same//", "example/same.git//"],
  ["https://someone:a-token-of-the-test@github.com/example/same", "example/same", "https://github.com/example/same"],
  ["https://a-token-of-the-test@github.com/example/same.git", "example/same", "https://github.com/example/same.git"],
  ["ssh://someone@github.com/example/same", "example/same", "ssh://github.com/example/same"],
  [" https://someone:a-token-of-the-test@github.com/example/same", "example/same", "https://github.com/example/same"],
  ["\\thttps://someone:a-token-of-the-test@github.com/example/same", "example/same", "https://github.com/example/same"],
  ["https:/someone:a-token-of-the-test@github.com/example/same", "example/same", "https://github.com/example/same"],
  ["https:///someone:a-token-of-the-test@github.com/example/same.git", "example/same", "https://github.com/example/same.git"],
  ["https://someone@else:a-token-of-the-test@github.com/example/same", "example/same", "https://github.com/example/same"],
  ["https://git@someone:a-token-of-the-test@github.com/example/same", "example/same", "https://github.com/example/same"],
  ["ssh://git@someone:a-token-of-the-test@github.com/example/same", "example/same", "ssh://github.com/example/same"],
  ["ssh://git:a-token-of-the-test@github.com/example/same", "example/same", "ssh://github.com/example/same"],
  ["a-token-of-the-test@github.com:example/same.git", "example/same", "github.com:example/same.git"]
]

live("a results repository that is an audited repository is refused in every spelling of a GitHub address, and the sentence shows no user information but git", () =>
  Effect.gen(function*() {
    for (const [url, results, printed] of spellingsOfOneRepository) {
      const toml = base + docker + auditing("same", url) + `results_repository = "${results}"\n`
      expect([url, (yield* Effect.flip(loadedFrom(toml))).message]).toEqual([url, audited({ alias: "same", written: results }, { alias: "same", url: printed ?? url })])
    }
  }))

const addressesOfAnotherRepository: ReadonlyArray<string> = [
  "example/same-source",
  "other/same",
  "https://github.com/example/same-source.git",
  "https://github.com/example/same/tree/main",
  "https://gitlab.com/example/same",
  "git://github.com/example/same",
  "https://github.com.example.org/example/same",
  "git@gitlab.com:example/same.git",
  "ssh://git@example.org/example/same",
  "file:///example/same",
  "file://github.com/example/same",
  "/example/same",
  "./example/same",
  "../example/same"
]

live("a results repository with the owner and the name of a local path, of a file address or of an address on another host is no audited repository", () =>
  Effect.gen(function*() {
    for (const url of addressesOfAnotherRepository) {
      const config = yield* loadedFrom(base + docker + auditing("same", url) + `results_repository = "example/same"\n`)
      expect([url, config.repositories["same"]]).toEqual([url, { url, results_repository: "example/same" }])
    }
  }))

const MARK = "\uFEFF"

live("a byte order mark at the start of the configuration file reaches the TOML parser: one mark loads, two are refused, and a syntax error shows the mark", () =>
  Effect.gen(function*() {
    expect(JSON.stringify(yield* loadedFrom(MARK + base + docker))).toBe(`{${dockerDefaults},${dockerTable},${key},"repositories":{},${sevenDays}}`)
    expect((yield* Effect.flip(loadedFrom(MARK + MARK + base + docker))).message).toBe(
      `Invalid TOML document: illegal character in key\n\n1:  ${MARK}${MARK}[defaults]\n     ^\n2:  harness = "opencode"\n`
    )
    expect((yield* Effect.flip(loadedFrom(`${MARK}version = = 1\n${base}${docker}`))).message).toBe(
      `Invalid TOML document: invalid value\n\n1:  ${MARK}version = = 1\n               ^\n2:  [defaults]\n`
    )
  }))

live("a repository alias with the name of an object method is an unknown repository unless the file has it", () =>
  Effect.gen(function*() {
    const config = yield* loadedFrom(base + docker + repository)
    const inherited = ["constructor", "toString", "hasOwnProperty", "valueOf", "__proto__"]
    expect(inherited.map((alias) => config.repositories[alias])).toEqual([undefined, undefined, undefined, undefined, undefined])
    const named = yield* loadedFrom(base + docker + `[repositories.constructor]\nurl = "https://github.com/example/source"\n`)
    expect(named.repositories["constructor"]).toEqual({ url: "https://github.com/example/source" })
    expect(named.repositories["toString"]).toBeUndefined()
  }))

live("a launch for an alias with the name of an object method is refused as an unknown repository", () =>
  Effect.gen(function*() {
    const home = yield* configured(base + docker + repository)
    for (const alias of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
      const refusal = yield* Effect.flip(launchAt(home, { repository: alias, label: "alias" }))
      expect(refusal.message).toBe(`Unknown repository ${alias}; add it to ultrafuzz.toml.`)
    }
  }))

live("init makes the workspace open to the owner only and its configuration readable by the owner only", () =>
  Effect.gen(function*() {
    const home = join(yield* temporaryDirectory, "home")
    const workspace = yield* workspaceAt(home)
    yield* workspace.init
    expect(yield* mode(home)).toBe("700")
    expect(yield* mode(join(home, "runs"))).toBe("700")
    expect(yield* mode(join(home, "prompts"))).toBe("700")
    expect(yield* mode(join(home, "ultrafuzz.toml"))).toBe("600")
  }))

live("init keeps the mode of a workspace directory that exists", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = join(yield* temporaryDirectory, "home")
    yield* fs.makeDirectory(home)
    yield* fs.chmod(home, 0o755)
    const workspace = yield* workspaceAt(home)
    yield* workspace.init
    expect(yield* mode(home)).toBe("755")
  }))

live("the configuration template is its frozen text", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = join(yield* temporaryDirectory, "home")
    const workspace = yield* workspaceAt(home)
    yield* workspace.init
    const template = yield* fs.readFile(join(home, "ultrafuzz.toml"))
    expect(template.length).toBe(3047)
    expect(createHash("sha256").update(template).digest("hex")).toBe("b226194ec4ad67de1c740703fdbe0b482923b2cc7014970426a20b5a83d6a16f")
  }))

live("init installs each bundled profile file and directory with the name, the type and the mode that it has in the package", () =>
  Effect.gen(function*() {
    const home = join(yield* temporaryDirectory, "home")
    const workspace = yield* workspaceAt(home)
    yield* workspace.init
    const installed = yield* tree(join(home, "prompts"))
    expect(installed.length).toBeGreaterThan(50)
    expect(installed).toEqual(yield* tree(bundledProfiles))
  }))

live("a profile catalog that is a symbolic link is refused", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const elsewhere = yield* temporaryDirectory
    yield* fs.writeFileString(join(home, "ultrafuzz.toml"), base + docker)
    yield* fs.symlink(elsewhere, join(home, "prompts"))
    const workspace = yield* workspaceAt(home)
    expect((yield* Effect.flip(workspace.loadConfig)).message).toBe(`Profile catalog is not a directory: ${join(home, "prompts")}`)
  }))

live("two inits of one workspace at the same time both succeed", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = join(yield* temporaryDirectory, "home")
    const workspace = yield* workspaceAt(home)
    yield* Effect.all([workspace.init, workspace.init, workspace.init], { concurrency: 3 })
    expect(yield* tree(join(home, "prompts"))).toEqual(yield* tree(bundledProfiles))
    expect((yield* fs.readFile(join(home, "ultrafuzz.toml"))).length).toBe(3047)
  }))

const initFrom = Effect.fn("initFrom")(function*(bundle: string, home: string) {
  const fs = yield* FileSystem.FileSystem
  const layer = Layer.fresh(Layer.provide(Workspace.layer, Layer.mergeAll(Layer.succeed(FileSystem.FileSystem, fs), WorkspaceHome.at(home), Layer.succeed(BundledProfiles, bundle))))
  yield* Effect.provide(Workspace.use((workspace) => workspace.init), layer)
})

live("a later init adds what the package has new, also inside a profile that the user edited, and keeps every file that exists", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const bundle = join(yield* temporaryDirectory, "profiles")
    const home = join(yield* temporaryDirectory, "home")
    yield* fs.makeDirectory(join(bundle, "one", "skills"), { recursive: true })
    yield* fs.writeFileString(join(bundle, "one", "prompt.mdx"), "First prompt.")
    yield* fs.writeFileString(join(bundle, "one", "skills", "guide.md"), "First guide.")
    yield* initFrom(bundle, home)
    yield* fs.writeFileString(join(home, "prompts", "one", "prompt.mdx"), "Edited by the user.")
    yield* fs.writeFileString(join(home, "prompts", "one", "notes.md"), "Added by the user.")
    yield* fs.writeFileString(join(bundle, "one", "prompt.mdx"), "Second prompt.")
    yield* fs.writeFileString(join(bundle, "one", "skills", "new.md"), "New in the package.")
    yield* fs.makeDirectory(join(bundle, "two"))
    yield* fs.writeFileString(join(bundle, "two", "prompt.mdx"), "Another profile.")
    yield* initFrom(bundle, home)
    const read = (path: string) => fs.readFileString(join(home, "prompts", path))
    expect(yield* read("one/prompt.mdx")).toBe("Edited by the user.")
    expect(yield* read("one/notes.md")).toBe("Added by the user.")
    expect(yield* read("one/skills/guide.md")).toBe("First guide.")
    expect(yield* read("one/skills/new.md")).toBe("New in the package.")
    expect(yield* read("two/prompt.mdx")).toBe("Another profile.")
  }))

live("init gives a new directory and a new file the mode of the package, keeps the mode of a directory that exists, and copies a link with its full target", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const bundle = join(yield* temporaryDirectory, "profiles")
    const home = join(yield* temporaryDirectory, "home")
    yield* fs.makeDirectory(join(bundle, "one", "scripts"), { recursive: true })
    yield* fs.makeDirectory(join(bundle, "two"))
    yield* fs.writeFileString(join(bundle, "one", "scripts", "run.sh"), "#!/bin/sh\n")
    yield* fs.writeFileString(join(bundle, "one", "private.md"), "Private.")
    yield* fs.symlink("scripts/run.sh", join(bundle, "one", "link"))
    yield* fs.chmod(join(bundle, "one", "scripts", "run.sh"), 0o775)
    yield* fs.chmod(join(bundle, "one", "private.md"), 0o600)
    yield* fs.chmod(join(bundle, "one", "scripts"), 0o750)
    yield* fs.chmod(join(bundle, "one"), 0o775)
    yield* fs.chmod(join(bundle, "two"), 0o775)
    yield* fs.makeDirectory(join(home, "prompts", "two"), { recursive: true })
    yield* fs.chmod(join(home, "prompts", "two"), 0o711)
    yield* initFrom(bundle, home)
    const modes = yield* Effect.forEach(["one", "one/scripts", "one/scripts/run.sh", "one/private.md", "two"], (path) => mode(join(home, "prompts", path)), { concurrency: 1 })
    expect(modes).toEqual(["775", "750", "775", "600", "711"])
    expect(yield* fs.readLink(join(home, "prompts", "one", "link"))).toBe(join(bundle, "one", "scripts", "run.sh"))
  }))

const bundleOfOneProfile = Effect.fn("bundleOfOneProfile")(function*() {
  const fs = yield* FileSystem.FileSystem
  const bundle = join(yield* temporaryDirectory, "profiles")
  yield* fs.makeDirectory(join(bundle, "one", "skills"), { recursive: true })
  yield* fs.writeFileString(join(bundle, "one", "prompt.mdx"), "Bundled prompt.")
  yield* fs.writeFileString(join(bundle, "one", "skills", "guide.md"), "Bundled guide.")
  return bundle
})

const directoryInTheWay = (bundled: string, installed: string) =>
  `Cannot overwrite non-directory with directory: cp returned EISDIR (cannot overwrite non-directory ${installed} with directory ${bundled}) ${installed}`

const refusalOfInit = Effect.fn("refusalOfInit")(function*(bundle: string, home: string) {
  const refusal = yield* Effect.flip(initFrom(bundle, home))
  if (refusal._tag !== "ConfigError") return yield* refusal
  return refusal.message
})

live("init refuses a profile catalog that is a link to a directory and installs nothing through the link", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const bundle = yield* bundleOfOneProfile()
    const home = yield* temporaryDirectory
    const outside = yield* temporaryDirectory
    yield* fs.symlink(outside, join(home, "prompts"))
    expect(yield* refusalOfInit(bundle, home)).toBe(directoryInTheWay(bundle, join(home, "prompts")))
    expect(yield* fs.readDirectory(outside)).toEqual([])
    expect(yield* fs.exists(join(home, "ultrafuzz.toml"))).toBe(false)
  }))

live("init refuses a link at the place of a bundled directory and installs nothing through the link", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const bundle = yield* bundleOfOneProfile()
    const home = yield* temporaryDirectory
    const outside = yield* temporaryDirectory
    yield* fs.makeDirectory(join(home, "prompts"))
    yield* fs.symlink(outside, join(home, "prompts", "one"))
    expect(yield* refusalOfInit(bundle, home)).toBe(directoryInTheWay(join(bundle, "one"), join(home, "prompts", "one")))
    expect(yield* fs.readDirectory(outside)).toEqual([])
    yield* fs.remove(join(home, "prompts", "one"))
    yield* fs.symlink(join(outside, "nothing"), join(home, "prompts", "one"))
    expect(yield* refusalOfInit(bundle, home)).toBe(directoryInTheWay(join(bundle, "one"), join(home, "prompts", "one")))
    expect(yield* fs.readDirectory(outside)).toEqual([])
  }))

live("init refuses a file at the place of a bundled directory", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const bundle = yield* bundleOfOneProfile()
    const home = yield* temporaryDirectory
    yield* fs.makeDirectory(join(home, "prompts"))
    yield* fs.writeFileString(join(home, "prompts", "one"), "A file of the user.")
    expect(yield* refusalOfInit(bundle, home)).toBe(directoryInTheWay(join(bundle, "one"), join(home, "prompts", "one")))
    expect(yield* fs.readFileString(join(home, "prompts", "one"))).toBe("A file of the user.")
  }))

live("init refuses a directory at the place of a bundled file", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const bundle = yield* bundleOfOneProfile()
    const home = yield* temporaryDirectory
    const bundled = join(bundle, "one", "prompt.mdx")
    const installed = join(home, "prompts", "one", "prompt.mdx")
    yield* fs.makeDirectory(installed, { recursive: true })
    expect(yield* refusalOfInit(bundle, home)).toBe(
      `Cannot overwrite directory with non-directory: cp returned ENOTDIR (cannot overwrite directory ${installed} with non-directory ${bundled}) ${installed}`
    )
    expect(yield* fs.readDirectory(installed)).toEqual([])
  }))

live("of two bundled entries that init must refuse, the refusal names the one whose name is first, not the one that the file system lists first", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const bundle = yield* bundleOfOneProfile()
    const home = yield* temporaryDirectory
    yield* fs.makeDirectory(join(bundle, "two"))
    yield* fs.makeDirectory(join(home, "prompts"))
    for (const name of ["one", "two"]) yield* fs.writeFileString(join(home, "prompts", name), "A file of the user.")
    const refused = Effect.provide(refusalOfInit(bundle, home), listedLastNameFirst)
    expect(yield* refused).toBe(directoryInTheWay(join(bundle, "one"), join(home, "prompts", "one")))
  }))

live("init keeps a link at the place of a bundled file and writes nothing through it, also when its target does not exist", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const bundle = yield* bundleOfOneProfile()
    const home = yield* temporaryDirectory
    const outside = yield* temporaryDirectory
    yield* fs.makeDirectory(join(home, "prompts", "one", "skills"), { recursive: true })
    yield* fs.writeFileString(join(outside, "kept.md"), "Outside the workspace.")
    yield* fs.symlink(join(outside, "nothing.md"), join(home, "prompts", "one", "prompt.mdx"))
    yield* fs.symlink(join(outside, "kept.md"), join(home, "prompts", "one", "skills", "guide.md"))
    yield* initFrom(bundle, home)
    expect(yield* fs.readLink(join(home, "prompts", "one", "prompt.mdx"))).toBe(join(outside, "nothing.md"))
    expect(yield* fs.readLink(join(home, "prompts", "one", "skills", "guide.md"))).toBe(join(outside, "kept.md"))
    expect(yield* fs.readDirectory(outside)).toEqual(["kept.md"])
    expect(yield* fs.readFileString(join(outside, "kept.md"))).toBe("Outside the workspace.")
  }))

const openrouter = `[openrouter]\nkey_env = "EXAMPLE_KEY"\n`
const defaults = base.replace(openrouter, "")
const badHarness = base.replace('"opencode"', '"cursor"')
const badKey = base.replace('"EXAMPLE_KEY"', '"1KEY"')
const badModel = base.replace('"example/model"', "5")
const firstRepository = `[repositories.zeta]\nurl = "https://github.com/example/zeta"\n`
const secondRepository = `[repositories.alpha]\nurl = "https://github.com/example/alpha"\n`

const ownResults = `results_repository = "Example/Zeta"\n`
const zetaAuditsItsResults = audited({ alias: "zeta", written: "Example/Zeta" }, { alias: "zeta", url: "https://github.com/example/zeta" })

const inCheckOrder: ReadonlyArray<readonly [toml: string, sentence: string]> = [
  [`extra = 1\ndefaults = 1\n` + docker + openrouter, "Unknown config root field: extra"],
  [docker, "Config defaults must be a TOML table."],
  [defaults.replace("[defaults]\n", "[defaults]\nmodle = 1\n") + docker, "Unknown config defaults field: modle"],
  [`anthropic = 1\nopenai = 1\nopenrouter = 1\n` + defaults + docker, "Config openrouter must be a TOML table."],
  [`anthropic = 1\nopenai = 1\n` + inDefaults("modle = 1") + docker, "Config openai must be a TOML table."],
  [`anthropic = 1\n` + inDefaults("modle = 1") + docker, "Config anthropic must be a TOML table."],
  [`[anthropic]\ntoken = 1\n[openai]\ntoken = 1\n` + inDefaults("modle = 1") + `timeout = 5\n` + docker, "Unknown config defaults field: modle"],
  [`[anthropic]\ntoken = 1\n[openai]\ntoken = 1\n` + badHarness + `timeout = 5\n` + docker, "Unknown config openrouter field: timeout"],
  [`[anthropic]\ntoken = 1\n[openai]\ntoken = 1\n` + badHarness + docker, "Unknown config openai field: token"],
  [`[anthropic]\ntoken = 1\n` + badHarness + docker, "Unknown config anthropic field: token"],
  [inDefaults(`auth = "oauth"`).replace('"opencode"', '"cursor"') + docker, "Config defaults.harness must be one of claude-code, opencode, codex."],
  [inDefaults(`auth = "oauth"\nexecutor = "kubernetes"`) + docker, "Config defaults.auth must be one of api-key, subscription."],
  [otherSources.replace('"OPENAI_EXAMPLE"', '"1KEY"').replace('"ANTHROPIC_EXAMPLE"', '"1KEY"') + badKey + docker, "Config openrouter.key_env must name an environment variable."],
  [otherSources.replace('"OPENAI_EXAMPLE"', '"1KEY"').replace('"ANTHROPIC_EXAMPLE"', '"1KEY"') + badModel + docker, "Config openai.key_env must name an environment variable."],
  [otherSources.replace('"ANTHROPIC_EXAMPLE"', '"1KEY"') + badModel + docker, "Config anthropic.key_env must name an environment variable."],
  [otherSources.replace('"OPENAI_EXAMPLE"', '"1KEY"') + base + docker + firstRepository + `scope = ""\n`, "Config repositories.zeta.scope must be a non-empty string."],
  [inDefaults("modle = 1") + `timeout = 5\n` + docker, "Unknown config defaults field: modle"],
  [badHarness + `timeout = 5\n` + docker, "Unknown config openrouter field: timeout"],
  [inDefaults(`executor = "kubernetes"`).replace('"opencode"', '"cursor"') + docker, "Config defaults.harness must be one of claude-code, opencode, codex."],
  [inDefaults(`executor = "kubernetes"`).replace("[defaults]", "docker = 5\n[defaults]"), "Config defaults.executor must be one of docker, modal."],
  [base.replace("[defaults]", "docker = 5\n[defaults]") + modal.replace("86400", "5"), "Config docker must be a TOML table."],
  [base + docker.replace("3600", "3600.5") + `app = "x"\n`, "Unknown config docker field: app"],
  [base + docker.replace("3600", "3600.5").replace("cpu = 2", "cpu = 0"), "Config docker.timeout_seconds must be a positive integer."],
  [base + docker.replace("3600", "60.5"), "Config docker.timeout_seconds must be a positive integer."],
  [base + docker.replace("3600", "60").replace("cpu = 2", "cpu = 0"), timeoutRange("docker")],
  [base + docker.replace("cpu = 2", "cpu = 0").replace("4096", "1.5"), "Config docker.cpu must be a positive number."],
  [base + docker.replace("4096", "1.5") + `image = ""\n`, "Config docker.memory_mib must be a positive integer."],
  [base + docker + `image = ""\n` + modal.replace("86400", "5"), "Config docker.image must be a non-empty string."],
  [base + modal.replace("86400", "5") + docker.replace("cpu = 2", "cpu = 0"), "Config docker.cpu must be a positive number."],
  [base + docker + modal.replace("86400", "5") + `zone = "x"\n`, "Unknown config modal field: zone"],
  [base + docker + modal.replace("86400", "5").replace("cpu = 2", "cpu = 0"), timeoutRange("modal")],
  [base + docker + modal.replace("cpu = 2", "cpu = 0").replace("4096", "1.5"), "Config modal.cpu must be a positive number."],
  [base + docker + modal.replace("4096", "1.5") + `image = ""\n`, "Config modal.memory_mib must be a positive integer."],
  [inDefaults(`executor = "docker"`) + modal + `image = ""\n`, "Config modal.image must be a non-empty string."],
  [`repositories = 5\n` + inDefaults(`executor = "modal"`) + docker, noTable("modal")],
  [inDefaults(`executor = "modal"`) + docker + `[repositories."bad alias"]\nurl = "u"\n`, noTable("modal")],
  [`repositories = 5\n` + badKey + docker, "Config repositories must be a TOML table."],
  [base + docker + firstRepository.replace('"https://github.com/example/zeta"', '""') + `[repositories."bad alias"]\nurl = "u"\n`, "Config repositories.zeta.url must be a non-empty string."],
  [base + docker + `[repositories."bad alias"]\nurl = ""\n` + secondRepository + `scope = ""\n`, "Invalid repository alias: bad alias"],
  [base + docker + `[repositories]\nzeta = 5\n` + secondRepository + `scope = ""\n`, "Config repositories.zeta must be a TOML table."],
  [base + docker + firstRepository + `scope = ""\n` + secondRepository + `branch = "x"\n`, "Config repositories.zeta.scope must be a non-empty string."],
  [base + docker + firstRepository + `results_repository = 5\nbranch = "x"\n`, "Unknown config repositories.zeta field: branch"],
  [base + docker + `[repositories.zeta]\nurl = ""\nresults_repository = 5\n`, "Config repositories.zeta.results_repository must be a non-empty string."],
  [base + docker + `[repositories.zeta]\nurl = ""\nresults_repository = "not a repository"\n`, "Config repositories.zeta.results_repository must be a GitHub owner/name."],
  [base + docker + `[repositories.zeta]\nrevision = ""\nscope = ""\nurl = ""\n`, "Config repositories.zeta.url must be a non-empty string."],
  [base + docker + `[repositories.zeta]\nrevision = ""\nscope = ""\nurl = "u"\n`, "Config repositories.zeta.scope must be a non-empty string."],
  [badKey + docker + secondRepository + `revision = ""\n`, "Config repositories.alpha.revision must be a non-empty string."],
  [inDefaults(`executor = "modal"`) + docker + firstRepository + ownResults, noTable("modal")],
  [base + docker + firstRepository + ownResults + `revision = ""\n`, "Config repositories.zeta.revision must be a non-empty string."],
  [base + docker + firstRepository + `results_repository = "git@github.com:example/zeta"\n`, "Config repositories.zeta.results_repository must be a GitHub owner/name."],
  [base + docker + firstRepository + `scope = ""\n` + secondRepository + `results_repository = "example/zeta"\n`, "Config repositories.zeta.scope must be a non-empty string."],
  [base + docker + firstRepository + ownResults + secondRepository + `revision = ""\n`, zetaAuditsItsResults],
  [base + docker + firstRepository + ownResults + `[repositories."bad alias"]\nurl = "u"\n`, zetaAuditsItsResults],
  [badKey + docker + firstRepository + ownResults, zetaAuditsItsResults],
  [badModel + docker + firstRepository + ownResults, zetaAuditsItsResults],
  [base.replace('"v2/pareto"', '""') + docker + firstRepository + ownResults, zetaAuditsItsResults],
  [badModel.replace('"EXAMPLE_KEY"', '"1KEY"') + docker, "Config openrouter.key_env must name an environment variable."],
  [inDefaults(`effort = ""`).replace('"example/model"', "5") + docker, "Config defaults.model must be a string."],
  [inDefaults(`effort = ""`).replace('"v2/pareto"', '""') + docker, "Config defaults.effort must be a non-empty string."],
  [base.replace('"v2/pareto"', '""') + docker + modal.replace('"ultrafuzz"', '""'), "Config defaults.audit_profile must be a non-empty string."],
  [base + docker + `[modal]\nenvironment = ""\ncpu = 2\nmemory_mib = 4096\ntimeout_seconds = 86400\n`, "Config modal.app must be a non-empty string."],
  [badModel + docker.replace("cpu = 2", "cpu = 0"), "Config docker.cpu must be a positive number."],
  [inDefaults(`executor = "docker"`) + modal.replace('"ultrafuzz"', '""'), noTable("docker")],
  [badModel + docker + firstRepository + `scope = ""\n`, "Config repositories.zeta.scope must be a non-empty string."],
  [`extra = 1\n` + base + docker + `[retention]\ndays = 0\n`, "Unknown config root field: extra"],
  [base + docker.replace("cpu = 2", "cpu = 0") + `[retention]\ndays = 0\n`, "Config docker.cpu must be a positive number."],
  [badKey + docker + `[retention]\ndays = 0\n`, "Config openrouter.key_env must name an environment variable."],
  [badModel + docker + `[retention]\ndays = 0\n`, "Config defaults.model must be a string."],
  [base + docker + modal + `environment = ""\n[retention]\ndays = 0\n`, "Config modal.environment must be a non-empty string."],
  [base + docker + `[retention]\ndays = 0\nx = 1\n`, "Unknown config retention field: x"]
]

live("of several faults in one file, the one that comes first in the frozen check order is reported", () =>
  Effect.gen(function*() {
    for (const [toml, sentence] of inCheckOrder) {
      expect([toml, (yield* Effect.flip(loadedFrom(toml))).message]).toEqual([toml, sentence])
    }
  }))

const tokenOnly = `[anthropic]\ntoken_env = "CLAUDE_TOKEN_EXAMPLE"\n`
const keyAfterToken = `[anthropic]\ntoken_env = "CLAUDE_TOKEN_EXAMPLE"\nkey_env = "ANTHROPIC_EXAMPLE"\n`

live("the anthropic table takes token_env beside key_env or alone, and the loaded table holds key_env first", () =>
  Effect.gen(function*() {
    expect(JSON.stringify(yield* loadedFrom(tokenOnly + base + docker))).toBe(
      `{${dockerDefaults},${dockerTable},${key},"anthropic":{"token_env":"CLAUDE_TOKEN_EXAMPLE"},"repositories":{},${sevenDays}}`
    )
    expect(JSON.stringify(yield* loadedFrom(keyAfterToken + base + docker))).toBe(
      `{${dockerDefaults},${dockerTable},${key},"anthropic":{"key_env":"ANTHROPIC_EXAMPLE","token_env":"CLAUDE_TOKEN_EXAMPLE"},"repositories":{},${sevenDays}}`
    )
  }))

const tokenFaults: ReadonlyArray<readonly [toml: string, sentence: string]> = [
  [tokenOnly.replace('"CLAUDE_TOKEN_EXAMPLE"', "5") + base + docker, "Config anthropic.token_env must be a non-empty string."],
  [tokenOnly.replace('"CLAUDE_TOKEN_EXAMPLE"', '""') + base + docker, "Config anthropic.token_env must be a non-empty string."],
  [tokenOnly.replace('"CLAUDE_TOKEN_EXAMPLE"', "true") + base + docker, "Config anthropic.token_env must be a non-empty string."],
  [tokenOnly.replace('"CLAUDE_TOKEN_EXAMPLE"', '"CLAUDE TOKEN"') + base + docker, "Config anthropic.token_env must name an environment variable."],
  [tokenOnly.replace('"CLAUDE_TOKEN_EXAMPLE"', '"sk-ant-oat01-abcdefghijklmnopqrstuvwxyz"') + base + docker, "Config anthropic.token_env must name an environment variable."],
  [keyAfterToken.replace('"CLAUDE_TOKEN_EXAMPLE"', "5") + base + docker, "Config anthropic.token_env must be a non-empty string."],
  [`[anthropic]\n` + base + docker, "Config anthropic.key_env must be a non-empty string."],
  [`[openai]\ntoken_env = "CLAUDE_TOKEN_EXAMPLE"\nkey_env = "OPENAI_EXAMPLE"\n` + base + docker, "Unknown config openai field: token_env"],
  [base + `token_env = "CLAUDE_TOKEN_EXAMPLE"\n` + docker, "Unknown config openrouter field: token_env"],
  [inDefaults(`token_env = "CLAUDE_TOKEN_EXAMPLE"`) + docker, "Unknown config defaults field: token_env"],
  [keyAfterToken.replace('"CLAUDE_TOKEN_EXAMPLE"', '"1TOKEN"').replace('"ANTHROPIC_EXAMPLE"', '"1KEY"') + base + docker, "Config anthropic.key_env must name an environment variable."],
  [`[openai]\nkey_env = "1KEY"\n` + tokenOnly.replace('"CLAUDE_TOKEN_EXAMPLE"', '"1TOKEN"') + base + docker, "Config openai.key_env must name an environment variable."],
  [tokenOnly.replace('"CLAUDE_TOKEN_EXAMPLE"', '"1TOKEN"') + badModel + docker, "Config anthropic.token_env must name an environment variable."],
  [tokenOnly.replace('"CLAUDE_TOKEN_EXAMPLE"', '"1TOKEN"') + base + docker + firstRepository + `scope = ""\n`, "Config repositories.zeta.scope must be a non-empty string."],
  [tokenOnly.replace('"CLAUDE_TOKEN_EXAMPLE"', '"1TOKEN"') + base + docker.replace("cpu = 2", "cpu = 0"), "Config docker.cpu must be a positive number."]
]

live("a fault of anthropic.token_env has its sentence and its place in the check order after anthropic.key_env, and no other table takes the key", () =>
  Effect.gen(function*() {
    for (const [toml, sentence] of tokenFaults) {
      expect([toml, (yield* Effect.flip(loadedFrom(toml))).message]).toEqual([toml, sentence])
    }
  }))

const loginFileOnly = `[openai]\nauth_file = "~/.codex/auth.json"\n`
const keyAfterLoginFile = `[openai]\nauth_file = "/made/up/auth.json"\nkey_env = "OPENAI_EXAMPLE"\n`

live("the openai table takes auth_file beside key_env or alone, as the path that was written, and the loaded table holds key_env first", () =>
  Effect.gen(function*() {
    expect(JSON.stringify(yield* loadedFrom(loginFileOnly + base + docker))).toBe(
      `{${dockerDefaults},${dockerTable},${key},"openai":{"auth_file":"~/.codex/auth.json"},"repositories":{},${sevenDays}}`
    )
    expect(JSON.stringify(yield* loadedFrom(keyAfterLoginFile + base + docker))).toBe(
      `{${dockerDefaults},${dockerTable},${key},"openai":{"key_env":"OPENAI_EXAMPLE","auth_file":"/made/up/auth.json"},"repositories":{},${sevenDays}}`
    )
  }))

const NOT_A_PLACE_OF_A_FILE = "Config openai.auth_file must be an absolute path or a path that starts with ~/."

const loginFileFaults: ReadonlyArray<readonly [toml: string, sentence: string]> = [
  [loginFileOnly.replace('"~/.codex/auth.json"', "5") + base + docker, "Config openai.auth_file must be a non-empty string."],
  [loginFileOnly.replace('"~/.codex/auth.json"', '""') + base + docker, "Config openai.auth_file must be a non-empty string."],
  [loginFileOnly.replace('"~/.codex/auth.json"', "true") + base + docker, "Config openai.auth_file must be a non-empty string."],
  [loginFileOnly.replace('"~/.codex/auth.json"', '"auth.json"') + base + docker, NOT_A_PLACE_OF_A_FILE],
  [loginFileOnly.replace('"~/.codex/auth.json"', '"./auth.json"') + base + docker, NOT_A_PLACE_OF_A_FILE],
  [loginFileOnly.replace('"~/.codex/auth.json"', '"~other/.codex/auth.json"') + base + docker, NOT_A_PLACE_OF_A_FILE],
  [loginFileOnly.replace('"~/.codex/auth.json"', '"~/"') + base + docker, NOT_A_PLACE_OF_A_FILE],
  [loginFileOnly.replace('"~/.codex/auth.json"', '"/"') + base + docker, NOT_A_PLACE_OF_A_FILE],
  [loginFileOnly.replace('"~/.codex/auth.json"', `'{"auth_mode":"chatgpt","tokens":{}}'`) + base + docker, NOT_A_PLACE_OF_A_FILE],
  [keyAfterLoginFile.replace('"/made/up/auth.json"', "5") + base + docker, "Config openai.auth_file must be a non-empty string."],
  [`[openai]\n` + base + docker, "Config openai.key_env must be a non-empty string."],
  [`[anthropic]\nauth_file = "~/.codex/auth.json"\nkey_env = "ANTHROPIC_EXAMPLE"\n` + base + docker, "Unknown config anthropic field: auth_file"],
  [base + `auth_file = "~/.codex/auth.json"\n` + docker, "Unknown config openrouter field: auth_file"],
  [inDefaults(`auth_file = "~/.codex/auth.json"`) + docker, "Unknown config defaults field: auth_file"],
  [keyAfterLoginFile.replace('"/made/up/auth.json"', '"auth.json"').replace('"OPENAI_EXAMPLE"', '"1KEY"') + base + docker, "Config openai.key_env must name an environment variable."],
  [tokenOnly.replace('"CLAUDE_TOKEN_EXAMPLE"', '"1TOKEN"') + loginFileOnly.replace('"~/.codex/auth.json"', '"auth.json"') + base + docker, "Config anthropic.token_env must name an environment variable."],
  [loginFileOnly.replace('"~/.codex/auth.json"', '"auth.json"') + badModel + docker, NOT_A_PLACE_OF_A_FILE],
  [loginFileOnly.replace('"~/.codex/auth.json"', '"auth.json"') + base + docker + firstRepository + `scope = ""\n`, "Config repositories.zeta.scope must be a non-empty string."],
  [loginFileOnly.replace('"~/.codex/auth.json"', '"auth.json"') + base + docker.replace("cpu = 2", "cpu = 0"), "Config docker.cpu must be a positive number."]
]

live("a fault of openai.auth_file has its sentence and its place in the check order after anthropic.token_env, and no other table takes the key", () =>
  Effect.gen(function*() {
    for (const [toml, sentence] of loginFileFaults) {
      expect([toml, (yield* Effect.flip(loadedFrom(toml))).message]).toEqual([toml, sentence])
    }
  }))

const lateFaults: ReadonlyArray<readonly [toml: string, sentence: string]> = [
  [badModel + docker, "Config defaults.model must be a string."],
  [inDefaults("effort = 5") + docker, "Config defaults.effort must be a non-empty string."],
  [base.replace('"v2/pareto"', '""') + docker, "Config defaults.audit_profile must be a non-empty string."],
  [base + docker + modal.replace('"ultrafuzz"', '""'), "Config modal.app must be a non-empty string."],
  [base + docker + modal + `environment = ""\n`, "Config modal.environment must be a non-empty string."],
  [base + docker + `[retention]\ndays = 0\n`, "Config retention.days must be a positive number."],
  [base + docker + `[retention]\nx = 1\n`, "Unknown config retention field: x"],
  [`retention = 7\n` + base + docker, "Config retention must be a TOML table."]
]

const earlyFaults: ReadonlyArray<readonly [toml: string, sentence: string]> = [
  [badKey + docker, "Config openrouter.key_env must name an environment variable."],
  [badModel + docker + firstRepository + `scope = ""\n`, "Config repositories.zeta.scope must be a non-empty string."],
  [badModel, noTable("docker")],
  [badModel + docker + firstRepository + ownResults, zetaAuditsItsResults],
  [badHarness + docker, "Config defaults.harness must be one of claude-code, opencode, codex."]
]

const refusalWith = Effect.fn("refusalWith")(function*(toml: string, catalog: "is-missing" | "is-a-file" | "is-a-directory") {
  const fs = yield* FileSystem.FileSystem
  const home = yield* temporaryDirectory
  yield* fs.writeFileString(join(home, "ultrafuzz.toml"), toml)
  if (catalog === "is-a-file") yield* fs.writeFileString(join(home, "prompts"), "no directory")
  if (catalog === "is-a-directory") yield* fs.makeDirectory(join(home, "prompts"))
  const workspace = yield* workspaceAt(home)
  const refusal = yield* Effect.flip(workspace.loadConfig)
  expect(refusal._tag).toBe("ConfigError")
  return refusal.message.replace(home, "<home>")
})

live("a fault of the model, the effort, the audit profile, the Modal app, the Modal environment or the retention table is reported only when the profile catalog is a directory", () =>
  Effect.gen(function*() {
    for (const [toml, sentence] of lateFaults) {
      expect([toml, yield* refusalWith(toml, "is-missing")]).toEqual([toml, "No profile catalog at <home>/prompts. Run ultrafuzz init to install bundled profiles."])
      expect([toml, yield* refusalWith(toml, "is-a-file")]).toEqual([toml, "Profile catalog is not a directory: <home>/prompts"])
      expect([toml, yield* refusalWith(toml, "is-a-directory")]).toEqual([toml, sentence])
    }
  }))

live("every other fault of the configuration file is reported before a profile catalog that is missing or no directory", () =>
  Effect.gen(function*() {
    for (const [toml, sentence] of earlyFaults) {
      expect([toml, yield* refusalWith(toml, "is-missing")]).toEqual([toml, sentence])
      expect([toml, yield* refusalWith(toml, "is-a-file")]).toEqual([toml, sentence])
    }
    expect(yield* refusalWith(base + docker, "is-missing")).toBe("No profile catalog at <home>/prompts. Run ultrafuzz init to install bundled profiles.")
  }))

live("init does not install the files that tools leave in the bundled profiles: Python bytecode and folder files", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const bundle = yield* bundleOfOneProfile()
    const home = yield* temporaryDirectory
    yield* fs.makeDirectory(join(bundle, "one", "skills", "__pycache__"))
    yield* fs.writeFile(join(bundle, "one", "skills", "__pycache__", "guide.cpython-311.pyc"), Uint8Array.from([0, 1, 2]))
    yield* fs.writeFile(join(bundle, "one", "skills", "stray.pyc"), Uint8Array.from([0, 1, 2]))
    yield* fs.writeFile(join(bundle, "one", ".DS_Store"), Uint8Array.from([0, 0, 0, 1]))
    yield* initFrom(bundle, home)
    expect((yield* fs.readDirectory(join(home, "prompts"), { recursive: true })).sort()).toEqual(["one", "one/prompt.mdx", "one/skills", "one/skills/guide.md"])
  }))

live("a later init keeps the configuration file as the user edited it, and the edited file loads", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = join(yield* temporaryDirectory, "home")
    const workspace = yield* workspaceAt(home)
    yield* workspace.init
    const file = join(home, "ultrafuzz.toml")
    const added = `\n[repositories.sample]\nurl = "https://github.com/example/source"\nresults_repository = "https://github.com/example/results"\nrevision = "v1.2.3"\n`
    const edited = `${yield* fs.readFileString(file)}${added}`
    yield* fs.writeFileString(file, edited)
    yield* workspace.init
    expect(yield* fs.readFileString(file)).toBe(edited)
    expect((yield* workspace.loadConfig).repositories["sample"]).toEqual({ url: "https://github.com/example/source", results_repository: "example/results", revision: "v1.2.3" })
  }))

live("the configuration of a new workspace selects Docker and Pareto v2, gives both executors the CPUs and the memory of the Pareto runs and Modal its longest run, names no repository, and keeps a store for 7 days", () =>
  Effect.gen(function*() {
    const home = join(yield* temporaryDirectory, "home")
    const workspace = yield* workspaceAt(home)
    yield* workspace.init
    const loaded = yield* workspace.loadConfig
    expect(loaded.defaults).toEqual({ executor: "docker", harness: "opencode", model: "", audit_profile: "v2/pareto" })
    expect(loaded.docker).toEqual({ cpu: 8, memory_mib: 65536, timeout_seconds: 21600 })
    expect(loaded.modal).toEqual({ cpu: 8, memory_mib: 65536, timeout_seconds: 86100, app: "ultrafuzz" })
    expect(loaded.repositories).toEqual({})
    expect(loaded.retention).toEqual({ days: 7 })
    expect([loaded.openrouter, loaded.openai, loaded.anthropic]).toEqual([{ key_env: "OPENROUTER_API_KEY" }, { key_env: "OPENAI_API_KEY" }, { key_env: "ANTHROPIC_API_KEY" }])
  }))

live("the profiles of a new workspace are the three bundled profiles, each in the prompts directory of the workspace", () =>
  Effect.gen(function*() {
    const home = join(yield* temporaryDirectory, "home")
    const workspace = yield* workspaceAt(home)
    yield* workspace.init
    const profiles = yield* Effect.provide(ProfileCatalog.use((catalog) => catalog.list), Layer.provide(ProfileCatalog.layer, WorkspaceHome.at(home)))
    expect(profiles.map((profile) => profile.directory).sort()).toEqual(
      ["v2/pareto", "v2/property-specification-collaborative", "v2/stateful-fuzzing"].map((name) => join(home, "prompts", name))
    )
  }))

const OLDER_PARETO = {
  "profile.json": JSON.stringify({ name: "v2/pareto", description: "An older copy", harnesses: ["opencode"], available: true }),
  "prompt.mdx": "The older prompt.\n",
  "config/opencode.env.json": "{}\n",
  "skills/pareto-security-review/SKILL.md": "The older skill.\n"
}

const NEW_IN_THE_PACKAGE = ["config/claude-code.env.json", "config/claude-code.json", "config/codex.toml", "skills/pareto-security-review/references/delegation.md"]

live("init on a workspace with an older copy of Pareto v2 changes no file of the copy and adds the files that the copy does not have, so the copy still refuses Codex", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = join(yield* temporaryDirectory, "home")
    const copy = join(home, "prompts", "v2", "pareto")
    for (const [path, text] of Object.entries(OLDER_PARETO)) {
      yield* fs.makeDirectory(join(copy, path, ".."), { recursive: true })
      yield* fs.writeFileString(join(copy, path), text)
    }
    yield* (yield* workspaceAt(home)).init
    for (const [path, text] of Object.entries(OLDER_PARETO)) expect([path, yield* fs.readFileString(join(copy, path))]).toEqual([path, text])
    for (const path of NEW_IN_THE_PACKAGE) {
      expect([path, yield* fs.readFileString(join(copy, path))]).toEqual([path, yield* fs.readFileString(join(bundledProfiles, "v2", "pareto", path))])
    }
    const load = Effect.provide(ProfileCatalog.use((catalog) => catalog.load("v2/pareto", "codex")), Layer.provide(ProfileCatalog.layer, WorkspaceHome.at(home)))
    expect((yield* Effect.flip(load)).message).toBe("Profile v2/pareto does not support codex. Supported: opencode")
  }))

live("a workspace without a configuration file says to run init", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    const workspace = yield* workspaceAt(home)
    expect((yield* Effect.flip(workspace.loadConfig)).message).toBe(`No config at ${join(home, "ultrafuzz.toml")}. Run ultrafuzz init first.`)
  }))

const withHomeVariable = (value: string | undefined): string => {
  const before = process.env["ULTRAFUZZ_HOME"]
  if (value === undefined) delete process.env["ULTRAFUZZ_HOME"]
  else process.env["ULTRAFUZZ_HOME"] = value
  try {
    return resolveHome()
  } finally {
    if (before === undefined) delete process.env["ULTRAFUZZ_HOME"]
    else process.env["ULTRAFUZZ_HOME"] = before
  }
}

test("the default workspace is ULTRAFUZZ_HOME against the working directory, or .ultrafuzz in the home directory when it is unset or empty", () => {
  expect(withHomeVariable(undefined)).toBe(join(homedir(), ".ultrafuzz"))
  expect(withHomeVariable("")).toBe(join(homedir(), ".ultrafuzz"))
  expect(withHomeVariable("/srv/audits/")).toBe("/srv/audits")
  expect(withHomeVariable("audits/main")).toBe(resolve("audits/main"))
})
