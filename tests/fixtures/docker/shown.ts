import { Effect, Layer } from "effect"
import { DockerCli } from "../../../src/docker-cli"
import { Subprocess } from "../../../src/subprocess"

const cli = Layer.provide(DockerCli.layer, Subprocess.layer)

const shown = DockerCli.use((docker) => docker.run({ args: ["build", "."], stdout: { _tag: "ShownOnStderr" } }))

process.stdout.write(`${JSON.stringify(await Effect.runPromise(Effect.provide(shown, cli)))}\n`)
