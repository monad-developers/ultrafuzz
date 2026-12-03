import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { Context, Layer } from "effect"

export class WorkspaceHome extends Context.Service<WorkspaceHome, string>()("ultrafuzz/WorkspaceHome") {
  static readonly at = (directory: string): Layer.Layer<WorkspaceHome> => Layer.succeed(WorkspaceHome, resolve(directory))
}

export const resolveHome = (): string => resolve(process.env["ULTRAFUZZ_HOME"] || join(homedir(), ".ultrafuzz"))
