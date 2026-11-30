import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createPreferencesStore } from "../src/index.ts"
import type { Preferences } from "../src/profiles.ts"

const preferences: Preferences = {
  version: 1,
  defaults: {
    plan: { providerID: "p", id: "plan" }, build: { providerID: "p", id: "build" },
    quick: { providerID: "p", id: "quick" }, deep: { providerID: "p", id: "deep" },
  },
  rules: [],
}
test("independent location stores share authoritative atomic preferences", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cpd-plan-build-test-"))
  try {
    const file = join(directory, "nested", "preferences.json")
    const first = createPreferencesStore(file)
    const second = createPreferencesStore(file)
    assert.equal(await first.read(), null)
    await first.write(preferences)
    assert.deepEqual(await second.read(), preferences)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    await Promise.all([first.write(preferences), second.write(preferences)])
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), preferences)
    await assert.rejects(first.write({ version: 9 }))
    assert.deepEqual(await second.read(), preferences)
  } finally { await rm(directory, { recursive: true, force: true }) }
})
