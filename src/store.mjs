// The core: registry (who exists, who is alive) + channel (who said what).
// Zero runtime dependencies — hooks and cron call this too, where there is no node_modules.
//
// Protocol (extracted from the consumer-a ↔ set-core channel, run in on 400 entries):
// ONE FILE, ONE WRITER. Everyone appends to their own file only, and reads the others'.
// That way there is no lost update and no lockfile is needed — after a session dies the
// lock would stay stuck, and from then on nobody would write.

import { mkdirSync, readdirSync, readFileSync, writeFileSync, appendFileSync, unlinkSync,
         existsSync, renameSync, openSync, fsyncSync, closeSync, statSync, chmodSync } from "node:fs"
import { join, dirname, resolve } from "node:path"
import { homedir, hostname, tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
// Only for the non-Linux branch of `parentOf` — everything else here stays dependency-free and
// synchronous, because hooks and cron call it where there is no node_modules and no event loop.
import { execFileSync } from "node:child_process"
// A builtin, like everything else imported here — the zero-DEPENDENCY rule is about node_modules.
import { randomBytes, timingSafeEqual } from "node:crypto"

export const ROOT = process.env.SET_AGENT_COMM_DIR
  || join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "set-agent-comm")

const REGISTRY = join(ROOT, "registry.json")
const CHANNELS = join(ROOT, "channels")
const CURSORS = join(ROOT, "cursors.json")
const NUDGES = join(ROOT, "nudges.json")
const FOCUS = join(ROOT, "focus.json")
// ⚠ DECLARED state, added 2026-08-11 — see the block above `roomExists` for why these are three
// small files rather than three more keys in `registry.json`.
const ROOMS_FILE = join(ROOT, "rooms.json")
const MEMBERS = join(ROOT, "members.json")
const PRESENCE = join(ROOT, "presence.json")
// Mode 600, like `relays.json`: anyone who can read this can connect to the HTTP daemon AS the
// agent named in it. The rest of the store is harmless by comparison.
const HTTP_TOKENS = join(ROOT, "http-tokens.json")

export const TYPES = ["QUESTION", "ANSWER", "FACT", "REQUEST"]

// Where "long" starts. Not a limit — `send` never refuses — the point at which the writer is told
// how much everyone else is about to read. The measured average was 2168 characters; entries of
// 2701 and 3284 were still going out two days after the wake-up rule landed.
const LONG_CHARS = Number(process.env.SET_AGENT_LONG_CHARS) || 1500

// Where an entry stops being delivered whole to a reader who was NOT woken by it. 0 turns it off.
//
// ⚠ This is the only lever on the READER's bill, and the reader's bill is the big one. Measured
// across the live rooms on 2026-08-06: `consumer-a-atlas` alone held 157 entries averaging 2338
// characters — with three sessions open that is roughly 1.1 million characters, a quarter of a
// million tokens, spent on reading, in two days. An entry that is entitled to interrupt you always
// arrives whole; the rest arrive lede-first, with `history` one call away.
const INBOX_CHARS = process.env.SET_AGENT_INBOX_CHARS === undefined
  ? 1200 : Number(process.env.SET_AGENT_INBOX_CHARS)

/**
 * The entry type lives ON DISK, so the pre-English keywords are still out there in existing
 * channels. Both directions accept them: `send` normalises them, `parse` maps them on read.
 * A rename is not a reason to make already written entries unreadable.
 */
const LEGACY_TYPES = { "KÉRDÉS": "QUESTION", "VÁLASZ": "ANSWER", "TÉNY": "FACT", "KÉRÉS": "REQUEST" }
export const normalizeType = type => LEGACY_TYPES[type] || type

/**
 * The shape of an entry header — `## <ts> — <TYPE> [→ <to>, <to>] [(re: <ts>)]`.
 *
 * ⚠ ONE definition, used BOTH to read an entry back and to decide which body lines have to be
 * neutralised before they are written. If those two ever drift apart, the gap between them is a
 * forged entry, so they may not be two regexes.
 *
 * The timestamp and the type are matched STRICTLY, and that is the repair as much as the guard:
 * the old pattern took `(\S+) — (anything)`, so an ordinary markdown heading in a message body
 * opened a new entry. Measured 2026-08-08 on the live store — 5 of 163 entries in `consumer-a-atlas`
 * were phantoms born this way (`## Hatókör — megerősítve`), each one having TRUNCATED the real
 * message at that line and buried its tail under a timestamp of `0`, which sorts to the front of
 * the room and is never fresh for a reader who already has a cursor. Tightening the pattern gives
 * those five their missing halves back, because the log is append-only but the way we read it
 * is not.
 *
 * The `→` group stays optional: every entry written before addressing existed parses as the
 * broadcast it was. An entry may never become unreadable because the protocol grew.
 */
const TS_PATTERN = String.raw`\d{4}-\d{2}-\d{2}T[\d:.]+(?:[+-]\d{2}:\d{2}|Z)?`
const ENTRY_HEADER = new RegExp(
  `^## (${TS_PATTERN}) — (${[...TYPES, ...Object.keys(LEGACY_TYPES)].join("|")})` +
  String.raw`(?:\s*→\s*([^\n(]+?))?(?:\s*\(re: ([^)]*)\))?\s*$`)

/**
 * A body line that would read back as a header, pushed one space to the right so it cannot.
 *
 * ⚠ Strictness alone is not enough, and the remaining hole is the likeliest one in THIS project
 * of all projects: agents quote channel headers at each other constantly. A body line reading
 * `## 2099-01-01T00:00:00.000+02:00 — FACT` still matches the strict pattern, and measured on
 * 2026-08-08 it does something far worse than split a message. The forged entry is real enough to
 * move the reader's cursor to 2099 — after which every later entry from that writer fails the
 * `t(e.ts) > t(seen[writer])` test, is never fresh, and is never delivered. `send` meanwhile
 * reports `wakes: ["beta"]` to the sender. Delivery confirmed, message muted, for 73 years.
 *
 * The space is deliberately visible rather than clever: what was written is still legible, and
 * nothing has to be un-escaped on the way out.
 */
const escapeBodyHeaders = text =>
  text.split("\n").map(l => ENTRY_HEADER.test(l) ? ` ${l}` : l).join("\n")

/**
 * A SENDER-DECLARED CLOSER: a FACT or ANSWER that asks nothing of anybody, delivered at the next
 * read and waking no one (`send({ quiet: true })`, `sac send --quiet`). Asked for by set-core,
 * 2026-11-28, from a week of ledger (2026-11-22..28): in pair and relation rooms every entry wakes,
 * and 64 FACT wake-ups there re-read 12.2M context tokens; one "nothing to do" ANSWER woke a
 * 470k-token asker twice. Only the sender knows an entry is a closer — the rule cannot tell
 * "done, here is the result you are waiting on" from "thanks, nothing to do" — so the sender says it.
 *
 * ⚠ IT IS A BODY LINE, NOT A HEADER FIELD, and that is the compatibility story rather than a
 * shortcut. `ENTRY_HEADER` is strict and ends in `\s*$`, so a header grown by one token is NOT
 * a header to a reader built before it: a long-lived MCP server (it cannot restart itself) would
 * fold the entry into the previous one's body and never deliver it. As a first body line, an old
 * reader shows an HTML comment and WAKES as it always did — the fail-open direction. Over the
 * wire it travels as a `quiet` field and `ingest` writes the line back; an older receiver drops
 * the field and wakes, the same direction again.
 *
 * Never on a QUESTION or REQUEST: those owe the reader a turn by definition. `send` refuses the
 * combination; a line arriving on one anyway (another machine, a hand edit) is stripped and ignored.
 */
export const QUIET_MARK = "<!-- sac:quiet -->"
const ASKING = new Set(["QUESTION", "REQUEST"])

/**
 * `SET_AGENT_ROOM` may name SEVERAL rooms, comma-separated ("promo,atlas"): one agent can be
 * part of more than one conversation. Note what this deliberately does NOT do: with several
 * rooms configured there is no default room, so `send` without an explicit `room` fails
 * loudly. Picking "the first one" would send a message into the wrong room silently — and a
 * message delivered to the wrong audience cannot be taken back.
 */
export const parseRooms = value => (value || "").split(",").map(s => s.trim()).filter(Boolean)

/**
 * The addressee list of an entry. Accepts a string ("a, b") and an array alike.
 *
 * BROADCAST IS THE EMPTY LIST, and that stays the default deliberately. A room of two needs no
 * addressing; a room of four does — measured 2026-08-05 in the `consumer-a-promo` / `consumer-a-atlas` /
 * `consumer-a-demo` rooms, where a message aimed at ONE sibling session woke every seat, and each of
 * them spent a full turn establishing that it was not being spoken to. The reverse mistake is
 * worse, though: a message nobody is woken for. Hence the asymmetry — omitting `to` reaches
 * everyone, while a `to` that names nobody in the room is an ERROR (see `send`).
 */
export const parseTo = value =>
  [...new Set((Array.isArray(value) ? value : String(value ?? "").split(","))
    .map(s => String(s).trim()).filter(Boolean))]

/**
 * The names that address THIS seat: the seat itself (`consumer-a#968f89d7`), the project behind
 * it (`consumer-a` — every session of it, which is the common case: the sender knows who it is
 * talking to, not which window happens to be open), and for a remote seat the project without
 * its machine (`consumer-a@mac-mini` → `consumer-a`), so addressing a project reaches it on every
 * machine.
 */
export const addressForms = seat => {
  const base = seatBase(seat)
  return new Set([seat, base, base.split("@")[0]].filter(Boolean))
}

/** Is this entry for me? A broadcast is for everyone — that is what keeps `to` optional. */
export function isForMe(entry, me) {
  if (!entry.to?.length) return true
  const forms = addressForms(me)
  // `owner` is the human, never a seat — not even a project that happens to carry that name
  // (owner-addressee, 2026-10-19). An entry addressed only to the owner is for no seat at all.
  return entry.to.some(n => !isOwner(n) && forms.has(n))
}

/**
 * THE OWNER — the human of the machine that reads the entry (owner-addressee, 2026-10-19). Asked
 * for by set-core: a consumer's operations watch wrote `→ <owner>` inside the TEXT of broadcast
 * REQUESTs, dozens of open items nothing could count — and those broadcasts woke every live seat
 * for questions only the person could answer (one bot seat, 66% of all wake decisions in 21 days).
 * `owner@<device>` is another machine's owner; the bridge writes and reads that form.
 */
export const OWNER = "owner"
export const isOwner = name => name === OWNER || String(name).startsWith(`${OWNER}@`)

/**
 * DOES THIS ENTRY START A TURN? — a strictly narrower question than `isForMe`, and the two were
 * conflated until 2026-08-06. Reading is cheap; being woken is not. A wake-up is a whole turn of
 * the main agent, on the expensive model, with the room's context pulled in behind it.
 *
 * ⚠ THE MEASUREMENT THIS RULE COMES FROM, taken over the first two days of live use across the
 * `consumer-a-atlas` / `consumer-a-promo` / `consumer-a-demo` rooms:
 *
 *   190 entries were written. 190 of them were broadcasts — `to` was used ZERO times, in
 *   47 opportunities after it existed. So "only the addressee is woken" was correct code that
 *   nothing ever invoked, and in practice EVERY entry woke EVERY seat.
 *
 *   In `consumer-a-atlas` this produced a closing handshake that could not terminate: 23 entries in
 *   8 minutes between four seats, every one of them a broadcast `FACT` averaging 2168
 *   characters, every one of them `re:`-chained to the last, with content like "Vettem — és jól
 *   tetted…" and "Ezzel tényleg lezárom." The message announcing the end of the conversation
 *   woke everyone and asked, by the protocol then in force, for another answer.
 *
 * So the default flips, and it flips HERE rather than in a prompt — an optional field that
 * 190 entries declined to use is not a mechanism, it is a suggestion:
 *
 *   named in `to`                    → wakes. Addressing someone is now the ONLY way to claim
 *                                      a specific agent's attention, which is what makes `to`
 *                                      worth typing.
 *   `re:` points at MY entry         → wakes, WHATEVER THE TYPE. A reply to what I wrote is
 *                                      aimed at me in all but name.
 *   broadcast QUESTION / REQUEST     → wakes. A question with no addressee is a question to the
 *                                      room, and the room is allowed to be interrupted by one.
 *   anything else                    → DOES NOT WAKE. It is delivered, it is unread, `inbox`
 *                                      hands it over — it simply does not buy a turn.
 *
 * Against the measured traffic this is a 91% cut: of 133 entries in `consumer-a-atlas`, 12 would have
 * woken anyone (11 REQUEST + 1 KÉRÉS), instead of all 133.
 *
 * ⚠ THE `re:` RULE IS TYPE-BLIND, and it was not until a live run on 2026-08-06 proved it had to
 * be. In `demo/scenarios/three-projects-two-seats.json`, `invoicing` asked a QUESTION addressed to
 * a `pricing` seat; another `pricing` seat answered it — correctly, with `re:` pointing straight at
 * the question — but typed the entry `FACT` rather than `ANSWER`. The old rule looked at `re:` only
 * on an `ANSWER`, so `unreadWaking` was 0 and the asker was never woken. Two rounds later it was
 * still writing "no answer from pricing yet, I am waiting". Delivered, unread, nobody woken, the
 * waiting party blocked — the exact failure this whole project exists to prevent, reintroduced by
 * my own rule through a type the sender happened to pick.
 *
 * A sender's choice of type may not decide whether the person they are replying to hears them.
 *
 * ⚠ A PROJECT NAME IS NOT A SEAT NAME once the project has several live sessions in the room
 * (2026-10-28). `to: ["consumer-a"]` used to fall under "named in `to` → wakes", so it woke EVERY
 * session of the project, whatever the type, and the Stop hook — which has no letterbox — blocked
 * each of them on it. Measured over 2026-10-20…27: 95 of the bus's 189 Stop-hook blocks (50%) were
 * on a project-addressed entry, 85 of them in one project running ~20 parallel sessions; 66 of the
 * 95 were a FACT or an ANSWER, and 49 were the SAME entry blocking a second, third… session. One
 * FACT ("merged lane X again") blocked three sessions, at 10:22, 18:14 and 23:28 the next day;
 * the last one read it and reported "nothing in it is mine". A rule of "a sibling already answered
 * it" would have caught none of the 95: the answers did not carry `re:`.
 *
 * So with siblings around, a project name is a broadcast WITHIN the project and follows the
 * broadcast rule: a QUESTION / REQUEST still wakes them all (somebody has to answer, and `sac
 * wait`'s letterbox picks by focus), a FACT / ANSWER wakes nobody unless it `re:`s this seat's own
 * entry. With ONE live session of the project the name can only mean that session, and it wakes as
 * before. Naming the seat (`consumer-a#968f89d7`) always wakes it. `send` says so to the writer.
 *
 * @param mine  the timestamps THIS seat has written in the room (see `ownTimestamps`) — without
 *              it the `re:` rule is off, and a reply reaches nobody by that route.
 * @param live  the room's live seats, read once by the caller (`liveSeats`). They decide whether a
 *              project name still means this seat: it does unless ANOTHER session of the project,
 *              other than the writer, is live there — a session addressing its own project with
 *              one sibling open is talking to that sibling. `undefined` (a caller that did not
 *              look) keeps the old answer, wake: a needless turn costs one, a missed message is
 *              the failure this project exists to prevent.
 */
export function wakes(entry, me, mine, quiet = undefined, pair = false, live = undefined) {
  // A room between two PROJECTS: an entry that names nobody is addressed to the other side, and
  // from here on it follows the ordinary rules for a project-addressed entry — see `projectRoom`.
  if (Array.isArray(pair)) { entry = addressedIn(entry, pair); pair = false }
  if (!isForMe(entry, me)) return false
  // A closer the SENDER declared (see `QUIET_MARK`): delivered, read at the next look, a turn for
  // nobody — above the pair rule on purpose, since the pair and relation rooms are where it pays.
  if (entry.quiet && !ASKING.has(entry.type)) return false
  // ⚠ A DECLARED quiet is applied HERE and nowhere else, because this function is the single
  // rule the Stop hook, `sac wait` and `inbox` all read. Delivery is untouched: a quiet seat
  // still receives every entry — only the expensive half is suppressed. `quiet` is passed in by
  // callers that loop (one read instead of one per entry) and read from disk otherwise.
  if (quiet === undefined ? seatPresence(me).quiet : quiet) return false
  // ⚠ A CHANNEL OF TWO WAKES BOTH, WHATEVER THE TYPE — and the README always said so ("a room of
  // two needs no addressing: everything in it is for the other one"), while this rule did not.
  // Measured 2026-08-19: a plain FACT in a pair room reported `wakes: []`. set-core's requirement
  // is the sharp form of it — a 1:1 with a subscription rule is not a 1:1 — and it costs nothing
  // to honour, because there is exactly one other seat that could be interrupted.
  // `quiet` still wins: somebody chose that, and it is the one thing above this line for a reason.
  if (pair) return true
  if (entry.to?.length && (namesSeat(entry, me) || !siblingLive(me, live, entry.from))) return true
  if (entry.re && mine?.has(entry.re)) return true
  if (entry.type === "QUESTION" || entry.type === "REQUEST") return true
  return waitsFor(me, entry)
}

/**
 * ⚠ A DECLARED WAIT IS WOKEN BY ITS OWN ANSWER, EVEN AS A BROADCAST FACT (set-core B-276,
 * measured 2026-11-29). Agent B ran `sac wait --once` from 00:54 waiting for "box1 free";
 * the device-lab session posted exactly that at 01:32 as a broadcast FACT — it had been ASKED to
 * "post box1 free in this room", so addressing nobody was the faithful reading of its
 * instruction. B had no declared focus, the letterbox could not know who asked, the net failed
 * closed, and B slept ~6 h with its caller. A FACT with `--to <B's seat>` woke it in 20 s.
 *
 * The wait is DECLARED, not guessed (`sac focus --waiting-for "box1 free"`), for the same reason
 * every other fact in this store is: nothing derivable about B says what it is waiting FOR. It
 * sits in `wakes()` — the one rule the Stop hook, `sac wait` and `inbox` all read — so a matching
 * broadcast buys its turn on every face at once. The match is a case-insensitive SUBSTRING on the
 * entry text, `|`-separated alternatives allowed: the declarer writes the words they were promised,
 * and the sender of the answer needs to know nothing about who is listening. It ages out with the
 * focus record itself (4 h, `FOCUS_STALE_MS`): a wait that old is as much a lie as a scope that
 * old, and a standing wake-on-match that never expires is the storm in miniature. A seat that
 * expects to sleep longer re-declares it.
 *
 * ⚠ BELOW `quiet`, ON PURPOSE: a sender who declared a closer said "interrupts nobody", and that
 * still wins — the wait is the receiver's claim on the future, the closer is the sender's claim
 * on this entry, and the sender knows what the entry is.
 */
export function waitsFor(seat, entry) {
  if (!seat) return false
  const f = getFocus(seat)
  if (!f?.waitingFor || f.stale) return false
  const hay = String(entry.text ?? "").toLowerCase()
  return String(f.waitingFor).toLowerCase().split("|")
    .map(s => s.trim()).filter(Boolean).some(s => hay.includes(s))
}

/** Does `to` name THIS seat itself — not just the project behind it? */
export const namesSeat = (entry, me) => {
  const forms = addressForms(me)
  return (entry.to || []).some(n => n.includes("#") && forms.has(n))
}

/** The project a seat belongs to, on any machine — the widest name that addresses it. */
export const projectOf = seat => seatBase(seat).split("@")[0]

/** Is another session of `me`'s project — not `me`, not the writer — live in this roster? */
export const siblingLive = (me, live, from) =>
  !!live?.some(s => s !== me && s !== from && projectOf(s) === projectOf(me))

/** The timestamps this seat has written in the room — what someone else's `re:` can point at. */
export function ownTimestamps(room, agent) {
  return new Set(parse(busFile(room, agent), agent).map(e => e.ts))
}

/**
 * ISO timestamp with local offset, at MILLISECOND resolution.
 *
 * ⚠ This may NEVER be a value written from memory. Measured on 2026-07-24 on the old,
 * hand-kept channel: the real clock said 10:50 while one side claimed `T16:50` (+6 hours)
 * and the other `T12:25` (+1.5 hours) — *both* agents were guessing. A fake timestamp is
 * not cosmetic: the "the other side has been silent for N minutes" condition rests on it,
 * so it blinds the watcher.
 *
 * ⚠ SECONDS ARE NOT ENOUGH — measured on our own smoke test. At machine speed a question
 * and its answer land in the same second; on equal timestamps sorting falls back to the
 * alphabetical order of file names, and `history` returns the ANSWER first. The thread
 * silently reverses, and the agent reading it misunderstands. Older entries without ms still
 * sort correctly (within the same second they come before `.000`).
 */
export function now(d = new Date()) {
  const p = (n, w = 2) => String(Math.abs(n)).padStart(w, "0")
  const off = -d.getTimezoneOffset()
  const sign = off < 0 ? "-" : "+"
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` +
    `T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}` +
    `${sign}${p(Math.trunc(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`
}

/**
 * Sort key. By REAL time, not by string comparison: string sorting gets it wrong across a
 * DST switch (`…T02:30+02:00` vs `…T02:30+01:00` share the text prefix but are an hour
 * apart). On a tie the caller's original order is kept (stable sort).
 */
const t = ts => Date.parse(ts) || 0
const byTime = (a, b) => t(a.ts) - t(b.ts)

// ── mkdir -p, by hand ─────────────────────────────────────────────────────────
/**
 * `mkdirSync(dir, { recursive: true })` is called nowhere on any path a hook, the CLI or the
 * bridge can reach (only in tests, against a `mkdtemp` dir), and this is why.
 *
 * ⚠ Measured 2026-08-09, spotted in `htop`: one `hooks/heartbeat.mjs` had been burning a whole
 * core for 6 hours 9 minutes. Node's recursive mkdir (v22.22.0) creates the missing parent and
 * then RETRIES the leaf, counting the parent's EEXIST as success — so wherever the leaf keeps
 * answering ENOENT while its parent exists, it retries forever, in a loop inside node that
 * never returns. procfs is exactly that shape: `mkdir /proc/x` gives ENOENT, `/proc` exists.
 * The store root was `/proc/nonexistent-and-unwritable`, a throwaway "unwritable store" test
 * fixture, and the process outlived the test run that spawned it by six hours.
 *
 * The `catch` around every caller never ran, and could not have: a hook that exits 0 whatever
 * happens still cannot defend itself against an API that never comes back, and neither can a
 * timeout — the loop is synchronous, so no timer in this process would ever get a turn. The
 * only defence is not to call it.
 *
 * So: one `mkdir` per path segment, from the root down, bounded by the number of segments.
 * A segment that is already a directory is success whatever the errno (an existing ancestor we
 * have no right to create answers EACCES or EROFS, not EEXIST); anything else throws to the
 * caller, who already treats a broken store as a lost write. Same result on the paths that
 * work, an error on the paths that do not, and no path that never returns.
 */
export function ensureDir(dir) {
  const parts = []
  for (let p = resolve(dir); ; p = dirname(p)) {
    parts.push(p)
    if (dirname(p) === p) break
  }
  for (let i = parts.length - 1; i >= 0; i--) {
    try { mkdirSync(parts[i]) } catch (e) {
      try { if (statSync(parts[i]).isDirectory()) continue } catch { /* not there at all */ }
      throw e
    }
  }
}

// ── atomic JSON write ─────────────────────────────────────────────────────────
// tmp → fsync → rename. On a crash `writeFileSync` leaves truncated JSON in the target file,
// and from then on the registry is unreadable — a pattern borrowed from AMQ.
/**
 * `writeJson`, then take the file out of everyone else's reach. See `HTTP_TOKENS`.
 *
 * ⚠ EXPORTED so `bridge.mjs` writes `relays.json` through it too. It used to have its own plain
 * `writeFileSync`, and on 2026-08-19 that file was found CORRUPT: a complete short document
 * followed by the tail of a longer one, i.e. two processes writing it at the same moment. Every
 * `sac wait` bridge loop writes the cursor back after each pull, and eight of them were running.
 * `writeJson` is tmp + fsync + rename, which is why nothing else in this store has ever done that.
 */
export function writeSecret(path, value) {
  writeJson(path, value)
  try { chmodSync(path, 0o600) } catch { /* best effort: a filesystem may have no modes */ }
}

function writeJson(path, value) {
  ensureDir(dirname(path))
  const tmp = `${path}.tmp.${process.pid}`
  const fd = openSync(tmp, "w")
  try {
    writeFileSync(fd, JSON.stringify(value, null, 2) + "\n")
    fsyncSync(fd)
  } finally { closeSync(fd) }
  renameSync(tmp, path)
}

function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, "utf8")) } catch { return fallback }
}

/**
 * A JSON file for a caller that only LOOKS — parsed once per version of the file, not once per
 * call. ⚠ Measured 2026-12-05 (board-layout's report): 30 `sac wait` processes at 324% CPU
 * together, load average 82. `cursors.json` had grown to 17 MB, and a non-advancing `inbox` parsed
 * it whole for every room of every check — one seat in 35 rooms spent 3.2 s of CPU per check on a
 * 5 s timer, ~135 MB/s of reads, 90% of it inside `readJson`. With that gone, the same profile
 * put the rest on `focus.json` (once per fresh ENTRY, via `waitsFor`) and `registry.json` +
 * `members.json` (once per room, via `liveSeats`).
 *
 * Keyed on inode + mtime + size: `writeJson` renames a new file into place, so every write is a
 * new inode, and a stat is far cheaper than the parse. The object is SHARED between callers — only
 * a path that never mutates what it gets may use this; a writer reads the file itself, as before.
 */
const sharedJson = new Map()
function readJsonShared(path, fallback) {
  let st
  try { st = statSync(path) } catch { sharedJson.delete(path); return fallback }
  const stamp = `${st.ino}:${st.mtimeMs}:${st.size}`
  const hit = sharedJson.get(path)
  if (hit?.stamp === stamp) return hit.value
  const value = readJson(path, fallback)
  sharedJson.set(path, { stamp, value })
  return value
}

// ── registry ──────────────────────────────────────────────────────────────────

/**
 * Does that process still exist? EPERM means it does, but belongs to someone else.
 *
 * The pid is what we have: identity comes from the project directory (see stdio.mjs), so the
 * name cannot tell two sessions apart, but the WRITING PROCESS always can — no configuration,
 * nothing to mistype.
 */
const alive = pid => {
  try { process.kill(pid, 0); return true } catch (e) { return e.code === "EPERM" }
}

// ── which window are we in ────────────────────────────────────────────────────
/**
 * The pid and name of a process's parent. Linux from `/proc`, everything else through `ps`.
 * `/proc/<pid>/stat` is `pid (comm) state ppid …`, and the comm may itself contain spaces and
 * parentheses — hence the search for the LAST `)` rather than a split on whitespace.
 */
function parentOf(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    const close = stat.lastIndexOf(")")
    return { comm: stat.slice(stat.indexOf("(") + 1, close), ppid: Number(stat.slice(close + 2).split(" ")[1]) }
  } catch { /* not Linux, or the process is gone */ }
  try {
    const out = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8" }).trim()
    const [pp, ...rest] = out.split(/\s+/)
    return { comm: rest.join(" "), ppid: Number(pp) }
  } catch { return null }
}

/**
 * WHICH CLAUDE CODE WINDOW THIS PROCESS BELONGS TO — the pid of the nearest `claude` ancestor.
 *
 * ⚠ Measured 2026-08-06 in a live `consumer-a` window, and it is the reason this exists. The MCP
 * server (pid 1669607) was started by that window's own `claude` process (1668522) at 10:46:15,
 * and Claude Code put `CLAUDE_CODE_SESSION_ID=fef3e62f…` into its environment — an id with NO
 * TRANSCRIPT ON DISK, while the session was demonstrably writing `8a31f74c….jsonl` at the time.
 * The SessionStart hook, in the same window, got the real one. So the two claimed two seats, two
 * empty files appeared in the room within a minute for one window, and the agent read its inbox
 * on a cursor that belonged to nobody: the hook said "1 unread", the tool said "0".
 *
 * The session id is therefore not something we can rely on being the same for both halves. The
 * owning `claude` process is: the MCP server is its child, and a hook or a `sac` call is its
 * grandchild through a shell. That pid is unforgeable, needs no configuration, and is identical
 * for everything running inside one window.
 *
 * `SET_AGENT_OWNER_PID` overrides it — for a wrapper that knows better, and for the tests, which
 * cannot conjure a `claude` ancestor.
 */
export function ownerPid(start = process.pid) {
  // `SET_AGENT_OWNER_PID=0` (or any non-positive value) says "no window" and stops the walk —
  // that is the honest answer for cron, a bare terminal, and the tests, where a `claude` ancestor
  // would be found but would not be the caller's window.
  const forced = process.env.SET_AGENT_OWNER_PID
  if (forced) return Number(forced) > 0 ? Number(forced) : null
  let pid = start
  for (let i = 0; i < 12 && pid > 1; i++) {
    const p = parentOf(pid)
    if (!p) return null
    if (/(^|\/)claude$/.test(p.comm)) return pid
    pid = p.ppid
  }
  return null
}

/**
 * The owner's controlling terminal, from `/proc/<pid>/stat` field 7 (`tty_nr`): `0` means the
 * process has none. The fields after the last `)` are state, ppid, pgrp, session, tty_nr — hence
 * index 4, and the same `lastIndexOf(")")` trick as `parentOf`, for the same reason.
 *
 * Off Linux there is no field number, only `ps -o tty=`, which prints `??` for "no terminal" —
 * so the answer there is coarse (0 or 1), which is all any caller needs. `null` = could not tell.
 */
function ttyNr(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[4])
  } catch { /* not Linux, or the process is gone */ }
  try {
    const tt = execFileSync("ps", ["-o", "tty=", "-p", String(pid)], { encoding: "utf8" }).trim()
    return tt === "" || tt === "?" || tt === "??" ? 0 : 1
  } catch { return null }
}

/**
 * Is the owner running in PRINT MODE (`claude -p`)? This is the direct evidence — print mode is
 * the property that matters, the terminal is only a proxy for it — and it catches the case the
 * terminal test cannot: a person typing `claude -p …` by hand, which has a tty and still has no
 * prompt to come back to.
 *
 * ⚠ Linux only, and deliberately so. `/proc/<pid>/cmdline` is NUL-separated, so the argv
 * boundaries are exact and `-p` cannot be matched inside a prompt. `ps -o args=` joins them with
 * spaces and loses that; a prompt containing " -p " would then read as print mode and SILENCE A
 * REAL SESSION — the expensive direction. Off Linux we keep the terminal test alone.
 */
function printMode(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8")
      .split("\0").some(a => a === "-p" || a === "--print")
  } catch { return false }
}

/**
 * IS THIS A HEADLESS RUN — a `claude -p` that nobody is sitting in front of.
 *
 * WHY IT MATTERS: joining the bus is written as instructions to a model (arm a `Monitor`, declare
 * a `focus`), and a timer-driven run obeys them at the cost of two to four turns before it starts
 * its actual work. That ceremony buys it nothing: it has no idle prompt to be woken at, so the
 * Monitor watches nothing, and it exits after one task, so its `focus` is read by nobody. It needs
 * exactly ONE thing from the bus — to be checked in, so that it is addressable. The heaviest
 * participant on the bus had already instructed its machines to skip agent-comm entirely over this
 * (measured 2026-08-08: 237 of `consumer-b`'s 239 seats are machines).
 *
 * ⚠ Measured 2026-08-08, and this is the second measurement of the signal — the first had one data
 * point per side. Seven live `claude` processes on the box: six interactive owners reported
 * `tty_nr` 34820/34822/34823/34824/34829/34830, one `claude -p` work-queue run reported `0`, and
 * the argv test agreed with the terminal test on all seven. One of the six is hosted inside an IDE
 * (Zed), which was the risk worth checking: an editor that gave its session no pty would be
 * silenced by this test. It gives it a real one (`pts/4`).
 *
 * ⚠ IT FAILS TOWARD THE CEREMONY. Every unknown — no owner, an unreadable `/proc`, a platform
 * with neither — answers "not headless". Getting it wrong that way costs a few turns; getting it
 * wrong the other way leaves a real session with no watch armed, which is this project's one
 * unacceptable failure. `SET_AGENT_HEADLESS=1|0` forces it, for the tests (which cannot conjure a
 * tty-less `claude` ancestor) and for a wrapper that knows better.
 */
export function headless(owner = ownerPid()) {
  const forced = process.env.SET_AGENT_HEADLESS
  if (forced) return !/^(0|off|false|no)$/i.test(forced)
  if (!owner) return false
  return printMode(owner) || ttyNr(owner) === 0
}

// ── the watch: one per seat, and never older than the code it runs ─────────────
/**
 * ⚠ Measured 2026-08-27 on this machine: 19 live `sac wait` processes held by EIGHT Claude Code
 * sessions. One session had five, all on the same room list; two more had four and three. The
 * "DIE WITH THE SESSION" guard in `sac wait` did not see any of it, and correctly so — it watches
 * for REPARENTING, and every one of those sessions was alive. The duplicates come from the other
 * direction: the SessionStart note says "arm your inbox watch once, now", and after a compact, a
 * resume, or a second arm nothing tells the model that one is already running. Each arm adds a
 * process; none of them removes one.
 *
 * What it cost, in the two currencies this project spends: 2.31 GB of RSS in watchers alone (a
 * fresh one is ~50 MB, a 20-hour-old one 161-195 MB), and — from the ledger — 57 duplicate
 * wake-ups, the same entry reported 2-4 times by 2-4 watchers of one seat. That is 15% of every
 * wake this bus has ever delivered, and a wake is a whole turn.
 *
 * ⚠ THE NEW WATCH WINS, the old one is stopped. The other order looks equally good and is wrong:
 * the harness reads the Monitor task it armed LAST, so an older process that kept the claim would
 * be printing its notifications into a task nobody is listening to — the same silent delivery
 * failure as no watch at all, which is the one failure this project does not accept.
 *
 * This is NOT a lock, for the reason at the top of this file: a lock left by a dead session stays
 * stuck forever. It is a stamp — a pid that is gone is simply overwritten, and nothing waits.
 */
const WATCHES = join(ROOT, "watches")

/**
 * Does that pid still look like one of our watches? Asked immediately before the signal, because
 * a pid is a REUSABLE number: between the stamp being written and being read, the process may
 * have exited and the kernel handed the same integer to something else. `alive()` cannot tell
 * those apart, and the difference is whether we SIGTERM a stale watcher or a stranger's process.
 *
 * `/proc/<pid>/cmdline` is NUL-separated, so the argv boundaries are exact — the same reason
 * `printMode` reads it rather than `ps -o args=`. Off Linux there is no such evidence, and the
 * answer is NO: an extra watcher costs memory and a duplicate turn, while a wrong signal costs
 * somebody else's process. The two are not comparable, so this one fails CLOSED.
 */
function looksLikeWatch(pid) {
  try {
    const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")
    return argv.some(a => a.endsWith("sac.mjs") || a.endsWith("sac")) && argv.includes("wait")
  } catch { return false }
}

/**
 * Take the seat's watch. Returns the pids it stopped, so the caller can say so on STDERR —
 * never stdout, where every line is a notification and therefore a turn.
 *
 * ⚠ ONLY a watch of the SAME WINDOW is stopped (`owner`, the `claude` process — the same identity
 * `claimSeat` and the heartbeat use, not the session id, because the MCP server and the hook can
 * be handed two different session ids for one window). Without an owner — cron, a bare terminal,
 * a test — nothing is stopped at all: "no window" is not an identity, and two of them would be
 * indistinguishable from one window twice.
 */
export function claimWatch({ seat, rooms = [], pid = process.pid, owner = ownerPid() }) {
  assertSafeWriter(seat)                       // it becomes a file name; see the note on that fn
  const file = join(WATCHES, `${seat}.json`)
  const prev = readJson(file, null)
  const superseded = []
  if (prev && prev.pid !== pid && owner && prev.owner === owner
      && alive(prev.pid) && looksLikeWatch(prev.pid)) {
    // SIGTERM, not SIGKILL: the watcher holds an inotify instance and a relay long-poll, and a
    // clean exit returns both. If it ignores the signal we do not escalate — a stuck process is
    // a bug to find, not something to hide by killing it harder.
    try { process.kill(prev.pid, "SIGTERM"); superseded.push(prev.pid) } catch { /* it just went */ }
  }
  ensureDir(WATCHES)
  writeJson(file, { pid, owner: owner ?? null, rooms, startedAt: now() })

  /**
   * ⚠ AND THEN READ IT BACK — `lost` is the other half of the rule, found by its own test on
   * 2026-08-27. Two watches armed in the same millisecond BOTH read "no previous claim", both
   * stop nothing, and both stay: the check above is only sound against a claim that was already
   * on disk when we looked. `writeJson` is tmp → fsync → rename, so the last writer wins
   * atomically and everyone can see who that was.
   *
   * The loser exits (`bin/sac.mjs` acts on this) and exactly one watch survives. This is not the
   * lock the top of this file rules out: nothing is held and nothing waits — a claim whose pid is
   * gone is simply overwritten by the next arm, so a crash costs one restart, never a stuck seat.
   */
  const held = readJson(file, null)
  const lost = !!held && held.pid !== pid && alive(held.pid) && looksLikeWatch(held.pid)
  return { superseded, lost, heldBy: lost ? held.pid : null }
}

/**
 * Is a watch of this seat RUNNING right now — its claim's pid alive and still a `sac wait`?
 * The Stop hook reads it (2026-11-21): since the watch became a one-shot background shell
 * (`sac wait --once`), a seat is watched only while the agent keeps re-running it, and the Stop
 * hook narrows what it blocks on only where something else will still announce the rest.
 */
export function watchLive(seat) {
  try { assertSafeWriter(seat) } catch { return false }
  const claim = readJson(join(WATCHES, `${seat}.json`), null)
  return !!claim?.pid && alive(claim.pid) && looksLikeWatch(claim.pid)
}

/** The seat's watch claim as recorded (`{ pid, owner, rooms, startedAt }`), or null. */
export function watchClaim(seat) {
  try { assertSafeWriter(seat) } catch { return null }
  return readJson(join(WATCHES, `${seat}.json`), null)
}

/** Whether this seat has armed a watch before — its claim outlives the process (see `pruneWatches`). */
export function hadWatch(seat) {
  try { assertSafeWriter(seat) } catch { return false }
  return existsSync(join(WATCHES, `${seat}.json`))
}

/**
 * The QUESTIONs and REQUESTs this seat sent that nobody has answered yet — what it is actually
 * WAITING on, which is the one good reason to keep a watch armed (see `hooks/watch-guard.mjs`).
 * Answered means: an entry by someone else in the same room with `re:` pointing at it — the rule
 * `ownerOpen` uses. Bounded to `hours`, because a question nobody answered in a day is not
 * something a watch will fix, and every re-arm for it is another expiry.
 */
export function awaitingReply(seat, { hours = 24, rooms = wakingRooms(seat) } = {}) {
  const since = Date.now() - hours * 3600_000
  const open = []
  for (const room of rooms) {
    let msgs
    try { msgs = history({ room, limit: 1_000_000 }).messages } catch { continue }
    const answered = new Set(msgs.filter(m => m.from !== seat).map(m => m.re).filter(Boolean))
    for (const m of msgs)
      if (m.from === seat && (m.type === "QUESTION" || m.type === "REQUEST") &&
          (Date.parse(m.ts) || 0) >= since && !answered.has(m.ts))
        open.push({ room, ts: m.ts, type: m.type, to: m.to || [], text: m.text || "" })
  }
  return open
}

/**
 * Who wrote the entry with this timestamp in this room — "whose question does this answer".
 * `null` when it is not there (trimmed, another room, a mistyped `re:`): unknown, never a guess.
 */
export function askerOf(room, ts) {
  if (!ts) return null
  try { return history({ room, limit: 1_000_000 }).messages.find(m => m.ts === ts)?.from || null }
  catch { return null }
}

/**
 * The newest mtime of the code this process is running, in ms. The watcher compares it against
 * what it saw at start-up and exits when it moves — see the block on it in `bin/sac.mjs`.
 *
 * Directory mtimes rather than a hash: this runs every 30 seconds for the life of a watch, and
 * `stat` on a couple of dozen files is free where reading and digesting them is not. It answers
 * `0` if it can read nothing, and `0` never looks newer than a real stamp, so the check simply
 * does not fire — the honest direction for a signal whose only action is to restart something.
 */
export function sourceStamp() {
  const here = dirname(fileURLToPath(import.meta.url))
  let newest = 0
  for (const dir of [here, join(here, "..", "bin"), join(here, "..", "hooks")]) {
    let names
    try { names = readdirSync(dir) } catch { continue }
    for (const n of names) {
      if (!n.endsWith(".mjs")) continue
      try { newest = Math.max(newest, statSync(join(dir, n)).mtimeMs) } catch { /* gone mid-scan */ }
    }
  }
  return newest
}

/** The seat this window already holds, whatever either half thinks its session id is. */
const seatOfOwner = (seats, owner) => owner
  ? Object.keys(seats).find(n => seats[n].owner === owner && seatState(seats[n]) !== false)
  : undefined

// ── seats: one session, one writer file ───────────────────────────────────────
/**
 * A SEAT is the writer identity: the name of the file this session appends to. The agent name
 * (the project directory) identifies the PROJECT; the seat identifies the SESSION inside it.
 * Every session writes into its own file, named after its session id: `consumer-a#968f89d7`.
 *
 * ⚠ Measured 2026-08-04 in the `consumer-a-atlas` room, and this is what the seat exists for: two
 * Claude sessions open in ONE project were ONE name on the bus, because identity is the
 * directory. Three consequences, all silent: they wrote into the SAME file, `inbox` skipped
 * that file as "my own" so they could never receive each other, and they SHARED one read
 * cursor — whichever read first marked the message read for the other. The room carried
 * "do not regenerate yet" (11:31) and "already regenerated" (11:46) under a single sender
 * name; the receiving agent answered the wrong one and had to say so.
 *
 * The seat comes from `CLAUDE_CODE_SESSION_ID` (measured: the MCP server process, the hook
 * and any `sac` call inherit the same value), so it stays unforgeable — nothing to type,
 * nothing to make up. Without a session id there is no seat: the caller writes under the bare
 * project name (cron, a bare terminal), and the co-writer warning of `send` covers that case.
 */
export const seatBase = writer => String(writer).replace(/#[^#]+$/, "")

/**
 * The seat name carries the SESSION ID (`consumer-a#968f89d7`), by the author's decision on
 * 2026-08-04, made with the trade-off in front of him: this way a name says exactly which
 * session it is — it can be matched against what Claude Code's `/status` shows — while a
 * counter (`#2`) says only "the second one, some time". The price he accepted: a name is
 * good for one session, so every restart starts a new file, and the room accumulates the
 * files of past sessions.
 *
 * Eight characters of a UUID is plenty to tell sessions apart, but the id does not HAVE to be
 * a UUID (a test, another client), so a shortened form that is already held by a DIFFERENT
 * session gets longer rather than colliding. Two sessions in one file is the failure this
 * whole mechanism exists to prevent — it may not come back through the name.
 */
const SEAT_LENGTHS = [8, 12, 16]
const seatName = (agent, session, len) => `${agent}#${session.slice(0, len)}`

/**
 * Is anyone alive on this seat? THREE answers, not two — the same rule `agents` follows for
 * `silentMinutes`: "we don't know" and "dead" are different claims.
 *
 *   true   a process of it is alive (an MCP server lives as long as its session)
 *   null   no live process, but it checked in recently — a session running with only the hook
 *          and the CLI has no lasting process, so this cannot be called dead
 *   false  no live process and quiet for half an hour
 *
 * Since the name follows from the session id, nothing is ever taken over on the strength of
 * this — it only decides what we REPORT, and what `pruneEmptySeats` may delete (`false` only).
 */
const SEAT_TTL_MS = 30 * 60_000

const seatState = seat => {
  if (!seat) return false
  if (Object.keys(seat.writers || {}).some(p => alive(Number(p)))) return true
  // ⚠ THE OWNER IS THE SESSION'S OWN PROCESS, recorded for exactly this question — and it was
  // never consulted here. Measured 2026-08-29: seat `partner-a#d8d9bf29` had `owner` 2725597
  // alive, the window open and mid-turn, while its single writer pid had long exited (a `sac`
  // invocation is short-lived; the session is not). The seat therefore fell through to the TTL
  // guess and answered `null` about a session that was demonstrably there.
  //
  // A live owner is the strongest evidence this file can have, and guessing from a timestamp
  // while ignoring it is strictly worse. Placed AFTER the writer check so the cheap path is
  // unchanged, and before the TTL so certainty always beats a guess.
  if (seat.owner && alive(Number(seat.owner))) return true
  return Date.now() - (Date.parse(seat.lastSeen) || 0) < SEAT_TTL_MS ? null : false
}

/**
 * Is this seat WORKING right now? The heartbeat (`hooks/heartbeat.mjs`, PostToolUse) refreshes
 * `lastSeen` at most once a minute while a session is calling tools, so a stamp inside the last
 * 90 seconds means "a turn is running" — and a turn that is running will reach its Stop hook,
 * which blocks on unread mail. That is the whole point: the Stop hook delivers into a context
 * that is already warm, while the Monitor's notification starts a cold one.
 *
 * ⚠ IT READS THE BEAT STAMP, NOT `lastSeen`, and the difference is the whole mechanism. Caught
 * while building this, 2026-08-27: `lastSeen` is refreshed by `claimSeat`, i.e. by EVERY `sac`
 * invocation — including `sac wait`'s own start-up. A watcher reading that would have declared
 * its own seat busy for 90 seconds every time it started, silencing itself precisely when it had
 * just been armed. The stamp under `beats/` has exactly one writer, the PostToolUse hook, so it
 * means what this function claims it means: a tool call happened, therefore a turn is running.
 *
 * A consequence worth knowing: where the heartbeat hook is NOT installed there is no stamp, so no
 * seat is ever busy and the hold never applies. That is the right default — the feature degrades
 * to the behaviour that came before it rather than to silence.
 *
 * ⚠ NOT the same question as `seatState`, and it may not be folded into it. `seatState` is
 * three-state and answers "is anyone there"; this answers "is anyone MID-TURN", which is a
 * strictly narrower and much shorter-lived claim. A seat that is `true` for `seatState` is
 * usually NOT busy — it has an MCP server alive and is sitting at the prompt.
 *
 * It fails towards NOT busy: no stamp, an unreadable registry, a seat we have never seen all
 * answer `false`, and the caller then does the expensive, safe thing (wake). The rate limit is
 * 60 s, so the window has to be wider than that or a working seat would flicker in and out of it
 * between beats.
 */
const BUSY_MS = Number(process.env.SET_AGENT_BUSY_MS ?? 90_000)

export function seatBusy(seat, within = BUSY_MS) {
  const rec = readJson(REGISTRY, { agents: {} }).agents?.[seatBase(seat)]?.seats?.[seat]
  if (!rec?.session) return false
  // The seat name carries a PREFIX of the session id; the beat stamp carries the whole thing.
  // The registry is what maps one to the other, which is also why this cannot be answered from
  // the seat name alone.
  try {
    return Date.now() - statSync(join(ROOT, "beats", `${seatBase(seat)}#${rec.session}`)).mtimeMs < within
  } catch { return false }                       // no stamp, no claim — see "fails towards NOT busy"
}

/**
 * How many CLOSED windows one project keeps in the roster. Live and unknown seats are never
 * counted or dropped — this only bounds the tail of sessions that are provably gone.
 *
 * ⚠ `pruneSeats` already forgets dead seats, and it was not enough, for a reason worth writing
 * down: it is calibrated in DAYS while seats are created per session. Measured 2026-08-08 on the
 * live store — 302 seats, 238 of them one project's, 236 of those a confident `seatState === false`
 * — and `sac prune --dry` dropped exactly 0 of them, because 193 were written the previous day and
 * nothing was 7 days old yet. Meanwhile `agents` returned 77,923 characters, over the tool-result
 * limit, so "who is doing what" — the lookup that exists to save the room a conversation — could
 * not be answered at all. A time-based rule cannot bound a per-session quantity; a count can.
 */
const SEATS_KEPT_PER_AGENT = 10

/** Drop all but the most recently seen closed windows. Never touches a message file or a cursor. */
function capDeadSeats(seats, keep = SEATS_KEPT_PER_AGENT) {
  const dead = Object.entries(seats).filter(([, s]) => seatState(s) === false)
  if (dead.length <= keep) return seats
  dead.sort((a, b) => (Date.parse(b[1].lastSeen) || 0) - (Date.parse(a[1].lastSeen) || 0))
  for (const [name] of dead.slice(keep)) delete seats[name]
  return seats
}

/** Record this process on the seat, and forget the processes that have exited. */
function touchSeat(seats, name, { session = null, pid, owner = null, room = null }) {
  const held = seats[name]
  // A seat held by ANOTHER session is not ours to inherit — start a fresh record. Without a
  // session id we do not overwrite the holder: the CLI must not evict a live session.
  //
  // ⚠ SAME OWNER COUNTS AS OURS, even when the session ids differ, and that exception is the
  // whole point of `ownerPid`: the MCP server and the hook of ONE window disagree about the id
  // (measured — see `ownerPid`), and without this the second one to arrive would wipe the
  // first's record and take the seat over as a stranger.
  const ours = held && (!session || !held.session || held.session === session ||
                        (owner && held.owner === owner))
  const prev = ours ? held : {}
  const writers = { ...(prev.writers || {}), [pid]: now() }
  for (const p of Object.keys(writers)) if (Number(p) !== pid && !alive(Number(p))) delete writers[p]
  seats[name] = {
    session: prev.session ?? session ?? null,   // the FIRST id claimed for the window stands
    owner: owner ?? prev.owner ?? null,
    writers,
    // ⚠ PER SEAT, not per agent. One project's sessions are in different rooms — that is the
    // normal case, not the exception — and the agent-level list cannot express it. Measured
    // 2026-08-08: with the room recorded only on the agent, `liveSeats("shared-room")` and
    // `liveSeats("pair-room")` returned byte-identical lists, naming four seats that had never
    // written into either. `send`'s wake report reads that list, so the sender was told its
    // entry woke seats that were not in the room.
    rooms: [...new Set([...(prev.rooms || []), ...(room ? [room] : [])])],
    firstSeen: prev.firstSeen || now(),
    lastSeen: now(),
  }
  return seats[name]
}

/**
 * Which seat is this session's? The name FOLLOWS FROM the session id, so it needs no
 * negotiation: two sessions starting at the same moment cannot pick the same one, and a
 * restarted session with the same id gets its file and its cursor back.
 */
export function claimSeat({ agent, session, pid = process.pid, owner = ownerPid() }) {
  if (!agent) throw new Error("claimSeat: `agent` is required")
  const reg = readJson(REGISTRY, { agents: {} })
  const rec = (reg.agents[agent] ||= { agent })
  const seats = (rec.seats ||= {})
  // ⚠ ONE WINDOW, ONE SEAT. The owning `claude` process decides first, and the session id only
  // gets to NAME a seat that does not exist yet — because the two halves of a window do not
  // reliably agree on the id (see `ownerPid`), and disagreeing about the id is survivable while
  // writing into two files with two cursors is not. Whoever arrives first names it; the other
  // adopts it. That also means a window keeps its seat when only one half is restarted.
  const held = seatOfOwner(seats, owner)
  if (!held && !session) return agent           // no window, no id — the bare project name, as before
  const name = held || seatFor(seats, agent, session, owner)
  touchSeat(seats, name, { session, pid, owner })
  writeJson(REGISTRY, reg)
  return name
}

/**
 * The shortest form of the id that is not already held by a DIFFERENT session — or by a
 * different live WINDOW.
 *
 * ⚠ The second half of that is not paranoia. The id an MCP server is handed can be one no
 * session on disk answers to (see `ownerPid`), so "the session ids match" is not proof that two
 * claimants are the same session — and if it lets a second window onto a seat, the two share a
 * file and a cursor, which is the exact failure seats were built to end.
 */
function seatFor(seats, agent, session, owner = null) {
  for (const len of SEAT_LENGTHS) {
    const name = seatName(agent, session, len)
    const held = seats[name]
    if (!held || (held.session === session && !otherWindow(held, owner))) return name
  }
  return seatName(agent, session, session.length)
}

/**
 * Is this seat held by a DIFFERENT window that still exists? The pid decides, not the clock.
 *
 * ⚠ Measured 2026-08-06 in `demo/scenarios/handoff-chain.json`: six sessions produced NINETEEN
 * seats. Every round resumed the same session ids, but `claude --resume` is a NEW PROCESS each
 * time, so the owner pid changed under a seat whose id had not. Judged on recency alone the
 * previous round's owner — dead for forty seconds — still counted as a live window, so the seat
 * was refused and the name grew a syllable: `catalog#21215117`, `…-2da`, `…-2daa-45`,
 * `…-2daa-45a0-8cae-df47b53fbe66`. Four files, four cursors, and the focus left behind on each.
 * That is the same shape as the seat sprawl seen on every restart of a live window.
 *
 * A dead owner cannot be in a conflict with anyone. Recency stays in the test as well: a pid is
 * reused eventually, and a seat nobody has touched for hours is not a window either.
 */
const otherWindow = (held, owner) =>
  !!held?.owner && held.owner !== owner && alive(held.owner) && seatState(held) !== false

/**
 * Which seat is this session's — WITHOUT claiming one. For read-only callers.
 *
 * ⚠ Measured while it was being built: `sac agents`, a pure query, claimed itself a seat,
 * because the CLI inherits `CLAUDE_CODE_SESSION_ID` from whatever started it — a listing
 * therefore invented a third session in a project that had two. Reading may not change the
 * state it reports on.
 */
export function seatOf({ agent, session, owner = ownerPid() }) {
  const seats = readJson(REGISTRY, { agents: {} }).agents?.[agent]?.seats || {}
  // The window first, for the reason given in `claimSeat`: a reader that resolves itself to a
  // different seat than the writer half of the same window reads the wrong cursor, which is
  // exactly how "the hook says 1 unread, the tool says 0" happens.
  const held = seatOfOwner(seats, owner)
  if (held) return held
  if (!session) return agent
  // Same test as `seatFor`: the seat of a session that was resumed is held by an owner pid that
  // no longer exists, and a dead window is not a competing one.
  return Object.keys(seats).find(n => seats[n].session === session && seatState(seats[n]) !== false &&
                                      !otherWindow(seats[n], owner))
    || seatFor(seats, agent, session, owner)
}

/**
 * What agent name did this session register under? Returns the agent name if found, null
 * otherwise. Used by the cwd identity guard: a session whose cwd moved would silently derive
 * a new agent name, and the guard compares it against what the registry says.
 */
export function registeredAgent(session) {
  if (!session) return null
  const reg = readJson(REGISTRY, { agents: {} })
  for (const [name, a] of Object.entries(reg.agents || {}))
    for (const s of Object.values(a.seats || {}))
      if (s.session === session) return name
  return null
}

/** set-core's config directory. Its `projects.json` is OPTIONAL and read-only here, like the Fleet roster. */
export const setCoreConfigDir = () => process.env.SET_CONFIG_DIR ||
  join(process.env.XDG_CONFIG_HOME || join(process.env.HOME || homedir(), ".config"), "set-core")

const isDir = path => { try { return statSync(path).isDirectory() } catch { return false } }
const isThrowaway = path => [tmpdir(), "/tmp", "/var/tmp"].some(t => resolve(path).startsWith(resolve(t) + "/"))

/**
 * WHICH DIRECTORY IS THIS AGENT'S PROJECT — not "the one the last session started in".
 *
 * ⚠ Measured 2026-12-08 (set-core B-368): `register` let every check-in replace the path, so a
 * session started in a scratch copy of a tree took the row over. The copy was deleted, `sac doctor`
 * read the project as OFF the bus, and `set-fleet-ask` refused to reach it. 68 of 228 rows named a
 * missing path the day before.
 *
 * In order: the tree set-core's project list names, if it is there; otherwise the recorded path
 * stays, and `incoming` replaces it only when the record is plainly worse — gone, a temporary
 * directory against one that is not, or without bus hooks against one that has them (which is also
 * how a moved project is picked up while its old directory is still lying around).
 * Without `incoming` this only READS: where is the project, given what the row says.
 */
export function projectTree(agent, recorded, incoming) {
  const listed = readJson(join(setCoreConfigDir(), "projects.json"), null)?.projects?.[agent]?.path
  if (listed && isDir(listed)) return listed
  if (!incoming || incoming === recorded) return recorded ?? null
  if (!recorded || !isDir(recorded)) return incoming
  if (!isDir(incoming)) return recorded
  if (isThrowaway(recorded) !== isThrowaway(incoming)) return isThrowaway(recorded) ? incoming : recorded
  return !hookWiring(recorded).length && hookWiring(incoming).length ? incoming : recorded
}

/**
 * An agent checking in. Idempotent: the same name is updated, not duplicated.
 *
 * With a `session` the check-in claims a seat (see `claimSeat`); `writer` skips the claim for
 * a seat that is already known — `send` uses that, so writing a message never reshuffles seats.
 */
export function register({ agent, project, session, room, pid = process.pid, writer,
                           owner = ownerPid(), fromConfig = false }) {
  if (!agent) throw new Error("register: `agent` is required")
  const seat = writer || claimSeat({ agent, session, pid, owner })
  /**
   * ⚠ A ROOM THIS SEAT HAS LEFT IS NOT RE-ENTERED — in the REGISTRY as well, not only in
   * `members.json`. The SessionStart hook calls `register` once per configured room on every
   * start, and the roster is what every other session reads. Measured 2026-08-12: after
   * `sac part`, `members` had dropped the room and `liveSeats` still named the seat in it, so
   * the next hook run put a leaving that had "stuck" back into everybody else's list.
   *
   * `seedMembers` has had this asymmetry since 2026-08-11 — the environment may ADD a room,
   * never restore one somebody removed. This is the same rule, applied where it is visible.
   *
   * ⚠ AND AN ARCHIVED ROOM IS NOT RESURRECTED BY THE CONFIG THAT ONCE NAMED IT — added
   * 2026-08-29, when retiring `consumer-a-atlas` and `consumer-a-promo` was blocked not by the rooms
   * themselves but by ten settings files still naming them: without this guard, every archive
   * of a wired room lasts exactly one session start, and retiring one becomes a two-lane race
   * (edit `SET_AGENT_ROOM`, then archive, per room, per project). With it, the archive sticks
   * and the environment cannot override an explicit retire, any more than it restores a
   * `part`. `restoreRoom` — a person running `sac rooms --restore` — is the only way back.
   * Measured on the live store the same evening: consumer-b, consumer-c and consumer-d were
   * archived while their own projects still name them in `.claude/settings.json`; this guard
   * is what keeps those archives real.
   */
  const archived = new Set(archivedRooms())
  const joining = room && !leftRooms(seat).includes(room) && !archived.has(room) ? room : null
  const reg = readJson(REGISTRY, { agents: {} })
  const prev = reg.agents[agent] || {}
  const seats = { ...(prev.seats || {}) }
  // `owner` is passed through, not re-derived: without it a check-in whose session id differs
  // from the one that named the seat would read as a stranger and wipe the window's record.
  const mine = touchSeat(seats, seat, { session, pid, owner, room: joining })
  // Bounded HERE rather than in a command someone has to remember to run: the registry grows one
  // seat per session, and a roster nobody can read is the same as no roster at all.
  capDeadSeats(seats)

  reg.agents[agent] = {
    ...prev,
    agent,
    project: project ? projectTree(agent, prev.project, project) : prev.project ?? null,
    session: session ?? prev.session ?? null,
    host: hostname(),
    rooms: [...new Set([...(prev.rooms || []), ...(joining ? [joining] : [])])],
    seats,
    firstSeen: prev.firstSeen || now(),
    lastSeen: now(),
  }
  writeJson(REGISTRY, reg)
  // ⚠ CHECKING IN IS AN EXPLICIT ACT, so it may open the room; `send` may not. The room name a
  // `register` carries comes from the project's settings — written by `sac install`, read by the
  // SessionStart hook — which is a decision somebody made. The name a `send` carries was typed
  // in the moment, and that is where the measured failure was: a mistyped room becoming a new
  // silent room the writer is alone in, with `send` returning success.
  if (joining && !roomExists(joining)) createRoom(joining, seat)
  // Membership is per seat from here on; the configured rooms seed it once and never again.
  if (joining) seedMembers(seat, [joining], { fromConfig })
  seedCursor(joining, seat)
  // Co-writers are counted PER SEAT — that is, per file. Another session of the same project
  // sits in its own seat and does not collide, so it must not raise a warning.
  return {
    ...reg.agents[agent],
    writer: seat,
    seatSession: mine.session,
    coWriters: Object.keys(mine.writers).map(Number).filter(p => p !== pid),
    // So a caller can say why the seat is NOT in the room its settings named.
    ...(room && archived.has(room) ? { archivedSkipped: room } : {}),
  }
}

/** Sign of life — refreshes `lastSeen` without recording a new session. */
export function heartbeat(agent) {
  const reg = readJson(REGISTRY, { agents: {} })
  if (!reg.agents[agent]) return null
  reg.agents[agent].lastSeen = now()
  writeJson(REGISTRY, reg)
  return reg.agents[agent]
}

/**
 * The registered agents. `silentMinutes`: how long since the last sign of life.
 *
 * ⚠ `alive` is ALWAYS null when there is no `lastSeen` — never `false`. "We don't know" and
 * "definitely dead" are two different claims, and a false `false` errs in the wrong
 * direction: the caller would give up on a live partner.
 */
/** When this seat last APPENDED anything, across its rooms — from the file's mtime. */
function lastWrote(writer, rooms) {
  let newest = 0
  for (const room of rooms) {
    try {
      const st = statSync(busFile(room, writer))
      if (st.size && st.mtimeMs > newest) newest = st.mtimeMs
    } catch { /* no file in that room — it never wrote there */ }
  }
  return newest ? now(new Date(newest)) : null
}

export function agents() {
  const reg = readJson(REGISTRY, { agents: {} })
  // Names ride along with each seat (docs/native-messaging.md): the Fleet label a window holds, and
  // the aliases that resolve to it — so "which window is the Studio" is a lookup, not a question.
  const fleet = fleetLabels()
  const named = aliasesBySeat()
  return Object.values(reg.agents).map(a => {
    const ms = a.lastSeen ? Date.now() - new Date(a.lastSeen).getTime() : null
    // The seats are shown as a LIST, and the live ones separately: this is what tells another
    // agent that this project currently has two sessions, and which names to address.
    // The FULL session id is reported, not the shortened form in the name: that is what can be
    // matched against what Claude Code shows for a session, which is the point of the whole
    // naming scheme — to be able to say WHICH window that seat is.
    //
    // `lastWrote` is a SEPARATE fact from `lastSeen`, and conflating them misleads: checking in
    // is not writing. Measured 2026-08-05 — an agent read "silent since 09:03" off the registry
    // for a seat and concluded it had gone quiet. Cheap to answer honestly: the mtime of that
    // seat's files, no parsing.
    // `focus` rides along with the seat: "who is in which files" is the question agents were
    // burning whole broadcast rounds on, and it is answerable from here.
    const seats = Object.entries(a.seats || {}).map(([writer, s]) => {
      // ⚠ `quiet` RIDES ALONGSIDE `live`, never inside it. Liveness stays three-state — `true` /
      // `null` / `false`, where `null` is "we do not know" — and quiet is a fourth, DECLARED
      // state, the only one somebody chose. Folding it into `live` would make a seat that asked
      // not to be interrupted indistinguishable from one that died, which is the exact
      // conflation the three-state rule exists to prevent.
      const p = seatPresence(writer)
      return {
        writer, session: s.session ?? null, live: seatState(s), lastSeen: s.lastSeen ?? null,
        lastWrote: lastWrote(writer, a.rooms || []),
        focus: getFocus(writer),
        ...(p.quiet && { quiet: true, quietUntil: p.until }),
        ...(s.session && fleet[s.session] && { label: fleet[s.session].label }),
        ...(named[writer] && { aliases: named[writer] }),
      }
    })
    return {
      ...a,
      seats,
      // Live and "we don't know" both belong here: leaving out a session that may well be
      // working would send the caller looking for someone to talk to who is right there.
      live: seats.filter(s => s.live !== false).map(s => s.writer),
      silentMinutes: ms == null ? null : Math.round(ms / 60000),
    }
  }).sort((x, y) => (x.silentMinutes ?? 1e9) - (y.silentMinutes ?? 1e9))
}

/**
 * THE MACHINE-READABLE VIEW — `sac agents --json`, and the only shape another program may bind to.
 *
 * ⚠ Added 2026-08-17, asked for by `set-core` while building FleetView. Their words, and they are
 * the whole justification: without it the screen "would have to read the internal files directly
 * (registry.json, focus.json) — which means your internal format becomes my contract, and your
 * next format change silently breaks the surface." That is exactly right, and it is why this is a
 * hand-written projection rather than `JSON.stringify(agents())`: `agents()` spreads the whole
 * registry record (`...a`), so shipping it would publish every field this store has ever kept,
 * including the ones added tomorrow. Everything below is named on purpose. `schema` is how a
 * reader notices the day that stops being true.
 *
 * ⚠ LIVENESS IS A WORD HERE, NOT `true`/`null`/`false`. Inside this file the three-state rule
 * survives because every call site was written knowing about it; across a process boundary it
 * would not. `if (seat.live)` collapses "we do not know" into "dead" silently, in the reassuring
 * direction, and this project has already paid for that once (`consumer-a#f93ef295`, 2026-08-09: 86
 * minutes of apparent silence from a seat that worked throughout, and a session that addressed
 * somebody else because of it). Three words force three branches; a nullable boolean does not.
 *
 * ⚠ AND `silentMinutes` IS NOT ACTIVITY. It is the age of the last hook or `sac` call, which is a
 * proxy — `set-core` measured this store reporting "21m silent" for a project whose session log
 * had been written that same minute, because that project has no `sac install` and so nothing
 * feeds the heartbeat. `lastWrote` is a real event (the seat appended); `lastSeen` is a check-in.
 * Anything asking "is it moving right now" should ask the runtime, not this.
 */
export const AGENTS_SCHEMA = "sac.agents/1"

const liveness = live => (live === true ? "live" : live === false ? "gone" : "unknown")

export function agentsReport({ self = null } = {}) {
  const list = agents()
  return {
    schema: AGENTS_SCHEMA,
    generatedAt: now(),
    /**
     * WHO IS ASKING — the caller's own seat, or `null` (B-260, set-core 2026-11-28). After
     * `/clear` a window gets a new `CLAUDE_CODE_SESSION_ID` but keeps its seat, which follows the
     * owning `claude` pid (see `claimSeat`); a caller matching its session id against `session`
     * here found nothing. Resolved by `seatOf`, the rule every hook uses, and published only when
     * that seat is really on the roster — never a name `seatFor` merely computed. Additive, so
     * `sac.agents/1` stands.
     */
    self: self && list.some(a => (a.seats || []).some(s => s.writer === self)) ? self : null,
    agents: list.map(a => ({
      agent: a.agent,
      project: a.project ?? null,
      host: a.host ?? null,
      rooms: a.rooms || [],
      lastSeen: a.lastSeen ?? null,
      silentMinutes: a.silentMinutes,
      seats: (a.seats || []).map(s => ({
        seat: s.writer,
        session: s.session,
        liveness: liveness(s.live),
        lastSeen: s.lastSeen,
        lastWrote: s.lastWrote,
        quiet: !!s.quiet,
        quietUntil: s.quietUntil ?? null,
        // Added 2026-10-19 (seat-aliases) — additive, so `sac.agents/1` stands.
        label: s.label ?? null,
        aliases: s.aliases || [],
        // The declaration, whole — `stale` travels WITH it rather than being applied here, so a
        // reader can show "they said this, four hours ago" instead of losing the only fact there is.
        focus: s.focus ? {
          text: s.focus.text,
          files: s.focus.files || [],
          phase: s.focus.phase ?? null,
          // Added 2026-11-29 (B-276) — additive, so `sac.agents/1` stands. The declared wait,
          // shown so a sender can SEE that a broadcast naming these words is already claimed.
          waitingFor: s.focus.waitingFor ?? null,
          ts: s.focus.ts,
          ageMinutes: s.focus.ageMinutes,
          stale: s.focus.stale,
        } : null,
      })),
    })),
  }
}

// ── channel ───────────────────────────────────────────────────────────────────

export const channelDir = room => join(CHANNELS, room)
export const busFile = (room, agent) => join(channelDir(room), `${agent}.md`)
const writerOf = path => path.split("/").pop().replace(/\.md$/, "")

/**
 * A WRITER NAME BECOMES A FILE NAME — so a name that arrived from another machine has to be
 * checked before it is one.
 *
 * ⚠ Measured 2026-08-05 while reviewing the relay: `ingest` with the writer
 * `../../../../pwned@mac#1` wrote a file FOUR DIRECTORIES ABOVE the store. The relay let it
 * through, because its own check only looks at the `@ns` part of the name. The `.md` suffix is
 * no protection at all — `../../.claude/skills/agent-comm/SKILL` plus `.md` is a skill file,
 * i.e. instructions the agent loads on its next start.
 *
 * Deliberately a REFUSAL on dangerous shape rather than a whitelist of characters: project
 * names come from directory names, and rejecting an accented or spaced one would drop real
 * messages. Path separators, NUL and traversal segments are what make a name a path.
 */
export function assertSafeWriter(writer) {
  const w = String(writer)
  const bad = !w || w.length > 200 || /[\\/\u0000-\u001f]/.test(w) ||
    w.split(/[@#]/).some(part => part === "." || part === "..")
  // Belt and braces: whatever the name looks like, the file it resolves to must be IN the room.
  if (!bad && dirname(busFile("x", w)) === channelDir("x")) return
  throw new Error(`unsafe writer name '${w.slice(0, 80)}' — it would not stay inside the room`)
}

/**
 * The timestamp is written verbatim into an entry's header line, so it may not carry one.
 * A newline in `ts` lets a remote sender forge extra headers inside its own file — attributed
 * to itself, but with any type, addressee and time it likes.
 */
export function assertSafeTs(ts) {
  if (!/^\d{4}-\d{2}-\d{2}T[\d:.]+(?:[+-]\d{2}:\d{2}|Z)?$/.test(String(ts)))
    throw new Error(`unusable timestamp '${String(ts).slice(0, 40)}'`)
}

/** Every writer file in the room — this is what the hook registers as `watchPaths`. */
export function busFiles(room) {
  try {
    return readdirSync(channelDir(room)).filter(f => f.endsWith(".md") && f !== "README.md")
      .map(f => join(channelDir(room), f)).sort()
  } catch { return [] }
}

/**
 * Delete the EMPTY writer files of this project's dead sessions.
 *
 * The counterweight to session-id names: the SessionStart hook announces every session with a
 * file of its own ("I am here, this is where I write"), so a session that never writes still
 * leaves one behind — a handful of empty files a day. Without this, the room would be unusable
 * to look at in a week.
 *
 * Three conditions, all of them necessary, so that this can never destroy anything:
 *  - the file is EMPTY (not one entry in it) — a file with content is history, never touched;
 *  - it belongs to a seat of THIS project (we do not clean up after others);
 *  - nobody is alive on that seat, and it is not the caller's own.
 */
export function pruneEmptySeats({ room, agent, keep }) {
  const seats = readJson(REGISTRY, { agents: {} }).agents?.[agent]?.seats || {}
  const removed = []
  for (const path of busFiles(room)) {
    const w = writerOf(path)
    // `!== false` — only a seat we are SURE is dead may be cleaned up after.
    if (w === keep || seatBase(w) !== agent || seatState(seats[w]) !== false) continue
    try {
      if (statSync(path).size) continue
      unlinkSync(path)
      removed.push(w)
    } catch { /* someone got there first, or it is being written — leave it alone */ }
  }
  return removed
}

/**
 * Append an entry to your own file. APPEND, never a full rewrite.
 *
 * This is the most concrete gain of the extraction: on the old channel the agent wrote with
 * the `Write`/`Edit` tool, which is a FULL rewrite of a 555 KB file per message — the file
 * lands in the context, and out of two concurrent writes one is silently lost.
 */
export function send({ room, from, type = "FACT", text, re, to, quiet = false }) {
  if (!room || !from) throw new Error("send: `room` and `from` are required")
  if (!text?.trim()) throw new Error("send: empty message")
  type = normalizeType(type)
  if (!TYPES.includes(type)) throw new Error(`send: unknown type '${type}' (${TYPES.join(" | ")})`)
  if (quiet && ASKING.has(type))
    throw new Error(`send: a ${type} cannot be quiet — it owes the reader a turn. ` +
      `\`quiet\` is for a FACT or ANSWER that asks nothing (a closer, a thank-you, "nothing to do").`)
  // An addressee nobody answers to is the one failure this must not commit silently: it would
  // be a message with the room full of readers and NOT ONE of them woken — indistinguishable
  // from a quiet room. So a name that matches no participant fails here, at the writer, where
  // it can still be corrected, and the error names everyone who could have been meant.
  const addressed = parseTo(to)
  if (addressed.length) {
    const known = participants(room)
    const unknown = addressed.filter(n => !isOwner(n) && !known.includes(n))
    if (unknown.length) {
      // ⚠ AND WHERE THEY ARE, when they exist somewhere else. A name that is right but in the
      // wrong room reads exactly like a typo here, and the two need opposite corrections: one
      // is a re-spelling, the other is `sac join`. See `roomsReaching`.
      const elsewhere = roomsReaching(unknown)
      throw new Error(
        `send: nobody in "${room}" is called ${unknown.map(n => `'${n}'`).join(", ")} — ` +
        `the room has: ${known.join(", ") || "(nobody yet)"}. ` +
        (elsewhere.length
          ? `That name IS in ${elsewhere.join(", ")} — send it there, or \`sac join\` first. `
          : ``) +
        `A misspelt addressee is a message NOBODY is woken for; leave \`to\` out to address everyone.`)
    }
  }
  const path = busFile(room, from)
  ensureDir(dirname(path))
  // ⚠ ONE WRITER, ONE TIMESTAMP — the ts is this entry's IDENTITY everywhere downstream: the read
  // cursor is a per-writer high-water `ts`, `re:` threads point at a `ts`, the ledger and
  // `shouldNudge` key on it, and `ingest` refuses a `ts` it has already seen. Two entries from one
  // writer sharing a millisecond therefore cannot be told apart, and the cursor cannot sit between
  // them: whichever is second becomes permanently invisible. Measured 2026-09-12 while reviewing
  // the paging fix — 2 of 40 consecutive sends landed in the same millisecond, because the store is
  // synchronous and nothing here bumped or checked the clock. Bumping is the cheap end to fix: one
  // millisecond of drift on a burst, against a silently dropped message.
  let ts = now()
  const already = parse(path, from)
  const last = already.length ? already[already.length - 1].ts : null
  for (let bump = 1; last && ts === last; bump++) ts = now(new Date(Date.now() + bump))
  const head = `## ${ts} — ${type}${addressed.length ? ` → ${addressed.join(", ")}` : ""}${re ? ` (re: ${re})` : ""}`
  const body = escapeBodyHeaders(text.trim())
  appendFileSync(path, `${existsSync(path) && statSync(path).size ? "\n" : ""}${head}\n` +
    `${quiet ? `${QUIET_MARK}\n` : ""}${body}\n`)
  // `from` is a SEAT, so the registry entry belongs to the project behind it. `writer` keeps
  // the seat as it is: sending a message may not reshuffle who sits where.
  // The OWNER writes (a close) but is not a session: registering it would put a pseudo-seat on the
  // roster, and every broadcast would then record wake decisions against a person.
  // ⚠ AND A SEAT WRITING INTO A PAIR ROOM IT IS NOT ONE OF THE TWO OF REGISTERS NOTHING
  // (set-core B-279, measured 2026-11-29). The measured use stays: an outsider waking a stalled
  // agent with `send <pair room> … --to <seat>` worked, and refusing it would take a working tool
  // away — but the room it wrote into was added to the SENDER's rooms, and the sender's own
  // `sac wait` then died on `assertMayRead` at its first check. The entry still lands (readers
  // enumerate writer files, not the roster) and can still wake its addressee; the sender just
  // does not JOIN the room by knocking on it — it cannot read the room it cannot read.
  const outsider = !inPair(room, from)
  const { coWriters, seatSession } = outsider || isOwner(from)
    ? { coWriters: [], seatSession: null }
    : register({ agent: seatBase(from), writer: from, room })
  // Told to the WRITER, at the moment of writing: by the time the reader notices that one
  // sender is contradicting itself, the wrong instruction has already been acted on.
  //
  // ⚠ ONLY for a seat with no session (cron, a bare terminal, a non-Claude-Code client). A
  // seat that HAS one belongs to exactly one session by construction, and several live pids on
  // it are that session's own processes — the MCP server, the hook, the `sac wait` monitor.
  // Measured 2026-08-05 on the live bus: warning on those made an agent report "two writers on
  // one file" as a standing condition of the project. It was false, and a false alarm is worse
  // than none — it was reasoned from correctly, all the way to a wrong conclusion.
  const warning = coWriters.length && !seatSession
    ? `⚠ ${coWriters.length} other live process(es) write into the SAME file as \`${from}\` ` +
      `(pid ${coWriters.join(", ")}) — this name has no session id, so they share your file. ` +
      `The reader cannot tell your entries from theirs: say which thread you are, and do not ` +
      `assume an earlier entry under this name was yours.`
    : undefined
  // ── what this entry actually did, told to the writer, now ───────────────────
  // ⚠ The two failures left standing after the wake-up rule landed were both invisible at the
  // moment of writing, and both were measured rather than suspected:
  //
  //   · 2026-08-06, six live sessions: ALL FIVE entries were broadcast FACTs — including the one
  //     renaming an id that two other projects had to follow. A FACT wakes nobody, so the errand
  //     inside it waited for someone to happen to look. Every sender believed they had told the
  //     others.
  //   · The average entry on the live bus is 2168 characters and did not move when the rule did.
  //     Entries of 2701 and 3284 characters were still going out two days later, each read in
  //     full by every seat in the room.
  //
  // Neither is a thing the sender can look up afterwards, and neither is a thing to leave to good
  // intentions. So the server answers both here: who this woke, and how long it was. Reported,
  // never enforced — `send` refusing a message would be a far worse failure than a verbose one.
  const live = liveSeats(room)
  // `text` rides on this object because `wakes` reads it: a DECLARED WAIT matches on the entry's
  // words (B-276), and the receipt has to report the wake the reader-side rules would produce.
  const entry = { ts, from, type, to: addressed, re, quiet: !!quiet, text: body }
  // ⚠ THE RULE'S DECISION IS RECORDED HERE, once per entry per live seat, because this is the
  // one place it is computed for everybody at once. Doing it in `inbox` instead would re-record
  // the same entries on every read; doing it in the watcher would miss every seat that has no
  // watcher armed — which is precisely the number worth having.
  const isPair = pairArg(room)
  const woke = live.filter(s => {
    if (s === from) return false
    const quiet = seatPresence(s).quiet
    const w = wakes(entry, s, ownTimestamps(room, s), quiet, isPair, live)
    recordDecision({ room, seat: s, entry: ts, by: quiet && isForMe(addressedIn(entry, isPair), s) ? "quiet" : "rule", woke: w })
    return w
  })
  const others = live.filter(s => s !== from).length
  const notice = []
  // A name is valid for as long as the registry remembers it, and the registry remembers a seat
  // long after its window closed — 25 of them for one project, measured. Addressing one of those
  // is not an error (the entry waits in the room, and a session that comes back reads it), but it
  // is not delivery either, and the difference is invisible unless it is said out loud.
  // ⚠ THREE STATES, NOT TWO — and collapsing them sent an operator hunting for a dead process
  // while the session sat there working. Measured 2026-08-29: a send to `partner-a#d8d9bf29`
  // answered "No session is running"; its owner pid was alive the whole time, and the human
  // had the window open on screen. What was actually true is that the seat had joined NO rooms,
  // because that session never armed a watch — so `liveSeats(room)` rightly excluded it, and
  // then the notice explained it with the one cause that was false.
  //
  // The advice for the two cases has nothing in common: "arm the watch there" versus "it waits
  // until they come back". A sentence that covers both is wrong for whichever one is true, and
  // the reader cannot tell which they got.
  const dormant = addressed.filter(n => !isOwner(n) && !live.some(s => isForMe({ to: [n] }, s)))
  const knownSeats = []
  if (dormant.length) {
    const reg = readJson(REGISTRY, { agents: {} })
    for (const a of Object.values(reg.agents || {}))
      for (const [w, s] of Object.entries(a.seats || {})) knownSeats.push([w, s])
  }
  const elsewhere = dormant.filter(n =>
    knownSeats.some(([w, s]) => isForMe({ to: [n] }, w) && seatState(s) !== false))
  const gone = dormant.filter(n => !elsewhere.includes(n))
  if (elsewhere.length) {
    // ⚠ AND WHERE IT DOES LISTEN — the symmetric half of the no-room refusal, added 2026-08-29
    // after the measured false-success in `docs/room-sprawl.md`: two of three sends returned
    // success, `wakes: []`, and a notice that stopped at "has not joined" — although the
    // mechanism could tell where the addressee DID listen. The refusal names the addressee's
    // rooms; the receipt names them too now, or the seam has only moved (the reporter's own
    // hold: "whatever the refusal can name, the receipt can name too"). The rooms come from the
    // matched seats' own records and book, never from `participants` of this room — the current
    // room is exactly the one it has NOT joined, and an agent-level roster mention of it proves
    // nothing about the seat.
    const listening = new Set()
    const retired = new Set(archivedRooms())
    const sleeping = new Set()
    for (const [w, s] of knownSeats) {
      if (!elsewhere.some(n => isForMe({ to: [n] }, w)) || seatState(s) === false) continue
      for (const r of (s.rooms || [])) (retired.has(r) ? sleeping : listening).add(r)
      for (const r of (members(w) || [])) (retired.has(r) ? sleeping : listening).add(r)
    }
    listening.delete(room)
    const listens = [...listening].sort()
    const sleeps = [...sleeping].filter(r => r !== room).sort()
    notice.push(`${elsewhere.map(n => `'${n}'`).join(", ")} IS running, but has not joined ` +
      `'${room}' — so it was not woken, and this entry is not in its inbox here. The entry is in ` +
      `the room and will be read once that session joins: arm its watch with ` +
      `SET_AGENT_ROOM=${room}, or have it write to '${room}' once.` +
      (listens.length
        ? ` That seat listens in ${listens.map(r => `'${r}'`).join(", ")} — address it there, ` +
          `or re-send here once it has joined.`
        : sleeps.length
          ? ` Its only rooms are ARCHIVED (${sleeps.map(r => `'${r}'`).join(", ")}) — retired by ` +
            `decision, so no suggestion is offered. ` +
            `\`sac rooms --restore ${sleeps[0]}\` brings one back first if that is wanted.`
          : ` \`agents\` shows which rooms each seat has joined.`))
  }
  if (gone.length)
    notice.push(`No session of ${gone.map(n => `'${n}'`).join(", ")} is running. The entry ` +
      `waits in the room and is read if that session comes back — \`agents\` lists who is live now.`)
  // ⚠ A QUIET ADDRESSEE BOUGHT NO ATTENTION, and that has to be visible at the moment of
  // writing, where it can still be redirected — the same argument as the two notices around it.
  // A seat that declared itself quiet is not gone (it reads the entry) and is not asleep by
  // accident (somebody chose it), so neither of those two notices covers it.
  const quieted = live.filter(s => s !== from && isForMe({ to: addressed }, s) && seatPresence(s).quiet)
  if (addressed.length && quieted.length) {
    notice.push(`Quiet: ${quieted.map(s => {
      const p = seatPresence(s)
      return `'${s}'${p.until ? ` until ${p.until}` : ""}`
    }).join(", ")} — the entry is delivered and read, but interrupts nobody there.`)
  }
  // ⚠ A PROJECT NAME WITH SEVERAL SESSIONS BEHIND IT woke none of them for a FACT / ANSWER (see
  // `wakes`, 2026-10-28). The sender typed a name and may well believe it reached someone, so the
  // receipt names the seats it could have used instead.
  const spread = addressed.filter(n => !isOwner(n) && !n.includes("#"))
    .map(n => ({ n, seats: live.filter(s => s !== from && isForMe({ to: [n] }, s)) }))
    .filter(x => x.seats.length > 1 && !x.seats.some(s => woke.includes(s)))
  for (const { n, seats } of spread)
    notice.push(`'${n}' has ${seats.length} live sessions in '${room}', so a ${type} addressed to ` +
      `the project interrupts none of them — each reads it at its next \`inbox\`. If one of them ` +
      `has to act on it, address that seat (${seats.map(s => `'${s}'`).join(", ")}), or send a ` +
      `QUESTION / REQUEST.`)
  const ownerOnly = addressed.length && addressed.every(isOwner)
  if (quiet && others)
    notice.push(`Quiet: interrupts nobody — ${others} live seat(s) read it at their next \`inbox\`. ` +
      `Right for a closer; if the reader is waiting on this to go on, send it without \`quiet\`.`)
  else if (ownerOnly)
    notice.push(`Addressed to the owner — the person, not a session: no seat is woken. It is listed ` +
      `by \`sac owner\` until an entry in this room answers it with re: ${ts}.`)
  else if (!woke.length && others && !spread.length)
    notice.push(`This wakes NOBODY — ${others} live seat(s) will read it when they next look. ` +
      `That is right for a fact nobody must act on. If someone has to DO something because of ` +
      `this, it needs \`to\` (one seat), or the QUESTION / REQUEST type.`)
  if (body.length > LONG_CHARS)
    notice.push(`${body.length} characters — every seat in the room reads all of it. The decision ` +
      `and what it changes for someone else is the message; the reasoning and the code are in the ` +
      `files, and they can read those.`)
  // ⚠ SAID TO THE OUTSIDER TOO (B-279): a knock on a pair room is delivered and may wake its
  // addressee, but the sender gains nothing else — no membership, no watch, no way to read the
  // answer. Left unsaid, the natural next step is `sac wait` on a room that kills it.
  if (outsider)
    notice.push(`'${room}' is a channel between two seats and you are not one of them: the entry ` +
      `is delivered${woke.length ? " and woke its addressee" : ""}, but the room is NOT added to ` +
      `your rooms — you cannot read it (their answer cannot reach you here) and your watch will ` +
      `not look at it. Take the answer where you CAN be read: your own room, or a DM.`)

  // `re` rides back too: a reply whose reference was silently dropped is a reply that wakes
  // nobody by the `re:` rule, and the writer could not tell from this result that it had been.
  return { ts, room, from, type, to: addressed, ...(re ? { re } : {}), ...(quiet && { quiet: true }), path, wakes: woke,
           ...(notice.length && { notice }), ...(warning && { warning }) }
}

/**
 * Who can be addressed in this room — every writer file's seat, every seat of every agent
 * registered here, and the project names behind them.
 *
 * A remote seat carries its machine (`consumer-a@mac-mini#3f9c`); the bare project name is listed
 * too, because "I am talking to consumer-a" is a statement about the project, not about which of
 * its machines happens to hold the open window.
 */
/** The seats in a room that are not known to be gone — who an entry can still reach today. */
/**
 * The seats that could be woken by an entry in THIS room — per seat, never per project.
 *
 * ⚠ The room is read off the seat, not off the agent. The agent-level `rooms` list is a union
 * across all of that project's sessions, so testing it and then emitting every seat reports a
 * project's whole roster in every room it has ever joined. See `touchSeat` for the measurement.
 *
 * ⚠ A seat recorded before this rule existed carries no `rooms` and is therefore absent until it
 * next checks in. That is deliberate: the alternative — falling back to the agent's list — keeps
 * the defect alive for exactly the stale records that caused it. A live session re-registers on
 * SessionStart and on every `send`, so it reappears within one turn; one that never does was not
 * going to be woken anyway.
 */
export function liveSeats(room) {
  const pp = projectPairOf(room)
  if (pp) return projectRoomSeats(room, pp).filter(([, s]) => seatState(s) !== false).map(([w]) => w)
  const reg = readJsonShared(REGISTRY, { agents: {} })
  const out = []
  for (const a of Object.values(reg.agents)) {
    for (const [w, s] of Object.entries(a.seats || {})) {
      if (!(s.rooms || []).includes(room)) continue
      if (seatState(s) !== false) out.push(w)
    }
  }
  return out
}

/**
 * The seats of a PROJECT room: every local session of either project, minus one that `part`ed it.
 * Derived, not enrolled (see `projectRoom`) — a session that opened after the room did, or that the
 * room was opened to mid-session, is in it without a join. Remote seats are left out: a DM does
 * not cross machines, so a seat over there cannot read this room.
 */
function projectRoomSeats(room, pair) {
  const reg = readJsonShared(REGISTRY, { agents: {} })
  const book = readJsonShared(MEMBERS, {})
  const out = []
  for (const project of pair) {
    for (const [w, s] of Object.entries(reg.agents[project]?.seats || {})) {
      if (s?.remote || w.includes("@")) continue
      if ((book[w]?.left || []).includes(room)) continue
      out.push([w, s])
    }
  }
  return out
}

/**
 * Forget the seats of windows that are long gone. THE REGISTRY ONLY — never a message file.
 *
 * ⚠ What this may not do is lose anything: a seat's entries are its file on disk, and that file
 * is the log. Pruning drops the *name* from the roster, so the room stops offering an addressee
 * that nothing will ever read, and `agents` stops describing a project by sessions that closed
 * days ago. Measured 2026-08-06: 32 seats in the registry, 25 of them one project's, 2 alive.
 *
 * Conservative on purpose — a seat is kept unless ALL of these hold: no live process on it, its
 * owning window is gone, and it has been silent longer than `days`. A session that is merely
 * closed for the evening is inside that window and keeps its name, its cursor and its focus.
 */
export function pruneSeats({ days = 7, keep = SEATS_KEPT_PER_AGENT, dry = false } = {}) {
  const cutoff = Date.now() - days * 86400_000
  const reg = readJson(REGISTRY, { agents: {} })
  const dropped = []
  for (const a of Object.values(reg.agents)) {
    for (const [name, s] of Object.entries(a.seats || {})) {
      const silent = (Date.parse(s.lastSeen) || 0) < cutoff
      if (seatState(s) === false && !(s.owner && alive(s.owner)) && silent) {
        delete a.seats[name]
        dropped.push({ seat: name, lastSeen: s.lastSeen ?? null })
      }
    }
    // …and then the same count cap `register` applies, so a project that has been checking in all
    // day is cut back here too. Age alone could not do it: measured 2026-08-08, this loop dropped
    // 0 of 302 seats because 193 of them were written the day before.
    const before = new Set(Object.keys(a.seats || {}))
    capDeadSeats(a.seats || {}, keep)
    for (const name of before) if (!(name in (a.seats || {}))) dropped.push({ seat: name, lastSeen: null })
  }
  if (dropped.length && !dry) writeJson(REGISTRY, reg)
  return { dropped, dry,
           kept: Object.values(reg.agents).reduce((n, a) => n + Object.keys(a.seats || {}).length, 0) }
}

/**
 * Forget WATCH CLAIMS whose process is gone.
 *
 * ⚠ Measured 2026-09-12 on the live store: 74 claim files, 70 of them naming a dead pid, the
 * oldest from 2026-08-27. Nothing ever removed one — `claimWatch` overwrites the file for a seat
 * that arms again, so a seat that never comes back keeps its claim for good, and the seats that
 * never come back are the overwhelming majority (a seat is a session id, so every restart is a new
 * one). Harmless by construction and therefore easy to leave: nothing READS a dead claim into a
 * decision, because `claimWatch` checks `alive` and `looksLikeWatch` before it signals anything.
 *
 * So this is hygiene, not a fix, and it is written to stay that way: a claim is removed ONLY when
 * its pid is gone. A live pid is never touched even if it no longer looks like a watch — that is
 * the reused-pid case, where the right move is to leave the file for `claimWatch` to judge with
 * its own two checks rather than to delete a claim on a guess from outside.
 */
export function pruneWatches({ dry = false } = {}) {
  let names
  try { names = readdirSync(WATCHES) } catch { return { dropped: [], dry, kept: 0 } }
  const dropped = []
  let kept = 0
  for (const file of names) {
    if (!file.endsWith(".json")) continue
    const rec = readJson(join(WATCHES, file), null)
    if (rec && rec.pid && alive(rec.pid)) { kept++; continue }
    if (!dry) { try { unlinkSync(join(WATCHES, file)) } catch { /* someone else got there first */ } }
    dropped.push({ seat: file.slice(0, -5), pid: rec?.pid ?? null, startedAt: rec?.startedAt ?? null })
  }
  return { dropped, dry, kept }
}

/**
 * Fold the read cursors of seats the registry has already FORGOTTEN into one record per room and
 * project, `<room>::<project>#retired`. A cursor is per SESSION (`room::seat`), and nothing ever
 * removed one — `capDeadSeats` says so in its own comment — so the file grew by every room of every
 * session that ever opened. Measured 2026-12-05: 17 MB, 16,135 keys, 13,536 of them for seats no
 * longer in the registry, re-parsed by every watch on every check (see `readJsonShared`).
 *
 * Folded, not deleted: `seedCursor` starts a new session from the FURTHEST any seat of its project
 * has read, and `lastReads` reports it. Dropping the dead seats' marks would hand the next session
 * of that project the whole history of the room as unread — a wake storm. The fold keeps the
 * per-writer maximum, and the `#retired` name matches `seedCursor`'s `<project>#` prefix and
 * `lastReads`' `projectOf`, so both answer exactly as before. It is not a seat: session ids are
 * hex, so no window is ever called that, and `inbox` never reads it.
 *
 * ⚠ ONLY A SEAT THE REGISTRY HAS DROPPED. Everything the registry drops was a confident
 * `seatState === false` (`capDeadSeats`, `pruneSeats`, `reapGhosts`); a seat it still holds —
 * live, unknown, or one of the ten closed windows it keeps — keeps its own cursor, because a live
 * seat without one would fall back to reading the room as unread. A bare project seat (no session)
 * and a remote one (`@device`) are never touched.
 */
export function pruneCursors({ dry = false } = {}) {
  const reg = readJson(REGISTRY, { agents: {} })
  const cursors = readJson(CURSORS, {})
  const before = Object.keys(cursors).length
  let folded = 0
  for (const [key, seen] of Object.entries(cursors)) {
    const i = key.indexOf("::")
    if (i < 0) continue
    const room = key.slice(0, i), seat = key.slice(i + 2)
    const base = seatBase(seat)
    if (seat === base || seat.includes("@") || seat.endsWith("#retired")) continue
    if (reg.agents?.[base]?.seats?.[seat]) continue
    const into = `${room}::${base}#retired`
    const acc = cursors[into] || (cursors[into] = {})
    for (const [w, ts] of Object.entries(seen || {})) if (!acc[w] || t(ts) > t(acc[w])) acc[w] = ts
    delete cursors[key]
    folded++
  }
  if (folded && !dry) writeJson(CURSORS, cursors)
  return { folded, before, after: Object.keys(cursors).length, dry }
}

/**
 * `pruneCursors`, at most once an hour per machine — run where a watch starts, so the file stays
 * bounded without anybody remembering `sac prune`. The stamp is touched FIRST: a second watch
 * starting in the same second skips rather than rewriting the same file behind the first.
 * Never throws: a failed hygiene pass may not cost a session its watch.
 */
const CURSORS_PRUNED = join(ROOT, "cursors.pruned")
export function maybePruneCursors({ everyMs = 3600_000 } = {}) {
  try {
    try { if (Date.now() - statSync(CURSORS_PRUNED).mtimeMs < everyMs) return null } catch { /* never ran */ }
    writeFileSync(CURSORS_PRUNED, now() + "\n")
    return pruneCursors()
  } catch { return null }
}

/**
 * Reap ghost sessions: seats that checked in but NEVER WROTE — `lastWrote` is null or missing —
 * and whose process is gone (`seatState === false`). Measured 2026-08-30: 35 ghosts in 24 hours
 * across three projects. They are harmless individually but inflate `agents` output and slow
 * down every roster query.
 *
 * `pruneSeats` does not catch these because its cutoff is 7 days and most ghosts are from today —
 * they die within seconds but leave a registry entry. This is the tighter rule: a seat that never
 * wrote has no cursor, no file, no focus — nothing to preserve — so the only condition is death.
 */
export function reapGhosts({ dry = false } = {}) {
  const reg = readJson(REGISTRY, { agents: {} })
  const reaped = []
  for (const a of Object.values(reg.agents)) {
    for (const [name, s] of Object.entries(a.seats || {})) {
      if (seatState(s) === false && !s.lastWrote) {
        if (!dry) delete a.seats[name]
        reaped.push({ seat: name, lastSeen: s.lastSeen ?? null })
      }
    }
  }
  // An agent entry with zero seats is unreachable — no session can be woken, and the room list
  // is a phantom: it inflates the Fleet wires view with connections nobody is listening on.
  // Swept here because the reap is what creates the empties.
  const swept = []
  for (const [name, a] of Object.entries(reg.agents)) {
    if (!Object.keys(a.seats || {}).length) {
      if (!dry) delete reg.agents[name]
      swept.push(name)
    }
  }
  if ((reaped.length || swept.length) && !dry) writeJson(REGISTRY, reg)
  return { reaped, swept, dry,
           kept: Object.values(reg.agents).reduce((n, a) => n + Object.keys(a.seats || {}).length, 0) }
}

/**
 * Every seat that is IN this room, whatever state it is in — membership read off the SEAT, never
 * off the agent, exactly as in `liveSeats`.
 *
 * This is `liveSeats` for a SCREEN: it keeps the ones known to be gone, because "closed" is
 * information an operator needs, while `liveSeats` answers "who could an entry reach today" and
 * must not offer them. A seat that has written into the room counts as in it — its file is the
 * proof, and it predates the per-seat room list.
 *
 * ⚠ It is deliberately NOT `participants`, which answers a different question — who may be
 * ADDRESSED — and includes project names and every seat of every project registered in the room.
 * Reported from `consumer-a` 2026-08-12: `sac rooms` listed all 14 seats of a project under a room
 * `liveSeats` correctly said held one, and it erred towards the reassuring answer: the screen
 * showed fourteen people in a room where there was one.
 */
export function roomSeats(room) {
  const names = new Set()
  const pp = projectPairOf(room)
  if (pp) for (const [w] of projectRoomSeats(room, pp)) names.add(w)
  for (const p of busFiles(room)) names.add(writerOf(p))
  const reg = readJson(REGISTRY, { agents: {} })
  for (const a of Object.values(reg.agents)) {
    for (const [w, s] of Object.entries(a.seats || {})) if ((s.rooms || []).includes(room)) names.add(w)
  }
  return [...names].sort()
}

export function participants(room) {
  const names = new Set()
  // A project room's two projects are addressable in it whatever their sessions are doing.
  const pp = projectPairOf(room)
  if (pp) for (const p of pp) names.add(p)
  if (pp) for (const [w] of projectRoomSeats(room, pp)) { names.add(w); names.add(seatBase(w)) }
  for (const p of busFiles(room)) { const w = writerOf(p); names.add(w); names.add(seatBase(w)) }
  const reg = readJson(REGISTRY, { agents: {} })
  for (const a of Object.values(reg.agents)) {
    if (!(a.rooms || []).includes(room)) continue
    names.add(a.agent)
    for (const s of Object.keys(a.seats || {})) { names.add(s); names.add(seatBase(s)) }
  }
  // ⚠ AND THE SEAT-LEVEL MEMBERSHIP, which the agent-level list above does not carry — 2026-08-19.
  // `joinRoom` / `inviteToRoom` write the SEAT's record (that is the whole point: membership is per
  // session, so a fourth session can live somewhere its siblings do not). A room nobody's PROJECT
  // is registered in — a room of two, above all — therefore had no participants at all, and `send`
  // refused every addressee in it: "nobody in this room is called…", about the seat that opened it.
  for (const a of Object.values(reg.agents)) {
    for (const [seat, rec] of Object.entries(a.seats || {})) {
      if (!(rec?.rooms || []).includes(room)) continue
      names.add(seat); names.add(seatBase(seat)); names.add(a.agent)
    }
  }
  for (const n of [...names]) names.add(n.split("@")[0])
  return [...names].sort()
}

/**
 * WHERE CAN I REACH THESE NAMES — every known room in which one of them is a participant.
 *
 * ⚠ Measured 2026-08-19: `set-core` was given a seat name (`set-agent-comm#dbdc29f3`) and told to
 * write to it. Nothing on the bus answered "which room is that seat in", so the session went
 * hunting through rooms — the one question a person had already answered by naming the seat. Every
 * refusal that mentions an addressee now says where that addressee actually is, because the store
 * knows and the sender does not.
 *
 * Archived rooms are absent by construction: `rooms()` skips dot-prefixed directories, so a
 * retired room is never offered as a place to write.
 */
export function roomsReaching(to) {
  return reachingRooms(to, { archived: false })
}

/**
 * The ARCHIVED rooms an addressee still listens in — the complement of `roomsReaching`, and
 * just as deliberate about the split. Found by the second-seat verification of step 5
 * (2026-08-29): the suggestion list offered rooms the archive had retired hours earlier, and
 * the refusal's `--create` hint then offered to mint a fresh, empty room over the retired
 * name. An archived room is not a place a send can go, so it is not a suggestion; but if it
 * is the ONLY place the addressee listens, the notice has to say so — with `--restore` as the
 * offered repair, never `--create`.
 */
export function archivedRoomsReaching(to) {
  return reachingRooms(to, { archived: true })
}

function reachingRooms(to, { archived = false }) {
  const want = parseTo(to)
  if (!want.length) return []
  const retired = new Set(archivedRooms())
  const known = knownRooms().filter(r => retired.has(r) === archived)
  const hit = known.filter(r => participants(r).some(p => want.includes(p)))
  // ⚠ AND THE SEAT'S OWN BOOK — added 2026-08-29, the discovery half of the false-success
  // defect in `docs/room-sprawl.md`: a room created and joined but NEVER WRITTEN TO has no
  // writer file, and at that exact moment discovery matters most, because a room is created
  // before it is used, always. `members.json` is the membership record the reporter named —
  // it is why the mechanism "had the answer both times" and the suggestion did not. Kept OUT
  // of `participants` on purpose: that function answers "who may be addressed" and already
  // reads two sources; the repo's own note in `docs/not-built-yet.md` §7 says a fourth would
  // be one too many. Rooms the seat has LEFT are not re-offered: `partRoom` removes them from
  // this list, and a person's decision outranks a suggestion.
  const membersBook = readJson(MEMBERS, {})
  for (const n of want) {
    for (const [seat, rec] of Object.entries(membersBook)) {
      if (!addressForms(seat).has(n)) continue
      for (const r of (Array.isArray(rec?.rooms) ? rec.rooms : [])) {
        if (retired.has(r) === archived && !hit.includes(r)) hit.push(r)
      }
    }
  }
  return hit.sort()
}

/**
 * WHICH ROOM DOES THIS ENTRY GO INTO — the one rule, so the CLI and the MCP face cannot answer it
 * differently. (`bin/sac.mjs` and `src/tools.mjs` are two faces on one core precisely so that a
 * question like this has one answer; resolving it inside either of them would be the drift the
 * layout exists to prevent.)
 *
 * ⚠ A NAMED SEAT IS AN ADDRESS, NOT A RIDDLE — 2026-08-19. An addressee reachable in exactly ONE
 * of my rooms does not make the room ambiguous: that room is the only place the entry could reach
 * them at all, so choosing it is the single possibility rather than a guess. This used to refuse
 * with the answer already computed, in a message ending "did you mean that one?" — a whole turn
 * spent saying yes. Measured before that: 11 of 18 failed tool calls in eight days were this one
 * refusal, repeated, by callers who had already been given the room list.
 *
 * What is still refused, because the caller genuinely has to decide or to act:
 *   · the addressee is in SEVERAL of my rooms → the audience differs, so it is theirs to pick;
 *   · the addressee is in NONE of them → the refusal names the room that seat IS in. `send` may
 *     not enroll its own writer (that is what makes a room usable as a door), so the answer is a
 *     `join`, not a retry.
 *
 * @returns { room, inferred } — `inferred` is true when it was derived from `to`, which the
 *   caller must report: everyone in that room can read the entry.
 */
export function resolveRoom({ room, to, configured = [], from = null }) {
  if (room) return { room, inferred: false }
  // The owner is in every room of this machine, so naming them says nothing about WHICH room.
  const want = parseTo(to).filter(n => !isOwner(n))
  const mine = configured.filter(Boolean)
  const reaching = want.length ? mine.filter(r => participants(r).some(p => want.includes(p))) : []
  // ⚠ ONE PROJECT ADDRESSED FROM ANOTHER → THEIR ROOM (`projectRoom`, 2026-11-07). The relation's
  // own room wins over any shared mixed room — that is how the traffic leaves the 60-seat room it
  // was measured in — and where no room reaches the addressee at all, the relation's room is
  // OPENED instead of refusing: the umbrella had to hand-open a seat DM to reach one block, and
  // the platform it meant to include could not read it. Local projects only; a seat name keeps
  // its address inside the room, so it still reaches exactly that one session.
  //
  // ⚠ CHECKED FIRST, BEFORE "one room reaches it" (2026-11-08). The first cut only opened the
  // relation's room where NO room reached the addressee, so a mixed room that happened to reach it
  // still took the entry — every seat in it reading an errand between two projects — and two such
  // rooms made `send --to <block>` a refusal ("room is required … in <room-1> and <room-2>"),
  // measured on a live seat the evening the family left the big room. A room given
  // explicitly is still used as given; this only decides where an UNNAMED room goes.
  const target = want.length === 1 ? projectOf(want[0]) : null
  if (target && from && !isOwner(from) && !String(from).includes("@") &&
      projectOf(from) !== target && isLocalProject(target)) {
    const room = projectRoom(projectOf(from), target)
    // …unless the one SEAT named has parted the relation's room: an entry there would wake nothing,
    // so the old rules below pick the room it can still be reached in (or say why there is none).
    // …and a room of two the sender opened with that very seat is a choice somebody made, so with
    // one in reach the old rules decide (and ask, if there is more than one candidate).
    const seatDm = want[0].includes("#") && reaching.some(r => pairArg(r) === true)
    if (!seatDm && !(want[0].includes("#") && leftRooms(want[0]).includes(room))) {
      const opened = openProjectRoom(from, target)
      return { room: opened.room, inferred: true, ...(opened.created ? { opened: true } : {}) }
    }
  }
  if (reaching.length === 1) return { room: reaching[0], inferred: true }
  const named = want.join(", ")
  if (reaching.length > 1) throw new Error(
    `You are in several rooms (${mine.join(", ")}), so \`room\` is required — ` +
    `\`${named}\` is in ${reaching.join(" and ")}, so this one cannot be guessed for you.`)
  if (want.length) {
    const elsewhere = roomsReaching(want)
    // ⚠ ONE SEAT GETS THE ROOM OF TWO OFFERED NEXT TO THE JOIN — reported 2026-10-22 by
    // a consumer project's session: the only rooms reaching the seat were relay rooms and a room of
    // somebody else's work, and the one suggestion was to join one of them. `sac dm` needs no
    // shared room, and for a single window it is usually the audience that was meant.
    const seat = want.length === 1 && want[0].includes("#") ? want[0] : null
    throw new Error(
      `\`${named}\` is in no room you are in` +
      (elsewhere.length
        ? ` — that name is in ${elsewhere.join(", ")}. Join one first (\`sac join ${elsewhere[0]}\`), ` +
          `then send there` +
          (seat ? ` — or, for just the two of you, open a room of two: \`sac dm ${seat}\`.` : `.`)
        : `, and no room on this machine has it. \`agents\` lists who is reachable.`) +
      (mine.length ? ` You are in: ${mine.join(", ")}.` : ``))
  }
  if (mine.length > 1) throw new Error(
    `You are in several rooms (${mine.join(", ")}), so \`room\` is required — ` +
    `pick the one this message belongs to.`)
  throw new Error(`No room given and no default. Existing rooms: ${rooms().join(", ") || "(none)"}`)
}

/**
 * Write an entry that arrived FROM ANOTHER MACHINE into the local room (see bridge.mjs).
 *
 * Once it is in the writer's file, nothing downstream can tell it apart from a local one:
 * `inbox`, the cursor, the Stop hook, `sac wait` all treat it the same. That is deliberate —
 * the network is a delivery detail, not a second kind of message.
 *
 * Idempotent on `(writer, ts)`, and that is what makes the whole remote leg safe: the bridge
 * may re-upload freely after a relay restart, because a duplicate is dropped here. The reverse
 * — being clever about not re-sending — would trade harmless duplicates for silent gaps.
 *
 * @returns true if it was new
 */
export function ingest({ room, writer, ts, type = "FACT", re, text, to, quiet = false }) {
  if (!room || !writer || !ts) throw new Error("ingest: `room`, `writer` and `ts` are required")
  if (!text?.trim()) throw new Error("ingest: empty message")
  assertSafeWriter(writer)
  assertSafeTs(ts)
  // The type is written into the header too, and an unknown one would make the entry
  // unparseable for every reader — including the sender's next `history`.
  type = normalizeType(type)
  if (!TYPES.includes(type)) throw new Error(`ingest: unknown type '${String(type).slice(0, 40)}'`)
  const path = busFile(room, writer)
  if (parse(path, writer).some(e => e.ts === ts)) return false
  ensureDir(dirname(path))
  // The addressee crosses the wire as written and is NOT validated here: the sender's room
  // membership is the sender's machine's business, and dropping an entry we cannot resolve
  // would turn an unknown name into a lost message.
  const addressed = parseTo(to)
  const head = `## ${ts} — ${normalizeType(type)}${addressed.length ? ` → ${addressed.join(", ")}` : ""}` +
    `${re ? ` (re: ${re})` : ""}`
  // Escaped on the RECEIVING side too, not merely trusted from the sender: the other machine may
  // be running an older build, or may not be a friend at all. What crosses the wire is normalised
  // where it lands (see `assertSafeTs`, which exists for the same reason and the same attacker).
  // `quiet` from another machine is honoured on a FACT / ANSWER only — see `QUIET_MARK`.
  const mark = quiet === true && !ASKING.has(normalizeType(type)) ? `${QUIET_MARK}\n` : ""
  appendFileSync(path, `${existsSync(path) && statSync(path).size ? "\n" : ""}${head}\n${mark}${escapeBodyHeaders(text.trim())}\n`)
  noteRemote(writer, room)
  return true
}

/**
 * A remote participant in the registry, so `agents` can answer "who can I talk to" for them too.
 *
 * ⚠ No pid and no session: `lastSeen` is when the entry REACHED US, not the sender's clock —
 * clocks differ between machines, and this project has already paid once for a timestamp that
 * was not measured. Its liveness is therefore always "we don't know" or "silent for long",
 * never a confident `true`, which is the honest answer for a machine we cannot see.
 */
function noteRemote(writer, room) {
  const agent = seatBase(writer)
  const reg = readJson(REGISTRY, { agents: {} })
  const prev = reg.agents[agent] || {}
  const seats = { ...(prev.seats || {}) }
  seats[writer] = { ...(seats[writer] || {}), session: null, writers: {}, remote: true,
    rooms: [...new Set([...(seats[writer]?.rooms || []), room])],
    firstSeen: seats[writer]?.firstSeen || now(), lastSeen: now() }
  capDeadSeats(seats)
  reg.agents[agent] = {
    ...prev, agent, remote: true, host: agent.split("@")[1] || null,
    rooms: [...new Set([...(prev.rooms || []), room])],
    seats, firstSeen: prev.firstSeen || now(), lastSeen: now(),
  }
  writeJson(REGISTRY, reg)
}

/** The entries of one file, newest at the bottom (as they stand in the file). */
function parse(path, agent) {
  let raw
  try { raw = readFileSync(path, "utf8") } catch { return [] }
  const out = []
  let cur = null
  for (const line of raw.split("\n")) {
    const m = line.match(ENTRY_HEADER)
    if (m) {
      if (cur) out.push(cur)
      cur = { ts: m[1], type: normalizeType(m[2].trim()), to: parseTo(m[3]),
              re: m[4]?.trim() || null, from: agent, lines: [] }
    } else if (cur) cur.lines.push(line)
  }
  if (cur) out.push(cur)
  // ⚠ A DOUBLED ENTRY IS DROPPED HERE, at READ time, and that is the only place it can be.
  // `ingest` already refuses a ts it can see in the file — but check-then-append is not atomic
  // ACROSS PROCESSES, and several of them ingest the same room: the bridge loop inside `sac wait`,
  // the MCP server's `pullReport`, and the pull that rides on every `send` and `sync`. Two of them
  // parsing before either appends both see a clean file and both write. Measured 2026-09-12, on
  // the first entry a newly joined remote seat ever sent: two identical headers at the same
  // millisecond, in an append-only file that "one file, one writer" says cannot hold one.
  //
  // A lock is not the answer — see the top of this file: a dead session's lock stays stuck
  // forever, and these are exactly the processes that get killed. Dropping at read time needs no
  // coordination between them, is idempotent, and HEALS the files that already carry a double:
  // an append-only log is never rewritten, so a duplicate already on disk has no other cure.
  //
  // The key is the WHOLE entry, never the timestamp alone. Two DIFFERENT entries can share a
  // millisecond — the store is synchronous and a seat can send twice inside one — and dropping
  // one of those would be precisely the lost message this file exists to prevent.
  //
  // Two passes, because the cheap one answers for almost every file: a repeated TIMESTAMP is the
  // only way a duplicate can exist, so a file where none repeats — nearly every file, nearly
  // always — is returned untouched without a single key being built. `parse` runs once per writer
  // file on every `inbox`, `wakes` and `history` call, and the busiest measured room holds 232
  // entries; keying all of them on their full text would put hundreds of kilobytes of string
  // building on a hot path, every call, to find nothing.
  const entries = out.map(e => {
    const text = e.lines.join("\n").trim()
    // The closer line (see `QUIET_MARK`) is lifted out of the text into a field — on a QUESTION
    // or REQUEST it is stripped and ignored, never honoured.
    if (!text.startsWith(QUIET_MARK)) return { ...e, text, lines: undefined }
    const rest = text.slice(QUIET_MARK.length).trim()
    return { ...e, text: rest, ...(!ASKING.has(e.type) && { quiet: true }), lines: undefined }
  })
  if (new Set(entries.map(e => e.ts)).size === entries.length) return entries
  const seen = new Set()
  return entries
    .filter(e => {
      const key = `${e.ts}\u0000${e.type}\u0000${e.to.join(",")}\u0000${e.re || ""}\u0000${e.text}`
      return seen.has(key) ? false : (seen.add(key), true)
    })
}

/**
 * How far back a newly born seat still counts entries as UNREAD MAIL rather than history.
 *
 * ⚠ Measured 2026-08-04, 23:09, and it cost the very message this whole thing was built for.
 * A session sent a detailed REQUEST at 22:38; the other side was resumed half an hour later,
 * and the resume gave it a new session id, hence a new seat. The seeding rule then said "a
 * sibling's earlier entries are history" — and marked the 22:38 request READ before anyone
 * had seen it. The room was quiet, the cursor was correct, the request was gone.
 *
 * The rule was right in intent and wrong at the edge: what someone wrote HALF AN HOUR ago is
 * a live conversation, not history. Half an hour is a plausible gap between "I asked you" and
 * "you restarted"; an hour is a safe margin over it. What is older than that is what `history`
 * is for.
 */
const SEED_FRESH_MS = 60 * 60_000

/**
 * The read cursor of a NEWLY BORN seat. Called by `register` — at that point we know the room,
 * which `claimSeat` does not.
 *
 * The question it answers: how far has THE PROJECT already read this writer? Not "what does
 * one seat's cursor say" — a session-id name means every restart creates a new seat, so the
 * project's reading is spread across all of its past seats. We take the furthest of them.
 *
 *  - from a STRANGER: exactly that maximum. What the project has read is not unread for the
 *    session that just joined, and what nobody read stays unread.
 *  - from a SIBLING: the same maximum, but never further back than `SEED_FRESH_MS` — this is
 *    what keeps a 400-entry room from landing in a new session's inbox, while a request from
 *    half an hour ago still gets delivered.
 */
function seedCursor(room, writer) {
  const base = seatBase(writer)
  if (!room || writer === base) return
  const cursors = readJson(CURSORS, {})
  const key = `${room}::${writer}`
  if (cursors[key]) return                           // an existing seat keeps its own cursor
  const prefix = `${room}::${base}`
  const mine = Object.entries(cursors)
    .filter(([k]) => k === prefix || k.startsWith(`${prefix}#`))
    .map(([, v]) => v)

  const seen = {}
  const furthest = w => mine.reduce((best, c) => (c[w] && t(c[w]) > t(best) ? c[w] : best), null)
  for (const path of busFiles(room)) {
    const w = writerOf(path)
    if (w === writer) continue
    const read = furthest(w)
    if (seatBase(w) !== base) { if (read) seen[w] = read; continue }
    // A sibling: at most an hour of its past counts as unread — see SEED_FRESH_MS.
    const floor = now(new Date(Date.now() - SEED_FRESH_MS))
    seen[w] = !read || t(read) < t(floor) ? floor : read
  }
  cursors[key] = seen
  writeJson(CURSORS, cursors)
}

/**
 * New entries FROM OTHERS. Skips your own file — we do not read ourselves back.
 * With `advance: true` the cursor moves forward (marks them read).
 *
 * `agent` here is a SEAT: another session of the same project is "someone else", so its
 * messages are delivered, and every seat has its own cursor. Before seats, both were false:
 * the sibling's file counted as "my own file" and the shared cursor meant whichever session
 * read first marked the message read for the other one too.
 *
 * ADDRESSING CHANGES NOTHING ABOUT DELIVERY. Every entry is returned, including one addressed
 * to someone else — `forMe: false` marks it, and the room stays readable to everyone in it,
 * which is the point of a room. What the addressee decides is who gets WOKEN (`sac wait`, the
 * Stop hook); reading is never the thing we restrict, because a reader who cannot see what the
 * others agreed on is how two sessions end up doing the same work twice.
 */
/**
 * A long entry that is NOT entitled to interrupt you, shortened to its opening.
 *
 * ⚠ What is never clipped: anything with `wakes: true`. Reading half of a question you have to
 * answer is worse than reading all of one you do not — so the cut falls only where the entry was
 * already "read it if it is useful to you", which is what a broadcast FACT is by construction.
 *
 * It cuts at a paragraph or sentence boundary when one is near the limit, because a line severed
 * mid-clause reads as data loss rather than as a summary, and it says how much is missing and
 * where to get it. `history` returns every entry whole and is one call away.
 */
function clip(e) {
  if (e.wakes || !INBOX_CHARS || e.text.length <= INBOX_CHARS) return e
  const cut = e.text.slice(0, INBOX_CHARS)
  const at = Math.max(cut.lastIndexOf("\n\n"), cut.lastIndexOf(". "))
  const head = (at > INBOX_CHARS * 0.6 ? cut.slice(0, at + 1) : cut).trimEnd()
  return { ...e, clipped: e.text.length,
           text: `${head}\n\n… +${e.text.length - head.length} characters — \`history\` for the whole entry` }
}

/**
 * `respectQuiet` — ⚠ THE TWO WAKE-UP PATHS DO NOT COST THE SAME, and `quiet` belongs to only one
 * of them. Caught 2026-08-11 by `set-agent-comm#f7195843` reading this code, hours after it was
 * written:
 *
 *   · `sac wait` starts a turn WHILE THE AGENT IS WORKING. That is the interruption a person
 *     asks to stop, and it is what `quiet` is for.
 *   · the Stop hook runs only where the turn was ending anyway. It cannot interrupt anything —
 *     and it is the last safety net before a session goes away.
 *
 * Applying quiet to both meant a silent seat could stop with an unread REQUEST addressed to it,
 * and if that session never came back, "not right now" quietly became "never" — permanently, for
 * a `quiet` with no expiry. So the Stop hook passes `respectQuiet: false`: it is the one reader
 * that still sees what the seat owes an answer to.
 */
export function inbox({ room, agent, advance = true, limit = 20, respectQuiet = true }) {
  assertMayRead(room, agent)
  const isPair = pairArg(room)
  // Only an advancing read writes the cursors back, so only it needs a private copy.
  const cursors = advance ? readJson(CURSORS, {}) : readJsonShared(CURSORS, {})
  const key = `${room}::${agent}`
  const base = seatBase(agent)
  // Read ONCE for the whole call: `wakes` needs to know what this seat asked, and re-reading
  // its own file per entry would turn a linear pass into a quadratic one on a busy room. The
  // same argument applies to the seat's declared presence, so it is read here and passed down.
  const own = parse(busFile(room, agent), agent)
  const mine = new Set(own.map(e => e.ts))
  /**
   * ⚠ AN ENTRY THIS SEAT HAS ALREADY ANSWERED (`re:` from its own file) IS NOT OWED ANOTHER TURN.
   * set-core's trace, 2026-11-22..28: 72 entries were delivered twice to one seat, and in 6 the
   * seat had answered between the two deliveries — straight from the preview the watch prints,
   * without an `inbox`, so the cursor stayed and the Stop hook held the turn on an entry already
   * answered. Delivery is untouched (it is still unread, `forMe`, listed); only `wakes` drops, and
   * every reader of it — the Stop hook, `sac wait`, `unreadWaking` — follows.
   */
  const answered = new Set(own.map(e => e.re).filter(Boolean))
  const quiet = respectQuiet && seatPresence(agent).quiet
  // Whether a project name still means THIS seat (see `wakes`): one registry read per call.
  const live = liveSeats(room)
  // A seat with no cursor of its own (nobody registered it) falls back to the base seat's —
  // erring towards "unread" rather than swallowing the first message.
  const seen = cursors[key] || (agent === base ? {} : { ...(cursors[`${room}::${base}`] || {}) })
  const fresh = []
  for (const path of busFiles(room)) {
    const writer = writerOf(path)
    if (writer === agent) continue
    for (const e of parse(path, writer)) {
      // By time, not by string — the same trap as with sorting.
      if (!seen[writer] || t(e.ts) > t(seen[writer]))
        fresh.push({ ...e, forMe: isForMe(addressedIn(e, isPair), agent),
                     wakes: !answered.has(e.ts) && wakes(e, agent, mine, quiet, isPair, live),
                     ...(seatBase(writer) === base && { sibling: true }) })
    }
  }
  fresh.sort(byTime)
  // ⚠ A DRAIN READS FORWARD, A GLANCE READS BACK — and the cursor may only ever move past what
  // was actually RETURNED. Measured 2026-09-12 on a busy live room: `inbox({ limit: 3 })` against 229
  // unread returned 3, reported `truncated: 226`, and advanced the cursor past all 229. Those 226
  // were marked read by nobody, and the seat two of them were addressed to never woke — the exact
  // failure this project exists to prevent, produced by ordinary paginated tool use rather than by
  // a bug in delivery. It cost one live session a whole morning of mail.
  //
  // The page has to come off the OLD end when advancing, and that is forced, not a preference: the
  // cursor is ONE high-water timestamp per writer (`seen[writer]`), so it cannot say "I read this
  // writer's newest three but not its older two hundred". Only a contiguous prefix is expressible.
  // Reading forward makes `truncated` mean "there is more, call again" and repeated calls drain
  // the room in order; every unshown entry is newer than every shown one, so nothing is buried.
  //
  // A NON-ADVANCING read keeps the newest page, because it is not draining anything — `peek`, the
  // Stop hook and the SessionStart hook want to see what just arrived, and the hook quotes
  // `messages.at(-1)` as "the last one". They pass `advance: false` and read only the counts below,
  // which have always been computed over ALL fresh entries rather than the page.
  //
  // ⚠ AND THE CUT IS TAKEN AT A TIMESTAMP, NOT AT AN INDEX. A page that ends in the MIDDLE of one
  // millisecond buries what it left there: the cursor is `>`-compared, so once `seen[writer]`
  // reaches that ts, a second entry of that writer bearing the same ts is read forever after. Found
  // in review, 2026-09-12, on the very fix above — a directly addressed REQUEST vanished with
  // `unreadWaking` dropping to 0. `send` no longer mints a colliding ts, but files written by older
  // senders and by `ingest` from another machine still can, so the reader defends itself too.
  // Pulling in the rest of the boundary millisecond is bounded and cannot livelock, which the
  // alternative — refusing to advance over it — could.
  const page = advance ? fresh.slice(0, limit) : fresh.slice(-limit)
  while (advance && page.length && page.length < fresh.length &&
         t(fresh[page.length].ts) <= t(page[page.length - 1].ts))
    page.push(fresh[page.length])
  const shown = page.map(clip)
  if (advance && page.length) {
    for (const e of page) seen[e.from] = seen[e.from] && t(seen[e.from]) > t(e.ts) ? seen[e.from] : e.ts
    cursors[key] = seen
    writeJson(CURSORS, cursors)
  }
  // Counted over ALL fresh entries, not just the page shown — the wake-up paths (`sac wait`,
  // the Stop hook) decide on these numbers, and deciding on a truncated count is how a message
  // addressed to you would fail to wake you.
  //
  // THREE counts, because they answer three different questions and the middle one used to
  // stand in for the last: `unread` is what is in the room for you to read, `unreadForMe` what
  // is not aimed past you, and `unreadWaking` what is entitled to interrupt you. Only the third
  // may ever start a turn (see `wakes`).
  return {
    room, agent,
    unread: fresh.length,
    unreadForMe: fresh.filter(e => e.forMe).length,
    unreadWaking: fresh.filter(e => e.wakes).length,
    truncated: fresh.length - shown.length,
    messages: shown,
  }
}

/**
 * EVERY ROOM THAT CAN WAKE THIS SEAT, IN ONE READ — the `inbox` that names no room.
 *
 * ⚠ Measured 2026-11-30 (a set-watchdog wake-storm finding on a consumer project's coordinator
 * seat: 10 bus wakes in 120 min, ~322k tokens). Every wake had a distinct addressed entry behind
 * it, but one turn was spent for nothing: the watch woke the seat for an entry in a seat DM, the
 * agent read only its main room (`sac inbox <room>` takes ONE room, and the agent's own loop over
 * a hand-written room list had no seat DMs in it), and six minutes later the Stop hook held the
 * turn for the same entry — one entry, two wake-ups. The same morning this project's own desk
 * called `inbox` with no room, got the one ordinary room back with `unreadWaking: 0`, and the
 * REQUEST that had started the desk sat unread in a project room. Two readers, one shape: a read
 * that names no room has to cover every room a wake can come from, or a woken turn reads the
 * wrong room and the entry is announced again.
 *
 * Each room is read with the ordinary `inbox` (the cursor, the clip and the `wakes` rule stay
 * one rule), and only rooms with something unread are reported. A room the seat may not read
 * is already kept out by `wakingRooms`.
 */
export function inboxAll({ agent, rooms, advance = true, limit = 20 }) {
  const per = []
  for (const room of rooms) {
    const r = inbox({ room, agent, advance, limit })
    if (r.unread) per.push(r)
  }
  const sum = k => per.reduce((n, r) => n + r[k], 0)
  return {
    agent,
    rooms: per.map(r => ({ room: r.room, unread: r.unread, unreadWaking: r.unreadWaking, truncated: r.truncated })),
    unread: sum("unread"),
    unreadForMe: sum("unreadForMe"),
    unreadWaking: sum("unreadWaking"),
    truncated: sum("truncated"),
    messages: per.flatMap(r => r.messages.map(m => ({ room: r.room, ...m }))).sort(byTime),
  }
}

/**
 * REWIND the cursor — the last `count` messages become unread again.
 *
 * A measured need (2026-08-03, the day it went live): an `inbox` call made for a demo
 * swallowed the only message in the room, and there was no way to bring it back. `inbox`
 * advancing is deliberate — being irreversible is not: otherwise "I have read it" and
 * "it was lost" are indistinguishable. (The entries themselves are never lost; only the
 * mark is restored.)
 */
export function unread({ room, agent, count = 1 }) {
  const cursors = readJson(CURSORS, {})
  const key = `${room}::${agent}`
  const all = []
  for (const path of busFiles(room)) {
    const writer = writerOf(path)
    if (writer !== agent) all.push(...parse(path, writer))
  }
  all.sort(byTime)
  const back = new Set(all.slice(-count))
  const seen = {}
  for (const e of all) {
    if (back.has(e)) continue
    if (!seen[e.from] || t(e.ts) > t(seen[e.from])) seen[e.from] = e.ts
  }
  // ⚠ A REWIND MAY ONLY EVER MOVE BACKWARDS. `seen` above is the high-water of everything except
  // the last `count` entries, which was the whole cursor only while `inbox` always advanced to the
  // end of the room. Since it pages (2026-09-12) a room can sit PARTIALLY drained, and writing
  // `seen` wholesale then drags the cursor FORWARD over everything between the page and the tail:
  // measured on 10 entries, `inbox({ limit: 3 })` then `unread 1` left 1 unread and silently
  // marked six read. The one command that exists so that reading is not irreversible would have
  // become the biggest swallower in the store. So each writer keeps whichever mark is EARLIER, and
  // a writer nothing was ever read from stays that way.
  const prev = cursors[key] || {}
  const rewound = {}
  for (const w of Object.keys(prev)) {
    const back = seen[w]
    rewound[w] = !back || t(back) > t(prev[w]) ? prev[w] : back
  }
  cursors[key] = rewound
  writeJson(CURSORS, cursors)
  return { room, agent, restored: Math.min(count, all.length) }
}

/**
 * Reading back — does NOT move the cursor.
 *
 * `from` may name a project (`consumer-a`) or one seat of it (`consumer-a#968f89d7`). The project name
 * returns ALL its sessions: "what did consumer-a say" is a question about the project, and
 * answering it with one session's half of the thread would be a silent half-truth.
 */
export function history({ room, from, limit = 20, agent = null }) {
  if (agent) assertMayRead(room, agent)
  const files = from
    ? busFiles(room).filter(p => writerOf(p) === from || seatBase(writerOf(p)) === from)
    : busFiles(room)
  const all = files.flatMap(p => parse(p, writerOf(p)))
  all.sort(byTime)
  return { room, total: all.length, messages: all.slice(-limit) }
}

// ── nudging ───────────────────────────────────────────────────────────────────

/**
 * "Have we already told this seat about this entry?" — true means it is NEW and worth saying.
 *
 * This is what makes a `Stop` hook safe. Claude Code's Stop hook may block the end of a turn
 * (`decision: "block"`), and there is NO `stop_hook_active` field to break the cycle: if the
 * hook blocked every time it saw an unread message, an agent that does not read it — because
 * it has no MCP tool, or is doing something else — would be stuck in a loop forever.
 *
 * So we nudge ONCE per entry. If the agent reads it, good; if it does not, it is not held
 * hostage. The message is not lost either way: it stays unread until the cursor advances.
 * A nudge is not a delivery — it never touches the cursor.
 *
 * ⚠ IT LIVES ON DISK, and that is the whole point — measured 2026-08-06 in session
 * `consumer-a#6cd8f60e`. `sac wait` kept its own ledger in a variable, so every restart of the
 * monitor process re-announced the entire backlog: the same three notifications, byte for byte,
 * 32 seconds apart, one of them reading "48 unread FOR YOU". Nineteen wake-ups in one session,
 * on a day when nobody had written a single new entry. A ledger that does not survive the
 * process that keeps it is not a ledger.
 *
 * @param via which watcher is asking. The Stop hook and the monitor keep SEPARATE ledgers: they
 *   catch different states (working / idle), and one having spoken is no reason for the other to
 *   stay silent. `stop` keeps the un-suffixed key, so ledgers written before this existed stand.
 */
export function shouldNudge({ room, agent, ts, via = "stop" }) {
  const all = readJson(NUDGES, {})
  const key = `${room}::${agent}${via === "stop" ? "" : `::${via}`}`
  if (all[key] && t(all[key]) >= t(ts)) return false
  all[key] = ts
  writeJson(NUDGES, all)
  return true
}

/**
 * True exactly ONCE per key, ever — on the same on-disk ledger the nudges use.
 *
 * For the things that are worth saying to a session once and are noise the second time. It has to
 * be on disk for the same reason `shouldNudge` does: a hook is a fresh process every time, so
 * anything remembered in memory is remembered for the length of one invocation.
 */
export function firstTime(key) {
  const all = readJson(NUDGES, {})
  if (all[key]) return false
  all[key] = now()
  writeJson(NUDGES, all)
  return true
}

// ── focus: what each seat is working on ───────────────────────────────────────

/**
 * A seat's DECLARED SCOPE, in one sentence, plus the paths it is in.
 *
 * Two jobs, and it was built for both at once:
 *
 *  1. It is what the letterbox reasons about (see `triage.mjs`). A cheap model cannot tell
 *     whether an entry concerns this agent without knowing what this agent is doing; without a
 *     focus it has only the room's history to guess from.
 *
 *  2. It REPLACES a conversation. Measured over the first two days: 46 entries in `consumer-a-atlas`
 *     carried scope-negotiation ("hatókör", "ki mit csinál", "ne ütközzünk") — agents spending
 *     turns, in a broadcast that woke everyone, to establish who was touching what. That is a
 *     lookup, not a discussion: `agents` now reports it, so the answer costs one tool call and
 *     wakes nobody.
 *
 * Kept per SEAT, not per project: two sessions of one project are exactly the pair that needs to
 * know they are in different files.
 */
const FOCUS_STALE_MS = 4 * 60 * 60_000

/**
 * ⚠ THE PHASE IS DECLARED, NEVER INFERRED — added 2026-08-17 on a measurement from `set-core`,
 * which asked for it while building a screen of every running agent (FleetView).
 *
 * They tried to READ the phase out of the session log first, and published the number: in a
 * session that spent its whole life on OpenSpec work, the obvious signal — an `/opsx:` slash
 * command in the log — matched **0 times**. Most work does not start from a slash command. A
 * guessed phase is therefore wrong exactly when the situation is unusual, and the unusual
 * situation is the only reason anybody looks at such a screen.
 *
 * So it lives here, next to `focus`, because it is the same act: a thing the agent says ABOUT
 * ITSELF. It gets the same writer, the same staleness rule, and the same fate when it ages out.
 *
 * A CLOSED, TINY VOCABULARY, and an unknown word is an ERROR rather than a pass-through. Free
 * text is what `focus.text` already is; the point of this field is that a program can branch on
 * it, and a field that admits anything is one a program must go back to guessing about.
 *
 * ⚠ THE AXIS IS WHAT AN INTERRUPTION COSTS — not what methodology anybody follows. That is what
 * makes the list reusable by a project that works differently, and it is why the field belongs in
 * THIS store at all: whether to spend somebody's turn is the question this project exists to answer.
 *
 *   explore  cheap to interrupt, and the direction is still open
 *   plan     cheap — and this is the moment when influencing it is worth anything
 *   apply    expensive: a turn spent here costs work in progress
 *   verify   expensive, and nearly done — whatever you say arrives after the fact
 *   blocked  PLEASE interrupt: it cannot proceed, and `focus.text` says on what
 *
 * A project whose stages are named differently maps onto this by asking "what would interrupting
 * me right now cost", never "which step of my methodology is this".
 *
 * ⚠ THE LIST IS CLOSED ON PURPOSE — recorded 2026-08-17 because `set-core` asked whether it was,
 * which is the right question to ask before building on it. They proposed a closed core plus a
 * free-text label beside it. Declined, on their own argument: a label only a person reads is
 * `focus.text` again, and a label that programs group by is a vocabulary that grows without
 * anybody deciding to grow it — "the bad case is when it grows quietly", in their words. The
 * escape hatch is the sentence, which every reader already shows.
 *
 * They also asked for a sixth word, `review`, for a long gate-and-code-review stretch. Declined
 * for the same reason: on the axis above it answers exactly what `verify` answers, so no reader
 * branches differently on it — and a word that changes no decision turns the list into a taxonomy
 * of how one project works. That stretch is a sentence: "gates running, 19 minutes in".
 *
 * ⚠ IT DOES NOT SURVIVE A RE-DECLARATION. Restate the sentence without `phase` and the phase is
 * GONE, not carried over. A sentence and a phase declared at different moments is precisely the
 * lie this field exists to avoid — and "we do not know" is this project's honest default
 * everywhere else (`seatState`, `silentMinutes`). One word is cheap to say again.
 *
 * ⚠ AND IT DOES NOT WAKE ANYBODY. `wakes()` reads `quiet` and nothing else; routing a turn on a
 * phase would be a delivery change with no measurement behind it. This is for readers.
 */
export const PHASES = ["explore", "plan", "apply", "verify", "blocked"]

export function setFocus({ agent, text, files, phase, waitingFor }) {
  if (!agent) throw new Error("focus: `agent` is required")
  if (phase != null && !PHASES.includes(phase)) {
    throw new Error(`focus: unknown phase '${phase}' — one of: ${PHASES.join(", ")}`)
  }
  const all = readJson(FOCUS, {})
  // `waitingFor` follows the PHASE's lifecycle rules, because it is the same kind of fact: a thing
  // the seat says about itself that a program branches on. Naming it with the sentence sets it;
  // naming it alone re-declares the standing record with just the wait (the seat that arms a long
  // `sac wait` says nothing new about its scope); an EMPTY value clears it; and a full
  // re-declaration of the sentence without it DROPS it — a sentence and a wait declared at two
  // different moments is the same lie the phase rule exists to avoid (see B-276 on `waitsFor`).
  const wait = waitingFor === undefined ? undefined : waitingFor.trim()
  // `text: undefined` is NOT a clear — the MCP face has drawn that line since the field existed
  // ("no `text` at all is a QUERY"), and the phase inherits it: naming only the phase re-declares
  // the standing sentence, which is the common case (the phase turns over, the sentence does not).
  // The timestamp moves with it, because saying "I am verifying now" IS a fresh declaration of
  // the whole thing. `text: ""` still clears, as before.
  if (text === undefined && (phase != null || wait !== undefined)) {
    const prev = all[agent]
    if (!prev) throw new Error("focus: say what you are working on first — a phase or a wait on its own declares nothing")
    const next = { ...prev, ...(phase != null && { phase }), ts: now() }
    if (wait) next.waitingFor = wait
    else if (wait === "") delete next.waitingFor
    all[agent] = next
    writeJson(FOCUS, all)
    return { agent, ...next }
  }
  if (!text?.trim()) { delete all[agent]; writeJson(FOCUS, all); return { agent, cleared: true } }
  all[agent] = {
    text: text.trim(),
    files: [...new Set((Array.isArray(files) ? files : String(files ?? "").split(","))
      .map(s => String(s).trim()).filter(Boolean))],
    ...(phase != null && { phase }),
    ...(wait && { waitingFor: wait }),
    ts: now(),
  }
  writeJson(FOCUS, all)
  return { agent, ...all[agent] }
}

/**
 * What a seat said it was doing — with `stale: true` once it is old enough to be a lie.
 * A four-hour-old focus is reported, never silently dropped: "they said X, four hours ago" is
 * usable, "we know nothing" is not, and pretending the two are the same throws away the only
 * fact we have.
 */
export function getFocus(agent) {
  const f = readJsonShared(FOCUS, {})[agent]
  if (!f) return null
  const ageMs = Date.now() - (Date.parse(f.ts) || 0)
  return { ...f, ageMinutes: Math.round(ageMs / 60000), stale: ageMs > FOCUS_STALE_MS }
}

/** Existing rooms. */
export function rooms() {
  try { return readdirSync(CHANNELS).filter(d => !d.startsWith(".")).sort() } catch { return [] }
}

// ── declared state: rooms, membership, presence ───────────────────────────────
//
// ⚠ EVERYTHING ELSE ON THIS BUS IS DERIVED, and 2026-08-10 found the edge of that. A room was
// derived from somebody writing into it, membership from `SET_AGENT_ROOM` read at session start,
// presence from a heartbeat. Derivation is why this core has no dependencies — but there is
// nowhere to put a fact that CONTRADICTS the derivation, and three of those turned up in eight
// days of live use: a session that wants to leave the conversation (indistinguishable from a
// dead one), a fourth session that belongs in a different room from its three siblings, and a
// mistyped room name that becomes a new silent room instead of an error.
//
// ⚠ THREE SMALL FILES, NOT THREE MORE KEYS IN `registry.json`. The registry is rewritten whole
// on every `register()`, and the heartbeat work already measured that as a lost-update race
// between concurrent sessions — which is why the heartbeat rate-limits to 60 s. Membership and
// presence change at moments a PERSON chose, and must not be lost to somebody else's check-in.

/**
 * Does this room exist?
 *
 * ⚠ THE CHANNEL DIRECTORY IS THE FALLBACK, and that is the whole migration: every room in every
 * existing store keeps existing, with no migration step and no dated file to write. A migration
 * that rewrote a shared file from a directory listing, triggered by whichever process happened
 * to run first, would have to be right the first time on a store we cannot see.
 */
export function roomExists(room) {
  if (!room) return false
  if (readJson(ROOMS_FILE, {})[room]) return true
  try { return statSync(join(CHANNELS, room)).isDirectory() } catch { return false }
}

/**
 * Create a room on purpose. Idempotent: an existing room keeps its original creator.
 *
 * `meta` records what KIND of room this is, and today that means one thing: `pair: [seatA, seatB]`,
 * written by `sac dm`. It is DECLARED rather than derived — counting the members would answer
 * "how many are in it right now", which is a different question from "this is a channel between
 * these two", and the second is the one every rule below needs. A room that happens to hold two
 * members is still a room.
 */
export function createRoom(room, by, meta = {}) {
  // ⚠ A CREATION MAY NOT WEAR AN ARCHIVED NAME — added 2026-08-29, from the second-seat
  // verification of step 5 (`partner-a#ff80aea6`): the refusal path offered `--create` for a
  // room the archive had retired hours before, and following two correct messages in sequence
  // would have minted a fresh, EMPTY room over a name whose real log sat in
  // `channels/.archive` — an operator decision undone by a repair hint, with nothing in
  // either message saying so. So: an ordinary archived name is REFUSED, and `--restore` is
  // the honest way back. A PAIR room is the exception, and it is the opposite move: the same
  // two seats deriving the same DM name means the conversation resumed, so the archive is
  // RESTORED — history and `pair` included — and the create proceeds. A resurrection that
  // announces itself as a restore keeps the 617 preserved entries in anyone's mental model;
  // one that looks like a creation loses them even when the files survive.
  if (archivedRooms().includes(room)) {
    const stash = readJson(join(ARCHIVE, `${room}.json`), null)
    if (!(Array.isArray(stash?.pair) && stash.pair.length === 2)) {
      throw new Error(`create: '${room}' is ARCHIVED — creating it fresh would look empty while ` +
        `its log sits in channels/.archive/${room}. Bring it back with ` +
        `\`sac rooms --restore ${room}\`, or pick another name.`)
    }
    restoreRoom(room)
  }
  const all = readJson(ROOMS_FILE, {})
  if (all[room]) return { room, created: false, ...all[room] }
  const rec = { by: by || null, at: now(), ...meta }
  all[room] = rec
  writeJson(ROOMS_FILE, all)
  ensureDir(join(CHANNELS, room))
  return { room, created: true, ...rec }
}

/**
 * ── HTTP CLIENT TOKENS ────────────────────────────────────────────────────────
 *
 * ⚠ WHY THIS EXISTS, from set-core on 2026-08-19. The HTTP transport takes its identity from the
 * URL path and asks for NOTHING ELSE, which was measured the same day: a process that was not that
 * project at all connected to `/mcp/api-service` and wrote as `api-service`. The stdio transport
 * has no such hole — identity is the cwd, unforgeable — so the daemon was the weaker door and
 * nobody had said so out loud.
 *
 * The case that makes it worth closing rather than merely documenting is theirs, and it is a good
 * one: a FRAMEWORK that launches agents writes their MCP config itself, so it can put both the
 * name AND a secret in there at the moment it creates them. The name does not have to survive a
 * `${VAR}` substitution that (measured) does not happen in a fresh window — the framework simply
 * knows it. So for framework-launched agents the daemon can be as strict as stdio; for a window a
 * person opened by hand nothing changes, and stdio stays the only unforgeable route.
 *
 * Stored, not stateless — unlike the relay's tokens (`crypto.mjs`), whose whole point is a server
 * with no disk. Here revoking ONE agent without disturbing the other thirty-nine is the feature.
 */
export function httpTokens() { return readJson(HTTP_TOKENS, {}) }

export function mintHttpToken(agent, { rotate = false } = {}) {
  if (!agent || !/^[A-Za-z0-9._-]+$/.test(agent))
    throw new Error(`http-token: '${agent}' cannot be an agent name in a URL path — [A-Za-z0-9._-] only`)
  const all = httpTokens()
  if (all[agent] && !rotate) return { agent, token: all[agent].token, created: all[agent].created, minted: false }
  all[agent] = { token: randomBytes(32).toString("hex"), created: now() }
  writeSecret(HTTP_TOKENS, all)
  return { agent, ...all[agent], minted: true, rotated: !!rotate }
}

/**
 * Does this token belong to this agent? Constant time, and the LENGTH is compared first because
 * `timingSafeEqual` throws on a mismatch — and an exception is as good a signal as a fast `false`
 * (the same note as `crypto.equal`, which is not imported here: the core stays standalone).
 */
export function httpTokenOk(agent, presented) {
  const want = httpTokens()[agent]?.token
  if (!want || !presented) return false
  const a = Buffer.from(String(want)), b = Buffer.from(String(presented))
  return a.length === b.length && timingSafeEqual(a, b)
}

export function revokeHttpToken(agent) {
  const all = httpTokens()
  if (!all[agent]) return { agent, revoked: false }
  delete all[agent]
  writeSecret(HTTP_TOKENS, all)
  return { agent, revoked: true }
}

/** The two seats a pair room belongs to, or `null` for an ordinary room. */
export function pairOf(room) {
  const rec = readJson(ROOMS_FILE, {})[room]
  return Array.isArray(rec?.pair) && rec.pair.length === 2 ? rec.pair : null
}

/** Is this seat one of the two? Compared through `addressForms`, so a project name matches too. */
export function inPair(room, seat) {
  const pair = pairOf(room)
  if (!pair) return true                                   // not a pair room: nothing to restrict
  const forms = addressForms(seat)
  return pair.some(p => forms.has(p) || addressForms(p).has(seat))
}

/**
 * ⚠ THE ONE PLACE READING IS RESTRICTED, and it is a deliberate exception to the rule stated on
 * `inbox` — "reading is never the thing we restrict, because a reader who cannot see what the
 * others agreed on is how two sessions end up doing the same work twice". That argument is
 * correctly scoped to a ROOM and was wrongly used as a default (`docs/rooms.md`, 2026-08-08); in a
 * channel of two there is no third party whose work could collide, and the whole reason to open one
 * is that the audience is wrong.
 *
 * ⚠ Asked for by set-core on 2026-08-19, with a reason no convenience argument would have carried:
 * their agents run inside CLIENT projects, where content may not leak anywhere else. Measured the
 * same day, before this existed: a third seat ran `sac history <pair room>` and read the entry in
 * full — membership bounded waking and listing, never reading.
 *
 * ⚠ AND IT IS A TOOL-LEVEL BOUNDARY, NOT A SECRET. The channel file sits on disk under the same
 * user; any process of that user can read it, and `sac admin` — the operator's own view — still
 * shows it. This stops an agent from reading a pair channel THROUGH THE BUS. It is not encryption,
 * and saying otherwise would be worse than not having it.
 */
export function assertMayRead(room, seat) {
  if (inPair(room, seat)) return
  throw new Error(
    `'${room}' is a channel between two seats and '${seat}' is not one of them. ` +
    `A pair room is the one place this bus restricts reading — open your own with \`sac dm\`.`)
}

/** Every room this store knows about — declared or merely written into. */
export function knownRooms() {
  return [...new Set([...Object.keys(readJson(ROOMS_FILE, {})), ...rooms()])].sort()
}

/**
 * ⚠ A ROOM IS RETIRED BY MOVING IT ASIDE, NEVER BY DELETING IT — added 2026-08-17, when a survey
 * of the live store found 18 rooms of which 12 had nothing reachable in them: four with zero
 * entries that this project's OWN `install.test.mjs` had created by pointing at the live store,
 * one left over from relay testing, four finished pieces of work, and three whose projects were
 * still wired to them while nobody was there.
 *
 * A room full of finished work is HISTORY, not rubbish, and this repo's first invariant is that
 * the message file is the log — `prune` has always been registry-only for exactly this reason.
 * So retiring one is a rename: `channels/<room>` becomes `channels/.archive/<room>`, and it is
 * gone from every list because `rooms()` already skips dot-prefixed directories. The decision
 * stays reversible by one command, which is what makes it safe to make at all.
 *
 * ⚠ IT REFUSES WHILE SOMEBODY IS STILL IN THERE. A live seat's room disappearing under it is the
 * one way this could lose a message rather than shelve one, and "nobody has written for days" is
 * not the same claim as "nobody is there" — `liveSeats` is the rule the rest of the bus reads,
 * so it is the rule here. `--force` exists because an operator may know better; the default may not.
 *
 * ⚠ THE PROJECT IT IS WIRED TO NO LONGER MATTERS — amended 2026-08-29. This block used to say
 * the SessionStart hook re-opens whatever `SET_AGENT_ROOM` names, so archiving a wired room
 * bought nothing until the settings changed too. That was true, and it made retiring a room a
 * two-lane race against ten settings files. `register` now skips an archived room (the
 * environment may add, never restore — the `part` rule at room level) and the hook skips it
 * before creating so much as a directory, saying so in its session note. The archive sticks;
 * `restoreRoom` is the only way back.
 */
const ARCHIVE = join(CHANNELS, ".archive")

/** The room name reaches the file system, so it gets the same treatment as a writer name. */
function assertSafeRoom(room) {
  const r = String(room ?? "")
  const bad = !r || r.length > 200 || r.startsWith(".") || /[\\/\x00-\x1f]/.test(r)
  if (!bad && dirname(join(CHANNELS, r)) === CHANNELS) return
  throw new Error(`unsafe room name '${r.slice(0, 80)}' — it would not stay inside the store`)
}

export function archivedRooms() {
  // Directories only: a pair room's stash (`<room>.json`, see `archiveRoom`) rides in the same
  // directory, and a stash is not an archived room.
  try {
    return readdirSync(ARCHIVE, { withFileTypes: true })
      .filter(d => d.isDirectory() && !d.name.startsWith(".")).map(d => d.name).sort()
  } catch { return [] }
}

export function archiveRoom(room, { force = false } = {}) {
  assertSafeRoom(room)
  if (!roomExists(room)) throw new Error(`archive: there is no room called '${room}'`)
  const live = liveSeats(room)
  if (live.length && !force) {
    throw new Error(`archive: '${room}' still has ${live.length} reachable seat` +
      `${live.length > 1 ? "s" : ""} in it (${live.join(", ")}) — they would lose the room under ` +
      `them. Use --force if that is what you mean.`)
  }
  ensureDir(ARCHIVE)
  const from = channelDir(room)
  const to = join(ARCHIVE, room)
  if (existsSync(to)) throw new Error(`archive: '${room}' is already archived — restore it first`)
  let entries = 0
  if (existsSync(from)) {
    for (const path of busFiles(room)) {
      entries += (readFileSync(path, "utf8").match(/^## /gm) || []).length
    }
    renameSync(from, to)
  }
  const all = readJson(ROOMS_FILE, {})
  const rec = all[room]
  const declared = !!rec
  delete all[room]
  writeJson(ROOMS_FILE, all)
  // The read cursors go with it: they are keyed `<room>::<seat>` and mean nothing once the room
  // is off the list. They are restored from the files themselves if the room ever comes back.
  const cursors = readJson(CURSORS, {})
  let dropped = 0
  for (const key of Object.keys(cursors)) {
    if (key === `${room}::` || key.startsWith(`${room}::`)) { delete cursors[key]; dropped++ }
  }
  writeJson(CURSORS, cursors)
  // A PAIR ROOM'S `pair` IS DECLARED STATE THAT LIVES ONLY HERE, so deleting the rooms.json
  // entry would forget what kind of room this was — and a restore would bring back an ordinary
  // room wearing a DM's name, with neither the wake-every-entry rule nor the read restriction.
  // Added 2026-08-29 with the auto-retire of dead pair rooms below, which makes that restore
  // path a matter of time rather than a rare operator whim. The stash rides beside the room in
  // the archive dir and is consumed by `restoreRoom`.
  let pair = null
  if (Array.isArray(rec?.pair) && rec.pair.length === 2) {
    writeJson(join(ARCHIVE, `${room}.json`), { pair: rec.pair, archivedAt: now() })
    pair = rec.pair
  }
  return { room, archived: true, entries, declared, cursorsDropped: dropped, at: to, ...(pair ? { pair } : {}) }
}

export function restoreRoom(room) {
  assertSafeRoom(room)
  const from = join(ARCHIVE, room)
  if (!existsSync(from)) throw new Error(`restore: '${room}' is not in the archive`)
  if (existsSync(channelDir(room))) throw new Error(`restore: a live room called '${room}' already exists`)
  renameSync(from, channelDir(room))
  // Declared again, because it exists again on purpose. The original creator is not recoverable —
  // saying so beats inventing one. The pair IS recoverable: it rode out the archive beside the
  // room (see `archiveRoom`), and without it a restored DM would silently be no DM at all.
  const stashPath = join(ARCHIVE, `${room}.json`)
  const stash = readJson(stashPath, null)
  const pair = Array.isArray(stash?.pair) && stash.pair.length === 2 ? stash.pair : null
  const all = readJson(ROOMS_FILE, {})
  all[room] = { by: null, at: now(), restored: true, ...(pair ? { pair } : {}) }
  writeJson(ROOMS_FILE, all)
  if (stash) { try { unlinkSync(stashPath) } catch { /* already gone — the stash did its job */ } }
  return { room, restored: true, ...(pair ? { pair } : {}) }
}

/**
 * A DM IS RETIRED AUTOMATICALLY ONCE NEITHER SIDE IS REACHABLE — added 2026-08-29, from the
 * sprawl measured in `docs/room-sprawl.md`: a pair room's name is derived from two SEAT names,
 * and seats are session-scoped, so every conversation mints a room that no later conversation
 * can ever reuse — and until now nothing retired them. Two DM rooms existed; both were younger
 * than 24 hours. An ordinary room waits for `sac rooms --archive`, because its emptiness may be
 * a pause and its people may come back; a pair room with no reachable seat in it cannot mean
 * that — both seats are provably gone (`seatState === false`, the rule `liveSeats` already
 * reads), and the next contact between the same two sessions re-derives the name and
 * re-declares the pair in `sac dm`, so archiving costs nobody anything. Unknown liveness
 * (`null`) counts as present: the house rule is that a missed message is the failure, not a
 * needless keep.
 *
 * Where it runs: `sac dm` (minting one pays for the dead ones), the SessionStart hook (the
 * hygiene moment a session start already is), and `sac prune`. Dry for the `--dry-run` flag.
 * Never throws for a room it lost a race on: two sessions starting at once may both sweep, and
 * the loser's "no such room" is the winner's success.
 */
export function archiveDeadPairRooms({ dry = false } = {}) {
  const all = readJson(ROOMS_FILE, {})
  const swept = []
  for (const [room, rec] of Object.entries(all)) {
    if (!Array.isArray(rec?.pair) || rec.pair.length !== 2) continue
    // A project never has "both seats gone" — its next session is in the room by derivation.
    if (rec.projects === true) continue
    if (liveSeats(room).length) continue
    swept.push(room)
    if (dry) continue
    try { archiveRoom(room) } catch { /* a racing sweep or archiver got there first */ }
  }
  return swept
}

/**
 * The rooms this SEAT is in. `null` means "this seat has never been seeded", which is different
 * from "this seat is in no rooms" (`[]`) — the first takes the configured default, the second is
 * a person's decision to leave, and collapsing them would silently undo `part` on the next hook.
 */
export function members(seat) {
  const rec = readJson(MEMBERS, {})[seat]
  if (Array.isArray(rec)) return rec                       // the first shape this file had
  return Array.isArray(rec?.rooms) ? rec.rooms : null
}

/**
 * ⚠ LEAVING IS REMEMBERED, not merely applied. The SessionStart hook calls `register` once per
 * configured room on EVERY start, so a membership that only recorded what a seat is in would
 * have `part` undone by the next hook run — with nothing to show for it. Recording the rooms a
 * seat has explicitly left is what makes the decision stick, and it is the smallest thing that
 * can: two lists instead of one.
 */
const leftRooms = seat => {
  const rec = readJson(MEMBERS, {})[seat]
  return Array.isArray(rec?.left) ? rec.left : []
}

export function setMembers(seat, list, left = null, seeded = null) {
  const all = readJson(MEMBERS, {})
  const prev = all[seat]
  const rooms = [...new Set(list.filter(Boolean))].sort()
  all[seat] = {
    rooms,
    left: [...new Set((left ?? (Array.isArray(prev?.left) ? prev.left : [])).filter(Boolean))].sort(),
  }
  // `seeded` (2026-11-08, see `dropUnconfigured`): the rooms the project's CONFIGURATION put this
  // seat in, as opposed to a join somebody made. Written only when there is one, so a seat that
  // never had a configured room keeps the two-list record every older reader knows.
  const keep = [...new Set(seeded ?? (Array.isArray(prev?.seeded) ? prev.seeded : []))].filter(r => rooms.includes(r)).sort()
  if (keep.length) all[seat].seeded = keep
  writeJson(MEMBERS, all)
  return all[seat].rooms
}

const seededRooms = seat => {
  const rec = readJson(MEMBERS, {})[seat]
  return Array.isArray(rec?.seeded) ? rec.seeded : []
}

/**
 * Seed a seat's membership from a configured room — on first check-in, and for a room it has
 * not deliberately left.
 *
 * ⚠ The environment may ADD, but it may never restore what somebody removed. That asymmetry is
 * the whole point: changing a project's configured rooms no longer moves the seats that already
 * exist against their will, which is what lets a fourth session live somewhere else.
 */
/**
 * THE ROOMS THAT MAY WAKE THIS SEAT — its own membership, not the environment's list.
 *
 * ⚠ MEASURED 2026-08-19, and it is the gap this whole file exists to keep shut. `sac join pair
 * --create` is what the skill tells a session to run when a room is its own; membership was
 * written, `send` reported `wakes: ["beta#bbbb2222"]` — and the Stop hook said nothing, because
 * it iterated `SET_AGENT_ROOM` and the joined room was not in it. The decision was made, the
 * delivery never happened: a seat nobody could wake, which is exactly the number `sac stats`
 * was built to count. `sac wait` had the same hole from the other side, having resolved its
 * room list once, at arm time.
 *
 * So the environment is a SEED, never the answer. The answer is the seat's book:
 *
 *   · configured ∪ declared — the environment may still ADD a room, as it always could;
 *   · minus `left` — because `part` promises you stop being woken, and until now a room named in
 *     the project's settings went on interrupting a seat that had explicitly left it.
 *
 * A seat with no book of its own falls back to the environment, which is every seat that has
 * never joined or parted anything — so nothing changes for them.
 */
export function wakingRooms(seat, configured = parseRooms(process.env.SET_AGENT_ROOM)) {
  const left = seat ? leftRooms(seat) : []
  const declared = (seat && members(seat)) || []
  // …and every project room of its project (see `projectRoom`): derived, so a relation opened by
  // the other side while this session runs is watched from the next check on, with no join.
  const related = seat && !String(seat).includes("@") ? projectRoomsOf(projectOf(seat)) : []
  // ⚠ AND NEVER A ROOM THIS SEAT MAY NOT READ (set-core B-279, measured 2026-11-29): a send into
  // a pair room of two other seats registered the room for the SENDER, this list then handed it
  // to the watch, and the watch died on `assertMayRead` at its first check — exit 1, the seat
  // stranded with no watch at all, and `sac part` the only way out. A room that cannot be read
  // cannot be watched; `send` no longer registers such a room either, and this filter is the
  // belt to that brace for every older path that still holds one (a hand join, a record from
  // before the fix). Same rule as the read, one place: `inPair`.
  return [...new Set([...(configured || []), ...declared, ...related])]
    .filter(r => r && !left.includes(r) && inPair(r, seat))
    .sort()
}

export function seedMembers(seat, configured, { fromConfig = false } = {}) {
  const have = members(seat)
  const left = leftRooms(seat)
  const add = (configured || []).filter(r => !left.includes(r))
  const missing = have === null ? add : add.filter(r => !have.includes(r))
  if (have !== null && !missing.length) return have
  // A room that was already in the book stays whatever it was: an explicit join is not demoted to
  // "configured" because the configuration happens to name it too.
  return setMembers(seat, [...(have || []), ...missing], null,
    fromConfig ? [...seededRooms(seat), ...missing] : null)
}

/**
 * ⚠ A ROOM THE CONFIGURATION PUT A SEAT IN, IT ALSO TAKES IT OUT OF (2026-11-08). Reported by a
 * consumer session the night the family moved to a plugin that configures no room: after its
 * project dropped `SET_AGENT_ROOM=copilot-promo`, its LIVE seat was still a member of that room
 * (membership is per seat, and nothing ever removed a configured one), so it went on being woken
 * from a 60-seat room its project had left, and `send --to <project>` was refused as ambiguous
 * between two such leftovers. It had to `sac part` each room by hand, and so would every live seat
 * of the nine projects that changed configuration the same evening.
 *
 * Only what the configuration ADDED is taken away (`seeded`): a room joined by hand, invited into
 * or derived (a relation room) is never touched, and the room is NOT put on `left`, so naming it
 * again in the configuration brings the seat straight back. The hook faces call this — they read
 * the project's own settings; the MCP server's environment is a different list and does not.
 * A seat recorded before `seeded` existed has none, so nothing of it is dropped: a guess here
 * would be a lost join, and a lost join is the failure this whole project exists to prevent.
 */
export function dropUnconfigured(seat, configured = []) {
  if (!seat) return []
  const keep = new Set((configured || []).filter(Boolean))
  const seeded = seededRooms(seat)
  const gone = seeded.filter(r => !keep.has(r))
  if (!gone.length) return []
  setMembers(seat, (members(seat) || []).filter(r => !gone.includes(r)), null, seeded.filter(r => keep.has(r)))
  for (const r of gone) unregisterRoom(seat, r)
  return gone
}

export function joinRoom(seat, room) {
  const rooms = setMembers(seat, [...(members(seat) || []), room], leftRooms(seat).filter(r => r !== room),
    seededRooms(seat).filter(r => r !== room))   // a hand-made join outranks the configuration
  // Both halves, always — see `unregisterRoom`. A membership only the member can see is not one.
  registerRoom(seat, room)
  return rooms
}

/**
 * Put a room on this SEAT's registry record — the roster half of `join`, and the exact inverse of
 * `unregisterRoom`. It only ever EXTENDS a record that already exists: naming a seat is
 * `claimSeat`'s job, and inventing one here would let a stray join conjure a session that never
 * ran. A `sac join` from a live session goes through `register` as well, which does create it.
 */
export function registerRoom(seat, room) {
  const reg = readJson(REGISTRY, { agents: {} })
  let changed = false
  for (const a of Object.values(reg.agents)) {
    const s = (a.seats || {})[seat]
    if (!s || (s.rooms || []).includes(room)) continue
    s.rooms = [...(s.rooms || []), room]
    changed = true
  }
  if (changed) writeJson(REGISTRY, reg)
  return changed
}

/**
 * THE ROOM TWO SEATS SHARE — derived from their names, so both sides compute the SAME one without
 * agreeing on anything first. That is the whole trick: a DM needs no registry of pairs, no
 * invitation and no lifecycle, because the name IS the agreement.
 *
 * ⚠ Decided 2026-08-19: a DM is a room of two, NOT a new object below the room. `docs/rooms.md`
 * left that open on purpose; the membership machinery built on 2026-08-11 (`members.json`, `left`,
 * a room created on purpose) is what makes the cheap answer the right one — a two-member room is
 * private because nothing can join it by writing into it any more.
 *
 * ⚠ THE NAME IS SLUGGED, and that is not cosmetic. A seat name carries `#`, and the relay puts a
 * room name straight into a URL path (`/rooms/<room>/entries`, bridge.mjs) — a `#` there would cut
 * the path off at the fragment. So the room name a DM derives may only use characters that survive
 * both a file name and a URL.
 */
const roomSlug = n => String(n).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "")
export function dmRoom(a, b) {
  const [x, y] = [a, b].map(n => roomSlug(n)).sort()
  if (!x || !y || x === y) throw new Error(`dm: two different seats are needed (got '${a}' and '${b}')`)
  const room = `dm-${x}-${y}`
  assertSafeRoom(room)
  return room
}

/**
 * ⚠ A ROOM BETWEEN TWO PROJECTS — the relation, not the window (2026-11-07, the owner's AI+
 * family: "every block has to talk to the platform and to the umbrella, and those two to each
 * other"). Measured the same evening on this machine, three ways the existing rooms failed it:
 *
 *   · the family talked in a 60-seat mixed room (`copilot-promo`), so every entry of theirs was
 *     somebody else's noise and the other way round;
 *   · a seat outside the sender's rooms could not be addressed at all — the umbrella had to open a
 *     seat DM by hand (`resolveRoom` refused, by design);
 *   · and that DM was named after two SESSION ids (`dm-<project>-<id>-<project>-<id>`), so the
 *     next session of either project is locked out of it by `assertMayRead`, and the platform the
 *     message was "cc'd" to could not read it at all.
 *
 * The relation between two projects outlives every session on both sides, so its room is named
 * after the projects: `dm-<a>--<b>`, sorted, the double dash keeping it apart from a seat DM and
 * readable where a project name itself has dashes. Same tricks as `dmRoom`: derived, so both sides
 * compute it without agreeing first; declared (`pair` + `projects: true`), so it is private to the
 * two projects (`inPair` matches a project name through `addressForms`); no registry of pairs.
 *
 * What makes it different from a seat DM, and why:
 *   · MEMBERSHIP IS DERIVED from the project, not enrolled per seat — every local session of
 *     either project is in it (`liveSeats`, `wakingRooms`), minus a seat that `part`ed it. A
 *     session that starts tomorrow is in it without anybody running anything.
 *   · AN ENTRY WITH NO `to` IS ADDRESSED TO THE OTHER PROJECT (`addressedIn`), and then the
 *     ordinary rule applies, not the seat-pair "everything wakes" rule: with one live session
 *     there it wakes that one; with several, a FACT/ANSWER wakes none of them and a QUESTION /
 *     REQUEST goes to the letterbox — the measured 2026-10-28 storm (`wakes`) stays fixed here too.
 *     The owner's line for this, verbatim: „feleslegesen ne keltsen senki fel másikat ha nem
 *     direkt van”. The writer's own siblings are never woken by it: it is not addressed to them.
 *   · It is never swept as dead (`archiveDeadPairRooms`): a project has no "both seats gone".
 *   · Local only, like every DM (docs/not-built-yet.md §2): a remote project has no room here.
 */
export function projectRoom(a, b) {
  const [x, y] = [a, b].map(n => roomSlug(projectOf(n))).sort()
  if (!x || !y || x === y) throw new Error(`project room: two different projects are needed (got '${a}' and '${b}')`)
  const room = `dm-${x}--${y}`
  assertSafeRoom(room)
  return room
}

/** What kind of pair a room is, from ONE read: `true` for two seats, the two projects, or false. */
export function pairArg(room) {
  const rec = readJson(ROOMS_FILE, {})[room]
  if (!Array.isArray(rec?.pair) || rec.pair.length !== 2) return false
  return rec.projects === true ? rec.pair : true
}

/** The two projects of a project room, or `null`. */
export function projectPairOf(room) {
  const p = pairArg(room)
  return Array.isArray(p) ? p : null
}

/** Every live (not archived) project room this project is a party to. */
export function projectRoomsOf(project) {
  if (!project) return []
  return Object.entries(readJson(ROOMS_FILE, {}))
    .filter(([, r]) => r?.projects === true && Array.isArray(r.pair) && r.pair.includes(project))
    .map(([room]) => room).sort()
}

/** Is this a project of THIS machine — registered here under its own, device-free name? */
export function isLocalProject(name) {
  if (!name || isOwner(name) || String(name).includes("@")) return false
  return !!readJson(REGISTRY, { agents: {} }).agents[projectOf(name)]
}

/**
 * Open (or reopen) the room between the projects of `from` and `to`. Idempotent; an archived one
 * is restored by `createRoom`, history included, because it is the same relation resuming.
 */
export function openProjectRoom(from, to) {
  const pair = [projectOf(from), projectOf(to)].sort()
  const room = projectRoom(...pair)
  const made = createRoom(room, from, { pair, projects: true })
  return { room, pair, created: made.created }
}

/**
 * The entry as the rules should read it in a project room: with no `to`, it is addressed to the
 * OTHER project. An entry that names somebody keeps its address — naming a seat is still the way
 * to reach exactly one session, and naming nobody must not reach the writer's own siblings.
 */
export function addressedIn(entry, pair) {
  if (entry.to?.length || !Array.isArray(pair)) return entry
  const other = pair.filter(p => p !== projectOf(entry.from || ""))
  return other.length === 1 ? { ...entry, to: other } : entry
}

/**
 * Put ANOTHER seat in a room — the half of a DM that the other side did not ask for.
 *
 * ⚠ IT WILL NOT UNDO A `part`. `joinRoom` clears the room from `left` because the seat itself is
 * asking; here somebody else is, and the whole point of `left` is that a person's decision is not
 * reversed by the next thing that runs. So a seat that left this room stays out, and the caller is
 * told rather than left believing it enrolled them.
 *
 * ⚠ It grants no reach that did not exist: `sac dm` refuses unless the two already share a room,
 * where the same entry could have been addressed to the same seat. What it changes is the AUDIENCE,
 * which is the only thing a room decides.
 */
export function inviteToRoom(seat, room) {
  if (leftRooms(seat).includes(room)) return false
  setMembers(seat, [...(members(seat) || []), room], null, seededRooms(seat).filter(r => r !== room))
  registerRoom(seat, room)
  return true
}

export function partRoom(seat, room) {
  const rooms = setMembers(seat, (members(seat) || []).filter(r => r !== room), [...leftRooms(seat), room])
  unregisterRoom(seat, room)
  return rooms
}

/**
 * Take a room off this SEAT's registry record — the half of `part` everybody else can see.
 *
 * ⚠ Membership lives in two files, and only one of them is read by the others. `members.json` is
 * the seat's own book; the ROSTER (`liveSeats`, `roomSeats`, and so `send`'s wake report) is the
 * registry. Measured 2026-08-12: after `sac part uj`, `members` no longer had the room and
 * `liveSeats("uj")` still named the seat — the leaving was invisible to every other session,
 * which is the same defect as a `join` nobody could see, in the other direction.
 *
 * The AGENT-level `rooms` list is deliberately left alone: the project stays addressable in the
 * room (that is what `participants` answers), and another seat of it may well still be in there.
 */
export function unregisterRoom(seat, room) {
  const reg = readJson(REGISTRY, { agents: {} })
  let changed = false
  for (const a of Object.values(reg.agents)) {
    const s = (a.seats || {})[seat]
    if (!s || !(s.rooms || []).includes(room)) continue
    s.rooms = s.rooms.filter(r => r !== room)
    changed = true
  }
  if (changed) writeJson(REGISTRY, reg)
  return changed
}

/**
 * A seat's DECLARED presence — the fourth state, and the only one of the four that somebody
 * chose rather than something derived.
 *
 * ⚠ THIS IS NOT A FOURTH VALUE OF `seatState`. That function keeps answering `true` / `null` /
 * `false`, where `null` means "we do not know"; every consumer treats those three distinctly and
 * correctly, and a fourth value would silently reclassify a quiet seat inside every one of them.
 *
 * ⚠ An expiry in the past is simply absent. Quiet is a timestamp on disk, not a timer: nothing
 * may depend on a process being alive to end it, because the session that set it is often not
 * the one that outlives it.
 */
export function seatPresence(seat) {
  const rec = readJson(PRESENCE, {})[seat]
  if (!rec?.quiet) return { quiet: false, until: null }
  if (rec.until && Date.parse(rec.until) <= Date.now()) return { quiet: false, until: null, expired: true }
  return { quiet: true, until: rec.until || null, since: rec.since || null }
}

/** Declare (or clear) quiet for a seat. `until` is an ISO stamp, or null for open-ended. */
export function setQuiet(seat, { quiet = true, until = null } = {}) {
  const all = readJson(PRESENCE, {})
  if (!quiet) delete all[seat]
  else all[seat] = { quiet: true, since: now(), ...(until ? { until } : {}) }
  writeJson(PRESENCE, all)
  return seatPresence(seat)
}

// ── the ledger: what an entry actually cost ───────────────────────────────────
//
// ⚠ THIS PROJECT'S THESIS IS THAT BEING READ IS CHEAP AND BEING WOKEN IS EXPENSIVE, and until
// now there was no number for either: `wakes` was computed and thrown away, the letterbox's
// verdicts were never kept, and every figure in the field notes is therefore a proxy. A tool
// whose whole argument is a cost cannot demonstrate that cost.
//
// ⚠ ONE FILE PER SEAT, APPEND-ONLY — the same invariant as the channel, for the same reason. A
// shared ledger would be the lost update the channel design exists to avoid, and would need the
// lockfile this project refuses to have. It is also the only shape a hook can append to on the
// hot path without reading anything first.
//
// ⚠ IT NEVER BLOCKS, NEVER THROWS, NEVER PRINTS. Same rule as the heartbeat: this sits on the
// PostToolUse path and inside the long poll, and a measurement that can break the thing it
// measures is worse than no measurement. Every failure here is a dropped line.
const STATS = join(ROOT, "stats")
const STATS_MAX_BYTES = 512 * 1024

const statsFile = seat => join(STATS, `${String(seat).replace(/[/\\]/g, "_")}.jsonl`)

/** Append one record. Silent on every failure, including a store that is not writable at all. */
function ledgerAppend(seat, rec) {
  try {
    ensureDir(STATS)
    const path = statsFile(seat)
    // Bounded here rather than by a command someone has to remember to run. Checked before the
    // append because a `statSync` is cheap and a runaway ledger is not: the measured shape of
    // this store is one project minting ~27 seats an hour, which no time window bounds.
    try {
      if (statSync(path).size > STATS_MAX_BYTES) {
        const lines = readFileSync(path, "utf8").split("\n").filter(Boolean)
        writeFileSync(path, lines.slice(Math.floor(lines.length / 2)).join("\n") + "\n")
      }
    } catch { /* not there yet, or unreadable — the append below decides */ }
    appendFileSync(path, JSON.stringify({ at: now(), ...rec }) + "\n")
  } catch { /* a dropped measurement is not a reason to fail a turn */ }
}

/**
 * One waking DECISION, recorded where it was made.
 *
 * `by` is what decided: `rule` · `letterbox` · `net` · `quiet` · `letterbox-failed`. The last is
 * deliberately distinct from a letterbox that answered yes — an entry that woke somebody because
 * the classifier timed out is not the same fact as one it judged, and collapsing them would hide
 * exactly the number that says whether the letterbox is worth its cost.
 */
export function recordDecision({ room, seat, entry, by, woke, path = undefined }) {
  // `path: "stop"` marks a decision the Stop hook made (2026-12-06) — `by: "announced"` (already
  // told once, not held again) and the letterbox's verdicts there — so the two paths can be
  // counted apart. A decision of the watch carries none, as every record before that day.
  ledgerAppend(seat, { k: "decision", room, entry, by, woke: !!woke, ...(path ? { path } : {}) })
}

/**
 * A wake-up that actually reached a session — recorded where it was DELIVERED, which is a
 * different fact from the decision above. A decision with no matching delivery is a seat that was
 * judged worth waking and had no watcher armed: the README calls that the weakest link in the
 * chain, and this is the first time it produces a number.
 */
export function recordWake({ room, seat, entry, how }) {
  ledgerAppend(seat, { k: "wake", room, entry, how })       // how: "announced" | "blocked"
}

/**
 * WAS THIS ENTRY ALREADY ANNOUNCED TO THIS SEAT — did its own watch start a turn for it?
 *
 * ⚠ Measured 2026-12-06 on a live seat with a 383,000-token context: its watch announced an
 * ANSWER to its own REQUEST at 16:55:51, the agent acted on it without an `inbox` call (the cursor
 * never moved), and at 17:50:12 — no watch running by then — the Stop hook held a turn on the same
 * entry. The agent's whole reply: "the answer I already know, nothing to do". Over 30 days, 269 of
 * 1,118 Stop-hook holds were on an entry the same seat's watch had already announced; 57 of them
 * more than five minutes later, 19 more than thirty.
 *
 * The seat's own ledger is the record of it (`recordWake`, `how: "announced"`), which makes a
 * measurement load-bearing for the first time — so the fail direction is stated: a ledger that is
 * missing, unreadable or trimmed past the line answers NO, and the hook holds as before. A lost
 * record costs the one needless turn this saves; it never costs a message. Read only when the
 * Stop hook has something to hold on, never on a turn that ends with no mail.
 */
/** This seat's own ledger lines about one entry. `[]` when there is no ledger, or no such line. */
function ledgerAbout({ room, seat, ts }) {
  try {
    const text = readFileSync(statsFile(seat), "utf8")
    if (!text.includes(ts)) return []
    return text.split("\n").filter(line => line.includes(ts))
      .map(line => { try { return JSON.parse(line) } catch { return null } })
      .filter(r => r && r.room === room && r.entry === ts)
  } catch { return [] }
}

/**
 * Did the letterbox already DECLINE this entry at an earlier Stop of this seat? Measured while
 * building it, with the real model: a declined FACT was put to the model again as soon as a second
 * entry arrived, because the newest entry decides the nudge and the three newest are judged. One
 * verdict per entry is the rule the watch's net already follows ("judges an entry ONCE"). Only a
 * "no" is reused — an entry it approved was held on, and a trimmed ledger simply asks again.
 */
export function declinedAtStop({ room, seat, ts }) {
  return ledgerAbout({ room, seat, ts })
    .some(r => r.k === "decision" && r.path === "stop" && r.by === "letterbox" && r.woke === false)
}

export function wasAnnounced({ room, seat, ts, note = false }) {
  try {
    const recs = ledgerAbout({ room, seat, ts })
    if (!recs.some(r => r.k === "wake" && r.how === "announced")) return false
    // `note`: the Stop hook says, ONCE per entry, that it let this one pass — the hook runs at the
    // end of every turn for as long as the entry sits unread, and a line per pass would drown the
    // number it exists to produce (the same reason `held-busy` is recorded once).
    if (note && !recs.some(r => r.k === "decision" && r.by === "announced"))
      recordDecision({ room, seat, entry: ts, by: "announced", woke: false, path: "stop" })
    return true
  } catch { return false }
}

/** Everything the ledger holds, oldest first. Unparseable lines are skipped, never fatal. */
export function readLedger({ since = null } = {}) {
  const out = []
  let files = []
  try { files = readdirSync(STATS).filter(f => f.endsWith(".jsonl")) } catch { return out }
  for (const f of files) {
    const seat = f.slice(0, -6)
    let text = ""
    try { text = readFileSync(join(STATS, f), "utf8") } catch { continue }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue
      try {
        const rec = JSON.parse(line)
        if (since && t(rec.at) < t(since)) continue
        out.push({ seat, ...rec })
      } catch { /* a corrupt line is skipped, and the rest of the file still counts */ }
    }
  }
  return out.sort((a, b) => t(a.at) - t(b.at))
}

/**
 * What the bus cost, per room. READ-ONLY: it moves no cursor and marks nothing read, like the
 * admin view — and it reports the window it actually covers, because the ledger is bounded and a
 * number whose window is unstated is a number that will be misread.
 */
export function stats({ rooms: only = null, since = null } = {}) {
  const recs = readLedger({ since })
  const perRoom = {}
  const bump = (room) => (perRoom[room] ??= {
    room, entries: 0, chars: 0, clipped: 0,
    decisions: { rule: 0, letterbox: 0, net: 0, quiet: 0, "letterbox-failed": 0 },
    woke: 0, announced: 0, blocked: 0, seats: {},
  })
  for (const r of recs) {
    if (only?.length && !only.includes(r.room)) continue
    const room = bump(r.room || "(unknown)")
    room.seats[r.seat] ??= { decisions: 0, woke: 0, announced: 0, blocked: 0 }
    if (r.k === "decision") {
      room.decisions[r.by] = (room.decisions[r.by] || 0) + 1
      room.seats[r.seat].decisions++
      if (r.woke) { room.woke++; room.seats[r.seat].woke++ }
    } else if (r.k === "wake") {
      if (r.how === "blocked") { room.blocked++; room.seats[r.seat].blocked++ }
      else { room.announced++; room.seats[r.seat].announced++ }
    }
  }
  // Entries and characters come from the channel itself — the ledger records decisions, never
  // what was said. Keeping the two apart is what lets `stats` stay something you can run on
  // somebody else's room without reading their traffic.
  for (const room of (only?.length ? only : knownRooms())) {
    const h = history({ room, limit: 100000 })
    const r = bump(room)
    for (const m of h.messages) {
      if (since && t(m.ts) < t(since)) continue
      r.entries++
      r.chars += (m.text || "").length
      if ((m.text || "").length > INBOX_CHARS && INBOX_CHARS) r.clipped++
    }
  }
  return {
    window: recs.length ? { from: recs[0].at, to: recs[recs.length - 1].at } : null,
    records: recs.length,
    rooms: Object.values(perRoom).sort((a, b) => a.room.localeCompare(b.room)),
  }
}

// ── names: aliases and Fleet labels ───────────────────────────────────────────
/**
 * ⚠ A SEAT NAME DIES WITH ITS WINDOW, and so does Claude Code's own `<project>-<2 hex>` name.
 * Measured 2026-10-09 → 10-19 (docs/native-messaging.md): 5 built-in sends failed with "No agent
 * named … is reachable" because the window had been replaced, one 2-hex name collided, and the
 * products of one umbrella project answered whichever of its four to five windows they had last
 * heard from — one order arrived twice. The person running them wants to say "tell the Studio".
 *
 * Two sources of a stable name, both resolving to a SEAT before anything is written:
 *   - the ALIAS BOOK (`aliases.json`) — declared, like `rooms.json`: written only by an explicit
 *     `alias` call, read by everyone;
 *   - set-core's FLEET LABELS (`fleet-roster.json`) — read, never written. A replacement window
 *     inherits its predecessor's label, which is exactly the stable slot the other names lack.
 *
 * An existing seat or project name is NEVER reinterpreted (seat/project → alias → label), so
 * nothing that addresses correctly today changes meaning.
 */
const ALIASES = join(ROOT, "aliases.json")
const FLEET_ROSTER = join(homedir(), ".local", "share", "set-core", "fleet-roster.json")
export const ALIAS_KINDS = ["label", "seat", "project"]

/** Case, accents, whitespace and punctuation do not matter: "Átjáró" = "atjaro" = "ÁTJÁRÓ!". */
export function aliasKey(name) {
  return String(name ?? "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "")
}

/**
 * session id → { label, project, lastSeen }. Read on every call (small, and windows come and go);
 * ANY failure is an empty map — Fleet is an optional neighbour, and its absence may cost labels,
 * never an address that works without it.
 */
export function fleetLabels() {
  const out = {}
  try {
    const d = JSON.parse(readFileSync(process.env.SET_AGENT_FLEET_ROSTER || FLEET_ROSTER, "utf8"))
    for (const sessions of Object.values(d?.projects || {})) {
      for (const [sid, s] of Object.entries(sessions || {})) {
        if (!s || typeof s.label !== "string" || !s.label.trim()) continue
        out[s.session_id || sid] = { label: s.label.trim(), project: s.project ?? null,
                                     lastSeen: Number(s.last_seen) || 0 }
      }
    }
  } catch { /* no Fleet on this machine, or a file mid-write: no labels */ }
  return out
}

/** Every seat in the registry: [{ seat, agent, rec }]. */
function allSeatRecords() {
  const reg = readJson(REGISTRY, { agents: {} })
  return Object.entries(reg.agents || {}).flatMap(([agent, a]) =>
    Object.entries(a.seats || {}).map(([seat, rec]) => ({ seat, agent, rec })))
}

export function labelOf(seat, fleet = fleetLabels()) {
  const rec = readJson(REGISTRY, { agents: {} }).agents?.[seatBase(seat)]?.seats?.[seat]
  return (rec?.session && fleet[rec.session]?.label) || null
}

const readAliases = () => readJson(ALIASES, { aliases: {} }).aliases || {}

/**
 * The seats a target stands for, live ones first. `label` follows the label to whichever session
 * holds it NOW — that is what makes an alias survive a replaced window.
 */
function targetSeats(kind, target, fleet, records = allSeatRecords()) {
  let hits
  if (kind === "seat") hits = records.filter(r => r.seat === target)
  else if (kind === "project") hits = records.filter(r => r.agent === target)
  else {
    const want = String(target).toLowerCase()
    hits = records.filter(r => r.rec.session && fleet[r.rec.session]?.label.toLowerCase() === want)
  }
  return hits.map(r => ({ seat: r.seat, live: seatState(r.rec), label: (r.rec.session && fleet[r.rec.session]?.label) || null,
                          seen: Math.max(Date.parse(r.rec.lastSeen) || 0, (fleet[r.rec.session]?.lastSeen || 0) * 1000) }))
}

/**
 * ONE seat for a target, or an error naming the candidates. Several LIVE windows behind one
 * alias are refused rather than fanned out — fan-out is what `to: <project>` already means, and
 * an alias exists precisely to avoid it. The one exception is a Fleet label briefly held twice
 * (a window and its replacement): the more recently seen one wins, and the caller reports it.
 */
function pickSeat(asked, kind, target, fleet, records) {
  const seats = targetSeats(kind, target, fleet, records)
  if (!seats.length) return { asked, seat: null, state: "unresolved" }
  const live = seats.filter(s => s.live !== false).sort((a, b) => b.seen - a.seen)
  if (live.length === 1 || (live.length > 1 && kind === "label" && live[0].seen > live[1].seen))
    return { asked, seat: live[0].seat, state: live[0].live === true ? "live" : "unknown" }
  if (live.length > 1) {
    const list = live.map(s => `${s.seat}${s.label ? ` (${s.label})` : ""}`).join(", ")
    const err = new Error(`"${asked}" matches ${live.length} live windows: ${list} — address one of them ` +
      `by its seat, or bind the alias to one window (\`alias\` with that window's seat as the target).`)
    err.ambiguous = live.map(s => s.seat)
    throw err
  }
  // Nobody live: the most recent seat, so the entry waits where that window will come back to.
  const last = [...seats].sort((a, b) => b.seen - a.seen)[0]
  return { asked, seat: last.seat, state: "dormant" }
}

/** The book, each alias with what it resolves to right now. */
export function aliases() {
  const fleet = fleetLabels()
  const records = allSeatRecords()
  return Object.values(readAliases()).map(a => {
    let r
    try { r = pickSeat(a.name, a.kind, a.target, fleet, records) }
    catch (e) { r = { seat: null, state: "ambiguous", candidates: e.ambiguous } }
    return { name: a.name, kind: a.kind, target: a.target, by: a.by ?? null, ts: a.ts,
             seat: r.seat, state: r.state, ...(r.candidates && { candidates: r.candidates }) }
  }).sort((x, y) => x.name.localeCompare(y.name))
}

export function setAlias({ name, kind, target, by = null }) {
  const key = aliasKey(name)
  if (!key) throw new Error("alias: give it a name with at least one letter or digit")
  if (!ALIAS_KINDS.includes(kind)) throw new Error(`alias: unknown kind '${kind}' (${ALIAS_KINDS.join(" | ")})`)
  if (!target) throw new Error("alias: a target is required")
  // ⚠ AN ALIAS MAY NOT SHADOW A REAL ADDRESS. Resolution never reinterprets an existing name, so
  // such an alias would be dead on arrival — and the person would be told it was bound.
  const records = allSeatRecords()
  const shadow = [...new Set([...records.map(r => r.agent), ...records.map(r => r.seat)])]
    .find(n => aliasKey(n) === key)
  if (shadow) throw new Error(`alias: "${name}" would shadow the existing address '${shadow}' — pick another name`)
  const fleet = fleetLabels()
  if (!targetSeats(kind, target, fleet, records).length) {
    const what = kind === "label" ? "no window holds the Fleet label" : kind === "seat" ? "no seat is called" : "no project is called"
    throw new Error(`alias: ${what} '${target}'`)
  }
  const all = readJson(ALIASES, { aliases: {} })
  all.aliases ||= {}
  const prev = all.aliases[key] || null
  all.aliases[key] = { name: String(name).trim(), kind, target, by, ts: now() }
  writeJson(ALIASES, all)
  // Binding succeeds even when the target is ambiguous right now — windows come and go, and the
  // refusal belongs to the SEND that would have to guess. Said here, so it is no surprise there.
  let r
  try { r = pickSeat(name, kind, target, fleet, records) }
  catch (e) { r = { seat: null, state: "ambiguous", candidates: e.ambiguous } }
  return { name: all.aliases[key].name, kind, target, seat: r.seat, state: r.state,
           ...(r.candidates && { candidates: r.candidates }),
           ...(prev && { replaced: { kind: prev.kind, target: prev.target } }) }
}

export function removeAlias(name) {
  const key = aliasKey(name)
  const all = readJson(ALIASES, { aliases: {} })
  const prev = all.aliases?.[key]
  if (!prev) throw new Error(`alias: there is no alias "${name}"` +
    (Object.keys(all.aliases || {}).length ? ` — the book has: ${Object.values(all.aliases).map(a => a.name).join(", ")}` : ""))
  delete all.aliases[key]
  writeJson(ALIASES, all)
  return { removed: prev.name, kind: prev.kind, target: prev.target }
}

/**
 * Rewrite `to` so that every name in it is a seat or a project the core already understands.
 * Order: an existing seat/project (or a remote `@device` form) passes untouched → an alias →
 * a Fleet label → left as typed, so `send` refuses it with its usual list. Each rewrite is
 * reported as `{ asked, seat, via, state }`; the caller hands that back to the sender, because a
 * name that silently became another is the one thing an address book may not do.
 */
export function resolveAddressees(to) {
  const names = parseTo(to)
  if (!names.length) return { to: names, resolved: [] }
  const records = allSeatRecords()
  const known = new Set([...records.map(r => r.agent), ...records.map(r => r.seat)])
  const book = readAliases()
  let fleet = null
  const resolved = []
  const out = names.map(n => {
    if (known.has(n) || isOwner(n) || n.includes("@") || n.includes("#")) return n
    fleet ||= fleetLabels()
    const a = book[aliasKey(n)]
    if (a) {
      const r = pickSeat(n, a.kind, a.target, fleet, records)
      if (!r.seat) throw new Error(`"${n}" is an alias for ${a.kind} '${a.target}', and nothing holds it now — ` +
        `re-bind it with \`alias\` (from the window it should mean, give just the name).`)
      resolved.push({ asked: n, seat: r.seat, via: `alias→${a.kind}`, state: r.state })
      return r.seat
    }
    const label = Object.values(fleet).find(f => f.label.toLowerCase() === n.toLowerCase())
    if (label) {
      const r = pickSeat(n, "label", label.label, fleet, records)
      if (r.seat) { resolved.push({ asked: n, seat: r.seat, via: "label", state: r.state }); return r.seat }
    }
    return n
  })
  return { to: out, resolved }
}

/** seat → the alias names that currently resolve to it (for `agents`). */
export function aliasesBySeat() {
  const by = {}
  for (const a of aliases()) if (a.seat) (by[a.seat] ||= []).push(a.name)
  return by
}

// ── the doorbell: waking a seat through its session's own inbox socket ────────
/**
 * ⚠ THE WATCH WAS THE ONLY WAKE-UP, AND IT MOSTLY WOKE NOTHING. The harness caps a `Monitor` at 30
 * minutes; since 2026-09-22 the inbox watch woke its session 328 times, 229 of them expiries (184
 * with no event at all), each a re-read of the whole context — ~51M tokens in four weeks against
 * 99 real messages (docs/native-messaging.md). And a session nobody armed a watch for was simply
 * unreachable while idle: 69% of "wake" decisions in 21 days never reached a session.
 *
 * Claude Code binds an inbox socket per session (`CLAUDE_CODE_MESSAGING_SOCKET`). Measured live
 * 2026-10-19 with real `claude -p` targets: a line posted by an UNRELATED process wakes an idle
 * `default`/`auto` session in ~2 s, lands between tool calls in a busy one, and is labelled as
 * coming from another session — never as the user. A bypass-permissions receiver HOLDS it (a
 * dialog in somebody's window, then dropped at expiry) unless its `crossSessionInbound` is
 * `accept`; a sender-asserted mode does not release that hold, and must not be tried.
 *
 * So every seat's hooks record where its doorbell is and whether ringing it would be delivered,
 * and `send` rings only where it would. One file per seat, written only by that seat's hooks —
 * the Stop hook fires every turn, and the shared registry is the lost-update race the heartbeat
 * rate-limits against.
 */
const DOORBELLS = join(ROOT, "doorbells")
const RUNG = join(ROOT, "rung")
const RUNG_MAX_BYTES = 64 * 1024
/** The modes whose default inbound policy DELIVERS a peer line (Claude Code's "prompting" class). */
export const RINGABLE_MODES = ["default", "auto", "acceptEdits", "dontAsk"]
const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")
const doorbellFile = seat => join(DOORBELLS, `${seat}.json`)

export function doorbellOf(seat) { return seat ? readJson(doorbellFile(seat), null) : null }

/** Merge into the seat's own record. Never throws, never prints: it runs inside hooks. */
export function setDoorbell(seat, patch) {
  try {
    if (!seat || !seat.includes("#")) return null           // no session, no socket of its own
    assertSafeWriter(seat)
    const prev = readJson(doorbellFile(seat), {})
    const next = { ...prev }
    for (const [k, v] of Object.entries(patch || {})) if (v !== undefined) next[k] = v
    next.at = now()
    ensureDir(DOORBELLS)
    writeJson(doorbellFile(seat), next)
    return next
  } catch { return null }
}

/**
 * WHAT THE SEAT LAST SAID — the end of its last turn, kept for the letterbox (2026-12-06).
 *
 * The letterbox judged an entry against the seat's declared `focus` and nothing else, and a focus
 * is declared at the START of a piece of work: it says what the seat set out to do, not that it
 * finished an hour ago, handed over, or is parked on one named answer. The end of the last turn
 * says exactly that, and the Stop hook is handed it for free (`last_assistant_message`). Asked for
 * by the owner the day the measurement in `wasAnnounced` was taken: "from few tokens — the
 * message, and the last sentences of the agent".
 *
 * ⚠ ITS OWN FILE, OWNER-ONLY — `said/<seat>.json`, mode 600 in a directory of mode 700. The first
 * cut put it in the seat's doorbell record, which already has the one writer this needs and is
 * written at every Stop anyway. Measured before it shipped: that record is mode 664 in a 775
 * directory, and the transcript this text comes from is mode 600 under a 700 one. Everything else
 * in this store is something an agent chose to SEND; this is a piece of a private transcript, so
 * it keeps the transcript's permissions and travels nowhere but into the letterbox prompt.
 * One writer (the seat's Stop hook), overwritten each turn, never appended. The TAIL, because a
 * turn ends on its conclusion; bounded, because it rides in a prompt meant to stay a few hundred
 * tokens. Never throws, never prints: it runs inside a hook.
 */
const SAID = join(ROOT, "said")
export const LAST_SAID_CHARS = 600
const saidFile = seat => join(SAID, `${seat}.json`)
export function setLastSaid(seat, text) {
  try {
    if (!seat || !seat.includes("#") || typeof text !== "string") return null
    assertSafeWriter(seat)
    const flat = text.replace(/\s+/g, " ").trim()
    if (!flat) return null
    const rec = { at: now(), text: flat.length > LAST_SAID_CHARS ? `…${flat.slice(-LAST_SAID_CHARS)}` : flat }
    ensureDir(SAID)
    try { chmodSync(SAID, 0o700) } catch { /* best effort: a filesystem may have no modes */ }
    const path = saidFile(seat), tmp = `${path}.tmp.${process.pid}`
    const fd = openSync(tmp, "w", 0o600)
    try { writeFileSync(fd, JSON.stringify(rec) + "\n") } finally { closeSync(fd) }
    renameSync(tmp, path)
    return rec
  } catch { return null }
}
export function lastSaid(seat) {
  if (!seat) return null
  const said = readJson(saidFile(seat), null)
  if (!said?.text) return null
  return { text: said.text, at: said.at, minutes: Math.max(0, Math.round((Date.now() - t(said.at)) / 60_000)) }
}

/**
 * WHERE A PROJECT WIRES THE BUS — read from its own settings files, never from a guess.
 *
 * Every hook line this bus has ever written is recognised: the old form (`…/set-agent-comm/hooks/
 * stop.mjs`, an absolute machine path) and the portable one (`sac hook stop`, 2026-11-07). `form`
 * says which, because the old one in a TRACKED file is the leak a commit gate refuses, and in a
 * local file it is merely this machine's. A line carrying `--from-plugin` is the plugin's, not the
 * project's, and is reported apart.
 */
export const HOOK_NAMES = ["session-start", "stop", "heartbeat", "watch-guard"]

/** Which of our hooks a command line runs, in either form — or `null`. */
export function hookOf(command) {
  const c = String(command || "")
  const portable = c.match(/\bsac\b.*\bhook (session-start|stop|heartbeat|watch-guard)\b/)
  if (portable) return { hook: portable[1], form: "portable" }
  const legacy = c.includes("set-agent-comm") && c.match(/hooks\/([a-z-]+)\.mjs/)
  if (legacy && HOOK_NAMES.includes(legacy[1])) return { hook: legacy[1], form: "path" }
  return null
}

/**
 * THE PORTABLE HOOK LINE — what `sac install` writes and what a plugin ships (2026-11-07). No path
 * of any machine is in it: `sac` is found on the PATH, or in `~/.local/bin` (where `sac setup` puts
 * it) for a shell that did not get the interactive PATH — the reason the old form spelled out the
 * interpreter (measured on a Mac mini: node reached PATH only from `~/.zshrc`).
 *
 * ⚠ A MACHINE WITHOUT `sac` IS SAID OUT LOUD, ONCE, AT SESSION START — into the model's context,
 * where it can be acted on — and the other three stay silent (`|| true`): a hook that errors on
 * every tool call is noise that teaches people to ignore hook errors. The failure being prevented is
 * the measured one: a project quietly off the bus, looking exactly like a quiet room.
 */
export const MISSING_SAC_NOTE = JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart",
  additionalContext: "[set-agent-comm] ⚠ `sac` is not installed on this machine (not on PATH, not in " +
    "~/.local/bin), so this project is OFF the bus here: no wake-ups, no unread-mail check, no heartbeat. " +
    "Fix: run `bin/sac.mjs setup` from a set-agent-comm checkout on this machine, then restart the session." } })
export function portableHook(name, { agent = null, rooms = [], plugin = false } = {}) {
  if (!HOOK_NAMES.includes(name)) throw new Error(`portableHook: unknown hook '${name}'`)
  const env = [agent && `SET_AGENT_NAME=${agent}`, rooms.length && `SET_AGENT_ROOM=${rooms.join(",")}`]
    .filter(Boolean).join(" ")
  const find = `S="$(command -v sac || echo "$HOME/.local/bin/sac")"`
  const run = `${env ? `${env} ` : ""}"$S" hook ${name}${plugin ? " --from-plugin" : ""}`
  return name === "session-start"
    ? `${find}; if [ -x "$S" ]; then ${run}; else echo '${MISSING_SAC_NOTE}'; fi`
    : `${find}; [ -x "$S" ] && ${run} || true`
}

/**
 * THE GUARD IN FRONT OF A HOOK LINE — a project's own condition for running the bus at all, kept
 * across a whole-command swap. ⚠ Reported by a consumer 2026-11-30: `sac install --rewrite`
 * (applied 2026-11-23) turned four lines of the form `[ -n "$X_HEADLESS" ] || { …; }` into the bare
 * portable form, dropping the guard that kept their timer-driven `claude -p` runs off the bus (seat
 * litter); they restored it by hand, and their self-test goes red the next time it happens. The
 * body is ours to replace, the condition never was.
 *
 * Two shapes are recognised, both a single leading `[ … ]` / `test …`:
 *   `<test> || { <body>; }`  (or `&&`)  → the new line goes back inside the braces;
 *   `<test> && exit 0; <body>`  (or `||`) → the new line goes after the `exit 0;`.
 * Anything else returns `null` — a guess at somebody's shell is worse than saying nothing kept.
 * Returns `{ guard, wrap(command) }`.
 */
export function hookGuard(command) {
  const c = String(command || "").trim()
  const TEST = String.raw`(\[ [^\]]*\]|test [^;&|{}]+?)`
  const brace = c.match(new RegExp(String.raw`^${TEST}\s*(\|\||&&)\s*\{\s*([\s\S]*?);?\s*\}$`))
  if (brace && !hookOf(brace[1]) && hookOf(brace[3])) {
    const guard = `${brace[1]} ${brace[2]}`
    return { guard, wrap: cmd => `${guard} { ${cmd}; }` }
  }
  const exit = c.match(new RegExp(String.raw`^${TEST}\s*(&&|\|\|)\s*exit 0\s*;\s*([\s\S]+)$`))
  if (exit && !hookOf(exit[1]) && hookOf(exit[3])) {
    const guard = `${exit[1]} ${exit[2]} exit 0;`
    return { guard, wrap: cmd => `${guard} ${cmd}` }
  }
  return null
}

/**
 * Is this an UNEDITED line of the old form — env, an interpreter, our script, nothing else? Only such
 * a line is converted to the portable one without being asked; anything with more in it (a guard, a
 * `sh -c` that finds node itself — measured 2026-09-11 on a consumer project) is somebody's work.
 */
export const isPlainLegacyHook = command =>
  /^(?:[A-Z_]+=\S+ )*\S*node\S* \S*set-agent-comm\/hooks\/[a-z-]+\.mjs$/.test(String(command || "").trim())

export function hookWiring(dir) {
  const out = []
  for (const file of ["settings.json", "settings.local.json"]) {
    const path = join(dir || ".", ".claude", file)
    const hooks = readJson(path, null)?.hooks
    if (!hooks || typeof hooks !== "object") continue
    for (const [event, groups] of Object.entries(hooks)) {
      for (const g of Array.isArray(groups) ? groups : []) {
        for (const h of g?.hooks || []) {
          const c = String(h?.command || "")
          const of = hookOf(c)
          if (!of) continue
          out.push({ file, event, ...of, plugin: c.includes("--from-plugin"), command: c })
        }
      }
    }
  }
  return out
}

/**
 * How far a PROJECT has read, per room — the furthest cursor any of its seats holds, as the time of
 * the newest entry it has taken in. For `sac doctor`: a read cursor is per SESSION (`room::seat`),
 * so a reader who looks at one seat's cursor sees "never" for a project that read yesterday.
 */
export function lastReads(project) {
  const out = {}
  for (const [key, seen] of Object.entries(readJson(CURSORS, {}))) {
    const i = key.indexOf("::")
    if (i < 0 || projectOf(key.slice(i + 2)) !== project) continue
    const room = key.slice(0, i)
    for (const ts of Object.values(seen || {})) if (!out[room] || t(ts) > t(out[room])) out[room] = ts
  }
  return out
}

/**
 * The bus hooks a PLUGIN brings into this project — read from Claude Code's own record of what is
 * installed where (`plugins/installed_plugins.json`: user scope, or local/project scope at this
 * path) and each plugin's `hooks/hooks.json`. No project file shows these, which is why `sac doctor`
 * reads them here instead of guessing from a heartbeat.
 */
export function pluginHookWiring(dir) {
  const out = []
  const installed = readJson(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
    "plugins", "installed_plugins.json"), null)?.plugins || {}
  const here = dir ? resolve(dir) : null
  for (const [plugin, entries] of Object.entries(installed)) {
    for (const e of Array.isArray(entries) ? entries : []) {
      if (e?.scope !== "user" && (!e?.projectPath || resolve(e.projectPath) !== here)) continue
      const hooks = readJson(join(e.installPath || "", "hooks", "hooks.json"), null)?.hooks || {}
      for (const [event, groups] of Object.entries(hooks)) {
        for (const g of Array.isArray(groups) ? groups : []) {
          for (const h of g?.hooks || []) {
            const of = hookOf(h?.command)
            if (of) out.push({ file: `plugin ${plugin.split("@")[0]}@${e.version || "?"}`, event, ...of, plugin: true,
                               command: String(h.command) })
          }
        }
      }
    }
  }
  return out
}

/** Does the PROJECT itself (not a plugin) wire this hook? A plugin's copy stands down if so. */
export const projectWiresHook = (dir, name) => hookWiring(dir).some(w => w.hook === name && !w.plugin)

/**
 * The `crossSessionInbound` that applies, from the files Claude Code reads. Approximated, and in
 * the safe direction: any `refuse` wins, then `hold`, then an EXPLICIT `accept`. A wrong "accept"
 * would cost a held dialog in somebody's window, so nothing short of the literal word counts; an
 * unrecognised value is `hold`, as the harness itself treats it.
 */
export function inboundPolicy(cwd) {
  const files = ["/etc/claude-code/managed-settings.json", join(claudeHome(), "settings.json"),
                 ...(cwd ? [join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json")] : [])]
  const vals = files.map(f => readJson(f, null)?.crossSessionInbound).filter(v => v !== undefined && v !== null)
  for (const v of ["refuse", "hold", "accept"]) if (vals.includes(v)) return v
  return vals.length ? "hold" : null
}

/**
 * The permission mode a session STARTED in — the hooks only learn the live one at the end of the
 * first turn (`Stop` carries `permission_mode`, `SessionStart` does not, measured 2026-10-19), and
 * a fresh window sits idle exactly until then. From the window's own command line first, then the
 * `defaultMode` of the settings that apply; `null` when none of it can be read.
 */
export function initialMode(owner = ownerPid(), cwd = null) {
  try {
    const argv = owner ? readFileSync(`/proc/${owner}/cmdline`, "utf8").split("\0") : []
    if (argv.includes("--dangerously-skip-permissions")) return "bypassPermissions"
    const i = argv.indexOf("--permission-mode")
    if (i !== -1 && argv[i + 1]) return argv[i + 1]
  } catch { /* not Linux, or the window is gone */ }
  const files = [...(cwd ? [join(cwd, ".claude", "settings.local.json"), join(cwd, ".claude", "settings.json")] : []),
                 join(claudeHome(), "settings.json")]
  for (const f of files) {
    const m = readJson(f, null)?.permissions?.defaultMode
    if (typeof m === "string") return m
  }
  return owner ? "default" : null
}

/**
 * Would a line posted into this seat's socket be DELIVERED? Decided from what the seat recorded,
 * never by trying: a try that lands as a hold is a dialog in somebody's window.
 */
export function ringable(seat) {
  const d = doorbellOf(seat)
  if (!d?.socket) return { ok: false, why: "no-socket" }
  const base = { socket: d.socket, mode: d.mode ?? null, inbound: d.inbound ?? null }
  if (!existsSync(d.socket)) return { ...base, ok: false, why: "stale" }
  if (d.inbound === "refuse" || d.inbound === "hold") return { ...base, ok: false, why: `inbound-${d.inbound}` }
  if (d.inbound === "accept") return { ...base, ok: true, why: "inbound-accept" }
  if (RINGABLE_MODES.includes(d.mode)) return { ...base, ok: true, why: `mode-${d.mode}` }
  return { ...base, ok: false, why: d.mode === "bypassPermissions" ? "bypass-mode" : d.mode ? `mode-${d.mode}` : "mode-unknown" }
}

/**
 * Did someone type THIS seat's name, and nobody else's? The one rule for it — `triage.isDirect`
 * re-exports this, so the letterbox, the busy hold in `sac wait` and the doorbell cannot drift.
 */
export const isDirectAddress = (entry, seat) =>
  entry.to?.length === 1 && entry.to[0].includes("#") && addressForms(seat).has(entry.to[0])

/**
 * Who gets rung for an entry: the seats the RULE already woke, and of those only a direct address
 * or the other side of a pair room. A broadcast QUESTION/REQUEST stays with the letterbox and the
 * watch — ringing every seat of a room for one is the storm the letterbox exists to stop.
 */
export function ringPlan({ entry, room, woke }) {
  // A project room rings only when the rule woke ONE session there — that one is the relation's
  // addressee as surely as a typed seat name. Several woken siblings are the letterbox's to sort.
  const pair = pairArg(room)
  const others = (woke || []).filter(s => s !== entry.from)
  return others.filter(s => pair === true || isDirectAddress(entry, s) ||
      (Array.isArray(pair) && others.length === 1))
    .map(seat => ({ seat, ...ringable(seat) }))
}

/**
 * ⚠ RUNG MARKS LIVE IN THEIR OWN FILE, NOT IN THE LEDGER. `stats/<seat>.jsonl` has one writer —
 * the seat's own processes — and a ring is written by the SENDER. So `rung/<seat>.jsonl` is the
 * one append-only file here with several appenders: one short JSON line each, written with
 * O_APPEND (atomic below PIPE_BUF on Linux), never rewritten except the half-trim below.
 */
export function markRung({ room, seat, ts, from }) {
  try {
    ensureDir(RUNG)
    const path = join(RUNG, `${seat}.jsonl`)
    try {
      if (statSync(path).size > RUNG_MAX_BYTES) {
        const lines = readFileSync(path, "utf8").split("\n").filter(Boolean)
        writeFileSync(path, lines.slice(Math.floor(lines.length / 2)).join("\n") + "\n")
      }
    } catch { /* first ring */ }
    appendFileSync(path, JSON.stringify({ at: now(), room, entry: ts, from }) + "\n")
  } catch { /* a lost mark costs one duplicate announcement, never a message */ }
}

export function rungMarks(seat) {
  try {
    return readFileSync(join(RUNG, `${seat}.jsonl`), "utf8").split("\n").filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  } catch { return [] }
}

export function wasRung({ room, seat, ts }) {
  return rungMarks(seat).some(m => m.room === room && m.entry === ts)
}

/** The notice a rung seat reads. A pointer, not the message — the reply belongs on the bus. */
export function ringText({ entry, room }) {
  const label = labelOf(entry.from)
  const first = String(entry.text || "").replace(/\s+/g, " ").trim()
  const preview = first.length > 200 ? `${first.slice(0, 200)}…` : first
  return `[set-agent-comm] ${entry.type} for you from ${entry.from}${label ? ` (${label})` : ""} ` +
    `in room "${room}": "${preview}" — read it with the \`inbox\` tool (room "${room}") and answer ` +
    `there with \`send\` to ${entry.from}. The reply belongs on the bus, not in a direct message.`
}

/** What to tell the SENDER about a seat that was not rung, so the gap is never silent. */
export function ringFallback({ seat, why, socket }, from) {
  if (why === "bypass-mode" && doorbellOf(from)?.mode === "bypassPermissions" && socket)
    return `both windows run in bypass mode, so the built-in SendMessage to "uds:${socket}" is ` +
      `delivered — send it a one-line pointer to this entry`
  if (why === "bypass-mode" || why === "inbound-hold")
    return `it would hold the line for approval; the Stop hook delivers it when that window next ` +
      `works. "crossSessionInbound": "accept" in that project's .claude/settings.local.json makes ` +
      `it ringable for good`
  if (why === "mode-unknown") return "its mode is not on record yet; its Stop hook or watch delivers it"
  if (why === "stale") return "its socket is gone — that window has closed; the entry waits in the room"
  if (why === "no-socket") return "no doorbell on record (an older hook, or not on this machine); its watch or Stop hook delivers it"
  return "its watch or Stop hook delivers it"
}

// ── what is waiting on the owner ──────────────────────────────────────────────
/**
 * `sac owner --json` — the one view set-core's Fleet reads (it does not parse text or read the
 * store's files). OPEN means: no entry in the same room has `re:` pointing at it. One rule, no
 * second store — an agent answering on the owner's behalf closes it, and so does the owner's own
 * close, which is just such an entry written as `owner`. Archived rooms are not read.
 */
export const OWNER_SCHEMA = "sac.owner/1"

export function ownerOpen() {
  const archived = new Set(archivedRooms())
  const open = []
  for (const room of knownRooms()) {
    if (archived.has(room)) continue
    let msgs
    try { msgs = history({ room, limit: 1_000_000 }).messages } catch { continue }
    const answered = new Set(msgs.map(m => m.re).filter(Boolean))
    for (const m of msgs) {
      if (!(m.to || []).includes(OWNER) || answered.has(m.ts)) continue
      open.push({ room, id: `${m.ts}|${m.from}`, ts: m.ts, type: m.type, from: m.from, to: m.to,
                  text: m.text, ageMinutes: Math.round((Date.now() - (Date.parse(m.ts) || 0)) / 60000) })
    }
  }
  open.sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0))
  return { schema: OWNER_SCHEMA, generatedAt: now(), open }
}

/** The owner's own close: a FACT with `re:` to the entry, written as `owner` — the same rule. */
export function ownerClose({ room, ts, note }) {
  if (!room || !ts) throw new Error("usage: sac owner close <room> <ts> [note…]")
  const target = history({ room, limit: 1_000_000 }).messages.find(m => m.ts === ts)
  if (!target) throw new Error(`no entry ${ts} in "${room}"`)
  if (!(target.to || []).includes(OWNER)) throw new Error(`entry ${ts} in "${room}" is not addressed to the owner`)
  return send({ room, from: OWNER, type: "FACT", re: ts, text: note?.trim() || "Closed by the owner." })
}
