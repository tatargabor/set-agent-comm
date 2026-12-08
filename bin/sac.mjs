#!/usr/bin/env node
// A CLI on top of the core — hooks, cron and humans call this.
// It uses the same core as the MCP server, so the two cannot drift apart.
//
//   sac agents                          who exists, who is alive
//   sac rooms                           rooms
//   sac admin                           full-screen view: channels, subscribers, live flow
//   sac send [<room>] <type> "text"     entry (append); --to <name>[,…] addresses it, and then
//                                       the room may be left out — a seat name implies it
//   sac inbox <room>                    new messages from others
//   sac peek <room>                     the same, but does not move the cursor
//   sac history <room> [n]              read back
//   sac watch-paths <room>              the files to watch (for the hook)
//   sac register <room>                 check in to the registry
//   sac prune [--days N] [--dry-run]    forget seats of windows long gone (registry only)

import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { randomUUID } from "node:crypto"
import { watch, existsSync, readFileSync, writeFileSync, copyFileSync } from "node:fs"
import { lstatSync, realpathSync, chmodSync, rmSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { spawnSync } from "node:child_process"
import * as store from "../src/store.mjs"

const HOOKS = resolve(dirname(fileURLToPath(import.meta.url)), "..", "hooks")

/**
 * Upload, and never let a relay problem look like a send problem: the entry is already on disk
 * by the time this runs. The result is REPORTED (`relay: "queued (…)"`), not swallowed — a
 * silent upload failure is indistinguishable from a delivered message, which is the one thing
 * this project refuses to do.
 */
const relayPush = async room => (await import("../src/bridge.mjs")).pushReport(room)

const AGENT = process.env.SET_AGENT_NAME || basename(process.cwd())
const SESSION = process.env.CLAUDE_CODE_SESSION_ID || null
const [cmd, ...rest] = process.argv.slice(2)

/**
 * `sac hook <name>` — THE PATH-FREE WAY TO RUN A HOOK (2026-11-07). A settings file a project
 * tracks can now say `sac hook stop` instead of `<this machine's node> <this machine's checkout>/
 * hooks/stop.mjs`, so the same line works on every machine and a commit gate has nothing to find.
 *
 * ⚠ Measured the day it was built, on one workstation: 5 of 10 projects of one family had NO hook at
 * all. One of them (2026-09-17) had moved its hooks out of the tracked file because the other
 * machine's node path broke every Stop hook there — into a local file that was then never written
 * on this machine. Every project that fixed the path leak lost its hooks; the leak and the silence
 * were one bug. A request from the same family asked for exactly this (2026-11-01).
 *
 * Dispatched BEFORE anything else in this file runs: a hook must not claim a seat, print a
 * warning, or do any of the CLI's work — it imports the hook script and lets it be what it is.
 *
 * `--from-plugin` marks a hook shipped by a plugin. Such a hook STANDS DOWN when the project's own
 * settings already wire the same hook: the project's line carries its rooms, and two copies of the
 * Stop hook would nudge twice and two heartbeats would race on the registry.
 */
if (cmd === "hook") {
  const name = String(rest.find(a => !a.startsWith("--")) || "").replace(/\.mjs$/, "")
  const known = ["session-start", "stop", "heartbeat", "watch-guard"]
  try {
    if (!known.includes(name)) {
      console.error(`sac hook: unknown hook '${name}' (${known.join(" | ")})`)
    } else if (!(rest.includes("--from-plugin") && store.projectWiresHook(process.env.CLAUDE_PROJECT_DIR || process.cwd(), name))) {
      await import(join(HOOKS, `${name}.mjs`))
    }
  } catch (e) {
    // A hook never fails a turn (the scripts hold that rule themselves, and so does this), but a
    // swallowed crash is a hook that silently never works — so it is said, on stderr, exit 0.
    console.error(`sac hook ${name}: ${e?.message || e}`)
  }
  // Let what the hook wrote reach the pipe before leaving: stdout to a pipe is asynchronous.
  await new Promise(r => process.stdout.write("", () => r()))
  process.exit(0)
}

/**
 * ⚠ AN UNRECOGNISED `SET_AGENT_COMM_*` VARIABLE IS SAID OUT LOUD. Measured 2026-08-10: an agent
 * isolating a probe exported `SET_AGENT_COMM_HOME` — a variable that does not exist. Nothing
 * said so, the probe ran against the LIVE store, and left a room called `--help` behind it. The
 * defensive intent evaporated in silence, which is the worst way for a safety measure to fail.
 *
 * On stderr, so a caller parsing stdout is unaffected, and it never stops the command: the point
 * is to name the store actually in use, not to guess what was meant.
 */
const KNOWN_ENV = new Set(["SET_AGENT_COMM_DIR"])
for (const name of Object.keys(process.env)) {
  if (name.startsWith("SET_AGENT_COMM_") && !KNOWN_ENV.has(name)) {
    console.error(`sac: warning: '${name}' is not a variable this program reads ` +
      `(did you mean SET_AGENT_COMM_DIR?) — the store in use is ${store.ROOT}`)
  }
}

/**
 * ⚠ `--help` WORKS ON EVERY SUBCOMMAND, and a flag is NEVER a room name. Measured the same day:
 * `sac send --help FACT "proba"` took `--help` as the room, and join-on-write turned it into a
 * room in the live store. A help flag that is silently a positional argument is worse than none.
 */
const USAGE = {
  agents: "sac agents [--json]                 who exists, who is alive · --json is the versioned machine view",
  rooms: "sac rooms [--archived] | --archive <room> [--force] | --restore <room>   the rooms, and how far each reaches",
  admin: "sac admin                           the operator's live view (Tab panes · ↵ open · / search · ? keys)",
  send: 'sac send [<room>] <type> "text" [--to <seat|project>[,…]] [--re <ts>] [--quiet]   (<type>: QUESTION | ANSWER | FACT | REQUEST · the flags may stand anywhere · the room may be left out when --to names a seat; --quiet: a FACT/ANSWER closer that wakes nobody)',
  focus: 'sac focus ["what you are on"] [--files a,b] [--phase explore|plan|apply|verify|blocked] [--waiting-for "words"]   · no args reads it back · --files is shown to the others and the letterbox AS WRITTEN — a glob stays text, nothing matches against it · --waiting-for is a substring a broadcast may contain to wake you (B-276): declare it when you arm a wait for a promised message, "" clears it, it ages out with the focus (4 h)',
  inbox: "sac inbox [<room>] [--mine]         new messages from others (marks them read) — no room: every room you are in · --mine: entries addressed elsewhere as one line each",
  peek: "sac peek [<room>] [--mine]          the same, without moving the cursor",
  dm: "sac dm <seat|name|project>          a room of two with that seat — or, for a project, the room between the two projects",
  unread: "sac unread <room> [n]               make the last n messages unread again",
  history: "sac history <room> [n]              read back",
  install: "sac install [<room>[,<room>…]] [--dry-run] [--replace] [--rewrite]   · portable hooks (no machine path) into .claude/settings.json; adds to the project's rooms; --replace cuts it down to what you name; only the room list of a hand-tuned hook is edited — --rewrite restores the canonical command",
  uninstall: "sac uninstall [--dry-run] [--keep-skill]   take this project's own bus hooks out of .claude/settings*.json (and the skill copy) — for a project whose plugin ships them",
  setup: "sac setup [--force]                 this MACHINE: the `sac` launcher in ~/.local/bin that the portable hook line finds",
  hook: "sac hook <session-start|stop|heartbeat|watch-guard> [--from-plugin]   run a hook (what the portable line in settings.json calls)",
  "plugin-files": "sac plugin-files <plugin-dir> [--dry-run]   write the hook lines + the agent-comm skill a plugin ships, with no machine path",
  doctor: "sac doctor [--project <glob>] [--json]   per project: hooks wired (where, which form), live seats, rooms, last read, unread for it, ringable",
  wait: "sac wait [--once] [room…]           BLOCK until a message arrives (--once: as a background shell)",
  prune: "sac prune [--days N] [--dry-run]    forget dead seats, and retire DM rooms nobody is left in",
  "watch-paths": "sac watch-paths <room>              the files to watch (for the hook)",
  register: "sac register <room>                 check in to the registry",
  relay: "sac relay use <url> --secret <s>   |   sac relay status",
  invite: 'sac invite <room> --for "<device>" [--ttl <seconds>]',
  join: "sac join <room> [--create]   |   sac join sac-join:<code> [--as <device>]",
  part: "sac part <room>                     leave a room (this seat only; its entries stay)",
  quiet: "sac quiet [--for 2h|90m|1d] [--off]   stop being woken; delivery is unaffected",
  stats: "sac stats [room…] [--since 24h] [--seats]   what the bus cost: decisions, wake-ups, characters",
  sync: "sac sync [room…]                    push and pull once, without blocking",
  owner: "sac owner [--json]                  what is waiting on you, the human: owner-addressed entries nobody has answered · sac owner close <room> <ts> [note…]",
  alias: 'sac alias                           the name book · sac alias <name…> names THIS window · sac alias <name…> --to <seat|project|fleet-label> · sac alias --rm <name…>',
}
if (cmd && (rest.includes("--help") || rest.includes("-h")) && USAGE[cmd]) {
  console.log(`usage: ${USAGE[cmd]}`)
  process.exit(0)
}

// …and where the FIRST argument is a room, a flag in that position is a usage error rather than
// a room called `--help`. Only these commands: `wait --once`, `prune --days` and `relay use`
// legitimately lead with a flag.
const ROOM_FIRST = new Set(["send", "inbox", "peek", "unread", "history", "watch-paths", "register", "install", "invite"])
/**
 * ⚠ `send` TAKES ITS OWN FLAGS IN ANY POSITION — 2026-12-06. Measured over 30 days of transcripts
 * (`docs/native-replacement-study.md`, the addendum): of 149 sends that failed on syntax, 73 were
 * `send --to <seat> FACT "…"` — the flag before the positionals. `takeFlag` has always lifted
 * `--to` and `--re` out of wherever they stand; only this guard refused them in front, and every
 * refusal was a second tool call (the next send succeeded 135 times of 149, 4 s later). So for
 * `send` the guard looks at the first argument that is NOT one of its own flags.
 *
 * A flag `send` does not have is still refused, and still never a room name — `--room`, `--type`,
 * `--kind`, `--message` and `--text` were all typed in that window, by callers carrying the MCP
 * tool's field names over to the shell. The refusal says where those two belong.
 */
const SEND_VALUE_FLAGS = ["--to", "--re"]
const SEND_BARE_FLAGS = ["--quiet", "--create"]
const firstSendPositional = argv => {
  for (let i = 0; i < argv.length; i++) {
    if (SEND_VALUE_FLAGS.includes(argv[i])) { i++; continue }
    if (SEND_BARE_FLAGS.includes(argv[i])) continue
    return argv[i]
  }
  return undefined
}
// ⚠ `install` takes flags with no room at all, and this guard refused them in front: `sac install
// --dry-run` never ran (reported 2026-12-07), although the usage line offers it.
const INSTALL_FLAGS = ["--dry-run", "--replace", "--rewrite"]
const lead = cmd === "send" ? firstSendPositional(rest)
  : cmd === "install" ? rest.find(a => !INSTALL_FLAGS.includes(a))
  : rest[0]
if (ROOM_FIRST.has(cmd) && lead?.startsWith("-") &&
    !((cmd === "inbox" || cmd === "peek") && lead === "--mine")) {
  const own = cmd === "send"
    ? ` \`send\` has only ${[...SEND_VALUE_FLAGS, ...SEND_BARE_FLAGS].join(", ")}; the room and the ` +
      `type are positional: sac send <room> FACT "text".`
    : ""
  console.error(`sac: ${cmd}: '${lead}' is a flag, not a room name.${own}\nusage: ${USAGE[cmd]}`)
  process.exit(1)
}

// The same seat the MCP server and the hook use: `CLAUDE_CODE_SESSION_ID` is inherited by
// everything Claude Code starts, so a `sac` call from a session writes into that session's
// file. From a bare terminal (no session id) there is no seat — that is the base name, as
// before, and `send` then warns about the shared file.
//
// A seat is CLAIMED only by a command that writes or that keeps a read cursor. Measured: with
// an unconditional claim `sac agents` — a pure listing — invented a third session in a project
// that had two.
const CLAIMS = new Set(["send", "inbox", "peek", "unread", "register", "focus"])
const seat = { agent: AGENT, session: SESSION }
const ME = CLAIMS.has(cmd) ? store.claimSeat(seat) : store.seatOf(seat)
const json = v => console.log(JSON.stringify(v, null, 2))

// ⚠ CWD IDENTITY GUARD. Measured 2026-08-30: a session registered as `set-core#9eae8f4a` ran
// `sac send` from a worktree whose basename was `web`, writing as `web#9eae8f4a` — a seat that
// nobody watches and nobody answers. The cwd moved; the session id did not; the name silently
// changed. ENV overrides are deliberate and not guarded.
if (SESSION && CLAIMS.has(cmd) && !process.env.SET_AGENT_NAME) {
  const registered = store.registeredAgent(SESSION)
  if (registered && registered !== AGENT) {
    process.stderr.write(
      `[set-agent-comm] ⚠ cwd says "${AGENT}" but this session registered as "${registered}" ` +
      `— set SET_AGENT_NAME=${registered} or run from the right directory\n`)
  }
}

// The addressee is shown where it stands in the file, and `(not for you)` is spelled out:
// reading an entry aimed at someone else and answering it as if asked is a real failure mode —
// it happened on the live bus before addressing existed.
const fmt = m => `## ${m.ts} — ${m.type}${m.to?.length ? ` → ${m.to.join(", ")}` : ""}` +
  `${m.re ? ` (re: ${m.re})` : ""}  [${m.from}]${m.forMe === false ? "  (not for you)" : ""}\n${m.text}\n`

/** Pull `--flag <value>` out of the argv, so it cannot end up inside the message text. */
const takeFlag = (argv, name) => {
  const i = argv.indexOf(name)
  if (i === -1) return { value: null, rest: argv }
  return { value: argv[i + 1], rest: [...argv.slice(0, i), ...argv.slice(i + 2)] }
}

/** set-core's config directory, resolved the way set-core resolves its project registry. */
const { setCoreConfigDir } = store

/**
 * DECLARE `sac doctor` TO set-doctor (2026-11-23, asked for by set-core: change
 * doctor-module-contract, B-193). set-doctor runs every `doctors.d/*.json` it finds; a module that
 * is declared but not on this machine's PATH becomes a warn with the `install` hint. Measured
 * there: a project with a LIVE seat and no session-start/watch-guard hook re-armed a 30-minute
 * Monitor ~26 times, and the bus verdict was one warn among 90 in set-doctor's report.
 * Written only where set-core's config directory already exists — a machine without set-core gets
 * no directory it never asked for. A file there naming another module, or not JSON, is left alone.
 * The contract stays `sac.doctor/1` until `sac doctor` prints `doctor/1`; set-core adapts it.
 */
const declareDoctor = () => {
  const dir = setCoreConfigDir()
  if (!existsSync(dir)) return { state: "skipped", why: `${dir} does not exist — set-core is not set up on this machine` }
  const file = join(dir, "doctors.d", "sac.json")
  const body = JSON.stringify({ module: "sac", command: ["sac", "doctor", "--json"], contract: "sac.doctor/1",
    install: "clone github.com/tatargabor/set-agent-comm, npm install, then `node bin/sac.mjs setup` (puts `sac` in ~/.local/bin)" },
  null, 2) + "\n"
  let was = null
  try { was = readFileSync(file, "utf8") } catch { /* absent */ }
  if (was === body) return { file, state: "already current" }
  if (was !== null) {
    let module = null
    try { module = JSON.parse(was).module } catch { }
    if (module !== "sac") return { file, state: "left alone", why: "it exists and is not this module's declaration" }
  }
  store.ensureDir(dirname(file))
  writeFileSync(file, body)
  return { file, state: was === null ? "declared" : "updated" }
}

/**
 * A backup of a file we are about to rewrite in SOMEONE ELSE'S repo, kept in the bus's own store,
 * never beside the file. Measured 2026-11-08, rolling four projects over to the plugin: every
 * `sac uninstall` left a `settings.local.json.bak.<ts>` in the work tree — untracked, so it showed
 * in that project's `git status` and was one `git add -A` away from being committed, machine data
 * and all. The store is outside every repo, and the path printed says where it went.
 */
function backupOf(file) {
  const rel = file.startsWith(homedir()) ? file.slice(homedir().length) : file
  const to = join(store.ROOT, "backups", `${rel.replace(/^\/+/, "").replace(/\//g, "__")}.${store.now().replace(/[:.]/g, "-")}`)
  store.ensureDir(dirname(to))
  copyFileSync(file, to)
  return to
}

try {
  switch (cmd) {
    case "admin": {
      // Read-only by construction: it derives everything from the registry, the cursors and
      // the channel files and writes nothing back, so watching a room can never change what
      // the seats in it will see.
      const { runAdminTui } = await import("../src/admin-tui.mjs")
      if (!process.stdout.isTTY) throw new Error("sac admin needs a terminal — pipe `sac agents`/`sac history` instead")
      // `break`, not `return`: the switch sits at ESM top level, where a return is a syntax
      // error that takes the WHOLE cli down — every subcommand, not just this one.
      runAdminTui()
      break
    }

    case "agents": {
      /**
       * ⚠ AN UNRECOGNISED FLAG STOPS HERE, and `--json` is a real one. Reported by `set-core`
       * 2026-08-17: `sac agents --json` printed the human tree and swallowed the flag without a
       * word, so the surface they were building went off and read `registry.json` and `focus.json`
       * by hand instead — making this store's on-disk layout somebody else's contract by accident.
       *
       * Silently ignoring a flag is a failure class this CLI has already paid for once, on the
       * command where it was worst: `sac prune --dry` ran the real prune on the live registry and
       * forgot 261 seats (2026-08-08). Same rule, applied here.
       */
      const unknown = rest.find(a => a.startsWith("-") && a !== "--json")
      if (unknown) throw new Error(`agents: unknown flag '${unknown}' — the only one is --json`)
      // The versioned projection, never the raw registry: see `agentsReport` for why the shape is
      // hand-written and why liveness is a word rather than a nullable boolean.
      // `self` (B-260): the seat THIS caller resolves to by the hooks' own rule — after `/clear`
      // the session id moves and the seat does not, so a caller cannot find itself by id.
      if (rest.includes("--json")) { json(store.agentsReport({ self: ME })); break }
      const list = store.agents()
      if (!list.length) { console.log("(the registry is empty)"); break }
      for (const a of list) {
        const s = a.silentMinutes == null ? "?" : `${a.silentMinutes}m`
        console.log(`${a.agent.padEnd(18)} ${String(s).padStart(5)} silent   ${a.project || "-"}`)
        // The live seats under the project: this is what says which sessions are open right
        // now and what to address them by. The suffix of the name is the session id, so it can
        // be matched against the session a Claude Code window reports for itself.
        const live = (a.seats || []).filter(x => x.live !== false)
        // `wrote` is shown next to the seat, because "checked in" and "wrote" are different
        // facts and reading one as the other is how a live session gets called silent.
        // The column is sized to the longest name present: a remote seat carries its machine
        // (`set-agent-comm@workstation`) and a fixed width ran the columns together.
        const w = Math.max(20, ...live.map(x => x.writer.length))
        live.forEach((x, i) => {
          // ⚠ AN OPEN-ENDED `quiet` IS SHOWN LOUDLY, and that is the cheap half of the fix for
          // it. Raised 2026-08-11 by `set-agent-comm#f7195843`: quiet is a declaration like
          // `focus`, and this repo already decided how long a declaration stays true before it
          // becomes a lie (`FOCUS_STALE_MS`, four hours). A quiet with no expiry has no such
          // limit — so the answer is not to forbid it ("not now, I will say when" is legitimate)
          // but to make it VISIBLE, here, where a person notices it rather than a debugging
          // session. This is read-only, so it costs nothing.
          const quiet = x.quiet
            ? (x.quietUntil ? `  quiet until ${x.quietUntil.slice(11, 16)}` : `  ⚠ QUIET, no expiry`)
            : ""
          console.log(
            `  ${i === live.length - 1 ? "└" : "├"} ${x.writer.padEnd(w)}  ${x.live === null ? "(?) " : "    "}` +
            (x.lastWrote ? `wrote ${x.lastWrote.slice(11, 16)}` : "never wrote") + quiet)
          // What that session says it is doing — the answer to "who is in these files", without
          // anyone having to ask it in the room. `(stale)` because a four-hour-old claim is worth
          // reporting and worth doubting, and silently dropping it would leave nothing at all.
          // The phase leads the line when it was declared, and is simply absent when it was not —
          // there is no "unknown" badge, because a missing declaration is not a state a reader
          // should have to look at. It ages out with the sentence it was declared alongside.
          if (x.focus) console.log(`  ${i === live.length - 1 ? " " : "│"}   ↳ ` +
            (x.focus.phase ? `${x.focus.phase} · ` : "") + x.focus.text +
            (x.focus.files.length ? `  [${x.focus.files.join(", ")}]` : "") +
            (x.focus.stale ? `  (stale — ${x.focus.ageMinutes}m old)` : ""))
        })
      }
      break
    }
    case "rooms": {
      /**
       * Retiring a room lives HERE rather than in a command of its own, because the question it
       * answers is the one this listing raises: which of these is still a room and which is just
       * a directory somebody's test left behind. Measured on the live store 2026-08-17 — 18
       * rooms, 12 of them with nothing reachable in them.
       */
      const { value: toArchive, rest: afterArchive } = takeFlag(rest, "--archive")
      const { value: toRestore, rest: afterRestore } = takeFlag(afterArchive, "--restore")
      const force = afterRestore.includes("--force")
      const listArchived = afterRestore.includes("--archived")
      const unknownFlag = afterRestore.find(a => a.startsWith("-") && a !== "--force" && a !== "--archived")
      if (unknownFlag) throw new Error(`rooms: unknown flag '${unknownFlag}' — usage: ${USAGE.rooms}`)
      if (toArchive) {
        const r = store.archiveRoom(toArchive, { force })
        json({ ...r, note: "it is out of every list and reversible with `sac rooms --restore " +
          `${toArchive}\`. A project whose settings.json still names it does NOT bring it ` +
          "back: the SessionStart hook skips archived rooms and says so in its session note." })
        break
      }
      if (toRestore) { json(store.restoreRoom(toRestore)); break }
      if (listArchived) {
        const arch = store.archivedRooms()
        if (!arch.length) { console.log("(nothing is archived)"); break }
        for (const r of arch) console.log(`${r.padEnd(24)} archived   restore: sac rooms --restore ${r}`)
        break
      }
      // Where each room REACHES, not just its name — a room you were invited to is listed
      // before its first message, and a local one says plainly that it stops at this machine.
      const { readConfig } = await import("../src/bridge.mjs")
      const remote = readConfig().rooms || {}
      // ⚠ SOMEBODY ELSE'S PAIR ROOM IS NOT LISTED. Its name says who is talking to whom, which
      // is the metadata half of the thing `assertMayRead` protects — and a room you may not read
      // is not a room you can do anything with. Ordinary rooms are listed to everyone, as before.
      const all = [...new Set([...store.knownRooms(), ...Object.keys(remote)])]
        .filter(r => store.inPair(r, ME)).sort()
      if (!all.length) { console.log("(no rooms yet)"); break }
      const mine = store.members(ME)
      // ⚠ MEMBERSHIP IS SHOWN FROM BOTH ENDS. Measured on the live bus 2026-08-08, and said in
      // as many words by a session that could not work out who it was talking to: *"room
      // membership is invisible from both ends"* — you could not see who was in a room, and you
      // could not see which rooms you were in beyond your own configuration.
      const liveOf = new Map()
      for (const a of store.agents()) for (const s of a.seats || []) liveOf.set(s.writer, s.live)
      for (const room of all) {
        const here = mine === null ? "" : mine.includes(room) ? "   ← you are in this one" : "   (you are not in it)"
        console.log((remote[room]
          ? `${room.padEnd(18)} relay   as ${AGENT}@${remote[room].namespace}   ${remote[room].url}`
          : `${room.padEnd(18)} local   (this machine only)`) + here)
        /**
         * ⚠ WHO IS IN THE ROOM AND WHO CAN BE ADDRESSED ARE TWO LISTS, and this used to print
         * them as one. Reported from `consumer-a` 2026-08-12: a project's whole roster — fourteen
         * seats — appeared under a room `liveSeats` correctly said held exactly one, because
         * `participants` also walks the AGENT-level `rooms` list, which `sac register` writes.
         * The error ran in the reassuring direction: the screen said fourteen people were there.
         *
         * So the seats are `roomSeats` (per seat, the same rule `wakes` reads), and the rest is
         * named below for what it is: reachable by writing to the project, in the room by nobody.
         */
        const others = store.roomSeats(room).filter(p => p !== ME)
        // Closed seats are COUNTED, not listed. A room this project has been working in for a
        // week holds a dozen of them, and a dozen lines of `closed` is where the two or three
        // names that can still answer you go to hide. They are not dropped: a room whose seats
        // are all gone must not read as an empty room, which is a different thing.
        const gone = others.filter(s => liveOf.get(s) === false)
        for (const seat of others.filter(s => liveOf.get(s) !== false)) {
          const p = store.seatPresence(seat)
          const live = liveOf.get(seat)
          // Three-state liveness stays three-state here too: unknown is "unknown", never "gone".
          const state = p.quiet ? `quiet${p.until ? ` until ${p.until}` : ""}`
            : live === true ? "live" : "unknown"
          console.log(`${" ".repeat(20)}${seat.padEnd(38)} ${state}`)
        }
        if (gone.length) console.log(`${" ".repeat(20)}+ ${gone.length} closed seat${gone.length > 1 ? "s" : ""}` +
          ` (their entries stay; nothing here can reach them)`)
        const inRoom = new Set([...others, ME])
        const alsoAddressable = []
        for (const a of store.agents()) {
          if (!(a.rooms || []).includes(room)) continue
          const outside = (a.seats || []).filter(s => !inRoom.has(s.writer)).length
          if (outside) alsoAddressable.push(`${a.agent} (${outside} seat${outside > 1 ? "s" : ""})`)
        }
        if (!others.length && !alsoAddressable.length) console.log(`${" ".repeat(20)}nobody else is in this room`)
        if (alsoAddressable.length) {
          // Said plainly, and second: writing to the project name reaches these, but none of them
          // is IN the room, and nothing here will wake them.
          console.log(`${" ".repeat(20)}also addressable: ${alsoAddressable.join(", ")}` +
            ` — reachable by project name, not in this room`)
        }
      }
      break
    }

    case "send": {
      const { value: toRaw, rest: afterTo } = takeFlag(rest, "--to")
      // Names first (seat-aliases), exactly as the MCP face does: an alias or a Fleet label
      // becomes a seat before the room is inferred from it.
      const named = toRaw ? store.resolveAddressees(toRaw) : { to: null, resolved: [] }
      const to = named.to
      for (const r of named.resolved)
        console.error(`sac: '${r.asked}' is ${r.seat} (${r.via}${r.state === "live" ? "" : `, ${r.state}`})`)
      // ⚠ `--re` was in this command's OWN usage line and nothing parsed it — so `sac send room
      // ANSWER "…" --re <ts>` appended the flag and the timestamp to the MESSAGE TEXT and sent
      // it, silently, with no reference at all. The MCP face has had `re` from the start; this
      // is exactly the CLI/MCP drift the one-core layout exists to prevent, hiding in the gap
      // between a usage string and an argument parser. Found 2026-08-19, while answering an
      // entry with it.
      const { value: re, rest: afterRe } = takeFlag(afterTo, "--re")
      const create = afterRe.includes("--create")
      // `--quiet`: a closer that wakes nobody (see `store.QUIET_MARK`); refused on a QUESTION/REQUEST.
      const quiet = afterRe.includes("--quiet")
      const args = afterRe.filter(a => a !== "--create" && a !== "--quiet")
      // ⚠ THE ROOM MAY BE LEFT OUT WHEN THE ENTRY IS ADDRESSED — the same rule the MCP face
      // uses, read from the same place (`store.resolveRoom`), because a seat name is a complete
      // address and making the sender look up its room is the hunt that rule exists to end.
      // Told apart positionally: `send FACT "…"` begins with a TYPE, `send team FACT "…"` does
      // not. A room actually named `fact` would still be reachable by writing it out with an
      // explicit type after it, and the ambiguity only arises with `--to` given at all.
      /**
       * ⚠ SAY WHICH PIECE IS MISSING — 2026-12-06. Every malformed send used to get the one usage
       * line, whatever was wrong with it. Measured in the same 30 days as the guard above: 39
       * sends left the TYPE out (`send <room> "text"`), 21 left the ROOM out with nobody addressed
       * (`send FACT "text"`), and 12 of the 149 failures failed a second time. The usage line
       * still follows — it is what a caller greps for — but the first line names the piece.
       *
       * No type is ever assumed. The type decides who is woken (`wakes`), so a default of FACT
       * would turn a refused QUESTION into a delivered entry nobody answers — the silent failure
       * this bus exists to prevent, bought to save one retry.
       */
      const isType = t => t != null && store.TYPES.includes(store.normalizeType(t))
      const missing = what => new Error(`send: ${what}\nusage: ${USAGE.send}`)
      const typeAt = args.findIndex(isType)
      if (!args.length) throw missing("nothing to send — no type and no text.")
      // A word in the type's place with text after it is a mistyped type, and `store.send` names
      // it; anything else here is a message with no type in front of it.
      if (typeAt === -1 && !(args.length >= 3 && !/\s/.test(args[1])))
        throw missing(`no type. One of ${store.TYPES.join(" | ")} goes before the text: ` +
          `sac send ${to ? "" : "<room> "}FACT "…"${to ? " --to …" : ""}`)
      if (typeAt === 0 && !to) {
        const mine = store.wakingRooms(ME)
        throw missing(`no room. \`sac send ${args[0]} "…"\` names neither a room nor an addressee — ` +
          `put the room first (sac send <room> ${args[0]} "…"), or address it with --to <seat|project> ` +
          `and the room follows from the name.` + (mine.length ? ` You are in: ${mine.join(", ")}.` : ""))
      }
      let [room, type, ...text] = args
      let inferred = false
      if (to && room && isType(room)) {
        const r = store.resolveRoom({ to, configured: store.wakingRooms(ME), from: ME })
        ;[room, type, text] = [r.room, args[0], args.slice(1)]
        inferred = r.inferred
      }
      if (!text.length) throw missing(`no text after the type${isType(type) ? ` (${type})` : ""}.`)
      if (!room) throw missing("no room.")
      // ⚠ A ROOM MUST EXIST. Measured 2026-08-10: join-on-write means a mistyped room name is not
      // an error but a new, silent room you are alone in — and `send` returns SUCCESS. The store
      // still carries a room called `--help` from exactly that. This is the same asymmetry the
      // mistyped ADDRESSEE already gets: fail at the writer, and name what could have been meant.
      if (!store.roomExists(room)) {
        if (!create) {
          const known = store.knownRooms()
          throw new Error(`send: there is no room called '${room}'` +
            (known.length ? ` — this store has: ${known.join(", ")}` : " and this store has none") +
            `. A room is opened on purpose: \`sac send ${room} … --create\` or \`sac install ${room}\`.`)
        }
        const made = store.createRoom(room, ME)
        if (made.created) console.error(`sac: opened a new room '${room}'`)
      }
      const out = store.send({ room, from: ME, type, text: text.join(" "), to, re, quiet })
      // Said on stderr, not folded into the JSON: which room an entry landed in decides who can
      // read it, and that may not be a decision the sender only discovers by reading a field.
      if (inferred) console.error(`sac: no room given — '${to}' is only reachable in '${room}', so it went there.`)
      // LOCAL FIRST, then the wire. If the relay is down the entry is already safe on disk and
      // the outbox cursor will carry it next time — a dead relay is a delay, not a lost message.
      const rung = await (await import("../src/doorbell.mjs")).ringReport({ room, out, text: text.join(" ") })
      json({ ...out, ...(named.resolved.length && { resolved: named.resolved }), ...rung, ...(await relayPush(room)) })
      break
    }
    case "owner": {
      // The human's view (owner-addressee). `--json` is the `sac.owner/1` contract set-core's Fleet
      // reads; the plain form is for the person at the terminal.
      if (rest[0] === "close") {
        const [, room, ts, ...note] = rest
        json(store.ownerClose({ room, ts, note: note.join(" ") }))
        break
      }
      const view = store.ownerOpen()
      if (rest.includes("--json")) { json(view); break }
      if (!view.open.length) { console.log("(nothing is waiting on you)"); break }
      console.log(`${view.open.length} waiting on you:`)
      for (const o of view.open) {
        const first = String(o.text || "").replace(/\s+/g, " ").slice(0, 140)
        const age = o.ageMinutes < 120 ? `${o.ageMinutes}m` : `${Math.round(o.ageMinutes / 60)}h`
        console.log(`  [${o.room}] ${o.type} from ${o.from}, ${age} ago — ${first}\n    close: sac owner close ${o.room} ${o.ts}`)
      }
      break
    }
    case "alias": {
      // ⚠ THE REST OF THE LINE IS THE NAME. A person types `sac alias Studio Lead`, not
      // `sac alias "Studio Lead"`; making the quotes mandatory would turn the one command that
      // exists to spare them exact syntax into another thing to get exactly right.
      const remove = rest.includes("--rm")
      const { value: target, rest: afterTarget } = takeFlag(rest.filter(a => a !== "--rm"), "--to")
      const name = afterTarget.join(" ").trim()
      if (remove) { json(store.removeAlias(name)); break }
      if (!name) { json({ aliases: store.aliases() }); break }
      if (target) {
        const kind = target.includes("#") ? "seat" : store.agents().some(x => x.agent === target) ? "project" : "label"
        json(store.setAlias({ name, kind, target, by: ME })); break
      }
      if (!ME.includes("#")) throw new Error("sac alias <name>: this shell is not inside a Claude Code session, " +
        "so there is no 'this window' to name — give the target with --to <seat|project|fleet-label>")
      const label = store.labelOf(ME)
      json({ ...store.setAlias({ name, kind: label ? "label" : "seat", target: label || ME, by: ME }),
             note: label ? `bound to this window's Fleet label '${label}' — a replacement window inherits it`
                         : `bound to this seat — no Fleet label, so a replacement window has to claim the name again` })
      break
    }
    case "inbox":
    case "peek": {
      const mineOnly = rest.includes("--mine")
      const [named] = rest.filter(a => a !== "--mine")
      // No room: EVERY room that can wake this seat (the rooms `store.inboxAll` reads), each under its own
      // heading. Measured 2026-11-30: a woken session looped `sac inbox <room>` over a hand-written
      // list without its seat DMs, missed the entry it was woken for, and the Stop hook announced
      // it again six minutes later — one entry, two turns.
      const rooms = named ? [named] : store.wakingRooms(ME)
      if (!rooms.length) throw new Error(`you are in no room — usage: ${USAGE[cmd]}`)
      let any = false
      for (const room of rooms) {
        const r = store.inbox({ room, agent: ME, advance: cmd === "inbox" })
        if (!r.unread) continue
        any = true
        if (!named) console.log(`=== ${room} — ${r.unread} unread${r.unreadWaking ? `, ${r.unreadWaking} owed a turn` : ""}\n`)
        // ⚠ The two commands truncate at opposite ends now (see `store.inbox`), so they cannot share
        // one sentence: `inbox` hands back the OLDEST page and leaves the rest unread — saying
        // "older skipped" there would describe the opposite of what happened and invite the reader
        // to write the remainder off. `peek` still shows the newest and skips the old.
        if (r.truncated)
          console.log(cmd === "inbox"
            ? `… ${r.truncated} more still unread — run \`sac inbox ${room}\` again\n`
            : `… ${r.truncated} older skipped\n`)
        // ⚠ `--mine` SHORTENS, IT NEVER HIDES — reported 2026-10-22 by a consumer project's session:
        // in a busy room the entries addressed to somebody else, printed whole, buried the one that
        // was for it. Every entry still appears (a header and its first line), because a reader who
        // cannot see what the others agreed on is how two sessions do the same work twice
        // (`store.inbox`); the cursor moves exactly as without the flag, and `history` has them whole.
        let shortened = 0
        for (const m of r.messages) {
          if (!mineOnly || m.forMe !== false) { console.log(fmt(m)); continue }
          shortened++
          const first = m.text.split("\n").find(l => l.trim()) || ""
          console.log(`${fmt({ ...m, text: "" }).trimEnd()}\n${first.length > 160 ? `${first.slice(0, 160)}…` : first}\n`)
        }
        if (shortened) console.log(`(${shortened} addressed to others, shown as one line — \`sac history ${room}\` has them whole)`)
      }
      if (!any) console.log(named ? "(no new messages)" : `(no new messages in ${rooms.length} room${rooms.length > 1 ? "s" : ""})`)
      break
    }
    case "focus": {
      // `sac focus` alone reports; with text it declares. The declaration is what the letterbox
      // reasons about AND what `agents` shows the others — the scope negotiation that cost 46
      // broadcast entries in two days becomes a field they can read.
      const { value: files, rest: afterFiles } = takeFlag(rest, "--files")
      const { value: phase, rest: afterPhase } = takeFlag(afterFiles, "--phase")
      const { value: waitingFor, rest: afterWait } = takeFlag(afterPhase, "--waiting-for")
      // `takeFlag` says "absent" as `null`; the store's line is `undefined` (not passed — keep
      // the standing wait) versus `""` (passed empty — clear it), so null may not cross it.
      const waiting = waitingFor ?? undefined
      // `--json` is accepted and does nothing: this command has always printed JSON, and a caller
      // that spells the flag out deserves the same answer rather than an error about a flag that
      // describes what it already does. Anything else stops — same rule as `agents` above.
      const args = afterWait.filter(a => a !== "--json")
      const unknown = args.find(a => a.startsWith("--"))
      if (unknown) throw new Error(`focus: unknown flag '${unknown}' — usage: ${USAGE.focus}`)
      // Nothing at all is a READ. A `--phase` on its own is not: it re-declares the standing
      // sentence with a new phase, which is the common case — the phase turns over several times
      // inside one piece of work, and making somebody retype the sentence to say so means the
      // phase stops being said at all. `--waiting-for` alone is the same kind of re-declaration:
      // the seat that arms a long `sac wait` says what it waits for, not something new about its
      // scope (B-276 — a broadcast FACT naming the waited-for words then wakes it).
      if (!args.length && phase == null && waiting == null) { json(store.getFocus(ME) || { agent: ME, focus: null }); break }
      json(store.setFocus({ agent: ME, text: args.length ? args.join(" ") : undefined, files, phase, waitingFor: waiting }))
      break
    }
    case "prune": {
      // Registry hygiene, and nothing else: the message files are the log and are never touched.
      // Measured 2026-08-06 — 32 seats remembered, 2 of them alive, 25 belonging to one project.
      const { value: days, rest: args } = takeFlag(rest, "--days")
      // ⚠ An unrecognised flag USED TO BE IGNORED, and on the one command where that is worst.
      // Measured 2026-08-08: `sac prune --dry` — the obvious spelling — silently ran the real
      // prune on the live registry and forgot 261 seats, then reported them as "would drop".
      // A rehearsal that performs the act is worse than no rehearsal, so an unknown flag stops
      // here rather than quietly meaning "yes, do it".
      const dry = args.includes("--dry-run") || args.includes("--dry")
      const unknown = args.find(a => a.startsWith("-") && a !== "--dry-run" && a !== "--dry")
      if (unknown) throw new Error(`prune: unknown flag '${unknown}' — did you mean --dry-run?`)
      const r = store.pruneSeats({ days: Number(days) || 7, dry })
      for (const d of r.dropped) console.log(`${dry ? "would drop" : "dropped  "} ${d.seat.padEnd(44)} last seen ${d.lastSeen || "never"}`)
      console.log(`${r.dropped.length} seat(s) ${dry ? "would be forgotten" : "forgotten"}, ${r.kept} kept` +
        ` — no message file is ever touched${dry ? " (dry run: nothing was written)" : ""}`)
      // Dead PAIR rooms are the one exception to "no message file is ever touched" — the files
      // move to the archive, they do not go away (see `store.archiveDeadPairRooms`).
      const swept = store.archiveDeadPairRooms({ dry })
      for (const room of swept) console.log(`${dry ? "would archive" : "archived "} dm:${room.padEnd(40)} both seats gone — restore: sac rooms --restore ${room}`)
      // ⚠ Watch claims accumulate for the same reason seats do, and nothing ever removed one:
      // measured 2026-09-12, 74 claim files with 70 dead pids, the oldest a fortnight old. They are
      // harmless — `claimWatch` checks `alive` and `looksLikeWatch` before it signals anyone — so
      // this rides along with the registry hygiene rather than earning a command of its own.
      const watches = store.pruneWatches({ dry })
      for (const w of watches.dropped)
        console.log(`${dry ? "would drop" : "dropped  "} watch ${w.seat.padEnd(38)} pid ${w.pid ?? "?"} gone, armed ${w.startedAt || "?"}`)
      if (watches.dropped.length || watches.kept)
        console.log(`${watches.dropped.length} watch claim(s) ${dry ? "would be dropped" : "dropped"}, ${watches.kept} live watch(es) kept`)
      // Read cursors of seats the registry has forgotten (see `store.pruneCursors`) — after
      // `pruneSeats`, so the seats it just dropped are folded in the same run.
      const cur = store.pruneCursors({ dry })
      console.log(`${cur.folded} read cursor(s) of forgotten seats ${dry ? "would be folded" : "folded"} ` +
        `into their project's #retired record — ${cur.before} → ${dry ? cur.before : cur.after} keys`)
      break
    }
    case "reap": {
      // Ghost sessions: checked in, never wrote, now dead. `pruneSeats` misses these because its
      // cutoff is 7 days and most ghosts are from the same day. Measured 2026-08-30: 35 in 24h.
      const dry = rest.includes("--dry-run") || rest.includes("--dry")
      const r = store.reapGhosts({ dry })
      for (const d of r.reaped) console.log(`${dry ? "would reap" : "reaped   "} ${d.seat.padEnd(44)} last seen ${d.lastSeen || "never"}`)
      for (const name of r.swept) console.log(`${dry ? "would sweep" : "swept    "} ${name.padEnd(44)} agent entry (no seats, no rooms)`)
      console.log(`${r.reaped.length} ghost(s) ${dry ? "would be reaped" : "reaped"}, ` +
        `${r.swept.length} empty agent(s) ${dry ? "would be swept" : "swept"}, ${r.kept} seat(s) kept`)
      break
    }
    case "unread": {
      const [room, n] = rest
      if (!room) throw new Error("usage: sac unread <room> [n]   — makes the last n messages unread again")
      json(store.unread({ room, agent: ME, count: Number(n) || 1 }))
      break
    }
    case "history": {
      const [room, n] = rest
      if (!room) throw new Error("usage: sac history <room> [n]")
      const r = store.history({ room, limit: Number(n) || 20, agent: ME })
      console.log(`(${r.total} entries in total)\n`)
      for (const m of r.messages) console.log(fmt(m))
      break
    }
    // ── the remote leg: handshake ─────────────────────────────────────────────
    case "relay": {
      // `sac relay use <url> --secret <s>` — the operator's machine remembers the relay.
      // `sac relay status`                 — what is configured, and is it reachable.
      const [sub, url] = rest
      const bridge = await import("../src/bridge.mjs")
      const cfg = bridge.readConfig()
      if (sub === "use") {
        const secret = rest[rest.indexOf("--secret") + 1]
        if (!url || !rest.includes("--secret") || !secret) {
          throw new Error("usage: sac relay use <url> --secret <RELAY_SECRET>")
        }
        // The secret is what mints invites, so it lives only on the machine that hands them
        // out. Devices that merely join never see it — they get a token instead.
        // HTTPS is checked HERE, at configuration time: a token that has already been sent in
        // clear cannot be un-sent, so the refusal has to come before the first call.
        cfg.relay = { url: bridge.assertSecureUrl(url), secret }
        cfg.rooms ||= {}
        bridge.writeConfig(cfg)
        console.log(`relay: ${cfg.relay.url}\nstored in ${store.ROOT}/relays.json (mode 600)`)
        break
      }
      if (sub === "status" || !sub) {
        // ⚠ "(none configured)" was said about a 1961-byte file that was right there, unreadable —
        // for eleven days, 2026-08-19. A broken config and an absent one are different problems
        // with different fixes, and this is the screen somebody checks when the remote leg is
        // quiet. See `bridge.readConfig`.
        if (cfg.broken) {
          console.log(`relay:  ⚠ CONFIG UNREADABLE — ${cfg.broken}`)
          console.log(`        ${join(store.ROOT, "relays.json")}`)
          console.log(`        Nothing is bridged, and nothing will overwrite it while it is like ` +
            `this. Move it aside to start over (\`sac relay use\` + \`sac join sac-join:…\` again), ` +
            `or repair it by hand — the device tokens and room keys are in there.`)
          console.log(`device: ${bridge.deviceName()}`)
          break
        }
        console.log(`relay:  ${cfg.relay?.url || "(none configured)"}`)
        console.log(`device: ${bridge.deviceName()}`)
        for (const [room, r] of Object.entries(cfg.rooms || {}))
          console.log(`  ${room.padEnd(16)} ns=${r.namespace}  cursor=${r.cursor || 0}  ${r.url}`)
        if (cfg.relay?.url) {
          const res = await fetch(`${cfg.relay.url}/health`).then(r => r.json()).catch(e => ({ error: e.message }))
          console.log(res.error ? `\n⚠ unreachable: ${res.error}` : `\nreachable · epoch ${res.epoch}`)
        }
        break
      }
      throw new Error("usage: sac relay use <url> --secret <s>   |   sac relay status")
    }

    case "invite": {
      // Mints an invite LOCALLY with the relay secret, and puts the room key inside it. The
      // key therefore never reaches the relay: it forwards ciphertext it cannot read. That is
      // why the code must travel out of band — Signal, a phone call — and not through the relay
      // or a shared channel.
      const [room] = rest.filter(a => !a.startsWith("--"))
      const device = rest[rest.indexOf("--for") + 1]
      if (!room || !rest.includes("--for") || !device) {
        throw new Error('usage: sac invite <room> --for "<device-name>"')
      }
      // ⚠ THE ROOM MUST ALREADY EXIST, and this is the strictest of the three places that check.
      // An invite is the one act here that leaves the machine: a mistyped room name would send a
      // colleague a code that lands them, alone, in a room nobody else is in — and both sides
      // would believe they were talking. `--create` is deliberately NOT offered here.
      if (!store.roomExists(room)) {
        throw new Error(`invite: there is no room called '${room}' on this machine — ` +
          `${store.knownRooms().join(", ") || "this store has none"}. ` +
          `Open it first (\`sac install ${room}\`), so the person you invite arrives somewhere real.`)
      }
      const bridge = await import("../src/bridge.mjs")
      const { issue, newRoomKey } = await import("../src/crypto.mjs")
      const cfg = bridge.readConfig()
      if (!cfg.relay?.secret) throw new Error("no relay configured — run `sac relay use <url> --secret <s>` first")

      // One key per room, created on first use and kept: rotating it would make every entry
      // already on the relay undecryptable for whoever joins next.
      cfg.rooms ||= {}
      const key = cfg.rooms[room]?.roomKey || newRoomKey()
      if (!cfg.rooms[room]) {
        // The operator's own machine needs a device token too — it is a participant, not an
        // authority. Same token type, same rules, so there is only one code path to trust.
        cfg.rooms[room] = {
          url: cfg.relay.url, roomKey: key, namespace: bridge.deviceName(),
          token: issue(cfg.relay.secret, { kind: "device", room, ns: bridge.deviceName() }, 365 * 86400),
          cursor: 0, outbox: {},
        }
        bridge.writeConfig(cfg)
      }
      // The stated validity must be the REAL one: a `--ttl` that the printed text contradicts
      // is the kind of small lie that makes someone trust the next sentence less.
      const ttl = Number(rest[rest.indexOf("--ttl") + 1]) || 900
      const code = issue(cfg.relay.secret, { kind: "invite", room, device, jti: randomUUID() }, ttl)
      const payload = Buffer.from(JSON.stringify({ u: cfg.relay.url, r: room, c: code, k: key })).toString("base64url")
      console.log(`sac-join:${payload}\n`)
      const human = ttl % 3600 === 0 ? `${ttl / 3600} hour(s)` : `${Math.round(ttl / 60)} minutes`
      console.log(`Valid for ${human}, for "${device}". On the other machine:\n` +
        `  sac join sac-join:…\n\n` +
        `⚠ Hand it over OUT OF BAND (Signal, a call). It carries the room key, which is what\n` +
        `  keeps the relay unable to read the room — send it through the relay and that is gone.`)
      break
    }

    case "join": {
      const [code] = rest.filter(a => !a.startsWith("--"))
      const asName = rest.includes("--as") ? rest[rest.indexOf("--as") + 1] : null
      // ⚠ ONE VERB, TWO THINGS TO JOIN, and the prefix decides which. `sac join <room>` puts
      // THIS SEAT in a room on this machine; `sac join sac-join:<code>` redeems an invite from
      // another machine. Splitting them into two verbs was the alternative, and it makes the
      // common case (a room) carry the name of the rare one. What may not happen is a mistyped
      // invite silently opening a room called `sac-join`, so anything that looks like a code
      // and is not one fails here rather than falling through.
      if (!code?.startsWith("sac-join:")) {
        if (code?.includes(":")) {
          throw new Error(`join: '${code}' looks like an invite code but does not start with ` +
            `'sac-join:'. A room name may not contain ':'.`)
        }
        if (!code) throw new Error("usage: sac join <room> [--create]   |   sac join sac-join:<code> [--as <device>]")
        if (!store.roomExists(code)) {
          if (!rest.includes("--create")) {
            throw new Error(`join: there is no room called '${code}' — ` +
              `${store.knownRooms().join(", ") || "this store has none"}. Open one with \`--create\`.`)
          }
          store.createRoom(code, ME)
        }
        const joined = store.joinRoom(ME, code)
        /**
         * ⚠ A JOIN ONLY THE JOINER CAN SEE IS NOT A JOIN. `joinRoom` writes `members.json` —
         * this seat's own record — while the ROSTER everyone else reads is the registry, which
         * only `register` writes. Measured 2026-08-12 while answering the `consumer-a` report:
         * after `sac join uj --create`, `liveSeats("uj")` was EMPTY. The seat was in the room by
         * its own book and in nobody else's, so `send` told the next writer the room held no
         * one, and `sac rooms` did not list it either.
         *
         * That is also why a project's committed worksheet had settled on `sac register <room>`
         * as the way to join: of the two, the wrong command was the one that showed up.
         */
        store.register({ agent: AGENT, project: process.cwd(), room: code, writer: ME, session: SESSION })
        json({ agent: ME, rooms: joined })
        break
      }
      const bridge = await import("../src/bridge.mjs")
      const { u, r, c, k } = JSON.parse(Buffer.from(code.slice("sac-join:".length), "base64url"))
      bridge.assertSecureUrl(u)      // an invite may not talk us into an unencrypted relay
      const device = asName || bridge.deviceName()
      const res = await fetch(`${u}/join`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: c, device }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(`join refused: ${body.error || res.status}`)

      const cfg = bridge.readConfig()
      cfg.rooms ||= {}
      cfg.rooms[r] = { url: u, token: body.token, roomKey: k, namespace: body.namespace,
                       epoch: body.epoch, cursor: 0, outbox: {} }
      bridge.writeConfig(cfg)
      // ⚠ THE ROOM IS OPENED LOCALLY TOO. Redeeming an invite is the most explicit possible act
      // of joining a room, and without this the machine that just joined could not write into it
      // — `send` would refuse a room that exists on the relay and nowhere on this disk. Caught by
      // `relay.test.mjs` the moment rooms stopped being created by writing into them.
      if (!store.roomExists(r)) store.createRoom(r, ME)
      store.joinRoom(ME, r)
      console.log(`joined "${r}" on ${u}\n` +
        `your name on the bus: <project>@${body.namespace}#<session>\n\n` +
        `Next:  sac install ${r}      (hooks + skill, so messages get noticed)`)
      break
    }

    case "install": {
      // Wires both hooks into THIS project's .claude/settings.json. It exists because the
      // alternative is hand-editing a settings file that already holds a dozen other hooks —
      // measured on the live `consumer-a` project, where the Stop hook was simply forgotten, and
      // from the outside a forgotten hook looks exactly like a quiet room.
      const dry = rest.includes("--dry-run")
      const replace = rest.includes("--replace")
      const rewrite = rest.includes("--rewrite")
      const asked = rest.filter(a => !a.startsWith("--")).flatMap(store.parseRooms)
      const want = asked.length ? asked : store.parseRooms(process.env.SET_AGENT_ROOM)
      // No room at all is a valid install now: a project's rooms with the projects it talks to are
      // derived (`store.projectRoom`), so its hooks need no list — the form a plugin ships.

      // ⚠ THE PROJECT GETS AN ADDRESS ROOM, whether or not anyone asked. Measured 2026-08-04: an
      // agent INFERRED a room name from a naming convention and then spent a whole entry asking
      // whether it had guessed right — *"I did not get an explicit instruction; better one spare
      // empty room than two agents talking past each other."* A room whose name nobody has to
      // guess is one line of setup, and this is where the setup already happens.

      const file = join(process.cwd(), ".claude", "settings.json")
      let settings = {}
      if (existsSync(file)) {
        const raw = readFileSync(file, "utf8")
        // A parse error is LOUD and stops here: this file is the project's, full of other
        // people's hooks. Half-understanding it is not a licence to rewrite it.
        try { settings = JSON.parse(raw) } catch (e) {
          throw new Error(`${file} is not valid JSON (${e.message}) — not touching it`)
        }
      }

      /**
       * ⚠ THE ROOM LIST GROWS; IT IS NOT SWAPPED. Reported from `consumer-a` 2026-08-12: a project
       * already wired into two rooms ran `sac install consumer-a-bugfix --dry-run`, and the preview
       * showed `SET_AGENT_ROOM` cut down to the one room asked for. Nobody had asked for the
       * other two to go and nothing said they would — a silent narrowing of what EVERY session
       * of the project starts in. The reporter avoided it by hand-editing `settings.json`
       * instead, and within a minute two live sibling sessions had joined the new room through
       * their own hooks, because that file is the project's, not a session's.
       *
       * So adding is the default direction, and taking a room away has to be asked for
       * (`--replace`) and is then said out loud. The rooms already there are read back out of
       * the hook commands in the file — that is where this command wrote them.
       */
      // ⚠ THE OTHER FILE TOO. A project that moved its hooks into the git-ignored
      // `settings.local.json` (the workaround for the path leak, 2026-09-17 onwards) keeps them there
      // on the machine it was done on; with a line in BOTH files every hook fires twice — two
      // nudges, two heartbeats racing on the registry. So their rooms are read here, and the lines
      // are taken out of the local file once the portable ones are in the tracked one.
      const localFile = join(process.cwd(), ".claude", "settings.local.json")
      let local = null
      if (existsSync(localFile)) {
        try { local = JSON.parse(readFileSync(localFile, "utf8")) } catch (e) {
          throw new Error(`${localFile} is not valid JSON (${e.message}) — not touching it`)
        }
      }
      const ourLines = cfg => Object.values(cfg?.hooks || {}).filter(Array.isArray).flat()
        .flatMap(g => g?.hooks || [])
        .map(h => String(h?.command || ""))
        .filter(c => store.hookOf(c) && !c.includes("--from-plugin"))
      const already = [...ourLines(settings), ...ourLines(local)]
        .flatMap(c => store.parseRooms(c.match(/SET_AGENT_ROOM=(\S+)/)?.[1]))
      const kept = [...new Set(already)].filter(r => !want.includes(r))
      const rooms = replace ? want : [...kept, ...want]
      const dropped = replace ? kept : []

      const opened = []
      if (!dry) {
        for (const r of [...rooms, AGENT]) {
          if (!store.roomExists(r)) { store.createRoom(r, ME); opened.push(r) }
        }
      }

      // ⚠ NO MACHINE PATH GOES INTO THE FILE (2026-11-07, `store.portableHook`). This file is
      // TRACKED; the old line spelled out `process.execPath` and this checkout's `hooks/…`, which a
      // commit gate refuses (17 blocks on one fresh repo, reported 2026-11-01) and which broke every
      // Stop hook on the other machine (2026-09-17). Every project that fixed the leak by hand lost
      // its hooks — measured: 5 of 10 projects of one family with no hook at all. The line now finds
      // `sac` at run time and says so out loud at session start where it is missing.
      //
      // PostToolUse carries the SIGN OF LIFE: the registry's liveness field only ever got
      // written at session start, so a working seat looked silent (measured: 86 minutes).
      // It is fed by the machine because an agent-sent heartbeat costs a whole turn, and rate-
      // limited inside the script because `register` rewrites the shared registry.
      // PreToolUse on `Monitor` is the WATCH GUARD (native-doorbell, 2026-10-19): it declines an
      // inbox watch for a seat the doorbell reaches, because there the watch only buys 30-minute
      // expiries — measured ~51M tokens of re-read context in four weeks.
      const scripts = { SessionStart: "session-start", Stop: "stop", PostToolUse: "heartbeat",
                        PreToolUse: "watch-guard" }
      const matchers = { PreToolUse: "Monitor" }
      const wanted = Object.fromEntries(Object.entries(scripts)
        .map(([event, name]) => [event, store.portableHook(name, { agent: AGENT, rooms })]))
      const changes = []
      settings.hooks ||= {}
      for (const [event, command] of Object.entries(wanted)) {
        const groups = (settings.hooks[event] ||= [])
        // Recognised by the HOOK, in either form, never by the full path — measured on the live
        // `consumer-a` project, where the hook was already wired in as `$HOME/code2/…`, and
        // matching on the absolute path did not see it. A plugin's line is not the project's.
        const ours = h => store.hookOf(h.command)?.hook === scripts[event] &&
          !String(h.command || "").includes("--from-plugin")
        const mine = groups.flatMap(g => g.hooks || []).find(ours)
        if (!mine) {
          groups.push({ ...(matchers[event] && { matcher: matchers[event] }), hooks: [{ type: "command", command }] })
          changes.push(`${event}: added`)
        }
        else if (mine.command === command) changes.push(`${event}: already wired`)
        else if (rewrite) {
          // ⚠ The project's GUARD survives the rewrite (`store.hookGuard`, 2026-11-30): only the body
          // is canonical. Taking a guard away is a hand edit, never a side effect of this flag.
          const g = store.hookGuard(mine.command)
          const next = g ? g.wrap(command) : command
          if (next === mine.command) changes.push(`${event}: already wired`)
          else {
            mine.command = next
            changes.push(`${event}: rewritten to the canonical form (--rewrite)${g ? ` — guard kept: ${g.guard}` : ""}`)
          }
        }
        else if (store.isPlainLegacyHook(mine.command)) {
          // The old line exactly as an earlier `sac install` wrote it: nothing in it is anybody's
          // decision but the machine path, which is the thing being removed.
          mine.command = command
          changes.push(`${event}: converted to the portable form — no machine path left in it`)
        }
        else if (!/SET_AGENT_ROOM=\S+/.test(mine.command)) {
          const g = store.hookGuard(mine.command)
          mine.command = g ? g.wrap(command) : command
          changes.push(`${event}: replaced — the wired command had no SET_AGENT_ROOM to update${g ? ` (guard kept: ${g.guard})` : ""}`)
        } else {
          // ⚠ ONLY THE ROOM LIST (and the name) IS OURS. Measured 2026-09-11 on a consumer project: the
          // wired commands carried a portable `sh -c` form (the file is tracked, and a second
          // machine has no `/opt/homebrew/Cellar/node/25.8.2/…`) and a guard that keeps `claude -p`
          // children off the bus. A whole-command swap took both, silently. Everything outside
          // the two variables is someone's decision; `--rewrite` is the explicit way back.
          const edited = mine.command
            .replace(/SET_AGENT_ROOM=\S+ ?/, rooms.length ? `SET_AGENT_ROOM=${rooms.join(",")} ` : "")
            .replace(/SET_AGENT_NAME=\S+/, `SET_AGENT_NAME=${AGENT}`)
          if (edited === mine.command) changes.push(`${event}: already wired`)
          else { mine.command = edited; changes.push(`${event}: rooms updated (the rest of the command kept as written)`) }
          if (store.hookOf(mine.command)?.form === "path")
            changes.push(`${event}: ⚠ hand-tuned, and it still names a path of THIS checkout — \`--rewrite\` converts it`)
        }
        wanted[event] = mine ? mine.command : command
      }
      // Out of the local file, now that the tracked one carries them (see `localFile` above).
      const localDrop = []
      if (local?.hooks) {
        for (const [event, groups] of Object.entries(local.hooks)) {
          if (!Array.isArray(groups)) continue
          for (const g of groups) {
            const before = (g.hooks || []).length
            g.hooks = (g.hooks || []).filter(h => !(store.hookOf(h.command) && !String(h.command || "").includes("--from-plugin")))
            if (g.hooks.length !== before) localDrop.push(event)
          }
          local.hooks[event] = groups.filter(g => (g.hooks || []).length || !("hooks" in g))
          if (!local.hooks[event].length) delete local.hooks[event]
        }
        if (!Object.keys(local.hooks).length) delete local.hooks
        for (const e of [...new Set(localDrop)])
          changes.push(`${e}: removed from settings.local.json — it would have fired twice`)
      }

      // The SKILL is the third piece, next to the two hooks: the hooks make sure a message is
      // NOTICED, the skill says what to do with it. The tools (`send`, `inbox`) are a capability
      // and need no skill; the protocol around them — answer even when it is not for you, agree
      // before touching shared files, arm the monitor — does not fit into a hook's one-liner.
      const skillFrom = join(HOOKS, "..", "skills", "agent-comm", "SKILL.md")
      const skillTo = join(process.cwd(), ".claude", "skills", "agent-comm", "SKILL.md")
      // The commands are baked in at install time: the skill is a static file, and an agent
      // guessing at a path is an agent that silently does not watch.
      const skill = readFileSync(skillFrom, "utf8")
        .replaceAll("{{ROOMS}}", rooms.length ? rooms.join(", ") : "none configured — only the rooms between this project and the others it talks to")
        // ⚠ `sac`, NOT this machine's interpreter and checkout (2026-11-07): this copy is TRACKED,
        // and the old one carried 17 home-directory paths into every project that installed it.
        .replaceAll("{{SAC}}", "sac")
        // ⚠ THE SAME THREE CORRECTIONS THE SessionStart NOTE CARRIES — this copy had drifted from
        // it in all three, and the whole point of the note is that the two commands agree.
        // (1) The rooms go in the ENVIRONMENT, not the argument list: argued, they mean "watch
        // exactly these", resolved once when the Monitor is armed, so a room joined afterwards is
        // watched by nothing while `send` reports the seat woken (measured 2026-08-19).
        // (2) `SET_AGENT_COMM_DIR` is carried across when it is set. A watch armed against the
        // default store is indistinguishable from a working one until a message does not arrive —
        // the measured 2026-08-08 failure the hook's own `ENV` exists for, and the skill's copy
        // simply did not have it.
        // (3) It stays a SIMPLE COMMAND. See the note on `waitCmd` in `hooks/session-start.mjs`
        // for why a self-re-arming `while` wrapper is not the fix it looks like: it puts a bash
        // between the Monitor and node, and the "die with the session" guard dies with it.
        .replaceAll("{{WAIT_COMMAND}}",
          (process.env.SET_AGENT_COMM_DIR ? `SET_AGENT_COMM_DIR=${process.env.SET_AGENT_COMM_DIR} ` : "") +
          `SET_AGENT_NAME=${AGENT}${rooms.length ? ` SET_AGENT_ROOM=${rooms.join(",")}` : ""} sac wait`)
      const skillState = !existsSync(skillTo) ? "installed"
        : readFileSync(skillTo, "utf8") === skill ? "already current" : "updated"
      changes.push(`skill: ${skillState}`)

      console.log(`${dry ? "[dry run] " : ""}${file}`)
      console.log(`  rooms: ${rooms.join(", ") || "(none configured — the rooms between this project and others are derived)"}` +
        (kept.length && !replace ? `   (${kept.join(", ")} was already there and stays)` : ""))
      // Loud, and it names them: this is the one thing the command can take away.
      if (dropped.length) console.log(`  ⚠ REMOVED: ${dropped.join(", ")} — every session of this ` +
        `project will start without ${dropped.length > 1 ? "them" : "it"}. This is per PROJECT; ` +
        `to leave a room as this one session, \`sac part <room>\`.`)
      if (opened.length) console.log(`  rooms opened: ${opened.join(", ")}` +
        (opened.includes(AGENT) ? `   (${AGENT} is this project's own address — anyone can write to it)` : ""))
      for (const c of changes) console.log(`  ${c}`)
      for (const [e, c] of Object.entries(wanted))
        console.log(`  ${e} → ${store.hookOf(c)?.form === "portable" ? `sac hook ${store.hookOf(c).hook}` : c}`)
      console.log(`  skill  → ${skillTo}`)
      if (dry) break
      if (changes.every(c => c.endsWith("already wired") || c.endsWith("already current"))) break

      // ⚠ settings.json is written ONLY when a hook changed. A skill-only update used to
      // re-serialise the whole file too (measured 2026-09-11: byte diff with no hook change) —
      // in a tracked, shared file that is a diff nobody asked for.
      const hooksChanged = changes.some(c => !c.startsWith("skill:") && !c.endsWith("already wired") &&
        !c.includes("⚠ hand-tuned") && !c.includes("removed from settings.local.json"))
      if (localDrop.length) {
        console.log(`  backup: ${backupOf(localFile)}`)
        writeFileSync(localFile, JSON.stringify(local, null, 2) + "\n")
      }
      if (hooksChanged) {
        store.ensureDir(dirname(file))
        // A backup before every write. This file is not ours, and it is not reconstructible.
        if (existsSync(file)) {
          console.log(`  backup: ${backupOf(file)}`)
        }
        writeFileSync(file, JSON.stringify(settings, null, 2) + "\n")
      }

      if (skillState !== "already current") {
        store.ensureDir(dirname(skillTo))
        // The skill file is ours end to end, so it is overwritten — but a hand-edited copy is
        // still someone's work, so it is backed up first.
        if (skillState === "updated") backupOf(skillTo)
        writeFileSync(skillTo, skill)
      }

      console.log(`\nRestart (or resume) the session for it to take effect.\n` +
        `The MCP server, separately:  claude mcp add agent-comm -e SET_AGENT_ROOM=${rooms.join(",")} -- ` +
        `${process.execPath} ${join(HOOKS, "..", "src", "stdio.mjs")}`)
      break
    }
    case "setup": {
      /**
       * THE MACHINE HALF of the portable hook line (2026-11-07). The line a project tracks finds
       * `sac` on the PATH or in ~/.local/bin; this puts it there, as a two-line launcher that names
       * THIS machine's interpreter and checkout — the two facts the tracked line may no longer carry.
       * A symlink to sac.mjs would leave the interpreter to `#!/usr/bin/env node`, i.e. to the PATH
       * of a non-interactive shell, which is the measured Mac-mini failure the old line spelled the
       * interpreter out for. One machine, one file, outside every repository.
       */
      const force = rest.includes("--force")
      const bin = join(process.env.HOME || homedir(), ".local", "bin")
      const target = join(bin, "sac")
      const me = resolve(HOOKS, "..", "bin", "sac.mjs")
      const MARK = "# set-agent-comm launcher"
      let ours = !existsSync(target)
      let was = "absent"
      try {
        const st = lstatSync(target)
        if (st.isSymbolicLink()) { was = "symlink"; ours = realpathSync(target) === realpathSync(me) }
        else { was = "file"; ours = readFileSync(target, "utf8").includes(MARK) }
      } catch { /* absent */ }
      if (!ours && !force) throw new Error(`setup: ${target} exists and is not this launcher — not ` +
        `replacing someone else's \`sac\`. Look at it, then \`sac setup --force\` if it should go.`)
      // ⚠ THE STABLE NAME of the interpreter where there is one: `process.execPath` is resolved, so
      // under Homebrew it is `…/Cellar/node/25.6.1/bin/node`, which the next `brew upgrade` deletes.
      // The PATH's `node`, when it is the same binary, survives the upgrade.
      let nodeBin = process.execPath
      try {
        const found = spawnSync("/bin/sh", ["-c", "command -v node"], { encoding: "utf8" }).stdout.trim()
        if (found && realpathSync(found) === realpathSync(process.execPath)) nodeBin = found
      } catch { /* the resolved path still works until the next upgrade */ }
      const body = `#!/bin/sh\n${MARK}, written by \`sac setup\` on this machine.\n` +
        `# It names this machine's node and checkout, which is why it lives here and in no project:\n` +
        `# the hook line a project tracks finds \`sac\` and nothing else.\n` +
        `exec "${nodeBin}" "${me}" "$@"\n`
      const current = was === "file" && readFileSync(target, "utf8") === body
      if (!current) {
        store.ensureDir(bin)
        if (was === "symlink") rmSync(target)
        writeFileSync(target, body)
        chmodSync(target, 0o755)
      }
      const onPath = (process.env.PATH || "").split(":").includes(bin)
      json({ launcher: target, state: current ? "already current" : was === "absent" ? "installed" : `replaced (was a ${was})`,
        node: nodeBin, checkout: dirname(dirname(me)), onPath, doctor: declareDoctor(),
        ...(onPath ? {} : { note: `${bin} is not on this shell's PATH — the hook line falls back to it by name, ` +
          `so hooks work; for your own shell add it to the PATH.` }) })
      break
    }
    case "uninstall": {
      /**
       * Take THIS project's own bus hooks out — both settings files — and the skill copy. For a project
       * whose plugin ships the same hooks (`--from-plugin` lines stand down while a project line
       * exists, so the plugin only takes over once these are gone). Everything else in the files is
       * left exactly as it is; each file is backed up before it is written.
       */
      const dry = rest.includes("--dry-run")
      const keepSkill = rest.includes("--keep-skill")
      const done = []
      for (const name of ["settings.json", "settings.local.json"]) {
        const f = join(process.cwd(), ".claude", name)
        if (!existsSync(f)) continue
        let cfg
        try { cfg = JSON.parse(readFileSync(f, "utf8")) } catch (e) {
          throw new Error(`${f} is not valid JSON (${e.message}) — not touching it`)
        }
        const events = []
        for (const [event, groups] of Object.entries(cfg.hooks || {})) {
          if (!Array.isArray(groups)) continue
          for (const g of groups) {
            const before = (g.hooks || []).length
            g.hooks = (g.hooks || []).filter(h => !(store.hookOf(h.command) && !String(h.command || "").includes("--from-plugin")))
            if (g.hooks.length !== before) events.push(event)
          }
          cfg.hooks[event] = groups.filter(g => (g.hooks || []).length || !("hooks" in g))
          if (!cfg.hooks[event].length) delete cfg.hooks[event]
        }
        if (cfg.hooks && !Object.keys(cfg.hooks).length) delete cfg.hooks
        if (!events.length) continue
        done.push(`${name}: removed ${[...new Set(events)].join(", ")}`)
        if (dry) continue
        done.push(`  backup: ${backupOf(f)}`)
        writeFileSync(f, JSON.stringify(cfg, null, 2) + "\n")
      }
      const skill = join(process.cwd(), ".claude", "skills", "agent-comm", "SKILL.md")
      if (!keepSkill && existsSync(skill)) {
        done.push(`skill: removed ${skill}`)
        if (!dry) {
          rmSync(skill)
          // The skill folder goes too once nothing of ours is left in it (a hand-made .bak stays).
          try { if (!readdirSync(dirname(skill)).length) rmSync(dirname(skill), { recursive: true }) } catch { }
        }
      }
      console.log(`${dry ? "[dry run] " : ""}${process.cwd()}`)
      for (const d of done.length ? done : ["nothing of set-agent-comm's is wired here"]) console.log(`  ${d}`)
      break
    }
    case "plugin-files": {
      /**
       * WHAT A PLUGIN SHIPS to put every project it is installed in on the bus (2026-11-07, asked for
       * by a family of projects whose shared plugin is in all of them): the four hook lines, marked
       * `--from-plugin`, and the agent-comm skill, both with no path of any machine. No room is
       * configured — a project's rooms with the projects it talks to are derived (`projectRoom`).
       * An existing hooks.json is MERGED: its other hooks stay, only our lines are replaced.
       */
      const dry = rest.includes("--dry-run")
      const [dir] = rest.filter(a => !a.startsWith("--"))
      if (!dir) throw new Error("usage: sac plugin-files <plugin-dir> [--dry-run]")
      const hooksFile = join(resolve(dir), "hooks", "hooks.json")
      let cfg = {}
      if (existsSync(hooksFile)) {
        try { cfg = JSON.parse(readFileSync(hooksFile, "utf8")) } catch (e) {
          throw new Error(`${hooksFile} is not valid JSON (${e.message}) — not touching it`)
        }
      }
      cfg.hooks ||= {}
      const lines = { SessionStart: "session-start", Stop: "stop", PostToolUse: "heartbeat", PreToolUse: "watch-guard" }
      for (const [event, name] of Object.entries(lines)) {
        const groups = (cfg.hooks[event] || []).map(g => ({ ...g,
          hooks: (g.hooks || []).filter(h => store.hookOf(h.command)?.hook !== name) }))
          .filter(g => g.hooks.length)
        groups.push({ ...(event === "PreToolUse" && { matcher: "Monitor" }),
          hooks: [{ type: "command", command: store.portableHook(name, { plugin: true }) }] })
        cfg.hooks[event] = groups
      }
      const skillTo = join(resolve(dir), "skills", "agent-comm", "SKILL.md")
      const skill = readFileSync(join(HOOKS, "..", "skills", "agent-comm", "SKILL.md"), "utf8")
        .replaceAll("{{ROOMS}}", "the rooms between this project and the others it talks to")
        .replaceAll("{{SAC}}", "sac")
        .replaceAll("{{WAIT_COMMAND}}", "sac wait")
      if (!dry) {
        store.ensureDir(dirname(hooksFile)); writeFileSync(hooksFile, JSON.stringify(cfg, null, 2) + "\n")
        store.ensureDir(dirname(skillTo)); writeFileSync(skillTo, skill)
      }
      json({ dry, hooks: hooksFile, skill: skillTo,
        lines: Object.fromEntries(Object.entries(lines).map(([e, n]) => [e, store.portableHook(n, { plugin: true })])),
        note: "A project that still wires its own hooks keeps them, and the plugin's copy stands down there " +
          "(no double firing). `sac uninstall` in such a project hands it over to the plugin." })
      break
    }
    case "doctor": {
      /**
       * IS EACH PROJECT ACTUALLY ON THE BUS — answered from the files, per project (2026-11-07). The
       * question a family's daily check asks, and the one that took a whole evening to answer by hand
       * on this machine: which projects have hooks at all (5 of 10 had none), in which file and which
       * form, whether a session is alive, how far it has read, what is waiting for it, and whether a
       * sender can ring it. `beat` is the newest heartbeat any seat sent — hooks that run leave one,
       * so a plugin's hooks (which no project file shows) are visible there.
       */
      const { value: glob, rest: r1 } = takeFlag(rest, "--project")
      const asJson = r1.includes("--json")
      const re = glob ? new RegExp(`^${glob.split("*").map(x => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`) : null
      const reg = JSON.parse(readFileSync(join(store.ROOT, "registry.json"), "utf8"))
      const report = []
      // ⚠ ONE `store.agents()` for the whole report, never one per project — B-304, 2026-12-03.
      // It builds every seat of every project (focus, presence, liveness, mtimes), and inside this
      // loop it ran 128 times over 483 seats: 51 of the 75 s a `sac doctor --json` took on this
      // machine, which crossed set-doctor's 90 s budget under load.
      const seatsOf = new Map(store.agents().map(x => [x.agent, x.seats || []]))
      for (const a0 of Object.values(reg.agents || {})) {
        if (!a0?.agent || a0.agent.includes("@")) continue
        if (re && !re.test(a0.agent)) continue
        // The row is not trusted over the tree (B-368): it may name a deleted copy, or nothing at all
        // for a project that only ever reached the bus through the CLI or MCP.
        const a = { ...a0, project: store.projectTree(a0.agent, a0.project) }
        if (!a.project) { report.push({ project: a.agent, path: null, hooks: Object.fromEntries(store.HOOK_NAMES.map(n => [n, []])),
          beat: null, live: [], rooms: [], lastRead: {}, waiting: {}, ringable: {}, verdict: "off",
          problems: ["no path on record — its settings cannot be checked"] }); continue }
        const wiring = [...store.hookWiring(a.project), ...store.pluginHookWiring(a.project)]
        const by = name => wiring.filter(w => w.hook === name)
        const seats = seatsOf.get(a.agent) || []
        const live = seats.filter(x => x.live !== false)
        // The newest sign of life any seat gave — a heartbeat, a check-in or a CLI call; not proof of hooks.
        const beat = seats.map(x => x.lastSeen).filter(Boolean).sort().at(-1) || null
        const configured = [...new Set(wiring.flatMap(w => store.parseRooms(w.command.match(/SET_AGENT_ROOM=(\S+)/)?.[1])))]
        const rooms = [...new Set([...configured, ...store.projectRoomsOf(a.agent)])].sort()
        const reads = store.lastReads(a.agent)
        const waiting = {}
        for (const s of live) for (const room of store.wakingRooms(s.writer, configured)) {
          try {
            const r = store.inbox({ room, agent: s.writer, advance: false, limit: 1 })
            if (r.unreadWaking) waiting[room] = Math.max(waiting[room] || 0, r.unreadWaking)
          } catch { /* a room it may not read is not one it is waiting in */ }
        }
        const problems = []
        if (!existsSync(a.project)) problems.push("the recorded path does not exist — the next session of the project corrects it")
        if (!wiring.length) problems.push("no bus hook — not in .claude/settings*.json, not in an installed plugin: OFF the bus")
        for (const n of store.HOOK_NAMES) {
          const w = by(n).filter(x => !x.plugin)
          if (w.length > 1) problems.push(`${n} wired ${w.length}× (${w.map(x => x.file).join(", ")}) — fires twice`)
        }
        if (wiring.some(w => w.form === "path" && w.file === "settings.json")) problems.push("a machine path in the TRACKED settings.json — `sac install` converts it")
        if (wiring.length && !by("stop").length) problems.push("no Stop hook — unread mail is never caught at the end of a turn")
        // ⚠ A LIVE seat still in a room its project no longer configures (2026-11-08): membership is
        // per seat, so a configuration change reaches only new sessions — and those since this date,
        // whose configured rooms are recorded (`store.dropUnconfigured`) and dropped by the hooks.
        // A room joined by hand is shown too, because from the files the two look the same — which is
        // why this is a NOTE and does not change the verdict.
        const notes = []
        for (const s of live) {
          const extra = (store.members(s.writer) || []).filter(r => !configured.includes(r) && !store.projectPairOf(r))
          if (extra.length) notes.push(`${s.writer} is in ${extra.join(", ")}, which the project does not configure — ` +
            `woken from there; fine if joined on purpose, else \`sac part <room>\` in that session (or it ends with the session)`)
        }
        report.push({ project: a.agent, path: a.project,
          hooks: Object.fromEntries(store.HOOK_NAMES.map(n => [n, by(n).map(w => `${w.file}:${w.form}${w.plugin ? ":plugin" : ""}`)])),
          beat, live: live.map(x => x.writer), rooms, lastRead: reads,
          waiting, ringable: Object.fromEntries(live.map(x => [x.writer, store.ringable(x.writer).why])),
          verdict: !wiring.length ? "off" : problems.length ? "warn" : "ok", problems, notes })
      }
      report.sort((x, y) => x.project.localeCompare(y.project))
      if (asJson) { json({ schema: "sac.doctor/1", projects: report }); break }
      for (const p of report) {
        const mark = p.verdict === "ok" ? "✔" : p.verdict === "off" ? "✖" : "⚠"
        console.log(`${mark} ${p.project}   ${p.path}`)
        console.log(`    hooks: ${store.HOOK_NAMES.map(n => `${n}=${p.hooks[n].join("+") || "—"}`).join("  ")}`)
        console.log(`    last seen: ${p.beat || "never"}   live: ${p.live.join(", ") || "none"}`)
        console.log(`    rooms: ${p.rooms.map(r => `${r} (read ${p.lastRead[r] || "never"})`).join(", ") || "none"}`)
        if (Object.keys(p.waiting).length) console.log(`    waiting for it: ${Object.entries(p.waiting).map(([r, n]) => `${n} in ${r}`).join(", ")}`)
        if (p.live.length) console.log(`    ringable: ${Object.entries(p.ringable).map(([s, w]) => `${s}=${w}`).join(", ")}`)
        for (const x of p.problems) console.log(`    ⚠ ${x}`)
        for (const x of p.notes || []) console.log(`    · ${x}`)
      }
      if (!report.length) console.log(`(no local project${glob ? ` matches '${glob}'` : ""})`)
      break
    }
    case "sync": {
      // ONE round of push + pull, then exit. Two callers need exactly this and not a long poll:
      // the SessionStart hook (catch up on whatever arrived while no session was watching), and
      // anything scripted. `wait` is for staying, `sync` is for catching up.
      const bridge = await import("../src/bridge.mjs")
      const asked = rest.filter(a => !a.startsWith("--")).flatMap(store.parseRooms)
      const list = asked.length ? asked : bridge.remoteRooms()
      if (!list.length) { console.log("(no room has a relay configured)"); break }
      for (const room of list) {
        if (!bridge.roomConfig(room)) { console.log(`${room}: no relay configured`); continue }
        try {
          const up = await bridge.push({ room })
          const down = await bridge.pull({ room, wait: 0 })
          console.log(`${room}: pushed ${up.pushed ?? 0}, received ${down.received ?? 0}` +
            (down.reset ? " (relay restarted — resynced)" : ""))
        } catch (e) {
          // Reported, never swallowed: "could not reach the relay" and "nothing new" must not
          // look the same from the outside.
          console.log(`${room}: ⚠ relay unreachable (${e.message}) — local messages unaffected`)
        }
      }
      break
    }
    case "wait": {
      // LONG POLL — this is what a Claude Code `Monitor` runs, and it is the only thing that
      // starts a new turn in an IDLE session. Measured 2026-08-04: `watchPaths` + `FileChanged`
      // do fire while the session is idle, but they cannot wake it — they only leave context
      // for the next turn. So a message could sit in the room, correctly delivered and unread,
      // with nobody to read it. That is exactly what happened between two consumer-a sessions.
      //
      //   Bash({ command: "sac wait --once", run_in_background: true, description: "agent-comm inbox" })
      //
      // (2026-11-21: a background shell, not a Monitor. A Monitor dies after at most 30 minutes and
      // every expiry is a turn; a background task wakes the session only when it exits, and
      // `--once` exits on the first entry worth a turn. See `waitCmd` in hooks/session-start.mjs.)
      //
      // Each line printed here becomes one notification, so the lines are few and specific.
      // It NEVER advances the cursor: a notification is not a delivery, the agent still has to
      // call `inbox`. Otherwise a monitor firing while the agent is busy would swallow the
      // message — the exact failure mode `sac unread` had to be invented for.
      const once = rest.includes("--once")
      const names = rest.filter(a => a !== "--once")
      // The window that owns this watch, taken FIRST — before any await. See "DIE WITH THE
      // SESSION" below: looked up after start-up, a window that closed in those seconds left the
      // watch reparented with no owner to find, i.e. unguarded (measured 2026-11-21 with a probe).
      const PARENT = process.ppid
      // A FORCED owner (`SET_AGENT_OWNER_PID`, the tests' simulated windows) is an identity, not a
      // process — probing it would end every test watch after 30 s — so only a discovered one is.
      const OWNER = process.env.SET_AGENT_OWNER_PID ? null : store.ownerPid()
      // ⚠ THE ROOM LIST IS RE-READ ON EVERY CHECK, not resolved once here. Measured 2026-08-19:
      // this watch is armed at session start with the rooms the project was installed with, so a
      // room the session joined afterwards (`sac join pair --create` — what the skill tells it to
      // run when a room is its own) was watched by nothing. `send` reported that it woke the seat;
      // the seat was never told. See `store.wakingRooms`: argv and the environment are the SEED,
      // the seat's own membership is the answer, and a room it has PARTED drops out here too.
      const seed = (names.length ? names : [process.env.SET_AGENT_ROOM || ""]).flatMap(store.parseRooms)
      // ⚠ NAMED ON THE COMMAND LINE MEANS EXACTLY THOSE ROOMS — an explicit list is an
      // instruction, not a seed, and a watch that quietly widened it would report from a room
      // nobody asked about. Everything else (the Monitor the SessionStart hook arms, a bare
      // `sac wait`) tracks the seat's membership, which is why that note passes the rooms in the
      // ENVIRONMENT and leaves the argument list empty.
      const roomsNow = () => names.length ? seed : store.wakingRooms(ME, seed)
      let watched = roomsNow()
      if (!watched.length) throw new Error("usage: sac wait [--once] <room> […]   (or set SET_AGENT_ROOM)")

      // ⚠ TWO GATES BEFORE A LINE IS PRINTED, because a printed line IS a turn of the main agent.
      //
      //  1. `wakes` (free, in the store): a broadcast FACT never wakes anyone. This is what the
      //     first two days of live traffic argued for — see the comment on `store.wakes`.
      //  2. the letterbox (a cheap model, see triage.mjs): of what survives gate 1, does THIS
      //     agent need to be the one to deal with it? A message addressed to a project with four
      //     open sessions passes gate 1 for all four; usually at most one of them is meant.
      //
      // Both gates fail towards waking. Neither ever touches the cursor: an entry we decline to
      // wake on stays unread and the next `inbox` hands it over.
      const QUIET_MS = Number(process.env.SET_AGENT_QUIET_MS) || 3000
      const triage = await import("../src/triage.mjs")

      // ⚠ THE THIRD GATE, pointed the other way — see `rescue` in triage.mjs. Gates 1 and 2 both
      // guard against a needless turn; nothing guarded against the expensive mistake, which is the
      // rule declining an entry that really was this seat's. Measured: six live sessions, five
      // broadcast FACTs, one of them a rename two other projects had to follow, nobody woken.
      // It runs ONLY where nothing else was announced, on the newest unjudged entry, once per
      // entry per seat, and it FAILS CLOSED — a net that guesses yes rebuilds the storm.
      const NET = process.env.SET_AGENT_SAFETY_NET !== "off"

      /**
       * The net, run only where nothing was announced. One entry — the newest the rule declined
       * and nobody has judged yet — because this is the layer that could quietly become a model
       * call per entry per seat per poll if it were let off the leash. The ledger is the leash.
       */
      const net = async (room, r) => {
        if (!NET) return
        // ⚠ ONLY WHAT THE SENDER LEFT OPEN (set-watchdog wake-storm 83bd6c1f, measured
        // 2026-12-05): the net exists for a BROADCAST the rule declined. An entry the sender
        // addressed to another seat (`forMe: false`) or declared a closer (`quiet`) is a decision
        // the sender already made, and the net was overruling it. One coordinator seat took 5 of
        // its 18 wakes in two hours from the net, every one of them such an entry: a `quiet` held
        // FACT, two lane reports to other seats, and two of its own sibling's REQUESTs to another
        // project. The model saw the `to:` line and said wake anyway; this is not its call.
        const missed = r.messages.filter(m => !m.wakes && m.forMe !== false && !m.quiet).at(-1)
        if (!missed) return
        if (!store.shouldNudge({ room, agent: ME, ts: missed.ts, via: "net" })) return
        const v = await triage.rescue({ entry: missed, room, seat: ME })
        // The net fails CLOSED, so an unavailable one is a silence, not a decision — recorded as
        // the failure it is, for the same reason as the letterbox above.
        store.recordDecision({ room, seat: ME, entry: missed.ts,
          by: v.via === "unavailable" ? "net-failed" : "net", woke: !!v.wake })
        if (!v.wake) return
        store.recordWake({ room, seat: ME, entry: missed.ts, how: "announced" })
        const preview = missed.text.replace(/\s+/g, " ").slice(0, 240)
        // Said plainly: the rule declined this one, and the net overruled it. An agent that is
        // woken by something the protocol said was not urgent deserves to know which layer did it.
        console.log(`[set-agent-comm] ${missed.type} from ${missed.from} in "${room}" was NOT ` +
          `addressed to you, but looks like yours anyway (${v.why}): "${preview}" ` +
          `— read it with \`inbox\` (room: ${room}).`)
        if (once) process.exit(0)
      }

      // In memory, and correctly so — unlike `shouldNudge`, which had to go to disk. This
      // suppresses a LEDGER LINE, not a delivery: losing it on restart costs one duplicate
      // statistic, while the entry itself is still unread and still announced normally.
      const heldSaid = new Set()
      const unreadableSaid = new Set()
      const ARMED_AT = Date.now()
      const ARM_GRACE_MS = Number(process.env.SET_AGENT_ARM_GRACE_MS ?? 60_000)
      /**
       * ⚠ ONE CHECK AT A TIME. Measured 2026-12-05 (board-layout's report, 30 watches at 324% CPU,
       * load 82): a check of a seat in 35 rooms took 3.2 s of CPU, and four things call `check` —
       * the 5 s timer, the debounced file watch, every relay pull and start-up — with nothing
       * stopping a second one starting while the first was still running. On a loaded machine a
       * check outlasts the timer, the next one piles on, and the load that slowed it grows. A call
       * that lands mid-check now asks for ONE more pass after it, never a parallel one: an entry
       * that arrived during the check is still seen, and nothing stacks.
       */
      let checking = null, again = false
      const check = () => {
        if (checking) { again = true; return checking }
        checking = (async () => {
          try { do { again = false; await checkOnce() } while (again) } finally { checking = null }
        })()
        return checking
      }
      const checkOnce = async () => {
        watched = roomsNow()
        for (const room of watched) {
          arm(room)                              // a room joined since the last check is new here
          // ⚠ A WATCH DOES NOT DIE ON A ROOM IT CANNOT READ (set-core B-279, measured
          // 2026-11-29): a pair room of two other seats reached this list once — a send into it
          // registered it for the sender — and the very first `inbox` threw on `assertMayRead`,
          // exit 1, the seat stranded with no watch and no message. `wakingRooms` keeps such
          // rooms out now and `send` no longer registers them; this catch is the belt to that
          // brace for any path still holding one (a room named on the command line, a record
          // from before the fix). Said once per room on STDERR — a notification it is not.
          let r
          try {
            r = store.inbox({ room, agent: ME, advance: false })
          } catch (e) {
            if (!/is not one of them/.test(String(e.message))) throw e
            if (!unreadableSaid.has(room)) {
              unreadableSaid.add(room)
              console.error(`[set-agent-comm] not watching '${room}': ${e.message}`)
            }
            continue
          }
          // ⚠ AN ENTRY THE SENDER ALREADY RANG IS NOT ANNOUNCED AGAIN (native-doorbell). The ring
          // reached this session through its own inbox socket; a second announcement would be the
          // `announced → blocked` duplicate of 2026-08-27 in a new costume.
          const waking = r.messages.filter(m => m.wakes && !store.wasRung({ room, seat: ME, ts: m.ts }))
          const last = waking.at(-1)
          if (!last) { await net(room, r); continue }

          /**
           * ⚠ A SEAT THAT IS MID-TURN IS NOT WOKEN — IT IS LET FINISH. Measured 2026-08-27 across
           * the whole ledger: of 380 deliveries, 44 were the same entry announced by the Monitor
           * and then, a median of 119 seconds later, blocked on by the Stop hook. Every one of
           * those 44 ran `announced → blocked`, never the other way: the Monitor spent a turn,
           * the agent did not read the entry (the cursor never moved), and the Stop hook had to
           * say it again at the end of the turn anyway.
           *
           * The second delivery is the cheap one. A Stop hook lands in a context that is already
           * loaded; a Monitor notification to an idle session pays for the whole context again —
           * and 55% of all deliveries came more than five minutes after the previous one, i.e.
           * into a cold one. So when the seat is demonstrably working, the right move is to say
           * nothing and let the Stop hook do it.
           *
           * ⚠ THIS IS A DELAY, NEVER A DROP, and it is bounded by the heartbeat itself: the stamp
           * goes stale ~90 seconds after the last tool call, so a seat that stops working is
           * announced to normally. Nothing is marked read, `shouldNudge` is NOT spent (that is
           * why this sits above it — a nudge burned here would mean silence after the seat goes
           * quiet, turning a delay into the drop this project exists to prevent), and the
           * letterbox is not called, so the hold costs nothing at all.
           *
           * ⚠ A DIRECT ADDRESS IS NEVER HELD. Someone typed this seat's name; a delay is the
           * expensive mistake there, and `triage.isDirect` is the one rule for it.
           */
          /**
           * ⚠ AND RIGHT AFTER ARMING, NOT EVEN A DIRECT ADDRESS IS ANNOUNCED TO A BUSY SEAT.
           * set-core's trace, 2026-11-22..28: of 67 entries announced and then held on by the Stop
           * hook, 25 were announced by a watch the session had armed SECONDS earlier — re-arming
           * is the last act of a turn, the fresh watch found the unread direct entry at once and
           * exited, and the Stop hook of that same turn delivered it first (median ~10 s later).
           * The notification then arrived for an entry already read. The direct exemption below
           * pays off for an entry that LANDS mid-turn, not for one that was waiting when the turn
           * re-armed: that turn is about to end, and its Stop hook holds an addressed QUESTION or
           * REQUEST. Bounded by the grace (60 s, `SET_AGENT_ARM_GRACE_MS`, `0` = off): an
           * addressed FACT/ANSWER the narrowed Stop hook lets pass is announced once it ends.
           */
          const arming = Date.now() - ARMED_AT < ARM_GRACE_MS
          if (store.seatBusy(ME) && (arming || (!triage.isDirect(last, ME) && !triage.isSibling(last, ME)))) {
            // Recorded once per entry — this fires every 5 s while the turn runs, and a ledger
            // that logged each pass would drown the numbers it exists to produce.
            if (!heldSaid.has(last.ts)) {
              heldSaid.add(last.ts)
              store.recordDecision({ room, seat: ME, entry: last.ts, by: "held-busy", woke: false })
            }
            await net(room, r); continue
          }

          // ⚠ THE LEDGER IS ON DISK (`shouldNudge`), not in a variable here. Measured 2026-08-06:
          // an in-memory ledger meant every restart of this process re-announced the whole
          // backlog — the same three notifications, 32 seconds apart, one of them "48 unread FOR
          // YOU", on a day when nobody had written anything. Marked BEFORE the letterbox runs:
          // having decided about an entry is what the ledger records, not having shouted about it.
          if (!store.shouldNudge({ room, agent: ME, ts: last.ts, via: "wait" })) { await net(room, r); continue }

          // At most the three newest, judged in parallel: one waking entry may hide behind
          // another, and three model calls is the point where the letterbox stops being cheap.
          const seat = store.agents().find(a => a.agent === store.seatBase(ME))
          const live = seat?.live || []
          const candidates = waking.slice(-3)
          const mine = store.ownTimestamps(room, ME)
          const judged = await Promise.all(candidates.map(m =>
            triage.triage({ entry: m, room, seat: ME, live, mine })))
          // ⚠ findLAST, not findFirst. The older entries are still unread — an agent that was
          // woken and did not answer keeps them — so the first approved one is routinely something
          // this seat has already been told about. Reporting it again is the storm in miniature.
          // ⚠ THE LETTERBOX'S VERDICT IS RECORDED, and a FAILURE is recorded as a failure rather
          // than as a "yes". The letterbox fails open, so an unreachable classifier and an
          // approving one produce the same wake-up — and collapsing them in the ledger would hide
          // the one number that says whether the letterbox is earning its cost.
          for (const [i, v] of judged.entries()) {
            // `via` says which layer answered: `direct` never reached the model (someone typed a
            // seat name and a classifier does not get to overrule that), `unavailable` is the
            // fail-open path, `model` is a real verdict.
            const by = v.via === "direct" || v.via === "sibling" || v.via === "reply" ? "rule" : v.via === "unavailable" ? "letterbox-failed" : "letterbox"
            store.recordDecision({ room, seat: ME, entry: candidates[i].ts, by, woke: !!v.wake })
          }
          const yes = judged.findLastIndex(v => v.wake)
          if (yes === -1) { await net(room, r); continue }   // delivered, unread, not worth a turn

          const woke = candidates[yes]
          store.recordWake({ room, seat: ME, entry: woke.ts, how: "announced" })
          const preview = woke.text.replace(/\s+/g, " ").slice(0, 240)
          const rest = r.unread - 1
          // ⚠ The TEXT rides along, not just a count. The agent can often answer — or decide it
          // has nothing to add — without an `inbox` round trip at all, and a count on its own
          // ("48 unread") is what made these notifications unreadable in the first place.
          console.log(`[set-agent-comm] ${woke.type} from ${woke.from} in "${room}": "${preview}" ` +
            `— read it with \`inbox\` (room: ${room}) and answer.` +
            (rest > 0 ? ` (${rest} other unread ${rest === 1 ? "entry" : "entries"} here, none urgent.)` : "") +
            // ⚠ THE RE-ARM IS SAID HERE (2026-12-06), where the watch ends. It used to reach a
            // session that had not re-armed only through the Stop hook's hold on the still-unread
            // entry ("your inbox watch is not running…") — measured that day: an agent re-armed
            // only after that second, held turn. The hook no longer holds on an announced FACT or
            // ANSWER, so the one line that has the agent's attention carries it.
            (once ? ` This watch has exited — run it again the same way once you have read it.` : ""))
          if (once) process.exit(0)
        }
      }

      // ⚠ ONE WATCH PER SEAT, AND THE NEW ONE WINS — before the file watchers are armed, not
      // after. See `store.claimWatch` for the measurement (19 processes, 8 sessions) and for why
      // the newer process is the one that may keep the claim.
      //
      // The order matters twice over. The old watcher holds an inotify INSTANCE, and this
      // machine ran out of those on 2026-08-17 — 126 of 128 in use — with the failure landing on
      // whichever watch was armed NEXT. Stopping the duplicate first hands its instance back
      // before we ask for ours; doing it afterwards would mean competing with the process we are
      // about to stop. The 250 ms is for the same reason: SIGTERM returns immediately, the exit
      // that frees the instance does not.
      const claim = store.claimWatch({ seat: ME, rooms: watched })
      // The dead heat: another watch of this seat claimed it in the same instant. One of us has
      // to go, both of us can see which — see `lost` in `store.claimWatch`.
      // ⚠ ON STDOUT since 2026-11-21: run as a background shell, this exit re-invokes the session
      // whatever it prints, and the session's reflex is to start the watch again — which would
      // stop the other one and come back here. Saying "do not" is what breaks the loop.
      if (claim.lost) {
        console.log(`[set-agent-comm] another watch of this seat (pid ${claim.heldBy}) is already ` +
          `running — this one stepped aside. Do NOT start another.`)
        process.exit(0)
      }
      if (claim.superseded.length) {
        console.error(`[set-agent-comm] stopped ${claim.superseded.length} older watch(es) of ` +
          `${ME} (pid ${claim.superseded.join(", ")}) — one session should hold one watch, and ` +
          `this is the one it armed last.`)
        await new Promise(r => setTimeout(r, 250))
      }
      // Keep `cursors.json` bounded where nobody has to remember it: every session arms a watch,
      // and the pass itself runs at most once an hour per machine (`store.maybePruneCursors`).
      store.maybePruneCursors()

      // Coalesce a burst. Four seats answering each other inside a minute is one conversation,
      // not four interruptions — measured: 23 entries in 8 minutes across four seats.
      let quiet = null
      const soon = () => { clearTimeout(quiet); quiet = setTimeout(() => void check(), QUIET_MS) }

      // Armed per room, at most once, and ALSO for a room that appears later — see `check`.
      // A room joined mid-session would otherwise run on the 5 s poll for the rest of the
      // session, which is the quiet degradation the report below exists to refuse.
      const armed = new Set()
      const unwatched = []
      const arm = room => {
        if (armed.has(room)) return
        armed.add(room)
        const dir = store.channelDir(room)
        store.ensureDir(dir)
        // A new participant's file appearing is an event too, so we watch the DIRECTORY.
        try { watch(dir, soon) } catch (e) { unwatched.push({ room, code: e.code || "unknown" }) }
      }
      for (const room of watched) arm(room)
      await check()                              // what is ALREADY waiting counts as an event
      /**
       * ⚠ A WATCH THAT COULD NOT BE ARMED SAYS SO — ONCE, AND ON STDERR. This `catch` used to be
       * empty, with the comment "the poll below covers it". It does cover it, which is exactly
       * why nobody found out: the watch fell back from ~100 ms to the 5 s poll and NOTHING said
       * so, in a project whose own diagnostics file opens with the line that a defensive measure
       * which evaporates in silence is worse than not having taken it.
       *
       * Measured 2026-08-17 on this machine, and the failure direction is the counter-intuitive
       * part: `fs.inotify.max_user_instances` is 128 and 126 were in use, so `fs.watch` threw
       * EMFILE. Old watchers were untouched — it is every NEWLY armed watch that fails, so the
       * session somebody has just opened is the one that degrades. Of 50 live `sac wait`
       * processes, 20 held an instance and 30 were blind on the poll.
       *
       * ⚠ STDERR, NEVER STDOUT. Every stdout line of this command is an EVENT: a Claude Code
       * Monitor turns it into a notification, and a notification that says "your watcher is
       * slower than usual" would spend a whole turn saying nothing anybody can act on from
       * inside the session. Stderr reaches the operator and the person running it by hand.
       *
       * Once for all the rooms, not once per room: a seat in two rooms would otherwise say it
       * twice for one cause.
       */
      if (unwatched.length) {
        const rooms = unwatched.map(u => u.room).join(", ")
        const emfile = unwatched.some(u => u.code === "EMFILE" || u.code === "ENOSPC")
        console.error(
          `[set-agent-comm] could not arm the file watcher for ${rooms} ` +
          `(${[...new Set(unwatched.map(u => u.code))].join(", ")}) — this watch is running on the ` +
          `5s poll instead, so a message takes up to 5 seconds to reach you rather than about 100ms.` +
          (emfile
            ? `\n[set-agent-comm] that code means this machine is out of inotify capacity, not that ` +
              `anything here is broken. Check it with:\n` +
              `  cat /proc/sys/fs/inotify/max_user_instances\n` +
              `  for p in /proc/[0-9]*; do ls -l $p/fd 2>/dev/null | grep -c inotify; done | paste -sd+ | bc`
            : ""))
      }
      // The safety net. `fs.watch` misses events on some file systems, and a watcher that
      // silently stops looks exactly like a quiet room — the most dangerous false negative here.
      setInterval(() => void check(), 5000)

      // ⚠ DIE WITH THE SESSION. Measured 2026-08-06: five `sac wait` processes were alive at once,
      // four of them for `consumer-a`, the oldest from the previous morning — a monitor outlives the
      // Claude Code session that armed it, and the next session arms another. Their notifications
      // still land, out of a dead session's context and off a cursor nobody advances.
      //
      // The parent is the shell the Monitor started us from (under a Monitor, which exec'd us — see the
      // background-shell note just below for the form used since 2026-11-21); when the session goes, so does it,
      // and Linux reparents us to pid 1. That is the signal, and it costs one integer comparison.
      //
      // ⚠ AND THE WINDOW ITSELF, not only the parent — 2026-11-21. Run as a background Bash task
      // (the form the SessionStart note now hands out), the parent is NOT the session: measured
      // that day, the chain is `node` → `/bin/bash -c source <shell snapshot> … ` → `claude`. That
      // bash is not exec'd away, so if it outlives the window it is merely reparented and the ppid
      // above never changes — the 2026-09-12 orphan in a new costume. So the owning `claude`
      // process is watched too (`store.ownerPid`, the identity the seat and the claim already use).
      // Signal 0 is a liveness probe and sends nothing.
      // (PARENT and OWNER are taken at the top of `wait`.)

      // ⚠ REPLACED BY A NEWER WATCH OF THIS SEAT (`claimWatch` SIGTERMs the older one). As a
      // background shell that exit re-invokes the session — measured nowhere yet, found in review
      // 2026-11-21 — and a session that answers it by starting a watch again stops the newer one,
      // and so on, one wasted turn per round. So the old one says what happened and that nothing
      // is to be done. Any other SIGTERM exits as quietly as before.
      // `claimWatch` signals BEFORE it writes its own claim, so the new pid shows up a moment after
      // the signal: look for up to half a second, then go either way.
      let terminating = false
      process.on("SIGTERM", () => {
        if (terminating) return
        terminating = true
        const until = Date.now() + 500
        const look = () => {
          const c = store.watchClaim(ME)
          if (c?.pid && c.pid !== process.pid) {
            console.log(`[set-agent-comm] this inbox watch was replaced by a newer one of this seat ` +
              `(pid ${c.pid}) — that one is watching now. Do NOT start another.`)
            process.exit(0)
          }
          if (Date.now() >= until) process.exit(0)
          setTimeout(look, 25)
        }
        look()
      })
      const ownerGone = () => {
        if (!OWNER) return false
        try { process.kill(OWNER, 0); return false } catch (e) { return e.code === "ESRCH" }
      }
      setInterval(() => {
        if (process.ppid !== PARENT || ownerGone()) {
          console.log(`[set-agent-comm] the session that started this watch is gone — stopping.`)
          process.exit(0)
        }
      }, 30_000).unref()

      /**
       * ⚠ A WATCH MAY NOT OUTLIVE ITS OWN CODE. This is the rule CLAUDE.md already states for a
       * person — "after changing anything on the read path, restart what polls" — turned into a
       * mechanism, for the reason the heartbeat exists at all: a rule that has to be remembered
       * under load is a rule that will be forgotten.
       *
       * The cost of forgetting it is not a stale feature, it is a corrupt log. This process
       * INGESTS remote entries (the bridge loop below) into an APPEND-ONLY file. Whatever the old
       * code writes meanwhile is written wrong for good — there is no later run that fixes it.
       * Measured 2026-08-27: the oldest live watcher had been running 25.3 hours, i.e. through
       * any commit anyone made that day.
       *
       * SETTLED_MS is what keeps this from being a restart storm. An edit is not one event: a
       * save, an `npm install`, a `git checkout` all move several mtimes over several seconds,
       * and exiting on the first of them means exiting again on the next. So the newest stamp
       * must be OLDER than 30 seconds — i.e. the editing has stopped — before we act on it.
       *
       * The age cap is the other half, and it is the cheaper of the two: a watcher that has seen
       * no commit at all still drifts, from ~50 MB at start to 161-195 MB after 20 hours
       * (measured across 19 processes the same day). Exiting hands that back. `persistent: true`
       * on the Monitor is what makes both of these free — the harness starts a new one, on the
       * new code, at the new size. `SET_AGENT_WATCH_MAX_HOURS=0` turns the cap off.
       *
       * ⚠ This used to say "STDERR, and exit 0", on the ground that every stdout line is a
       * NOTIFICATION and therefore a turn, and "your watcher restarted itself" is not worth one.
       * Half of that is now WRONG and the retraction is kept visible rather than edited away: the
       * sentence assumed `persistent: true` re-arms the watch, and it does not (measured
       * 2026-09-12, two seats, one morning). Exit 0 stays — a non-zero exit reads as a failed
       * command to whoever started it by hand. The line moved to stdout and became actionable; see
       * the note on `restart` below.
       */
      const CODE_AT_START = store.sourceStamp()
      const SETTLED_MS = 30_000
      const capHours = Number(process.env.SET_AGENT_WATCH_MAX_HOURS ?? 12)
      const MAX_AGE_MS = capHours > 0 ? capHours * 3600_000 : Infinity
      const STARTED_AT = Date.now()
      // ⚠ ON STDOUT, and that is a REVERSAL of the line above, made 2026-09-12 with the measurement
      // that overturned it. The old reasoning — a stdout line is a notification and therefore a
      // turn, and "your watcher restarted itself" is not worth one — was sound only while the
      // premise held that something re-arms the watch. Measured that day on two seats: `persistent:
      // true` does NOT, so the seat simply went unwatched, silently, for hours, while `send` kept
      // reporting that it had woken it. A `while` wrapper cannot fix it either (see `waitCmd` in
      // `hooks/session-start.mjs`: it orphans the watch instead).
      //
      // So the line stays, but it had to become ACTIONABLE to earn the turn, which is the whole
      // difference: not "it restarted itself" but "it stopped, here is the command that arms a new
      // one". One line, once, at the end of the watch's life.
      const rearm = (process.env.SET_AGENT_COMM_DIR ? `SET_AGENT_COMM_DIR=${process.env.SET_AGENT_COMM_DIR} ` : "") +
        `SET_AGENT_NAME=${store.seatBase(ME)} SET_AGENT_ROOM=${watched.join(",")} ` +
        `${process.execPath} ${fileURLToPath(import.meta.url)} wait`
      /**
       * ⚠ RE-EXEC IN PLACE, where the runtime can (2026-11-07, `process.execve`, Node ≥ 23.11). Reported
       * by a consumer session the evening a feature landed: every edit of this checkout stopped
       * EVERY session's watch on the machine ("mine stopped twice in a few minutes"), and each stop
       * is a stdout line, i.e. a whole turn in that session, re-reading its whole context, only to
       * re-arm the same command. A session that did not re-arm sat unwatched.
       *
       * `execve` replaces the program and keeps the PROCESS: the same pid (so the watch claim stays
       * this one's), the same parent (so the "die with the session" guard above still fires — the
       * reason a `while` wrapper was reverted on 2026-09-12), and the same stdout (so the Monitor goes
       * on reading this very pipe). The new image loads the new code and starts at its new size,
       * which is everything the exit was for — and says nothing, because there is nothing to do.
       *
       * The new code is LOADED ONCE in a child first: an edit that does not parse would otherwise
       * replace a working watch with a crash, and a crash ends the Monitor with no re-arm line. If
       * the check fails, or the runtime has no `execve` (older Node, Windows), it is the old path:
       * the actionable line and exit 0. `SET_AGENT_WATCH_REEXEC=0` forces that path.
       */
      let restarting = false
      const newCodeLoads = () => {
        const here = fileURLToPath(import.meta.url)
        const src = join(dirname(here), "..", "src")
        const syntax = spawnSync(process.execPath, ["--check", here], { timeout: 10_000 })
        if (syntax.status !== 0) return false
        const load = spawnSync(process.execPath, ["--input-type=module", "-e",
          ["store.mjs", "triage.mjs", "bridge.mjs"].map(f => `await import(${JSON.stringify(join(src, f))})`).join(";")],
          { timeout: 10_000, env: process.env })
        return load.status === 0
      }
      const restart = async why => {
        if (restarting) return
        restarting = true
        if (typeof process.execve === "function" && process.env.SET_AGENT_WATCH_REEXEC !== "0" && newCodeLoads()) {
          try {
            // ⚠ NOTHING printed, on either stream. The first cut wrote one line to stderr "because stdout
            // is the notification channel" — measured the same night by a consumer session: a Monitor
            // turns stderr lines into events too, so that line still cost every watching session a turn
            // per edit. The new image's own `claimWatch` stamp (watches/<seat>.json) is the record.
            await new Promise(r => process.stdout.write("", () => r()))
            process.execve(process.execPath, [process.execPath, fileURLToPath(import.meta.url), ...process.argv.slice(2)], process.env)
          } catch (e) {
            console.error(`[set-agent-comm] re-exec failed (${e?.message || e}) — stopping instead`)
          }
        }
        // ⚠ The `timeout_ms` is carried here too, for the same reason the session-start hook
        // states it (see the comment above `monitor` there): the tool's default is 5 minutes,
        // and this line is read at the END of a watch's life — precisely when an agent re-arms
        // by copying whatever it is handed. Measured 2026-09-23: 196 expiries since 09-16 cost
        // 38,150,258 tokens of re-read context and delivered nothing (47 a day on a full day).
        // (2026-11-21: the line now hands out the background-shell form — see `waitCmd` in
        // hooks/session-start.mjs for why the Monitor form had to go.)
        console.log(`[set-agent-comm] this inbox watch STOPPED — ${why}. Nothing re-arms it: start ` +
          `a new one now, or this seat is unwatched. Bash({ command: "${rearm} --once", ` +
          `run_in_background: true, description: "agent-comm inbox" })`)
        process.exit(0)
      }
      // Half a minute is the right cadence for a 12-hour cap and a 30-second settle; a SHORTER cap
      // (the tests set fractions of an hour) has to be checked proportionally, or the guard would
      // first look long after the deadline it is guarding.
      const TICK = Math.min(30_000, MAX_AGE_MS / 3)
      setInterval(() => {
        const newest = store.sourceStamp()
        if (newest > CODE_AT_START && Date.now() - newest > SETTLED_MS)
          void restart("the set-agent-comm code under this watch changed since it started")
        else if (Date.now() - STARTED_AT > MAX_AGE_MS)
          void restart(`this watch has been running for over ${capHours}h`)
      }, TICK).unref()

      // THE REMOTE LEG rides on this same watcher: for rooms that have a relay we long-poll it
      // in parallel, and what arrives is written into the local room — where the loop above
      // finds it and reports it like any other message. No second daemon, and nothing
      // downstream had to learn that a message can come from another machine.
      const bridge = await import("../src/bridge.mjs")
      for (const room of watched.filter(r => bridge.roomConfig(r))) {
        void (async () => {
          let backoff = 1000
          // What we print here WAKES someone (see `outageLog`), so a blip the loop absorbs by
          // itself is not news. An epoch change still speaks up immediately — that one is a
          // relay restart, and the pull's own `log` says so.
          const outage = bridge.outageLog({ report: m => console.log(`[set-agent-comm] ${m}`) })
          for (;;) {
            try {
              await bridge.push({ room })                        // whatever the outbox still owes
              await bridge.pull({ room, wait: 25, log: m => console.log(`[set-agent-comm] ${m}`) })
              check()
              backoff = 1000
              outage.recovered(`relay "${room}" is reachable again`)
            } catch (e) {
              // A relay outage may not kill the watch: local messages must keep flowing, and
              // the remote ones catch up when it returns. Backing off keeps a dead relay from
              // turning into a hot loop; the ceiling keeps recovery within a minute.
              outage.failed(`relay "${room}" unreachable (${e.message})`)
              await new Promise(r => setTimeout(r, backoff))
              backoff = Math.min(backoff * 2, 60_000)
            }
          }
        })()
      }
      await new Promise(() => {})                // runs until the monitor kills it
      break
    }
    case "quiet": {
      // ⚠ A DECLARED withdrawal from the conversation. Measured 2026-08-05 on the live bus, said
      // by a session that had just stopped its watcher: *"a stopped watcher and a silent agent
      // look the same from outside, so without saying it anyone would have waited for you in
      // vain."* The room already knew this had to be spoken; until now there was nothing but an
      // entry to speak it with, and an entry is a protocol, not a mechanism.
      if (rest.includes("--off")) { json({ agent: ME, ...store.setQuiet(ME, { quiet: false }) }); break }
      const { value: forSpec } = takeFlag(rest, "--for")
      let until = null
      if (forSpec) {
        const m = /^(\d+)\s*([mhd])?$/.exec(forSpec.trim())
        if (!m) throw new Error("usage: sac quiet [--for 2h|90m|1d] [--off]")
        const ms = Number(m[1]) * ({ m: 60e3, h: 3600e3, d: 86400e3 }[m[2] || "m"])
        until = store.now(new Date(Date.now() + ms))
      }
      const p = store.setQuiet(ME, { quiet: true, until })
      json({ agent: ME, ...p, note: until
        ? `Quiet until ${until}. Entries are still DELIVERED and readable — only the wake-up is off.`
        : "Quiet with no expiry. Entries are still DELIVERED and readable — only the wake-up is off. `sac quiet --off` ends it." })
      break
    }
    case "stats": {
      // ⚠ READ-ONLY, like `sac admin`: it moves no cursor and marks nothing read. And it reports
      // the WINDOW it covers, because the ledger is bounded — a number whose window is unstated
      // is a number that will be misread, and this whole command exists because the project's
      // central claim (being read is cheap, being woken is expensive) had no number behind it.
      const { value: sinceSpec, rest: args } = takeFlag(rest, "--since")
      const seatsToo = args.includes("--seats")
      const roomsAsked = args.filter(a => !a.startsWith("-"))
      let since = null
      if (sinceSpec) {
        const m = /^(\d+)\s*([mhd])?$/.exec(sinceSpec.trim())
        if (!m) throw new Error("usage: sac stats [room…] [--since 24h] [--seats]")
        since = store.now(new Date(Date.now() - Number(m[1]) * ({ m: 60e3, h: 3600e3, d: 86400e3 }[m[2] || "h"])))
      }
      const s = store.stats({ rooms: roomsAsked.length ? roomsAsked : null, since })
      if (!s.records) {
        // ⚠ "Nothing recorded yet" is NOT the same statement as a measured zero, and printing a
        // table of noughts would be the second one. The ledger starts when this version does.
        console.log("(nothing recorded yet — the ledger fills as entries are written and read)")
        if (!s.rooms.some(r => r.entries)) break
        console.log("The rooms below existed before the ledger did; their entry counts are read " +
          "from the channel itself.\n")
      } else {
        console.log(`window: ${s.window.from} … ${s.window.to}   (${s.records} records)\n`)
      }
      for (const r of s.rooms) {
        if (!r.entries && !Object.values(r.decisions).some(Boolean)) continue
        const d = r.decisions
        const decided = Object.values(d).reduce((a, b) => a + b, 0)
        console.log(`${r.room}`)
        console.log(`  entries ${r.entries}   ${r.chars} characters delivered for reading` +
          (r.clipped ? `   ${r.clipped} clipped by inbox` : ""))
        if (decided) {
          console.log(`  decisions ${decided}: rule ${d.rule} · letterbox ${d.letterbox} · ` +
            `net ${d.net || 0} · quiet ${d.quiet} · letterbox failed ${d["letterbox-failed"]}`)
          // The gap between these two is the point of the whole ledger: a wake-up that was
          // decided and never delivered is a seat with no watcher armed.
          console.log(`  wake-ups: ${r.woke} decided → ${r.announced} announced, ${r.blocked} turns held` +
            (r.woke > r.announced + r.blocked
              ? `   ⚠ ${r.woke - r.announced - r.blocked} reached no session (no watch armed?)` : ""))
        }
        if (seatsToo) {
          for (const [seat, v] of Object.entries(r.seats).sort()) {
            console.log(`    ${seat.padEnd(38)} ${String(v.decisions).padStart(5)} decisions, ` +
              `${v.woke} woke, ${v.announced} announced, ${v.blocked} held`)
          }
        }
        console.log("")
      }
      break
    }
    case "part": {
      // ⚠ Membership is per SEAT, not per project. Until 2026-08-11 the rooms came from
      // `SET_AGENT_ROOM` in the project's settings, so a fourth session could not live in a
      // different room from its three siblings without moving all four.
      const [room] = rest
      if (!room) throw new Error("usage: sac part <room>")
      const list = store.partRoom(ME, room)
      // Leaving never touches what was written: the seat's own file stays where it is, and
      // `history` still reads it back for everyone still in the room.
      json({ agent: ME, rooms: list, ...(!list.length
        ? { note: "This seat is now in NO room: it will receive nothing until it joins one. Its entries stay where they are." }
        : {}) })
      break
    }
    case "dm": {
      /**
       * A ROOM OF TWO, NAMED SO THAT BOTH SIDES DERIVE IT — see `store.dmRoom`. This is the
       * ergonomic form of a decision, not a new concept: a DM is a room whose membership is two.
       *
       * ⚠ Asked for from the dictated review, 2026-08-19: "when I say settle it with agent X, it
       * should not write into the shared project room". Before this, the honest answer was three
       * commands and a name both sides had to agree on out of band — so nobody did it, and the
       * pair conversation went on happening in front of everybody.
       *
       * ⚠ IT REFUSES A PEER YOU DO NOT ALREADY SHARE A ROOM WITH. Enrolling somebody else in a
       * room is a real power; bounding it to seats you can already address means it changes the
       * AUDIENCE of a message you could already send, and nothing else.
       * ↳ Corrected 2026-10-22: what the check below actually requires is that the peer is in SOME
       * room this store knows (`roomsReaching`), not one shared with you — any such seat is one you
       * could address after a `join`. The skill had repeated the stricter sentence, and a session
       * joined an unrelated room to satisfy a rule that was not there.
       */
      const [asked] = rest.filter(a => !a.startsWith("--"))
      if (!asked) throw new Error("usage: sac dm <seat|name|project>   (a seat: `consumer-a-atlas#3f9c1a20`, an alias / Fleet label for one, or a project — its relation room)")
      // ⚠ A NAME IS RESOLVED FIRST, the same `resolveAddressees` `send` uses. Reported 2026-10-22
      // by a consumer project's session: `sac dm <alias>` was refused as "a PROJECT" — the alias book
      // was never asked, because this command looked for a `#` and nothing else. The one command
      // where a name matters most (a room of two is opened to ONE window) was the one that could
      // not take one.
      const { to: [peer], resolved } = store.resolveAddressees([asked])
      for (const r of resolved)
        console.error(`sac: '${r.asked}' is ${r.seat} (${r.via}${r.state === "live" ? "" : `, ${r.state}`})`)
      if (peer === ME) throw new Error("dm: that is you")
      // A PROJECT gets the room between the two projects (`store.projectRoom`, 2026-11-07): the
      // relation outlives every session on both sides, so no session id goes into its name.
      if (!peer.includes("#") && store.isLocalProject(peer) && store.projectOf(peer) !== store.projectOf(ME)) {
        const made = store.openProjectRoom(ME, peer)
        json({ room: made.room, with: peer, projects: made.pair, created: made.created,
          note: `every session of both projects is in it, today's and tomorrow's — no join needed. ` +
            `An entry naming nobody is addressed to ${store.projectOf(peer)}; name a seat to reach one session.` })
        break
      }
      if (!peer.includes("#")) {
        const seats = (store.agents().find(a => a.agent === peer)?.seats || []).map(x => x.writer)
        throw new Error(`dm: '${peer}' is a PROJECT, and a room of two needs one session — ` +
          (seats.length ? `it has: ${seats.join(", ")}.` : `\`agents\` lists its sessions.`) +
          ` A project-wide conversation is a room, not a DM.`)
      }
      const room = store.dmRoom(ME, peer)
      // An ARCHIVED DM with the same name is not an obstacle, it is the room itself sleeping:
      // the same two seats deriving the same name means the conversation resumed, and
      // `createRoom` below RESTORES it — history and `pair` included. So a revive needs no
      // shared live room, while a brand-new DM still needs one (2026-08-29, second-seat
      // verification of step 5).
      const reviving = store.archivedRooms().includes(room)
      const shared = store.roomsReaching([peer])
      if (!shared.length && !reviving) throw new Error(
        `dm: '${peer}' is in no room this store knows, so there is nobody to open one with. ` +
        `\`agents\` lists who is reachable.`)
      // Minting a DM pays for the dead ones (2026-08-29, `docs/room-sprawl.md`): a pair room
      // whose both seats are gone can never be reused, and this is the one moment that is
      // guaranteed to think about DMs at all.
      const swept = store.archiveDeadPairRooms()
      // DECLARED, not counted: `pair` is what makes the two rules below true of this room —
      // only these two may read it, and every entry in it wakes the other one.
      const made = store.createRoom(room, ME, { pair: [ME, peer].sort() })
      store.joinRoom(ME, room)
      const invited = store.inviteToRoom(peer, room)
      json({ room, with: peer, created: made.created, invited,
        ...(swept.length ? { swept,
          sweptNote: `${swept.length} finished DM room(s) moved to the archive — restore: sac rooms --restore <room>` } : {}),
        ...(invited ? {} : { note: `'${peer}' has LEFT this room before, so it was not put back — ` +
          `that decision is theirs. Reach them in ${shared.join(", ")} instead.` }) })
      // The point of the room is who is NOT in it, so that is what gets said out loud.
      console.error(`sac: room '${room}' — just you and ${peer}: nobody else may read it, and ` +
        `every entry in it wakes the other one, whatever its type. ` +
        `Write there with: sac send ${room} FACT "…"`)
      break
    }
    case "http-token": {
      // For whoever WRITES an agent's MCP config — a framework that launches agents, which knows
      // the name and can carry the secret into the config it writes. See the block in src/http.mjs.
      const { value: revoke, rest: afterRevoke } = takeFlag(rest, "--revoke")
      if (afterRevoke.includes("--list")) {
        const all = store.httpTokens()
        const names = Object.keys(all).sort()
        if (!names.length) { console.log("(no client tokens — the HTTP daemon is unauthenticated)"); break }
        // The secrets are NOT printed here: a listing is something you run to see what exists.
        for (const a of names) console.log(`${a.padEnd(28)} minted ${all[a].created}`)
        break
      }
      if (revoke) { json(store.revokeHttpToken(revoke)); break }
      const [agent] = afterRevoke.filter(a => !a.startsWith("--"))
      if (!agent) throw new Error("usage: sac http-token <agent> [--rotate] | --revoke <agent> | --list")
      const rotate = afterRevoke.includes("--rotate")
      const t = store.mintHttpToken(agent, { rotate })
      json({ ...t, url: `http://${process.env.MCP_HOST || "127.0.0.1"}:${process.env.MCP_PORT || 7510}/mcp/${agent}`,
        header: `Authorization: Bearer ${t.token}` })
      console.error(t.minted
        ? `sac: token minted for '${agent}'${rotate ? " (the previous one no longer works)" : ""} — ` +
          `put it in that agent's MCP config as an Authorization header.`
        : `sac: '${agent}' already has one; \`--rotate\` replaces it.`)
      break
    }
    case "watch-paths": {
      const [room] = rest
      if (!room) throw new Error("usage: sac watch-paths <room>")
      // Only the OTHERS' files — we do not want to wake up on our own file changing.
      console.log(store.busFiles(room).filter(p => basename(p) !== `${ME}.md`).join("\n"))
      break
    }
    case "register": {
      const [room] = rest
      json(store.register({ agent: AGENT, project: process.cwd(), room, writer: ME, session: SESSION }))
      break
    }
    default:
      console.log(`set-agent-comm — messaging between agents on one machine.
agent: ${AGENT}${ME !== AGENT ? `   ·   writer: ${ME} (this session)` : ""}   ·   store: ${store.ROOT}

  sac agents [--json]                 who exists, who is alive · --json: the versioned machine view
  sac rooms                           rooms — and how far each one reaches
       --archive <room> [--force]     retire one: moved aside, out of every list, reversible
       --restore <room> | --archived  …put it back, or see what has been retired
  sac join <room> [--create]          THIS SESSION enters a room — membership is per seat
  sac part <room>                     …and leaves it; it sticks, the hook will not put you back
  sac dm <seat|name>                  a room of TWO: opens it, joins you, puts that seat in it
  sac dm <project>                    …or the room between YOUR project and that one: every session
                                      of both, today's and tomorrow's (a --to <project> opens it too)
  sac alias <name…>                   name THIS window, so others can write to it by that name
       [--to <seat|project|label>]    … or name another one · --rm <name…> · no args: the book
  sac owner [--json]                  what waits on YOU, the human: entries to \`owner\` nobody answered
  sac http-token <agent> [--rotate]   a client token for the HTTP daemon [--revoke <a>] [--list]
  sac admin                           full-screen: channels, WHO IS BEHIND on reading, live flow
  sac send [<room>] <type> "text"     entry (${store.TYPES.join(" | ")}) — with --to, the room may be left out
       [--to <seat|project>[,…]]      … addressed: this is what claims someone's ATTENTION
  sac focus ["what you are on"]       declare your scope [--files a,b] — read it back with no args
       [--phase ${store.PHASES.join("|")}]   … and where you are in it, in one machine-readable word
  sac inbox [<room>] [--mine]         new messages from others (marks them read) — with no room,
                                      every room you are in · --mine: the ones addressed elsewhere
                                      as one line each
  sac peek [<room>] [--mine]          the same, without moving the cursor
  sac unread <room> [n]               make the last n messages unread again
  sac history <room> [n]              read back
  sac install [<room>,…] [--dry-run]  hooks + skill into THIS PROJECT, with no machine path in them —
                                      the default rooms every session of it starts in (adds; --replace)
  sac uninstall [--dry-run]           …takes them out again (both settings files, and the skill copy)
  sac setup                           THIS MACHINE: the \`sac\` launcher the portable hook line finds
  sac hook <name> [--from-plugin]     run a hook — what the line in settings.json calls
  sac plugin-files <dir>              the hook lines + skill a PLUGIN ships, path-free
  sac doctor [--project <glob>]       is each project on the bus: hooks, seats, rooms, reads, waiting
  sac quiet [--for 2h] [--off]        stop being woken; delivery is unaffected
  sac wait [--once] [room…]           BLOCK until a message arrives (--once: as a background shell)
  sac watch-paths <room>              the files to watch (for the hook)
  sac register <room>                 check in to the registry (the hook's job — join is yours)
  sac stats [room…] [--since 24h]     what the bus cost: decisions, wake-ups, characters
  sac prune [--days N] [--dry-run]    forget seats whose window is long gone (registry only)

across machines (optional — see the README):
  sac relay use <url> --secret <s>    point this machine at a relay
  sac relay status                    the relay, and the rooms bridged to it
  sac invite <room> --for <device>    mint an invite for ONE room  [--ttl <seconds>]
  sac join sac-join:<code>            accept one, on the other machine
  sac sync [room…]                    push and pull once, without blocking`)
      process.exit(cmd ? 1 : 0)
  }
} catch (e) {
  console.error(`sac: ${e.message}`)
  process.exit(1)
}
