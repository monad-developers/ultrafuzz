import { resolve } from "node:path"
import { Effect, Layer, Option, Ref } from "effect"
import { Flag, GlobalFlag } from "effect/cli"
import { Workspace } from "../config"
import { Engine } from "../engine"
import { resolveHome, WorkspaceHome } from "../home"
import { OutputFormatInUse } from "../output"
import { ProfileCatalog } from "../profiles"
import { RunRegistry } from "../store"

export const switchFlag = (name: string, description: string) =>
  Flag.Boolean(name).pipe(
    Flag.withDescription(description),
    Flag.withoutNegation,
    Flag.withOptionalValue("true"),
    Flag.atLeast(0),
    Flag.map((given) => given.at(-1) ?? false)
  )

export const textFlag = (flag: { readonly name: string; readonly value: string; readonly description: string }) =>
  Flag.String(flag.name).pipe(
    Flag.withMetavar(`<${flag.value}>`),
    Flag.withDescription(flag.description),
    Flag.atLeast(0),
    Flag.map((given) => Option.fromUndefinedOr(given.at(-1)))
  )

export const Home = GlobalFlag.Setting("home")({
  flag: textFlag({ name: "home", value: "directory", description: "Workspace directory. The default is ULTRAFUZZ_HOME, or ~/.ultrafuzz without it." })
})

export const Json = GlobalFlag.Setting("json")({
  flag: switchFlag("json", "Print one JSON object with a schema field on each line of standard output.")
})

export const Help = GlobalFlag.Action({
  flag: switchFlag("help", "Show the help of the command.").pipe(Flag.withAlias("h")),
  run: (asked, invocation) => GlobalFlag.Help.run(asked, invocation)
})

export const Version = GlobalFlag.Action({
  flag: switchFlag("version", "Show the version."),
  run: (asked, invocation) => GlobalFlag.Version.run(asked, invocation)
})

const homeOfCommand = Layer.effect(
  WorkspaceHome,
  Effect.map(Home, (given) => Option.match(Option.filter(given, (directory) => directory !== ""), { onNone: resolveHome, onSome: (directory) => resolve(directory) }))
)

const formatChosenByFlag = Layer.effectDiscard(
  Effect.gen(function*() {
    yield* Ref.set(yield* OutputFormatInUse, (yield* Json) ? "json" : "text")
  })
)

export const workspaceOfCommand = Layer.provideMerge(
  Layer.mergeAll(RunRegistry.layer, Workspace.layer, ProfileCatalog.layer),
  Layer.merge(homeOfCommand, formatChosenByFlag)
)

export const engineOfCommand = Layer.provideMerge(Engine.layer, workspaceOfCommand)
