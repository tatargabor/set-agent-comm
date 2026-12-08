// B-368: a session in a copy of a tree must not take the project's registry path over.
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"

const base = mkdtempSync(join(tmpdir(), "sac-tree-"))
process.env.SET_AGENT_COMM_DIR = join(base, "store")
process.env.SET_CONFIG_DIR = join(base, "cfg")
process.env.CLAUDE_CONFIG_DIR = join(base, "claude")
mkdirSync(process.env.SET_CONFIG_DIR)
const store = await import("../src/store.mjs")
const SAC = fileURLToPath(new URL("../bin/sac.mjs", import.meta.url))

const tree = (name, { hooks = false } = {}) => {
  const dir = join(base, name)
  mkdirSync(join(dir, ".claude"), { recursive: true })
  if (hooks) writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{ type: "command", command: "sac hook session-start" }] }] } }))
  return dir
}
const checkIn = (agent, project) => store.register({ agent, project }).project
const list = projects => writeFileSync(join(process.env.SET_CONFIG_DIR, "projects.json"), JSON.stringify({ projects }))
const doctor = agent => JSON.parse(execFileSync(process.execPath, [SAC, "doctor", "--json", "--project", agent],
  { encoding: "utf8" })).projects[0]

test("a copy of the tree does not replace the recorded one", () => {
  const real = tree("real", { hooks: true }), copy = tree("copy", { hooks: true })
  checkIn("alpha", real)
  assert.equal(checkIn("alpha", copy), real)
})

test("a recorded path that is gone, or has no hooks, gives way", () => {
  const gone = tree("gone"), bare = tree("bare"), real = tree("real2", { hooks: true })
  checkIn("beta", gone)
  rmSync(gone, { recursive: true })
  assert.equal(checkIn("beta", bare), bare)
  assert.equal(checkIn("beta", real), real)
})

test("a temporary directory never replaces one that is not", t => {
  const outside = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "")
  if (outside.startsWith(tmpdir()) || outside.startsWith("/tmp/")) return t.skip("this checkout is itself temporary")
  const copy = tree("copy3", { hooks: true })
  checkIn("gamma", outside)
  assert.equal(checkIn("gamma", copy), outside)
})

test("set-core's project list wins, on check-in and in the doctor", () => {
  const copy = tree("copy4"), real = tree("real4", { hooks: true })
  checkIn("delta", copy)
  list({ delta: { path: real } })
  assert.equal(doctor("delta").path, real, "the doctor reads the tree before the row is repaired")
  assert.equal(checkIn("delta", copy), real)
})

test("the doctor says a recorded path is missing", () => {
  const gone = tree("gone5")
  checkIn("epsilon", gone)
  rmSync(gone, { recursive: true })
  assert.match(doctor("epsilon").problems.join("\n"), /does not exist/)
})

test("sac install --dry-run runs with no room, and writes nothing", () => {
  const dir = tree("dry")
  execFileSync(process.execPath, [SAC, "install", "--dry-run"], { cwd: dir, encoding: "utf8" })
  assert.equal(existsSync(join(dir, ".claude", "settings.json")), false)
})
