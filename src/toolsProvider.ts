import { text, tool, Chat, LMStudioClient, type PromptPreprocessorController, type ToolsProviderController } from "@lmstudio/sdk";
import { z } from "zod";
import { writeFile, appendFile, unlink, mkdir, rm } from "fs/promises";
import { existsSync, readFileSync, readdirSync, statSync, lstatSync, realpathSync, mkdirSync, writeFileSync } from "fs";
import { resolve, dirname, relative, extname } from "path";
import { homedir } from "os";
import { createHash, randomUUID } from "crypto";
import * as math from "mathjs";
import { SessionLog, type MemoryEntry, type SearchMemoryResult, type TurnEntry } from "./sessionLog";
import { configSchematics, DEFAULT_VIBE_BRIDGE_PROMPT, DEFAULT_VIBE_BRIDGE_INTERVAL, DEFAULT_VIBE_BRIDGE_MAX_DURATION } from "./config";
import { DEFAULT_ENABLED_TOOL_NAMES, TOOL_TOGGLES } from "./toolSettings";
import { getDebugProvider } from "./debugProvider";
import { extractContent } from "./webFetch";
import { webSearch } from "./webSearch";
import { CONFIG_PATH, JSONL_CACHE_PATH, RUNTIME_STATE_PATH, readConfigSync, writeConfigSync } from "./dataPaths";
import {
  COMPACT_CONTEXT_SAFETY_MARGIN,
  DEFAULT_COMPACTION_FLOOR,
  DEFAULT_COMPACTION_THRESHOLD,
  DEFAULT_RESERVED_OUTPUT_TOKENS,
  DEFAULT_TOOL_SCHEMA_BUDGET,
  MANAGED_CONTEXT_MARKER,
  applyCalibration,
  buildPromptBudgetReport,
  calibrateAgainstMeasuredPrompt,
  calibrationRatioFor,
  compactionBand,
  countPromptTokens,
  estimateCharsFromTokens,
  estimateTokens,
  getContextWindow,
  getLastPromptMeasurement,
  getLoadedModelArch,
  hardPromptBudgetLimit,
  headBudgetChars,
  makeModelCacheKey,
  measureToolSchemaTokens,
  measureToolSchemaTokensByName,
  normalizeHistoryText,
  recordPromptMeasurement,
  resolveEffectiveContextWindow,
  stripManagedContextBlocks,
  usablePromptTokens,
  type BudgetDeductions,
} from "./contextBudget";

// The budget core lives in ./contextBudget so the Stage 2 governor can share it without importing
// this module (which imports it back). Re-exported here so every existing import site and test seam
// keeps reaching it at the address it always has.
export {
  __resetCalibrationCacheForTests,
  __resetLoadedModelInfoCacheForTests,
  __resetPromptMeasurementForTests,
  __resetToolSchemaTokenCacheForTests,
  __resetTokenSourceCapabilityCacheForTests,
  buildPromptBudgetReport,
  calibrateAgainstMeasuredPrompt,
  calibrationRatioFor,
  compactionBand,
  countPromptTokens,
  estimateCharsFromTokens,
  estimateTokens,
  hardPromptBudgetLimit,
  headBudgetChars,
  measureToolSchemaTokens,
  measureToolSchemaTokensByName,
  parseLoadedModelInfo,
  readTokenCalibration,
  serializeToolSchemas,
  setLoadedModelInfoOverride,
  usablePromptTokens,
} from "./contextBudget";

const LMSTUDIO_API_PORT = process.env.LMSTUDIO_API_PORT || "1234";
const API_BASE = `http://localhost:${LMSTUDIO_API_PORT}`;

/** Per-entry cap on the bridge handover buffer, so one long paste cannot dominate it. */
const BRIDGE_HANDOVER_ENTRY_CHARS = 4000;
const MAX_TOOL_RESULT_CHARS = 500;
const MAX_NON_CODE_RESULT_CHARS = 300;
// A fetched document must never consume most of the model's context by itself. This is an
// estimate rather than tokenizer-exact accounting, but it is deliberately conservative and is
// enforced on the value returned to LM Studio, not just on the session-log copy.
const DEFAULT_WEB_FETCH_MAX_TOKENS = 2048;
const MAX_WEB_FETCH_TOKENS = 4096;
// Importance tiers for how much of a tool result is kept verbatim on the turn log. Flat truncation
// treated a 2 KB file read the same as a one-line failed probe; tiering keeps more of what carries
// information (reads/searches) and less of the noise we already distil into a fact (failures).
const TOOL_RESULT_CHARS_HIGH = 1500;
const TOOL_RESULT_CHARS_LOW = 300;
const HIGH_VALUE_RESULT_TOOLS = new Set([
  "read_file", "search_files", "list_files", "explore_workspace", "web_search",
  "get_config", "get_plan", "list_memories", "search_memory",
]);
const COMPACT_CONTEXT_TRIGGER_TURNS = 5;
const COMPACT_CONTEXT_TRIGGER_RATIO = 0.30;
const COMPACT_CONTEXT_MIN_GAP_TURNS = 3;
const COMPACT_CONTEXT_MAX_RECENT_TURNS = 80;
const COMPACT_CONTEXT_DEFAULT_MAX_TOKENS = 500;
const DEFAULT_MAX_ORCHESTRATOR_TURNS = 50;
// The overflow policy vibeLM sets on its OWN predictions (the vibe_bridge tick). get_config used to
// report a `recommendedOverflowPolicy` that nothing ever applied — advice to a caller that did not
// exist. `truncateMiddle` is the right one here because a tick's chat is [system handover, system
// spine, user directive]: it keeps the system prompt and the first user message, which is exactly
// the pinned head this plugin works to preserve, and cuts from the middle instead.
const BRIDGE_CONTEXT_OVERFLOW_POLICY = "truncateMiddle" as const;

const DEFAULT_REASONING_EFFORT: ReasoningEffort = "off";
// vibe_bridge ticks are a standalone model.act() call outside the main orchestrator, so they
// don't inherit maxOrchestratorTurns. Without their own cap, a model stuck reasoning without
// calling any tool (e.g. looping on "Wait... Actually...") can run unbounded — confirmed live,
// one tick ran 43 minutes with zero tool calls after a set_workspace error it never recovered from.
// Exposed to users as the "Max Thinking Steps" setting (tools.maxThinkingSteps).
const DEFAULT_MAX_THINKING_STEPS = 8;
const VIBE_BRIDGE_TICK_TIMEOUT_MS = 180_000;
const LOOP_WINDOW = 5;
// Semantic (coarse) loop guard. The exact-signature guard only catches a model that repeats an
// identical call verbatim; it misses a model that probes the same shell program with a different
// argument every turn (observed live: 24 consecutive `ls <different node/npm path>` calls, each with
// a distinct signature, so the exact guard never fired). The coarse guard keys shell tools on the
// program name only, so `ls A`, `ls B`, `ls C`… collapse to one signature and trip after a few tries.
const COARSE_LOOP_WINDOW = 6;
const COARSE_LOOP_THRESHOLD = 5;
const SHELL_TOOLS = new Set(["bash_terminal", "ssh_exec"]);
const CHECKPOINT_INTERVAL_MAX = 10;
const CHECKPOINT_INTERVAL_EARLY = 4;
const CONTINUATION_PATTERN = /(?:keep\s+(?:going|working|doing)|continue|go\s+(?:on|ahead)|proceed|carry\s+on|resume|move\s+on|what(?:'s|\sis)\s+next|next\s+step|finish\s+(?:it|the\s+task|the\s+rest)|complete\s+(?:it|the\s+task)|do\s+the\s+rest|pick\s+up\s+where|as\s+you\s+were|same\s+(?:as\s+before|thing)|and\s+then|go\s+ahead|yeah|yes|ok|okay|sure|right)/i;
const readOnlyTools = ["list_files", "read_file", "search_files", "get_current_datetime", "get_config", "list_memories", "search_memory", "get_plan"];
// Thresholds for telling a real mid-conversation restart/roll apart from a genuinely new/different
// chat on a historyFingerprint mismatch (see bootstrapSessionState). Only treat it as a new
// conversation — and skip carrying over the old plan — when the *previous* history was substantial
// (not just a short placeholder/first turn) AND the new history is dramatically shorter than it.
// Floor below which a previous session is too small to draw any conclusion from. This only guards
// against a noisy baseline — the actual new-chat discriminators are the shrink RATIO below and the
// absence of a managed-context block (see looksLikeDifferentConversation).
//
// Recalibrated from 500 once chatToText started returning real conversation text. While history was
// being read via Chat.toString(), this measured a constant 19-char debug string, so `> 500` was never
// once true and the new-conversation detection never fired in production in any code path. Measured
// live afterwards: a complete single tool-using exchange (user turn + assistant answer) is ~414
// chars, and a fresh chat's first message is ~20. 150 sits clearly between them, so one real exchange
// counts as substantial while a trivial "hi"/"hello" chat still does not.
const MIN_SUBSTANTIAL_HISTORY_CHARS = 150;
const NEW_CONVERSATION_LENGTH_RATIO = 0.3;
// Denylist, not allowlist: bash_terminal is a general-purpose dev tool (git, npm, build scripts,
// etc.), so an allowlist would block too much legitimate use. This blocks clearly destructive or
// privilege-escalating patterns rather than trying to enumerate every safe command.
const BASH_DANGEROUS_PATTERNS: RegExp[] = [
  /rm\s+(-\w*[rf]\w*[rf]?\w*|--recursive|--force)\s+(-\w*\s+)*(\/|~|\$HOME|\*)(\s|$)/i,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
  />\s*\/dev\/(sd|nvme|disk|hd)/i,
  /\bmkfs(\.\w+)?\b/i,
  /\bdd\b[^\n]*\bof=\/dev\//i,
  /\bchmod\s+(-R\s+)?(777|a\+rwx)\s+\//i,
  /\b(curl|wget)\b[^\n]*\|\s*(sudo\s+)?(sh|bash|zsh)\b/i,
  /\bsudo\b/i,
];

function checkBashCommandSafety(command: string): string | null {
  for (const pattern of BASH_DANGEROUS_PATTERNS) {
    if (pattern.test(command)) {
      return `Command blocked: it matches a denylisted destructive/privilege-escalating pattern. If this was a false positive, rephrase the command or run it manually outside vibeLM.`;
    }
  }
  return null;
}
type MemoryScope = "session" | "workspace" | "research" | "all";
let activeMaxOrchestratorTurns = DEFAULT_MAX_ORCHESTRATOR_TURNS;



type ReasoningEffort = "off" | "low" | "medium" | "high";


let _bridgeActive = false;
let _bridgePrompt = "";
let _bridgeInterval = 0;
let _bridgeIteration = 0;
let _bridgeMaxIterations = 0;
let _bridgeMaxDuration = 0;
let _bridgeStartedAt = 0;
let _bridgeTimer: ReturnType<typeof setTimeout> | null = null;
let _bridgeHandover: string[] = [];
let _bridgePredictionRunning = false;
let _bridgeConsecutiveFailures = 0;
const BRIDGE_MAX_CONSECUTIVE_FAILURES = 3;
let _bridgeClient: LMStudioClient | null = null;


const BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".ico",
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
  ".zip", ".tar", ".gz", ".bz2", ".7z", ".rar",
  ".mp3", ".mp4", ".avi", ".mov", ".wav", ".flac",
  ".exe", ".dll", ".so", ".dylib", ".wasm",
  ".o", ".obj", ".pyc", ".class",
  ".ttf", ".otf", ".woff", ".woff2",
]);

function binaryExtCheck(p: string): boolean {
  return BINARY_EXTS.has(extname(p).toLowerCase());
}

const VLM_PATTERNS = /vlm|vision|video|multimodal|image|\d+(?:\.\d+)?v(?:\b|-)/i;

function pickBestModel(models: Array<{ id: string }>, preferred?: string): string | null {
  if (!models.length) return null;
  if (preferred) {
    const match = models.find(m => m.id === preferred || m.id.includes(preferred));
    if (match) return match.id;
  }
  const textModels = models.filter(m => !VLM_PATTERNS.test(m.id));
  if (textModels.length) return textModels[0].id;
  return models[0].id;
}

async function getModel(): Promise<string | null> {
  try {
    const resp = await fetch(`${API_BASE}/v1/models`, { signal: AbortSignal.timeout(5000) });
    if (!resp.ok) {
      console.error(`[AgenticTools] LM Studio API returned HTTP ${resp.status} at ${API_BASE}/v1/models`);
      return null;
    }
    const data = await resp.json() as { data?: Array<{ id: string }> };
    if (!data?.data?.length) {
      console.warn(`[AgenticTools] No models loaded via API. Load a model in LM Studio first.`);
      return null;
    }
    const config = readConfigSync();
    const model = pickBestModel(data.data, (config as any).preferredModel);
    console.log(`[AgenticTools] Using model: ${model}`);
    return model;
  } catch (e) {
    console.error(`[AgenticTools] Cannot reach LM Studio API at ${API_BASE}. Run 'lms server start'`);
    return null;
  }
}


function readPluginConfigValue(ctl: any, keys: string[]): unknown {
  try {
    const pluginConfig = ctl?.getPluginConfig?.(configSchematics);
    for (const key of keys) {
      const rawValue = pluginConfig?.get(key);
      if (rawValue !== undefined) {
        return rawValue;
      }
    }
  } catch (err) {
    console.error(`[AgenticTools] readPluginConfigValue failed for keys [${keys.join(", ")}], falling back to hardcoded defaults:`, err);
  }
  return undefined;
}

// Tokens the tool definitions currently exposed to LM Studio occupy in every prompt. Published by
// toolsProvider() once the array for this request is assembled, and read by every budget
// computation afterwards. Finding D of the context audit: this is usually the single largest fixed
// cost in a small window, and before this it was counted by nothing.
let activeToolSchemaTokens = 0;
/** Tool names withheld by the last pruning pass, so get_config and the log can say what is missing. */
let lastWithheldToolNames: string[] = [];

// Budget settings resolved for the current request, published by toolsProvider() the same way
// activeMaxOrchestratorTurns is. Tool implementations run under a ToolCallContext, which carries no
// plugin config at all, so without a published copy every budget decision taken inside a tool call
// would silently revert to the defaults and ignore whatever the user configured.
type BudgetSettings = {
  contextLength: number | null;
  reservedOutputTokens: number;
  toolSchemaBudget: number;
  compactionThreshold: number;
  compactionFloor: number;
};
let activeBudgetSettings: BudgetSettings = {
  contextLength: null,
  reservedOutputTokens: DEFAULT_RESERVED_OUTPUT_TOKENS,
  toolSchemaBudget: DEFAULT_TOOL_SCHEMA_BUDGET,
  compactionThreshold: DEFAULT_COMPACTION_THRESHOLD,
  compactionFloor: DEFAULT_COMPACTION_FLOOR,
};

function resolveContextLengthSetting(ctl?: any): number | null {
  return readNumericSetting(ctl, "contextLength") ?? activeBudgetSettings.contextLength;
}

function resolveReservedOutputTokens(ctl?: any): number {
  const raw = readNumericSetting(ctl, "reservedOutputTokens");
  return raw !== null && raw >= 0 ? Math.floor(raw) : activeBudgetSettings.reservedOutputTokens;
}

function resolveToolSchemaBudget(ctl?: any): number {
  const raw = readNumericSetting(ctl, "toolSchemaBudget");
  return raw !== null && raw >= 0 ? Math.floor(raw) : activeBudgetSettings.toolSchemaBudget;
}

// The two compaction settings are stored as whole percentages, because that is what an LM Studio
// slider can present, and consumed as ratios.
function resolveCompactionThreshold(ctl?: any): number {
  const raw = readNumericSetting(ctl, "compactionThreshold");
  return raw !== null && raw > 0 ? Math.min(0.95, Math.max(0.2, raw / 100)) : activeBudgetSettings.compactionThreshold;
}

function resolveCompactionFloor(ctl?: any): number {
  const raw = readNumericSetting(ctl, "compactionFloor");
  return raw !== null && raw > 0 ? Math.min(0.9, Math.max(0.1, raw / 100)) : activeBudgetSettings.compactionFloor;
}

/** Reads every budget knob off a live controller, for publishing into activeBudgetSettings. */
function resolveBudgetSettings(ctl?: any): BudgetSettings {
  return {
    contextLength: readNumericSetting(ctl, "contextLength"),
    reservedOutputTokens: resolveReservedOutputTokens(ctl),
    toolSchemaBudget: resolveToolSchemaBudget(ctl),
    compactionThreshold: resolveCompactionThreshold(ctl),
    compactionFloor: resolveCompactionFloor(ctl),
  };
}

/** Everything spoken for before a single history token is counted. */
function currentBudgetDeductions(ctl?: any): BudgetDeductions {
  return {
    reservedOutputTokens: resolveReservedOutputTokens(ctl),
    toolSchemaTokens: activeToolSchemaTokens,
    safetyMargin: COMPACT_CONTEXT_SAFETY_MARGIN,
  };
}

/**
 * The key the learned prompt-token correction is filed under. Architecture rather than model
 * identifier: the correction being learned is chat-template overhead, which is a property of the
 * family, and the arch is the one identifier reachable from every code path here — the preprocessor
 * never sees a model handle at all.
 */
async function calibrationKey(): Promise<string> {
  return (await getLoadedModelArch()) || "default";
}

/**
 * How big the prompt really is. Exact through the model's own tokenizer where one is reachable;
 * otherwise chars/4 corrected by whatever `onPredictionCompleted` has learned about this family.
 *
 * The cheap estimate gates the expensive path: exact counting costs RPC round trips, and on a short
 * conversation nothing downstream can change based on the answer.
 */
async function measurePromptTokens(
  ctl: any,
  historyText: string,
  currentText: string,
  compactAtTokens: number,
): Promise<{ tokens: number; exact: boolean }> {
  const stripped = stripManagedContextBlocks(historyText);
  const roughTokens = estimateTokens([stripped, currentText].filter(Boolean).join("\n"));
  if (roughTokens < Math.floor(compactAtTokens * 0.5)) {
    return { tokens: roughTokens, exact: false };
  }

  let chat: unknown = null;
  try {
    chat = await ctl?.pullHistory?.();
  } catch (err) {
    console.error("[AgenticTools] pullHistory failed while measuring the prompt; measuring text instead:", err);
  }

  // pullHistory omits the message being preprocessed, so the current turn is counted separately and
  // added on. Both halves have to be exact for the total to be.
  const history = await countPromptTokens(ctl, chat ?? stripped);
  const current = currentText ? await countPromptTokens(ctl, currentText) : { tokens: 0, exact: history.exact, templated: false };
  const exact = history.exact && current.exact;
  const tokens = history.tokens + current.tokens;
  return exact ? { tokens, exact } : { tokens: applyCalibration(await calibrationKey(), tokens), exact };
}

function resolveMaxOrchestratorTurns(ctl?: any): number {
  const rawValue = readPluginConfigValue(ctl, ["tools.maxOrchestratorTurns", "maxOrchestratorTurns"]);
  if (typeof rawValue === "number" && Number.isFinite(rawValue)) {
    return Math.max(0, Math.min(100, Math.floor(rawValue)));
  }
  return DEFAULT_MAX_ORCHESTRATOR_TURNS;
}



function resolveMaxThinkingSteps(ctl?: any): number {
  const rawValue = readPluginConfigValue(ctl, ["tools.maxThinkingSteps", "maxThinkingSteps"]);
  if (typeof rawValue === "number" && Number.isFinite(rawValue)) {
    return Math.max(1, Math.min(50, Math.floor(rawValue)));
  }
  return DEFAULT_MAX_THINKING_STEPS;
}

function resolveReasoningEffort(ctl?: any): ReasoningEffort {
  const rawValue = readPluginConfigValue(ctl, ["tools.reasoningEffort", "reasoningEffort"]);
  if (rawValue === "off" || rawValue === "low" || rawValue === "medium" || rawValue === "high") {
    return rawValue;
  }
  return DEFAULT_REASONING_EFFORT;
}


// Pure mapping from (effort, arch) to a thinking-control directive appended to the outgoing prompt.
// Each family gets its native control where one exists, and every level (off/low/medium/high) must
// produce a distinct, non-empty directive — a collapsed/empty mapping is a silent no-op setting:
//  - gpt-oss: Harmony "Reasoning: low/medium/high" — deterministic tiers. Harmony has no "off" tier,
//    so off intentionally collapses to its floor, "low" (not a bug — there's nothing lower to map to).
//  - Qwen: chat template only exposes a binary /think–/no_think switch, no native 3-tier control.
//    Keep that switch as the real lever and append a graduated natural-language qualifier so
//    low/medium/high are at least textually distinct in the prompt.
//  - everything else (Llama/Mistral/Gemma/DeepSeek/GLM/Phi/etc.): graduated natural-language nudges.
// Harmony-format architectures express a finished turn natively via the `final` channel, so an
// `amend`-style "return your final answer" tool duplicates a capability they already have and makes
// them emit `<|channel|>final <|constrain|>amend<|message|>` as visible text. Same detection as the
// reasoning-directive mapping below, kept as one predicate so both stay in sync.
export function usesHarmonyFinalChannel(arch: string): boolean {
  return /gpt.?oss/i.test(arch);
}

export function reasoningDirectiveFor(effort: ReasoningEffort, arch: string): string {
  if (/gpt.?oss/i.test(arch)) {
    switch (effort) {
      case "off": return "Reasoning: low";
      case "low": return "Reasoning: low";
      case "medium": return "Reasoning: medium";
      case "high": return "Reasoning: high";
    }
  }
  if (/qwen/i.test(arch)) {
    switch (effort) {
      case "off": return "/no_think";
      case "low": return "/think Keep your reasoning brief — a few short steps at most.";
      case "medium": return "/think Reason through this at a moderate depth before answering.";
      case "high": return "/think Reason thoroughly and check your work before answering; take as many steps as needed.";
    }
  }
  switch (effort) {
    case "off": return "Answer directly and concisely; do not produce extended step-by-step reasoning.";
    case "low": return "Keep any reasoning brief — a sentence or two at most before answering.";
    case "medium": return "Think through the problem in a few clear steps before answering; balance thoroughness with brevity.";
    case "high": return "Reason carefully and thoroughly step by step, consider edge cases and alternatives, and double-check your conclusion before answering.";
  }
}

// Resolve the directive for the current session (effort from config + arch from the loaded model).
export async function reasoningDirectiveForSession(ctl?: any): Promise<string> {
  const effort = currentPlanStepThinking() ?? resolveReasoningEffort(ctl);
  const arch = await getLoadedModelArch();
  return reasoningDirectiveFor(effort, arch);
}

// Architectures with reasoning baked into a separate channel that no prompt-text directive can turn
// off — confirmed live against real loaded models: LM Studio's own native `reasoning` REST setting
// (which authoritatively reports per-model support) accepted "off" for gemma4 but the model still
// verbalized its full reasoning inline anyway, and outright REJECTED "off" for Phi-3/Phi-4-reasoning
// with "Supported settings: 'on'" — i.e. LM Studio itself confirms there is no off-switch. Nemotron's
// hybrid (Nemotron-H) architecture showed the same behavior against both vibeLM's own directive and
// NVIDIA's documented "detailed thinking off" convention. For these, a tight token budget is actively
// dangerous rather than just wasteful: reasoning can consume the entire budget before the model ever
// reaches its answer, returning empty content (reproduced live on phi-4-mini-reasoning). Give them a
// generous explicit floor instead of whatever ambient per-model limit might otherwise apply.
const ALWAYS_REASONING_ARCH_PATTERN = /gemma.?4|phi.?[34]|nemotron/i;
const ALWAYS_REASONING_TICK_MAX_TOKENS = 6000;

export function resolveBridgeTickMaxTokens(arch: string): number | undefined {
  return ALWAYS_REASONING_ARCH_PATTERN.test(arch) ? ALWAYS_REASONING_TICK_MAX_TOKENS : undefined;
}



function resolveEnabledToolNames(ctl?: any): string[] {
  const pluginEnabledTools: string[] = [];
  let sawPluginToggle = false;

  for (const tool of TOOL_TOGGLES) {
    const rawValue = readPluginConfigValue(ctl, [`tools.${tool.name}`, tool.name]);
    if (typeof rawValue === "boolean") {
      sawPluginToggle = true;
      if (rawValue) {
        pluginEnabledTools.push(tool.name);
      }
    }
  }

  if (sawPluginToggle) {
    return dedupeTags([...pluginEnabledTools, "amend"]);
  }

  return dedupeTags([...DEFAULT_ENABLED_TOOL_NAMES, "amend"]);
}


function getWorkspace(sessionDir?: string): string {
  const config = readConfigSync();
  const ws = config.workspacePath?.trim();
  if (ws) {
    return existsSync(ws) && statSync(ws).isDirectory() ? ws : "";
  }
  if (sessionDir) {
    const trimmed = sessionDir.trim();
    if (trimmed && existsSync(trimmed) && statSync(trimmed).isDirectory()) return trimmed;
  }
  return "";
}

function formatWorkspaceSetupError(sessionDir?: string): string {
  const config = readConfigSync();
  const workspace = config.workspacePath?.trim();
  if (workspace) {
    if (!existsSync(workspace)) {
      return `Workspace path not found: ${workspace}. Call set_workspace({ path: "/absolute/path" }) with an existing folder.`;
    }
    if (!statSync(workspace).isDirectory()) {
      return `Workspace path is not a directory: ${workspace}. Call set_workspace({ path: "/absolute/path" }) with a folder.`;
    }
  }
  if (sessionDir) {
    const trimmed = sessionDir.trim();
    if (trimmed && existsSync(trimmed) && !statSync(trimmed).isDirectory()) {
      return `LM Studio working directory is not a directory: ${trimmed}. Call set_workspace({ path: "/absolute/path" }) with a folder.`;
    }
  }
  return `No workspace set. Call set_workspace({ path: "/absolute/path" }) first.`;
}

function requireWorkspace(ctl: any): string {
  const ws = getWorkspace(ctl.getWorkingDirectory());
  if (!ws) throw new Error(formatWorkspaceSetupError(ctl.getWorkingDirectory()));
  return ws;
}

function sandboxPath(workspace: string, requestedPath: string): string {
  const expandedPath =
    requestedPath === "~" || requestedPath.startsWith("~/")
      ? resolve(homedir(), requestedPath.slice(2))
      : requestedPath;
  const canonicalWorkspace = realpathSync(workspace);
  const resolved = resolve(canonicalWorkspace, expandedPath);
  const rel = relative(canonicalWorkspace, resolved);
  if (rel.startsWith("..") || resolve(rel) === rel) {
    throw new Error(`Path "${requestedPath}" is outside the workspace "${workspace}"`);
  }

  // `resolve` only checks the lexical path. Follow the nearest existing ancestor so a symlink
  // inside the workspace cannot redirect reads or writes outside it. lstat catches dangling final
  // symlinks too: existsSync returns false for them, but writeFile would still follow one.
  let existing = resolved;
  while (true) {
    try {
      lstatSync(existing);
      break;
    } catch {
      const parent = dirname(existing);
      if (parent === existing) throw new Error(`Path "${requestedPath}" is outside the workspace "${workspace}"`);
      existing = parent;
    }
  }
  const canonicalExisting = realpathSync(existing);
  const existingRel = relative(canonicalWorkspace, canonicalExisting);
  if (existingRel.startsWith("..") || resolve(existingRel) === existingRel) {
    throw new Error(`Path "${requestedPath}" is outside the workspace "${workspace}"`);
  }
  return resolved;
}

const SENSITIVE_ARG_KEY = /(?:password|passphrase|secret|token|api[_-]?key|credential|authorization)/i;

/** Strip credentials from durable turn logs while retaining enough context to diagnose a call. */
export function sanitizeToolArgsForLog(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeToolArgsForLog);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, nested]) => [
    key,
    SENSITIVE_ARG_KEY.test(key) ? "[REDACTED]" : sanitizeToolArgsForLog(nested),
  ]));
}

let globalSessionLog: SessionLog | null = null;

function getSessionLog(): SessionLog {
  if (!globalSessionLog) {
    globalSessionLog = new SessionLog(JSONL_CACHE_PATH);
  }
  return globalSessionLog;
}

type PlanStepStatus = "pending" | "in_progress" | "done" | "blocked";
type PlanStep = { index: number; description: string; status: PlanStepStatus; note?: string; thinking?: ReasoningEffort };
type Plan = { goal: string; steps: PlanStep[]; createdAt: string; updatedAt: string };

const REASONING_EFFORT_VALUES = ["off", "low", "medium", "high"] as const;

// The step a bridge tick or agentic loop is currently working on: the first in_progress step, or
// failing that the first pending one. Its `thinking` override (if any) takes precedence over the
// session-wide reasoningEffort config, letting a plan mark individual steps as needing more/less
// reasoning than the rest (e.g. "off" for a mechanical file write, "high" for a tricky refactor step).
function currentPlanStepThinking(): ReasoningEffort | undefined {
  const steps = activeSessionState.plan?.steps ?? [];
  const step = steps.find((s) => s.status === "in_progress") ?? steps.find((s) => s.status === "pending");
  return step?.thinking;
}

type SessionState = {
  sessionId: string;
  turnCounter: number;
  toolCallHistory: Array<{ name: string; signature: string; coarse: string; ts: number; outcome?: "ok" | "fail" | "info" }>;
  lastCompactionTurn: number;
  historyFingerprint: string;
  historyTextLength: number;
  // Length of the system prompt inside historyTextLength. Tracked separately because the
  // new-conversation heuristic in bootstrapSessionState compares CONVERSATION size, and vibeLM's
  // system prompt (26 tool descriptions) is a multi-thousand-char constant present in every chat,
  // new or old. Comparing composed lengths let that constant swamp the signal entirely.
  systemPromptLength: number;
  // Size of the CONVERSATION alone, as last seen by readHistoryParts. Deliberately separate from
  // historyTextLength, which recordProcessedPrompt also folds vibeLM's own injected directive into —
  // comparing that against a raw history read is apples-to-oranges and inflates the "previous" side,
  // which makes the new-chat check fire spuriously mid-conversation.
  lastSeenConversationChars: number;
  resumedFromPersistedState: boolean;
  managedContextBlocks: string[];
  lastHandoffSummary: string;
  lastHandoffTurn: number;
  plan: Plan | null;
};

function createSessionState(): SessionState {
  return {
    sessionId: randomUUID(),
    turnCounter: 0,
    toolCallHistory: [],
    lastCompactionTurn: 0,
    historyFingerprint: "",
    historyTextLength: 0,
    systemPromptLength: 0,
    lastSeenConversationChars: 0,
    resumedFromPersistedState: false,
    managedContextBlocks: [],
    lastHandoffSummary: "",
    lastHandoffTurn: 0,
    plan: null,
  };
}

let activeSessionState = createSessionState();
let activeSessionInitialized = false;
let activeSessionBootstrapPromise: Promise<SessionState> | null = null;
function currentSessionId(state: SessionState = activeSessionState): string {
  return state.sessionId;
}

function compactSessionTag(sessionId: string): string {
  return `session:${sessionId}`;
}

function compactWorkspaceTag(workspace: string): string {
  return `workspace:${workspace}`;
}

function compactScopeTag(scope: Exclude<MemoryScope, "all">): string {
  return `scope:${scope}`;
}

type PersistedSessionState = {
  version: 1;
  sessionId: string;
  turnCounter: number;
  lastCompactionTurn: number;
  historyFingerprint: string;
  historyTextLength?: number;
  systemPromptLength?: number;
  lastSeenConversationChars?: number;
  resumedFromPersistedState: boolean;
  updatedAt: string;
  managedContextBlocks?: string[];
  lastHandoffSummary?: string;
  lastHandoffTurn?: number;
  plan?: Plan | null;
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}


export function composeHistoryText(systemPrompt: string, historyText: string): string {
  const normalizedSystemPrompt = normalizeHistoryText(systemPrompt);
  const normalizedHistoryText = normalizeHistoryText(historyText);
  if (!normalizedSystemPrompt) return normalizedHistoryText;
  if (!normalizedHistoryText) return normalizedSystemPrompt;
  if (normalizedSystemPrompt === normalizedHistoryText) return normalizedSystemPrompt;
  if (normalizedHistoryText.includes(normalizedSystemPrompt)) return normalizedHistoryText;
  if (normalizedSystemPrompt.includes(normalizedHistoryText)) return normalizedSystemPrompt;
  return `${normalizedSystemPrompt}\n${normalizedHistoryText}`.trim();
}


function fingerprintHistoryText(historyText: string): string {
  return createHash("sha256").update(stripManagedContextBlocks(historyText), "utf-8").digest("hex");
}

function parsePersistedPlan(value: unknown): Plan | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<Plan>;
  if (typeof candidate.goal !== "string" || candidate.goal.trim().length === 0 || !Array.isArray(candidate.steps)) return null;
  const steps: PlanStep[] = (candidate.steps as unknown[])
    .filter((s): s is Partial<PlanStep> => !!s && typeof s === "object")
    .map((s, i) => ({
      index: Number.isFinite(s.index) ? Math.max(0, Math.floor(s.index as number)) : i,
      description: typeof s.description === "string" ? s.description : "",
      status: (["pending", "in_progress", "done", "blocked"] as const).includes(s.status as PlanStepStatus)
        ? (s.status as PlanStepStatus)
        : "pending",
      note: typeof s.note === "string" ? s.note : undefined,
      thinking: REASONING_EFFORT_VALUES.includes(s.thinking as ReasoningEffort) ? (s.thinking as ReasoningEffort) : undefined,
    }))
    .filter((s) => s.description.length > 0);
  // A goal-only plan (no steps yet) is valid: the auto-seeded session goal must survive persistence so
  // the pinned head can anchor to it even before the model calls create_plan. Only a missing/empty
  // goal makes a plan meaningless.
  return {
    goal: candidate.goal,
    steps,
    createdAt: typeof candidate.createdAt === "string" ? candidate.createdAt : new Date(0).toISOString(),
    updatedAt: typeof candidate.updatedAt === "string" ? candidate.updatedAt : new Date(0).toISOString(),
  };
}

function isCompletedPlan(plan: Plan | null | undefined): boolean {
  return !!plan && plan.steps.length > 0 && plan.steps.every((step) => step.status === "done");
}

// Goal-only and completed plans have nothing left to route. The former was never expanded into
// executable work; the latter remains visible in ordinary LM Studio history but must not be restored
// into active runtime state, where its goal/directives would compete with the next user request.
function planWorthCarryingForward(plan: Plan | null | undefined): boolean {
  return !!plan && plan.steps.length > 0 && !isCompletedPlan(plan);
}

function readRuntimeStateSync(): PersistedSessionState | null {
  try {
    if (!existsSync(RUNTIME_STATE_PATH)) return null;
    const parsed = JSON.parse(readFileSync(RUNTIME_STATE_PATH, "utf-8")) as Partial<PersistedSessionState> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed.version !== 1) return null;
    if (typeof parsed.sessionId !== "string" || typeof parsed.historyFingerprint !== "string") return null;
    return {
      version: 1,
      sessionId: parsed.sessionId,
      turnCounter: Number.isFinite(parsed.turnCounter) ? Math.max(0, Math.floor(parsed.turnCounter ?? 0)) : 0,
      lastCompactionTurn: Number.isFinite(parsed.lastCompactionTurn) ? Math.max(0, Math.floor(parsed.lastCompactionTurn ?? 0)) : 0,
      historyFingerprint: parsed.historyFingerprint,
      historyTextLength: Number.isFinite(parsed.historyTextLength) ? Math.max(0, Math.floor(parsed.historyTextLength ?? 0)) : 0,
      systemPromptLength: Number.isFinite(parsed.systemPromptLength) ? Math.max(0, Math.floor(parsed.systemPromptLength ?? 0)) : 0,
      lastSeenConversationChars: Number.isFinite(parsed.lastSeenConversationChars) ? Math.max(0, Math.floor(parsed.lastSeenConversationChars ?? 0)) : 0,
      resumedFromPersistedState: Boolean(parsed.resumedFromPersistedState),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date(0).toISOString(),
      managedContextBlocks: Array.isArray(parsed.managedContextBlocks) ? parsed.managedContextBlocks.filter((b: unknown) => typeof b === "string") : [],
      lastHandoffSummary: typeof parsed.lastHandoffSummary === "string" ? parsed.lastHandoffSummary : "",
      lastHandoffTurn: typeof parsed.lastHandoffTurn === "number" ? parsed.lastHandoffTurn : 0,
      plan: parsePersistedPlan(parsed.plan),
    };
  } catch {
    return null;
  }
}

function writeRuntimeStateSync(state: SessionState): void {
  try {
    const dir = dirname(RUNTIME_STATE_PATH);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    // contextBudget.ts files the learned per-model token calibration under `tokenCalibration` in
    // this same file. This function rewrites the file wholesale, so without carrying that key over
    // every session-state write would erase everything calibration had learned.
    const existing: Record<string, unknown> = (() => {
      try {
        if (!existsSync(RUNTIME_STATE_PATH)) return {};
        const parsed = JSON.parse(readFileSync(RUNTIME_STATE_PATH, "utf-8"));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    })();
    const payload: PersistedSessionState = {
      version: 1,
      sessionId: state.sessionId,
      turnCounter: state.turnCounter,
      lastCompactionTurn: state.lastCompactionTurn,
      historyFingerprint: state.historyFingerprint,
      historyTextLength: state.historyTextLength,
      systemPromptLength: state.systemPromptLength,
      lastSeenConversationChars: state.lastSeenConversationChars,
      resumedFromPersistedState: state.resumedFromPersistedState,
      updatedAt: new Date().toISOString(),
      managedContextBlocks: state.managedContextBlocks,
      plan: state.plan,
      lastHandoffSummary: state.lastHandoffSummary,
      lastHandoffTurn: state.lastHandoffTurn,
    };
    writeFileSync(
      RUNTIME_STATE_PATH,
      JSON.stringify(existing.tokenCalibration ? { ...payload, tokenCalibration: existing.tokenCalibration } : payload, null, 2),
      "utf-8",
    );
  } catch (err) {
    console.error("[AgenticTools] writeRuntimeStateSync failed, session state was not persisted:", err);
  }
}

// Conversation size = composed history minus the system prompt. Exported for the cascade test:
// this subtraction is the whole fix for new chats inheriting a previous session's plan.
export function conversationLength(composedLength: number, systemPromptLength: number): number {
  return Math.max(0, composedLength - systemPromptLength);
}

// Render an @lmstudio/sdk Chat as conversation text.
//
// This exists because `Chat` has NO content-returning toString(). Calling it yields the object's
// debug representation — literally `"Chat {\n  system: \n}"` — so every consumer of history text in
// this file was measuring, fingerprinting and budgeting against a ~19-character constant that never
// changed no matter how long the conversation got. Confirmed live by logging the value in the
// running plugin. That silently disabled the new-conversation detection (every chat looked identical
// in size), and any compaction/budget logic keyed off history length.
//
// The real API is getLength() / at(i) plus ChatMessage's text, role, tool-request and tool-result
// accessors. Tool payloads are part of LM Studio's real prompt budget even when getText() is empty.
//
// The toString() fallback is deliberate and is NOT the old bug: it only runs for objects that do not
// expose getLength, which in practice means this file's test doubles (`{ toString: () => "..." }`).
// The real SDK object always takes the iteration path.
export function chatToText(history: any): string {
  if (!history) return "";
  try {
    if (typeof history.getLength === "function" && typeof history.at === "function") {
      const lines: string[] = [];
      const length = history.getLength();
      for (let i = 0; i < length; i++) {
        const message = history.at(i);
        const body = typeof message?.getText === "function" ? message.getText() : "";
        const toolCallRequests = typeof message?.getToolCallRequests === "function"
          ? message.getToolCallRequests()
          : [];
        const toolCallResults = typeof message?.getToolCallResults === "function"
          ? message.getToolCallResults()
          : [];
        const parts = [
          body,
          toolCallRequests.length > 0 ? `tool-call-requests: ${JSON.stringify(toolCallRequests)}` : "",
          toolCallResults.length > 0 ? `tool-call-results: ${JSON.stringify(toolCallResults)}` : "",
        ].filter(Boolean);
        if (parts.length === 0) continue;
        const role = typeof message?.getRole === "function" ? message.getRole() : "";
        const rendered = parts.join("\n");
        lines.push(role ? `${role}: ${rendered}` : rendered);
      }
      return lines.join("\n");
    }
    return typeof history.toString === "function" ? history.toString() : "";
  } catch {
    return "";
  }
}

// Has anything already answered in this conversation? Only assistant/tool turns count — a chat whose
// entire history is the user's first message cannot be a mid-conversation roll, however long that
// message happens to be.
//
// Fails safe to true (= "not a fresh chat"), so an SDK whose message shape we can't read keeps the
// previous carry-forward behavior rather than silently discarding a live plan.
export function historyHasPriorAssistantTurns(history: any): boolean {
  try {
    if (typeof history?.getLength !== "function" || typeof history?.at !== "function") return true;
    const length = history.getLength();
    for (let i = 0; i < length; i++) {
      const message = history.at(i);
      const role = typeof message?.getRole === "function" ? message.getRole() : undefined;
      if (role === "assistant" || role === "tool") return true;
      // Role may be unavailable; tool traffic is equally proof that a turn already ran.
      const requests = typeof message?.getToolCallRequests === "function" ? message.getToolCallRequests() : [];
      const results = typeof message?.getToolCallResults === "function" ? message.getToolCallResults() : [];
      if ((requests?.length ?? 0) > 0 || (results?.length ?? 0) > 0) return true;
    }
    return false;
  } catch {
    return true;
  }
}

async function readHistoryParts(
  ctl?: PromptPreprocessorController | ToolsProviderController,
): Promise<{ text: string; systemPromptLength: number; hasPriorAssistantTurns: boolean } | null> {
  try {
    const history = await (ctl as any)?.pullHistory?.();
    if (!history) return null;
    const systemPrompt = history.getSystemPrompt?.() ?? "";
    return {
      text: composeHistoryText(systemPrompt, chatToText(history)),
      systemPromptLength: normalizeHistoryText(systemPrompt).length,
      hasPriorAssistantTurns: historyHasPriorAssistantTurns(history),
    };
  } catch {
    return null;
  }
}

// Does this turn's history belong to a different conversation than the one the in-memory session is
// tracking? Only ever answers true for a DRAMATIC shrink with no vibeLM-managed block present.
//
// Both conditions are load-bearing:
//  - Shrink alone is not enough: auto-compaction and the rolling window legitimately shrink history
//    mid-conversation, and wiping a plan there is exactly the bug 0.2.6 fixed.
//  - vibeLM re-injects its own managed-context block whenever it compacts/rolls, so that marker
//    surviving in history means "same conversation, just rolled". A brand new chat has no marker.
//
// Erring toward "same conversation" (a false negative) is what produced the live bug this guards:
// a fresh chat asking "what is 2+2?" answered with the previous chat's echo results. Erring the
// other way costs a re-plan, which the model recovers from on the next turn.
export function looksLikeDifferentConversation(
  previousConversationChars: number,
  incomingConversationChars: number,
  incomingHistoryText: string,
  // Defaults to true (= "a turn already ran here"), so callers that cannot supply the signal keep
  // the original size-only behavior.
  incomingHasPriorAssistantTurns: boolean = true,
): boolean {
  // vibeLM re-injects its marker whenever it compacts or rolls, so the marker surviving in history
  // means "same conversation, just rolled". Checked first: it outranks every other signal.
  if (hasManagedContext(incomingHistoryText)) return false;
  // Structural certainty beats the size heuristic below. A turn whose history contains no assistant
  // or tool message is the opening turn of a fresh chat — a roll or a mid-conversation restart always
  // leaves earlier turns behind. The size ratio cannot see this and gets it wrong in both directions:
  // it needs the PREVIOUS conversation to exceed MIN_SUBSTANTIAL_HISTORY_CHARS, so a short previous
  // chat disables the check entirely, and a long opening message clears the 30% threshold anyway.
  // Reproduced live twice: a 3-step "catalogue the test files" plan was carried into a new chat that
  // asked only "what is 17 multiplied by 23?", and the model read three test files instead.
  if (!incomingHasPriorAssistantTurns) return true;
  if (previousConversationChars <= MIN_SUBSTANTIAL_HISTORY_CHARS) return false;
  if (incomingConversationChars >= previousConversationChars * NEW_CONVERSATION_LENGTH_RATIO) return false;
  return true;
}

async function bootstrapSessionState(ctl?: PromptPreprocessorController | ToolsProviderController, force = false): Promise<SessionState> {
  if (activeSessionInitialized && !force) {
    // The plugin process outlives individual chats: opening a new chat in LM Studio does NOT restart
    // it, so this early return used to hand every new chat the PREVIOUS chat's in-memory state —
    // plan, managed-context blocks and all — and the new-conversation detection below never ran even
    // once. Reproduced live: a brand new chat asking "what is 2+2?" replied with the prior session's
    // `echo one/two/three` results and was auto-titled "Running Echo Commands".
    //
    // Detection has to run per-turn, not once per process. It stays inside this early-return branch
    // (rather than falling through to the full bootstrap) so an ongoing conversation keeps its
    // session identity, turn counter and dedup history exactly as before — nothing changes unless
    // the history genuinely belongs to a different chat.
    const parts = await readHistoryParts(ctl);
    if (parts) {
      const previous = activeSessionState.lastSeenConversationChars;
      const incoming = conversationLength(parts.text.length, parts.systemPromptLength);
      if (looksLikeDifferentConversation(previous, incoming, parts.text, parts.hasPriorAssistantTurns)) {
        activeSessionState = createSessionState();
        activeSessionState.historyFingerprint = fingerprintHistoryText(parts.text);
        activeSessionState.historyTextLength = parts.text.length;
        activeSessionState.systemPromptLength = parts.systemPromptLength;
      }
      // Track the largest conversation size seen for this session. Using the max rather than the
      // latest keeps a host-side history roll (which shrinks the visible conversation without
      // starting a new chat) from quietly lowering the bar for the next comparison.
      activeSessionState.lastSeenConversationChars = Math.max(activeSessionState.lastSeenConversationChars, incoming);
      writeRuntimeStateSync(activeSessionState);
    }
    return activeSessionState;
  }

  if (force) {
    activeSessionInitialized = false;
    activeSessionBootstrapPromise = null;
    activeSessionState = createSessionState();
  }

  if (!activeSessionBootstrapPromise) {
    activeSessionBootstrapPromise = (async () => {
      const historyParts = await readHistoryParts(ctl);
      const historyText = historyParts?.text ?? null;
      const systemPromptLength = historyParts?.systemPromptLength ?? 0;
      if (!historyText) {
        // No history available at all (e.g. a vibe_bridge tick's internal ctl right after a hot
        // reload/process restart wiped module state, before any real preprocessMessage call has run
        // again). Session identity/counters can't be trusted, but — same as the fingerprint-mismatch
        // branch below — the last-known plan/managed-context is still worth re-asserting instead of
        // silently discarding it. Caught live: a mid-conversation `lms dev` rebuild dropped an
        // in-progress plan entirely because this branch had no such fallback while the sibling one did.
        activeSessionState = createSessionState();
        const persisted = readRuntimeStateSync();
        const completedPersistedPlan = isCompletedPlan(persisted?.plan);
        if (persisted && !completedPersistedPlan && ((persisted.managedContextBlocks?.length ?? 0) > 0 || planWorthCarryingForward(persisted.plan))) {
          activeSessionState.managedContextBlocks = persisted.managedContextBlocks ?? [];
          activeSessionState.plan = planWorthCarryingForward(persisted.plan) ? persisted.plan ?? null : null;
          activeSessionState.resumedFromPersistedState = true;
          // Carry the persisted SIZE forward too, not just the contents. This branch runs with no
          // history to check against, so the carryover above is provisional — it has no way to tell a
          // hot-reload mid-conversation from the first tool-enumeration of a brand new chat. It is
          // reached in production because LM Studio calls toolsProvider() (whose controller has no
          // pullHistory) before the prompt preprocessor, and it sets activeSessionInitialized, so the
          // NEXT call — preprocessMessage, which does have history — validates it via the early-return
          // check at the top of this function.
          //
          // Leaving these at createSessionState()'s 0 broke exactly that handoff: the validating check
          // compares against `previous` and bails out when previous <= MIN_SUBSTANTIAL_HISTORY_CHARS,
          // so a zero here made it decline to act and the plan survived into the new chat anyway.
          // Reproduced live: a fresh chat asking "what is 2+2?" answered with the previous chat's
          // echo results and was auto-titled "Sequential Echo Commands".
          activeSessionState.historyTextLength = persisted.historyTextLength ?? 0;
          activeSessionState.systemPromptLength = persisted.systemPromptLength ?? 0;
          // Fall back to the older historyTextLength for state files written before
          // lastSeenConversationChars existed. Without this, everyone upgrading would have the
          // new-chat check silently disabled (previous = 0 fails the MIN_SUBSTANTIAL floor) until
          // their first turn happened to repopulate it.
          // `||`, not `??`: readRuntimeStateSync normalizes a missing field to 0, so `??` would never
          // reach the fallback. 0 carries no information here, which makes `||` the correct choice.
          activeSessionState.lastSeenConversationChars = persisted.lastSeenConversationChars
            || conversationLength(persisted.historyTextLength ?? 0, persisted.systemPromptLength ?? 0);
        }
      } else {
        const historyFingerprint = fingerprintHistoryText(historyText);
        const persisted = readRuntimeStateSync();
        if (persisted && persisted.historyFingerprint === historyFingerprint) {
          const completedPersistedPlan = isCompletedPlan(persisted.plan);
          const carriedPlan = planWorthCarryingForward(persisted.plan) ? persisted.plan ?? null : null;
          const carriedBlocks = completedPersistedPlan ? [] : persisted.managedContextBlocks ?? [];
          activeSessionState = {
            sessionId: persisted.sessionId,
            turnCounter: persisted.turnCounter,
            toolCallHistory: [],
            lastCompactionTurn: persisted.lastCompactionTurn,
            historyFingerprint,
            historyTextLength: historyText.length,
            systemPromptLength,
            lastSeenConversationChars: conversationLength(historyText.length, systemPromptLength),
            resumedFromPersistedState: !completedPersistedPlan,
            managedContextBlocks: carriedBlocks,
            lastHandoffSummary: persisted.lastHandoffSummary ?? "",
            lastHandoffTurn: persisted.lastHandoffTurn ?? 0,
            plan: carriedPlan,
          };
        } else {
          activeSessionState = createSessionState();
          activeSessionState.historyFingerprint = historyFingerprint;
          activeSessionState.historyTextLength = historyText.length;
          activeSessionState.systemPromptLength = systemPromptLength;
          activeSessionState.lastSeenConversationChars = conversationLength(historyText.length, systemPromptLength);
          // A fingerprint mismatch is ambiguous: it's either (a) the process restarted mid-conversation
          // or the host rolled/truncated history — same conversation, still worth re-asserting the plan
          // — or (b) this is a genuinely new/different chat that happens to reuse the same persisted
          // state file. Conversation size distinguishes them: a restart/roll of an ongoing conversation
          // still carries a comparable (or larger) amount of text, while a brand new chat starts from
          // just the first message. Caught live: a fresh chat asking for an unrelated weather CLI
          // resurrected a many-turn REST-API-backend plan from a previous, unrelated session.
          //
          // This MUST compare conversation size, not composed history size. vibeLM's system prompt
          // (26 tool descriptions) is a multi-thousand-char constant present in every chat, and
          // composeHistoryText prepends it to both sides of the comparison. Measuring composed
          // lengths let that constant dominate: a brand new chat came out as systemPrompt + ~20 chars,
          // which is nowhere near 30% below an older chat's systemPrompt + conversation, so the guard
          // never fired and every new chat inherited the previous session's plan and managed-context
          // blocks. Reproduced live: a fresh chat was retitled "[vibeLM:managed-cont" because
          // preprocessMessage prepended a rehydration block ahead of the user's actual first message.
          const oldConversation = conversationLength(
            persisted?.historyTextLength ?? 0,
            persisted?.systemPromptLength ?? 0,
          );
          const newConversation = conversationLength(historyText.length, systemPromptLength);
          // The size ratio alone is not sufficient, because it infers conversation identity from
          // message length. A long opening message in a new chat, following a SHORT previous chat,
          // clears the threshold and reads as "same conversation". Reproduced live: a 622-char first
          // prompt against a persisted 1531-char conversation (0.3 * 1531 = 459 < 622) carried a
          // three-step plan from an unrelated earlier chat into the new one, and the model executed
          // that plan — re-reading the same three files — instead of the request in front of it.
          //
          // Structure settles what size cannot. A turn whose history holds no assistant or tool
          // message is the opening turn of a fresh chat: a host-side roll or a mid-conversation
          // restart always leaves earlier turns behind, or vibeLM's own managed-context marker.
          // Both conditions are required, mirroring looksLikeDifferentConversation above.
          const firstTurnOfFreshChat = !historyParts?.hasPriorAssistantTurns
            && !historyText.includes(MANAGED_CONTEXT_MARKER);
          const looksLikeGenuinelyNewConversation = firstTurnOfFreshChat
            || (oldConversation > MIN_SUBSTANTIAL_HISTORY_CHARS
              && newConversation < oldConversation * NEW_CONVERSATION_LENGTH_RATIO);
          const completedPersistedPlan = isCompletedPlan(persisted?.plan);
          if (persisted && !completedPersistedPlan && !looksLikeGenuinelyNewConversation && ((persisted.managedContextBlocks?.length ?? 0) > 0 || planWorthCarryingForward(persisted.plan))) {
            // The raw history no longer matches what we last saw — either the process restarted
            // mid-conversation or the host rolled/truncated history. Session identity/counters can't
            // be trusted to still line up, but the last-known directive/plan is still worth
            // re-asserting rather than silently starting over with nothing.
            activeSessionState.managedContextBlocks = persisted.managedContextBlocks ?? [];
            activeSessionState.plan = planWorthCarryingForward(persisted.plan) ? persisted.plan ?? null : null;
            activeSessionState.resumedFromPersistedState = true;
          }
        }
      }

      activeSessionInitialized = true;
      writeRuntimeStateSync(activeSessionState);
      return activeSessionState;
    })().finally(() => {
      activeSessionBootstrapPromise = null;
    });
  }

  return activeSessionBootstrapPromise;
}

function syncRuntimeState(historyText?: string | null, state: SessionState = activeSessionState): void {
  if (typeof historyText === "string" && historyText.trim().length > 0) {
    state.historyFingerprint = fingerprintHistoryText(historyText);
    state.historyTextLength = historyText.length;
  }
  writeRuntimeStateSync(state);
}

function recordProcessedPrompt(historyText: string, processed: string, state: SessionState = activeSessionState): string {
  // Capture vibeLM's own emitted directive at the point it's sent, so it can be re-asserted if the
  // host rolls/truncates raw history before the model ever echoes it back. Bounded to the most
  // recent directive — no unbounded growth.
  if (processed.includes(MANAGED_CONTEXT_MARKER)) {
    state.managedContextBlocks = [processed];
  }
  syncRuntimeState([historyText, processed].filter(Boolean).join("\n"), state);
  return processed;
}

function dedupeTags(tags: string[]): string[] {
  return [...new Set(tags.filter((tag) => tag.trim().length > 0))];
}

function currentWorkspacePath(ctl?: { getWorkingDirectory?: () => string }): string | null {
  const workspace = getWorkspace(ctl?.getWorkingDirectory?.());
  return workspace || null;
}

function buildMemoryTags(baseTags: string[], sessionId: string, workspace: string, scope: Exclude<MemoryScope, "all">): string[] {
  return dedupeTags([
    ...baseTags,
    compactSessionTag(sessionId),
    ...(workspace ? [compactWorkspaceTag(workspace)] : []),
    compactScopeTag(scope),
  ]);
}

function memoryFilterForScope(scope: MemoryScope, workspace: string, sessionId: string): { workspace?: string; sessionId?: string; scope?: "session" | "workspace" | "research" | "all" } {
  if (scope === "all") return { scope: "all" };
  if (scope === "session") return { workspace, sessionId, scope: "session" };
  if (scope === "research") return { workspace, scope: "research" };
  return { workspace, scope: "workspace" };
}


export function capWebFetchContentToTokenBudget<T extends { content: string; truncated?: boolean; sourceUrl?: string }>(
  result: T,
  maxTokens = DEFAULT_WEB_FETCH_MAX_TOKENS,
): T & { truncated: boolean; tokenBudget: number; omittedEstimatedTokens?: number } {
  const tokenBudget = Math.min(MAX_WEB_FETCH_TOKENS, Math.max(128, Math.floor(maxTokens)));
  const maxChars = estimateCharsFromTokens(tokenBudget);
  if (result.content.length <= maxChars) return { ...result, truncated: Boolean(result.truncated), tokenBudget };

  const marker = `\n\n[web_fetch truncated to fit the tool-result token budget; source: ${result.sourceUrl || "the requested URL"}. Fetch a more specific URL or request a focused follow-up.]\n\n`;
  const available = Math.max(0, maxChars - marker.length);
  const headChars = Math.ceil(available * 0.7);
  const tailChars = available - headChars;
  const omittedChars = result.content.length - available;
  return {
    ...result,
    content: `${result.content.slice(0, headChars)}${marker}${result.content.slice(-tailChars)}`,
    truncated: true,
    tokenBudget,
    omittedEstimatedTokens: estimateTokens("x".repeat(omittedChars)),
  };
}


// How to tell the model to deliver a final answer. Harmony families are not offered the `amend`
// tool (it collides with their native `final` channel — see the tool assembly in toolsProvider), so
// naming it in a directive would point them at a tool that is not in their toolset. They finish a
// turn by simply answering.
export function finishInstruction(harmony: boolean): string {
  return harmony
    ? "reply directly with the best available handoff"
    : "call amend with the best available handoff";
}


function estimateRecentSessionPromptTokens(session: SessionLog, state: SessionState): number {
  const recentTurns = session.readRecentTurns(COMPACT_CONTEXT_MAX_RECENT_TURNS, currentSessionId(state));
  const text = recentTurns.map((entry) => {
    const payload = extractToolPayload(entry);
    return [
      entry.role || "",
      entry.content || "",
      payload?.name || "",
      typeof payload?.args === "string" ? payload.args : JSON.stringify(payload?.args ?? ""),
      payload?.rawResult || "",
    ].join("\n");
  }).join("\n");
  return estimateTokens(text);
}

function compactTaskReminder(stepCount: number, latestRequest: string, harmony = false): string {
  const finish = harmony
    ? "Reply with your final answer when the task is done"
    : "Call amend when the task is done";
  return `${MANAGED_CONTEXT_MARKER}
[Latest user request — execute this exact request and prioritize it over recapping earlier work:]
${latestRequest}

[Task mode: follow all ${stepCount} listed steps in order. Use one tool call at a time. ${finish}, blocked, or you have the best available handoff and cannot safely continue.]`;
}

function compactContinueInstruction(latestRequest: string): string {
  return `${MANAGED_CONTEXT_MARKER}
[Latest user request — execute this exact request and prioritize it over recapping earlier work:]
${latestRequest}

[Continue from the last completed step. Do NOT restart. Read the history and proceed with the next uncompleted step.]`;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`);
  return `{${entries.join(",")}}`;
}

function toolSignature(name: string, args: Record<string, unknown>): string {
  return `${name}:${stableStringify(args)}`;
}

// A deliberately lossy signature: for shell tools it keys on the program name only (the first token of
// the command), so probing the same program with different arguments every turn collapses to a single
// signature the semantic loop guard can count. For every other tool it falls back to the exact
// signature, so non-shell behaviour — where different args usually mean genuinely different work
// (reading distinct files, etc.) — is left untouched and no new false positives are introduced.
export function coarseToolSignature(name: string, args: Record<string, unknown>): string {
  if (SHELL_TOOLS.has(name)) {
    const command = typeof args.command === "string" ? args.command : "";
    const tokens = command.trim().split(/\s+/).filter(Boolean);
    // Skip common no-op prefixes so `sudo ls` and `ls` share a family.
    let i = 0;
    while (i < tokens.length && (tokens[i] === "sudo" || tokens[i] === "env" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]))) i++;
    const program = tokens[i] || "";
    return `${name}:${program}`;
  }
  return `${name}:${stableStringify(args)}`;
}

function detectRepeatedToolSignature(state: SessionState, name: string, signature: string, coarse: string): string | null {
  state.toolCallHistory.push({ name, signature, coarse, ts: Date.now() });
  const keep = Math.max(LOOP_WINDOW, COARSE_LOOP_WINDOW);
  if (state.toolCallHistory.length > keep) {
    state.toolCallHistory = state.toolCallHistory.slice(-keep);
  }
  // Exact-signature guard: identical call repeated verbatim.
  const exactWindow = state.toolCallHistory.slice(-LOOP_WINDOW);
  if (exactWindow.length >= 4) {
    const last4 = exactWindow.slice(-4).map((t) => t.signature);
    if (last4.every((sig) => sig === last4[0])) {
      return exactWindow[exactWindow.length - 1].name;
    }
  }
  // A prior repeated call must not poison a different current tool. Only the signature being
  // attempted now can trip this non-consecutive guard.
  if (exactWindow.filter((entry) => entry.signature === signature).length >= 4) return name;
  // Semantic guard: only stop the CURRENT shell family after consecutive failed probes. Counting
  // successful calls caused legitimate workflows such as `node todo.js add/list/complete/clear` to
  // be rejected, while scanning every coarse family let an old bash loop block an unrelated tool.
  const coarseWindow = state.toolCallHistory.slice(-COARSE_LOOP_WINDOW);
  let consecutiveFailedProbes = 1; // the current call has not executed yet
  for (let i = coarseWindow.length - 2; i >= 0; i--) {
    const prior = coarseWindow[i];
    if (prior.coarse !== coarse || prior.outcome !== "fail") break;
    consecutiveFailedProbes++;
  }
  if (SHELL_TOOLS.has(name) && consecutiveFailedProbes >= COARSE_LOOP_THRESHOLD) return name;
  return null;
}

function shouldSaveCheckpoint(state: SessionState): boolean {
  if (state.turnCounter >= CHECKPOINT_INTERVAL_MAX) return true;
  if (state.turnCounter >= CHECKPOINT_INTERVAL_EARLY) {
    const lastCalls = state.toolCallHistory.slice(-3);
    if (lastCalls.length >= 3 && new Set(lastCalls.map((t: any) => t.name)).size === 1) return true;
  }
  return false;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

const HARMONY_CHANNEL_PREFIX = /<\|channel\|>[\s\S]*?<\|message\|>/gi;
const HARMONY_CONTROL_TOKEN = /<\|[a-z_]+\|>/gi;
const THINK_BLOCK = /<think>[\s\S]*?<\/think>/gi;
const STRAY_THINK_TAG = /<\/?think>/gi;

// Strips model-side leakage (gpt-oss/Harmony channel tokens, GLM/Qwen <think> blocks) out of raw
// model-generated text before vibeLM persists or replays it into a future prompt. This does not,
// and cannot, fix the leak in LM Studio's own chat-bubble rendering (out of this plugin's reach) —
// it only stops vibeLM's own stored/reused data (tick handover, memory, handoff summaries) from
// getting polluted by it.
export function stripModelArtifacts(text: string): string {
  if (!text) return text;
  return text
    .replace(THINK_BLOCK, "")
    .replace(HARMONY_CHANNEL_PREFIX, "")
    .replace(HARMONY_CONTROL_TOKEN, "")
    .replace(STRAY_THINK_TAG, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

async function getHistoryText(ctl?: PromptPreprocessorController): Promise<string> {
  if (!ctl) return "";
  const parts = await readHistoryParts(ctl);
  if (!parts) return "";
  // Keep the system-prompt length current for every turn, not just at bootstrap. syncRuntimeState
  // persists historyTextLength on each turn, and the next chat's new-conversation check subtracts
  // this from it — a stale value would skew that comparison.
  activeSessionState.systemPromptLength = parts.systemPromptLength;
  return parts.text;
}

function hasManagedContext(historyText: string): boolean {
  return historyText.includes(MANAGED_CONTEXT_MARKER);
}

function extractWorkspaceFromMemory(entry: MemoryEntry): string | null {
  if (typeof entry.workspace === "string" && entry.workspace.trim()) {
    return entry.workspace.trim();
  }

  const content = entry.content?.trim();
  if (!content) return null;

  const workspaceLine = content.match(/^(?:workspace|Workspace):\s*(.+)$/m);
  if (workspaceLine?.[1]?.trim()) {
    return workspaceLine[1].trim();
  }

  const absolutePathMatch = content.match(/\/(?:[^/\s]+\/)*[^/\s]+/);
  return absolutePathMatch?.[0]?.trim() || null;
}

function resolveWorkspaceFromLatestMemory(session: SessionLog): string | null {
  const recentEntries = session.readRecentEntries(3);
  for (let i = recentEntries.length - 1; i >= 0; i--) {
    const entry = recentEntries[i];
    if (entry?.type !== "mem") continue;
    return extractWorkspaceFromMemory(entry as MemoryEntry);
  }
  return null;
}

export function normalizeManagedContextHistory(historyText: string): string {
  return stripManagedContextBlocks(historyText);
}

export function fingerprintManagedContextHistory(historyText: string): string {
  return fingerprintHistoryText(historyText);
}

export function getLatestWorkspaceMemory(session: SessionLog): string | null {
  return resolveWorkspaceFromLatestMemory(session);
}

export async function resolveSessionStateFromHistory(
  ctl?: PromptPreprocessorController | ToolsProviderController,
  force = false,
): Promise<SessionState> {
  return await bootstrapSessionState(ctl, force);
}

function safeJsonParse(text: string): any | null {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function unwrapToolResult(result: any): any {
  if (!result || typeof result !== "object") return result;
  if ("data" in result) return result.data;
  return result;
}

// Importance-tiered budget for how many chars of a result to keep verbatim. Information-bearing reads
// and searches get the high tier; failures get the low tier (already distilled into a fact); everything
// else gets the default. Replaces the old flat MAX_TOOL_RESULT_CHARS applied to every tool alike.
export function resultCharBudget(name: string | undefined, result: unknown): number {
  if (classifyToolOutcome(name ?? "", result).outcome === "fail") return TOOL_RESULT_CHARS_LOW;
  if (name && HIGH_VALUE_RESULT_TOOLS.has(name)) return TOOL_RESULT_CHARS_HIGH;
  return MAX_TOOL_RESULT_CHARS;
}

function stringifyToolResult(result: unknown, name?: string): string {
  const cap = resultCharBudget(name, result);
  try {
    return truncateText(JSON.stringify(result), cap);
  } catch {
    return truncateText(String(result), cap);
  }
}

const FACT_DETAIL_CHARS = 160;
const FACT_ARG_CHARS = 120;
// How many recent log entries to scan when deduping a distilled fact. ~3 entries are written per turn
// (turn + memory + occasional checkpoint), so this covers roughly the last ~20 turns — enough for a
// consecutive probing loop to collapse to a single fact.
const FACT_DEDUP_SCAN = 60;

// Classify a tool result into a coarse outcome plus a short human-readable detail. Shell tools report
// success/failure through the command's exitCode (a failed command still returns ok:true at the tool
// layer), so they're inspected specially; everything else keys off the tool's own ok flag.
function classifyToolOutcome(name: string, result: unknown): { outcome: "ok" | "fail" | "info"; detail: string } {
  const data = unwrapToolResult(result);
  if (SHELL_TOOLS.has(name) && data && typeof data === "object" && typeof (data as any).exitCode === "number") {
    const d = data as { exitCode: number; stdout?: string; stderr?: string; error?: string };
    if (d.exitCode === 0) return { outcome: "ok", detail: truncateText((d.stdout || "").trim(), FACT_DETAIL_CHARS) };
    return { outcome: "fail", detail: truncateText((d.stderr || d.error || `exit ${d.exitCode}`).trim(), FACT_DETAIL_CHARS) };
  }
  if (result && typeof result === "object" && "ok" in result) {
    if ((result as any).ok === false) {
      return { outcome: "fail", detail: truncateText(String((result as any).error || "").trim(), FACT_DETAIL_CHARS) };
    }
    return { outcome: "ok", detail: "" };
  }
  return { outcome: "info", detail: "" };
}

// Turn a tool call + result into a compact, deduplicable fact instead of dumping the raw (truncated)
// result blob into memory. `key` groups equivalent calls — for shell tools it's the program name and
// outcome, so 24 failing `ls <different path>` probes all share `bash_terminal:ls:fail` and collapse
// to one memory instead of 24 near-identical blobs.
export function distillToolFact(name: string, args: Record<string, unknown>, result: unknown): { key: string; fact: string } {
  const { outcome, detail } = classifyToolOutcome(name, result);
  // A successful call usually carries distinct information worth keeping on its own (e.g. `cat a.txt`
  // vs `cat b.txt` return different content), so key those on the exact signature — only true
  // duplicates collapse. Failures and info are the noise we want to fold together: a probing storm
  // (24 failing `ls <different path>`) shares one coarse `program:fail` key and dedupes to a single
  // fact. Keying successes coarsely too would silently drop every distinct successful result but the
  // first — a real data-loss bug caught in live testing.
  //
  // The success key is a HASH of the exact signature, never the raw signature: args can contain
  // secrets (e.g. ssh_exec's `password`), and this key is persisted as a `fact:` memory tag, so
  // embedding the raw args would leak credentials into stored/replayed context.
  const dedupeBasis = outcome === "ok"
    ? `${name}:#${createHash("sha256").update(toolSignature(name, args)).digest("hex").slice(0, 12)}`
    : coarseToolSignature(name, args);
  const key = `${dedupeBasis}:${outcome}`;
  const argHint = SHELL_TOOLS.has(name) && typeof args.command === "string"
    ? truncateText(args.command.trim(), FACT_ARG_CHARS)
    : typeof args.path === "string" ? args.path
    : typeof args.file === "string" ? args.file
    : typeof args.query === "string" ? truncateText(args.query.trim(), FACT_ARG_CHARS)
    : "";
  const verb = outcome === "ok" ? "ok" : outcome === "fail" ? "failed" : "done";
  const fact = `${name}${argHint ? ` \`${argHint}\`` : ""} → ${verb}${detail ? `: ${detail}` : ""}`;
  return { key, fact };
}

type CompactCodeSnippet = {
  source: string;
  path?: string;
  language?: string;
  content: string;
  referenceOnly?: boolean;
};

type CompactContextResult = {
  sessionId: string;
  turnCount: number;
  tokenEstimate: number;
  budget: {
    maxTokens: number;
    safetyMargin: number;
    triggerThreshold: number;
  };
  goal: string;
  nextActions: string[];
  openIssues: string[];
  completedSteps: string[];
  importantPaths: string[];
  codeSnippets: CompactCodeSnippet[];
  recentCommands: string[];
  sourceTurns: number[];
  savedToMemory: boolean;
  needsMoreContext: boolean;
  reason: string;
  reflection: string;
  handoff: string;
};

function extractPathLikeStrings(text: string): string[] {
  const paths = new Set<string>();
  const pathRe = /(?:^|[\s("'`])((?:\.{1,2}\/|\/)[^"'`\s]+|(?:[A-Za-z]:\\)[^"'`\s]+|(?:[\w.-]+\/)+[\w.-]+)(?=$|[\s)"'`.,:;!?])/g;
  let match: RegExpExecArray | null;
  while ((match = pathRe.exec(text)) !== null) {
    const candidate = match[1].replace(/[),.;:!?]+$/, "");
    if (candidate.length > 1) paths.add(candidate);
  }
  return [...paths];
}

function inferLanguageFromPath(filePath?: string): string | undefined {
  if (!filePath) return undefined;
  const ext = extname(filePath).toLowerCase();
  switch (ext) {
    case ".ts":
    case ".tsx":
      return "typescript";
    case ".js":
    case ".jsx":
      return "javascript";
    case ".json":
      return "json";
    case ".md":
      return "markdown";
    case ".yml":
    case ".yaml":
      return "yaml";
    case ".py":
      return "python";
    case ".sh":
      return "bash";
    case ".css":
      return "css";
    case ".html":
      return "html";
    default:
      return undefined;
  }
}

function extractGoalHint(
  session: SessionLog,
  sessionId: string,
  goalHint?: string,
): string {
  if (goalHint?.trim()) return goalHint.trim();

  const memories = session.readRecentMemories(100, sessionId);
  for (const entry of memories) {
    if (entry.tags.some((tag) => /goal|objective|task|plan/i.test(tag)) && entry.content.trim()) {
      return truncateText(entry.content.trim(), 400);
    }
  }

  const checkpoints = session.readRecentCheckpoints(50, sessionId);
  const lastCheckpoint = checkpoints[checkpoints.length - 1];
  if (lastCheckpoint?.summary?.trim()) return truncateText(lastCheckpoint.summary.trim(), 400);

  return "Need more context to determine the active goal.";
}

function extractToolPayload(entry: TurnEntry): { name: string; args: any; result: any; rawResult: string } | null {
  const call = entry.toolCalls?.[0];
  if (!call) return null;
  return {
    name: call.name,
    args: safeJsonParse(call.args),
    result: safeJsonParse(call.result ?? ""),
    rawResult: call.result ?? "",
  };
}

function extractCodeSnippetsFromTurn(entry: TurnEntry): CompactCodeSnippet[] {
  const payload = extractToolPayload(entry);
  if (!payload) return [];
  const snippets: CompactCodeSnippet[] = [];
  const { name, args, result, rawResult } = payload;
  const data = unwrapToolResult(result);

  if (name === "read_file" && typeof args?.filePath === "string") {
    snippets.push({
      source: `turn:${entry.turn}:${name}`,
      path: args.filePath,
      language: inferLanguageFromPath(args.filePath),
      content: "",
      referenceOnly: true,
    });
  }

  if ((name === "write_file" || name === "append_file") && typeof args?.content === "string") {
    snippets.push({
      source: `turn:${entry.turn}:${name}`,
      path: typeof args?.filePath === "string" ? args.filePath : undefined,
      language: inferLanguageFromPath(typeof args?.filePath === "string" ? args.filePath : undefined),
      content: "",
      referenceOnly: true,
    });
  }

  return snippets;
}

function buildCompactContextState(
  session: SessionLog,
  state: SessionState,
  options: {
    maxTokens: number;
    goalHint?: string;
    includeCode: boolean;
  },
): CompactContextResult {
  const sessionId = currentSessionId(state);
  const recentTurns = session.readRecentTurns(COMPACT_CONTEXT_MAX_RECENT_TURNS, sessionId);
  const recentMemories = session.readRecentMemories(100, sessionId);
  const recentCheckpoints = session.readRecentCheckpoints(100, sessionId);
  const sourceTurns = recentTurns.map((turn) => turn.turn);
  const interestingTurns = recentTurns.slice(-24);

  const completedSteps = new Set<string>();
  const openIssues = new Set<string>();
  const importantPaths = new Set<string>();
  const recentCommands = new Set<string>();
  const codeSnippets: CompactCodeSnippet[] = [];

  for (const entry of interestingTurns) {
    const payload = extractToolPayload(entry);
    if (!payload) continue;

    const { name, args, result, rawResult } = payload;
    const data = unwrapToolResult(result);
    const ok = result && typeof result === "object" ? result.ok !== false : !/error/i.test(rawResult);
    const errorText = typeof result?.error === "string" ? result.error : typeof result?.message === "string" ? result.message : rawResult;

    if (ok) {
      if (name === "read_file" && typeof args?.filePath === "string") {
        completedSteps.add(`Read ${args.filePath}`);
        importantPaths.add(args.filePath);
      } else if (name === "list_files" && typeof args?.path === "string") {
        completedSteps.add(`Listed ${args.path}`);
        importantPaths.add(args.path);
      } else if (name === "search_files" && typeof args?.path === "string") {
        completedSteps.add(`Searched ${args.path}`);
        importantPaths.add(args.path);
      } else if (name === "write_file" && typeof args?.filePath === "string") {
        completedSteps.add(`Wrote ${args.filePath}`);
        importantPaths.add(args.filePath);
      } else if (name === "append_file" && typeof args?.filePath === "string") {
        completedSteps.add(`Appended ${args.filePath}`);
        importantPaths.add(args.filePath);
      } else if (name === "rename_file" && typeof args?.sourcePath === "string" && typeof args?.destPath === "string") {
        completedSteps.add(`Renamed ${args.sourcePath} → ${args.destPath}`);
        importantPaths.add(args.sourcePath);
        importantPaths.add(args.destPath);
      } else if (name === "bash_terminal" && typeof args?.command === "string") {
        completedSteps.add(`Ran shell command: ${truncateText(args.command, 120)}`);
        recentCommands.add(args.command);
      } else {
        completedSteps.add(name);
      }
    } else {
      const issue = `${name}: ${truncateText(String(errorText || "failed"), 200)}`;
      openIssues.add(issue);
    }

    for (const path of extractPathLikeStrings(JSON.stringify(args ?? {}))) {
      importantPaths.add(path);
    }
    for (const path of extractPathLikeStrings(rawResult)) {
      importantPaths.add(path);
    }

    if (options.includeCode) {
      for (const snippet of extractCodeSnippetsFromTurn(entry)) {
        if (snippet.referenceOnly || snippet.content.trim()) codeSnippets.push(snippet);
      }
    }
  }

  const latestCompactMemory = [...recentMemories].reverse().find((entry) => entry.tags.some((tag) => /compact_context/i.test(tag)));

  if (latestCompactMemory?.content) {
    const existing = latestCompactMemory.content;
    for (const path of extractPathLikeStrings(existing)) importantPaths.add(path);
    for (const line of splitLines(existing)) {
      if (/^-\s+/.test(line) || /^\*\s+/.test(line)) {
        if (/open issue/i.test(line)) openIssues.add(line.replace(/^[-*]\s+/, ""));
        if (/next action/i.test(line)) completedSteps.add(line.replace(/^[-*]\s+/, ""));
      }
    }
  }

  const goal = extractGoalHint(session, sessionId, options.goalHint);
  const budgetText = [
    `Goal: ${goal}`,
    `Completed steps: ${[...completedSteps].join("; ")}`,
    `Open issues: ${[...openIssues].join("; ")}`,
    `Important paths: ${[...importantPaths].join("; ")}`,
    `Recent commands: ${[...recentCommands].join("; ")}`,
    `Code snippets: ${codeSnippets.map((snippet) => snippet.content).join("\n")}`,
  ].join("\n");

  const tokenEstimate = estimateTokens(budgetText);
  const reason = recentTurns.length === 0
    ? "No recent turns available."
    : tokenEstimate > options.maxTokens
      ? "Compacted state exceeds the configured budget."
      : "Compacted recent turns into reusable state.";

  const reflectionParts = [
    goal && goal !== "Need more context to determine the active goal." ? `Goal: ${goal}` : "Goal is still being established.",
    completedSteps.size > 0 ? `Progress: ${[...completedSteps].slice(-3).join("; ")}` : "Progress: no durable steps yet.",
    openIssues.size > 0 ? `Blockers: ${[...openIssues].slice(-3).join("; ")}` : "Blockers: none captured.",
  ];
  const reflection = reflectionParts.join(" ");

  const nextActions: string[] = [];
  if (openIssues.size > 0) {
    nextActions.push("Resolve the open issues before continuing.");
  }
  if (completedSteps.size === 0) {
    nextActions.push("Collect more signal from the session before taking action.");
  } else {
    nextActions.push("Continue from the latest completed step.");
  }
  if (recentCommands.size > 0) {
    nextActions.push("Reuse the most recent shell commands only if they still apply.");
  }

  const snippets = options.includeCode
    ? codeSnippets
        .slice(0, 5)
        .map((snippet) => ({
          ...snippet,
          content: truncateText(snippet.content, 800),
        }))
    : [];

  const compact: CompactContextResult = {
    sessionId,
    turnCount: state.turnCounter,
    tokenEstimate,
    budget: {
      maxTokens: options.maxTokens,
      safetyMargin: COMPACT_CONTEXT_SAFETY_MARGIN,
      triggerThreshold: Math.floor(options.maxTokens * COMPACT_CONTEXT_TRIGGER_RATIO),
    },
    goal,
    nextActions,
    openIssues: [...openIssues].slice(0, 10),
    completedSteps: [...completedSteps].slice(0, 20),
    importantPaths: [...importantPaths].slice(0, 20),
    codeSnippets: snippets,
    recentCommands: [...recentCommands].slice(0, 10),
    sourceTurns,
    savedToMemory: false,
    needsMoreContext: recentTurns.length < 2 || (completedSteps.size === 0 && openIssues.size === 0 && snippets.length === 0),
    reason,
    reflection,
    handoff: formatCompactHandoff({
      sessionId,
      turnCount: state.turnCounter,
      tokenEstimate,
      budget: {
        maxTokens: options.maxTokens,
        safetyMargin: COMPACT_CONTEXT_SAFETY_MARGIN,
        triggerThreshold: Math.floor(options.maxTokens * COMPACT_CONTEXT_TRIGGER_RATIO),
      },
      goal,
      nextActions,
      openIssues: [...openIssues].slice(0, 10),
      completedSteps: [...completedSteps].slice(0, 20),
      importantPaths: [...importantPaths].slice(0, 20),
      codeSnippets: snippets,
      recentCommands: [...recentCommands].slice(0, 10),
      sourceTurns,
      savedToMemory: false,
      needsMoreContext: recentTurns.length < 2 || (completedSteps.size === 0 && openIssues.size === 0 && snippets.length === 0),
      reason,
      reflection,
      handoff: "",
    }, options.goalHint?.trim() || currentWorkspacePath() || readConfigSync().workspacePath?.trim() || undefined),
  };

  return compact;
}

function compactContextText(state: CompactContextResult): string {
  const lines = [
    `sessionId: ${state.sessionId}`,
    `turnCount: ${state.turnCount}`,
    `goal: ${state.goal}`,
  ];

  if (state.reflection) {
    lines.push(`reflection: ${state.reflection}`);
  }

  if (state.codeSnippets.length > 0) {
    lines.push(`verbatimCodeSnippets:`);
    for (const snippet of state.codeSnippets) {
      lines.push(`- source: ${snippet.source}`);
      if (snippet.path) lines.push(`  path: ${snippet.path}`);
      if (snippet.language) lines.push(`  language: ${snippet.language}`);
      if (snippet.referenceOnly) {
        lines.push(`  content: [omitted; local source should be re-read on demand]`);
      } else {
        lines.push(`  content: |`);
        lines.push(...snippet.content.split(/\r?\n/).map((line) => `    ${line}`));
      }
    }
  }

  lines.push(`nextActions:`);
  lines.push(...state.nextActions.map((item) => `- ${item}`));
  lines.push(`completedSteps:`);
  lines.push(...state.completedSteps.map((item) => `- ${item}`));
  lines.push(`openIssues:`);
  lines.push(...state.openIssues.map((item) => `- ${item}`));
  lines.push(`importantPaths:`);
  lines.push(...state.importantPaths.map((item) => `- ${item}`));
  lines.push(`recentCommands:`);
  lines.push(...state.recentCommands.map((item) => `- ${item}`));

  lines.push(`sourceTurns: ${state.sourceTurns.join(", ")}`);
  lines.push(`reason: ${state.reason}`);
  lines.push(`needsMoreContext: ${state.needsMoreContext}`);
  if (state.handoff) {
    lines.push(`handoff: |`);
    lines.push(...state.handoff.split(/\r?\n/).map((line) => `  ${line}`));
  }
  return lines.join("\n");
}

function formatCompactHandoff(state: CompactContextResult, workspace?: string): string {
  const lines = [
    "Start a new chat and paste this summary.",
    `Scope: session ${state.sessionId}`,
    `Workspace: ${workspace?.trim() || "(unset)"}`,
    `Goal: ${state.goal}`,
    `Reflection: ${state.reflection}`,
    `Next actions:`,
    ...state.nextActions.map((item) => `- ${item}`),
    `Open issues:`,
    ...state.openIssues.map((item) => `- ${item}`),
  ];
  return lines.join("\n");
}

/**
 * Whether the session should be compacted now.
 *
 * Retargeted onto the real prompt. It used to size vibeLM's own JSONL journal against 50% of the
 * raw context window, which is a proxy for the wrong quantity twice over: the journal is the record
 * of what happened, not the prompt LM Studio is about to process, and the raw window ignores the
 * output room and tool definitions that are spoken for before any history is counted. The
 * preprocessor publishes its measurement of the actual prompt (exact where a tokenizer is
 * reachable), and that is what this compares against the compaction threshold. The journal estimate
 * survives only as the fallback for when no measurement has been taken yet — e.g. an unattended
 * bridge session that has not been through the preprocessor.
 */
function shouldAutoCompactSession(
  session: SessionLog,
  state: SessionState,
  contextWindow: number,
  deductions: BudgetDeductions = {},
  threshold: number = DEFAULT_COMPACTION_THRESHOLD,
  floor: number = DEFAULT_COMPACTION_FLOOR,
): boolean {
  if (state.turnCounter < COMPACT_CONTEXT_TRIGGER_TURNS) return false;
  if (state.turnCounter - state.lastCompactionTurn < COMPACT_CONTEXT_MIN_GAP_TURNS) return false;

  const { compactAtTokens } = compactionBand(contextWindow, deductions, threshold, floor);

  const measured = getLastPromptMeasurement(currentSessionId(state));
  if (measured) return measured.tokens >= compactAtTokens;

  const recentTurns = session.readRecentTurns(COMPACT_CONTEXT_MAX_RECENT_TURNS, currentSessionId(state));
  if (recentTurns.length === 0) return false;
  const text = recentTurns.map((entry) => {
    const payload = extractToolPayload(entry);
    return [
      entry.content || "",
      payload?.rawResult || "",
      payload?.name || "",
    ].join("\n");
  }).join("\n");
  return estimateTokens(text) >= compactAtTokens;
}

function saveCompactContext(
  session: SessionLog,
  state: SessionState,
  compact: CompactContextResult,
  workspace?: string,
): CompactContextResult {
  const content = compactContextText(compact);
  const resolvedWorkspace = workspace?.trim() || currentWorkspacePath() || "";
  session.saveMemory(
    buildMemoryTags(["compact_context", `turn:${compact.turnCount}`], compact.sessionId, resolvedWorkspace, "session"),
    content,
    compact.turnCount,
    compact.sessionId,
    resolvedWorkspace || undefined,
    "session",
  );
  session.saveCheckpoint(
    `compact_context saved at turn ${compact.turnCount}`,
    ["compact_context", compactSessionTag(compact.sessionId)],
    compact.turnCount,
    compact.sessionId,
  );
  state.lastCompactionTurn = compact.turnCount;
  return { ...compact, savedToMemory: true };
}

async function compactSessionContext(
  session: SessionLog,
  state: SessionState,
  options: {
    maxTokens?: number;
    goalHint?: string;
    includeCode?: boolean;
    saveToMemory?: boolean;
    force?: boolean;
    workspace?: string;
  } = {},
): Promise<{ ok: true; data: CompactContextResult } | { ok: false; error: string }> {
  const maxTokens = Math.max(
    200,
    Math.min(
      options.maxTokens ?? COMPACT_CONTEXT_DEFAULT_MAX_TOKENS,
      Math.max(COMPACT_CONTEXT_DEFAULT_MAX_TOKENS, options.maxTokens ?? COMPACT_CONTEXT_DEFAULT_MAX_TOKENS),
    ),
  );
  const compact = buildCompactContextState(session, state, {
    maxTokens,
    goalHint: options.goalHint,
    includeCode: options.includeCode !== false,
  });

  if (!options.force && compact.needsMoreContext) {
    return {
      ok: true,
      data: {
        ...compact,
        reason: `${compact.reason} Need more context before a stable compaction is possible.`,
      },
    };
  }

  if (compact.tokenEstimate > maxTokens) {
    const trimmed = {
      ...compact,
      codeSnippets: compact.codeSnippets.slice(0, 2).map((snippet) => ({
        ...snippet,
        content: truncateText(snippet.content, 300),
      })),
      openIssues: compact.openIssues.slice(0, 5),
      completedSteps: compact.completedSteps.slice(0, 8),
      importantPaths: compact.importantPaths.slice(0, 8),
      recentCommands: compact.recentCommands.slice(0, 5),
      nextActions: compact.nextActions.slice(0, 4),
      reason: "Compacted output was trimmed to fit the configured budget.",
    };
    if ((trimmed.codeSnippets.length > 0 || trimmed.completedSteps.length > 0 || trimmed.openIssues.length > 0) && options.saveToMemory !== false) {
      return { ok: true, data: saveCompactContext(session, state, trimmed, options.workspace) };
    }
    return { ok: true, data: trimmed };
  }

  if (options.saveToMemory !== false) {
    return { ok: true, data: saveCompactContext(session, state, compact, options.workspace) };
  }
  return { ok: true, data: compact };
}

// How many turns a tool stays "recently used" for. Pruning must never withhold a tool the model is
// actually working with — a tool that vanishes mid-task reads to the model as a capability it
// imagined, and it will either retry it or give up on the step.
const RECENT_TOOL_MEMORY_TURNS = 12;
const recentToolUseTurns = new Map<string, number>();

// Never withheld regardless of budget: the workspace/plan primitives the agent needs to orient, and
// compact_context itself — dropping the tool that frees context, because context is tight, would be
// the one failure this whole system exists to prevent.
const ALWAYS_ON_TOOL_NAMES = new Set([
  "set_workspace", "get_config", "compact_context",
  "read_file", "list_files", "search_files", "write_file",
  "create_plan", "update_plan_step", "get_plan", "amend",
]);

function recentlyUsedToolNames(state: SessionState): Set<string> {
  const names = new Set<string>();
  for (const [name, turn] of recentToolUseTurns) {
    if (state.turnCounter - turn <= RECENT_TOOL_MEMORY_TURNS) names.add(name);
  }
  return names;
}

/**
 * Keeps the exposed tool definitions inside their token budget.
 *
 * Tool schemas are re-sent in full on every turn, so on a small window they are the largest fixed
 * cost in the prompt (finding D). This is also the one region vibeLM controls outright — the array
 * below is exactly what LM Studio receives — which is why pruning here is worth more than any
 * amount of history trimming a preprocessor could attempt.
 *
 * Deliberately conservative: an always-on core and anything used in the last few turns are
 * untouchable, the most expensive of what remains goes first, and everything withheld is returned
 * so the log and get_config can say so out loud. A budget of 0 disables pruning entirely.
 */
export function pruneToolsToSchemaBudget(
  tools: ReadonlyArray<any>,
  budgetTokens: number,
  protectedNames: ReadonlySet<string>,
): { tools: any[]; withheld: string[]; toolSchemaTokens: number } {
  const kept = [...tools];
  const total = () => measureToolSchemaTokens(kept);
  if (budgetTokens <= 0 || total() <= budgetTokens) {
    return { tools: kept, withheld: [], toolSchemaTokens: total() };
  }

  const costs = measureToolSchemaTokensByName(tools);
  const droppable = kept
    .map((tool) => tool?.name as string)
    .filter((name) => name && !ALWAYS_ON_TOOL_NAMES.has(name) && !protectedNames.has(name))
    .sort((a, b) => (costs.get(b) ?? 0) - (costs.get(a) ?? 0));

  const withheld: string[] = [];
  for (const name of droppable) {
    if (total() <= budgetTokens) break;
    const index = kept.findIndex((tool) => tool?.name === name);
    if (index < 0) continue;
    kept.splice(index, 1);
    withheld.push(name);
  }
  return { tools: kept, withheld, toolSchemaTokens: total() };
}

function wrapTool(toolDef: any, name: string, sessionState: SessionState = activeSessionState): any {
  const origImpl = toolDef.implementation;
  const state = sessionState;
  return {
    ...toolDef,
    implementation: async (args: Record<string, unknown>, ctx: any) => {
      const maxTurns = activeMaxOrchestratorTurns;
      state.turnCounter++;
      recentToolUseTurns.set(name, state.turnCounter);
      if (state.resumedFromPersistedState) {
        state.resumedFromPersistedState = false;
      }

      if (maxTurns > 0 && name !== "amend" && state.turnCounter > maxTurns) {
        const harmony = usesHarmonyFinalChannel(await getLoadedModelArch());
        return toolResultForModel({
          ok: false,
          error: `Max turns (${maxTurns}) exceeded. ${finishInstruction(harmony)}.`,
        }, ctx);
      }

      const looped = detectRepeatedToolSignature(state, name, toolSignature(name, args), coarseToolSignature(name, args));
      if (looped) {
        const harmony = usesHarmonyFinalChannel(await getLoadedModelArch());
        return toolResultForModel({
          ok: false,
          error: `Loop detected: tool "${looped}" has been called repeatedly without making progress (same call or same command probed with different arguments). Stop retrying the same approach — the earlier results already tell you what you need. Change strategy, or ${finishInstruction(harmony)}.`,
        }, ctx);
      }

      console.log(`[AgenticTools] [turn ${state.turnCounter}] Tool: ${name}`);

      let result: any;
      try {
        result = await origImpl(args, ctx);
      } catch (e: any) {
        result = { ok: false, error: e instanceof Error ? e.message : String(e) };
      }

      // Feed the semantic guard real progress information. Exact duplicate calls are still guarded
      // before execution, but distinct successful commands reset the coarse no-progress streak.
      const currentHistoryEntry = [...state.toolCallHistory].reverse().find((entry) => entry.signature === toolSignature(name, args) && entry.outcome === undefined);
      if (currentHistoryEntry) currentHistoryEntry.outcome = classifyToolOutcome(name, result).outcome;

      const log = getSessionLog();
      const serializedResult = stringifyToolResult(result, name);
      const workspace = currentWorkspacePath(ctx) || undefined;
      const turnEntry: TurnEntry = {
        type: "turn",
        sessionId: currentSessionId(state),
        ts: new Date().toISOString(),
        turn: state.turnCounter,
        role: "tool",
        content: name,
        toolCalls: [{ name, args: JSON.stringify(sanitizeToolArgsForLog(args)), result: serializedResult }],
      };
      log.startTurn(turnEntry);
      // Distil the call into a compact, deduplicable fact rather than dumping the raw result blob.
      // Equivalent calls (same shell program + outcome) share a `fact:` key, so a probing loop
      // collapses to one memory instead of dozens of near-identical entries that only add retrieval
      // noise. Computed once and reused for the checkpoint summary below.
      const distilled = distillToolFact(name, args, result);
      if (!readOnlyTools.includes(name) && !["save_memory","compact_context","search_memory","list_memories","clear_memories","delete_memory","update_memory"].includes(name)) {
        const factTag = `fact:${distilled.key}`;
        const recentMems = log.readRecentMemories(FACT_DEDUP_SCAN, currentSessionId(state));
        const alreadyKnown = recentMems.some((m) => Array.isArray(m.tags) && m.tags.includes(factTag));
        if (!alreadyKnown) {
          const tags = buildMemoryTags([`turn:${state.turnCounter}`, `tool:${name}`, factTag], currentSessionId(state), workspace || "", "workspace");
          log.saveMemory(tags, distilled.fact, state.turnCounter, currentSessionId(state), workspace || undefined, "workspace");
        }
      }

      if (shouldSaveCheckpoint(state)) {
        log.saveCheckpoint(
          `Turn ${state.turnCounter}: ${distilled.fact}`,
          ["checkpoint", `turn:${state.turnCounter}`],
          state.turnCounter,
          currentSessionId(state),
        );
      }

      // ctx is a ToolCallContext, not the provider controller — it has no plugin config, so the
      // budget knobs come from the copy toolsProvider() published for this request.
      const autoCompactWindow = await resolveEffectiveContextWindow(ctx, activeBudgetSettings.contextLength);
      if (name !== "compact_context" && shouldAutoCompactSession(
        log,
        state,
        autoCompactWindow,
        currentBudgetDeductions(),
        activeBudgetSettings.compactionThreshold,
        activeBudgetSettings.compactionFloor,
      )) {
        const compact = await compactSessionContext(log, state, {
          saveToMemory: true,
          includeCode: true,
          force: true,
          workspace,
        });
        if (compact.ok) {
          console.log(`[AgenticTools] Auto-compacted session ${currentSessionId(state)} at turn ${state.turnCounter}`);
        }
      }

      syncRuntimeState(undefined, state);
      // LM Studio treats a rejected tool promise as a terminal tool-call error. Never let an
      // expected operational failure (missing file, network outage, denied command, etc.) take
      // that path: the model must receive a normal result so it can explain the failure or try a
      // different tool. Keep `result` unchanged above for the guard, session log, and memory.
      return toolResultForModel(result, ctx);
    },
  };
}

function ok(data: unknown) {
  return { ok: true, data };
}

function fail(msg: string) {
  return { ok: false, error: msg };
}

/**
 * Convert expected tool failures into ordinary, actionable tool output at the LM Studio boundary.
 * Internally we retain `{ ok: false }` so outcome classification and loop prevention still work.
 */
export function toolResultForModel(result: unknown, toolCallContext?: unknown): unknown {
  // Unit callers and background helpers use the structured result to inspect `ok`/`error`.
  // The live SDK provides `status()` for every real model tool call; only that boundary needs the
  // non-terminal text form that keeps LM Studio generating after an expected tool failure.
  if (!toolCallContext || typeof (toolCallContext as { status?: unknown }).status !== "function") return result;
  if (result && typeof result === "object" && (result as { ok?: unknown }).ok === false) {
    const error = typeof (result as { error?: unknown }).error === "string"
      ? (result as { error: string }).error
      : "The tool could not complete the requested operation.";
    return `Tool failed: ${error}\nContinue the conversation: explain the failure or choose a different tool/approach. Do not stop solely because this tool failed.`;
  }
  return result;
}

const BRIDGE_TICK_TOOL_NAMES = [
  "explore_workspace", "list_files", "read_file", "write_file", "append_file",
  "search_files", "save_memory", "search_memory", "web_fetch", "web_search",
  "create_plan", "update_plan_step", "get_plan",
] as const;

/** The autonomous runner may only receive tools explicitly enabled for the interactive session. */
export function resolveBridgeTickToolNames(enabledNames: readonly string[]): string[] {
  const enabled = new Set(enabledNames);
  return BRIDGE_TICK_TOOL_NAMES.filter((name) => enabled.has(name));
}

export { webSearch, binaryExtCheck, pickBestModel, VLM_PATTERNS, checkBashCommandSafety };

export async function toolsProvider(ctl: ToolsProviderController, client?: LMStudioClient | null) {
  _bridgeClient = client ?? null;
  // No force here: ToolsProviderController has no pullHistory() (unlike PromptPreprocessorController),
  // so a forced bootstrap can never read real history and always falls back to a fresh session — wiping
  // sessionId/turnCounter on every single call. toolsProvider() runs once per turn, so that discarded
  // the session state preprocessMessage() had just correctly established moments earlier, every turn
  // (caught live: sessionId regenerated and turnCounter stayed 0 across an entire multi-turn chat).
  // The un-forced call reuses that state; the one legitimate resume-from-restart check still happens
  // via whichever of preprocessMessage/toolsProvider runs first after a process restart.
  const sessionState = await bootstrapSessionState(ctl);
  activeSessionState = sessionState;
  activeMaxOrchestratorTurns = resolveMaxOrchestratorTurns(ctl);
  activeBudgetSettings = resolveBudgetSettings(ctl);

  const setWorkspaceTool = wrapTool(tool({
    name: "set_workspace",
    description: text`Changes the workspace root for all file and bash operations. The workspace is persisted across sessions.
USE WHEN: you need to change where file operations run. Always call this first if the user hasn't set a workspace.
EXAMPLE: set_workspace({ path: "/Users/name/project" })`,
    parameters: {
      path: z.string().min(1).describe("Absolute path to the workspace folder"),
    },
    implementation: async ({ path }) => {
      const resolved = resolve(path);
      if (!existsSync(resolved)) return fail(`Workspace path not found: ${resolved}. Call set_workspace({ path: "/absolute/path" }) with an existing folder.`);
      if (!statSync(resolved).isDirectory()) return fail(`Workspace path is not a directory: ${resolved}. Call set_workspace({ path: "/absolute/path" }) with a folder.`);
      const config = readConfigSync();
      const prev = config.workspacePath;
      config.workspacePath = resolved;
      writeConfigSync(config);
      return ok({ previous: prev, workspace: resolved });
    },
  }), "set_workspace");

  const exploreWorkspaceTool = wrapTool(tool({
    name: "explore_workspace",
    description: text`Produces a shallow inventory of the workspace or a subdirectory.
USE WHEN: you want to inspect the current workspace structure without recursive content search.
EXAMPLE: explore_workspace({ path: "." }) returns the top-level entries in the workspace.
NOTE: This does not search file contents; it only lists the requested directory and summarizes what is there.`,
    parameters: {
      path: z.string().optional().default(".").describe("Directory relative to workspace"),
      maxEntries: z.number().int().min(1).max(200).optional().default(50).describe("Maximum entries to return"),
    },
    implementation: async ({ path, maxEntries }) => {
      try {
        const ws = requireWorkspace(ctl);
        const dir = sandboxPath(ws, path);
        if (!existsSync(dir)) return fail(`Path not found: ${dir}`);
        const st = statSync(dir);
        if (!st.isDirectory()) return fail(`Is not a directory: ${dir}`);
        const entries = readdirSync(dir, { withFileTypes: true });
        const limited = entries.slice(0, maxEntries);
        return ok({
          workspace: ws,
          path: dir,
          summary: {
            totalEntries: entries.length,
            directories: entries.filter((entry) => entry.isDirectory()).length,
            files: entries.filter((entry) => entry.isFile()).length,
            truncated: entries.length > limited.length,
          },
          entries: limited.map((entry) => {
            const full = resolve(dir, entry.name);
            let size: number | null = null;
            try { if (entry.isFile()) size = statSync(full).size; } catch {}
            return { name: entry.name, type: entry.isDirectory() ? "directory" : "file", size };
          }),
        });
      } catch (e) { return fail(String(e instanceof Error ? e.message : e)); }
    },
  }), "explore_workspace");

  const getConfigTool = wrapTool(tool({
    name: "get_config",
    description: text`Returns current configuration: workspace path, memory stats, config file info.
USE WHEN: you need to check where the workspace is or how many memories are stored.
EXAMPLE: get_config()`,
    parameters: {},
    implementation: async () => {
      const config = readConfigSync();
      const session = getSessionLog();
      const workspace = requireWorkspace(ctl);
      // The measured prompt when the preprocessor has taken one this session; the journal estimate
      // only as a fallback. get_config used to report the journal estimate as if it were the prompt,
      // which meant the number the model was shown and the number the thresholds acted on were two
      // different quantities.
      const measured = getLastPromptMeasurement(currentSessionId(sessionState));
      const promptTokens = measured?.tokens ?? estimateRecentSessionPromptTokens(session, sessionState);
      const modelWindow = await getContextWindow(ctl);
      const contextWindow = await resolveEffectiveContextWindow(ctl, resolveContextLengthSetting(ctl));
      const deductions = currentBudgetDeductions(ctl);
      const band = compactionBand(contextWindow, deductions, resolveCompactionThreshold(ctl), resolveCompactionFloor(ctl));
      return ok({
        workspace,
        sessionId: currentSessionId(sessionState),
        configFile: CONFIG_PATH,
        configFileExists: existsSync(CONFIG_PATH),
        config,
        totalMemories: session.countEntriesByType("mem"),
        totalCheckpoints: session.countEntriesByType("checkpoint"),
        totalTurnsLogged: session.totalTurnsLogged(),
        sessionWorkingDirectory: ctl.getWorkingDirectory(),
        maxOrchestratorTurns: activeMaxOrchestratorTurns,
        rollingWindowTriggerTokens: band.compactAtTokens,
        rollingWindowTriggerCharsApprox: estimateCharsFromTokens(band.compactAtTokens),
        promptBudget: {
          modelContextWindow: modelWindow,
          contextWindow,
          contextLengthSetting: activeBudgetSettings.contextLength ?? 0,
          // Read straight from config.json rather than through contextGovernor.ts, which imports
          // this module — asking it back would be a cycle. Reported here because "is the governor
          // on?" is the first question any context-behaviour report has to answer.
          contextGovernorEnabled: readConfigSync().contextGovernor === true,
          reservedOutputTokens: deductions.reservedOutputTokens,
          toolSchemaTokens: activeToolSchemaTokens,
          toolsWithheldThisTurn: [...lastWithheldToolNames],
          safetyMargin: COMPACT_CONTEXT_SAFETY_MARGIN,
          usableTokens: usablePromptTokens(contextWindow, deductions),
          hardLimitTokens: band.hardLimitTokens,
          compactAtTokens: band.compactAtTokens,
          compactDownToTokens: band.compactDownToTokens,
          promptTokens,
          promptTokensAreMeasured: Boolean(measured),
          promptTokensAreExact: Boolean(measured?.exact),
          calibrationRatio: calibrationRatioFor(await calibrationKey()),
          rollingWindowTriggerTokens: band.compactAtTokens,
          rollingWindowTriggerCharsApprox: estimateCharsFromTokens(band.compactAtTokens),
          risk: promptTokens >= band.hardLimitTokens ? "high" : promptTokens >= band.compactAtTokens ? "medium" : "low",
          // The policy vibeLM actually sets on its own predictions, not a suggestion. Stated here so
          // get_config and behavior cannot drift apart the way they had.
          contextOverflowPolicy: BRIDGE_CONTEXT_OVERFLOW_POLICY,
          recommendedOverflowPolicy: promptTokens >= band.hardLimitTokens
            ? "compact_context"
            : promptTokens >= band.compactAtTokens
              ? "rollingWindow"
              : "stopAtLimit",
        },
      });
    },
  }), "get_config");

  const webFetchTool = wrapTool(tool({
    name: "web_fetch",
    description: text`Fetches a URL and returns CLEAN extracted text (HTML stripped, boilerplate removed).
USE WHEN: you need to read the actual content of a webpage. Call web_search first to find the URL.
EXAMPLE: web_fetch({ url: "https://example.com", maxTokens: 2048 })
RETURNS: Clean markdown-like text with title, description, and main content only. Scripts, nav, ads, footers stripped. Results are capped by tokens so one page cannot fill the chat context.`,
    parameters: {
      url: z.string().url().describe("The URL to fetch"),
      maxTokens: z.number().int().min(128).max(MAX_WEB_FETCH_TOKENS).optional().default(DEFAULT_WEB_FETCH_MAX_TOKENS).describe("Maximum estimated tokens returned to the model (default 2048, maximum 4096)"),
      maxChars: z.number().int().min(100).max(200000).optional().describe("Legacy optional character cap. When supplied, it can only reduce the token-budgeted result."),
    },
    implementation: async ({ url, maxTokens, maxChars }) => {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 20000);
        const resp = await fetch(url, {
          signal: ctrl.signal,
          headers: {
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            "Accept": "text/html,application/xhtml+xml,text/plain,application/json",
          },
        });
        clearTimeout(t);
        if (!resp.ok) return fail(`HTTP ${resp.status}`);
        const contentType = resp.headers.get("content-type") || "";
        const raw = await resp.text();
        const tokenCharBudget = estimateCharsFromTokens(maxTokens);
        const extractionCharBudget = typeof maxChars === "number" ? Math.min(maxChars, tokenCharBudget) : tokenCharBudget;

        if (contentType.includes("text/plain") || contentType.includes("application/json")) {
          return ok(capWebFetchContentToTokenBudget({
            content: raw.length > extractionCharBudget ? raw.slice(0, extractionCharBudget) : raw,
            truncated: raw.length > extractionCharBudget,
            originalLength: raw.length,
            sourceUrl: url,
          }, maxTokens));
        }

        const extracted = extractContent(raw, extractionCharBudget);
        return ok(capWebFetchContentToTokenBudget({ ...extracted, sourceUrl: url }, maxTokens));
      } catch (e) { return fail(String(e instanceof Error ? e.message : e)); }
    },
  }), "web_fetch");

  const calculateTool = wrapTool(tool({
    name: "calculate",
    description: text`Evaluates a math expression: arithmetic, trig, log, stats, units.
USE WHEN: you need to compute something numerical. Supports +, -, *, /, sin, cos, log, sqrt, etc.
EXAMPLE: calculate({ expression: "sin(45 deg) + sqrt(144)" })
NOTE: For complex expressions, keep them under 500 chars.`,
    parameters: {
      expression: z.string().min(1).max(500).describe("Math expression to evaluate"),
    },
    implementation: async ({ expression }) => {
      try {
        const result = math.evaluate(expression);
        if (typeof result === "object" && result?.toString) return ok({ result: result.toString() });
        return ok({ result });
      } catch (e) { return fail(`Evaluation error: ${e instanceof Error ? e.message : String(e)}`); }
    },
  }), "calculate");

  const currentDateTimeTool = wrapTool(tool({
    name: "get_current_datetime",
    description: text`Returns current date, time, timezone, and unix timestamp.
USE WHEN: you need to know the current time, date, or timezone for context.
EXAMPLE: get_current_datetime()
NOTE: Call with exactly an empty object: {}. Do not add an empty-string key or placeholder property. This uses the system clock. Timezone reflects local machine settings.`,
    parameters: {},
    implementation: async () => {
      const now = new Date();
      return ok({
        iso: now.toISOString(),
        date: now.toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" }),
        time: now.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, timeZoneName: "short" }),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        unixTimestamp: Math.floor(now.getTime() / 1000),
        components: { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate(), dayOfWeek: now.getDay(), hours: now.getHours(), minutes: now.getMinutes(), seconds: now.getSeconds() },
      });
    },
  }), "get_current_datetime");

  // wrapTool below already increments turnCounter (and exempts "amend" from the max-turns check by
  // name) before calling this implementation, so this body must not increment it a second time — it
  // only needs to read the value wrapTool has already set.
  const amendTool = wrapTool(tool({
    name: "amend",
    description: text`Return the best available answer, progress update, or handoff summary to the user.
USE WHEN: the task is complete, blocked, out of budget, or you need to hand off partial progress clearly.
NOTE: If the session is already at the turn cap, this tool should still be allowed to return the current state even if the task is not fully complete.
EXAMPLE: amend({ text: "Here is the current status and the next blocker..." })`,
    parameters: {
      text: z.string().min(1).max(100000).describe("Your complete final response to the user"),
    },
    implementation: async ({ text }) => {
      const atTurnCap = activeMaxOrchestratorTurns > 0 && activeSessionState.turnCounter >= activeMaxOrchestratorTurns;
      if (!atTurnCap && /let me know|what next|how can i assist|would you like|tell me what|happy to help|if you'd like|let me know if/i.test(text)) {
        return {
          ok: false,
          error: "This response looks like a passive handoff. Return concrete progress, blockers, or the final answer instead.",
        };
      }
      if (!atTurnCap) {
        const plan = activeSessionState.plan;
        const untouched = plan?.steps.filter((s) => s.status === "pending") ?? [];
        if (untouched.length > 0 && activeSessionState.turnCounter < 3) {
          return {
            ok: false,
            error: `Plan "${plan!.goal}" still has ${untouched.length} untouched step(s), starting with "${untouched[0].description}". Execute it with your available tools (bash_terminal, file tools, etc.) and call update_plan_step, or call update_plan_step with status "blocked" and a note explaining why before calling amend.`,
          };
        }
      }
      // Sanitize before persisting/reusing — raw model output can carry leaked Harmony/<think> tags
      // (see stripModelArtifacts) that would otherwise get replayed into a future prompt via
      // managedContextBlocks or lastHandoffSummary.
      const sanitizedText = stripModelArtifacts(text);
      activeSessionState.lastHandoffSummary = sanitizedText;
      activeSessionState.lastHandoffTurn = activeSessionState.turnCounter;
      const managedBlock = new RegExp(`${escapeRegExp(MANAGED_CONTEXT_MARKER)}[\\s\\S]*?(?=\\n{2,}|$)`, "g");
      const blocks: string[] = [];
      let match: RegExpExecArray | null;
      while ((match = managedBlock.exec(sanitizedText)) !== null) {
        blocks.push(match[0]);
      }
      if (blocks.length > 0) {
        activeSessionState.managedContextBlocks = blocks;
      }
      writeRuntimeStateSync(activeSessionState);
      return {
        ok: true,
        data: { text: sanitizedText },
      };
    },
  }), "amend");

  const createPlanTool = wrapTool(tool({
    name: "create_plan",
    description: text`Creates or replaces the session's execution plan — an ordered list of concrete steps toward a goal.
USE WHEN: a request needs more than one action to complete. Create the plan, THEN execute each step yourself with your other tools (bash_terminal, file tools, etc.) — do not just describe the plan to the user and stop. Before claiming a capability (node, npm, docker, cron, etc.) is missing, check it yourself with bash_terminal rather than assuming a bare environment.
Each step can optionally set "thinking" ("off"|"low"|"medium"|"high") to override the session's reasoning-effort setting just for that step — mark mechanical steps "off" and tricky ones "high" instead of applying one uniform level everywhere.
The steps array contains ONLY step strings or { description, thinking } objects. Do not insert numeric list labels such as 1, 2, or 3 as array items; array order already defines numbering.
EXAMPLE: create_plan({ goal: "Set up a nightly backup of /data", steps: ["Check what's installed: which cron crontab", { description: "Design the backup retention policy", thinking: "high" }, "Write backup script to /data/backup.sh", "Register the crontab entry", "Verify with crontab -l"] })`,
    parameters: {
      goal: z.string().min(1).max(2000),
      steps: z.array(z.union([
        z.string().min(1).max(1000),
        z.object({
          description: z.string().min(1).max(1000),
          thinking: z.enum(REASONING_EFFORT_VALUES).optional(),
        }),
      ])).min(1).max(30),
      autoStart: z.boolean().optional().describe("Auto-start vibe_bridge (if enabled) so the plan keeps executing across ticks unattended. Defaults to true."),
    },
    implementation: async ({ goal, steps, autoStart }) => {
      const now = new Date().toISOString();
      activeSessionState.plan = {
        goal,
        createdAt: now,
        updatedAt: now,
        steps: steps.map((s, index) => typeof s === "string"
          ? { index, description: s, status: "pending" as const }
          : { index, description: s.description, status: "pending" as const, thinking: s.thinking }),
      };
      writeRuntimeStateSync(activeSessionState);
      const shouldAutoStart = autoStart !== false;
      let bridgeStarted = false;
      if (shouldAutoStart && !_bridgeActive && resolveEnabledToolNames(ctl).includes("vibe_bridge")) {
        startBridge({ prompt: `Continue executing the plan: "${goal}".` });
        bridgeStarted = true;
      }
      return ok({ plan: activeSessionState.plan, bridgeStarted });
    },
  }), "create_plan");

  const updatePlanStepTool = wrapTool(tool({
    name: "update_plan_step",
    description: text`Updates the status of one step in the current plan.
USE WHEN: you finish, start, or get blocked on a plan step. Call this immediately after acting on a step — don't batch updates.
EXAMPLE: update_plan_step({ index: 0, status: "done" })`,
    parameters: {
      index: z.number().int().min(0),
      status: z.enum(["pending", "in_progress", "done", "blocked"]),
      note: z.string().max(1000).optional().describe("Context for the status change, required in practice when marking a step blocked"),
      thinking: z.enum(REASONING_EFFORT_VALUES).optional().describe("Override the reasoning effort for this step (in place of the session-wide default) while it's current."),
    },
    implementation: async ({ index, status, note, thinking }) => {
      const plan = activeSessionState.plan;
      if (!plan) return fail("No active plan. Call create_plan first.");
      const step = plan.steps[index];
      if (!step) return fail(`No step at index ${index}; plan has ${plan.steps.length} steps.`);
      step.status = status;
      if (note) step.note = note;
      if (thinking) step.thinking = thinking;
      plan.updatedAt = new Date().toISOString();
      writeRuntimeStateSync(activeSessionState);
      return ok({ plan });
    },
  }), "update_plan_step");

  const getPlanTool = wrapTool(tool({
    name: "get_plan",
    description: "Returns the current plan and each step's status, or null if no plan is active. Call with exactly an empty object: {}. Do not pass goal, steps, or any other properties.",
    parameters: {},
    implementation: async () => ok({ plan: activeSessionState.plan }),
  }), "get_plan");

  const listFilesTool = wrapTool(tool({
    name: "list_files",
    description: text`Lists files and directories relative to the workspace root.
USE WHEN: you need to see what files exist in a directory before reading or searching.
EXAMPLE: list_files({ path: "src" }) lists files in the 'src' subdirectory.
NOTE: If path is omitted, lists the workspace root directory. Returns entry names, types, and file sizes.`,
    parameters: {
      path: z.string().optional().default(".").describe("Directory relative to workspace"),
    },
    implementation: async ({ path }) => {
      try {
        const ws = requireWorkspace(ctl);
        const dir = sandboxPath(ws, path);
        const entries = readdirSync(dir, { withFileTypes: true });
        return ok({
          workspace: ws,
          path: dir,
          entries: entries.map((e) => {
            const full = resolve(dir, e.name);
            let size: number | null = null;
            try { if (e.isFile()) size = statSync(full).size; } catch {}
            return { name: e.name, type: e.isDirectory() ? "directory" : "file", size };
          }),
          count: entries.length,
        });
      } catch (e) { return fail(String(e instanceof Error ? e.message : e)); }
    },
  }), "list_files");

  const readFileTool = wrapTool(tool({
    name: "read_file",
    description: text`Reads a text file from the workspace. Binary files (images, PDFs, etc.) are rejected.
USE WHEN: you need to examine source code, configuration files, logs, or any text file.
EXAMPLE: read_file({ filePath: "src/index.ts", maxChars: 50000, offset: 0 })
NOTE: For large files, use offset to paginate. Binary files must be handled via bash_terminal.`,
    parameters: {
      filePath: z.string().min(1).describe("File path relative to workspace"),
      maxChars: z.number().int().min(100).max(500000).optional().default(50000).describe("Max chars (default 50000)"),
      offset: z.number().int().min(0).optional().default(0).describe("Character offset to start reading from (for truncated files)"),
    },
    implementation: async ({ filePath, maxChars, offset }) => {
      try {
        const ws = requireWorkspace(ctl);
        const resolved = sandboxPath(ws, filePath);
        if (!existsSync(resolved)) return fail(`File not found: ${resolved}`);
        const st = statSync(resolved);
        if (st.isDirectory()) return fail(`Is a directory: ${resolved}`);
        if (binaryExtCheck(resolved)) return fail(`Cannot read binary file: ${filePath}. Use bash_terminal for binary files.`);
        const content = readFileSync(resolved, "utf-8");
        const sliced = content.slice(offset, offset + maxChars);
        if (offset + maxChars < content.length) return ok({ content: sliced, truncated: true, originalLength: content.length, offset });
        return ok({ content: sliced });
      } catch (e) { return fail(String(e instanceof Error ? e.message : e)); }
    },
  }), "read_file");

  const writeFileTool = wrapTool(tool({
    name: "write_file",
    description: text`Writes text content to a file. Creates parent directories if needed. Overwrites existing files.
USE WHEN: you need to create or replace a file with new content.
EXAMPLE: write_file({ filePath: "src/hello.ts", content: "console.log('hello')" })
NOTE: Path is relative to workspace. Use append_file to add to an existing file.`,
    parameters: {
      filePath: z.string().min(1).describe("File path relative to workspace"),
      content: z.string().describe("Text content to write"),
    },
    implementation: async ({ filePath, content }) => {
      try {
        const ws = requireWorkspace(ctl);
        const resolved = sandboxPath(ws, filePath);
        const parent = dirname(resolved);
        if (!existsSync(parent)) await mkdir(parent, { recursive: true });
        await writeFile(resolved, content, "utf-8");
        return ok({ path: resolved, workspace: ws, size: Buffer.byteLength(content, "utf-8"), action: "written" });
      } catch (e) { return fail(String(e instanceof Error ? e.message : e)); }
    },
  }), "write_file");

  const appendFileTool = wrapTool(tool({
    name: "append_file",
    description: text`Appends text to the end of a file. Creates the file if it doesn't exist.
USE WHEN: you need to add content to an existing file without overwriting it.
EXAMPLE: append_file({ filePath: "logs/output.txt", content: "new log entry" })
NOTE: Does NOT add a newline automatically. Include \\n in content if needed.`,
    parameters: {
      filePath: z.string().min(1).describe("File path relative to workspace"),
      content: z.string().describe("Text content to append"),
    },
    implementation: async ({ filePath, content }) => {
      try {
        const ws = requireWorkspace(ctl);
        const resolved = sandboxPath(ws, filePath);
        const parent = dirname(resolved);
        if (!existsSync(parent)) await mkdir(parent, { recursive: true });
        await appendFile(resolved, content, "utf-8");
        const size = statSync(resolved).size;
        return ok({ path: resolved, workspace: ws, size, action: "appended" });
      } catch (e) { return fail(String(e instanceof Error ? e.message : e)); }
    },
  }), "append_file");

  const renameFileTool = wrapTool(tool({
    name: "rename_file",
    description: text`Renames or moves a file or directory. Both paths are relative to workspace.
USE WHEN: you need to reorganize files or rename something.
EXAMPLE: rename_file({ sourcePath: "old_name.ts", destPath: "new_name.ts" })
NOTE: Parent directories for the destination are created automatically.`,
    parameters: {
      sourcePath: z.string().min(1).describe("Current path relative to workspace"),
      destPath: z.string().min(1).describe("New path relative to workspace"),
    },
    implementation: async ({ sourcePath, destPath }) => {
      try {
        const ws = requireWorkspace(ctl);
        const src = sandboxPath(ws, sourcePath);
        const dst = sandboxPath(ws, destPath);
        if (!existsSync(src)) return fail(`Source not found: ${sourcePath}`);
        const dstParent = dirname(dst);
        if (!existsSync(dstParent)) await mkdir(dstParent, { recursive: true });
        const { rename } = await import("fs/promises");
        await rename(src, dst);
        return ok({ from: src, to: dst, workspace: ws });
      } catch (e) { return fail(String(e instanceof Error ? e.message : e)); }
    },
  }), "rename_file");

  const searchFilesTool = wrapTool(tool({
    name: "search_files",
    description: text`Searches file contents recursively for a case-insensitive text pattern. Skips binary files, hidden dirs, and node_modules.
USE WHEN: you need to find files containing specific text or code patterns.
EXAMPLE: search_files({ pattern: "TODO", include: "*.ts", maxResults: 20 })
NOTE: This is a text-based search, not a regex search. The pattern is matched case-insensitively.`,
    parameters: {
      pattern: z.string().min(1).max(200).describe("Text pattern to search for (case-insensitive)"),
      path: z.string().optional().default(".").describe("Starting directory relative to workspace"),
      include: z.string().optional().describe("File glob pattern (e.g. '*.ts', '*.{js,ts,md}')"),
      maxResults: z.number().int().min(1).max(200).optional().default(50).describe("Max matches (default 50)"),
    },
    implementation: async ({ pattern, path, include, maxResults }) => {
      try {
        const ws = requireWorkspace(ctl);
        const dir = sandboxPath(ws, path);
        const q = pattern.toLowerCase();
        const results: Array<{ file: string; line: number; content: string }> = [];
        function walkFn(current: string): void {
          if (results.length >= maxResults) return;
          try {
            const ents = readdirSync(current, { withFileTypes: true });
            for (const e of ents) {
              if (results.length >= maxResults) return;
              const full = resolve(current, e.name);
              if (e.isDirectory()) { if (!e.name.startsWith(".") && e.name !== "node_modules") walkFn(full); }
              else if (e.isFile()) {
                if (include) {
                  const re = new RegExp("^" + include.replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
                  if (!re.test(e.name)) continue;
                }
                if (binaryExtCheck(full)) continue;
                try {
                  const lines = readFileSync(full, "utf-8").split("\n");
                  for (let i = 0; i < lines.length; i++) {
                    if (results.length >= maxResults) break;
                    if (lines[i].toLowerCase().includes(q)) { results.push({ file: full, line: i + 1, content: lines[i].trim().slice(0, 200) }); }
                  }
                } catch {}
              }
            }
          } catch {}
        }
        walkFn(dir);
        return ok({ pattern, workspace: ws, path: dir, results, total: results.length });
      } catch (e) { return fail(String(e instanceof Error ? e.message : e)); }
    },
  }), "search_files");

  const deleteFileTool = wrapTool(tool({
    name: "delete_file",
    description: text`Deletes a file or empty directory. Path is relative to workspace.
USE WHEN: you need to remove a file or empty directory.
EXAMPLE: delete_file({ filePath: "temp/output.txt" })
NOTE: Will NOT delete non-empty directories. Use bash_terminal 'rm -rf' for that.`,
    parameters: {
      filePath: z.string().min(1).describe("File path relative to workspace"),
    },
    implementation: async ({ filePath }) => {
      try {
        const ws = requireWorkspace(ctl);
        const resolved = sandboxPath(ws, filePath);
        if (!existsSync(resolved)) return fail(`Not found: ${resolved}`);
        const st = statSync(resolved);
        if (st.isDirectory()) {
          const contents = readdirSync(resolved);
          if (contents.length > 0) return fail(`Directory is not empty (${contents.length} items). Use bash_terminal 'rm -rf' for non-empty directories.`);
          await rm(resolved, { recursive: true });
        } else { await unlink(resolved); }
        return ok({ path: resolved, workspace: ws, action: "deleted" });
      } catch (e) { return fail(String(e instanceof Error ? e.message : e)); }
    },
  }), "delete_file");

  const bashTerminalTool = wrapTool(tool({
    name: "bash_terminal",
    description: text`Runs a bash command in the workspace directory. Each call creates a fresh process.
USE WHEN: you need to run shell commands, scripts, or access binary files. Before telling the user a capability (node, npm, docker, cron, tmux, etc.) is missing, check it yourself here, e.g. bash_terminal({ command: "which node npm" }) — do not assume a bare environment.
EXAMPLE: bash_terminal({ command: "ls -la", timeout: 10000 })
NOTE: The working directory is the workspace root. Timeout defaults to 30s, max 120s. Output is capped at 10MB.`,
    parameters: {
      command: z.string().min(1).max(5000).describe("Bash command to execute"),
      timeout: z.number().int().min(1000).max(120000).optional().default(30000).describe("Timeout ms (default 30000, max 120000)"),
    },
    implementation: async ({ command, timeout }) => {
      const blockedReason = checkBashCommandSafety(command);
      if (blockedReason) return fail(blockedReason);
      try {
        const { execFile } = await import("child_process");
        // LM Studio.app is launched via Launch Services (Dock/Finder), not an interactive login
        // shell, so process.env.PATH never picks up nvm/Homebrew/asdf/volta — anything a version
        // manager adds by sourcing .zshrc/.zprofile. A bare exec() with process.env therefore reports
        // real, installed tools as "not found". Running through `${shell} -ilc` (interactive + login +
        // command-string) sources the same profile a real Terminal session would, generically, without
        // hardcoding any single tool's install path. `command` stays a single argv element passed to
        // -c, so the shell parses it exactly as before — pipes/redirects/&& all keep working unchanged.
        const shell = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
        return await new Promise((res) => {
          execFile(shell, ["-ilc", command], { cwd: requireWorkspace(ctl), env: { ...process.env }, timeout, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
            res(ok({ exitCode: err?.code ?? 0, stdout: stdout || "", stderr: stderr || "", killed: !!err?.killed, signal: err?.signal ?? null }));
          });
        });
      } catch (e) { return fail(String(e instanceof Error ? e.message : e)); }
    },
  }), "bash_terminal");

  const webSearchTool = wrapTool(tool({
    name: "web_search",
    description: text`Searches the web with multi-backend fallback (SearXNG, DuckDuckGo, Brave).
USE WHEN: you need to find information on the internet, look up documentation, or research a topic.
EXAMPLE: web_search({ query: "typescript decorators example", maxResults: 5 })
RETURNS: Deduplicated results with titles, snippets, and URLs. Auto-falls back if primary engine is down.`,
    parameters: {
      query: z.string().min(1).max(500).describe("Search query"),
      maxResults: z.number().int().min(1).max(10).optional().default(5).describe("Max results (default 5)"),
    },
    implementation: async ({ query, maxResults }) => {
      try { return ok(await webSearch(query, maxResults)); }
      catch (e: any) { return fail(String(e instanceof Error ? e.message : e)); }
    },
  }), "web_search");

  const saveMemoryTool = wrapTool(tool({
    name: "save_memory",
    description: text`Stores information in a persistent JSONL knowledge base that survives restarts.
USE WHEN: you learn something important about the user's project that should be remembered across sessions.
EXAMPLE: save_memory({ content: "Project uses React 18 with TypeScript", tags: ["project:myapp", "tech:react"] })
NOTE: Every saved memory is automatically tagged with the current workspace and session. You can also choose a semantic scope.`,
    parameters: {
      content: z.string().min(1).max(50000).describe("Information to store"),
      tags: z.array(z.string().max(50)).min(1).max(20).describe("Tags like ['project:myapp', 'language:python']"),
      scope: z.enum(["session", "workspace", "research"]).optional().default("workspace").describe("Semantic memory scope"),
    },
    implementation: async ({ content, tags, scope }) => {
      const workspace = requireWorkspace(ctl);
      getSessionLog().saveMemory(
        buildMemoryTags(tags, currentSessionId(sessionState), workspace, scope),
        stripModelArtifacts(content),
        undefined,
        currentSessionId(sessionState),
        workspace,
        scope,
      );
      return ok({ saved: true });
    },
  }), "save_memory");

  const compactContextTool = wrapTool(tool({
    name: "compact_context",
    description: text`Compacts the recent session into a reusable summary while preserving code verbatim.
USE WHEN: the session is getting long, repetitive, or you want a compact reusable state.
RULES: prose may be summarized; code must be preserved verbatim or referenced by path; code must never be paraphrased.
EXAMPLE: compact_context({ saveToMemory: true })
NOTE: This stores a compact snapshot in memory so later turns can reload it without replaying full history.`,
    parameters: {
      maxTokens: z.number().int().min(200).max(20000).optional().default(COMPACT_CONTEXT_DEFAULT_MAX_TOKENS).describe("Maximum token budget for the compact state"),
      includeCode: z.boolean().optional().default(true).describe("Whether to preserve verbatim code snippets when possible"),
      saveToMemory: z.boolean().optional().default(true).describe("Store the compacted state in persistent memory"),
      force: z.boolean().optional().default(false).describe("Return a compacted state even if the session signal is weak"),
      goalHint: z.string().min(1).max(2000).optional().describe("Optional goal hint when the session log does not have one"),
    },
    implementation: async ({ maxTokens, includeCode, saveToMemory, force, goalHint }) => {
      const session = getSessionLog();
      const workspace = requireWorkspace(ctl);
      return await compactSessionContext(session, sessionState, {
        maxTokens,
        includeCode,
        saveToMemory,
        force,
        goalHint,
        workspace,
      });
    },
  }), "compact_context");

  const searchMemoryTool = wrapTool(tool({
    name: "search_memory",
    description: text`Searches stored memories by tags and/or keyword. Results are newest-first.
USE WHEN: you need to recall information saved in previous sessions.
EXAMPLE: search_memory({ tags: ["project:myapp"], maxResults: 10 })
EXAMPLE: search_memory({ query: "deployment", maxResults: 5 })
NOTE: Provide either tags or query, not both. Scope defaults to workspace; set it to session or research when needed.`,
    parameters: {
      tags: z.array(z.string().max(50)).optional().describe("Filter by tags"),
      query: z.string().max(200).optional().describe("Keyword search"),
      maxResults: z.number().int().min(1).max(50).optional().default(10),
      scope: z.enum(["session", "workspace", "research", "all"]).optional().default("workspace").describe("Limit results to the selected memory scope"),
    },
    implementation: async ({ tags, query, maxResults, scope }) => {
      const session = getSessionLog();
      const workspace = requireWorkspace(ctl);
      const filter = memoryFilterForScope(scope ?? "workspace", workspace, currentSessionId(sessionState));
      let results: SearchMemoryResult[] = [];
      if (tags && tags.length > 0) {
        results = session.searchMemoriesByTags(tags, maxResults, filter);
      } else if (query) {
        results = session.searchMemoriesByContent(query, maxResults, filter);
      }
      return ok({
        results: results.map((e) => ({
          content: e.content.slice(0, 500),
          tags: e.tags,
          scope: e.scope ?? null,
          workspace: e.workspace ?? null,
          sessionId: e.sessionId ?? null,
          matchScore: e.matchScore,
          matchedTags: e.matchedTags,
          matchedContent: e.matchedContent,
          matchMode: e.matchMode,
          query: query ?? null,
        })),
        totalMatches: results.length,
        scope: scope ?? "workspace",
      });
    },
  }), "search_memory");

  const listMemoriesTool = wrapTool(tool({
    name: "list_memories",
    description: text`Shows total count of memory entries stored in the knowledge base.
USE WHEN: you want a quick count of how many memories exist, optionally scoped.
EXAMPLE: list_memories()
NOTE: Use search_memory to find specific entries. This can be limited by workspace/session/research scope.`,
    parameters: {
      scope: z.enum(["session", "workspace", "research", "all"]).optional().default("workspace").describe("Limit the count to a scope"),
    },
    implementation: async ({ scope }) => {
      const session = getSessionLog();
      const workspace = requireWorkspace(ctl);
      const filter = memoryFilterForScope(scope ?? "workspace", workspace, currentSessionId(sessionState));
      const total = session.countMemories(filter);
      return ok({
        totalEntries: total,
        message: "Use search_memory to find specific entries.",
        scope: scope ?? "workspace",
        scopeSummary: {
          workspace,
          sessionId: currentSessionId(sessionState),
        },
      });
    },
  }), "list_memories");

  const clearMemoriesTool = wrapTool(tool({
    name: "clear_memories",
    description: text`Deletes memory entries. Irreversible — there is no undo.
USE WHEN: you need to drop a set of memories, or reset the knowledge base completely.
EXAMPLE: clear_memories({ tags: ["scratch"] })
NOTE: Pass tags to delete ONLY the memories carrying them. Calling it with no tags erases the ENTIRE session log — every memory AND the recorded turn history — so prefer tags unless a full reset is genuinely wanted.`,
    parameters: {
      tags: z.array(z.string().max(50)).optional().describe("If provided, only delete entries matching ANY of these tags. Omit ONLY when a full wipe is intended."),
    },
    // The tags argument used to be advertised here and rejected in the implementation, with the
    // failure text reading "Omit tags to clear all." A model asked to clear one tag therefore called
    // it twice — once with tags (rejected), once without (total wipe) — and destroyed the whole store.
    // Observed live: 1510 memory entries and the entire session log lost to that exact sequence.
    // Append-only storage was never the obstacle; the file is rewritten without the matching lines,
    // exactly as compact() already does.
    implementation: async ({ tags }) => {
      if (tags && tags.length > 0) {
        const deletedCount = getSessionLog().deleteMemoriesByTags(tags);
        return ok({
          deletedCount,
          message: `Deleted ${deletedCount} memor${deletedCount === 1 ? "y" : "ies"} tagged ${tags.join(", ")}. All other memories and the turn history were left intact.`,
        });
      }
      getSessionLog().clear();
      return ok({ deletedCount: -1, message: "Session log cleared — all memories and turn history erased." });
    },
  }), "clear_memories");

  const generateUuidTool = wrapTool(tool({
    name: "generate_uuid",
    description: text`Generates a random UUID v4 string.
USE WHEN: you need a unique identifier for something.
EXAMPLE: generate_uuid()
NOTE: No parameters needed. Uses crypto.randomUUID().`,
    parameters: {},
    implementation: async () => { const { randomUUID } = await import("crypto"); return ok({ uuid: randomUUID() }); },
  }), "generate_uuid");

  const generatePasswordTool = wrapTool(tool({
    name: "generate_password",
    description: text`Generates a cryptographically random password with configurable length and special character options.
USE WHEN: the user needs a secure random password.
EXAMPLE: generate_password({ length: 32, includeSpecialChars: true })
NOTE: Length range is 8-128. Default is 24 chars with special chars.`,
    parameters: {
      length: z.number().int().min(8).max(128).optional().default(24).describe("Password length (default 24)"),
      includeSpecialChars: z.boolean().optional().default(true).describe("Include special characters (default true)"),
    },
    implementation: async ({ length, includeSpecialChars }) => {
      const { randomInt } = await import("crypto");
      const upper = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
      const lower = "abcdefghijklmnopqrstuvwxyz";
      const digits = "0123456789";
      const special = "!@#$%^&*()_+-=[]{}|;:,.<>?";
      const chars = upper + lower + digits + (includeSpecialChars ? special : "");
      let password = "";
      for (let i = 0; i < length; i++) password += chars[randomInt(0, chars.length)];
      return ok({ password, length, strength: length >= 32 ? "strong" : length >= 16 ? "good" : "adequate" });
    },
  }), "generate_password");

  const encodeBase64Tool = wrapTool(tool({
    name: "encode_base64",
    description: text`Encodes text to Base64 format.
USE WHEN: you need to encode data for transmission or storage in Base64.
EXAMPLE: encode_base64({ text: "hello world" })
NOTE: Returns both the encoded and original text.`,
    parameters: { text: z.string().min(1).describe("Text to encode") },
    implementation: async ({ text }) => ok({ encoded: Buffer.from(text).toString("base64"), original: text }),
  }), "encode_base64");

  const decodeBase64Tool = wrapTool(tool({
    name: "decode_base64",
    description: text`Decodes Base64 format back to text.
USE WHEN: you need to decode Base64 encoded data.
EXAMPLE: decode_base64({ base64: "aGVsbG8gd29ybGQ=" })
NOTE: Returns the decoded text. Throws if the input is not valid Base64.`,
    parameters: { base64: z.string().min(1).describe("Base64 string to decode") },
    implementation: async ({ base64 }) => {
      try { return ok({ decoded: Buffer.from(base64, "base64").toString("utf-8") }); }
      catch (e) { return fail(String(e instanceof Error ? e.message : e)); }
    },
  }), "decode_base64");

  const sshExecTool = wrapTool(tool({
    name: "ssh_exec",
    description: text`Executes a command on a remote machine via SSH with password authentication.
USE WHEN: you need to run commands on a remote server.
EXAMPLE: ssh_exec({ host: "192.168.1.100", user: "root", password: "...", command: "ls -la", port: 22, timeout: 30000 })
NOTE: Requires sshpass to be installed on the host machine. Password is sent via command line.`,
    parameters: {
      host: z.string().min(1).describe("Remote host"),
      user: z.string().min(1).describe("SSH username"),
      password: z.string().min(1).describe("SSH password"),
      command: z.string().min(1).max(5000).describe("Command to execute"),
      port: z.number().int().min(1).max(65535).optional().default(22).describe("SSH port (default 22)"),
      timeout: z.number().int().min(5000).max(120000).optional().default(30000).describe("Timeout ms (default 30000)"),
    },
    implementation: async ({ host, user, password, command, port, timeout }) => {
      try {
        const { execFileSync } = await import("child_process");
        // execFileSync (no local shell) instead of execSync on a concatenated string: host/user
        // were previously interpolated unescaped into a shell command, which was a local command
        // injection vector (e.g. host: "x; rm -rf ~"). Passing args as an array sidesteps that
        // entirely — none of these values are ever interpreted by a local shell.
        const result = execFileSync("sshpass", [
          "-p", password,
          "ssh", "-o", "StrictHostKeyChecking=no", "-o", "ConnectTimeout=10",
          "-p", String(port),
          `${user}@${host}`,
          command,
        ], { encoding: "utf-8", timeout, maxBuffer: 10 * 1024 * 1024 });
        return ok({ exitCode: 0, stdout: result.trim(), stderr: "" });
      } catch (e: unknown) {
        const err = e as { status?: number; stdout?: string; stderr?: string };
        return ok({ exitCode: err.status ?? 1, stdout: (err.stdout || "").toString().trim(), stderr: (err.stderr || "").toString().trim(), error: String(e), killed: !!(err as any).killed });
      }
    },
  }), "ssh_exec");

  const checkServiceTool = wrapTool(tool({
    name: "check_service",
    description: text`Checks if a network service is reachable via TCP port check.
USE WHEN: you need to verify a service is running on a host/port.
EXAMPLE: check_service({ host: "localhost", port: 3000, timeout: 5000 })
EXAMPLE: check_service({ host: "example.com", port: 80, httpPath: "/status", timeout: 5000 })
NOTE: If httpPath is provided, also performs an HTTP GET and returns status code and body.`,
    parameters: {
      host: z.string().default("localhost").describe("Host or IP to check"),
      port: z.number().int().min(1).max(65535).describe("TCP port"),
      httpPath: z.string().optional().describe("HTTP path for status check"),
      timeout: z.number().int().min(1000).max(30000).optional().default(5000).describe("Timeout ms (default 5000)"),
    },
    implementation: async ({ host, port, httpPath, timeout }) => {
      const start = Date.now();
      const reachable = await new Promise<boolean>((res) => {
        const { Socket } = require("net");
        const s = new Socket();
        s.setTimeout(timeout);
        s.on("connect", () => { s.destroy(); res(true); });
        s.on("error", () => { s.destroy(); res(false); });
        s.on("timeout", () => { s.destroy(); res(false); });
        s.connect(port, host);
      });
      const latencyMs = Date.now() - start;
      let httpStatus: number | null = null;
      let httpBody: string | null = null;
      if (reachable && httpPath) {
        try {
          const resp = await fetch(`http://${host}:${port}${httpPath}`, { signal: AbortSignal.timeout(timeout) });
          httpStatus = resp.status;
          httpBody = (await resp.text()).slice(0, 2000);
        } catch {}
      }
      return ok({ host, port, reachable, latencyMs, httpStatus, httpBody });
    },
  }), "check_service");

  const deleteMemoryTool = wrapTool(tool({
    name: "delete_memory",
    description: text`Delete is not supported with append-only JSONL storage. Use clear_memories to reset, or save_memory with fresh content to overwrite.
USE WHEN: the user asks to delete a specific memory YOU CANNOT. Tell them to use clear_memories instead.`,
    parameters: { id: z.string().min(1).describe("Memory entry ID") },
    implementation: async () => {
      return fail("Delete not supported with append-only JSONL. Use clear_memories to reset, or save_memory with fresh content.");
    },
  }), "delete_memory");

  const updateMemoryTool = wrapTool(tool({
    name: "update_memory",
    description: text`Update is not supported with append-only JSONL storage. Use save_memory with new content and tags instead.
USE WHEN: the user asks to update a memory YOU CANNOT. Tell them to use save_memory instead.`,
    parameters: {
      id: z.string().min(1).describe("Memory entry ID to update"),
      content: z.string().max(50000).optional().describe("New content"),
      tags: z.array(z.string().max(50)).min(1).max(20).optional().describe("New tags"),
    },
    implementation: async () => {
      return fail("Update not supported with append-only JSONL. Use save_memory with new content and tags.");
    },
  }), "update_memory");

  function _scheduleNextBridgeIteration() {
    if (!_bridgeActive) return;
    _bridgeTimer = setTimeout(async () => {
      if (!_bridgeActive) return;
      _bridgeIteration++;
      if (_bridgeMaxIterations > 0 && _bridgeIteration > _bridgeMaxIterations) {
        _bridgeActive = false;
        _bridgeTimer = null;
        return;
      }
      if (_bridgeMaxDuration > 0 && (Date.now() - _bridgeStartedAt) / 1000 >= _bridgeMaxDuration) {
        _bridgeActive = false;
        _bridgeTimer = null;
        return;
      }

      // Guard: skip if prediction already running
      if (_bridgePredictionRunning) {
        if (_bridgeActive) _scheduleNextBridgeIteration();
        return;
      }

      _bridgePredictionRunning = true;
      try {
        if (!_bridgeClient) {
          console.log("[vibe_bridge] No LMStudio client, skipping tick");
          return;
        }

        const loadedModels = await _bridgeClient.llm.listLoaded();
        if (loadedModels.length === 0) {
          console.log("[vibe_bridge] No model loaded, skipping tick");
          return;
        }

        const model = loadedModels[0];

        // Step 1: Summarize handover context
        let handover = "";
        if (_bridgeHandover.length > 0) {
          // _bridgeHandover is capped at 5 ENTRIES but not by size, and each
          // entry is a whole user message of arbitrary length. Feeding the raw
          // join into model.complete blew the context and failed the tick
          // outright ("Context size has been exceeded", observed live). Clamp
          // to a budget derived from the real window, keeping the newest text.
          const tickWindow = await getContextWindow(ctl as any);
          const budget = headBudgetChars(tickWindow);
          let buffer = _bridgeHandover.join("\n\n");
          if (buffer.length > budget) {
            buffer = `[earlier handover truncated]\n` + buffer.slice(-budget);
          }
          const summarizePrompt = `Summarize this conversation in 2-3 concise sentences, focusing on what the user was working on and any open questions:\n\n${buffer}`;
          const result = await model.complete(summarizePrompt, { maxTokens: 200 });
          handover = stripModelArtifacts(result.content.trim());
        }

        // Step 2: Build chat with handover + bridge prompt
        const chatMessages: Array<{ role: "system" | "user"; content: string }> = [];
        if (handover) {
          chatMessages.push({
            role: "system",
            content: `Context from the current session:\n${handover}`,
          });
        }
        // Each tick otherwise builds a brand-new, isolated Chat with no memory of what earlier ticks
        // actually did — buildContextSpine (goal + full plan + established facts) already exists for
        // exactly this purpose but was previously only wired into the interactive preprocessMessage
        // path, never here. Without it, ticks "forget" everything but the current step's one-line
        // description between rounds. Individual tool calls below already feed facts back into the
        // session log via wrapTool, so this spine picks up what prior ticks learned too.
        const spine = buildContextSpine(getSessionLog(), activeSessionState, headBudgetChars(await getContextWindow(ctl as any)));
        if (spine) {
          chatMessages.push({ role: "system", content: spine });
        }
        // If a plan is active, point the tick at the next unfinished step so unattended ticks make
        // real progress instead of drifting — this is what makes create_plan's autoStart useful.
        const plan = activeSessionState.plan;
        const nextStep = plan?.steps.find((s) => s.status === "pending" || s.status === "in_progress");
        const planDirective = plan && nextStep
          ? `${MANAGED_CONTEXT_MARKER}\n[Plan "${plan.goal}" — step ${nextStep.index + 1}/${plan.steps.length}: ${nextStep.description}${nextStep.note ? `\nNote from last attempt: ${nextStep.note}` : ""}\nExecute it now with your available tools. Call update_plan_step({ index: ${nextStep.index}, status: "done" }) when finished, or "blocked" with a note if you can't proceed.]`
          : plan && plan.steps.length === 0
            ? `${MANAGED_CONTEXT_MARKER}\n[Goal "${plan.goal}" has no steps yet. Call create_plan({ goal: "${plan.goal}", steps: [...] }) now to break it into concrete steps, then execute the first one.]`
            : "";
        // Apply the configured reasoning-effort directive to the tick prompt. Besides honoring the
        // user's setting, suppressing reasoning here curbs the unbounded "Wait... Actually..." loops
        // that the round/timeout caps above were added to bound.
        const tickDirective = await reasoningDirectiveForSession(ctl);
        chatMessages.push({
          role: "user",
          content: [planDirective, tickDirective ? `${_bridgePrompt}\n\n${tickDirective}` : _bridgePrompt].filter(Boolean).join("\n\n"),
        });

        const chat = Chat.from(chatMessages);
        // bash_terminal is intentionally excluded from unattended ticks until it has a command
        // allowlist — see NOTES.md. vibe_bridge/amend are excluded to avoid nested bridge starts
        // and orchestrator-specific finalize semantics that don't apply to this standalone act() call.
        // create_plan IS included (unlike before): a tick that finds an empty plan.steps had no way
        // to fix that itself, since plans were previously only ever created from the interactive
        // channel — leaving an unattended session permanently stuck with no steps to work from.
        const bridgeToolMap: Record<string, any> = {
          explore_workspace: exploreWorkspaceTool, list_files: listFilesTool, read_file: readFileTool,
          write_file: writeFileTool, append_file: appendFileTool, search_files: searchFilesTool,
          save_memory: saveMemoryTool, search_memory: searchMemoryTool, web_fetch: webFetchTool,
          web_search: webSearchTool, create_plan: createPlanTool, update_plan_step: updatePlanStepTool,
          get_plan: getPlanTool,
        };
        const bridgeTickTools = resolveBridgeTickToolNames(resolveEnabledToolNames(ctl))
          .map((name) => bridgeToolMap[name]);
        const bridgeTickMaxTokens = resolveBridgeTickMaxTokens(await getLoadedModelArch());

        // What vibeLM predicts this chat costs, so the engine's own count can be compared against
        // it below. Measured through the model's tokenizer where possible — this is a real LLM
        // handle, so it is.
        const predicted = await countPromptTokens({ tokenSource: async () => model }, chat);
        const tickCalibrationKey = await calibrationKey();

        await model.act(chat, bridgeTickTools, {
          maxPredictionRounds: resolveMaxThinkingSteps(ctl),
          signal: AbortSignal.timeout(VIBE_BRIDGE_TICK_TIMEOUT_MS),
          // Explicitly set rather than merely recommended by get_config. Without it the tick runs
          // under whatever the user's prediction config happens to say, which on `stopAtLimit` ends
          // an otherwise healthy unattended tick with a context-length error.
          contextOverflowPolicy: BRIDGE_CONTEXT_OVERFLOW_POLICY,
          ...(bridgeTickMaxTokens !== undefined ? { maxTokens: bridgeTickMaxTokens } : {}),
          // `stats.promptTokensCount` is the only ground truth in the system: it includes the chat
          // template's scaffolding and everything else downstream of what a plugin can observe.
          // Comparing it against `predicted` is what turns vibeLM's accounting from "an estimate of
          // the part we can see" into a corrected estimate of the whole prompt.
          onPredictionCompleted: (result: any) => {
            const measuredPromptTokens = result?.stats?.promptTokensCount;
            if (typeof measuredPromptTokens !== "number" || measuredPromptTokens <= 0) return;
            recordPromptMeasurement(currentSessionId(activeSessionState), measuredPromptTokens, true);
            const entry = calibrateAgainstMeasuredPrompt(tickCalibrationKey, predicted.tokens, measuredPromptTokens);
            if (entry) {
              console.log(`[vibe_bridge] Prompt calibration for ${tickCalibrationKey}: predicted ${predicted.tokens}, measured ${measuredPromptTokens}, ratio now ${entry.ratio.toFixed(3)} (${entry.samples} samples)`);
            }
          },
        });

        _bridgeConsecutiveFailures = 0;
        console.log(`[vibe_bridge] Tick ${_bridgeIteration} completed at ${new Date().toLocaleTimeString()}`);
      } catch (err) {
        _bridgeConsecutiveFailures++;
        console.error(`[vibe_bridge] Tick ${_bridgeIteration} failed (${_bridgeConsecutiveFailures}/${BRIDGE_MAX_CONSECUTIVE_FAILURES} consecutive failures):`, err);
        if (_bridgeConsecutiveFailures >= BRIDGE_MAX_CONSECUTIVE_FAILURES) {
          console.error(`[vibe_bridge] Stopping after ${_bridgeConsecutiveFailures} consecutive failures. Last error:`, err);
          _bridgeActive = false;
          _bridgeTimer = null;
        }
      } finally {
        _bridgePredictionRunning = false;
        if (_bridgeActive) _scheduleNextBridgeIteration();
      }
    }, _bridgeInterval * 1000);
  }

  const vibeBridgeTool = wrapTool(tool({
    name: "vibe_bridge",
    description: text`Self-recalling autonomous loop. Starts a timer that periodically injects a prompt into the chat to keep the session alive without user input.
USE WHEN: you need to work autonomously on a multi-step task without user interaction.
EXAMPLES:
  vibe_bridge({ action: "start", prompt: "Continue implementing the feature", interval: 30 })
  vibe_bridge({ action: "stop" })
  vibe_bridge({ action: "status" })
NOTE: Only one bridge can be active at a time. Starting a new bridge replaces the previous one.
The default prompt can be configured in tool settings.`,
    parameters: {
      action: z.enum(["start", "stop", "status"]).default("status").describe("Control the keep-alive loop"),
      prompt: z.string().min(1).max(10000).optional().describe("Prompt to inject on each cycle (uses configured default if omitted)"),
      interval: z.number().int().min(5).max(3600).optional().describe("Seconds between injections, e.g. 600 for every 10 minutes (5-3600)"),
      maxDuration: z.number().int().min(0).max(86400).optional().describe("Max total runtime in seconds, e.g. 21600 for 6 hours (0=unlimited)"),
      maxIterations: z.number().int().min(0).max(1000).optional().describe("Max cycles before auto-stop (0=unlimited)"),
    },
    implementation: async ({ action, prompt, interval, maxDuration, maxIterations }, ctx) => {
      if (action === "status") {
        const elapsed = _bridgeStartedAt ? Math.floor((Date.now() - _bridgeStartedAt) / 1000) : 0;
        const remaining = _bridgeMaxDuration > 0 ? Math.max(0, _bridgeMaxDuration - elapsed) : null;
        return ok({
          active: _bridgeActive,
          prompt: _bridgePrompt.slice(0, 100),
          interval: _bridgeInterval,
          iteration: _bridgeIteration,
          maxIterations: _bridgeMaxIterations,
          maxDuration: _bridgeMaxDuration,
          elapsed,
          remaining,
          nextIn: _bridgeActive && _bridgeTimer ? `${_bridgeInterval}s` : "n/a",
          consecutiveFailures: _bridgeConsecutiveFailures,
          stoppedAfterFailures: !_bridgeActive && _bridgeConsecutiveFailures >= BRIDGE_MAX_CONSECUTIVE_FAILURES,
        });
      }
      if (action === "stop") {
        if (_bridgeTimer) clearTimeout(_bridgeTimer);
        _bridgeActive = false;
        _bridgeTimer = null;
        ctx?.status?.("Bridge stopped");
        return ok({ stopped: true, iteration: _bridgeIteration });
      }
      const started = startBridge({ prompt, interval, maxDuration, maxIterations });
      ctx?.status?.(`Bridge started: ${started.interval}s interval, max ${started.maxDuration ? `${started.maxDuration}s` : "∞"}`);
      return ok({
        active: true,
        prompt: started.prompt.slice(0, 100),
        interval: started.interval,
        maxDuration: started.maxDuration,
        maxIterations: started.maxIterations || "unlimited",
      });
    },
  }), "vibe_bridge");

  // Shared by the vibe_bridge tool's "start" action and the auto-start-on-toggle path below —
  // both need identical resolve-defaults-then-arm-the-timer behavior.
  function startBridge(opts: { prompt?: string; interval?: number; maxDuration?: number; maxIterations?: number }) {
    const resolvedPrompt = opts.prompt || String(readPluginConfigValue(ctl, ["tools.vibe_bridge_prompt", "vibe_bridge_prompt"])
      || DEFAULT_VIBE_BRIDGE_PROMPT);
    const resolvedInterval = opts.interval ?? Number(readPluginConfigValue(ctl, ["tools.vibe_bridge_interval", "vibe_bridge_interval"])
      ?? DEFAULT_VIBE_BRIDGE_INTERVAL);
    const resolvedMaxDuration = opts.maxDuration ?? Number(readPluginConfigValue(ctl, ["tools.vibe_bridge_maxDuration", "vibe_bridge_maxDuration"])
      ?? DEFAULT_VIBE_BRIDGE_MAX_DURATION);
    if (_bridgeTimer) clearTimeout(_bridgeTimer);
    _bridgeActive = true;
    _bridgePrompt = resolvedPrompt;
    _bridgeInterval = resolvedInterval;
    _bridgeIteration = 0;
    _bridgeConsecutiveFailures = 0;
    _bridgeMaxIterations = opts.maxIterations ?? 0;
    _bridgeMaxDuration = resolvedMaxDuration;
    _bridgeStartedAt = Date.now();
    _scheduleNextBridgeIteration();
    return {
      prompt: _bridgePrompt,
      interval: _bridgeInterval,
      maxDuration: _bridgeMaxDuration,
      maxIterations: _bridgeMaxIterations,
    };
  }

  const debugAttachTargetTool = wrapTool(tool({
    name: "debug_attach_target",
    description: text`Attaches the debugger to a target: web URL (CDP), desktop process (PID or binary path), or mobile app (iOS bundle ID or Android bundle ID).
USE WHEN: you need to start debugging a live application.
EXAMPLE: debug_attach_target({ targetType: "web", identifier: "http://localhost:3000" })
NOTE: Web targets need Chrome with --remote-debugging-port=9222. Desktop targets accept a PID or binary path. Mobile auto-detects iOS simulator vs Android ADB.
DEBUGGING LOOP: After attaching, use debug_capture_state to capture the current state, then debug_execute_interaction to interact, then debug_apply_hotfix to test fixes. Always re-capture state after applying a hotfix to verify the fix worked.`,
    parameters: {
      targetType: z.enum(["web", "desktop", "mobile"]).describe("Target type: web (browser URL), desktop (PID/binary), or mobile (iOS/Android bundle ID)"),
      identifier: z.string().describe("Web URL, PID, binary path, or bundle ID"),
      autoBreakOnCrash: z.boolean().optional().describe("Auto-pause on uncaught exceptions (web only)"),
      cdpPort: z.number().optional().describe("Custom Chrome DevTools Protocol port (default: 9222)"),
    },
    implementation: async ({ targetType, identifier, autoBreakOnCrash, cdpPort }) => {
      const dp = getDebugProvider();
      return dp.attachTarget({ targetType: targetType as any, identifier, autoBreakOnCrash, cdpPort });
    },
  }), "debug_attach_target");

  const debugCaptureStateTool = wrapTool(tool({
    name: "debug_capture_state",
    description: text`Captures the current diagnostic state of the attached debug target: a compact page summary (title, url, headings, buttons, inputs, visible text), console/logs, network errors, and optionally the DOM tree or a screenshot.
USE WHEN: you need to inspect what the application is showing or what errors have occurred.
EXAMPLE: debug_capture_state({ logTailLines: 100 })
NOTE: Requires an active debug target (call debug_attach_target first). The summary is always returned and is small. The DOM and screenshot are size-capped and may be omitted on large applications — when that happens the "notes" field says so and the summary still describes the page. Do not ask for a screenshot unless you actually need pixels.
DEBUGGING LOOP: This is step 1 of the debugging cycle. After capturing state, analyze the logs and component tree to identify faults. Then use debug_execute_interaction to reproduce the issue, and debug_apply_hotfix to test your fix. Always re-capture state after applying a hotfix to verify the fix worked.`,
    parameters: {
      includeDOM: z.boolean().optional().default(true).describe("Include DOM/accessibility tree in snapshot. Turn OFF on large apps."),
      logTailLines: z.number().int().min(1).max(500).optional().default(50).describe("Number of recent log lines to include"),
      includeScreenshot: z.boolean().optional().default(false).describe("Include a screenshot. Off by default: on a real app it is far too large for most context windows."),
      domDepth: z.number().int().min(1).max(20).optional().default(4).describe("How deep to walk the DOM. Keep small; the full tree rarely fits in context."),
    },
    implementation: async ({ includeDOM, logTailLines, includeScreenshot, domDepth }) => {
      const dp = getDebugProvider();
      return dp.captureState({ includeDOM, logTailLines, includeScreenshot, domDepth });
    },
  }), "debug_capture_state");

  const debugExecuteInteractionTool = wrapTool(tool({
    name: "debug_execute_interaction",
    description: text`Performs a UI action on the attached debug target: click, type text, scroll, focus, or send key combinations.
USE WHEN: you need to interact with the application under debug — clicking buttons, filling forms, scrolling.
EXAMPLE: debug_execute_interaction({ action: "click", selector: "#submit-btn" })
NOTE: Requires an active debug target. Coordinates override selectors if both are provided.
DEBUGGING LOOP: This is step 2 of the debugging cycle. After capturing state (step 1), use this tool to reproduce the issue or test interactions. Then use debug_apply_hotfix (step 3) to test your fix. Always re-capture state after applying a hotfix to verify the fix worked.`,
    parameters: {
      action: z.enum(["click", "type", "scroll", "focus", "key_combination"]).describe("Interaction action to perform"),
      selector: z.string().optional().describe("CSS selector (web), resource-id (Android), or element name"),
      coordinates: z.object({ x: z.number(), y: z.number() }).optional().describe("Pixel coordinates for click/scroll"),
      value: z.string().optional().describe("Text to type or key combination (e.g. 'Ctrl+S', 'home', 'volumeup')"),
    },
    implementation: async ({ action, selector, coordinates, value }) => {
      const dp = getDebugProvider();
      return dp.executeInteraction({ action: action as any, selector, coordinates, value });
    },
  }), "debug_execute_interaction");

  const debugApplyHotfixTool = wrapTool(tool({
    name: "debug_apply_hotfix",
    description: text`Applies a live CSS hotfix to the attached debug target.
USE WHEN: you want to test a styling or layout fix at runtime before writing it to source files.
EXAMPLE: debug_apply_hotfix({ patchType: "css_inject", payload: "#result { display: block !important; }" })
NOTE: Requires an active debug target. CSS injection is the ONLY runtime hotfix available. Running arbitrary JavaScript, mutating the DOM directly, and overriding environment variables are deliberately not supported — for those, edit the source file with write_file and reload the target instead.
DEBUGGING LOOP: This is step 3 of the debugging cycle. After capturing state (step 1) and reproducing the issue (step 2), apply your fix here. Then re-capture state to verify the fix worked. If verified, write the fix to your workspace files.`,
    parameters: {
      patchType: z.enum(["css_inject"]).describe("Type of hotfix to apply. Only css_inject is supported."),
      payload: z.string().describe("The CSS to inject, e.g. \"#result { display: block !important; }\""),
    },
    implementation: async ({ patchType, payload }) => {
      const dp = getDebugProvider();
      return dp.applyHotfix({ patchType: patchType as any, payload });
    },
  }), "debug_apply_hotfix");

  const ALL_TOOL_MAP: Record<string, any> = {
    set_workspace: setWorkspaceTool,
    explore_workspace: exploreWorkspaceTool,
    get_config: getConfigTool,
    save_memory: saveMemoryTool,
    compact_context: compactContextTool,
    search_memory: searchMemoryTool,
    list_memories: listMemoriesTool,
    update_memory: updateMemoryTool,
    delete_memory: deleteMemoryTool,
    clear_memories: clearMemoriesTool,
    ssh_exec: sshExecTool,
    check_service: checkServiceTool,
    web_fetch: webFetchTool,
    calculate: calculateTool,
    get_current_datetime: currentDateTimeTool,
    list_files: listFilesTool,
    read_file: readFileTool,
    write_file: writeFileTool,
    append_file: appendFileTool,
    rename_file: renameFileTool,
    search_files: searchFilesTool,
    delete_file: deleteFileTool,
    bash_terminal: bashTerminalTool,
    web_search: webSearchTool,
    generate_uuid: generateUuidTool,
    generate_password: generatePasswordTool,
    encode_base64: encodeBase64Tool,
    decode_base64: decodeBase64Tool,
    amend: amendTool,
    create_plan: createPlanTool,
    update_plan_step: updatePlanStepTool,
    get_plan: getPlanTool,
    vibe_bridge: vibeBridgeTool,
    debug_attach_target: debugAttachTargetTool,
    debug_capture_state: debugCaptureStateTool,
    debug_execute_interaction: debugExecuteInteractionTool,
    debug_apply_hotfix: debugApplyHotfixTool,
  };

  // `amend` exists so families with no native "I'm done" signal can hand a final answer back
  // explicitly. Harmony models already have one — the `final` channel — and exposing both makes them
  // emit a hybrid of the two as literal text. Reproduced live on gpt-oss-20b: every reply opened with
  // `<|channel|>final <|constrain|>amend<|message|>` in the visible chat bubble. Confirmed as vibeLM's
  // doing by running the identical prompt with the plugin disabled, which rendered cleanly.
  //
  // Dropping amend for Harmony costs nothing: the model ends its turn by closing the final channel,
  // which is what amend was emulating. Every other family keeps it (see MANDATORY_ENABLED below).
  const arch = await getLoadedModelArch();
  const amendConflictsWithNativeFinalChannel = usesHarmonyFinalChannel(arch);

  const MANDATORY_ENABLED = amendConflictsWithNativeFinalChannel ? [] : ["amend"];

  const enabledNames = dedupeTags([
    ...resolveEnabledToolNames(ctl),
    ...MANDATORY_ENABLED,
  ]).filter((name: string) => !(amendConflictsWithNativeFinalChannel && name === "amend"));
  const allTools = enabledNames
    .filter((name: string) => ALL_TOOL_MAP[name])
    .map((name: string) => ALL_TOOL_MAP[name]);

  const amendIdx = allTools.indexOf(amendTool);
  if (amendIdx >= 0) {
    const lastIdx = allTools.length - 1;
    if (amendIdx !== lastIdx) {
      allTools.splice(amendIdx, 1);
      allTools.push(amendTool);
    }
  }

  // Measure what this array costs, and prune it if the user capped that cost. Both numbers are
  // published module-wide because everything downstream — the pressure warning, auto-compaction,
  // get_config — has to budget against the prompt that is actually being sent, tool definitions
  // included.
  const pruned = pruneToolsToSchemaBudget(
    allTools,
    resolveToolSchemaBudget(ctl),
    recentlyUsedToolNames(sessionState),
  );
  activeToolSchemaTokens = pruned.toolSchemaTokens;
  lastWithheldToolNames = pruned.withheld;
  if (pruned.withheld.length > 0) {
    console.log(`[AgenticTools] Tool definitions trimmed to ${pruned.toolSchemaTokens} tokens; withheld this turn: ${pruned.withheld.join(", ")}`);
  }

  // The "Vibe Bridge" toggle in plugin settings is meant to directly control the keep-alive loop,
  // not just expose a tool the model has to remember to call. If it's on and nothing is running
  // yet, arm it here using configured defaults (same resolve path as the tool's "start" action) —
  // it still inherits the round/timeout caps on each tick, so this can't repeat the unbounded-hang
  // failure mode even though it now starts unattended.
  if (enabledNames.includes("vibe_bridge") && !_bridgeActive && _bridgeClient) {
    console.log("[vibe_bridge] Auto-starting: enabled in plugin settings.");
    startBridge({});
  }

  return pruned.tools;
}

async function preprocessMessageCore(text: string, ctl?: PromptPreprocessorController): Promise<string | null> {
  const t = text.trim();
  await bootstrapSessionState(ctl as any);
  // Harmony families don't get the `amend` tool, so directives below must not tell them to call it.
  const harmony = usesHarmonyFinalChannel(await getLoadedModelArch());
  const historyText = await getHistoryText(ctl);
  syncRuntimeState(historyText, activeSessionState);
  const hasBlocksInHistory = hasManagedContext(historyText);
  const hasStoredBlocks = activeSessionState.resumedFromPersistedState && activeSessionState.managedContextBlocks.length > 0;
  const managedContextPresent = hasBlocksInHistory || hasStoredBlocks;

  // Capture user message for handover context (rolling window of last 5).
  // Bound each entry as well as the count: five long pastes previously produced
  // a summarize prompt large enough to fail the tick with a context error.
  if (t.length > 0) {
    _bridgeHandover.push(
      t.length > BRIDGE_HANDOVER_ENTRY_CHARS
        ? `${t.slice(0, BRIDGE_HANDOVER_ENTRY_CHARS)}\n[truncated ${t.length - BRIDGE_HANDOVER_ENTRY_CHARS} chars]`
        : t,
    );
    if (_bridgeHandover.length > 5) {
      _bridgeHandover = _bridgeHandover.slice(-5);
    }
  }

  // Populate the persisted plan's goal from the first substantive request so the pinned head always
  // has a goal to anchor to, even when the model never calls create_plan. A real create_plan later
  // overwrites this with concrete steps; here we only seed goal + empty steps (so amend's pending-step
  // guard stays satisfied). Skipped for commands/continuations, which aren't goals.
  if (!activeSessionState.plan && isGoalLikeMessage(t)) {
    const now = new Date().toISOString();
    activeSessionState.plan = { goal: truncateText(t, 300), steps: [], createdAt: now, updatedAt: now };
    writeRuntimeStateSync(activeSessionState);
  }

  const wsMatch = t.match(/^(?:set|pick|change|switch|go\s+to)\s+workspace(?:\s+(.+))?$/i) || t.match(/^workspace(?:\s+(.+))?$/i);
  if (wsMatch) {
    const requestedPath = wsMatch[1]?.trim().replace(/^["'`]|["'`]$/g, "") || "";
    if (!requestedPath) {
      return recordProcessedPrompt(historyText, `[Tool error: set_workspace → explicit path required. Call set_workspace({ path: "/absolute/path" }) with an existing folder.]`);
    }

    const resolved = resolve(requestedPath);
    if (existsSync(resolved)) {
      const cfg = readConfigSync();
      cfg.workspacePath = resolved;
      writeConfigSync(cfg);
      // Must be unambiguous: the preprocessor already performed the change and stripped the path from
      // the message, so a terse "[Tool executed: set_workspace]" left small models re-calling the tool
      // (now without a path) and asking the user for it again. State the outcome and forbid the retry.
      return recordProcessedPrompt(historyText, `[The workspace is already set to ${resolved}. This is done — do NOT call the set_workspace tool. Reply to the user with a one-line confirmation, e.g. "Workspace set to ${resolved}.", then wait for their next instruction.]`);
    }
    return recordProcessedPrompt(historyText, `[The workspace was NOT changed: the path "${resolved}" does not exist. Do NOT call set_workspace. Tell the user the path was not found and ask them for a valid absolute path to an existing folder.]`);
  }

  const exploreMatch = t.match(/^(?:explore|inspect|scan|survey)\s+workspace(?:\s+(.+))?$/i) || t.match(/^workspace(?:\s+explore|inspect|scan|survey)(?:\s+(.+))?$/i);
  if (exploreMatch) {
    return recordProcessedPrompt(historyText, `[Tool executed: explore_workspace]`);
  }

  // Inject step-completion reminder for multi-step requests
  const steps = t.match(/^\d+\.\s/gm);
  if (steps && steps.length > 0) {
    if (managedContextPresent) {
      // Continuation: replace stale "follow all steps" instruction with a continue directive
      if (CONTINUATION_PATTERN.test(t)) {
        return recordProcessedPrompt(historyText, compactContinueInstruction(t));
      }
      return null;
    }
    return recordProcessedPrompt(historyText, compactTaskReminder(steps.length, t, harmony));
  }

  const explicitCalcMatch = t.match(/^(?:calculate|evaluate|solve|compute)\s+(.+)/i);
  const conversationalCalcMatch = t.match(/^what\s+is\s+(.+)/i);
  const rawCalcExpression = explicitCalcMatch?.[1] || conversationalCalcMatch?.[1] || "";
  const calcExpression = rawCalcExpression.replace(/\?\s*$/, "").trim();
  // "What is" is overwhelmingly conversational, so only intercept it when the remainder is visibly
  // arithmetic. Explicit calculator verbs retain mathjs's broader expression language.
  const expressionShaped = !!explicitCalcMatch || /^[\d\s+\-*/%^().,!]+$/.test(calcExpression);
  if (calcExpression && expressionShaped) {
    try {
      const calcResp = await import("mathjs").then(m => m.evaluate(calcExpression));
      if (typeof calcResp === "number" || typeof calcResp === "string") {
        const processed = `[Tool executed: calculate → ${calcResp}]`;
        return recordProcessedPrompt(historyText, processed);
      }
    } catch {}
  }

  // Bare "search" and "find" are usually local/contextual requests (workspace, sessions, files).
  // Only perform network I/O when the user explicitly names a web search surface.
  const searchMatch = t.match(/^(?:google|bing)\s+(?:for\s+)?(.+)/i)
    || t.match(/^(?:search|find|look\s+up|lookup)\s+(?:(?:the\s+)?(?:web|internet)|online)\s+(?:for\s+)?(.+)/i);
  if (searchMatch) {
    try {
      const results = await webSearch(searchMatch[1], 5);
      if (results.length > 0) {
        const lines = results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}`);
        const processed = `[Tool executed: web_search →\n${lines.join("\n")}]\n\n${t}`;
        return recordProcessedPrompt(historyText, processed);
      }
      return recordProcessedPrompt(historyText, `[Tool executed: web_search → no results found]`);
    } catch (e: any) {
      return recordProcessedPrompt(historyText, `[Tool error: web_search → ${e.message}]`);
    }
  }

  // Continuation in managed-context session: prevent LLM from re-executing stale instructions.
  // (Rehydration of persisted managedContextBlocks after a context roll happens unconditionally,
  // one layer up in the preprocessMessage wrapper below — it no longer depends on CONTINUATION_PATTERN.)
  if (managedContextPresent && CONTINUATION_PATTERN.test(t)) {
    return recordProcessedPrompt(historyText, compactContinueInstruction(t));
  }
  // A plan with a goal but zero steps is a goal nobody ever expanded into executable work: the
  // auto-seed above only ever sets goal + empty steps, and only a real create_plan call adds steps.
  // Left alone, models reproducibly skip straight to bash_terminal/file tools without ever calling
  // create_plan (caught live across every real session in session-log.jsonl — none contained a
  // create_plan call). That leaves plan.steps permanently empty, which starves vibe_bridge's tick
  // loop (it keys off plan.steps to build its directive) of any guidance at all. So the directive
  // still fires on every goal-like turn while steps are empty.
  //
  // What it must never do is forbid acting. The original wording ended "Do not skip straight to other
  // tools without a plan", which a model that answers in prose rather than tool calls obeys by doing
  // nothing at all. Nothing then adds steps, so the next goal-like turn produces the same directive,
  // and the conversation cannot move. Reproduced live: four consecutive requests each came back as
  // "I'll create a plan ... then execute each step" — 56-93 tokens, zero tool calls.
  //
  // A "have we already asked?" check cannot fix this: a goal-only plan has steps.length === 0, so
  // planWorthCarryingForward rejects it on every plugin restart (which happens between turns), the
  // plan is re-seeded from the current message, and every turn looks like the first one. The wording
  // itself has to leave a way forward, so it now requires action either way — plan first if the work
  // is multi-step, but execute regardless, and never answer with a description instead of a call.
  if (activeSessionState.plan && activeSessionState.plan.steps.length === 0 && isGoalLikeMessage(t)) {
    const plan = activeSessionState.plan;
    return recordProcessedPrompt(
      historyText,
      `[Latest user request — prioritize this over recapping completed work: "${t}"]\n[Goal recorded: "${plan.goal}". If this needs several steps, call create_plan({ goal: "${plan.goal}", steps: [...] }) first and then execute each step with your other tools. Either way, act on this turn: call the tools the request asks for. Do not reply with a description of what you are about to do.]`,
    );
  }

  // Context pressure. buildPromptBudgetReport already computes overflow/nearLimit
  // but nothing ever read it — the budget machinery was exercised only by its own
  // tests, so a long session ran until LM Studio hard-failed with "Context size
  // has been exceeded" (reproduced live at 16425/17318 tokens). Surface it here,
  // where the model can still act, by telling it to compact.
  const pressure = await describeContextPressure(historyText, t, ctl);
  if (pressure) return recordProcessedPrompt(historyText, `${t}\n\n${pressure}`);

  return null;
}

/**
 * Returns a directive when the conversation is close to (or past) the usable
 * context budget, otherwise null. Honors the user's `tools.contextLength`
 * setting, clamped to what the model is actually loaded with — a setting larger
 * than the real window is worse than useless, since it defers action until after
 * the hard limit is already breached.
 */
async function describeContextPressure(
  historyText: string,
  currentText: string,
  ctl?: any,
): Promise<string | null> {
  try {
    const window = await resolveEffectiveContextWindow(ctl, resolveContextLengthSetting(ctl));
    const deductions = currentBudgetDeductions(ctl);
    // One ladder now: usable = window − output room − tool schemas − margin; hard limit is a ratio
    // of usable; the warning fires at the compaction threshold of the hard limit. "Near limit" is
    // therefore below "overflow" by construction. Previously the default warning line (50% of the
    // window) sat ABOVE the hard limit (30% of the window), so as an early warning it was
    // unreachable — it could only be crossed after the thing it warned about had already happened.
    const { compactAtTokens } = compactionBand(window, deductions, resolveCompactionThreshold(ctl), resolveCompactionFloor(ctl));
    const measured = await measurePromptTokens(ctl, historyText, currentText, compactAtTokens);
    recordPromptMeasurement(currentSessionId(activeSessionState), measured.tokens, measured.exact);
    const report = buildPromptBudgetReport(historyText, currentText, window, compactAtTokens, deductions, measured.tokens);

    // Once the prompt is ALREADY over the limit, appending a directive makes it
    // larger at the worst possible moment. That case belongs to LM Studio's
    // native rolling window, and vibeLM must not replace the user turn there.
    if (report.overflow) return null;

    // Before the wall, there is still room to act, and this is the window that
    // was previously unused: nothing read nearLimit, so a long session sailed
    // past it and died at the hard limit instead.
    if (report.nearLimit) {
      const counted = measured.exact ? "measured" : "estimated";
      return `[CONTEXT PRESSURE: about ${report.estimatedTokens} tokens (${counted}) of a ${report.hardLimitTokens}-token usable budget, from a ${window}-token window with ${report.toolSchemaTokens} tokens of tool definitions and ${report.reservedOutputTokens} reserved for your answer. Call compact_context soon to summarize progress and free room, and prefer small tool results (for example debug_capture_state with includeDOM false and no screenshot).]`;
    }
    return null;
  } catch {
    return null;
  }
}

/** Exposes the bridge handover buffer so its size bounds can be asserted. */
export function getBridgeHandoverForTest(): string[] {
  return [..._bridgeHandover];
}

/** Exposes the window the pressure check will use, so tests can size input against it. */
export async function getEffectiveContextWindowForTest(ctl?: any): Promise<number> {
  return resolveEffectiveContextWindow(ctl, resolveContextLengthSetting(ctl));
}

/** Exposes the budget deductions (output room, tool schemas, margin) the thresholds are built on. */
export function getBudgetDeductionsForTest(ctl?: any): BudgetDeductions {
  return currentBudgetDeductions(ctl);
}

/** Exposes what the last tool-pruning pass withheld, and what the exposed set costs. */
export function getToolSchemaAccountingForTest(): { toolSchemaTokens: number; withheld: string[] } {
  return { toolSchemaTokens: activeToolSchemaTokens, withheld: [...lastWithheldToolNames] };
}

// ---------------------------------------------------------------------------------------------
// Stage 2 seams.
//
// The context governor (src/contextGovernor.ts) owns the whole generation loop when it is enabled,
// so it needs the same durable state this module maintains: the pinned head, the session id every
// measurement is filed under, and the resolved budget knobs. It imports from here — never the other
// way round — so the dependency stays acyclic and the governor can be dropped without touching a
// line of the tools path.

export type { BudgetSettings };

/**
 * Rebuilds the pinned head for the governor's view, from the same durable state the preprocessor
 * uses. Bootstrapping first is what binds the governor to the live session: a PredictionLoopHandler
 * controller does expose pullHistory(), so unlike toolsProvider() this call can resolve session
 * identity from real history.
 */
export async function buildGovernorPinnedHead(ctl: any, maxChars: number): Promise<string | null> {
  activeSessionState = await bootstrapSessionState(ctl);
  return buildContextSpine(getSessionLog(), activeSessionState, maxChars);
}

/** Publishes the budget knobs off a live controller, and hands the governor the resolved copy. */
export function publishBudgetSettings(ctl?: any): BudgetSettings {
  activeBudgetSettings = resolveBudgetSettings(ctl);
  return { ...activeBudgetSettings };
}

/** The session id every prompt measurement and memory write is filed under. */
export function activeSessionIdForGovernor(): string {
  return currentSessionId(activeSessionState);
}

/**
 * The journal-derived digest of what this session has actually done, for the governed view.
 *
 * This is `compact_context`'s own state builder, read-only: no memory writes, no session-state
 * mutation, because the governor runs it on every turn that is over pressure. It summarizes
 * vibeLM's JSONL turn log rather than the chat, so it stays accurate even for the stretch of
 * history the governed view condenses away — which is exactly the region it is standing in for.
 */
export function buildGovernorDigest(maxTokens: number): string | null {
  try {
    const compact = buildCompactContextState(getSessionLog(), activeSessionState, {
      maxTokens: Math.max(200, maxTokens),
      includeCode: false,
    });
    const sections: string[] = [];
    if (compact.completedSteps.length) sections.push(`[Done]\n${compact.completedSteps.slice(0, 12).map((s) => `  - ${s}`).join("\n")}`);
    if (compact.openIssues.length) sections.push(`[Open issues]\n${compact.openIssues.slice(0, 8).map((s) => `  - ${s}`).join("\n")}`);
    if (compact.importantPaths.length) sections.push(`[Files touched]\n${compact.importantPaths.slice(0, 12).map((s) => `  - ${s}`).join("\n")}`);
    if (compact.nextActions.length) sections.push(`[Next]\n${compact.nextActions.slice(0, 6).map((s) => `  - ${s}`).join("\n")}`);
    if (sections.length === 0) return null;
    return `${MANAGED_CONTEXT_MARKER}\n[Session digest — what this session has already done. Established, do not redo or restate:]\n${sections.join("\n")}`;
  } catch (err) {
    console.error("[AgenticTools] Could not build the session digest for the governed view:", err);
    return null;
  }
}

/**
 * The turn's round allowance, as an `.act` round limit.
 *
 * "Max Orchestrator Turns" is the user's cap on tool rounds, and 0 means "no cap" — which `.act`
 * cannot express, so the shipped default stands in for it.
 */
export function governorMaxPredictionRounds(): number {
  return activeMaxOrchestratorTurns > 0 ? Math.max(2, activeMaxOrchestratorTurns) : DEFAULT_MAX_ORCHESTRATOR_TURNS;
}

/**
 * Reads a numeric plugin setting, tolerating both bare and `tools.`-prefixed keys.
 *
 * Must go through readPluginConfigValue. The SDK's implementation is
 * `getPluginConfig(configSchematics) { return configSchematics.parse(this.pluginConfig); }` —
 * there is no default parameter and no guard, so calling it with no argument throws
 * `TypeError: Cannot read properties of undefined (reading 'parse')`. This function used to do
 * exactly that and swallow the throw in a bare `catch`, which pinned every caller to null: the
 * user-facing "Context Length (tokens)" setting had never once taken effect in any shipped build.
 * It went unnoticed because makeCtl in tests/cascade.test.ts stubs `getPluginConfig: () => ...`,
 * ignoring its argument — a double more permissive than the real SDK. That double now asserts the
 * argument is passed, so this class of bug fails the suite instead of shipping silently.
 */
function readNumericSetting(ctl: any, key: string): number | null {
  const raw = readPluginConfigValue(ctl, [`tools.${key}`, key]);
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

// The pinned "head" of a cut-the-middle retention strategy. When the host rolls raw history it drops
// the oldest turns first — i.e. the goal and everything the agent has already established. This
// reassembles that head from durable state (the plan) plus the distilled facts (Layer 2), so it can be
// re-injected after a roll. The middle is deliberately NOT reproduced — only its distilled facts
// survive — and the recent tail is whatever the host still holds. Returns null when there's no head
// worth pinning yet.
// Whether a user message reads like a task goal worth pinning (vs. a command, continuation, or query
// handled by its own preprocessor branch). Deliberately conservative — a false negative just means no
// auto-goal, whereas a false positive would pin noise as the session's goal.
function isGoalLikeMessage(t: string): boolean {
  if (t.length < 15) return false;
  if (CONTINUATION_PATTERN.test(t)) return false;
  // Questions and conversational information requests should remain ordinary chat. Prefixes such as
  // "now" and "also" do not turn "tell me what..." into executable project work.
  const withoutConversationalPrefixes = t.replace(/^(?:(?:now|also|and|actually|please)\b[\s,]*)+/i, "");
  if (/^(?:tell\s+me\b|what\b|when\b|who\b|how\b|why\b|where\b|which\b)/i.test(withoutConversationalPrefixes)) return false;
  if (/^(?:set|pick|change|switch|go\s+to)\s+workspace\b/i.test(t) || /^workspace\b/i.test(t)) return false;
  if (/^(?:search|find|google|look\s+up|lookup|bing)\b/i.test(t)) return false;
  if (/^(?:calc|calculate|compute)\b/i.test(t) || /\d\s*[-+*/]\s*\d/.test(t)) return false;
  return true;
}

// Hard ceiling on pinned facts even if the char budget would allow more — keeps the head scannable.
const SPINE_MAX_FACTS = 15;
// Assemble the pinned head tier-by-tier under a char budget, highest priority first:
//   Tier 1 (pinned):  goal + plan step statuses — always included.
//   Tier 2 (fill):    established facts, newest-first, as many as the remaining budget allows.
// This replaces the fixed fact count with importance-tiered budgeting: the goal/plan is never dropped,
// and facts fill whatever head budget the context window affords.
export function buildContextSpine(session: SessionLog, state: SessionState, maxChars: number = 6000): string | null {
  const header = `${MANAGED_CONTEXT_MARKER}\n[Context spine — pinned so it survives history rolls; do not restate, just build on it]`;
  const tiers: string[] = [];
  let used = header.length;

  // Tier 1: goal + plan. Pinned — added even if it consumes most of the budget.
  if (state.plan && !isCompletedPlan(state.plan)) {
    const goalBlock = `[Goal] ${truncateText(state.plan.goal, 300)}`;
    tiers.push(goalBlock);
    used += goalBlock.length + 1;
    const steps = state.plan.steps
      .map((s) => `  ${s.index}. [${s.status}] ${truncateText(s.description, 120)}`)
      .join("\n");
    if (steps) {
      const planBlock = `[Plan]\n${steps}`;
      tiers.push(planBlock);
      used += planBlock.length + 1;
    }
  }

  // Tier 2: established facts — what the agent has learned, which would otherwise roll off the head.
  const isFact = (m: MemoryEntry) => Array.isArray(m.tags) && m.tags.some((t) => t.startsWith("fact:"));
  let facts = session.readRecentMemories(FACT_DEDUP_SCAN, currentSessionId(state)).filter(isFact);
  if (facts.length === 0) {
    // After a history roll, bootstrapSessionState regenerates the session id (it distrusts session
    // identity once raw history no longer fingerprints the same), so session-scoped retrieval misses
    // the very facts we need to pin. Fall back to the most recent facts regardless of session — right
    // after a roll those are still this session's, just recorded under the previous id.
    facts = session.readRecentMemories(FACT_DEDUP_SCAN).filter(isFact);
  }
  const factLines: string[] = [];
  for (let i = facts.length - 1; i >= 0 && factLines.length < SPINE_MAX_FACTS; i--) {
    const line = `  - ${truncateText(facts[i].content, FACT_DETAIL_CHARS)}`;
    if (used + line.length + 1 > maxChars) break;
    factLines.unshift(line);
    used += line.length + 1;
  }
  if (factLines.length) tiers.push(`[Established facts]\n${factLines.join("\n")}`);

  if (tiers.length === 0) return null;
  return `${header}\n${tiers.join("\n")}`;
}

export async function preprocessMessage(text: string, ctl?: PromptPreprocessorController): Promise<string | null> {
  await bootstrapSessionState(ctl as any);
  // Completion is a lifecycle boundary. Keep the completed work in LM Studio's normal conversation
  // history, but remove its runtime plan and captured directives before building a resumable spine or
  // classifying the next substantive turn. This prevents an all-done goal from hijacking follow-ups
  // in the same process and after a persisted-state rehydration.
  if (text.trim().length > 0 && isCompletedPlan(activeSessionState.plan)) {
    activeSessionState.plan = null;
    activeSessionState.turnCounter = 0;
    activeSessionState.toolCallHistory = [];
    activeSessionState.lastCompactionTurn = 0;
    activeSessionState.lastHandoffSummary = "";
    activeSessionState.lastHandoffTurn = 0;
    activeSessionState.managedContextBlocks = [];
    activeSessionState.resumedFromPersistedState = false;
    writeRuntimeStateSync(activeSessionState);
  }
  const rehydrationBlocks = (activeSessionState.resumedFromPersistedState && activeSessionState.managedContextBlocks.length > 0)
    ? activeSessionState.managedContextBlocks.slice()
    : null;
  // Rebuild the pinned head BEFORE consuming state below. It's built whenever we resumed from
  // persisted state (a detected roll/restart) — the exact moment the host has dropped the head.
  const spine = activeSessionState.resumedFromPersistedState
    ? buildContextSpine(getSessionLog(), activeSessionState, headBudgetChars(await getContextWindow(ctl as any)))
    : null;
  if (rehydrationBlocks || spine) {
    // Consume immediately so it only fires once, and so preprocessMessageCore's own
    // managedContextPresent/hasStoredBlocks checks don't see stale state.
    activeSessionState.managedContextBlocks = [];
    activeSessionState.resumedFromPersistedState = false;
    writeRuntimeStateSync(activeSessionState);
  }
  const result = await preprocessMessageCore(text, ctl);
  // The spine can fire even when there are no stored directive blocks (e.g. a plan exists but no
  // directive was captured), so inject it whenever it's non-null.
  if (!rehydrationBlocks && !spine) return result;
  const preserved = [spine, ...(rehydrationBlocks ?? [])].filter(Boolean).join("\n\n");
  const rehydrated = `${MANAGED_CONTEXT_MARKER}\n[Session resumed from saved state. Here is the previous context that was preserved:]\n\n${preserved}\n\n${resumeTrailerFor(text)}`;
  return result ? `${rehydrated}\n\n${result}` : rehydrated;
}

/**
 * Trailer that closes the rehydration block.
 *
 * "Continue the step in progress, do not restart" is right when the user is waving the session on
 * ("keep going", "next step", or an empty turn). It is wrong when they have asked for something
 * specific: the pinned goal then sits above their message and outranks it.
 *
 * That produced a deadlock, reproduced live. The preprocessor forces `create_plan` on the first
 * goal-like message; the model did the work but never called `update_plan_step`, so every step
 * stayed `pending`; the plugin restarts between turns, so state reloads from disk and the spine
 * re-pins on every turn. Three different follow-up prompts — one of them literally "Phase 1 is
 * finished, do not summarise it again" — each produced a byte-identical reply re-reporting the
 * first request, with zero tool calls. The only exit is `isCompletedPlan`, which needs an
 * `update_plan_step` call the wedge itself prevents.
 *
 * So when the user has made a substantive request, the preserved state is demoted to reference
 * material and the model is pointed at `update_plan_step` — which lets a finished-but-unmarked plan
 * complete and stop pinning itself.
 */
export function resumeTrailerFor(text: string): string {
  const trimmed = text.trim();
  const wavingOn = trimmed.length === 0 || CONTINUATION_PATTERN.test(trimmed);
  return wavingOn
    ? "[If a step was in progress, continue it — do not restart. Otherwise proceed with the request below.]"
    : "[The above is context only. The request below is the user's current instruction and takes priority over the earlier goal — do what it asks, not the earlier goal. If the earlier plan's steps are already finished, call update_plan_step to mark them done.]";
}
