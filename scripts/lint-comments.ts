import * as ts from "typescript"

export interface Span {
  readonly start: number
  readonly end: number
}

export type TextSyntax = "json" | "yaml" | "dockerfile" | "shell" | "ignore-file" | "codeowners" | "xml"

interface Line {
  readonly start: number
  readonly text: string
}

const linesOf = (text: string, offset = 0): ReadonlyArray<Line> => {
  const lines: Array<Line> = []
  let start = 0
  for (const line of text.split("\n")) {
    lines.push({ start: offset + start, text: line })
    start += line.length + 1
  }
  return lines
}

const indentOf = (line: string): number => line.length - line.trimStart().length

const toEndOfLine = (line: Line, column: number): Span => ({ start: line.start + column, end: line.start + line.text.trimEnd().length })

const WORD_BREAK_OF_SHELL = /[\s;|&(]/

const HEREDOC = /(?<!<)<<(?!<)-?\s*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1(?=$|[\s;&|<>()])/g

interface Place {
  readonly text: string
  readonly column: number
}

interface Bracket {
  readonly opensAt: (place: Place) => boolean
  readonly deeper: string
  readonly closes: string
}

const opensWith = (opener: string) => ({ text, column }: Place): boolean => text.startsWith(opener, column)

const NAME_THAT_STARTS_A_WORD = /(?:^|[\s;|&(])[A-Za-z_][A-Za-z0-9_]*$/

const BRACKETS_WITHOUT_HEREDOCS: ReadonlyArray<Bracket> = [
  { opensAt: opensWith("(("), deeper: "(", closes: ")" },
  { opensAt: opensWith("$["), deeper: "[", closes: "]" },
  { opensAt: opensWith("${"), deeper: "${", closes: "}" },
  { opensAt: ({ text, column }) => text[column] === "[" && NAME_THAT_STARTS_A_WORD.test(text.slice(0, column)), deeper: "[", closes: "]" }
]

interface OpenBracket {
  readonly form: Bracket
  readonly depth: number
}

const afterCharacterOf = ({ form, depth }: OpenBracket, { text, column }: Place): OpenBracket | undefined => {
  if (text.startsWith(form.closes, column)) return depth > 1 ? { form, depth: depth - 1 } : undefined
  if (text.startsWith(form.deeper, column)) return { form, depth: depth + 1 }
  return { form, depth }
}

const bracketOpenAfter = (place: Place): OpenBracket | undefined => {
  const form = BRACKETS_WITHOUT_HEREDOCS.find((bracket) => bracket.opensAt(place))
  return form === undefined ? undefined : afterCharacterOf({ form, depth: 0 }, place)
}

const delimitersOfHeredocs = (operators: string): ReadonlyArray<string> =>
  [...operators.matchAll(HEREDOC)].flatMap((match) => match[2] === undefined ? [] : [match[2]])

type Quote = "'" | "\"" | undefined

interface Inside {
  readonly quote: Quote
  readonly bracket: OpenBracket | undefined
}

const INSIDE_NOTHING: Inside = { quote: undefined, bracket: undefined }

const isInsideNothing = ({ quote, bracket }: Inside): boolean => quote === undefined && bracket === undefined

interface StartOfShellLine {
  readonly from: number
  readonly inside: Inside
}

interface ShellLine {
  readonly comment: number | undefined
  readonly inside: Inside
  readonly operators: string
}

const asNoOperator = (character: string): string => character === "<" ? " " : character

const readShellLine = (text: string, start: StartOfShellLine): ShellLine => {
  const operators = [text.slice(0, start.from)]
  let { quote, bracket } = start.inside
  for (let column = start.from; column < text.length; column++) {
    const character = text[column] ?? ""
    if (quote === "'") {
      if (character === "'") quote = undefined
      operators.push(asNoOperator(character))
    } else if (character === "\\") {
      operators.push(character, asNoOperator(text[++column] ?? ""))
    } else if (quote === "\"") {
      if (character === "\"") quote = undefined
      operators.push(asNoOperator(character))
    } else if (character === "'" || character === "\"") {
      quote = character
      operators.push(character)
    } else if (character === "#" && column > start.from && WORD_BREAK_OF_SHELL.test(text[column - 1] ?? "")) {
      return { comment: column, inside: { quote, bracket }, operators: operators.join("") }
    } else if (bracket === undefined) {
      bracket = bracketOpenAfter({ text, column })
      operators.push(character)
    } else {
      bracket = afterCharacterOf(bracket, { text, column })
      operators.push(asNoOperator(character))
    }
  }
  return { comment: undefined, inside: { quote, bracket }, operators: operators.join("") }
}

interface ShellReading {
  readonly heredocs: "read-here" | "left-to-the-caller"
  readonly shebang: "on-the-first-line" | "nowhere"
}

const AS_A_SCRIPT_FILE: ShellReading = { heredocs: "read-here", shebang: "on-the-first-line" }

const shellComments = (lines: ReadonlyArray<Line>, reading: ShellReading = AS_A_SCRIPT_FILE): ReadonlyArray<Span> => {
  const found: Array<Span> = []
  const openHeredocs: Array<string> = []
  let inside = INSIDE_NOTHING
  lines.forEach((line, index) => {
    const heredoc = openHeredocs[0]
    if (heredoc !== undefined) {
      if (line.text.replace(/^\t+/, "") === heredoc) openHeredocs.shift()
      return
    }
    const first = indentOf(line.text)
    const isShebang = reading.shebang === "on-the-first-line" && index === 0 && line.text.startsWith("#!")
    if (line.text[first] === "#" && !isShebang) {
      found.push(toEndOfLine(line, first))
      if (inside.quote === undefined) return
    }
    if (isShebang) return
    const read = readShellLine(line.text, { from: first, inside })
    inside = read.inside
    if (read.comment !== undefined) found.push(toEndOfLine(line, read.comment))
    else if (isInsideNothing(inside) && reading.heredocs === "read-here") openHeredocs.push(...delimitersOfHeredocs(read.operators))
  })
  return found
}

const heredocsOfInstruction = (instruction: ReadonlyArray<Line>): ReadonlyArray<string> => {
  let inside = INSIDE_NOTHING
  return instruction.flatMap((part) => {
    const read = readShellLine(part.text, { from: indentOf(part.text), inside })
    inside = read.inside
    return delimitersOfHeredocs(read.operators)
  })
}

const PARSER_DIRECTIVE = /^#\s*(?:syntax|escape|check)\s*=/i

const RUN_INSTRUCTION = /^\s*RUN\s/i

const RUN_OF_A_HEREDOC = /^\s*RUN\s+(?:--\S+\s+)*<</i

const CONTINUES_ON_THE_NEXT_LINE = /\\\s*$/

const dockerfileComments = (lines: ReadonlyArray<Line>): ReadonlyArray<Span> => {
  const found: Array<Span> = []
  let directivesMayFollow = true
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (line === undefined) break
    index++
    const first = indentOf(line.text)
    if (line.text[first] === "#") {
      if (!(directivesMayFollow && PARSER_DIRECTIVE.test(line.text))) {
        found.push(toEndOfLine(line, first))
        directivesMayFollow = false
      }
      continue
    }
    directivesMayFollow = false
    const instruction = [line]
    while (index < lines.length && CONTINUES_ON_THE_NEXT_LINE.test(instruction.at(-1)?.text ?? "")) {
      const next = lines[index]
      if (next === undefined) break
      index++
      if (next.text[indentOf(next.text)] === "#") found.push(toEndOfLine(next, indentOf(next.text)))
      else instruction.push(next)
    }
    if (RUN_INSTRUCTION.test(line.text)) found.push(...shellComments(instruction, { heredocs: "left-to-the-caller", shebang: "nowhere" }))
    const bodyIsAScript = RUN_OF_A_HEREDOC.test(line.text)
    for (const delimiter of heredocsOfInstruction(instruction)) {
      const body: Array<Line> = []
      while (index < lines.length && lines[index]?.text.replace(/^\t+/, "") !== delimiter) {
        const inside = lines[index]
        if (inside !== undefined) body.push(inside)
        index++
      }
      index++
      if (bodyIsAScript || body[0]?.text.startsWith("#!")) found.push(...shellComments(body))
    }
  }
  return found
}

const BLOCK_SCALAR = /^(\s*(?:-\s+)*)(?:(["']?)([^"'#:]+)\2\s*:\s+)?[|>][+-]?([0-9]?)[+-]?\s*(?:#.*)?$/

const indentOfFirstText = (lines: ReadonlyArray<Line>): number => indentOf(lines.find((line) => line.text.trim() !== "")?.text ?? "")

const withoutIndent = (lines: ReadonlyArray<Line>, indent: number): ReadonlyArray<Line> =>
  lines.map((line) => {
    const taken = Math.min(indent, indentOf(line.text))
    return { start: line.start + taken, text: line.text.slice(taken) }
  })

const QUOTE_MAY_OPEN_AFTER_IN_YAML = /[:\-[{,]/

const yamlComments = (lines: ReadonlyArray<Line>): ReadonlyArray<Span> => {
  const found: Array<Span> = []
  let quote: "'" | "\"" | undefined
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (line === undefined) break
    index++
    let lastSolid = ""
    let comment: number | undefined
    for (let column = 0; column < line.text.length && comment === undefined; column++) {
      const character = line.text[column] ?? ""
      if (quote === "'") {
        if (character === "'") {
          if (line.text[column + 1] === "'") column++
          else quote = undefined
        }
      } else if (quote === "\"") {
        if (character === "\\") column++
        else if (character === "\"") quote = undefined
      } else if ((character === "'" || character === "\"") && (lastSolid === "" || QUOTE_MAY_OPEN_AFTER_IN_YAML.test(lastSolid)) && /[\s[{,]/.test(line.text[column - 1] ?? " ")) {
        quote = character
      } else if (character === "#" && /\s/.test(line.text[column - 1] ?? " ")) {
        comment = column
      }
      if (/\S/.test(character)) lastSolid = character
    }
    if (comment !== undefined) found.push(toEndOfLine(line, comment))
    const block = quote === undefined ? BLOCK_SCALAR.exec(line.text) : null
    if (block === null) continue
    const [, lead = "", , key, indentGiven = ""] = block
    const parentIndent = key === undefined ? Math.max(lead.trimEnd().length - 1, 0) : lead.length
    const body: Array<Line> = []
    while (index < lines.length) {
      const inside = lines[index]
      if (inside === undefined || (inside.text.trim() !== "" && indentOf(inside.text) <= parentIndent)) break
      body.push(inside)
      index++
    }
    const indent = indentGiven === "" ? indentOfFirstText(body) : parentIndent + Number(indentGiven)
    if (key === "run") found.push(...shellComments(withoutIndent(body, indent), { heredocs: "read-here", shebang: "nowhere" }))
  }
  return found
}

const ignoreFileComments = (lines: ReadonlyArray<Line>): ReadonlyArray<Span> =>
  lines.flatMap((line) => line.text.startsWith("#") ? [toEndOfLine(line, 0)] : [])

const codeownersComments = (lines: ReadonlyArray<Line>): ReadonlyArray<Span> =>
  lines.flatMap((line) => {
    const hash = /(?:^|\s)#/.exec(line.text)
    return hash === null ? [] : [toEndOfLine(line, hash.index + hash[0].length - 1)]
  })

const xmlComments = (text: string): ReadonlyArray<Span> =>
  [...text.matchAll(/<!--[\s\S]*?(?:-->|$)/g)].map((match) => ({ start: match.index, end: match.index + match[0].length }))

const jsonComments = (text: string): ReadonlyArray<Span> => {
  const found: Array<Span> = []
  const scanner = ts.createScanner(ts.ScriptTarget.ES2022, false, ts.LanguageVariant.Standard, text)
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
      found.push({ start: scanner.getTokenStart(), end: scanner.getTokenEnd() })
    }
  }
  return found
}

export const commentsIn = (syntax: TextSyntax, text: string): ReadonlyArray<Span> => {
  switch (syntax) {
    case "json":
      return jsonComments(text)
    case "xml":
      return xmlComments(text)
    case "yaml":
      return yamlComments(linesOf(text))
    case "dockerfile":
      return dockerfileComments(linesOf(text))
    case "shell":
      return shellComments(linesOf(text))
    case "ignore-file":
      return ignoreFileComments(linesOf(text))
    case "codeowners":
      return codeownersComments(linesOf(text))
    default:
      return syntax satisfies never
  }
}
