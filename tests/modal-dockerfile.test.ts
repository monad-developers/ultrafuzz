import { expect, test } from "bun:test"
import { Result } from "effect"
import { contextFreeDockerInstructions } from "../src/modal"

test("the instructions that a Modal image takes from a Dockerfile are its base and its RUN commands, without COPY and CMD", () => {
  const dockerfile = "FROM debian:bookworm-slim\nRUN apt-get update \\\n && true\nCOPY dist/worker.js /opt/ultrafuzz/worker.js\nCMD [\"bun\"]\n"
  expect(Result.getOrThrow(contextFreeDockerInstructions(dockerfile))).toEqual({ base: "debian:bookworm-slim", commands: ["RUN apt-get update   && true"] })
})
