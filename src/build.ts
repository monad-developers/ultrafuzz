import { Context, Schema } from "effect"

export const ProgramBuild = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("source") }),
  Schema.Struct({ kind: Schema.Literal("bundle"), commit: Schema.Null }),
  Schema.Struct({ kind: Schema.Literal("bundle"), commit: Schema.String, tree: Schema.Literals(["clean", "modified"]) })
])
export type ProgramBuild = typeof ProgramBuild.Type

declare const ULTRAFUZZ_BUILD: ProgramBuild | undefined

export const BuildOfThisProgram = Context.Reference<ProgramBuild>("ultrafuzz/BuildOfThisProgram", {
  defaultValue: () => typeof ULTRAFUZZ_BUILD === "undefined" ? { kind: "source" } : ULTRAFUZZ_BUILD
})
