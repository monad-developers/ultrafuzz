import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Subprocess } from "../src/subprocess"
import * as it from "./support/effect"
import { at, type Files, found, foundInWorkTree } from "./support/lint"

const live = it.liveLayer(Layer.mergeAll(Subprocess.layer, BunFileSystem.layer))

const READS_THE_COMMAND_TREE = 60_000

const PAGE = "docs/page.md"
const OTHER_PAGE = "docs/internals/other.md"
const REFERENCE = "docs/cli.md"
const MANIFEST = "package.json"

const TREE: Files = {
  "src/ledger.ts": ["const firstRetryDelay = 1", "class RunLedger {}", "const RETRY_LIMIT_MS = 2", "void [firstRetryDelay, RunLedger, RETRY_LIMIT_MS]"],
  "tests/ledger.test.ts": ["void 42"],
  ".github/workflows/check.yml": ["name: Check", "env:", "  LEDGER_TEST_HOME: here"],
  "limits.json": [`{ "ledgerLimit": "RunLedgerEntry" }`],
  "docs/assets/chart.svg": [`<svg xmlns="http://www.w3.org/2000/svg"></svg>`]
}

const FENCE = "```"

const inPage = (rule: string) => (line: number, text: string) => at({ rule, file: PAGE, line, text })

const missingPath = inPage("no-missing-path")
const deadLink = inPage("no-dead-link")
const unknownName = inPage("no-unknown-name")
const unknownCommand = inPage("no-unknown-command")
const unknownOption = inPage("no-unknown-option")

live("a path in backquotes that starts with a directory of the repository is reported when Git knows no such file, no such directory and no file that fits the pattern", () =>
  Effect.gen(function*() {
    const violations = yield* foundInWorkTree({
      ...TREE,
      [PAGE]: ["The files `src/gone.ts`, `src/gone/`, `tests/gone` and `.github/workflows/gone.yml`.", "", "The patterns `tests/*.js` and `docs/**/gone.md`."]
    })
    expect(violations).toEqual([
      missingPath(1, "src/gone.ts"),
      missingPath(1, "src/gone/"),
      missingPath(1, "tests/gone"),
      missingPath(1, ".github/workflows/gone.yml"),
      missingPath(3, "tests/*.js"),
      missingPath(3, "docs/**/gone.md")
    ])
  }))

live("a path in backquotes passes as a file, as a directory and as a pattern that fits a file, and a text that starts with no directory of the repository, a path with a placeholder, a path with a space and a path in a fenced block are not read, also in a block that holds a shorter fence or the first line of another block", () =>
  Effect.gen(function*() {
    const violations = yield* foundInWorkTree({
      ...TREE,
      [PAGE]: [
        "The files `src/ledger.ts`, `.github/workflows/check.yml` and `docs/page.md`, the directories `src/`, `.github/workflows` and `docs/assets/`.",
        "The patterns `tests/*.test.ts`, `src/**` and `docs/**/*.svg`.",
        "Not read: `dist/cli.js`, `raw/report.md`, `~/src/gone.ts`, `src/<module>.ts`, `src/gone.ts and more`, `src`.",
        "",
        `${FENCE}text`,
        "`src/gone.ts`",
        FENCE,
        "",
        `${FENCE}${FENCE}text`,
        `${FENCE}sh`,
        "`src/gone.ts`",
        FENCE,
        "`src/gone.ts`",
        `${FENCE}${FENCE}`,
        "",
        `${FENCE}text`,
        `${FENCE}sh`,
        "`src/gone.ts`",
        FENCE
      ]
    })
    expect(violations).toEqual([])
  }))

live("a fenced block whose first line holds more words behind its first word is a fenced block too: a path in it is not read, the text behind its last line is read, its first word alone makes it a shell block, a fence of tildes takes a backquote in these words, and such a line in a block does not end the block", () =>
  Effect.gen(function*() {
    const violations = yield* foundInWorkTree({
      ...TREE,
      [PAGE]: [
        `${FENCE}ts example`,
        "`src/gone.ts`",
        FENCE,
        "",
        "The file `src/gone/behind.ts`.",
        "",
        `${FENCE}sh title of the example`,
        "ultrafuzz frobnicate",
        FENCE,
        "",
        "~~~text with a ` backquote",
        "`src/gone.ts`",
        "~~~",
        "",
        `${FENCE}text`,
        `${FENCE}sh example`,
        "`src/gone.ts`",
        FENCE,
        "",
        "The file `src/gone/last.ts`."
      ]
    })
    expect(violations).toEqual([missingPath(5, "src/gone/behind.ts"), unknownCommand(8, "frobnicate"), missingPath(20, "src/gone/last.ts")])
  }), READS_THE_COMMAND_TREE)

live("a link is reported when its file is not in the repository or when no heading of the page gives its anchor, also for a heading in a fenced block, in a Markdown link, in an image and in the src and href of an HTML tag, in the README and under docs", () =>
  Effect.gen(function*() {
    const violations = yield* foundInWorkTree({
      ...TREE,
      "README.md": ["# Fixture", "", "[page](docs/gone.md) and [part](docs/page.md#gone)."],
      [OTHER_PAGE]: ["# Other", "", "## Part one"],
      [PAGE]: [
        "# Page",
        "",
        "[file](gone.md), [below](internals/gone.md), [outside](../../outside.md) and [directory](internals/#part-one).",
        "[here](#gone), [case](#Page), [there](internals/other.md#gone) and [second](internals/other.md#part-one-1).",
        `![chart](assets/gone.svg) <img src="assets/gone.svg" /> <a href="gone.md#page">text</a>`,
        "",
        `${FENCE}text`,
        "## Fenced",
        FENCE,
        "",
        "[a heading in a fenced block](#fenced)"
      ]
    })
    expect(violations).toEqual([
      deadLink(3, "gone.md"),
      deadLink(3, "internals/gone.md"),
      deadLink(3, "../../outside.md"),
      deadLink(3, "internals/#part-one"),
      deadLink(4, "#gone"),
      deadLink(4, "#Page"),
      deadLink(4, "internals/other.md#gone"),
      deadLink(4, "internals/other.md#part-one-1"),
      deadLink(5, "assets/gone.svg"),
      deadLink(5, "assets/gone.svg"),
      deadLink(5, "gone.md#page"),
      deadLink(11, "#fenced"),
      at({ rule: "no-dead-link", file: "README.md", line: 3, text: "docs/gone.md" }),
      at({ rule: "no-dead-link", file: "README.md", line: 3, text: "docs/page.md#gone" })
    ])
  }))

live("a link passes to a file, to a directory and to the anchor of a heading, also of a heading with code and punctuation and of the second heading with one text, and a link to another site, an anchor in a file that is not Markdown and a link in a code span or in a fenced block are not read", () =>
  Effect.gen(function*() {
    const violations = yield* foundInWorkTree({
      ...TREE,
      "README.md": ["# Fixture", "", "[page](docs/page.md#twice-1) and [directory](docs/internals/)."],
      [OTHER_PAGE]: ["# Other", "", "## Part one", "", "[up](../page.md#page), [root](/docs/page.md#twice) and [here](#part-one)."],
      [PAGE]: [
        "# Page",
        "",
        "## Rules of the `lint`, step 2 (and more)",
        "",
        "## Twice",
        "",
        "## Twice",
        "",
        `${FENCE}text`,
        "[fenced](gone.md)",
        FENCE,
        "",
        "[top](#page), [code](#rules-of-the-lint-step-2-and-more), [first](#twice) and [second](#twice-1).",
        "[file](internals/other.md), [part](internals/other.md#part-one), [directory](internals/) and [readme](../README.md#fixture).",
        "[source](../src/ledger.ts#L1), [site](https://example.invalid/gone.md#gone) and [mail](mailto:someone@example.invalid).",
        `![chart](assets/chart.svg) <img src="assets/chart.svg" /> <a href="internals/other.md#part-one">text</a>`,
        "The text `[code](gone.md)`."
      ]
    })
    expect(violations).toEqual([])
  }))

live("a link passes to the anchor of a heading whose own anchor an earlier heading already has: the number behind the anchor goes up until no earlier heading has the result, no later heading gets that result again, and a link to a number that no heading gets is reported", () =>
  Effect.gen(function*() {
    const violations = yield* foundInWorkTree({
      ...TREE,
      [OTHER_PAGE]: ["# Other", "", "## Part", "", "## Part", "", "## Part-1"],
      [PAGE]: [
        "# Page",
        "",
        "## Part",
        "",
        "## Part",
        "",
        "## Part 1",
        "",
        "## Part-1",
        "",
        "## Part",
        "",
        "[first](#part), [second](#part-1), [third](#part-1-1), [fourth](#part-1-2) and [fifth](#part-2).",
        "[first](internals/other.md#part), [second](internals/other.md#part-1) and [third](internals/other.md#part-1-1).",
        "[none](#part-3) and [none](internals/other.md#part-2)."
      ]
    })
    expect(violations).toEqual([deadLink(15, "#part-3"), deadLink(15, "internals/other.md#part-2")])
  }))

live("a name in backquotes in camel case, in Pascal case or in upper case with an underscore is reported when no file of the tree other than Markdown holds it, also as one part of a dotted name", () =>
  Effect.gen(function*() {
    const violations = yield* foundInWorkTree({
      ...TREE,
      "notes.md": ["secondRetryDelay"],
      [PAGE]: ["The names `secondRetryDelay`, `RunLedgerBook`, `Ledger` and `RETRY_LIMIT_SECONDS`.", "", "The members `RunLedger.entryCount` and `RunLedgerBook.firstRetryDelay`."]
    })
    expect(violations).toEqual([
      unknownName(1, "secondRetryDelay"),
      unknownName(1, "RunLedgerBook"),
      unknownName(1, "Ledger"),
      unknownName(1, "RETRY_LIMIT_SECONDS"),
      unknownName(3, "entryCount"),
      unknownName(3, "RunLedgerBook")
    ])
  }))

live("a name passes when a file of the tree holds it as a word, in code or in data, or when it is on the list of names of other programs, and a word in one case, a text that is more than a name and a name in a fenced block are not read", () =>
  Effect.gen(function*() {
    const violations = yield* foundInWorkTree({
      ...TREE,
      [MANIFEST]: [`{ "name": "fixture", "docsNamesOfOtherPrograms": ["openLedger", "LEDGER_OF_ANOTHER_PROGRAM"] }`],
      [PAGE]: [
        "In code: `firstRetryDelay`, `RunLedger`, `RETRY_LIMIT_MS` and `RunLedger.firstRetryDelay`.",
        "In data: `ledgerLimit`, `RunLedgerEntry`, `LEDGER_TEST_HOME` and `Check`.",
        "On the list: `openLedger` and `LEDGER_OF_ANOTHER_PROGRAM`.",
        "Not read: `HOME`, `ledger`, `run_ledger`, `_secondRetryDelay`, `secondRetryDelay()`, `second RetryDelay` and `RunLedgerBook<Entry>`.",
        "",
        `${FENCE}ts`,
        "const secondRetryDelay = 1",
        FENCE
      ]
    })
    expect(violations).toEqual([])
  }))

live("an entry of the list of names of other programs is reported when no page names it and when the tree holds the name", () =>
  Effect.gen(function*() {
    const violations = yield* foundInWorkTree({
      ...TREE,
      [MANIFEST]: ["{", `  "name": "fixture",`, `  "docsNamesOfOtherPrograms": [`, `    "openLedger",`, `    "firstRetryDelay",`, `    "closedLedger"`, "  ]", "}"],
      [PAGE]: ["The names `openLedger` and `firstRetryDelay`."]
    })
    expect(violations).toEqual([
      at({ rule: "no-stale-exception", file: MANIFEST, line: 5, text: "firstRetryDelay is in docsNamesOfOtherPrograms and needs no entry: the tree holds it" }),
      at({ rule: "no-stale-exception", file: MANIFEST, line: 6, text: "closedLedger is in docsNamesOfOtherPrograms and needs no entry: no page names it" })
    ])
  }))

live("a command line of ultrafuzz is reported when its first word that is no option and no value of an option is no command of the command tree, in a code span and in a line of a shell block", () =>
  Effect.gen(function*() {
    const violations = yield* foundInWorkTree({
      ...TREE,
      [PAGE]: [
        "The lines `ultrafuzz frobnicate`, `ultrafuzz --home <directory> --json frobnicate <id>` and `bun dist/cli.js frobnicate`.",
        "",
        `${FENCE}sh`,
        "bun dist/cli.js --json \\",
        "  frobnicate example",
        FENCE
      ]
    })
    expect(violations).toEqual([unknownCommand(1, "frobnicate"), unknownCommand(1, "frobnicate"), unknownCommand(1, "frobnicate"), unknownCommand(4, "frobnicate")])
  }), READS_THE_COMMAND_TREE)

live("a backslash at the end of a shell comment joins no line, so a command line behind a comment line and behind a line that ends in a comment is read", () =>
  Effect.gen(function*() {
    const violations = yield* foundInWorkTree({
      ...TREE,
      [PAGE]: [
        `${FENCE}sh`,
        "# an example \\",
        "ultrafuzz frobnicate",
        "ultrafuzz list # a note \\",
        "ultrafuzz frobnicate",
        "ultrafuzz launch example --label '# no comment' \\",
        "  --json",
        FENCE
      ]
    })
    expect(violations).toEqual([unknownCommand(3, "frobnicate"), unknownCommand(5, "frobnicate")])
  }), READS_THE_COMMAND_TREE)

live("a link of an HTML tag is read with double quotes, with single quotes and with no quotes, and with spaces around the equals sign", () =>
  Effect.gen(function*() {
    const violations = yield* foundInWorkTree({
      ...TREE,
      [PAGE]: [
        `<img src='assets/gone.svg'> <a href=gone.md>text</a> <a href = "internals/gone.md">text</a>`,
        `<img src='assets/chart.svg'> <a href=page.md>text</a> <a href='https://example.com/gone'>text</a>`
      ]
    })
    expect(violations).toEqual([deadLink(1, "assets/gone.svg"), deadLink(1, "gone.md"), deadLink(1, "internals/gone.md")])
  }))

live("a command line passes with a command of the command tree, with a placeholder for the command and with no command, and a word behind `--`, a line of another program, a line behind a variable and a line in a block that is no shell block are not read", () =>
  Effect.gen(function*() {
    const violations = yield* foundInWorkTree({
      ...TREE,
      [PAGE]: [
        "The lines `ultrafuzz list`, `ultrafuzz --home <directory> --json status <id>`, `bun dist/cli.js <command> --help` and `bun dist/cli.js --version`.",
        "Not read: `ultrafuzz --home <directory> -- frobnicate`, `ultrafuzz.toml`, `docker frobnicate --json` and `frobnicate --json`.",
        "",
        `${FENCE}sh`,
        "bun dist/cli.js launch example --label one",
        "ULTRAFUZZ_HOME=here bun dist/cli.js frobnicate",
        "docker frobnicate",
        FENCE,
        "",
        `${FENCE}text`,
        "ultrafuzz frobnicate",
        FENCE
      ]
    })
    expect(violations).toEqual([])
  }), READS_THE_COMMAND_TREE)

live("an option is reported when the command of its line does not have it and it is no global option: in a command line, behind a command name alone, in a table row of a command and its option, and in a shell block", () =>
  Effect.gen(function*() {
    const violations = yield* foundInWorkTree({
      ...TREE,
      [PAGE]: [
        "The lines `ultrafuzz launch example --label one --frobnicate`, `ultrafuzz watch --force` and `bun dist/cli.js --label one`.",
        "The short forms `watch --force` and `cleanup --timer install --frobnicate=1`.",
        "",
        "| Command | Option | Meaning |",
        "| --- | --- | --- |",
        "| `collect <id>` | `--once` | An option of another command. |",
        "",
        `${FENCE}sh`,
        "bun dist/cli.js launch example --label one \\",
        "  --profile v2/pareto --frobnicate <value>",
        FENCE
      ]
    })
    expect(violations).toEqual([
      unknownOption(1, "--frobnicate"),
      unknownOption(1, "--force"),
      unknownOption(1, "--label"),
      unknownOption(2, "--force"),
      unknownOption(2, "--frobnicate"),
      unknownOption(6, "--once"),
      unknownOption(9, "--frobnicate")
    ])
  }), READS_THE_COMMAND_TREE)

live("an option passes when its command has it or when it is a global option, before or behind the command, and an option behind `--`, behind a pipe or in a shell comment, an option of another program and an option alone on a page other than the reference are not read", () =>
  Effect.gen(function*() {
    const violations = yield* foundInWorkTree({
      ...TREE,
      [PAGE]: [
        "The lines `ultrafuzz --json launch example --label one --publish=false --home <directory>` and `ultrafuzz --home <directory> watch --once`.",
        "The short forms `collect --force`, `cleanup --timer install` and `recover <id> --executor modal`.",
        "Not read: `list -- --frobnicate`, `--frobnicate`, `docker run --frobnicate` and `frobnicate --frobnicate`.",
        "",
        "| Command | Option | Meaning |",
        "| --- | --- | --- |",
        "| `collect <id>` | `--force` | An option of this command. |",
        "| `collect <id>` | `--json` | A global option. |",
        "| `frobnicate` | `--frobnicate` | No command of the tree. |",
        "",
        `${FENCE}sh`,
        "bun dist/cli.js cleanup --dry-run   # --frobnicate",
        "bun dist/cli.js list --json | grep --frobnicate",
        "docker run --frobnicate",
        FENCE
      ]
    })
    expect(violations).toEqual([])
  }), READS_THE_COMMAND_TREE)

live("on the reference page of the command line an option alone in backquotes is reported when no command has it, and an option of any command, a global option and a short option pass", () =>
  Effect.gen(function*() {
    const violations = yield* foundInWorkTree({
      ...TREE,
      [REFERENCE]: [
        "The options `--frobnicate`, `--frobnicate <value>` and `--help --nowhere`.",
        "",
        "The options `--label <name>`, `--once=false`, `--force`, `--help --json`, `--completions <shell>` and `-h`, and the word `--`."
      ]
    })
    expect(violations).toEqual([
      at({ rule: "no-unknown-option", file: REFERENCE, line: 1, text: "--frobnicate" }),
      at({ rule: "no-unknown-option", file: REFERENCE, line: 1, text: "--frobnicate" }),
      at({ rule: "no-unknown-option", file: REFERENCE, line: 1, text: "--nowhere" })
    ])
  }), READS_THE_COMMAND_TREE)

live("the rules of the pages read the README and the Markdown files under docs and no other Markdown file, and they do not run when a path is named", () =>
  Effect.gen(function*() {
    const files: Files = {
      ...TREE,
      "notes/page.md": ["[gone](gone.md) and `src/gone.ts`"],
      "profiles/prompt.md": ["[gone](gone.md) and `src/gone.ts`"],
      [PAGE]: ["[gone](gone.md)"]
    }
    expect(yield* foundInWorkTree(files)).toEqual([deadLink(1, "gone.md")])
    expect(yield* found(files, ["."])).toEqual([])
  }))
