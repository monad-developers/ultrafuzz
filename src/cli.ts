#!/usr/bin/env bun
import { Effect } from "effect"
import { applicationLayer } from "./application"
import { commandLine } from "./command-line"
import { runMain } from "./runtime"

runMain(Effect.provide(commandLine(process.argv.slice(2)), applicationLayer), { repeatedSignal: "ends-the-process-after-two-seconds" })
