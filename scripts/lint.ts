import { existsSync, lstatSync } from "node:fs"
import { basename, extname, relative, resolve } from "node:path"
import * as ts from "typescript"
import { commentsIn, type Span, type TextSyntax } from "./lint-comments"

type Rule = "no-comment" | "no-type-assertion" | "no-non-null" | "no-any" | "no-console" | "no-unknown-file-type" | "no-long-name"

interface Violation {
  readonly rule: Rule
  readonly file: string
  readonly line: number
  readonly column: number
  readonly text: string
}

const allowedComments: ReadonlyArray<{ readonly pattern: RegExp; readonly roots: ReadonlyArray<string> }> = [
  { pattern: /^\/\/ @ts-expect-error: \S/, roots: ["tests"] }
]

const ISSUE_LINK = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+/

const rootsWhereAnIssueLinkAllowsAComment: ReadonlyArray<string> = ["plugins"]

const consoleFreeRoots: ReadonlyArray<string> = ["src"]

const LONGEST_NAME = 40

const globalObjects: ReadonlyArray<string> = ["globalThis", "global", "window", "self"]

const javaScriptExtensions: ReadonlyArray<string> = [".js", ".jsx", ".mjs", ".cjs"]

const typeScriptExtensions: ReadonlyArray<string> = [".ts", ".tsx", ".mts", ".cts"]

const syntaxOfExtension: Readonly<Record<string, TextSyntax>> = { ".json": "json", ".yml": "yaml", ".yaml": "yaml", ".svg": "xml" }

const syntaxOfName: Readonly<Record<string, TextSyntax>> = {
  "Dockerfile": "dockerfile",
  ".gitignore": "ignore-file",
  ".dockerignore": "ignore-file",
  "CODEOWNERS": "codeowners"
}

const SHELL_SHEBANG = /^#!\s*(?:\/usr\/bin\/env\s+)?(?:\/bin\/|\/usr\/bin\/)?(?:sh|bash|dash)\b/

const filesWithoutACommentRule: ReadonlyArray<RegExp> = [/^profiles\//, /\.md$/, /^bun\.lock$/]

const anyFile = new Bun.Glob("**/*")

const root = process.cwd()
const json = process.argv.includes("--json")
const named = process.argv.slice(2).filter((argument) => !argument.startsWith("--"))

const isFile = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false

const filesThatGitKnows = (): ReadonlyArray<string> | undefined => {
  const listing = Bun.spawnSync({ cmd: ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], cwd: root, stdout: "pipe", stderr: "ignore" })
  return listing.exitCode === 0 ? [...new Set(listing.stdout.toString().split("\0").filter(Boolean))] : undefined
}

const tracked = named.length === 0 ? filesThatGitKnows() : []
const outsideGit = tracked === undefined
const missing = named.filter((target) => !existsSync(resolve(root, target)))

const namedFiles = named
  .filter((target) => !missing.includes(target))
  .flatMap((target) => isFile(resolve(root, target)) ? [resolve(root, target)] : [...anyFile.scanSync({ cwd: resolve(root, target), absolute: true, dot: true })])

const readFiles = [...namedFiles, ...(tracked ?? []).map((file) => resolve(root, file))]
  .filter(isFile)
  .filter((file) => !filesWithoutACommentRule.some((pattern) => pattern.test(relative(root, file))))
  .sort()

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

const violationAt = (place: { readonly file: string; readonly text: string }, rule: Rule, { start, end }: Span): Violation => {
  const before = place.text.slice(0, start).split("\n")
  return {
    rule,
    file: relative(root, place.file),
    line: before.length,
    column: (before.at(-1) ?? "").length + 1,
    text: place.text.slice(start, Math.min(end, start + 80)).split("\n")[0] ?? ""
  }
}

const unknownFileType = (file: string): Violation => ({ rule: "no-unknown-file-type", file: relative(root, file), line: 1, column: 1, text: "the lint knows no comment form for this file" })

const startsAnHtmlComment = (token: ts.Node, text: string): boolean => {
  const start = token.getStart()
  if (token.kind === ts.SyntaxKind.LessThanToken) return text.startsWith("<!--", start)
  return token.kind === ts.SyntaxKind.MinusMinusToken && text.startsWith("-->", start) && text.slice(text.lastIndexOf("\n", start) + 1, start).trim() === ""
}

const checkTypeScript = (file: string, text: string): ReadonlyArray<Violation> => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true)
  const name = relative(root, file)
  const inRoot = (prefix: string): boolean => name.startsWith(`${prefix}/`)
  const consoleFree = consoleFreeRoots.some(inRoot)
  const mayHoldHtmlComments = javaScriptExtensions.includes(extname(file))
  const found: Array<Violation> = []
  const seenComments = new Set<number>()

  const report = (rule: Rule, span: Span): void => {
    found.push(violationAt({ file, text }, rule, span))
  }

  const span = (node: ts.Node): Span => ({ start: node.getStart(source), end: node.end })

  const comments = (block: ReadonlyArray<ts.CommentRange> = []): void => {
    const isAllowedForItsIssueLink = rootsWhereAnIssueLinkAllowsAComment.some(inRoot) &&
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
      if (mayHoldHtmlComments && startsAnHtmlComment(node, text)) {
        report("no-comment", { start: node.getStart(source), end: text.indexOf("\n", node.end) < 0 ? text.length : text.indexOf("\n", node.end) })
      }
      if (node.kind === ts.SyntaxKind.AnyKeyword) report("no-any", span(node))
      if ((ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) && node.text.length > LONGEST_NAME) report("no-long-name", span(node))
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

const textSyntaxOf = (file: string, text: string): TextSyntax | undefined =>
  syntaxOfName[basename(file)] ?? syntaxOfExtension[extname(file)] ?? (extname(file) === "" && SHELL_SHEBANG.test(text) ? "shell" : undefined)

const check = (file: string): ReadonlyArray<Violation> => {
  const text = ts.sys.readFile(file) ?? ""
  if ([...typeScriptExtensions, ...javaScriptExtensions].includes(extname(file))) return checkTypeScript(file, text)
  const syntax = textSyntaxOf(file, text)
  if (syntax === undefined) return [unknownFileType(file)]
  return commentsIn(syntax, text).map((span) => violationAt({ file, text }, "no-comment", span))
}

const violations = readFiles.flatMap(check)

const unchecked = missing.length > 0 || readFiles.length === 0 || outsideGit

if (json) {
  process.stdout.write(`${JSON.stringify(violations)}\n`)
} else {
  for (const violation of violations) {
    process.stderr.write(`${violation.file}:${violation.line}:${violation.column} ${violation.rule} ${violation.text}\n`)
  }
  const counts = new Map<Rule, number>()
  for (const violation of violations) counts.set(violation.rule, (counts.get(violation.rule) ?? 0) + 1)
  const summary = [...counts].map(([rule, count]) => ` ${rule}=${count}`).join("")
  process.stderr.write(`lint: ${readFiles.length} files, ${violations.length} violations${summary}\n`)
}
for (const target of missing) process.stderr.write(`lint: ${target} does not exist\n`)
if (outsideGit) process.stderr.write("lint: git lists no files here: name the paths to check\n")
if (readFiles.length === 0) process.stderr.write("lint: no file was checked\n")

process.exitCode = violations.length === 0 && !unchecked ? 0 : 1
