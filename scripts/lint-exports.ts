import { dirname, resolve } from "node:path"
import * as ts from "typescript"
import type { Span } from "./lint-comments"

export type ExportRule = "no-unused-export" | "no-test-only-export" | "no-stale-exception"

export interface ExportFinding {
  readonly rule: ExportRule
  readonly file: string
  readonly span: Span
  readonly staleName?: string
}

interface ReadFile {
  readonly file: string
  readonly name: string
  readonly text: string
}

const SOURCE_ROOT = "src/"

const exportsThatOnlyTestsCall: Readonly<Record<string, ReadonlyArray<string>>> = {
  "src/engine.ts": ["afterFailedPoll", "afterStatus"],
  "src/modal.ts": ["contextFreeDockerInstructions"],
  "src/reconciler.ts": ["reconcile"],
  "src/worker.ts": ["boundRecord", "deadlines", "nonemptyReport", "removeHarnessAutoDiscoveryInputs", "runWorker", "splitAtSafeCut", "workerEntry"]
}

const makersOfASeam: ReadonlyArray<string> = ["Context.Service", "Context.Reference"]

const makersOfATaggedError: ReadonlyArray<string> = ["Schema.TaggedError", "Data.TaggedError"]

const EVERY_NAME = "*"

type Kind = "value" | "seam" | "tagged-error" | "type"

interface Exported {
  readonly name: string
  readonly kind: Kind
  readonly span: Span
}

interface Importers {
  inSource: boolean
  elsewhere: boolean
}

const madeBy = (made: ts.Expression | undefined, makers: ReadonlyArray<string>): boolean =>
  made !== undefined && makers.some((maker) => made.getText().startsWith(maker))

const kindOf = (declared: ts.Node): Kind => {
  if (ts.isInterfaceDeclaration(declared) || ts.isTypeAliasDeclaration(declared)) return "type"
  const made = ts.isClassDeclaration(declared)
    ? declared.heritageClauses?.find((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression
    : ts.isVariableDeclaration(declared) ? declared.initializer : undefined
  if (madeBy(made, makersOfASeam)) return "seam"
  return madeBy(made, makersOfATaggedError) ? "tagged-error" : "value"
}

const spanOf = (node: ts.Node): Span => ({ start: node.getStart(), end: node.end })

const isExported = (statement: ts.Statement): boolean =>
  ts.canHaveModifiers(statement) && (ts.getModifiers(statement) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)

const isDefault = (statement: ts.Statement): boolean =>
  ts.canHaveModifiers(statement) && (ts.getModifiers(statement) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)

const boundNames = (name: ts.BindingName): ReadonlyArray<ts.Identifier> =>
  ts.isIdentifier(name) ? [name] : name.elements.flatMap((element) => ts.isBindingElement(element) ? boundNames(element.name) : [])

const declarationsOf = (source: ts.SourceFile): ReadonlyMap<string, ts.Node> => {
  const declared = new Map<string, ts.Node>()
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) for (const name of boundNames(declaration.name)) declared.set(name.text, declaration)
    } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) && statement.name) {
      declared.set(statement.name.text, statement)
    }
  }
  return declared
}

const exportsOf = (source: ts.SourceFile): ReadonlyArray<Exported> => {
  const declared = declarationsOf(source)
  return source.statements.flatMap((statement): ReadonlyArray<Exported> => {
    if (ts.isExportAssignment(statement)) return [{ name: "default", kind: "value", span: spanOf(statement) }]
    if (ts.isExportDeclaration(statement)) {
      if (statement.moduleSpecifier !== undefined || statement.exportClause === undefined || !ts.isNamedExports(statement.exportClause)) return []
      return statement.exportClause.elements.map((element) => {
        const local = declared.get((element.propertyName ?? element.name).text)
        return { name: element.name.text, kind: statement.isTypeOnly || element.isTypeOnly || local === undefined ? "type" : kindOf(local), span: spanOf(element) }
      })
    }
    if (!isExported(statement)) return []
    if (ts.isVariableStatement(statement)) {
      return statement.declarationList.declarations.flatMap((declaration) =>
        boundNames(declaration.name).map((name) => ({ name: name.text, kind: kindOf(declaration), span: spanOf(name) }))
      )
    }
    if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) && statement.name) {
      return [{ name: isDefault(statement) ? "default" : statement.name.text, kind: kindOf(statement), span: spanOf(statement.name) }]
    }
    return []
  })
}

interface Use {
  readonly module: string
  readonly name: string
}

const usesOf = (source: ts.SourceFile, moduleOf: (specifier: string) => string | undefined): ReadonlyArray<Use> => {
  const uses: Array<Use> = []
  const namespaces = new Map<string, string>()
  const loadedLater: Array<string> = []
  const membersNamed = new Set<string>()

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const module = moduleOf(node.moduleSpecifier.text)
      const clause = node.importClause
      if (module !== undefined && clause !== undefined) {
        if (clause.name !== undefined) uses.push({ module, name: "default" })
        const bindings = clause.namedBindings
        if (bindings !== undefined && ts.isNamespaceImport(bindings)) namespaces.set(bindings.name.text, module)
        if (bindings !== undefined && ts.isNamedImports(bindings)) for (const element of bindings.elements) uses.push({ module, name: (element.propertyName ?? element.name).text })
      }
      return
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      const module = moduleOf(node.moduleSpecifier.text)
      if (module !== undefined) {
        const named = node.exportClause !== undefined && ts.isNamedExports(node.exportClause) ? node.exportClause.elements.map((element) => (element.propertyName ?? element.name).text) : [EVERY_NAME]
        for (const name of named) uses.push({ module, name })
      }
      return
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [specifier] = node.arguments
      const module = specifier !== undefined && ts.isStringLiteralLike(specifier) ? moduleOf(specifier.text) : undefined
      if (module !== undefined) loadedLater.push(module)
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      const module = moduleOf(node.argument.literal.text)
      if (module !== undefined) uses.push({ module, name: node.qualifier === undefined ? EVERY_NAME : node.qualifier.getText().split(".")[0] ?? EVERY_NAME })
    }
    if (ts.isPropertyAccessExpression(node)) membersNamed.add(node.name.text)
    if (ts.isBindingElement(node)) membersNamed.add((node.propertyName ?? node.name).getText())
    if (ts.isIdentifier(node)) {
      const module = namespaces.get(node.text)
      const holder = node.parent
      if (module !== undefined) {
        if (ts.isPropertyAccessExpression(holder) && holder.expression === node) uses.push({ module, name: holder.name.text })
        else if (ts.isQualifiedName(holder) && holder.left === node) uses.push({ module, name: holder.right.text })
        else if (!ts.isNamespaceImport(holder)) uses.push({ module, name: EVERY_NAME })
      }
    }
    for (const child of node.getChildren(source)) visit(child)
  }

  visit(source)
  for (const module of loadedLater) for (const name of membersNamed) uses.push({ module, name })
  return uses
}

const SOURCE_EXTENSIONS: ReadonlyArray<string> = ["", ".ts", ".tsx", ".js", "/index.ts"]

export const exportFindings = (files: ReadonlyArray<ReadFile>): ReadonlyArray<ExportFinding> => {
  const known = new Map(files.map((read) => [read.file, read]))
  const sources = files.map((read) => ({ read, source: ts.createSourceFile(read.file, read.text, ts.ScriptTarget.ES2022, true) }))
  const importers = new Map<string, Importers>()
  const importersOf = (module: string, name: string): Importers => importers.get(`${module}\0${name}`) ?? { inSource: false, elsewhere: false }

  for (const { read, source } of sources) {
    const moduleOf = (specifier: string): string | undefined => {
      if (!specifier.startsWith(".")) return undefined
      const base = resolve(dirname(read.file), specifier)
      return SOURCE_EXTENSIONS.map((extension) => `${base}${extension}`).find((candidate) => known.has(candidate))
    }
    for (const use of usesOf(source, moduleOf)) {
      if (use.module === read.file) continue
      const seen = importersOf(use.module, use.name)
      importers.set(`${use.module}\0${use.name}`, read.name.startsWith(SOURCE_ROOT) ? { ...seen, inSource: true } : { ...seen, elsewhere: true })
    }
  }

  return sources.filter(({ read }) => read.name.startsWith(SOURCE_ROOT)).flatMap(({ read, source }) => {
    const exported = exportsOf(source)
    const excepted = exportsThatOnlyTestsCall[read.name] ?? []
    const everyName = importersOf(read.file, EVERY_NAME)
    const judged = exported.map((item) => {
      const named = importersOf(read.file, item.name)
      const inSource = named.inSource || everyName.inSource
      const anywhere = inSource || named.elsewhere || everyName.elsewhere
      return { item, unused: !anywhere, onlyForTests: anywhere && !inSource && item.kind === "value" }
    })
    const stale = excepted.filter((name) => !judged.some((one) => one.item.name === name && one.onlyForTests))
    return [
      ...judged.flatMap(({ item, unused, onlyForTests }): ReadonlyArray<ExportFinding> => {
        if (unused) return [{ rule: "no-unused-export", file: read.file, span: item.span }]
        return onlyForTests && !excepted.includes(item.name) ? [{ rule: "no-test-only-export", file: read.file, span: item.span }] : []
      }),
      ...stale.map((staleName): ExportFinding => ({ rule: "no-stale-exception", file: read.file, span: { start: 0, end: 0 }, staleName }))
    ]
  })
}
