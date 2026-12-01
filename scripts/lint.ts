import { existsSync, statSync } from "node:fs"
import { relative, resolve } from "node:path"
import { Option, Schema } from "effect"
import * as ts from "typescript"

type Rule = "no-comment" | "no-type-assertion" | "no-non-null" | "no-any" | "no-console"

interface Violation {
  readonly rule: Rule
  readonly file: string
  readonly line: number
  readonly column: number
  readonly text: string
}

interface Span {
  readonly start: number
  readonly end: number
}

const allowedComments: ReadonlyArray<{ readonly pattern: RegExp; readonly roots: ReadonlyArray<string> }> = [
  { pattern: /^\/\/ @ts-expect-error: \S/, roots: ["tests"] }
]

const ISSUE_LINK = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+/

const rootsWhereACommentBlockWithAnIssueLinkIsAllowed: ReadonlyArray<string> = ["plugins"]

const EXEMPTION_LIST = "lintTestFilesExemptFromTheTypeAssertionNonNullAndAnyRules"

const rulesThatTheExemptionListSwitchesOff: ReadonlyArray<Rule> = ["no-type-assertion", "no-non-null", "no-any"]

const EXEMPTIBLE = /^tests\/[^/]+\.test\.ts$/

const consoleFreeRoots: ReadonlyArray<string> = ["src"]

const globalObjects: ReadonlyArray<string> = ["globalThis", "global", "window", "self"]

const sourceFiles = new Bun.Glob("**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}")

const Manifest = Schema.fromJsonString(Schema.Struct({
  lintPaths: Schema.Array(Schema.String),
  [EXEMPTION_LIST]: Schema.optional(Schema.Array(Schema.String))
}))

const root = process.cwd()
const json = process.argv.includes("--json")
const named = process.argv.slice(2).filter((argument) => !argument.startsWith("--"))

const listed = Schema.decodeUnknownOption(Manifest)(ts.sys.readFile(resolve(root, "package.json")) ?? "")
const unlisted = named.length === 0 && Option.isNone(listed)

const targets = named.length > 0 ? named : Option.match(listed, { onNone: () => [], onSome: (manifest) => manifest.lintPaths })
const missing = targets.filter((target) => !existsSync(resolve(root, target)))

const exempt = named.length > 0 ? [] : Option.match(listed, { onNone: () => [], onSome: (manifest) => manifest[EXEMPTION_LIST] ?? [] })
const exemptFiles = new Set(exempt.filter((path) => EXEMPTIBLE.test(path)).map((path) => resolve(root, path)))

const listedFiles = targets
  .filter((target) => !missing.includes(target))
  .flatMap((target) =>
    statSync(resolve(root, target)).isDirectory()
      ? [...sourceFiles.scanSync({ cwd: resolve(root, target), absolute: true, dot: true })]
      : [resolve(root, target)]
  )
  .sort()

const exemptFromSomeRules = listedFiles.filter((file) => exemptFiles.has(file)).length

const isSwitchedOffByTheExemptionList = (violation: Violation): boolean => rulesThatTheExemptionListSwitchesOff.includes(violation.rule)

const isConstAssertion = (type: ts.TypeNode): boolean =>
  ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) && type.typeName.text === "const"

const namesAMember = (node: ts.Identifier): boolean => {
  const parent = node.parent
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    return !(ts.isIdentifier(parent.expression) && globalObjects.includes(parent.expression.text))
  }
  return (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent)) &&
    parent.name === node
  )
}

const hasJsxChildren = (node: ts.Node): boolean => ts.isJsxElement(node) || ts.isJsxFragment(node)

const endsBeforeJsxText = (token: ts.Node): boolean => {
  const parent = token.parent
  if (token.kind === ts.SyntaxKind.CloseBraceToken) return ts.isJsxExpression(parent) && hasJsxChildren(parent.parent)
  if (token.kind !== ts.SyntaxKind.GreaterThanToken) return false
  if (ts.isJsxOpeningElement(parent)) return token.end === parent.end
  if (ts.isJsxOpeningFragment(parent)) return true
  if (ts.isJsxSelfClosingElement(parent)) return token.end === parent.end && hasJsxChildren(parent.parent)
  if (ts.isJsxClosingElement(parent) || ts.isJsxClosingFragment(parent)) return hasJsxChildren(parent.parent.parent)
  return false
}

const namesTheGlobalConsole = (node: ts.Node): boolean =>
  ts.isElementAccessExpression(node) &&
  ts.isIdentifier(node.expression) &&
  globalObjects.includes(node.expression.text) &&
  ts.isStringLiteralLike(node.argumentExpression) &&
  node.argumentExpression.text === "console"

const check = (file: string): ReadonlyArray<Violation> => {
  const text = ts.sys.readFile(file) ?? ""
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true)
  const name = relative(root, file)
  const inRoot = (prefix: string): boolean => name.startsWith(`${prefix}/`)
  const consoleFree = consoleFreeRoots.some(inRoot)
  const found: Array<Violation> = []
  const seenComments = new Set<number>()

  const report = (rule: Rule, { start, end }: Span): void => {
    const position = source.getLineAndCharacterOfPosition(start)
    found.push({
      rule,
      file: name,
      line: position.line + 1,
      column: position.character + 1,
      text: text.slice(start, Math.min(end, start + 80)).split("\n")[0] ?? ""
    })
  }

  const span = (node: ts.Node): Span => ({ start: node.getStart(source), end: node.end })

  const comments = (block: ReadonlyArray<ts.CommentRange> = []): void => {
    const isAllowedForItsIssueLink = rootsWhereACommentBlockWithAnIssueLinkIsAllowed.some(inRoot) &&
      block.some((range) => ISSUE_LINK.test(text.slice(range.pos, range.end)))
    for (const range of block) {
      if (seenComments.has(range.pos)) continue
      seenComments.add(range.pos)
      if (isAllowedForItsIssueLink) continue
      const comment = text.slice(range.pos, range.end)
      if (allowedComments.some((entry) => entry.pattern.test(comment) && entry.roots.some(inRoot))) continue
      report("no-comment", { start: range.pos, end: range.end })
    }
  }

  const visit = (node: ts.Node): void => {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return
    if (ts.isToken(node)) {
      if (node.kind !== ts.SyntaxKind.JsxText) {
        comments(ts.getLeadingCommentRanges(text, node.pos))
        if (!endsBeforeJsxText(node)) comments(ts.getTrailingCommentRanges(text, node.end))
      }
      if (node.kind === ts.SyntaxKind.AnyKeyword) report("no-any", span(node))
      if (consoleFree && ts.isIdentifier(node) && node.text === "console" && !namesAMember(node)) {
        report("no-console", span(node.parent))
      }
      return
    }
    if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && !isConstAssertion(node.type)) {
      report("no-type-assertion", span(node))
    }
    if (consoleFree && namesTheGlobalConsole(node)) report("no-console", span(node))
    if (ts.isNonNullExpression(node)) report("no-non-null", span(node))
    if ((ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node)) && node.exclamationToken !== undefined) {
      report("no-non-null", span(node))
    }
    for (const child of node.getChildren(source)) visit(child)
  }

  visit(source)
  return found
}

const violations = listedFiles.flatMap((file) =>
  exemptFiles.has(file) ? check(file).filter((violation) => !isSwitchedOffByTheExemptionList(violation)) : check(file)
)

const wrongExemption = (path: string): Option.Option<string> => {
  if (!EXEMPTIBLE.test(path)) return Option.some("is not a test file directly in tests")
  if (!existsSync(resolve(root, path))) return Option.some("does not exist")
  if (!listedFiles.includes(resolve(root, path))) return Option.some("is not on the lintPaths list")
  return check(resolve(root, path)).some(isSwitchedOffByTheExemptionList) ? Option.none() : Option.some("has no violation of the rules that the list switches off")
}

const wrongExemptions = exempt.flatMap((path) =>
  Option.match(wrongExemption(path), { onNone: () => [], onSome: (reason) => [`lint: ${path} is on the ${EXEMPTION_LIST} list but ${reason}`] })
)
const unchecked = missing.length > 0 || listedFiles.length === 0 || wrongExemptions.length > 0

if (json) {
  process.stdout.write(`${JSON.stringify(violations)}\n`)
} else {
  for (const violation of violations) {
    process.stderr.write(`${violation.file}:${violation.line}:${violation.column} ${violation.rule} ${violation.text}\n`)
  }
  const counts = new Map<Rule, number>()
  for (const violation of violations) counts.set(violation.rule, (counts.get(violation.rule) ?? 0) + 1)
  const summary = [...counts].map(([rule, count]) => ` ${rule}=${count}`).join("")
  process.stderr.write(`lint: ${listedFiles.length} files, ${violations.length} violations${summary}\n`)
}
if (exemptFromSomeRules > 0) {
  process.stderr.write(`lint: ${exemptFromSomeRules} files are on the ${EXEMPTION_LIST} list and were checked for the other rules only\n`)
}
for (const line of wrongExemptions) process.stderr.write(`${line}\n`)
for (const target of missing) process.stderr.write(`lint: ${target} does not exist\n`)
if (unlisted) process.stderr.write("lint: package.json has no lintPaths list\n")
if (listedFiles.length === 0) process.stderr.write("lint: no file was checked\n")

process.exitCode = violations.length === 0 && !unchecked ? 0 : 1
