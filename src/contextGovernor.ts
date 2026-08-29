// Stage 2: the context governor.
//
// Stage 1 made vibeLM's accounting true — it can now say, with the model's own tokenizer, how many
// tokens the prompt costs and how many the window actually affords. But a prompt preprocessor can
// only ever *advise*: `ctl.pullHistory()` hands back a mutable COPY, so nothing a preprocessor does
// removes a single token from what the host sends. Deciding what the model sees requires owning the
// generation loop, and that means `withPredictionLoopHandler`.
//
// That hook is the one that produced the v0.2.9–0.2.11 regression: taking the loop also takes over
// rendering, reasoning-channel routing and tool-call parsing, all of which LM Studio does for free
// otherwise. Everything here is therefore built around three rules:
//
//   1. OFF BY DEFAULT. The gate lives in vibeLM's own config.json (`"contextGovernor": true`),
//      not in the plugin settings UI, because the registration decision is made in main() — before
//      any ProcessingController exists, and getPluginConfig only exists on one of those. Changing
//      it takes effect on the next plugin start.
//   2. FAIL OPEN. A throw while registering falls back to the tools provider (see src/index.ts).
//      A throw *inside* a turn cannot re-register anything — the hook is one-shot — so it falls
//      back to `runUngoverned`, which is the default loop's behaviour: untouched history, same
//      tools, same fragment routing.
//   3. ROUTE FRAGMENTS BY `reasoningType`, NEVER BY REGEX. `stripModelArtifacts`'s THINK_BLOCK
//      regex needs both tags in one string; streaming delivers `<think>`, the reasoning prose and
//      `</think>` as separate fragments, so buffered-text cleanup cannot fix what routing gets
//      wrong. See `fragmentChannel` and its test.
import { Chat, type ChatMessage, type LMStudioClient } from "@lmstudio/sdk";
import { createHash } from "crypto";
import { readConfigSync } from "./dataPaths";
import {
  COMPACT_CONTEXT_SAFETY_MARGIN,
  MANAGED_CONTEXT_MARKER,
  calibrateAgainstMeasuredPrompt,
  compactionBand,
  countPromptTokens,
  estimateTokens,
  getLoadedModelArch,
  HEAD_BUDGET_RATIO,
  estimateCharsFromTokens,
  measureToolSchemaTokens,
  recordPromptMeasurement,
  resolveEffectiveContextWindow,
} from "./contextBudget";
import {
  activeSessionIdForGovernor,
  buildGovernorDigest,
  buildGovernorPinnedHead,
  governorMaxPredictionRounds,
  publishBudgetSettings,
  toolsProvider,
  type BudgetSettings,
} from "./toolsProvider";

/**
 * Same choice, and same reasoning, as the vibe_bridge tick: the governed view is
 * `[system, pinned head, summaries, verbatim tail]`, and `truncateMiddle` is the only policy that
 * drops from the middle rather than from the head this module exists to protect. `stopAtLimit`
 * would turn an overflow into a hard error mid-answer.
 */
export const CONTEXT_GOVERNOR_OVERFLOW_POLICY = "truncateMiddle" as const;

/** How many messages go into one summarizable chunk of the middle. */
export const CHUNK_MESSAGES = 6;

/** Share of the governed budget the chunk summaries may occupy; the rest is verbatim tail. */
export const SUMMARY_BUDGET_RATIO = 0.25;

/** Share of the governed budget the journal-derived session digest may occupy. */
export const DIGEST_BUDGET_RATIO = 0.15;

/** Chars kept per message when summarizing a chunk extractively. */
const SUMMARY_CHARS_PER_MESSAGE = 220;

/** Ceiling on re-governing passes within one turn, so growth can never ping-pong forever. */
const MAX_GOVERNING_PASSES = 3;

// ---------------------------------------------------------------------------------------------
// The gate.

/**
 * Whether the governor is enabled. Read from vibeLM's own config.json, and deliberately not from
 * the plugin settings schematics: `main()` has to decide which hook to register before any
 * per-request controller exists, and `getPluginConfig` only lives on those controllers.
 *
 * Any failure to read the file means "off" — the safe direction for an experimental hook.
 */
export function isContextGovernorEnabled(): boolean {
  try {
    return readConfigSync().contextGovernor === true;
  } catch (err) {
    console.error("[ContextGovernor] Could not read the gate from config.json; staying off:", err);
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Fragment routing — the primary risk.

export type FragmentChannel = "visible" | "reasoning";

/**
 * Where a streamed fragment belongs. Only `reasoningType: "none"` is visible assistant text.
 *
 * `"reasoning"` is the model's thinking prose; `"reasoningStartTag"`/`"reasoningEndTag"` are the
 * literal `<think>`/`</think>` delimiters, which arrive as their own fragments. Rendering any of
 * the three into the chat bubble is exactly the v0.2.9–0.2.11 regression.
 *
 * Unknown values are treated as reasoning: a fragment type this build has never heard of is far
 * likelier to be a new non-answer channel than a new kind of answer, and being wrong in that
 * direction hides text rather than leaking scaffolding into the user's chat.
 */
export function fragmentChannel(fragment: { reasoningType?: string } | null | undefined): FragmentChannel {
  return fragment?.reasoningType === "none" ? "visible" : "reasoning";
}

// ---------------------------------------------------------------------------------------------
// Chunk summaries.

export type GovernedMessage = {
  role: string;
  text: string;
  /** Tool names requested or answered by this message, when it carries any. */
  toolNames?: string[];
};

const chunkSummaryCache = new Map<string, string>();

function chunkFingerprint(messages: ReadonlyArray<GovernedMessage>): string {
  const payload = messages.map((m) => `${m.role}:${m.text}`).join("\n--\n");
  return createHash("sha1").update(payload).digest("hex");
}

function condense(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/**
 * A summary of one chunk of the middle.
 *
 * Extractive rather than model-generated, on purpose. Summarizing with the model would mean an
 * extra prediction inside a hook that already owns the whole loop: another failure surface, another
 * round trip before the user sees a token, and a summary whose content changes run to run. This is
 * deterministic, costs nothing, and is cacheable — which matters because the middle is re-summarized
 * on every turn that stays over pressure.
 *
 * Cached by content hash, and always derived from the original messages: a summary is never
 * summarized again, so nothing degrades generation over generation.
 */
export function summarizeChunk(messages: ReadonlyArray<GovernedMessage>): string {
  if (messages.length === 0) return "";
  const key = chunkFingerprint(messages);
  const cached = chunkSummaryCache.get(key);
  if (cached !== undefined) return cached;

  const lines: string[] = [];
  for (const message of messages) {
    const tools = message.toolNames?.length ? ` (${message.toolNames.join(", ")})` : "";
    const body = condense(message.text, SUMMARY_CHARS_PER_MESSAGE);
    if (!body && !tools) continue;
    lines.push(`  - ${message.role}${tools}: ${body}`);
  }
  const summary = lines.join("\n");
  chunkSummaryCache.set(key, summary);
  return summary;
}

/** Test seam — chunk summaries are memoised by content hash for the life of the process. */
export function __resetChunkSummaryCacheForTests(): void {
  chunkSummaryCache.clear();
}

// ---------------------------------------------------------------------------------------------
// The view planner.

export type GovernedPlan = {
  /** Index into `messages` where the verbatim tail starts — always a user turn when one exists. */
  tailStart: number;
  /**
   * Where the verbatim tail resumes after the in-turn gap. `tailStart + 1` when there is no gap;
   * anything larger means `[tailStart + 1, tailResumeAt)` was condensed into `summaryBlock` because
   * the current request alone overran the budget.
   */
  tailResumeAt: number;
  /** Summaries of everything before `tailStart`, already wrapped as a managed-context block. */
  summaryBlock: string | null;
  /** Chunks that did not fit even the summary budget, oldest-first. */
  droppedChunks: number;
  /** What the planner believes the whole view costs, fixed part included. */
  estimatedTokens: number;
  /**
   * Bounded replacement text, by index into `messages`, for any message too large to send whole.
   * Assembly must use this in place of the message's own content — without it the view is not
   * bounded, whatever the rest of the plan says.
   */
  boundedText: Map<number, string>;
};

/**
 * Decides what the model sees, as a pure function of the message list and a token budget.
 *
 * Sizing runs against the compaction FLOOR, not the trigger: compacting down to the line that
 * triggered compaction guarantees the next turn triggers it again. The gap between the two is the
 * hysteresis Stage 1 introduced, and this is the place it pays off.
 *
 * Invariants:
 *   - the newest message always survives, whatever it costs — a view without the user's current
 *     turn is worse than an over-budget one;
 *   - the tail never begins with an orphaned tool result, which most chat templates reject.
 */
/**
 * Bound a single message to a token budget, keeping its head and its tail.
 *
 * This is the governor-side half of `truncateMiddle`. The constant of that name is the policy handed
 * to `.act`, which is the ENGINE's overflow behaviour: when the prompt is over the window the engine
 * cuts the middle of the whole prompt, blindly and silently, discarding the head/summary/tail
 * structure the governor just built. Relying on it is not a bound, it is a loss of control.
 *
 * The head/tail split is not cosmetic: a tool result states what it is at the top (a page title, a
 * file header, an error) and what it concluded at the bottom, and both survive here. What goes is
 * the middle, with a marker that says so — a model that can see it was truncated can ask for a
 * narrower slice, which a silent cut never allows.
 */
export function truncateMessageToBudget(
  text: string,
  maxTokens: number,
  count: (text: string) => number = estimateTokens,
): string {
  if (maxTokens <= 0 || count(text) <= maxTokens) return text;
  // Two thirds head, one third tail: the top of a result carries more identifying information than
  // the bottom, but a bottom-only elision would hide the conclusion of a long command's output.
  const budgetChars = estimateCharsFromTokens(maxTokens);
  const marker = `\n\n[… ${count(text) - maxTokens} tokens elided by the context governor — request a narrower slice if you need the middle …]\n\n`;
  const room = Math.max(0, budgetChars - marker.length);
  if (room === 0) return marker.trim();
  const headChars = Math.floor(room * 0.67);
  const tailChars = room - headChars;
  return `${text.slice(0, headChars)}${marker}${text.slice(text.length - tailChars)}`;
}

export function planGovernedView(
  messages: ReadonlyArray<GovernedMessage>,
  opts: {
    fixedTokens: number;
    targetTokens: number;
    countTokens?: (text: string) => number;
  },
): GovernedPlan {
  const count = opts.countTokens ?? estimateTokens;
  const available = Math.max(0, opts.targetTokens - opts.fixedTokens);
  const summaryBudget = Math.floor(available * SUMMARY_BUDGET_RATIO);
  const tailBudget = available - summaryBudget;

  // No single message may exceed the tail budget.
  //
  // "The newest message always survives, whatever it costs" was the old invariant, and it is the one
  // thing that can defeat every other bound here: one `read_file` on a large file, or one
  // `bash_terminal` dump, is emitted whole and the view is over budget no matter how ruthlessly the
  // history was condensed. Measured: a 40k-token tool result planned to 45,014 tokens against an
  // 8192-token window, and a 4096-token web_fetch result — the well-behaved case, the only tool that
  // caps itself — planned to 9,108 and breached live at 9,223.
  //
  // The message still survives; it survives BOUNDED. `boundedText` is what assembly must send.
  const boundedText = new Map<number, string>();
  for (let i = 0; i < messages.length; i++) {
    // A tool-call REQUEST is never truncated: its text is a synthetic `name(args)` rendering, and
    // cutting it would misstate what was called. Requests are small; results are what overrun.
    if (messages[i].role === "assistant" && messages[i].toolNames?.length) continue;
    if (count(messages[i].text) <= tailBudget) continue;
    boundedText.set(i, truncateMessageToBudget(messages[i].text, tailBudget, count));
  }
  const textAt = (i: number) => boundedText.get(i) ?? messages[i].text;
  const costAt = (i: number) => count(textAt(i));

  // Verbatim tail, newest-first until the budget is spent. The `tailStart !== messages.length`
  // clause keeps the newest message even when it alone fills the budget — bounded, now, so that
  // "keep it" can no longer mean "exceed the window".
  let tailStart = messages.length;
  let tailTokens = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const cost = costAt(i);
    if (tailTokens + cost > tailBudget && tailStart !== messages.length) break;
    tailTokens += cost;
    tailStart = i;
    if (tailTokens >= tailBudget) break;
  }

  // The tail must open on a user turn.
  //
  // Chat templates anchor the transcript on the user's query, and reject one that opens mid-exchange.
  // Verified against qwen3.5 through `.act`: `[system, system, system, user]` renders, and so does a
  // tail opening on a tool result *if* its request is there — but `[assistant, user]` raises
  // "No user query found in messages." even though a user turn is present. Everything above the tail
  // is a system message (the head, the digest, the condensed middle), so whatever the tail opens on
  // is the first non-system message the template sees. Opening on the last thing the user actually
  // asked for is the only shape that is always valid, and it keeps the request that the tail's tool
  // work belongs to.
  if (tailStart < messages.length && messages[tailStart].role !== "user") {
    let opener = -1;
    for (let i = tailStart; i >= 0; i--) {
      if (messages[i].role === "user") {
        opener = i;
        break;
      }
    }
    if (opener >= 0) {
      for (let i = opener; i < tailStart; i++) tailTokens += costAt(i);
      tailStart = opener;
    } else {
      // Nothing before the tail is a user turn either: give up the oldest part of the tail rather
      // than send a transcript the template will refuse.
      for (let i = tailStart; i < messages.length; i++) {
        if (messages[i].role !== "user") continue;
        for (let j = tailStart; j < i; j++) tailTokens -= costAt(j);
        tailStart = i;
        break;
      }
    }
  }

  // One request can be bigger than the whole budget.
  //
  // Opening the tail on the user's turn keeps the request its tool work belongs to — but on a long
  // agentic turn that tool work *is* the overrun, and it cannot be condensed as "earlier history"
  // because it belongs to the message being answered. Left alone the tail grows with the turn: an
  // 8192-token budget measured a 9981-token history and still sent 8899 tokens. So the inside of the
  // current turn gets the same treatment as the rest: keep the request, keep the newest exchanges
  // verbatim, condense what is between them. The gap never resumes on a tool result whose request
  // was just condensed away.
  let tailResumeAt = tailStart + 1;
  let inTurnCondensed: GovernedMessage[] = [];
  if (tailTokens > tailBudget && messages.length - tailStart > 2) {
    const openerCost = costAt(tailStart);
    const suffixBudget = Math.max(0, tailBudget - openerCost);
    let resume = messages.length;
    let suffixTokens = 0;
    for (let i = messages.length - 1; i > tailStart; i--) {
      const cost = costAt(i);
      if (suffixTokens + cost > suffixBudget && resume !== messages.length) break;
      suffixTokens += cost;
      resume = i;
      if (suffixTokens >= suffixBudget) break;
    }
    while (resume > tailStart + 1 && messages[resume].role === "tool") {
      resume--;
      suffixTokens += costAt(resume);
    }
    if (resume > tailStart + 1) {
      tailResumeAt = resume;
      inTurnCondensed = messages.slice(tailStart + 1, resume);
      tailTokens = openerCost + suffixTokens;
    }
  }

  // Newest chunks first: when the summary budget runs out it is the oldest material that goes.
  const condense = (range: ReadonlyArray<GovernedMessage>, budget: number, keepNewest = false) => {
    const chunks: GovernedMessage[][] = [];
    for (let i = 0; i < range.length; i += CHUNK_MESSAGES) chunks.push(range.slice(i, i + CHUNK_MESSAGES));
    const kept: string[] = [];
    let tokens = 0;
    let dropped = 0;
    for (let i = chunks.length - 1; i >= 0; i--) {
      const summary = summarizeChunk(chunks[i]);
      if (!summary) continue;
      const cost = count(summary);
      // For the current turn the newest chunk survives whatever it costs: a budget too small for even
      // one chunk would otherwise condense the work on the live request into silence. Older history
      // has no such claim — what it drops is already reported as `droppedChunks`.
      if (tokens + cost > budget && (kept.length > 0 || !keepNewest)) {
        dropped = i + 1;
        break;
      }
      kept.unshift(summary);
      tokens += cost;
    }
    return { text: kept.join("\n"), tokens, dropped };
  };

  // The current turn's own work is summarized first and against half the budget: it is the most
  // relevant thing being condensed, and whatever it does not spend still goes to the history.
  const inTurn = inTurnCondensed.length
    ? condense(inTurnCondensed, Math.floor(summaryBudget * 0.5), true)
    : { text: "", tokens: 0, dropped: 0 };
  const history = condense(messages.slice(0, tailStart), summaryBudget - inTurn.tokens);
  const summaryTokens = inTurn.tokens + history.tokens;
  const droppedChunks = history.dropped;

  // The in-turn condensation rides in the same block rather than being spliced between the user's
  // request and the tail: a system message in the middle of a transcript is a template risk for no
  // gain, and this text is already labelled for what it is.
  const sections = [
    history.text
      ? `[Earlier in this conversation — condensed, oldest first${droppedChunks > 0 ? `; ${droppedChunks} still older chunk(s) dropped` : ""}. Treat as established, do not restate:]\n${history.text}`
      : "",
    inTurn.text
      ? `[Work already done on the request below — completed, do not repeat${inTurn.dropped > 0 ? `; ${inTurn.dropped} earlier chunk(s) of it dropped` : ""}:]\n${inTurn.text}`
      : "",
  ].filter(Boolean);

  const summaryBlock = sections.length ? `${MANAGED_CONTEXT_MARKER}\n${sections.join("\n")}` : null;

  return {
    tailStart,
    tailResumeAt,
    summaryBlock,
    droppedChunks,
    boundedText,
    estimatedTokens: opts.fixedTokens + tailTokens + summaryTokens,
  };
}

// ---------------------------------------------------------------------------------------------
// Turning a Chat into the governed view.

/**
 * Append a ChatMessage to a Chat without relying on `instanceof`.
 *
 * `Chat.append(message)` delegates to `ChatMessage.from()`, whose first branch is
 * `initializer instanceof ChatMessage`. That check is identity-based, so a message produced by a
 * *different* copy of @lmstudio/sdk (the package ships both index.cjs and index.mjs, and a process
 * that reaches it through both specifiers holds two unrelated classes) falls through to the
 * `ChatMessageInput` branch instead — where `role` and `content` are read as plain properties,
 * which a ChatMessage does not have. The message is silently replaced by an empty `user` turn.
 *
 * Appending the raw `ChatMessageData` takes the branch that cannot be confused: content is an
 * array, so it is used as-is, tool-call requests and results included. The clone matters because
 * that branch does not copy — without it the new chat would alias the caller's history.
 */
function appendMessage(chat: Chat, message: any): void {
  const raw = typeof message?.getRaw === "function" ? message.getRaw() : null;
  if (raw && Array.isArray(raw.content)) {
    chat.append(JSON.parse(JSON.stringify(raw)));
    return;
  }
  // No raw data reachable: keep the role and the text, which is all the planner ever measured.
  const role = typeof message?.getRole === "function" ? message.getRole() : "user";
  const body = typeof message?.getText === "function" ? message.getText() : String(message ?? "");
  chat.append({ role, content: [{ type: "text", text: body }] } as any);
}

/**
 * Append a message whose oversized content has been replaced by its bounded form.
 *
 * The rewrite is done on the raw content parts rather than by building a fresh text message, so a
 * tool result stays a `toolCallResult` with its `toolCallId` intact. Dropping to a plain text turn
 * here would orphan the assistant's tool-call request and the template would reject the transcript —
 * the same class of failure the tail-opener rule exists to prevent.
 *
 * The bounded text replaces the FIRST text-bearing part and the rest are emptied: the planner
 * measured the message as one blob, so re-splitting it across parts would not match what was
 * budgeted.
 */
function appendBoundedMessage(chat: Chat, message: any, bounded: string): void {
  const raw = typeof message?.getRaw === "function" ? message.getRaw() : null;
  if (!raw || !Array.isArray(raw.content)) {
    const role = typeof message?.getRole === "function" ? message.getRole() : "user";
    chat.append({ role, content: [{ type: "text", text: bounded }] } as any);
    return;
  }
  const clone = JSON.parse(JSON.stringify(raw));
  let placed = false;
  for (const part of clone.content) {
    if (part?.type === "text") {
      part.text = placed ? "" : bounded;
      placed = true;
    } else if (part?.type === "toolCallResult") {
      part.content = placed ? "" : bounded;
      placed = true;
    }
  }
  // Nothing text-bearing to rewrite (a pure tool-call request): send it untouched — the planner
  // never bounds those.
  chat.append(placed ? clone : JSON.parse(JSON.stringify(raw)));
}

/**
 * The plain `ChatHistoryData` behind a Chat — what to hand any SDK call that takes a chat.
 *
 * Same identity trap as `appendMessage`, one level up: `applyPromptTemplate(chat)` and `act(chat)`
 * both run `Chat.from(chat)`, whose fast path is `initializer instanceof Chat`. When the chat was
 * built by a *different* copy of @lmstudio/sdk than the model handle came from — the plugin's
 * bundled copy vs the host's, or index.cjs vs index.mjs in the same process — that check fails and
 * the object is reparsed as a chat *initializer*, which loses every message. The engine then gets a
 * prompt with no user turn and the template raises "No user query found in messages.".
 *
 * Passing the raw data instead lets the receiving copy parse it in its own realm, which always works.
 */
function asChatData(chat: any): any {
  return typeof chat?.getRaw === "function" ? chat.getRaw() : chat;
}

/** The projection of a ChatMessage the planner works on. */
export function toGovernedMessage(message: ChatMessage): GovernedMessage {
  // Tool names are what makes a condensed tool exchange still readable: "assistant (read_file)"
  // says what happened even when the arguments and the result are gone.
  const toolNames = (message.getToolCallRequests?.() ?? [])
    .map((request: any) => request?.name)
    .filter((name: unknown): name is string => typeof name === "string" && name.length > 0);
  return {
    role: message.getRole(),
    text: messageText(message),
    ...(toolNames.length ? { toolNames } : {}),
  };
}

/**
 * Every character the message will cost in the prompt, not just its prose.
 *
 * `getText()` returns only the `text` parts, so a `tool` message — whose whole payload is a
 * `toolCallResult` part — measures as the empty string. That is exactly backwards: tool results are
 * usually the largest thing in an agentic history (a file read, a search, a shell transcript), and
 * a planner that scores them at zero will happily keep a 4k-token result in the "tail" and drop
 * real conversation instead, then report a view a fraction of its true size.
 */
function messageText(message: any): string {
  const parts = typeof message?.getRaw === "function" ? message.getRaw()?.content : null;
  if (!Array.isArray(parts)) return message?.getText?.() ?? "";
  return parts
    .map((part: any) => {
      if (part?.type === "text") return part.text ?? "";
      if (part?.type === "toolCallResult") return part.content ?? "";
      if (part?.type === "toolCallRequest") {
        const request = part.toolCallRequest ?? {};
        return `${request.name ?? "tool"}(${safeArgs(request.arguments)})`;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function safeArgs(args: unknown): string {
  if (args === undefined || args === null) return "";
  try {
    return typeof args === "string" ? args : JSON.stringify(args);
  } catch {
    return String(args);
  }
}

/**
 * How much of the compaction floor the pinned head may take.
 *
 * Sized against the floor the rebuilt view is aimed at, not against the whole window — which is what
 * `headBudgetChars` does. 20% of an 8k window is 1638 tokens, more than the entire 1355-token floor:
 * the head alone eats the budget, the plan is left with no room for a tail beyond the one message
 * that always survives, and the rebuild lands *above* the trigger it was supposed to clear. The next
 * turn then compacts again immediately and the hysteresis band the two thresholds exist to create is
 * gone.
 */
export function governorHeadBudgetChars(compactDownToTokens: number): number {
  return estimateCharsFromTokens(Math.max(64, Math.floor(compactDownToTokens * HEAD_BUDGET_RATIO)));
}

export type GovernedView = {
  chat: Chat;
  governed: boolean;
  /** The measured size of the history that was handed in. */
  promptTokens: number;
  /** The size of the view actually sent — equal to promptTokens when nothing was condensed. */
  viewTokens: number;
  exact: boolean;
  hardLimitTokens: number;
  compactAtTokens: number;
  compactDownToTokens: number;
  droppedChunks: number;
  summarizedMessages: number;
};

/**
 * Measures the real prompt and, only if it is over the compaction trigger, rebuilds it as
 * `[system … , pinned head, chunk summaries, verbatim tail]`.
 *
 * Under the trigger the history is passed through byte-for-byte. That is deliberate: the governed
 * view is a lossy transform, and there is no reason to pay for it while the window has room.
 */
export async function buildGovernedView(
  ctl: any,
  history: Chat,
  tools: ReadonlyArray<any>,
  settings: BudgetSettings,
): Promise<GovernedView> {
  const window = await resolveEffectiveContextWindow(ctl, settings.contextLength);
  const deductions = {
    reservedOutputTokens: settings.reservedOutputTokens,
    toolSchemaTokens: measureToolSchemaTokens(tools),
    safetyMargin: COMPACT_CONTEXT_SAFETY_MARGIN,
  };
  const band = compactionBand(window, deductions, settings.compactionThreshold, settings.compactionFloor);

  const measured = await countPromptTokens(ctl, history);
  recordPromptMeasurement(activeSessionIdForGovernor(), measured.tokens, measured.exact);

  const base = {
    promptTokens: measured.tokens,
    exact: measured.exact,
    hardLimitTokens: band.hardLimitTokens,
    compactAtTokens: band.compactAtTokens,
    compactDownToTokens: band.compactDownToTokens,
  };

  if (measured.tokens <= band.compactAtTokens) {
    return { ...base, chat: history, governed: false, viewTokens: measured.tokens, droppedChunks: 0, summarizedMessages: 0 };
  }

  const all = history.getMessagesArray();
  const systemMessages = all.filter((m) => m.getRole() === "system");
  const rest = all.filter((m) => m.getRole() !== "system");
  const pinnedHead = await buildGovernorPinnedHead(ctl, governorHeadBudgetChars(band.compactDownToTokens));
  // What the condensed middle is standing in for, taken from vibeLM's own turn journal rather than
  // from the chat — so the tool work that is about to be summarized away is still stated plainly.
  const digest = buildGovernorDigest(Math.floor(band.compactDownToTokens * DIGEST_BUDGET_RATIO));

  const fixedText = [...systemMessages.map((m) => messageText(m)), pinnedHead ?? "", digest ?? ""].filter(Boolean).join("\n");
  const plan = planGovernedView(rest.map(toGovernedMessage), {
    fixedTokens: estimateTokens(fixedText),
    targetTokens: band.compactDownToTokens,
  });

  const chat = Chat.from([]);
  for (const message of systemMessages) appendMessage(chat, message);
  if (pinnedHead) chat.append("system", pinnedHead);
  if (digest) chat.append("system", digest);
  if (plan.summaryBlock) chat.append("system", plan.summaryBlock);
  // The opener, then whatever survived the in-turn gap. With no gap `tailResumeAt` is `tailStart + 1`
  // and this is exactly `rest.slice(plan.tailStart)`.
  const appendGoverned = (index: number) => {
    const bounded = plan.boundedText.get(index);
    if (bounded === undefined) appendMessage(chat, rest[index]);
    else appendBoundedMessage(chat, rest[index], bounded);
  };
  if (plan.tailStart < rest.length) appendGoverned(plan.tailStart);
  for (let i = plan.tailResumeAt; i < rest.length; i++) appendGoverned(i);

  console.log(
    `[ContextGovernor] ${measured.tokens} tokens (${measured.exact ? "measured" : "estimated"}) over the ${band.compactAtTokens} trigger; rebuilt to ~${plan.estimatedTokens} against a ${band.compactDownToTokens} floor — ${plan.tailStart} message(s) condensed${plan.tailResumeAt > plan.tailStart + 1 ? ` (plus ${plan.tailResumeAt - plan.tailStart - 1} inside the current turn)` : ""}, ${plan.droppedChunks} chunk(s) dropped.`,
  );

  return { ...base, chat, governed: true, viewTokens: plan.estimatedTokens, droppedChunks: plan.droppedChunks, summarizedMessages: plan.tailStart };
}

// ---------------------------------------------------------------------------------------------
// The loop.

/**
 * The plugin's generation loop when the governor is on.
 *
 * Rounds are driven by a single `.act` rather than one call per round: `maxPredictionRounds: 1`
 * would make that round the LAST round, and the SDK forbids tool use in a last round — the model
 * would lose every tool. Re-governing therefore happens between `.act` calls, triggered by growth
 * detected in `onRoundEnd`: the act is aborted, the messages it produced are folded into the view,
 * the view is rebuilt, and generation resumes.
 */
export async function runContextGovernor(ctl: any, client?: LMStudioClient | null): Promise<void> {
  const tools = await toolsProvider(ctl, client ?? null);
  const settings = publishBudgetSettings(ctl);
  const history = await ctl.pullHistory();
  // Owned here rather than inside governedAct so a fallback can still close it out — a status left
  // spinning after the answer has been written reads as a hung turn.
  const status = safeStatus(ctl);

  try {
    await governedAct(ctl, history, tools, settings, status);
  } catch (err) {
    if (isAbort(err)) {
      status?.remove();
      throw err;
    }
    // Rule 2: fail open. The hook cannot be un-registered mid-session, so "fall back" here means
    // reproducing what the default loop would have done — untouched history, same tools.
    console.error("[ContextGovernor] Governing failed; falling back to the ungoverned loop:", err);
    status?.setState({ status: "error", text: "Context governing failed — answering with the full history." });
    await runUngoverned(ctl, history, tools);
  }
}

async function governedAct(
  ctl: any,
  history: Chat,
  tools: ReadonlyArray<any>,
  settings: BudgetSettings,
  status: ReturnType<typeof safeStatus>,
): Promise<void> {
  const source = await ctl.tokenSource();
  const calibrationKey = (await getLoadedModelArch()) || "default";
  const sessionId = activeSessionIdForGovernor();

  // The live meter. `tokensCount` is per-fragment and individually approximate, but the SDK
  // documents the accumulated sum as a usable live count.
  let generatedTokens = 0;

  let working = history;
  // Rounds are counted across the whole turn, not per `.act`: a re-governing pass resumes the same
  // turn, so it must not hand the model a fresh allowance of tool rounds.
  const totalRounds = governorMaxPredictionRounds();
  let roundsUsed = 0;

  for (let pass = 0; pass < MAX_GOVERNING_PASSES; pass++) {
    ctl.guardAbort();
    const view = await buildGovernedView(ctl, working, tools, settings);
    status?.setText(meterText(view, generatedTokens));

    const produced: ChatMessage[] = [];
    const regovern = new AbortController();
    let regoverning = false;

    const block = ctl.createContentBlock();
    let predicted = view.promptTokens;

    try {
      await source.act(asChatData(view.chat), tools as Array<any>, {
        // At least 2: `.act` forbids tool use in the LAST round, so a limit of 1 would silently
        // strip every tool from the model.
        maxPredictionRounds: Math.max(2, totalRounds - roundsUsed),
        signal: regovern.signal,
        contextOverflowPolicy: CONTEXT_GOVERNOR_OVERFLOW_POLICY,
        onPredictionFragment: (fragment: any) => {
          generatedTokens += fragment?.tokensCount ?? 0;
          if (fragmentChannel(fragment) !== "visible") return;
          block.appendText(fragment.content, { tokensCount: fragment.tokensCount });
        },
        onMessage: (message: ChatMessage) => {
          produced.push(message);
        },
        onRoundEnd: () => {
          roundsUsed++;
          status?.setText(meterText(view, generatedTokens));
          // Growth inside the act is the case a pre-flight view cannot cover: a single web_fetch
          // result can add more than the whole conversation was worth. Estimating is enough here —
          // the exact count is taken again when the view is rebuilt.
          const grown = view.viewTokens + estimateTokens(produced.map((m) => messageText(m)).join("\n"));
          if (grown > view.hardLimitTokens && pass < MAX_GOVERNING_PASSES - 1 && totalRounds - roundsUsed > 1) {
            regoverning = true;
            regovern.abort();
          }
        },
        onPredictionCompleted: (result: any) => {
          const measured = result?.stats?.promptTokensCount;
          if (typeof measured !== "number" || measured <= 0) return;
          recordPromptMeasurement(sessionId, measured, true);
          const entry = calibrateAgainstMeasuredPrompt(calibrationKey, predicted, measured);
          if (entry) {
            console.log(`[ContextGovernor] Prompt calibration for ${calibrationKey}: predicted ${predicted}, measured ${measured}, ratio now ${entry.ratio.toFixed(3)} (${entry.samples} samples)`);
          }
          // Later rounds in this act carry the earlier rounds' messages, so the next comparison is
          // against what the engine last reported rather than the pre-flight number.
          predicted = measured;
        },
      });
    } catch (err) {
      if (!regoverning) throw err;
    }

    if (!regoverning) {
      status?.setState({ status: "done", text: meterText(view, generatedTokens) });
      return;
    }

    // Fold what the aborted act produced back into the history the next pass will govern.
    // asMutableCopy() rather than Chat.from(): the latter is another identity check on a class that
    // can exist twice in one process — see appendMessage above.
    const next = typeof (working as any).asMutableCopy === "function" ? (working as any).asMutableCopy() : Chat.from(working);
    for (const message of produced) appendMessage(next, message);
    working = next;
    console.log(`[ContextGovernor] Re-governing after round growth (pass ${pass + 1}/${MAX_GOVERNING_PASSES}).`);
  }

  console.warn(`[ContextGovernor] Still over the hard limit after ${MAX_GOVERNING_PASSES} passes; letting the engine's overflow policy finish the turn.`);
  status?.setState({ status: "done", text: `Context still over budget after ${MAX_GOVERNING_PASSES} passes — deferring to the engine's overflow policy.` });
  await runUngoverned(ctl, working, tools);
}

/** What the default loop does: the history exactly as the host holds it, and correct routing. */
async function runUngoverned(ctl: any, history: Chat, tools: ReadonlyArray<any>): Promise<void> {
  const source = await ctl.tokenSource();
  const block = ctl.createContentBlock();
  await source.act(asChatData(history), tools as Array<any>, {
    contextOverflowPolicy: CONTEXT_GOVERNOR_OVERFLOW_POLICY,
    onPredictionFragment: (fragment: any) => {
      if (fragmentChannel(fragment) !== "visible") return;
      block.appendText(fragment.content, { tokensCount: fragment.tokensCount });
    },
  });
}

function meterText(view: GovernedView, generatedTokens: number): string {
  const pct = view.hardLimitTokens > 0 ? Math.round((view.viewTokens / view.hardLimitTokens) * 100) : 0;
  const how = view.exact ? "measured" : "estimated";
  const condensed = view.governed ? `, ${view.summarizedMessages} condensed` : "";
  return `Context ${view.viewTokens}/${view.hardLimitTokens} tokens (${pct}%, ${how}${condensed}) · generated ${generatedTokens}`;
}

function safeStatus(ctl: any) {
  try {
    return ctl.createStatus({ status: "loading", text: "Governing context…" });
  } catch {
    // createStatus is not worth failing a turn over.
    return null;
  }
}

function isAbort(err: unknown): boolean {
  return (err as any)?.name === "AbortError";
}
