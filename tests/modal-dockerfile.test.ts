import { expect, test } from "bun:test"
import { Result } from "effect"
import { contextFreeDockerInstructions } from "../src/modal"

test("the image of a Modal run is built from the base and the commands of the worker Dockerfile, without the instructions that copy or start the packaged runtime", () => {
  const dockerfile = "FROM debian:bookworm-slim\nRUN apt-get update \\\n && true\nCOPY dist/worker.js /opt/ultrafuzz/worker.js\nCMD [\"bun\"]\n"
  expect(Result.getOrThrow(contextFreeDockerInstructions(dockerfile))).toEqual({ base: "debian:bookworm-slim", commands: ["RUN apt-get update   && true"] })
})
