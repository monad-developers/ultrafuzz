import * as ts from "typescript"

type Title =
  | { readonly _tag: "Literal"; readonly text: string }
  | { readonly _tag: "Template"; readonly source: string; readonly fixedParts: ReadonlyArray<string> }
  | { readonly _tag: "Computed"; readonly source: string }

export interface Registration {
  readonly file: string
  readonly line: number
  readonly title: Title
  readonly text: string
}

interface TestFile {
  readonly path: string
  readonly text: string
}

const GROUP_FUNCTION = "describe"

const SPECIAL_IN_A_PATTERN = /[.*+?^${}()|[\]\\]/g

const titleOf = (node: ts.Expression, source: ts.SourceFile): Title => {
  if (ts.isStringLiteralLike(node)) return { _tag: "Literal", text: node.text }
  if (ts.isTemplateExpression(node)) {
    return { _tag: "Template", source: node.getText(source), fixedParts: [node.head.text, ...node.templateSpans.map((span) => span.literal.text)] }
  }
  return { _tag: "Computed", source: node.getText(source) }
}

const functionBodyOf = (node: ts.Expression | undefined): ts.ConciseBody | undefined =>
  node !== undefined && (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) ? node.body : undefined

export const registrationsIn = (file: TestFile): ReadonlyArray<Registration> => {
  const source = ts.createSourceFile(file.path, file.text, ts.ScriptTarget.Latest, true)
  const found: Array<Registration> = []

  const readCall = (call: ts.CallExpression): void => {
    const [title, run] = call.arguments
    const body = functionBodyOf(run)
    if (title === undefined || body === undefined) return
    if (ts.isIdentifier(call.expression) && call.expression.text === GROUP_FUNCTION) {
      readBody(body)
      return
    }
    found.push({
      file: file.path,
      line: source.getLineAndCharacterOfPosition(call.getStart(source)).line + 1,
      title: titleOf(title, source),
      text: call.getText(source)
    })
  }

  const readStatement = (statement: ts.Node): void => {
    if (ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression)) readCall(statement.expression)
    else if (ts.isBlock(statement)) statement.statements.forEach(readStatement)
    else if (ts.isIterationStatement(statement, false)) readStatement(statement.statement)
    else if (ts.isIfStatement(statement)) [statement.thenStatement, statement.elseStatement].forEach((branch) => branch === undefined ? undefined : readStatement(branch))
  }

  const readBody = (body: ts.ConciseBody): void => {
    if (ts.isBlock(body)) readStatement(body)
    else if (ts.isCallExpression(body)) readCall(body)
  }

  source.statements.forEach(readStatement)
  return found
}

export const keyOf = (title: Title): string => title._tag === "Literal" ? `Literal ${title.text}` : `${title._tag} ${title.source}`

export const written = (title: Title): string => title._tag === "Literal" ? title.text : title.source

export const names = (title: Title, name: string): boolean => {
  switch (title._tag) {
    case "Literal":
      return title.text === name
    case "Template":
      return new RegExp(`^${title.fixedParts.map((part) => part.replace(SPECIAL_IN_A_PATTERN, "\\$&")).join("[\\s\\S]*")}$`).test(name)
    case "Computed":
      return false
  }
}
