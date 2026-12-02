import { Result } from "effect"
import { contextFreeDockerInstructions } from "../../src/modal"

export const dockerInstructions = (text: string) => Result.getOrThrow(contextFreeDockerInstructions(text))
