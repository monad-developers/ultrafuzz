import { existsSync } from "node:fs"
import lockfile from "proper-lockfile"

const [file = "", releaseMarker = ""] = process.argv.slice(2)

const release = await lockfile.lock(file, { realpath: false, stale: 10_000, update: 5_000 })
process.stdout.write("held\n")
while (!existsSync(releaseMarker)) await Bun.sleep(10)
await release()
