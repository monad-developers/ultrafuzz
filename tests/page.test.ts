import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"

type Listener = () => unknown

class FakeElement {
  readonly tag: string
  children: Array<FakeElement> = []
  textContent = ""
  className = ""
  title = ""
  value = ""
  href = ""
  target = ""
  rel = ""
  type = ""
  hidden = false
  disabled = false
  required = false
  private readonly parts = new Map<string, FakeElement>()
  private readonly listeners = new Map<string, Listener>()

  constructor(tag: string) {
    this.tag = tag
  }

  append(...nodes: ReadonlyArray<FakeElement>): void {
    this.children.push(...nodes)
  }

  replaceChildren(...nodes: ReadonlyArray<FakeElement>): void {
    this.children = [...nodes]
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, listener)
  }

  happens(type: string): unknown {
    return this.listeners.get(type)?.()
  }

  querySelector(selector: string): FakeElement {
    const known = this.parts.get(selector)
    if (known !== undefined) return known
    const part = new FakeElement(selector)
    this.parts.set(selector, part)
    return part
  }
}

interface Answers {
  readonly repositories: Readonly<Record<string, { readonly url: string; readonly results_repository?: string }>>
  readonly runs: ReadonlyArray<unknown>
}

const runWithPullRequest = (id: string, pullRequest: string) => ({
  id,
  label: "baseline",
  state: "finished",
  status: "succeeded",
  end: "completed",
  created_at: "2026-11-03T12:00:00Z",
  finished_at: "2026-11-03T13:00:00Z",
  source: { repository: "https://github.com/example/source", commit: "a".repeat(40) },
  profile: { name: "v2/pareto" },
  harness: { name: "opencode", model: "example/model" },
  usage: { cost_usd: null, cost_provenance: "unknown" },
  collection: { state: "collected", path: "/home/runs/artifacts", report: null },
  publication: { state: "published", pr_url: pullRequest }
})

const loadedPage = async (answers: Answers) => {
  const elements = new Map<string, FakeElement>()
  const element = (id: string): FakeElement => {
    const known = elements.get(id)
    if (known !== undefined) return known
    const made = new FakeElement(id)
    elements.set(id, made)
    return made
  }
  element("state-filter").value = "all"
  const document = { getElementById: element, createElement: (tag: string) => new FakeElement(tag) }
  const bodies: Readonly<Record<string, unknown>> = {
    "/api/bootstrap": { defaults: { harness: "opencode", model: "example/model" }, repositories: answers.repositories, profiles: [] },
    "/api/runs": { runs: answers.runs }
  }
  const request = async (path: string) => ({ ok: true, status: 200, json: async () => structuredClone(bodies[path]) })
  const source = await readFile(new URL("../web/app.js", import.meta.url), "utf8")
  new Function("document", "fetch", "setInterval", "FormData", source)(document, request, () => 0, class {})
  for (let turn = 0; turn < 200 && element("updated").textContent === ""; turn++) await Bun.sleep(5)
  expect(element("notice").className).not.toBe("error")
  return { element }
}

const actionTextsByRun = (runs: FakeElement): Array<[string | undefined, Array<string>]> =>
  runs.children.map((row) => [row.children[0]?.children[2]?.textContent, (row.children[4]?.children[0]?.children ?? []).map((action) => action.textContent)])

test("the page offers publication only for a repository that has a results repository", async () => {
  const { element } = await loadedPage({
    repositories: {
      published: { url: "https://github.com/example/source", results_repository: "owner/results" },
      local: { url: "https://github.com/example/other" }
    },
    runs: []
  })
  expect([element("repository").value, element("publish-field").hidden]).toEqual(["published", false])
  element("repository").value = "local"
  element("repository").happens("change")
  expect(element("publish-field").hidden).toBe(true)
  element("repository").value = "published"
  element("repository").happens("change")
  expect(element("publish-field").hidden).toBe(false)
})

test("a pull request address that is no address, or no https address, does not become a link of the page", async () => {
  const { element } = await loadedPage({
    repositories: {},
    runs: [
      runWithPullRequest("20261103-120000-00000001", "https://github.com/owner/results/pull/7"),
      runWithPullRequest("20261103-120000-00000002", "not an address"),
      runWithPullRequest("20261103-120000-00000003", "http://github.com/owner/results/pull/7"),
      runWithPullRequest("20261103-120000-00000004", "javascript:alert(1)")
    ]
  })
  expect(actionTextsByRun(element("runs"))).toEqual([
    ["20261103-120000-00000001", ["Results ↗", "No report"]],
    ["20261103-120000-00000002", ["No report"]],
    ["20261103-120000-00000003", ["No report"]],
    ["20261103-120000-00000004", ["No report"]]
  ])
  expect(element("runs").children[0]?.children[4]?.children[0]?.children[0]?.href).toBe("https://github.com/owner/results/pull/7")
})
