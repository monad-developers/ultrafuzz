export type Outcome = "passed" | "failed" | "skipped"

export interface TestCase {
  readonly file: string
  readonly name: string
  readonly outcome: Outcome
}

export interface TestRun {
  readonly loadedFiles: ReadonlySet<string>
  readonly cases: ReadonlyArray<TestCase>
}

const TEST_CASE = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g

const TEST_SUITE = /<testsuite\b([^>]*)>/g

const ATTRIBUTE = /([\w:-]+)="([^"]*)"/g

const ENTITY = /&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos);/g

const namedEntities: ReadonlyMap<string, string> = new Map([["lt", "<"], ["gt", ">"], ["amp", "&"], ["quot", "\""], ["apos", "'"]])

const characterOf = (entity: string): string => {
  if (entity.startsWith("#x")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16))
  if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10))
  return namedEntities.get(entity) ?? ""
}

const attributesOf = (tag: string): ReadonlyMap<string, string> =>
  new Map([...tag.matchAll(ATTRIBUTE)].map(([, name = "", value = ""]) => [name, value.replace(ENTITY, (_, entity: string) => characterOf(entity))]))

const outcomeOf = (children: string): Outcome => {
  if (/<(?:failure|error)\b/.test(children)) return "failed"
  return /<skipped\b/.test(children) ? "skipped" : "passed"
}

export const testRunOf = (xml: string): TestRun => {
  const loadedFiles = new Set([...xml.matchAll(TEST_SUITE)].flatMap(([, tag = ""]) => attributesOf(tag).get("file") ?? []))
  const cases = [...xml.matchAll(TEST_CASE)].flatMap(([, tag = "", children = ""]) => {
    const attributes = attributesOf(tag)
    const file = attributes.get("file")
    const name = attributes.get("name")
    return file === undefined || name === undefined ? [] : [{ file, name, outcome: outcomeOf(children) }]
  })
  return { loadedFiles, cases }
}
