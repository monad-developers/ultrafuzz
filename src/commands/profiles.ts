import { Effect } from "effect"
import { Command } from "effect/cli"
import { Workspace } from "../config"
import { emit } from "../output"
import { type Profile, ProfileCatalog } from "../profiles"
import { workspaceOfCommand } from "./shared"

const profileLines = (profile: Profile): string =>
  `${profile.name}  ${profile.available ? profile.harnesses.join(", ") : "unavailable (TBD)"}\n  ${profile.description}`

const listProfiles = Effect.fn("Commands.profiles")(function*() {
  yield* (yield* Workspace).loadConfig
  const profiles = yield* (yield* ProfileCatalog).list
  yield* emit({ command: "profiles", fields: { profiles }, text: profiles.map(profileLines).join("\n") })
})

export const profiles = Command.make("profiles", {}, listProfiles).pipe(
  Command.withDescription("List profiles and their supported harnesses."),
  Command.provide(workspaceOfCommand)
)
