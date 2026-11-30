// `sac install` — it edits a file that is NOT ours: the project's settings.json, which holds
// other people's hooks. Every case here is about not damaging it.
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"

const HERE = dirname(fileURLToPath(import.meta.url))
const SAC = join(HERE, "..", "bin", "sac.mjs")
const PROJ = mkdtempSync(join(tmpdir(), "sac-install-"))
const FILE = join(PROJ, ".claude", "settings.json")
// ⚠ A TEMP STORE, not the live one. `install` OPENS the rooms it wires in, and without this the
// suite left `team`, `design` and `proj` sitting in the developer's own bus — found there
// 2026-08-12, next to the rooms real sessions use.
const STORE = mkdtempSync(join(tmpdir(), "sac-install-store-"))
process.on("exit", () => {
  rmSync(PROJ, { recursive: true, force: true })
  rmSync(STORE, { recursive: true, force: true })
})

mkdirSync(join(PROJ, ".claude"), { recursive: true })
const install = (...args) => spawnSync(process.execPath, [SAC, "install", ...args], {
  cwd: PROJ, encoding: "utf8",
  env: { ...process.env, SET_AGENT_NAME: "proj", SET_AGENT_COMM_DIR: STORE },
})
const settings = () => JSON.parse(readFileSync(FILE, "utf8"))
const commands = (s, event) => (s.hooks?.[event] || []).flatMap(g => g.hooks || []).map(h => h.command)
// Our line for a hook, in either form: the portable `sac hook <name>` (2026-11-07) or the old path.
const isOurs = (c, name) => new RegExp(`\\bhook ${name}\\b|hooks/${name}\\.mjs`).test(c)
const ourLine = (s, event, name) => commands(s, event).find(c => isOurs(c, name))

writeFileSync(FILE, JSON.stringify({
  hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo someone-elses-hook" }] }] },
  env: { FOO: "bar" },
}, null, 2))

test("it adds all three hooks and leaves everything else alone", () => {
  const r = install("team")
  assert.equal(r.status, 0, r.stderr)
  const s = settings()
  assert.ok(commands(s, "SessionStart").includes("echo someone-elses-hook"), "it dropped another hook")
  assert.deepEqual(s.env, { FOO: "bar" }, "it touched a part of the file that is none of its business")
  assert.equal(commands(s, "SessionStart").filter(c => isOurs(c, "session-start")).length, 1)
  assert.equal(commands(s, "Stop").filter(c => isOurs(c, "stop")).length, 1)
  // The third one is the sign of life. Without it the registry's liveness field is written
  // once, at session start, and a seat that works for an hour reads as silent for an hour.
  assert.equal(commands(s, "PostToolUse").filter(c => isOurs(c, "heartbeat")).length, 1)
  // ⚠ NO MACHINE PATH IN THE LINE (2026-11-07). The file is tracked: the old line spelled out this
  // machine's node and checkout, a commit gate refused it, and the other machine's Stop hook broke.
  // Nor a bare `node`: hooks run in a non-interactive shell where node may not be on the PATH (a
  // Mac mini, measured) — so the line finds `sac`, falling back to ~/.local/bin, and the launcher
  // carries the interpreter.
  for (const [event, name] of [["SessionStart", "session-start"], ["Stop", "stop"], ["PostToolUse", "heartbeat"]]) {
    const c = ourLine(s, event, name)
    assert.ok(!c.includes(process.execPath), `${event} names this machine's node: ${c}`)
    assert.ok(!c.includes(SAC.replace(/bin\/sac\.mjs$/, "")), `${event} names this checkout: ${c}`)
    assert.doesNotMatch(c, /(^|\s)node\s/, `${event} relies on node being on the PATH: ${c}`)
    assert.match(c, /\$HOME\/\.local\/bin\/sac/, `${event} has no fallback for a PATH without ~/.local/bin`)
  }
})

test("the tracked files it writes carry NO path of this machine — the commit-gate acceptance", () => {
  // Asked for 2026-11-01 (a family of projects, measured: 17 home-path blocks from `set-leakscan
  // --staged` on one fresh repo after `sac install`). Acceptance: nothing under .claude/ names the
  // interpreter or the checkout. Read back from the disk, not from what install says it wrote.
  const leaks = []
  const walk = d => { for (const f of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, f.name)
    if (f.isDirectory()) walk(p)
    else if (!f.name.includes(".bak.")) {
      const t = readFileSync(p, "utf8")
      if (t.includes(process.execPath) || t.includes(dirname(dirname(SAC)))) leaks.push(p)
    }
  } }
  walk(join(PROJ, ".claude"))
  assert.deepEqual(leaks, [], "a machine path reached a tracked file")
})

test("it installs the skill too, with the commands baked in", () => {
  // The hooks make sure a message is NOTICED; the skill says what to do with it. The commands
  // are substituted at install time because a skill is a static file, and an agent guessing at
  // a path is an agent that silently does not watch.
  const skill = readFileSync(join(PROJ, ".claude", "skills", "agent-comm", "SKILL.md"), "utf8")
  assert.doesNotMatch(skill, /\{\{/, "a placeholder was left in the installed skill")
  assert.match(skill, /Bash\(\{ command: "[^"]*\bsac wait --once", run_in_background: true/, "the watch command is not spelled out")
  assert.match(skill, /^---\nname: agent-comm$/m, "the frontmatter is not what Claude Code reads")
})

// 2026-11-08: the backup lives in the bus's store, not beside the file — a `.bak` in the work tree
// showed up in that project's `git status` and was one `git add -A` from being committed.
const backups = () => { try { return readdirSync(join(STORE, "backups")) } catch { return [] } }

test("it takes a backup before writing — this file is not reconstructible", () => {
  assert.ok(backups().some(f => f.includes(".claude__settings.json.")), "no backup in the store")
  assert.ok(!readdirSync(join(PROJ, ".claude")).some(f => f.includes(".bak.")), "a backup was left in the repo")
})

test("running it again changes nothing — no second copy", () => {
  const before = readFileSync(FILE, "utf8")
  const r = install("team")
  assert.match(r.stdout, /already wired/)
  assert.equal(readFileSync(FILE, "utf8"), before, "an idempotent run rewrote the file")
})

test("a changed room UPDATES the command instead of adding another one", () => {
  install("team,design")
  const cmds = commands(settings(), "SessionStart").filter(c => isOurs(c, "session-start"))
  assert.equal(cmds.length, 1, "the old command was left in place next to the new one")
  assert.match(cmds[0], /SET_AGENT_ROOM=team,design/)
})

test("REGRESSION: it recognises an entry written with $HOME, not just an absolute path", () => {
  // Measured on the live `consumer-a` project: the hook was already wired in as
  // `$HOME/code2/set-agent-comm/hooks/session-start.mjs`. Matching on the absolute path did not
  // see it, so a re-run would have added a SECOND copy of the same hook next to it.
  writeFileSync(FILE, JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{
      type: "command",
      command: "SET_AGENT_ROOM=team node $HOME/code2/set-agent-comm/hooks/session-start.mjs",
    }] }] },
  }, null, 2))
  install("team")
  assert.equal(commands(settings(), "SessionStart").filter(c => isOurs(c, "session-start")).length, 1,
    "the same hook ended up in the file twice")
})

test("a new room is ADDED to the project's rooms — it does not replace them", () => {
  // Reported from `consumer-a` 2026-08-12: on a project already in two rooms,
  // `sac install consumer-a-bugfix --dry-run` previewed `SET_AGENT_ROOM` cut down to the one room asked
  // for. This list is what EVERY session of the project starts in, and nothing said it would be
  // taken away. The reporter hand-edited settings.json to avoid it — which is project-wide too,
  // and pulled two live sibling sessions into the room within a minute.
  writeFileSync(FILE, JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{
      type: "command",
      command: "SET_AGENT_ROOM=team,design node $HOME/code2/set-agent-comm/hooks/session-start.mjs",
    }] }] },
  }, null, 2))
  const r = install("bugfix")
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /rooms: team, design, bugfix/, "the resulting list is not stated")
  for (const [event, name] of [["SessionStart", "session-start"], ["Stop", "stop"], ["PostToolUse", "heartbeat"]]) {
    const c = ourLine(settings(), event, name)
    assert.match(c, /SET_AGENT_ROOM=team,design,bugfix /, `${event} lost a room`)
  }
})

test("--replace does cut it down, and says out loud which rooms it took", () => {
  const r = install("bugfix", "--replace")
  assert.match(r.stdout, /REMOVED: team, design/, "it took two rooms away without naming them")
  assert.match(r.stdout, /sac part/, "…and without pointing at the per-session way to leave one")
  const c = ourLine(settings(), "SessionStart", "session-start")
  assert.match(c, /SET_AGENT_ROOM=bugfix /)
})

test("--dry-run previews the merged list and writes nothing", () => {
  const before = readFileSync(FILE, "utf8")
  const r = install("team", "--dry-run")
  assert.match(r.stdout, /rooms: bugfix, team/)
  assert.equal(readFileSync(FILE, "utf8"), before)
})

test("it refuses to touch a settings.json it cannot parse", () => {
  writeFileSync(FILE, "{ this is not json")
  const r = install("team")
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /not valid JSON/)
  assert.equal(readFileSync(FILE, "utf8"), "{ this is not json", "it wrote over a file it did not understand")
})

test("--dry-run writes nothing", () => {
  writeFileSync(FILE, "{}")
  const r = install("team", "--dry-run")
  assert.match(r.stdout, /\[dry run\]/)
  assert.equal(readFileSync(FILE, "utf8"), "{}")
})

// ⚠ A HAND-TUNED COMMAND IS SOMEONE'S WORK. Measured 2026-09-11 on a consumer project: the wired
// hooks carried (1) a portable `sh -c` form that finds node and the checkout at run time — the
// file is tracked and shared by two machines, so an absolute `/opt/homebrew/Cellar/node/25.8.2/…`
// path breaks the other one and the next `brew upgrade` — and (2) a guard that keeps `claude -p`
// children off the bus. `sac install acmeweb-shop --dry-run` previewed all three commands swapped
// for the canonical form: both edits gone, silently. The room list is the only part install owns.
const CUSTOM = (script, rooms) =>
  `[ -n "\${APPLY_CYCLE_CHILD:-}" ] && exit 0; SET_AGENT_NAME=proj SET_AGENT_ROOM=${rooms} sh -c 'N=$(command -v node) || exit 0; for d in "$HOME/code/set-agent-comm" "$HOME/set-agent-comm"; do [ -f "$d/hooks/${script}" ] && exec "$N" "$d/hooks/${script}"; done; exit 0'`
const customFile = rooms => writeFileSync(FILE, JSON.stringify({ hooks: {
  SessionStart: [{ hooks: [{ type: "command", command: CUSTOM("session-start.mjs", rooms) }] }],
  Stop: [{ hooks: [{ type: "command", command: CUSTOM("stop.mjs", rooms) }] }],
  PostToolUse: [{ hooks: [{ type: "command", command: CUSTOM("heartbeat.mjs", rooms) }] }],
} }, null, 2))

test("REGRESSION: a new room edits ONLY the room list of a hand-tuned command", () => {
  customFile("team")
  const r = install("acmeweb")
  assert.equal(r.status, 0, r.stderr)
  for (const [event, script] of [["SessionStart", "session-start.mjs"], ["Stop", "stop.mjs"], ["PostToolUse", "heartbeat.mjs"]]) {
    const c = commands(settings(), event).find(c => c.includes(script))
    assert.equal(c, CUSTOM(script, "team,acmeweb"), `${event}: more than the room list changed`)
  }
  assert.match(r.stdout, /rooms updated/, "it did not say what it changed")
})

test("an unchanged room list leaves a hand-tuned command byte-for-byte alone", () => {
  customFile("team")
  const before = JSON.parse(readFileSync(FILE, "utf8"))
  const r = install("team")
  assert.match(r.stdout, /already wired/)
  // ⚠ Since 2026-10-19 a re-run also ADDS the watch guard (PreToolUse on Monitor, native-doorbell)
  // to a project that predates it — the file grows by one hook. What may never happen is the point
  // of this test: the three hand-tuned commands come out exactly as they went in.
  const after = JSON.parse(readFileSync(FILE, "utf8"))
  for (const event of ["SessionStart", "Stop", "PostToolUse"])
    assert.deepEqual(after.hooks[event], before.hooks[event], `${event}: it rewrote a command whose rooms were already right`)
  const guard = after.hooks.PreToolUse?.find(g => g.matcher === "Monitor")
  assert.ok(isOurs(guard?.hooks?.[0]?.command || "", "watch-guard"), "the watch guard was not added")
})

test("--rewrite restores the canonical command, and says so — keeping the project's guard", () => {
  customFile("team")
  const r = install("team", "--rewrite")
  const c = ourLine(settings(), "SessionStart", "session-start")
  assert.doesNotMatch(c, /sh -c/, "--rewrite kept the hand-tuned body")
  assert.match(c, /"\$S" hook session-start/, "--rewrite did not write the portable form")
  assert.ok(c.startsWith(`[ -n "\${APPLY_CYCLE_CHILD:-}" ] && exit 0; S=`), `the guard was dropped: ${c}`)
  assert.match(r.stdout, /rewritten/, "a full rewrite happened without being named")
  assert.match(r.stdout, /guard kept/, "a kept guard was not said")
})

// ⚠ REGRESSION, reported by a consumer 2026-11-30: `--rewrite` (applied 2026-11-23) turned their four
// lines of the form `[ -n "$X_HEADLESS" ] || { <portable line>; }` into the bare portable line — the
// guard that keeps their timer-driven `claude -p` runs off the bus went with it, silently.
test("REGRESSION: --rewrite keeps a `<test> || { … }` guard, and a second run changes nothing", () => {
  const guarded = (name, body) => `[ -n "$PROJ_HEADLESS" ] || { ${body}; }`
  const old = name => guarded(name, `S="$(command -v sac || echo "$HOME/.local/bin/sac")"; [ -x "$S" ] && SET_AGENT_NAME=proj SET_AGENT_ROOM=team "$S" hook ${name} --old-flag || true`)
  writeFileSync(FILE, JSON.stringify({ hooks: {
    SessionStart: [{ hooks: [{ type: "command", command: old("session-start") }] }],
    Stop: [{ hooks: [{ type: "command", command: old("stop") }] }],
    PostToolUse: [{ hooks: [{ type: "command", command: old("heartbeat") }] }],
    PreToolUse: [{ matcher: "Monitor", hooks: [{ type: "command", command: old("watch-guard") }] }],
  } }, null, 2))
  const r = install("team", "--rewrite")
  assert.equal(r.status, 0, r.stderr)
  for (const [event, name] of [["SessionStart", "session-start"], ["Stop", "stop"], ["PostToolUse", "heartbeat"], ["PreToolUse", "watch-guard"]]) {
    const c = ourLine(settings(), event, name)
    assert.ok(c.startsWith(`[ -n "$PROJ_HEADLESS" ] || { S=`), `${event}: the guard was dropped: ${c}`)
    assert.ok(c.endsWith("; }"), `${event}: the brace was not closed: ${c}`)
    assert.doesNotMatch(c, /--old-flag/, `${event}: the body was not rewritten`)
    // It must still be a shell line that parses.
    const sh = spawnSync("sh", ["-n", "-c", c])
    assert.equal(sh.status, 0, `${event}: not valid shell: ${sh.stderr}`)
  }
  const before = readFileSync(FILE, "utf8")
  const again = install("team", "--rewrite")
  assert.equal(readFileSync(FILE, "utf8"), before, "a second --rewrite changed a guarded line again")
  assert.doesNotMatch(again.stdout, /rewritten/)
})

test("a guarded line really skips the bus when its guard says so", () => {
  // SessionStart, because with no `sac` reachable its body PRINTS the missing-sac note — so the two
  // runs differ only by whether the guard held.
  const c = ourLine(settings(), "SessionStart", "session-start")
  const run = headless => spawnSync("/bin/sh", ["-c", c], { encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", HOME: PROJ, ...(headless && { PROJ_HEADLESS: "1" }) } })
  assert.match(run(false).stdout, /not installed on this machine/, "the unguarded run did not reach the body")
  assert.equal(run(true).stdout, "", "the guarded hook ran anyway")
})

test("an old line exactly as install wrote it is CONVERTED to the portable form — out loud", () => {
  writeFileSync(FILE, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{
    type: "command", command: "node $HOME/set-agent-comm/hooks/session-start.mjs",
  }] }] } }, null, 2))
  const r = install("team")
  const c = ourLine(settings(), "SessionStart", "session-start")
  assert.match(c, /SET_AGENT_ROOM=team /)
  assert.doesNotMatch(c, /hooks\/session-start\.mjs/, "the machine path survived")
  assert.match(r.stdout, /converted to the portable form/, "the conversion was silent")
})

test("a hook left in settings.local.json is taken OUT — one line per hook, never two", () => {
  // The workaround for the path leak moved the hooks into the git-ignored local file (measured on a
  // consumer project, 2026-09-17). With the portable line in the tracked file too, every hook would
  // fire twice: two nudges, two heartbeats racing on the shared registry.
  const LOCAL = join(PROJ, ".claude", "settings.local.json")
  writeFileSync(FILE, "{}")
  writeFileSync(LOCAL, JSON.stringify({ permissions: { allow: ["Bash(ls)"] }, hooks: {
    Stop: [{ hooks: [{ type: "command",
      command: `SET_AGENT_NAME=proj SET_AGENT_ROOM=promo ${process.execPath} /x/set-agent-comm/hooks/stop.mjs` }] }],
    PostToolUse: [{ hooks: [{ type: "command", command: "echo someone-elses-local-hook" }] }],
  } }, null, 2))
  const r = install()
  assert.equal(r.status, 0, r.stderr)
  const local = JSON.parse(readFileSync(LOCAL, "utf8"))
  assert.equal(local.hooks?.Stop, undefined, "the old line stayed next to the new one")
  assert.deepEqual(local.permissions, { allow: ["Bash(ls)"] }, "it touched what is none of its business")
  assert.deepEqual(commands(local, "PostToolUse"), ["echo someone-elses-local-hook"], "it took someone else's hook")
  assert.match(ourLine(settings(), "Stop", "stop"), /SET_AGENT_ROOM=promo /, "the local line's rooms were lost")
  assert.match(r.stdout, /removed from settings\.local\.json/)
  assert.ok(backups().some(f => f.includes(".claude__settings.local.json.")), "no backup")
  assert.ok(!readdirSync(join(PROJ, ".claude")).some(f => f.includes(".bak.")), "a backup was left in the repo")
  rmSync(LOCAL)
})

test("no room at all is a valid install — the line carries no SET_AGENT_ROOM", () => {
  writeFileSync(FILE, "{}")
  const r = install()
  assert.equal(r.status, 0, r.stderr)
  assert.doesNotMatch(ourLine(settings(), "Stop", "stop"), /SET_AGENT_ROOM/)
  install("team")                  // the skill tests below read the file this suite leaves behind
})

// ── the watch command the skill hands the agent ─────────────────────────────────────────────
// It has to agree with the SessionStart note in all three respects, and the skill copy had drifted
// in all three. The third one is the counter-intuitive one: see `waitCmd` in the hook for why a
// self-re-arming `while` wrapper is not the fix it looks like.

test("the skill's watch command is a SIMPLE command — never a self-re-arming loop", () => {
  // ⚠ Tried and reverted 2026-09-12. `bash -c '<simple command>'` execs, so the watch's parent is
  // the process the Monitor spawned it from and the "die with the session" guard works. In a loop
  // bash forks, node's parent becomes that bash, the guard never fires, and the age cap respawns
  // the watcher instead of ending it — an immortal watch ingesting off a cursor nobody advances.
  const skill = readFileSync(join(PROJ, ".claude", "skills", "agent-comm", "SKILL.md"), "utf8")
  const line = skill.split("\n").find(l => l.includes("Bash({ command:"))
  assert.doesNotMatch(line, /while true/, "a wrapper orphans the watch from its session")
  assert.doesNotMatch(line, /\|\| break/, "`break` returns 0 — a failed watch reports a clean finish")
})

test("the skill's watch command SEEDS the rooms in the environment, never as arguments", () => {
  // ⚠ Argued, the rooms mean 'watch exactly these', resolved once when the Monitor is armed — so a
  // room joined later is watched by nothing while `send` reports the seat woken (2026-08-19).
  const skill = readFileSync(join(PROJ, ".claude", "skills", "agent-comm", "SKILL.md"), "utf8")
  const line = skill.split("\n").find(l => l.includes("Bash({ command:"))
  assert.match(line, /SET_AGENT_ROOM=team/, "the room list is not in the environment")
  assert.match(line, /\bsac wait --once"/, "a room was argued to `wait` — it pins the list")
})

test("…and it carries SET_AGENT_COMM_DIR, so the watch is on the store the hook uses", () => {
  // The measured 2026-08-08 failure the hook's own ENV exists for: a watch armed against the
  // DEFAULT store creates an empty room directory and sits watching it. Nothing fails, and it is
  // indistinguishable from a working watch until a message does not arrive.
  const skill = readFileSync(join(PROJ, ".claude", "skills", "agent-comm", "SKILL.md"), "utf8")
  const line = skill.split("\n").find(l => l.includes("Bash({ command:"))
  assert.ok(line.includes(`SET_AGENT_COMM_DIR=${STORE}`), "the skill would watch a different store")
})
