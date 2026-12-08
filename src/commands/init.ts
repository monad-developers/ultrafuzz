import { Effect } from "effect"
import { Command } from "effect/cli"
import { Workspace } from "../config"
import { WorkspaceHome } from "../home"
import { emit } from "../output"
import { workspaceOfCommand } from "./shared"

const createWorkspace = Effect.fn("Commands.init")(function*() {
  const home = yield* WorkspaceHome
  yield* (yield* Workspace).init
  yield* emit({
    command: "init",
    fields: { home, config: `${home}/ultrafuzz.toml` },
    text: `Initialized ${home}\nEdit ${home}/ultrafuzz.toml to configure repositories and a model.`
  })
})

export const init = Command.make("init", {}, createWorkspace).pipe(
  Command.withDescription("Create the configuration file and install the bundled profiles."),
  Command.provide(workspaceOfCommand)
)
