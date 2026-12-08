import { readlinkSync } from "node:fs"

const DESCRIPTOR_PATH = /^\/proc\/self\/fd\/\d+$/

const fileOfDescriptor = (opened: string): string | undefined => {
  try {
    return readlinkSync(opened)
  } catch {
    return undefined
  }
}

export const isThisFile = (opened: string, path: string): boolean => opened === path || (DESCRIPTOR_PATH.test(opened) && fileOfDescriptor(opened) === path)
