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

const exportsThatOnlyTestsImport: Readonly<Record<string, ReadonlyArray<string>>> = {
  "src/config.ts": ["BundledProfiles", "ConfigError"],
  "src/docker-cli.ts": ["DockerCliFailure"],
  "src/docker.ts": ["CleanupTimeLimit"],
  "src/engine.ts": ["FirstRetryDelayMs", "HostEnvironment", "WaitLimitValues", "WaitLimits", "WatchLimitValues", "WatchLimits"],
  "src/github.ts": ["PullRequestCreation"],
  "src/lock.ts": ["LockBusy"],
  "src/modal.ts": ["ModalFailure", "ModalSettings"],
  "src/output.ts": ["OutputFormat"],
  "src/subprocess.ts": ["KillGrace", "OutputWrite", "RunOptions", "SpawnError", "WriteError"],
  "src/worker.ts": ["WorkerLimits", "deadlines", "runWorker", "splitAtSafeCut", "workerEntry"]
}

const EVERY_NAME = "*"

const NO_IMPORTER: Importers = { inSource: false, elsewhere: false }

interface Exported {
  readonly name: string
  readonly span: Span
}

interface Importers {
  inSource: boolean
  elsewhere: boolean
}

const spanOf = (node: ts.Node): Span => ({ start: node.getStart(), end: node.end })

const isExported = (statement: ts.Statement): boolean =>
  ts.canHaveModifiers(statement) && (ts.getModifiers(statement) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)

const isDefault = (statement: ts.Statement): boolean =>
  ts.canHaveModifiers(statement) && (ts.getModifiers(statement) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)

const boundNames = (name: ts.BindingName): ReadonlyArray<ts.Identifier> =>
  ts.isIdentifier(name) ? [name] : name.elements.flatMap((element) => ts.isBindingElement(element) ? boundNames(element.name) : [])

const passedOn = (statement: ts.ExportDeclaration): ReadonlyArray<Exported> => {
  const clause = statement.exportClause
  if (clause === undefined) return [{ name: EVERY_NAME, span: spanOf(statement) }]
  if (!ts.isNamedExports(clause)) return [{ name: clause.name.text, span: spanOf(clause.name) }]
  return clause.elements.map((element) => ({ name: element.name.text, span: spanOf(element) }))
}

const exportsOf = (source: ts.SourceFile): ReadonlyArray<Exported> =>
  source.statements.flatMap((statement): ReadonlyArray<Exported> => {
    if (ts.isExportAssignment(statement)) return [{ name: "default", span: spanOf(statement) }]
    if (ts.isExportDeclaration(statement)) return passedOn(statement)
    if (!isExported(statement)) return []
    if (ts.isVariableStatement(statement)) {
      return statement.declarationList.declarations.flatMap((declaration) => boundNames(declaration.name).map((name) => ({ name: name.text, span: spanOf(name) })))
    }
    if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) && statement.name) {
      return [{ name: isDefault(statement) ? "default" : statement.name.text, span: spanOf(statement.name) }]
    }
    return []
  })

interface Use {
  readonly module: string
  readonly name: string
}

interface PassedOn extends Use {
  readonly as: string
}

interface Reads {
  readonly uses: ReadonlyArray<Use>
  readonly passedOn: ReadonlyArray<PassedOn>
}

const readsOf = (source: ts.SourceFile, moduleOf: (specifier: string) => string | undefined): Reads => {
  const uses: Array<Use> = []
  const passedOn: Array<PassedOn> = []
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
      const clause = node.exportClause
      if (module === undefined) return
      if (clause === undefined) passedOn.push({ module, name: EVERY_NAME, as: EVERY_NAME })
      else if (!ts.isNamedExports(clause)) passedOn.push({ module, name: EVERY_NAME, as: clause.name.text })
      else for (const element of clause.elements) passedOn.push({ module, name: (element.propertyName ?? element.name).text, as: element.name.text })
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
  return { uses, passedOn }
}

const SOURCE_EXTENSIONS: ReadonlyArray<string> = ["", ".ts", ".tsx", ".js", "/index.ts"]

export const exportFindings = (files: ReadonlyArray<ReadFile>): ReadonlyArray<ExportFinding> => {
  const known = new Map(files.map((read) => [read.file, read]))
  const sources = files.map((read) => ({ read, source: ts.createSourceFile(read.file, read.text, ts.ScriptTarget.ES2022, true) }))
  const importers = new Map<string, Importers>()
  const importersOf = (module: string, name: string): Importers => importers.get(`${module}\0${name}`) ?? NO_IMPORTER
  const namesImportedFrom = (module: string): ReadonlyArray<string> =>
    [...importers.keys()].flatMap((key) => key.startsWith(`${module}\0`) ? [key.slice(module.length + 1)] : [])
  const add = (to: Use, more: Importers): boolean => {
    const seen = importersOf(to.module, to.name)
    const both = { inSource: seen.inSource || more.inSource, elsewhere: seen.elsewhere || more.elsewhere }
    importers.set(`${to.module}\0${to.name}`, both)
    return both.inSource !== seen.inSource || both.elsewhere !== seen.elsewhere
  }
  const links: Array<PassedOn & { readonly through: string }> = []

  for (const { read, source } of sources) {
    const moduleOf = (specifier: string): string | undefined => {
      if (!specifier.startsWith(".")) return undefined
      const base = resolve(dirname(read.file), specifier)
      return SOURCE_EXTENSIONS.map((extension) => `${base}${extension}`).find((candidate) => known.has(candidate))
    }
    const reads = readsOf(source, moduleOf)
    for (const use of reads.uses) {
      if (use.module !== read.file) add(use, read.name.startsWith(SOURCE_ROOT) ? { inSource: true, elsewhere: false } : { inSource: false, elsewhere: true })
    }
    for (const link of reads.passedOn) links.push({ ...link, through: read.file })
  }

  const followLinksOnce = (): boolean =>
    links.map((link) => {
      const everyName = importersOf(link.through, EVERY_NAME)
      if (link.as !== EVERY_NAME) return [add(link, importersOf(link.through, link.as)), add(link, everyName)].includes(true)
      return namesImportedFrom(link.through).map((name) => add({ module: link.module, name }, importersOf(link.through, name))).includes(true)
    }).includes(true)
  while (followLinksOnce()) continue

  return sources.filter(({ read }) => read.name.startsWith(SOURCE_ROOT)).flatMap(({ read, source }) => {
    const exported = exportsOf(source)
    const excepted = exportsThatOnlyTestsImport[read.name] ?? []
    const everyName = importersOf(read.file, EVERY_NAME)
    const judged = exported.map((item) => {
      const names = item.name === EVERY_NAME ? namesImportedFrom(read.file) : [item.name]
      const named = names.map((name) => importersOf(read.file, name))
      const inSource = everyName.inSource || named.some((one) => one.inSource)
      const anywhere = inSource || everyName.elsewhere || named.some((one) => one.elsewhere)
      return { item, unused: !anywhere, onlyForTests: anywhere && !inSource }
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
