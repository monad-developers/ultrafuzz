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

const HEREDOC = /(?<!<)<<(?!<)-?\s*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/g

interface Arithmetic {
  readonly opens: string
  readonly deeper: string
  readonly closes: string
}

const ARITHMETIC_FORMS: ReadonlyArray<Arithmetic> = [
  { opens: "((", deeper: "(", closes: ")" },
  { opens: "$[", deeper: "[", closes: "]" }
]

interface OpenArithmetic {
  readonly form: Arithmetic
  readonly opensAt: number
}

const firstArithmetic = (line: string): OpenArithmetic | undefined =>
  ARITHMETIC_FORMS
    .map((form) => ({ form, opensAt: line.indexOf(form.opens) }))
    .filter((open) => open.opensAt >= 0)
    .sort((one, other) => one.opensAt - other.opensAt)[0]

const endOfArithmetic = (line: string, { form, opensAt }: OpenArithmetic): number => {
  let depth = 0
  for (let column = opensAt; column < line.length; column++) {
    if (line[column] === form.deeper) depth++
    else if (line[column] === form.closes && --depth === 0) return column + 1
  }
  return line.length
}

const withoutArithmetic = (line: string): string => {
  const open = firstArithmetic(line)
  if (open === undefined) return line
  return line.slice(0, open.opensAt) + withoutArithmetic(line.slice(endOfArithmetic(line, open)))
}

const delimitersOfHeredocs = (operators: string): ReadonlyArray<string> =>
  [...withoutArithmetic(operators).matchAll(HEREDOC)].flatMap((match) => match[2] === undefined ? [] : [match[2]])

type Quote = "'" | "\"" | undefined

interface StartOfShellLine {
  readonly from: number
  readonly quote: Quote
}

interface ShellLine {
  readonly comment: number | undefined
  readonly quote: Quote
  readonly operators: string
}

const asNoOperator = (character: string): string => character === "<" ? " " : character

const readShellLine = (text: string, start: StartOfShellLine): ShellLine => {
  const operators = [text.slice(0, start.from)]
  let quote = start.quote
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
      return { comment: column, quote, operators: operators.join("") }
    } else {
      operators.push(character)
    }
  }
  return { comment: undefined, quote, operators: operators.join("") }
}

interface ShellReading {
  readonly heredocs: "read-here" | "left-to-the-caller"
}

const shellComments = (lines: ReadonlyArray<Line>, reading: ShellReading = { heredocs: "read-here" }): ReadonlyArray<Span> => {
  const found: Array<Span> = []
  const openHeredocs: Array<string> = []
  let quote: Quote
  lines.forEach((line, index) => {
    const heredoc = openHeredocs[0]
    if (heredoc !== undefined) {
      if (line.text.replace(/^\t+/, "") === heredoc) openHeredocs.shift()
      return
    }
    const first = indentOf(line.text)
    const isShebang = index === 0 && line.text.startsWith("#!")
    if (line.text[first] === "#" && !isShebang) {
      found.push(toEndOfLine(line, first))
      if (quote === undefined) return
    }
    if (isShebang) return
    const read = readShellLine(line.text, { from: first, quote })
    quote = read.quote
    if (read.comment !== undefined) found.push(toEndOfLine(line, read.comment))
    else if (quote === undefined && reading.heredocs === "read-here") openHeredocs.push(...delimitersOfHeredocs(read.operators))
  })
  return found
}

const heredocsOfInstruction = (instruction: ReadonlyArray<Line>): ReadonlyArray<string> => {
  let quote: Quote
  return instruction.flatMap((part) => {
    const read = readShellLine(part.text, { from: indentOf(part.text), quote })
    quote = read.quote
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
    if (RUN_INSTRUCTION.test(line.text)) found.push(...shellComments(instruction, { heredocs: "left-to-the-caller" }))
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

const BLOCK_SCALAR = /^(\s*(?:-\s+)*)(?:(["']?)([^"'#:]+)\2\s*:\s+)?[|>][+-]?[0-9]?[+-]?\s*(?:#.*)?$/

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
    const [, lead = "", , key] = block
    const parentIndent = key === undefined ? Math.max(lead.trimEnd().length - 1, 0) : lead.length
    const body: Array<Line> = []
    while (index < lines.length) {
      const inside = lines[index]
      if (inside === undefined || (inside.text.trim() !== "" && indentOf(inside.text) <= parentIndent)) break
      body.push(inside)
      index++
    }
    if (key === "run") found.push(...shellComments(body))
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
