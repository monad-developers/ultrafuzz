import { Predicate } from "effect"
import { checked, WorkerJob } from "../../src/types"

type Step = string | number

export const memberAt = (value: unknown, ...path: ReadonlyArray<Step>): unknown =>
  path.reduce<unknown>((inner, key) => Predicate.hasProperty(inner, key) ? inner[key] : undefined, value)

export const objectAt = (value: unknown, ...path: ReadonlyArray<Step>) => {
  const member = memberAt(value, ...path)
  if (!Predicate.isObject(member)) throw new TypeError(`The value of the test has no JSON object at [${path.join(", ")}].`)
  return member
}

export const objectIn = (text: string) => objectAt(JSON.parse(text))

const isWorkerJob = checked(WorkerJob)

export const workerJobIn = (text: string): WorkerJob => {
  const job: unknown = JSON.parse(text)
  if (!isWorkerJob(job)) throw new TypeError("The text of the test is no worker job.")
  return job
}
