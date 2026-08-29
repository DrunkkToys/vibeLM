// The context-budget core: how many tokens the prompt actually costs, how many the window actually
// affords, and where the compaction thresholds sit.
//
// Extracted from toolsProvider.ts (which re-exports everything here, so existing import sites and
// test seams keep working) for two reasons:
//   1. Stage 2's context governor needs the same arithmetic without importing the tools module.
//   2. The accounting was previously spread across three files' worth of ad-hoc ratios. Having one
//      module makes the "ladder" below auditable in one screen.
//
// The honest limits of this module are worth stating up front. vibeLM sees the prompt through a
// PromptPreprocessorController, which exposes a *copy* of the chat. It can measure that copy
// exactly (see countPromptTokens), and it knows its own tool schemas exactly (see
// measureToolSchemaTokens), but the chat template's own scaffolding is downstream of everything
// vibeLM can observe. `calibrateAgainstMeasuredPrompt` closes that last gap empirically, using the
// `promptTokensCount` the engine reports after a real prediction.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { dirname } from "path";
import { RUNTIME_STATE_PATH, readConfigSync } from "./dataPaths";

const LMSTUDIO_API_PORT = process.env.LMSTUDIO_API_PORT || "1234";
const API_BASE = `http://localhost:${LMSTUDIO_API_PORT}`;

export const DEFAULT_CONTEXT_WINDOW = 8192;
export const MANAGED_CONTEXT_MARKER = "[vibeLM:managed-context]";

// ---------------------------------------------------------------------------------------------
// The ladder.
//
// Every threshold in vibeLM now derives from these four numbers, applied in this order. Before
// this, 0.30 (hard prompt budget), 0.50 (budget-report "near limit" and auto-compaction) and 0.75
// (context-pressure warning) were three unrelated fractions of three different bases, which is how
// the near-limit line ended up sitting ABOVE the hard limit — an early warning that could only fire
// after the thing it warned about.
//
//   window                                     the model's loaded context length, clamped by
//                                              tools.contextLength
//   − reservedOutputTokens                     room for the answer the model still has to write
//   − toolSchemaTokens                         vibeLM's own tool definitions (see finding D: the
//                                              largest consumer nothing was counting)
//   − COMPACT_CONTEXT_SAFETY_MARGIN            slack, and now actually subtracted rather than only
//                                              reported by get_config
//   = usablePromptTokens
//   × PROMPT_BUDGET_RATIO                      = hardPromptBudgetLimit
//   × compactionThreshold                      = compact at
//   × compactionFloor                          = compact down to (hysteresis, so compaction does
//                                              not retrigger on the very next turn)
//
// PROMPT_BUDGET_RATIO was 0.30 because the budget was an estimate over the ~30% of the prompt a
// preprocessor could steer. Now that the deductions above are explicit and the count is
// tokenizer-exact where the tokenizer is reachable, the remaining unknown is small and the ratio
// only has to absorb it.
export const PROMPT_BUDGET_RATIO = 0.85;
export const COMPACT_CONTEXT_SAFETY_MARGIN = 256;
export const DEFAULT_RESERVED_OUTPUT_TOKENS = 1024;
export const DEFAULT_COMPACTION_THRESHOLD = 0.75;
export const DEFAULT_COMPACTION_FLOOR = 0.55;
/** 0 means "no cap" — expose every enabled tool regardless of what its schema costs. */
export const DEFAULT_TOOL_SCHEMA_BUDGET = 0;
// Fraction of the context window reserved for the pinned head (goal/plan + established facts).
export const HEAD_BUDGET_RATIO = 0.20;

export type BudgetDeductions = {
  reservedOutputTokens?: number;
  toolSchemaTokens?: number;
  safetyMargin?: number;
};

function resolveDeductions(d: BudgetDeductions = {}) {
  return {
    reservedOutputTokens: Math.max(0, Math.floor(d.reservedOutputTokens ?? DEFAULT_RESERVED_OUTPUT_TOKENS)),
    toolSchemaTokens: Math.max(0, Math.floor(d.toolSchemaTokens ?? 0)),
    safetyMargin: Math.max(0, Math.floor(d.safetyMargin ?? COMPACT_CONTEXT_SAFETY_MARGIN)),
  };
}

/** Window minus everything that is spoken for before a single history token is counted. */
export function usablePromptTokens(contextWindow: number, deductions: BudgetDeductions = {}): number {
  const { reservedOutputTokens, toolSchemaTokens, safetyMargin } = resolveDeductions(deductions);
  return Math.max(512, Math.floor(contextWindow) - reservedOutputTokens - toolSchemaTokens - safetyMargin);
}

export function hardPromptBudgetLimit(contextWindow: number, deductions: BudgetDeductions = {}): number {
  return Math.max(512, Math.floor(usablePromptTokens(contextWindow, deductions) * PROMPT_BUDGET_RATIO));
}

/** Where compaction should fire, and where it should stop. Hysteresis, so it doesn't retrigger. */
export function compactionBand(
  contextWindow: number,
  deductions: BudgetDeductions = {},
  threshold: number = DEFAULT_COMPACTION_THRESHOLD,
  floor: number = DEFAULT_COMPACTION_FLOOR,
): { compactAtTokens: number; compactDownToTokens: number; hardLimitTokens: number } {
  const hardLimitTokens = hardPromptBudgetLimit(contextWindow, deductions);
  const safeThreshold = Math.min(0.99, Math.max(0.05, threshold));
  const safeFloor = Math.min(safeThreshold - 0.05, Math.max(0.01, floor));
  return {
    hardLimitTokens,
    compactAtTokens: Math.max(256, Math.floor(hardLimitTokens * safeThreshold)),
    compactDownToTokens: Math.max(128, Math.floor(hardLimitTokens * safeFloor)),
  };
}

// ---------------------------------------------------------------------------------------------
// Estimation (the fallback) and exact counting (the primary).

/**
 * The chars/4 heuristic. Kept deliberately — it is the documented fallback for when no tokenizer is
 * reachable (an LLMGeneratorHandle exposes neither applyPromptTemplate nor countTokens, and the
 * preprocessor path may run before any token source exists). It must never be the primary path when
 * countPromptTokens can do better.
 */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function estimateCharsFromTokens(tokens: number): number {
  return Math.max(1, tokens * 4);
}

export function headBudgetChars(contextWindow: number): number {
  return estimateCharsFromTokens(Math.max(256, Math.floor(contextWindow * HEAD_BUDGET_RATIO)));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function normalizeHistoryText(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

export function stripManagedContextBlocks(historyText: string): string {
  const normalized = normalizeHistoryText(historyText);
  if (!normalized.includes(MANAGED_CONTEXT_MARKER)) {
    return normalized;
  }
  const managedBlock = new RegExp(`${escapeRegExp(MANAGED_CONTEXT_MARKER)}[\\s\\S]*?(?=\\n{2,}|$)`, "g");
  return normalized.replace(managedBlock, "").replace(/\n{3,}/g, "\n\n").trim();
}

export type PromptBudgetReport = {
  estimatedTokens: number;
  hardLimitTokens: number;
  usableTokens: number;
  reservedOutputTokens: number;
  toolSchemaTokens: number;
  safetyMargin: number;
  rollingWindowTriggerTokens: number;
  rollingWindowTriggerCharsApprox: number;
  overflow: boolean;
  nearLimit: boolean;
};

export function buildPromptBudgetReport(
  historyText: string,
  rewrittenText: string,
  contextWindow: number,
  // Defaults to the compaction threshold applied to the hard limit, so "near limit" is by
  // construction reached BEFORE "overflow". The previous default (window × 0.50) sat above the hard
  // limit (window × 0.30) and so was unreachable as an early warning.
  rollingWindowTriggerTokens?: number,
  deductions: BudgetDeductions = {},
  measuredTokens?: number,
): PromptBudgetReport {
  const stripped = stripManagedContextBlocks(historyText);
  const combined = rewrittenText && stripped.includes(rewrittenText)
    ? stripped
    : [stripped, rewrittenText].filter(Boolean).join("\n");
  const estimatedTokens = typeof measuredTokens === "number" && measuredTokens > 0
    ? Math.floor(measuredTokens)
    : estimateTokens(combined);
  const resolved = resolveDeductions(deductions);
  const usableTokens = usablePromptTokens(contextWindow, deductions);
  const hardLimitTokens = hardPromptBudgetLimit(contextWindow, deductions);
  const trigger = typeof rollingWindowTriggerTokens === "number" && rollingWindowTriggerTokens > 0
    ? Math.floor(rollingWindowTriggerTokens)
    : compactionBand(contextWindow, deductions).compactAtTokens;
  return {
    estimatedTokens,
    hardLimitTokens,
    usableTokens,
    reservedOutputTokens: resolved.reservedOutputTokens,
    toolSchemaTokens: resolved.toolSchemaTokens,
    safetyMargin: resolved.safetyMargin,
    rollingWindowTriggerTokens: trigger,
    rollingWindowTriggerCharsApprox: estimateCharsFromTokens(trigger),
    overflow: estimatedTokens > hardLimitTokens,
    nearLimit: estimatedTokens >= trigger,
  };
}

// ---------------------------------------------------------------------------------------------
// What window we are actually working against.
//
// Info about the currently loaded model, read from LM Studio's native REST API. `loadedContextLength`
// is the context the user ACTUALLY configured for this load (LM Studio also exposes a larger
// `max_context_length` — the model's ceiling — which is NOT what the session runs at). `arch` picks
// the thinking-control directive. Cached with a short TTL so we don't hit the API on every message.
const LOADED_MODEL_CACHE_TTL_MS = 30_000;
export type LoadedModelInfo = { arch: string; loadedContextLength: number | null };
let cachedLoadedModelInfo: { info: LoadedModelInfo; ts: number } | null = null;

type ContextWindowCacheEntry = {
  modelKey: string;
  contextWindow: number;
  ts: number;
};
let cachedContextWindow: ContextWindowCacheEntry | null = null;

// Test-only: force the next fetchLoadedModelInfo() call to hit the network again instead of serving
// a stale cached arch from an earlier test in the same process.
export function __resetLoadedModelInfoCacheForTests(): void {
  cachedLoadedModelInfo = null;
}

// Pure parse of the /api/v0/models payload: pick the loaded model (or first entry) and read its arch +
// configured context length. Deliberately reads `loaded_context_length`, never `max_context_length`.
export function parseLoadedModelInfo(data: { data?: Array<{ arch?: string; state?: string; loaded_context_length?: number }> } | null | undefined): LoadedModelInfo {
  const loaded = data?.data?.find((m) => m.state === "loaded") ?? data?.data?.[0];
  return {
    arch: typeof loaded?.arch === "string" ? loaded.arch : "",
    loadedContextLength: typeof loaded?.loaded_context_length === "number" && loaded.loaded_context_length > 0
      ? loaded.loaded_context_length
      : null,
  };
}

// Test seam. toolsProvider() has to know the loaded model's architecture (Harmony families must not
// be offered `amend`), which would otherwise make the tool list depend on whichever model the
// developer happens to have loaded in LM Studio while running the suite. Tests pin this instead of
// reaching the network; production never sets it.
let loadedModelInfoOverride: LoadedModelInfo | null = null;
export function setLoadedModelInfoOverride(info: LoadedModelInfo | null): void {
  loadedModelInfoOverride = info;
}

export async function fetchLoadedModelInfo(): Promise<LoadedModelInfo> {
  if (loadedModelInfoOverride) return loadedModelInfoOverride;
  const now = Date.now();
  if (cachedLoadedModelInfo && now - cachedLoadedModelInfo.ts < LOADED_MODEL_CACHE_TTL_MS) {
    return cachedLoadedModelInfo.info;
  }
  try {
    const resp = await fetch(`${API_BASE}/api/v0/models`, { signal: AbortSignal.timeout(5000) });
    if (resp.ok) {
      const info = parseLoadedModelInfo(await resp.json());
      cachedLoadedModelInfo = { info, ts: now };
      return info;
    }
  } catch (err) {
    console.error("[AgenticTools] fetchLoadedModelInfo failed, falling back to SDK context/arch resolution:", err);
  }
  return { arch: "", loadedContextLength: null };
}

export async function getLoadedModelArch(): Promise<string> {
  return (await fetchLoadedModelInfo()).arch;
}

export function makeModelCacheKey(model: { identifier?: string; modelKey?: string; path?: string } | null | undefined): string {
  return [model?.identifier, model?.modelKey, model?.path].filter((part) => typeof part === "string" && part.trim().length > 0).join("::");
}

export function pickBestLoadedModel(models: Array<{ identifier?: string; modelKey?: string; path?: string }>, preferred?: string) {
  if (!models.length) return null;
  if (preferred) {
    const match = models.find((m) => [m.identifier, m.modelKey, m.path].some((value) => typeof value === "string" && value.includes(preferred)));
    if (match) return match;
  }
  return models[0];
}

async function readLoadedModelContextWindow(model: any): Promise<number | null> {
  const direct = model?.contextLength ?? model?.max_context_length;
  if (typeof direct === "number" && direct > 0) {
    return direct;
  }
  try {
    const info = await model?.getModelInfo?.();
    const ctx = info?.contextLength ?? info?.max_context_length;
    if (typeof ctx === "number" && ctx > 0) {
      return ctx;
    }
  } catch (err) {
    console.error("[AgenticTools] readLoadedModelContextWindow failed, falling back to default context window:", err);
  }
  return null;
}

async function resolveLoadedContextWindow(ctl?: any): Promise<ContextWindowCacheEntry | null> {
  try {
    const loadedModels = await ctl?.client?.llm?.listLoaded?.();
    if (!Array.isArray(loadedModels) || loadedModels.length === 0) {
      return null;
    }
    const preferred = readConfigSync().preferredModel;
    const selected = pickBestLoadedModel(loadedModels, preferred) || loadedModels[0];
    if (!selected) {
      return null;
    }
    const contextWindow = await readLoadedModelContextWindow(selected);
    if (typeof contextWindow === "number" && contextWindow > 0) {
      return {
        modelKey: makeModelCacheKey(selected),
        contextWindow,
        ts: Date.now(),
      };
    }
  } catch (err) {
    console.error("[AgenticTools] resolveLoadedContextWindow failed, falling back to default context window:", err);
  }
  return null;
}

// The window the loaded model runs at, before applying the effective-context cap. Prefers the REST
// API's `loaded_context_length` (what the user configured) and only falls back to the SDK path — which
// reports the model's max ceiling — when the REST value is unavailable.
export async function getReportedContextWindow(ctl?: any): Promise<number> {
  const loadedContextLength = (await fetchLoadedModelInfo()).loadedContextLength;
  if (typeof loadedContextLength === "number" && loadedContextLength > 0) {
    return loadedContextLength;
  }

  const now = Date.now();
  const resolved = await resolveLoadedContextWindow(ctl);
  if (resolved) {
    if (!cachedContextWindow || cachedContextWindow.modelKey !== resolved.modelKey || cachedContextWindow.contextWindow !== resolved.contextWindow) {
      cachedContextWindow = resolved;
    } else {
      cachedContextWindow.ts = now;
    }
    return resolved.contextWindow;
  }

  if (cachedContextWindow) {
    return cachedContextWindow.contextWindow;
  }

  return DEFAULT_CONTEXT_WINDOW;
}

export async function getContextWindow(ctl?: any): Promise<number> {
  return getReportedContextWindow(ctl);
}

/**
 * The window every threshold is computed against: the model's own, clamped by the user's
 * `tools.contextLength` setting. A configured value LARGER than the real window is worse than
 * useless — it defers every action until after the hard limit is already breached — so it is
 * clamped, never trusted upward.
 */
export async function resolveEffectiveContextWindow(ctl: any, configuredContextLength: number | null): Promise<number> {
  const modelWindow = await getContextWindow(ctl);
  return configuredContextLength && configuredContextLength > 0
    ? Math.min(configuredContextLength, modelWindow)
    : modelWindow;
}

// ---------------------------------------------------------------------------------------------
// Exact tokenization.
//
// `ctl.tokenSource()` hands back whatever the user selected in the top bar: either an `LLM` — which
// exposes applyPromptTemplate/countTokens/tokenize/getContextLength — or an `LLMGeneratorHandle`,
// which exposes none of them. So this is a capability probe, not an assumption, and the chars/4
// estimate remains the documented fallback for the generator case.

type TokenSourceCapability = { canTemplate: boolean; canCount: boolean };
const tokenSourceCapabilities = new Map<string, TokenSourceCapability>();

function tokenSourceKey(src: any): string {
  return makeModelCacheKey(src) || "unknown-token-source";
}

function probeTokenSource(src: any): TokenSourceCapability {
  const key = tokenSourceKey(src);
  const cached = tokenSourceCapabilities.get(key);
  if (cached) return cached;
  const capability: TokenSourceCapability = {
    canTemplate: typeof src?.applyPromptTemplate === "function",
    canCount: typeof src?.countTokens === "function",
  };
  tokenSourceCapabilities.set(key, capability);
  return capability;
}

/** Test seam — the capability probe is memoised per model key for the life of the process. */
export function __resetTokenSourceCapabilityCacheForTests(): void {
  tokenSourceCapabilities.clear();
}

export type PromptTokenCount = {
  tokens: number;
  /** True only when a real tokenizer produced the number. False means chars/4. */
  exact: boolean;
  /** True when the count includes the chat template's own scaffolding. */
  templated: boolean;
};

/**
 * Counts the prompt. Prefers, in order:
 *   1. the templated prompt through the model's own tokenizer (exact, includes template overhead),
 *   2. the raw text through the model's own tokenizer (exact, excludes template overhead),
 *   3. chars/4 (estimate).
 *
 * `prompt` may be a Chat/ChatLike (preferred — only that can be templated) or a plain string.
 */
export async function countPromptTokens(ctl: any, prompt: unknown): Promise<PromptTokenCount> {
  const asText = typeof prompt === "string" ? prompt : null;
  const fallback = (): PromptTokenCount => ({
    tokens: estimateTokens(asText ?? safeStringify(prompt)),
    exact: false,
    templated: false,
  });

  let src: any = null;
  try {
    src = await ctl?.tokenSource?.();
  } catch (err) {
    console.error("[AgenticTools] tokenSource() unavailable, falling back to the chars/4 estimate:", err);
  }
  if (!src) return fallback();

  const capability = probeTokenSource(src);
  try {
    if (capability.canTemplate && capability.canCount && asText === null && prompt) {
      // Hand over the raw chat data, never the Chat instance: `applyPromptTemplate` runs
      // `Chat.from()`, whose fast path is an `instanceof` check. A chat built by a different copy
      // of @lmstudio/sdk than the model handle fails that check, gets reparsed as an initializer,
      // and arrives at the template with no messages ("No user query found in messages.").
      const templated = await src.applyPromptTemplate(
        typeof (prompt as any)?.getRaw === "function" ? (prompt as any).getRaw() : prompt,
      );
      if (typeof templated === "string" && templated.length > 0) {
        return { tokens: Math.max(1, await src.countTokens(templated)), exact: true, templated: true };
      }
    }
    if (capability.canCount) {
      const text = asText ?? safeStringify(prompt);
      if (text.length > 0) {
        return { tokens: Math.max(1, await src.countTokens(text)), exact: true, templated: false };
      }
    }
  } catch (err) {
    console.error("[AgenticTools] exact token counting failed, falling back to the chars/4 estimate:", err);
  }
  return fallback();
}

function safeStringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    const asString = (value as any)?.toString?.();
    return typeof asString === "string" ? asString : JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------------------------
// Tool schemas — finding D: the largest consumer nothing was counting.
//
// vibeLM ships 37 tools, each with a `text`…`` description and a JSON-Schema parameter block, and
// every one of them is injected into the prompt on every single turn. Nothing in the old budget
// path saw a single token of it. This is also the region vibeLM controls outright: the array handed
// to LM Studio is chosen here, so measuring it is what makes pruning it meaningful.

// zod-to-json-schema is how the SDK itself renders `parametersSchema` before sending it, so using it
// measures what the host actually transmits. It reaches us as a transitive dependency of
// @lmstudio/sdk rather than a direct one, so it is required optionally: if it ever disappears, the
// structural fallback below still produces a stable, monotonic measurement.
let zodToJsonSchema: ((schema: any) => unknown) | null | undefined;
function loadZodToJsonSchema(): ((schema: any) => unknown) | null {
  if (zodToJsonSchema !== undefined) return zodToJsonSchema;
  try {
    const mod = require("zod-to-json-schema");
    const fn = mod?.zodToJsonSchema ?? mod?.default;
    zodToJsonSchema = typeof fn === "function" ? fn : null;
  } catch {
    zodToJsonSchema = null;
  }
  return zodToJsonSchema ?? null;
}

function toolParametersJson(tool: any): unknown {
  if (tool?.parametersJsonSchema) return tool.parametersJsonSchema;
  const convert = loadZodToJsonSchema();
  if (convert && tool?.parametersSchema) {
    try {
      return convert(tool.parametersSchema);
    } catch {
      /* fall through to the structural description below */
    }
  }
  // Structural fallback: the zod shape's key names and type names. Not byte-exact, but it moves
  // with the real schema — adding a parameter always raises the number.
  const shape = tool?.parametersSchema?._def?.shape?.();
  if (shape && typeof shape === "object") {
    return Object.fromEntries(Object.entries(shape).map(([key, value]) => [key, (value as any)?._def?.typeName ?? "unknown"]));
  }
  return {};
}

/** Exactly the payload shape LM Studio receives per tool, minus the implementation. */
export function serializeToolSchemas(tools: ReadonlyArray<any>): string {
  return JSON.stringify(
    tools.map((tool) => ({
      type: tool?.type ?? "function",
      name: tool?.name ?? "",
      description: tool?.description ?? "",
      parameters: toolParametersJson(tool),
    })),
  );
}

const toolSchemaTokenCache = new Map<string, number>();

/**
 * Tokens the exposed tool array costs. Memoised on the tool-name set: the array is rebuilt on every
 * turn but its contents only change when the user flips a toggle or pruning withholds something.
 */
export function measureToolSchemaTokens(tools: ReadonlyArray<any>): number {
  if (!Array.isArray(tools) || tools.length === 0) return 0;
  const key = tools.map((t) => t?.name ?? "?").join(",");
  const cached = toolSchemaTokenCache.get(key);
  if (cached !== undefined) return cached;
  const measured = estimateTokens(serializeToolSchemas(tools));
  toolSchemaTokenCache.set(key, measured);
  return measured;
}

/** Per-tool cost, used by the pruning pass to decide what a withheld tool actually buys back. */
export function measureToolSchemaTokensByName(tools: ReadonlyArray<any>): Map<string, number> {
  const byName = new Map<string, number>();
  for (const tool of tools ?? []) {
    if (!tool?.name) continue;
    byName.set(tool.name, estimateTokens(serializeToolSchemas([tool])));
  }
  return byName;
}

export function __resetToolSchemaTokenCacheForTests(): void {
  toolSchemaTokenCache.clear();
}

// ---------------------------------------------------------------------------------------------
// Calibration against ground truth.
//
// `PredictionResult.stats.promptTokensCount` is the only number in the system that includes
// EVERYTHING: history, tool schemas, chat-template scaffolding, and whatever the host injects that
// vibeLM never sees. Comparing it to what we predicted for the same turn gives a per-model
// correction ratio, which is applied to future predictions. This is the empirical answer to the gap
// that the community's context plugins document as unfixable from inside a plugin.

export type CalibrationEntry = { ratio: number; samples: number; updatedAt: string };
type CalibrationTable = Record<string, CalibrationEntry>;

// New samples are weighted this much against the running ratio. Low enough that one anomalous turn
// (a huge attachment, a cancelled prediction) cannot swing the budget.
const CALIBRATION_WEIGHT = 0.3;
// A correction outside this range is far likelier to be a measurement artifact — a prediction that
// never processed the full prompt, or a predicted count of ~0 — than a real template overhead.
const CALIBRATION_MIN_RATIO = 0.5;
const CALIBRATION_MAX_RATIO = 3;
const CALIBRATION_MIN_PREDICTED = 64;

let cachedCalibration: CalibrationTable | null = null;

function readRuntimeStateRaw(): Record<string, unknown> {
  try {
    if (!existsSync(RUNTIME_STATE_PATH)) return {};
    const parsed = JSON.parse(readFileSync(RUNTIME_STATE_PATH, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function readTokenCalibration(): CalibrationTable {
  if (cachedCalibration) return cachedCalibration;
  const raw = readRuntimeStateRaw().tokenCalibration;
  const table: CalibrationTable = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw as Record<string, any>)) {
      if (typeof value?.ratio === "number" && Number.isFinite(value.ratio) && value.ratio > 0) {
        table[key] = {
          ratio: clampRatio(value.ratio),
          samples: Number.isFinite(value.samples) ? Math.max(0, Math.floor(value.samples)) : 1,
          updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : new Date(0).toISOString(),
        };
      }
    }
  }
  cachedCalibration = table;
  return table;
}

function clampRatio(ratio: number): number {
  return Math.min(CALIBRATION_MAX_RATIO, Math.max(CALIBRATION_MIN_RATIO, ratio));
}

/**
 * Merges the calibration table back into runtime-state.json without disturbing the session state
 * that also lives there — writeRuntimeStateSync in toolsProvider.ts preserves this key in return.
 */
function persistCalibration(table: CalibrationTable): void {
  try {
    const dir = dirname(RUNTIME_STATE_PATH);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const raw = readRuntimeStateRaw();
    writeFileSync(RUNTIME_STATE_PATH, JSON.stringify({ ...raw, tokenCalibration: table }, null, 2), "utf-8");
  } catch (err) {
    console.error("[AgenticTools] persisting the token calibration failed; estimates stay uncalibrated:", err);
  }
}

export function calibrationRatioFor(modelKey: string): number {
  const entry = readTokenCalibration()[modelKey || "default"];
  return entry ? entry.ratio : 1;
}

/** Applies the learned correction. Returns `predicted` unchanged when nothing has been learned. */
export function applyCalibration(modelKey: string, predictedTokens: number): number {
  return Math.max(1, Math.round(predictedTokens * calibrationRatioFor(modelKey)));
}

/**
 * Records one (predicted, measured) observation for a model. Called from the `onPredictionCompleted`
 * hook on vibeLM's own `.act` calls — the only place a real prompt-token count is observable.
 */
export function calibrateAgainstMeasuredPrompt(modelKey: string, predictedTokens: number, measuredTokens: number): CalibrationEntry | null {
  if (!Number.isFinite(predictedTokens) || predictedTokens < CALIBRATION_MIN_PREDICTED) return null;
  if (!Number.isFinite(measuredTokens) || measuredTokens <= 0) return null;

  const observed = measuredTokens / predictedTokens;
  if (observed < CALIBRATION_MIN_RATIO || observed > CALIBRATION_MAX_RATIO) return null;

  const key = modelKey || "default";
  const table = { ...readTokenCalibration() };
  const previous = table[key];
  const ratio = clampRatio(previous ? previous.ratio * (1 - CALIBRATION_WEIGHT) + observed * CALIBRATION_WEIGHT : observed);
  const entry: CalibrationEntry = {
    ratio,
    samples: (previous?.samples ?? 0) + 1,
    updatedAt: new Date().toISOString(),
  };
  table[key] = entry;
  cachedCalibration = table;
  persistCalibration(table);
  return entry;
}

export function __resetCalibrationCacheForTests(): void {
  cachedCalibration = null;
}

// ---------------------------------------------------------------------------------------------
// The last real measurement of the prompt.
//
// shouldAutoCompactSession used to size the session's own JSONL journal, which is a proxy for the
// wrong quantity: the journal is vibeLM's record of what happened, not the prompt LM Studio is
// about to process. The preprocessor and the prediction-completed hook both see the real thing, so
// they publish it here and the compaction decision reads it, falling back to the journal estimate
// only when no measurement has been taken yet.

let lastPromptMeasurement: { sessionId: string; tokens: number; exact: boolean; ts: number } | null = null;
// After this long the measurement describes a conversation that has moved on, and re-estimating
// beats acting on it.
const PROMPT_MEASUREMENT_TTL_MS = 10 * 60_000;

export function recordPromptMeasurement(sessionId: string, tokens: number, exact: boolean): void {
  if (!Number.isFinite(tokens) || tokens <= 0) return;
  lastPromptMeasurement = { sessionId, tokens: Math.floor(tokens), exact, ts: Date.now() };
}

/**
 * The last measurement taken for THIS session. Session-scoped deliberately: the measurement is
 * module state, and a number carried over from a previous conversation would fire compaction on the
 * first tool call of a brand-new one, before that chat has any history to compact.
 */
export function getLastPromptMeasurement(sessionId: string): { tokens: number; exact: boolean } | null {
  if (!lastPromptMeasurement || lastPromptMeasurement.sessionId !== sessionId) return null;
  if (Date.now() - lastPromptMeasurement.ts > PROMPT_MEASUREMENT_TTL_MS) return null;
  return { tokens: lastPromptMeasurement.tokens, exact: lastPromptMeasurement.exact };
}

export function __resetPromptMeasurementForTests(): void {
  lastPromptMeasurement = null;
}
