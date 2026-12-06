// THE LETTERBOX — a cheap model that decides whether an entry is worth a turn of the expensive one.
//
// WHY THIS EXISTS, measured 2026-08-06 in session `consumer-a#6cd8f60e`: a monitor notification does
// not "check" anything, it STARTS A TURN. The main agent — Opus, with the project's whole context
// behind it — wakes up, reads the room, works out that the message was for a sibling session, and
// says so. That is the full price of an interruption paid for the answer "not me". Nineteen of
// those in one session.
//
// `store.wakes` already drops the broadcast FACTs (91% of the measured traffic), and it does so for
// free — no model, no tokens. What it cannot judge is the case the rule is deliberately generous
// about: an entry addressed to a PROJECT (`consumer-a`) when that project has four sessions open, or
// a broadcast QUESTION in a room of four where exactly one seat can answer. The rule must wake
// everyone there, because it cannot read. This can.
//
// THREE PROPERTIES IT MUST HAVE, and each is a decision, not an accident:
//
//  1. IT FAILS OPEN. No `claude` binary, a timeout, unparseable output, a non-zero exit — all of
//     them wake the agent. A missed wake-up is the failure this whole project exists to prevent;
//     a needless one merely costs a turn. The asymmetry is not close.
//  2. IT NEVER SECOND-GUESSES A DIRECT ADDRESS. An entry naming this exact seat skips the model
//     entirely. Someone typed that seat name deliberately; a classifier is not entitled to overrule
//     it, and asking it to is how "I addressed you and you never answered" happens.
//  3. IT DOES NOT MARK ANYTHING READ. It only decides about waking. The entry stays unread until
//     the agent's own `inbox` call, so a wrong "no" delays a message — it never swallows one.

import { spawn } from "node:child_process"
import { getFocus, seatBase, isDirectAddress, lastSaid, awaitingReply, askerOf } from "./store.mjs"

/**
 * Did someone type THIS seat's name, and nobody else's? Exported because two layers now need the
 * same answer and neither may have its own version of it: the letterbox refuses to second-guess a
 * direct address (property 2 above), and `sac wait` refuses to HOLD one back when the seat is
 * busy — a deliberate address is the one case where a delay is the expensive mistake.
 *
 * ⚠ The `to.length === 1` half matters as much as the name match. An entry that lists five seats
 * is a broadcast with extra steps, and without this it would be five guaranteed interruptions
 * that neither layer is allowed to look at — the exact shape the wake-up rule exists to stop,
 * wearing the one costume that gets waved through.
 */
export const isDirect = isDirectAddress          // the one rule lives in the core since 2026-10-19 (the doorbell reads it too)

/**
 * Is the sender a sibling session — same project, different session? A sibling is not a stranger:
 * it is another window of the SAME project, and its messages are almost always relevant (a status
 * report from yourself is the one thing the letterbox is worst at judging). Skipping the model
 * call here avoids the measured failure: 7 consecutive `net-failed` on a morning where the model
 * was down, while sibling messages sat unjudged.
 *
 * ⚠ Same project only, not same device — a remote seat of a different project that shares a
 * device is not a sibling. And the sender must carry a session suffix (`#`), otherwise it is
 * a bare-name send (cron, a terminal) which may well not be relevant.
 */
export const isSibling = (entry, seat) =>
  entry.from?.includes("#") && seatBase(entry.from) === seatBase(seat) && entry.from !== seat

/** `claude-haiku-5-5` — the cheapest current model, and plenty for a yes/no about one short message.
 *  Moved from claude-haiku-4-5 on 2026-11-22: measured on the triage prompt, 5.5 answered the same
 *  verdict in 2.9 s against 4.0 s, at a tenth of the price. */
const MODEL = process.env.SET_AGENT_TRIAGE_MODEL || "claude-haiku-5-5"
/**
 * Which binary answers. Overridable because `claude` is not always on the PATH of the shell a
 * Monitor runs in — the same lesson `process.execPath` was learned for — and because it is the
 * only way to test this layer without spending a real model call per assertion.
 */
const BIN = process.env.SET_AGENT_TRIAGE_BIN || "claude"
const TIMEOUT_MS = Number(process.env.SET_AGENT_TRIAGE_TIMEOUT_MS) || 25_000
export const enabled = () => process.env.SET_AGENT_TRIAGE !== "off"

/**
 * The prompt. It is deliberately about ONE message and ONE agent: a classifier given a whole room
 * to weigh starts writing summaries, and a summary is not what we asked for.
 *
 * The wake / do-not-wake lists are written from the measured traffic, not from imagination — every
 * "do not wake" line names something that actually cost a turn in the `consumer-a-atlas` room over the
 * first two days.
 */
/**
 * ⚠ THREE FACTS THE PROMPT COULD NOT KNOW, added 2026-12-06 — each one is something the store can
 * state for free and a model cannot infer from one message:
 *
 *   `said`   the end of the agent's last turn (`store.lastSaid`). A focus is declared when work
 *            starts; this says whether it has since finished, handed over, or parked on something.
 *   `open`   the QUESTIONs and REQUESTs the agent itself sent that nobody has answered — what it
 *            is waiting ON (`store.awaitingReply`; a hint, not a ledger: an answer sent without
 *            `re:` leaves its question listed).
 *   `asker`  who wrote the entry this one replies to. "The letterbox's prompt cannot know who
 *            asked" was the measured failure of 2026-11-24 below; an answer to this seat's OWN
 *            entry still never reaches the model, and for every other reply the prompt now says
 *            whose it is — the still-open sibling that asked, a session that has closed (whose
 *            work this agent may have taken over, so it is NOT ruled out here), another project.
 *
 * All three are optional and each line is simply absent when its fact is: the corpus, and any
 * caller from before this, get the prompt they always got.
 */
const shortly = (text, n) => {
  const flat = String(text || "").replace(/\s+/g, " ").trim()
  return flat.length > n ? `${flat.slice(0, n)}…` : flat
}
const saidLine = said => said?.text
  ? `  last said:  "${said.text}"\n              (the end of its last turn${Number.isFinite(said.minutes) ? `, ${said.minutes} min ago` : ""})\n`
  : ""
// `[]` is a fact too — the store looked and this seat has nothing of its own unanswered — and it
// is the reliable half of the hint: an answer sent without `re:` can leave a question listed, but
// nothing makes an open one disappear. `undefined` (the store was not asked, or could not say)
// prints no line at all.
const openLine = open => !Array.isArray(open) ? ""
  : !open.length ? `  waiting on: nothing — no question or request of its own is unanswered\n`
  : `  waiting on: ${open.length} ${open.length === 1 ? "entry" : "entries"} of its own, still unanswered — ` +
    open.slice(-3).map(o => `${o.type}${o.to?.length ? ` to ${o.to.join(", ")}` : ""}: "${shortly(o.text, 100)}"`).join(" · ") + "\n"
const ASKER = {
  "sibling-live": "ANOTHER session of your project, which is still open — the answer is for that one",
  "sibling-gone": "a session of your project that has since CLOSED — your agent may have taken its work over",
  other: "another project",
}
const reLine = asker => asker?.seat && ASKER[asker.kind]
  ? `  re:   an entry written by ${asker.seat} — ${ASKER[asker.kind]}\n`
  : ""

export const prompt = ({ seat, focus, entry, room, live, said, open, asker }) => `You are the letterbox of a coding agent.
Decide ONE thing: must this message interrupt your agent NOW — starting a whole turn — or can it
wait until the agent looks at its inbox on its own?

YOUR AGENT
  seat:    ${seat}
  project: ${seatBase(seat)}
  working on: ${focus?.text || "(not declared — judge from the message alone, and lean towards waking)"}
${focus?.files?.length ? `  in files:   ${focus.files.join(", ")}\n` : ""}\
${saidLine(said)}${openLine(open)}\
${live?.length > 1 ? `  note: this project has ${live.length} sessions open (${live.join(", ")}), so a message
  addressed to the project name may well be meant for one of the others, not for yours.\n` : ""}
THE MESSAGE (room "${room}")
  from: ${entry.from}
  type: ${entry.type}
  to:   ${entry.to?.length ? entry.to.join(", ") : "(broadcast — everyone in the room)"}
${reLine(asker)}\
  ---
${entry.text.replace(/\s+$/, "").slice(0, 1500)}
  ---

WAKE if any of these hold:
  - it asks a question that YOUR agent, specifically, is the one to answer
  - it requests work in your agent's declared focus or its files
  - it warns that someone is about to touch the files your agent is working in
  - it answers something your agent asked or is waiting on, or blocks your agent from continuing
  - it answers something a CLOSED session of your project asked, and it needs somebody to act on it

DO NOT WAKE for:
  - status reports, progress notes, "here is what I did", results that change nothing for your agent
  - acknowledgements, thanks, agreement, closing remarks ("received", "well done", "I'm done here")
  - work in someone else's area, or a question another named participant is better placed to answer
  - anything your agent would read, think about, and reply "that is not mine" to
  - an answer to something ANOTHER session of your project asked, while that session is still open
  - a result or an answer that asks nothing, when your agent's last words say its work is finished
    or handed over

Answer with JSON and nothing else: {"wake": true|false, "why": "<at most 8 words>"}`

/** Pull the verdict out of whatever the model wrapped it in (a code fence, a stray sentence). */
function parse(out) {
  const m = out.match(/\{[^{}]*"wake"[^{}]*\}/s)
  if (!m) return null
  try {
    const v = JSON.parse(m[0])
    return typeof v.wake === "boolean" ? { wake: v.wake, why: String(v.why || "").slice(0, 80) } : null
  } catch { return null }
}

/**
 * The `claude` CLI in headless mode, stripped of everything that would make it expensive:
 * no MCP servers (`--strict-mcp-config` with an empty config — otherwise it would load THIS
 * project's own agent-comm server and could send messages while judging one), no hooks, no tools
 * at all, no settings, no CLAUDE.md, and a one-line system prompt in place of Claude Code's own.
 * The CLI, rather than the API, on purpose: it uses the login the user already has, so the
 * letterbox needs no key and no second piece of configuration.
 *
 * ⚠ Measured 2026-11-28 (set-core's token review: ~1000 calls that week, ~2.3 % of the machine's
 *   price-weighted week, output 77 % thinking). The old start — MCP and hooks off, plan mode —
 *   still loaded ~36 000 tokens before the prompt (the global CLAUDE.md, the skill list, the tool
 *   schemas) and WROTE most of it into the cache on every one-shot run: 0.0046 USD for a
 *   one-line answer. `--tools ""` + `--setting-sources ""` + `--system-prompt` brought it to
 *   ~2 400; dropping `--permission-mode plan` (pointless with no tools, and its reminder is
 *   ~1 800 tokens) to ~610, 0.00013 USD. `--effort low` because a yes/no about one message needs
 *   no long think. Accuracy on test/triage-corpus.mjs is in the commit that made this change.
 */
export const SYSTEM_PROMPT =
  "You classify one message for a coding agent. Answer with the JSON the user asks for and nothing else."
export const askArgs = text => [
  "-p", text,
  "--model", MODEL,
  "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
  "--settings", '{"disableAllHooks":true}',
  "--tools", "",
  "--setting-sources", "",
  "--system-prompt", SYSTEM_PROMPT,
  "--effort", "low",
  "--no-session-persistence",
]
function ask(text, timeoutMs = TIMEOUT_MS) {
  return new Promise(resolve => {
    let child
    try {
      child = spawn(BIN, askArgs(text), { stdio: ["ignore", "pipe", "pipe"], cwd: "/" })
    } catch { return resolve(null) }     // no binary at all — fail open
    let out = "", err = ""
    const done = (v, reason) => {
      clearTimeout(timer)
      child.kill("SIGKILL")
      if (!v && (err || reason)) {
        const detail = err.replace(/\s+/g, " ").trim().slice(0, 200)
        process.stderr.write(`[set-agent-comm triage] ${reason || "failed"}: ${detail || "(no stderr)"}\n`)
      }
      resolve(v)
    }
    const timer = setTimeout(() => done(null, `timeout after ${timeoutMs}ms`), timeoutMs)
    child.stdout.on("data", d => { out += d; if (out.length > 8000) done(parse(out)) })
    child.stderr.on("data", d => { err += d; if (err.length > 2000) err = err.slice(0, 2000) })
    child.on("error", () => done(null, "spawn error"))
    child.on("close", code => done(parse(out), code ? `exit ${code}` : null))
  })
}

/**
 * @returns {{wake: boolean, why: string, via: "direct"|"model"|"unavailable"}}
 *   `via` is reported, never hidden: "the letterbox said no" and "there was no letterbox" are
 *   different facts, and a run where every decision came back `unavailable` is a broken triage
 *   pretending to be a quiet one.
 */
/**
 * What the store knows about the agent and about the entry's `re:` (see the note above `prompt`).
 * Never throws: each fact is optional, and a letterbox that failed on its own context would wake
 * through the fail-open path for a reason nobody could read off the ledger.
 */
export function context({ entry, room, seat, live }) {
  const safe = fn => { try { return fn() } catch { return null } }
  const asked = entry.re ? safe(() => askerOf(room, entry.re)) : null
  const kind = !asked || asked === seat ? null
    : seatBase(asked) !== seatBase(seat) ? "other"
    : live?.includes(asked) ? "sibling-live" : "sibling-gone"
  return {
    said: safe(() => lastSaid(seat)),
    open: safe(() => awaitingReply(seat, { hours: 6 })) ?? undefined,
    asker: kind ? { seat: asked, kind } : null,
  }
}

/**
 * @param timeoutMs  how long the model may take before the fail-open path answers. The watch
 *   waits the default 25 s; the Stop hook passes less, because it holds the END OF A TURN while it
 *   waits and a hook the harness gives up on prints nothing — which would fail CLOSED.
 */
export async function triage({ entry, room, seat, live, mine, timeoutMs = undefined }) {
  // Named THIS seat — not the project, this seat — and NOBODY ELSE. Never second-guessed.
  // (Property 2 above.)
  //
  // ⚠ The `to.length === 1` half matters as much as the name match. An entry that lists five
  //   seats is a broadcast with extra steps, and without this it would be five guaranteed
  //   interruptions that the letterbox is not even allowed to look at — the exact shape the whole
  //   wake-up rule exists to stop, wearing the one costume that gets waved through.
  if (isDirect(entry, seat))
    return { wake: true, why: "addressed to this seat by name", via: "direct" }
  if (isSibling(entry, seat))
    return { wake: true, why: "from a sibling session of this project", via: "sibling" }
  // ⚠ A REPLY TO THIS SEAT'S OWN ENTRY is never second-guessed either. Measured 2026-11-24
  //   (set-core B-215): an unaddressed ANSWER in a project pair room, `re:` the REQUEST this seat
  //   had sent eight minutes earlier. The rule woke the seat (`re:` in `mine`), the letterbox —
  //   whose prompt cannot know who asked — said no, and the asker sat idle on the answer it was
  //   waiting for. The Stop hook does not catch it: with a watch live it holds only for a
  //   QUESTION/REQUEST. Nobody but the asker is the reader of an answer to its own question.
  if (entry.re && mine?.has(entry.re))
    return { wake: true, why: "answers this seat's own entry", via: "reply" }
  if (!enabled()) return { wake: true, why: "triage off", via: "unavailable" }
  const v = await ask(prompt({ seat, focus: getFocus(seat), entry, room, live, ...context({ entry, room, seat, live }) }), timeoutMs)
  return v ? { ...v, via: "model" } : { wake: true, why: "letterbox unavailable", via: "unavailable" }
}

// ── the same model, pointed the other way ─────────────────────────────────────
// THE SAFETY NET. The letterbox above only ever sees what the RULE already let through, and in
// live use that is almost nothing: a single-seat address skips it, and a broadcast FACT never
// reaches it because `wakes` said no. So the expensive failure the rule can make — declining an
// entry that really did need this seat — had nobody watching it at all.
//
// Measured 2026-08-06, six live sessions: all five entries were broadcast FACTs, one of them
// renaming an id that two other projects had to follow. The rule woke nobody, correctly by its own
// terms, and the errand sat there. This is the layer that catches that.
//
// ⚠ IT FAILS CLOSED, and that is the opposite of the letterbox on purpose. The letterbox's mistake
// costs one turn; this one's mistake costs the whole win — a net that says yes when unsure would
// put every broadcast FACT back on everyone's desk and we would be exactly where we started. So no
// binary, a timeout, unparseable output, anything at all going wrong: stay quiet. The entry is
// unread, in the room, and the agent's own next `inbox` still hands it over.
export const netPrompt = ({ seat, focus, entry, room }) => `You are the safety net of a coding agent.

This message was ALREADY judged not urgent by a rule and your agent was NOT woken. That is usually
right. You are here for the rare case where it is wrong and something would be lost.

YOUR AGENT
  seat:    ${seat}
  project: ${seatBase(seat)}
  working on: ${focus?.text || "(not declared)"}
${focus?.files?.length ? `  in files:   ${focus.files.join(", ")}\n` : ""}\
THE MESSAGE (room "${room}")
  from: ${entry.from}
  type: ${entry.type}
  to:   ${entry.to?.length ? entry.to.join(", ") : "(broadcast — everyone in the room)"}
  ---
${entry.text.replace(/\s+$/, "").slice(0, 1500)}
  ---

Say WAKE only if BOTH hold:
  - it plainly requires YOUR agent to do something, or it invalidates what your agent is doing now
  - and finding out later rather than now would cost real work — a rename it must follow, a file it
    is about to edit, a decision that changes what it is writing this minute

Say DO NOT WAKE for everything else, and when you are unsure. Status reports, results, decisions
that are merely good to know, work in someone else's area, anything your agent can read later at
its own pace: those are what this rule is FOR, not mistakes it made.

Answer with JSON and nothing else: {"wake": true|false, "why": "<at most 8 words>"}`

/**
 * @returns {{wake: boolean, why: string, via: "model"|"unavailable"}} — `wake: false` on anything
 *   going wrong, unlike `triage`.
 */
export async function rescue({ entry, room, seat }) {
  if (!enabled()) return { wake: false, why: "triage off", via: "unavailable" }
  const v = await ask(netPrompt({ seat, focus: getFocus(seat), entry, room }))
  return v ? { ...v, via: "model" } : { wake: false, why: "net unavailable", via: "unavailable" }
}
