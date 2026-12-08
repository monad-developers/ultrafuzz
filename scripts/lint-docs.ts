import { posix } from "node:path"
import { Option, Schema } from "effect"
import type { CommandTree, Options } from "./command-tree"

type DocsRule = "no-missing-path" | "no-dead-link" | "no-unknown-name" | "no-unknown-command" | "no-unknown-option" | "no-stale-exception"

export interface DocsFinding {
  readonly rule: DocsRule
  readonly file: string
  readonly line: number
  readonly column: number
  readonly text: string
}

export interface Tree {
  readonly files: ReadonlyArray<string>
  readonly textOf: (file: string) => string
  readonly commandTree: () => Promise<CommandTree>
}

const README = "README.md"

const ROOT_OF_THE_PAGES = "docs/"

const MARKDOWN = ".md"

const PAGE_OF_THE_COMMAND_LINE = "docs/cli.md"

const MANIFEST = "package.json"

const LIST_OF_OTHER_NAMES = "docsNamesOfOtherPrograms"

const shellLanguages: ReadonlyArray<string> = ["sh", "bash", "shell"]

const startsOfACommandLine: ReadonlyArray<string> = ["ultrafuzz", "bun dist/cli.js"]

const endsOfACommandLine: ReadonlyArray<string> = ["--", "|", "||", "&&", ";"]

const START_OF_A_SHELL_COMMENT = "#"

const FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})\s*(\S*)/

const CODE_SPAN = /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g

const LINK = /\]\(([^()\s]+)\)/g

const LINK_OF_AN_HTML_TAG = /\b(?:src|href)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'<>]+))/g

const HEADING = /^ {0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$/

const LINK_IN_A_HEADING = /\[([^\]]*)\]\([^)]*\)/g

const NOT_PART_OF_AN_ANCHOR = /[^\p{L}\p{N}_ -]/gu

const ROW_OF_ONE_OPTION = /^\|\s*`([^`]+)`\s*\|\s*`(--[^`]+)`\s*\|/

const PLACE_OUTSIDE_THE_REPOSITORY = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i

const WORD_OF_A_COMMAND_LINE = /<[^>]*>|'[^']*'|"[^"]*"|\S+/g

const OPTION = /^--[A-Za-z0-9][A-Za-z0-9-]*/

const PLACEHOLDER = /^<.*>$/

const PATH = /^[^\s<>/]+\/[^\s<>]*$/

const WORD = /[A-Za-z_$][\w$]*/g

const DOTTED_NAME = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/

const CAMEL_CASE = /^[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+$/

const PASCAL_CASE = /^[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)*$/

const UPPER_SNAKE_CASE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/

const shapesOfAName: ReadonlyArray<RegExp> = [CAMEL_CASE, PASCAL_CASE, UPPER_SNAKE_CASE]

const Manifest = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))

const Names = Schema.Array(Schema.String)

type Block = "prose" | "shell" | "data"

interface Line {
  readonly number: number
  readonly text: string
  readonly block: Block
}

interface Fence {
  readonly mark: string
  readonly block: Block
}

interface Placed {
  readonly line: number
  readonly column: number
  readonly text: string
}

interface Page {
  readonly file: string
  readonly spans: ReadonlyArray<Placed>
  readonly links: ReadonlyArray<Placed>
  readonly shellLines: ReadonlyArray<Placed>
  readonly rowsOfOneOption: ReadonlyArray<Placed>
}

const isAPage = (file: string): boolean => file === README || (file.startsWith(ROOT_OF_THE_PAGES) && file.endsWith(MARKDOWN))

const linesOf = (text: string): ReadonlyArray<Line> => {
  const lines: Array<Line> = []
  let fence: Fence | undefined
  for (const [index, content] of text.split("\n").entries()) {
    const mark = FENCE.exec(content)
    if (fence === undefined) {
      if (mark === null) lines.push({ number: index + 1, text: content, block: "prose" })
      else fence = { mark: mark[1] ?? "", block: shellLanguages.includes(mark[2] ?? "") ? "shell" : "data" }
    } else if (mark !== null && mark[2] === "" && (mark[1] ?? "").startsWith(fence.mark)) fence = undefined
    else lines.push({ number: index + 1, text: content, block: fence.block })
  }
  return lines
}

const spansOf = (line: Line): ReadonlyArray<Placed> =>
  [...line.text.matchAll(CODE_SPAN)].map((match) => ({ line: line.number, column: match.index + 1, text: (match[2] ?? "").trim() }))

const linksOf = (line: Line): ReadonlyArray<Placed> => {
  const text = line.text.replace(CODE_SPAN, (span) => " ".repeat(span.length))
  return [LINK, LINK_OF_AN_HTML_TAG].flatMap((form) => [...text.matchAll(form)].map((match) => ({ line: line.number, column: match.index + 1, text: match[1] ?? match[2] ?? match[3] ?? "" })))
}

const rowOfOneOptionOf = (line: Line): ReadonlyArray<Placed> => {
  const row = ROW_OF_ONE_OPTION.exec(line.text)
  return row === null ? [] : [{ line: line.number, column: 1, text: `${row[1] ?? ""} ${row[2] ?? ""}` }]
}

const endsInAShellComment = (text: string): boolean => [...text.matchAll(WORD_OF_A_COMMAND_LINE)].some((word) => word[0].startsWith(START_OF_A_SHELL_COMMENT))

const shellLinesOf = (lines: ReadonlyArray<Line>): ReadonlyArray<Placed> => {
  const whole: Array<Placed> = []
  let open: Placed | undefined
  for (const line of lines) {
    const part = line.text.trim()
    const joined: Placed = open === undefined
      ? { line: line.number, column: line.text.length - line.text.trimStart().length + 1, text: part }
      : { ...open, text: `${open.text} ${part}` }
    if (part.endsWith("\\") && !endsInAShellComment(joined.text)) open = { ...joined, text: joined.text.slice(0, -1).trimEnd() }
    else {
      whole.push(joined)
      open = undefined
    }
  }
  return open === undefined ? whole : [...whole, open]
}

const anchorsOf = (lines: ReadonlyArray<Line>): ReadonlySet<string> => {
  const seen = new Map<string, number>()
  return new Set(lines.flatMap((line) => {
    const heading = line.block === "prose" ? HEADING.exec(line.text)?.[1] : undefined
    if (heading === undefined) return []
    const ofTheText = heading.replace(LINK_IN_A_HEADING, "$1").toLowerCase().replace(NOT_PART_OF_AN_ANCHOR, "").replaceAll(" ", "-")
    let anchor = ofTheText
    while (seen.has(anchor)) {
      const number = (seen.get(ofTheText) ?? 0) + 1
      seen.set(ofTheText, number)
      anchor = `${ofTheText}-${number}`
    }
    seen.set(anchor, 0)
    return [anchor]
  }))
}

const pageOf = (file: string, lines: ReadonlyArray<Line>): Page => {
  const prose = lines.filter((line) => line.block === "prose")
  return {
    file,
    spans: prose.flatMap(spansOf),
    links: prose.flatMap(linksOf),
    shellLines: shellLinesOf(lines.filter((line) => line.block === "shell")),
    rowsOfOneOption: prose.flatMap(rowOfOneOptionOf)
  }
}

const directoriesAbove = (file: string): ReadonlyArray<string> =>
  file.split("/").slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join("/"))

const namesIn = (span: string): ReadonlyArray<string> =>
  DOTTED_NAME.test(span) ? span.split(".").filter((part) => shapesOfAName.some((shape) => shape.test(part))) : []

const wordsIn = (text: string): ReadonlyArray<string> => text.match(WORD) ?? []

interface ListOfOtherNames {
  readonly names: ReadonlyArray<string>
  readonly manifestWithoutTheList: string
}

const listOfOtherNamesIn = (manifest: string): ListOfOtherNames => {
  const decoded = Schema.decodeUnknownOption(Manifest)(manifest)
  if (Option.isNone(decoded)) return { names: [], manifestWithoutTheList: manifest }
  const { [LIST_OF_OTHER_NAMES]: list, ...others } = decoded.value
  return { names: Option.getOrElse(Schema.decodeUnknownOption(Names)(list), () => []), manifestWithoutTheList: JSON.stringify(others) }
}

const placeOfTheEntry = (manifest: string, name: string): Placed => {
  const entry = manifest.indexOf(`"${name}"`, Math.max(manifest.indexOf(`"${LIST_OF_OTHER_NAMES}"`), 0))
  const before = manifest.slice(0, Math.max(entry, 0)).split("\n")
  return { line: before.length, column: (before.at(-1) ?? "").length + 1, text: name }
}

interface CommandLine {
  readonly words: ReadonlyArray<string>
  readonly form: "one-command" | "options-of-any-command"
}

const wordsOfACommandLine = (text: string): ReadonlyArray<string> => text.match(WORD_OF_A_COMMAND_LINE) ?? []

const afterTheStartOfACommandLine = (text: string): string | undefined => {
  const start = startsOfACommandLine.find((one) => text === one || text.startsWith(`${one} `))
  return start === undefined ? undefined : text.slice(start.length)
}

const namesAnOption = (text: string): boolean => wordsOfACommandLine(text).some((word) => OPTION.test(word))

const endsTheCommandLine = (word: string): boolean => endsOfACommandLine.includes(word) || word.startsWith(START_OF_A_SHELL_COMMENT)

interface UnknownWord {
  readonly rule: DocsRule
  readonly text: string
}

const unknownWordsOf = (commandLine: CommandLine, tree: CommandTree): ReadonlyArray<UnknownWord> => {
  const ofEveryCommand: Options = new Map([...tree.optionsOfCommand.values(), tree.globalOptions].flatMap((options) => [...options]))
  const end = commandLine.words.findIndex(endsTheCommandLine)
  const words = end < 0 ? commandLine.words : commandLine.words.slice(0, end)
  const command = commandLine.form === "one-command"
    ? words.find((word, index) => !word.startsWith("-") && ofEveryCommand.get(words[index - 1] ?? "") !== "takes-a-value")
    : undefined
  const ofTheCommand = command === undefined ? undefined : tree.optionsOfCommand.get(command)
  const isUnknownCommand = command !== undefined && ofTheCommand === undefined && !PLACEHOLDER.test(command)
  const known: Options = commandLine.form === "one-command" && (command === undefined || ofTheCommand !== undefined)
    ? new Map([...tree.globalOptions, ...(ofTheCommand ?? [])])
    : ofEveryCommand
  return [
    ...(isUnknownCommand ? [{ rule: "no-unknown-command" as const, text: command }] : []),
    ...words.flatMap((word) => OPTION.exec(word)?.[0] ?? []).filter((option) => !known.has(option)).map((text) => ({ rule: "no-unknown-option" as const, text }))
  ]
}

interface Site extends CommandLine {
  readonly file: string
  readonly place: Placed
}

const commandLinesOf = (page: Page, tree: CommandTree): ReadonlyArray<Site> => {
  const startsWithACommand = (text: string): boolean => tree.optionsOfCommand.has(wordsOfACommandLine(text)[0] ?? "")
  const written = [...page.spans, ...page.shellLines].flatMap((place): ReadonlyArray<Site> => {
    const rest = afterTheStartOfACommandLine(place.text)
    return rest === undefined ? [] : [{ file: page.file, place, words: wordsOfACommandLine(rest), form: "one-command" }]
  })
  const short = [...page.spans, ...page.rowsOfOneOption].flatMap((place): ReadonlyArray<Site> =>
    afterTheStartOfACommandLine(place.text) === undefined && startsWithACommand(place.text)
      ? [{ file: page.file, place, words: wordsOfACommandLine(place.text), form: "one-command" }]
      : []
  )
  const bare = page.file !== PAGE_OF_THE_COMMAND_LINE ? [] : page.spans.flatMap((place): ReadonlyArray<Site> =>
    OPTION.test(place.text) ? [{ file: page.file, place, words: wordsOfACommandLine(place.text), form: "options-of-any-command" }] : []
  )
  return [...written, ...short, ...bare]
}

const namesACommandLine = (page: Page): boolean =>
  page.rowsOfOneOption.length > 0 || [...page.spans, ...page.shellLines].some((place) => afterTheStartOfACommandLine(place.text) !== undefined || namesAnOption(place.text))

export const docsFindings = async (tree: Tree): Promise<ReadonlyArray<DocsFinding>> => {
  const files = new Set(tree.files)
  const directories = new Set(tree.files.flatMap(directoriesAbove))
  const linesByFile = new Map<string, ReadonlyArray<Line>>()
  const linesOfFile = (file: string): ReadonlyArray<Line> => {
    const lines = linesByFile.get(file) ?? linesOf(tree.textOf(file))
    linesByFile.set(file, lines)
    return lines
  }
  const pages = tree.files.filter(isAPage).map((file) => pageOf(file, linesOfFile(file)))
  const manifest = files.has(MANIFEST) ? tree.textOf(MANIFEST) : ""
  const listed = listOfOtherNamesIn(manifest)
  if (pages.length === 0 && listed.names.length === 0) return []

  const wordsOfTheTree = new Set(tree.files.filter((file) => !file.endsWith(MARKDOWN)).flatMap((file) => wordsIn(file === MANIFEST ? listed.manifestWithoutTheList : tree.textOf(file))))
  const namedByAPage = new Set(pages.flatMap((page) => page.spans.flatMap((span) => namesIn(span.text))))

  const isMissing = (path: string): boolean => {
    const name = path.endsWith("/") ? path.slice(0, -1) : path
    if (!name.includes("*")) return !files.has(name) && !directories.has(name)
    const pattern = new Bun.Glob(name)
    return !tree.files.some((file) => pattern.match(file))
  }

  const isAPathOfTheRepository = (span: string): boolean => PATH.test(span) && directories.has(span.slice(0, span.indexOf("/")))

  const resolves = (page: string, link: string): boolean => {
    const cut = link.indexOf("#")
    const path = cut < 0 ? link : link.slice(0, cut)
    const anchor = cut < 0 ? "" : link.slice(cut + 1)
    const joined = path === "" ? page : path.startsWith("/") ? posix.normalize(path.slice(1)) : posix.join(posix.dirname(page), path)
    const target = joined.endsWith("/") ? joined.slice(0, -1) : joined
    if (!files.has(target)) return anchor === "" && (directories.has(target) || target === ".")
    return anchor === "" || !target.endsWith(MARKDOWN) || anchorsOf(linesOfFile(target)).has(anchor)
  }

  const inPages = pages.flatMap((page): ReadonlyArray<DocsFinding> => [
    ...page.spans.filter((span) => isAPathOfTheRepository(span.text) && isMissing(span.text)).map((span) => ({ rule: "no-missing-path" as const, file: page.file, ...span })),
    ...page.links.filter((link) => !PLACE_OUTSIDE_THE_REPOSITORY.test(link.text) && !resolves(page.file, link.text)).map((link) => ({ rule: "no-dead-link" as const, file: page.file, ...link })),
    ...page.spans.flatMap((span) =>
      namesIn(span.text).filter((name) => !wordsOfTheTree.has(name) && !listed.names.includes(name)).map((name) => ({ rule: "no-unknown-name" as const, file: page.file, ...span, text: name }))
    )
  ])

  const commandTree = pages.some(namesACommandLine) ? await tree.commandTree() : undefined
  const inCommandLines = commandTree === undefined ? [] : pages.flatMap((page) => commandLinesOf(page, commandTree)).flatMap((site): ReadonlyArray<DocsFinding> =>
    unknownWordsOf(site, commandTree).map((unknown) => ({ file: site.file, ...site.place, ...unknown }))
  )

  const stale = listed.names.flatMap((name): ReadonlyArray<DocsFinding> => {
    const reason = !namedByAPage.has(name) ? "no page names it" : wordsOfTheTree.has(name) ? "the tree holds it" : undefined
    return reason === undefined ? [] : [{ rule: "no-stale-exception", file: MANIFEST, ...placeOfTheEntry(manifest, name), text: `${name} is in ${LIST_OF_OTHER_NAMES} and needs no entry: ${reason}` }]
  })

  const inOrder = [...inPages, ...inCommandLines].sort((one, other) => one.file.localeCompare(other.file) || one.line - other.line || one.column - other.column)
  return [...inOrder, ...stale]
}
