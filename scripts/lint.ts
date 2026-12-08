import { existsSync, lstatSync } from "node:fs"
import { basename, extname, relative, resolve } from "node:path"
import * as ts from "typescript"
import { commandTreeOfThisCheckout } from "./command-tree"
import { commentsIn, type Span, type TextSyntax } from "./lint-comments"
import { docsFindings } from "./lint-docs"
import { exportFindings } from "./lint-exports"
import type { Rule } from "./lint-rules"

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

const rootsWithTheParameterRules: ReadonlyArray<string> = ["src", "scripts", "tests/support"]

const MOST_POSITIONAL_PARAMETERS = 2

const rootsOfTests: ReadonlyArray<string> = ["tests"]

const filesThatMakeTheSkippedRunner: ReadonlyArray<string> = ["tests/support/effect.ts"]

const membersThatSkipATest: ReadonlyArray<string> = ["skip", "todo", "skipIf", "todoIf"]

const MEMBER_THAT_FOCUSES_A_TEST = "only"

const skippedTestFunctionsOfBun: ReadonlyArray<string> = ["xit", "xtest", "xdescribe"]

const filesThatMakeATestFunction: ReadonlyArray<string> = ["tests/support/effect.ts"]

const rootsWithoutAnOpenRecord: ReadonlyArray<string> = ["src"]

const filesAtABoundaryOfFreeJson: ReadonlyArray<string> = ["src/commands/arguments.ts", "src/harness-adapters.ts"]

const recordTypes: ReadonlyArray<string> = ["Record", "ReadonlyRecord"]

const rootsWithNamedFileCalls: ReadonlyArray<string> = ["src"]

const MODULE_OF_THE_RAW_FILE_CALLS = "src/files.ts"

const fileCallsKeptInOneModule: ReadonlyArray<string> = ["readFileString", "readDirectory", "copy", "exists"]

const FILE_CALL_THAT_CAN_REMOVE_A_TREE = "remove"

const optionsThatCanRemoveATree: ReadonlyArray<string> = ["recursive", "__proto__"]

const MODULE_OF_THE_LAYERS = "Layer"

const callsThatComposeLayers: ReadonlyArray<string> = ["provide", "provideMerge", "merge", "mergeAll"]

const CALL_THAT_BUILDS_LAYERS_NEW = "fresh"

const PROGRAM_OF_THE_FIXTURE_HELPER = "git"

const MODULE_OF_THE_FIXTURE_HELPER = "tests/support/git.ts"

const FUNCTION_THAT_FINDS_A_PROGRAM = "which"

const functionsThatStartACommand: ReadonlyArray<string> = ["run", "spawn", "spawnSync", "detached"]

const OPTION_THAT_HOLDS_A_COMMAND = "cmd"

const modulesThatStartAProgram: ReadonlyArray<string> = ["node:child_process", "child_process"]

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/

const testFunctionsOfBun: ReadonlyArray<string> = ["test", "it", "describe"]

const globalObjects: ReadonlyArray<string> = ["globalThis", "global", "window", "self"]

const javaScriptExtensions: ReadonlyArray<string> = [".js", ".jsx", ".mjs", ".cjs"]

const typeScriptExtensions: ReadonlyArray<string> = [".ts", ".tsx", ".mts", ".cts"]

const syntaxOfExtension: ReadonlyMap<string, TextSyntax> = new Map([[".json", "json"], [".yml", "yaml"], [".yaml", "yaml"], [".svg", "xml"]])

const syntaxOfName: ReadonlyMap<string, TextSyntax> = new Map([
  ["Dockerfile", "dockerfile"],
  [".gitignore", "ignore-file"],
  [".dockerignore", "ignore-file"],
  ["CODEOWNERS", "codeowners"]
])

const SHELL_SHEBANG = /^#!\s*(?:\/usr\/bin\/env\s+)?(?:\/bin\/|\/usr\/bin\/)?(?:sh|bash|dash)\b/

const filesThatNoRuleChecks: ReadonlyArray<RegExp> = [/^profiles\//]

const filesWithoutACommentRule: ReadonlyArray<RegExp> = [/\.md$/, /^bun\.lock$/]

const invisibleCharacters: ReadonlyArray<readonly [first: number, last: number]> = [
  [0x00a0, 0x00a0],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x2069],
  [0xfeff, 0xfeff]
]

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
  .filter((file) => !filesThatNoRuleChecks.some((pattern) => pattern.test(relative(root, file))))
  .sort()

const isConstAssertion = (type: ts.TypeNode): boolean =>
  ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) && type.typeName.text === "const"

const isTheNameOfADeclaredMember = (node: ts.Node): boolean => {
  const parent = node.parent
  return (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent)) &&
    parent.name === node
  )
}

const namesAMember = (node: ts.Identifier): boolean => {
  const parent = node.parent
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    return !(ts.isIdentifier(parent.expression) && globalObjects.includes(parent.expression.text))
  }
  return isTheNameOfADeclaredMember(node)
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

interface Finding {
  readonly rule: Rule
  readonly file: string
  readonly text: string
  readonly span: Span
}

const violationAt = ({ rule, file, text, span: { start, end } }: Finding): Violation => {
  const before = text.slice(0, start).split("\n")
  return {
    rule,
    file: relative(root, file),
    line: before.length,
    column: (before.at(-1) ?? "").length + 1,
    text: text.slice(start, Math.min(end, start + 80)).split("\n")[0] ?? ""
  }
}

const unknownFileType = (file: string): Violation => ({ rule: "no-unknown-file-type", file: relative(root, file), line: 1, column: 1, text: "the lint knows no comment form for this file" })

const makesANamedEffectFunction = (call: ts.CallExpression): boolean => {
  const maker = ts.isCallExpression(call.expression) ? call.expression.expression : call.expression
  return ts.isPropertyAccessExpression(maker) && ts.isIdentifier(maker.expression) && maker.expression.text === "Effect" && maker.name.text.startsWith("fn")
}

const isTheSameValue = (holder: ts.Node): holder is ts.ParenthesizedExpression | ts.SatisfiesExpression =>
  ts.isParenthesizedExpression(holder) || ts.isSatisfiesExpression(holder)

const isTheValueOfADeclaredName = (value: ts.Expression): boolean => {
  const holder = value.parent
  if (isTheSameValue(holder)) return isTheValueOfADeclaredName(holder)
  if (ts.isCallExpression(holder)) return holder.arguments[0] === value && makesANamedEffectFunction(holder) && isTheValueOfADeclaredName(holder)
  if (ts.isExportAssignment(holder)) return holder.expression === value
  return (ts.isVariableDeclaration(holder) || ts.isPropertyDeclaration(holder)) && holder.initializer === value
}

const functionAround = (node: ts.Node): ts.Node | undefined => ts.findAncestor(node.parent, (above) => ts.isFunctionLike(above))

const isReturnedByANamedFunction = (value: ts.Expression): boolean => {
  const holder = value.parent
  if (isTheSameValue(holder)) return isReturnedByANamedFunction(holder)
  if (ts.isArrowFunction(holder)) return holder.body === value && isNamedFunction(holder)
  if (!ts.isReturnStatement(holder)) return false
  const maker = functionAround(holder)
  return maker !== undefined && isNamedFunction(maker)
}

const isTheTypeOfADeclaredName = (type: ts.TypeNode): boolean => {
  const holder = type.parent
  if (ts.isParenthesizedTypeNode(holder)) return isTheTypeOfADeclaredName(holder)
  return (ts.isPropertySignature(holder) || ts.isPropertyDeclaration(holder) || ts.isTypeAliasDeclaration(holder)) && holder.type === type
}

function isNamedFunction(node: ts.Node): node is ts.SignatureDeclaration {
  if (ts.isFunctionDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isMethodSignature(node)) return true
  if (ts.isMethodDeclaration(node)) return ts.isClassLike(node.parent)
  if (ts.isFunctionTypeNode(node)) return isTheTypeOfADeclaredName(node)
  return (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && (isTheValueOfADeclaredName(node) || isReturnedByANamedFunction(node))
}

const BOXED_BOOLEAN = "Boolean"

const isBooleanType = (type: ts.TypeNode | undefined): boolean => {
  if (type === undefined) return false
  if (ts.isParenthesizedTypeNode(type)) return isBooleanType(type.type)
  if (ts.isUnionTypeNode(type)) return type.types.some(isBooleanType)
  if (ts.isLiteralTypeNode(type)) return type.literal.kind === ts.SyntaxKind.TrueKeyword || type.literal.kind === ts.SyntaxKind.FalseKeyword
  if (ts.isTypeReferenceNode(type)) return ts.isIdentifier(type.typeName) && type.typeName.text === BOXED_BOOLEAN
  return type.kind === ts.SyntaxKind.BooleanKeyword
}

const isBooleanParameter = (parameter: ts.ParameterDeclaration): boolean =>
  isBooleanType(parameter.type) || parameter.initializer?.kind === ts.SyntaxKind.TrueKeyword || parameter.initializer?.kind === ts.SyntaxKind.FalseKeyword

const positionalParameters = (declared: ts.SignatureDeclaration): ReadonlyArray<ts.ParameterDeclaration> =>
  declared.parameters.filter((parameter) => !(ts.isIdentifier(parameter.name) && parameter.name.text === "this"))

const mentions = (node: ts.Node, name: string): boolean => (ts.isIdentifier(node) && node.text === name) || node.getChildren().some((child) => mentions(child, name))

const constantOfTheFile = (name: ts.Identifier): ts.Expression | undefined =>
  name.getSourceFile().statements
    .flatMap((statement) => ts.isVariableStatement(statement) ? statement.declarationList.declarations : [])
    .find((declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name.text)?.initializer

const readsTheHost = (condition: ts.Expression): boolean =>
  mentions(ts.isIdentifier(condition) ? constantOfTheFile(condition) ?? condition : condition, "process")

const isOneSideOfAHostSwitch = (node: ts.Node): boolean => {
  const holder = node.parent
  return ts.isConditionalExpression(holder) && (holder.whenTrue === node || holder.whenFalse === node) && readsTheHost(holder.condition)
}

interface NamedMember {
  readonly name: string
  readonly object: ts.Expression
}

const namedMemberOf = (node: ts.Node): NamedMember | undefined => {
  if (ts.isPropertyAccessExpression(node)) return { name: node.name.text, object: node.expression }
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return { name: node.argumentExpression.text, object: node.expression }
  return undefined
}

const takenOutOfAnObject = (node: ts.Node): string | undefined =>
  ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) ? (node.propertyName ?? node.name).getText() : undefined

const skipsATest = (member: NamedMember): boolean =>
  membersThatSkipATest.includes(member.name) ||
  (member.name === "if" && ts.isIdentifier(member.object) && testFunctionsOfBun.includes(member.object.text))

const isALongNameInQuotes = (node: ts.Node): boolean =>
  ts.isStringLiteralLike(node) && isTheNameOfADeclaredMember(node) && IDENTIFIER.test(node.text) && node.text.length > LONGEST_NAME

const isAnOpenRecord = (node: ts.Node): boolean => {
  if (ts.isIndexSignatureDeclaration(node)) return node.type.kind === ts.SyntaxKind.UnknownKeyword
  return ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && recordTypes.includes(node.typeName.text) &&
    node.typeArguments?.[1]?.kind === ts.SyntaxKind.UnknownKeyword
}

const isAnImportFrom = (statement: ts.Statement, modules: ReadonlyArray<string> | undefined): statement is ts.ImportDeclaration =>
  ts.isImportDeclaration(statement) && (modules === undefined || (ts.isStringLiteralLike(statement.moduleSpecifier) && modules.includes(statement.moduleSpecifier.text)))

const importedNamesOf = (source: ts.SourceFile, modules?: ReadonlyArray<string>): ReadonlySet<string> =>
  new Set(source.statements.flatMap((statement) => {
    const clause = isAnImportFrom(statement, modules) ? statement.importClause : undefined
    if (clause === undefined) return []
    const bindings = clause.namedBindings
    const named = bindings === undefined ? [] : ts.isNamespaceImport(bindings) ? [bindings.name.text] : bindings.elements.map((element) => element.name.text)
    return clause.name === undefined ? named : [clause.name.text, ...named]
  }))

const isWrittenWithoutRecursion = (options: ts.Expression): boolean =>
  ts.isObjectLiteralExpression(options) && options.properties.every((option) =>
    (ts.isPropertyAssignment(option) || ts.isShorthandPropertyAssignment(option)) &&
    (ts.isIdentifier(option.name) || ts.isStringLiteralLike(option.name)) &&
    !optionsThatCanRemoveATree.includes(option.name.text)
  )

const withItsParentheses = (node: ts.Node): ts.Node => ts.isParenthesizedExpression(node.parent) ? withItsParentheses(node.parent) : node

const callThatCanRemoveATree = (member: ts.Node): ts.CallExpression | undefined => {
  const callee = withItsParentheses(member)
  const call = callee.parent
  if (!ts.isCallExpression(call) || call.expression !== callee) return undefined
  return call.arguments.some(ts.isSpreadElement) || !call.arguments.slice(1).every(isWrittenWithoutRecursion) ? call : undefined
}

const layerCallOf = (node: ts.Node): string | undefined => {
  const member = ts.isCallExpression(node) ? namedMemberOf(node.expression) : undefined
  return member !== undefined && ts.isIdentifier(member.object) && member.object.text === MODULE_OF_THE_LAYERS ? member.name : undefined
}

const isALayerCallOf = (node: ts.Node, names: ReadonlyArray<string>): boolean => names.includes(layerCallOf(node) ?? "")

const isAPartOfALargerLayer = (node: ts.Node): boolean => {
  const value = withItsParentheses(node)
  const holder = value.parent
  return ts.isCallExpression(holder) && holder.arguments.some((argument) => argument === value) && isALayerCallOf(holder, callsThatComposeLayers)
}

const functionWithAParameterAround = (node: ts.Node): ts.Node | undefined =>
  ts.findAncestor(node.parent, (above) => ts.isFunctionLike(above) && positionalParameters(above).length > 0)

const isBuiltNewIn = (node: ts.Node, helper: ts.Node): boolean =>
  ts.findAncestor(node.parent, (above) => above === helper ? "quit" : isALayerCallOf(above, [CALL_THAT_BUILDS_LAYERS_NEW])) !== undefined

const operatorsThatGiveEitherSide: ReadonlyArray<ts.SyntaxKind> = [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken]

const givesThatSide = (holder: ts.BinaryExpression, value: ts.Node): boolean => {
  const operator = holder.operatorToken.kind
  return operatorsThatGiveEitherSide.includes(operator) || (operator === ts.SyntaxKind.AmpersandAmpersandToken && holder.right === value)
}

const givesTheValueOf = (holder: ts.Node, value: ts.Node): boolean => {
  if (isTheSameValue(holder) || ts.isAsExpression(holder) || ts.isNonNullExpression(holder)) return true
  if (ts.isConditionalExpression(holder)) return holder.condition !== value
  return ts.isBinaryExpression(holder) && givesThatSide(holder, value)
}

const functionThatGives = (value: ts.Node): ts.Node | undefined => {
  const holder = value.parent
  if (givesTheValueOf(holder, value)) return functionThatGives(holder)
  if (ts.isArrowFunction(holder)) return holder.body === value ? holder : undefined
  return ts.isReturnStatement(holder) ? functionAround(holder) : undefined
}

const isALayerThatAHelperDoesNotBuildNew = (node: ts.Node): boolean => {
  if (!isALayerCallOf(node, callsThatComposeLayers) || isAPartOfALargerLayer(node)) return false
  const helper = functionWithAParameterAround(node)
  if (helper === undefined || isBuiltNewIn(node, helper)) return false
  return isNamedFunction(helper) || functionThatGives(node) === helper
}

const valueInside = (written: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(written) || ts.isAsExpression(written) || ts.isSatisfiesExpression(written) ? valueInside(written.expression) : written

const isTheProgramOfTheFixtureHelper = (written: ts.Expression | undefined): boolean => {
  const word = written === undefined ? undefined : valueInside(written)
  return word !== undefined && ts.isStringLiteralLike(word) && word.text === PROGRAM_OF_THE_FIXTURE_HELPER
}

const firstWordOf = (text: string): string | undefined => text.trimStart().split(/\s/)[0]

const startsWithTheProgramOfTheFixtureHelper = (written: ts.Expression | undefined): boolean => {
  const line = written === undefined ? undefined : valueInside(written)
  if (line === undefined) return false
  if (ts.isStringLiteralLike(line)) return firstWordOf(line.text) === PROGRAM_OF_THE_FIXTURE_HELPER
  return ts.isTemplateExpression(line) && /\S\s/.test(line.head.text) && firstWordOf(line.head.text) === PROGRAM_OF_THE_FIXTURE_HELPER
}

const commandIn = (written: ts.Expression | undefined): ts.Expression | undefined => {
  const started = written === undefined ? undefined : valueInside(written)
  if (started === undefined || !ts.isObjectLiteralExpression(started)) return started
  return started.properties.flatMap((option) =>
    ts.isPropertyAssignment(option) && (ts.isIdentifier(option.name) || ts.isStringLiteralLike(option.name)) && option.name.text === OPTION_THAT_HOLDS_A_COMMAND ? [valueInside(option.initializer)] : []
  )[0]
}

const programOf = (command: ts.Expression | undefined): ts.Expression | undefined => {
  const program = command !== undefined && ts.isArrayLiteralExpression(command) ? command.elements[0] : command
  return isTheProgramOfTheFixtureHelper(program) ? program : undefined
}

const programStartedWithoutTheFixtureHelper = (node: ts.Node, startersOfPrograms: ReadonlySet<string>): ts.Expression | undefined => {
  if (!ts.isCallExpression(node)) return undefined
  const first = node.arguments[0]
  const member = namedMemberOf(node.expression)
  const name = ts.isIdentifier(node.expression) ? node.expression.text : member?.name
  if (name === FUNCTION_THAT_FINDS_A_PROGRAM && isTheProgramOfTheFixtureHelper(first)) return first
  const holder = member?.object ?? node.expression
  if (ts.isIdentifier(holder) && startersOfPrograms.has(holder.text) && startsWithTheProgramOfTheFixtureHelper(first)) return first
  return name !== undefined && functionsThatStartACommand.includes(name) ? programOf(commandIn(first)) : undefined
}

const isTakenApartByAnAssignment = (node: ts.Node): boolean => {
  const holder = node.parent
  if (ts.isBinaryExpression(holder)) return holder.operatorToken.kind === ts.SyntaxKind.EqualsToken && holder.left === node
  if (ts.isForOfStatement(holder)) return holder.initializer === node
  if (ts.isArrayLiteralExpression(holder)) return isTakenApartByAnAssignment(holder)
  return ts.isPropertyAssignment(holder) && holder.initializer === node && isTakenApartByAnAssignment(holder.parent)
}

const takenOutByAnAssignment = (node: ts.Node): string | undefined =>
  (ts.isShorthandPropertyAssignment(node) || ts.isPropertyAssignment(node)) && ts.isIdentifier(node.name) && isTakenApartByAnAssignment(node.parent)
    ? node.name.text
    : undefined

const objectTakenApartAt = (member: ts.Node): ts.Expression | undefined => {
  const holder = member.parent.parent
  if (ts.isVariableDeclaration(holder)) return holder.initializer
  return ts.isBinaryExpression(holder) && holder.left === member.parent && !isTakenApartByAnAssignment(holder) ? holder.right : undefined
}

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
  const parametersAreChecked = rootsWithTheParameterRules.some(inRoot)
  const holdsTests = rootsOfTests.some(inRoot)
  const mayNameTheSkippedRunner = filesThatMakeTheSkippedRunner.includes(name)
  const mayReturnAFunctionOfThree = filesThatMakeATestFunction.includes(name)
  const openRecordsAreRefused = rootsWithoutAnOpenRecord.some(inRoot) && !filesAtABoundaryOfFreeJson.includes(name)
  const rawFileCallsAreRefused = rootsWithNamedFileCalls.some(inRoot) && name !== MODULE_OF_THE_RAW_FILE_CALLS
  const imported = rawFileCallsAreRefused ? importedNamesOf(source) : new Set<string>()
  const fixturesGoThroughTheHelper = holdsTests && name !== MODULE_OF_THE_FIXTURE_HELPER
  const startersOfPrograms = fixturesGoThroughTheHelper ? importedNamesOf(source, modulesThatStartAProgram) : new Set<string>()
  const isImported = (value: ts.Expression | undefined): boolean => value !== undefined && ts.isIdentifier(value) && imported.has(value.text)
  const mayHoldHtmlComments = javaScriptExtensions.includes(extname(file))
  const found: Array<Violation> = []
  const seenComments = new Set<number>()

  const report = (rule: Rule, span: Span): void => {
    found.push(violationAt({ rule, file, text, span }))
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
      if (isALongNameInQuotes(node)) report("no-long-name", span(node))
      if (consoleFree && ts.isIdentifier(node) && node.text === "console" && !namesAMember(node)) {
        report("no-console", span(node.parent))
      }
      if (holdsTests && ts.isIdentifier(node) && skippedTestFunctionsOfBun.includes(node.text) && !namesAMember(node)) report("no-unconditional-skip", span(node))
      return
    }
    if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && !isConstAssertion(node.type)) {
      report("no-type-assertion", span(node))
    }
    if (consoleFree && namesTheGlobalConsole(node)) report("no-console", span(node))
    if (ts.isNonNullExpression(node)) report("no-non-null", span(node))
    const member = holdsTests ? namedMemberOf(node) : undefined
    if (member !== undefined) {
      if (member.name === MEMBER_THAT_FOCUSES_A_TEST) report("no-focused-test", span(node))
      if (skipsATest(member) && !isOneSideOfAHostSwitch(node) && !mayNameTheSkippedRunner) report("no-unconditional-skip", span(node))
    }
    const taken = holdsTests ? takenOutOfAnObject(node) : undefined
    if (taken === MEMBER_THAT_FOCUSES_A_TEST) report("no-focused-test", span(node))
    if (taken !== undefined && membersThatSkipATest.includes(taken)) report("no-unconditional-skip", span(node))
    if (openRecordsAreRefused && isAnOpenRecord(node)) report("no-open-record", span(node))
    const fileMember = rawFileCallsAreRefused ? namedMemberOf(node) : undefined
    if (fileMember !== undefined && !isImported(fileMember.object)) {
      if (fileCallsKeptInOneModule.includes(fileMember.name)) report("no-raw-file-call", span(node))
      const removal = fileMember.name === FILE_CALL_THAT_CAN_REMOVE_A_TREE ? callThatCanRemoveATree(node) : undefined
      if (removal !== undefined) report("no-raw-file-call", span(removal))
    }
    const fileMemberTaken = rawFileCallsAreRefused ? takenOutOfAnObject(node) ?? takenOutByAnAssignment(node) : undefined
    if (fileMemberTaken !== undefined && fileCallsKeptInOneModule.includes(fileMemberTaken) && !isImported(objectTakenApartAt(node))) report("no-raw-file-call", span(node))
    if (holdsTests && isALayerThatAHelperDoesNotBuildNew(node)) report("fresh-layer-in-helper", span(node))
    const startedProgram = fixturesGoThroughTheHelper ? programStartedWithoutTheFixtureHelper(node, startersOfPrograms) : undefined
    if (startedProgram !== undefined) report("no-raw-git-call", span(startedProgram))
    if (parametersAreChecked && isNamedFunction(node)) {
      const parameters = positionalParameters(node)
      const mirrorsBun = mayReturnAFunctionOfThree && (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && isReturnedByANamedFunction(node)
      for (const parameter of mirrorsBun ? [] : parameters.slice(MOST_POSITIONAL_PARAMETERS, MOST_POSITIONAL_PARAMETERS + 1)) report("no-third-parameter", span(parameter))
      for (const parameter of parameters.filter(isBooleanParameter)) report("no-boolean-parameter", span(parameter))
    }
    if ((ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node)) && node.exclamationToken !== undefined) {
      report("no-non-null", span(node))
    }
    for (const child of node.getChildren(source)) visit(child)
  }

  visit(source)
  return found
}

const textSyntaxOf = (file: string, text: string): TextSyntax | undefined =>
  syntaxOfName.get(basename(file)) ?? syntaxOfExtension.get(extname(file)) ?? (extname(file) === "" && SHELL_SHEBANG.test(text) ? "shell" : undefined)

const isTypeScript = (file: string): boolean => [...typeScriptExtensions, ...javaScriptExtensions].includes(extname(file))

interface TextFile {
  readonly file: string
  readonly text: string
}

const isInvisible = (code: number): boolean => invisibleCharacters.some(([first, last]) => code >= first && code <= last)

const codePointName = (code: number): string => `U+${code.toString(16).toUpperCase().padStart(4, "0")}`

const invisibleCharactersIn = ({ file, text }: TextFile): ReadonlyArray<Violation> => {
  const found: Array<Violation> = []
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (isInvisible(code)) found.push({ ...violationAt({ rule: "no-invisible-character", file, text, span: { start: index, end: index } }), text: codePointName(code) })
  }
  return found
}

const commentsAndCodeOf = ({ file, text }: TextFile): ReadonlyArray<Violation> | undefined => {
  if (filesWithoutACommentRule.some((pattern) => pattern.test(relative(root, file)))) return []
  if (isTypeScript(file)) return checkTypeScript(file, text)
  const syntax = textSyntaxOf(file, text)
  return syntax === undefined ? undefined : commentsIn(syntax, text).map((span) => violationAt({ rule: "no-comment", file, text, span }))
}

const check = (one: TextFile): ReadonlyArray<Violation> => {
  const found = commentsAndCodeOf(one)
  return found === undefined ? [unknownFileType(one.file)] : [...found, ...invisibleCharactersIn(one)]
}

const read = readFiles.map((file) => ({ file, name: relative(root, file), text: ts.sys.readFile(file) ?? "" }))

const wholeTree = named.length === 0

const acrossFiles = wholeTree
  ? exportFindings(read.filter(({ file }) => isTypeScript(file))).map((finding): Violation => {
    const text = read.find(({ file }) => file === finding.file)?.text ?? ""
    const placed = violationAt({ ...finding, text })
    return finding.staleName === undefined ? placed : { ...placed, text: `${finding.staleName} is on the list of exceptions and needs none` }
  })
  : []

const inTheDocs: ReadonlyArray<Violation> = wholeTree
  ? await docsFindings({
    files: (tracked ?? []).filter((file) => isFile(resolve(root, file))),
    textOf: (file) => ts.sys.readFile(resolve(root, file)) ?? "",
    commandTree: commandTreeOfThisCheckout
  })
  : []

const violations = [...read.flatMap((one) => [...check(one), ...acrossFiles.filter((violation) => violation.file === one.name)]), ...inTheDocs]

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
