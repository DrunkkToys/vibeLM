import { createConfigSchematics } from "@lmstudio/sdk";
import { TOOL_TOGGLES } from "./toolSettings";
import {
  DEFAULT_COMPACTION_FLOOR,
  DEFAULT_COMPACTION_THRESHOLD,
  DEFAULT_RESERVED_OUTPUT_TOKENS,
  DEFAULT_TOOL_SCHEMA_BUDGET,
} from "./contextBudget";

// Single source of truth for vibe_bridge defaults — read by toolsProvider.ts's fallback chain
// instead of duplicating these values in a second place.
export const DEFAULT_VIBE_BRIDGE_PROMPT = "Check progress to reach your goal, if you are failing adjust trajectory.";
export const DEFAULT_VIBE_BRIDGE_INTERVAL = 600;
export const DEFAULT_VIBE_BRIDGE_MAX_DURATION = 21600;

export const configSchematics = createConfigSchematics()
  .scope("tools", (builder) => {
    let scoped = builder
      .field(
        "maxOrchestratorTurns",
        "numeric",
        {
          displayName: "Max Orchestrator Turns",
          subtitle: "Hard cap on how many tool turns the agent can use before it must stop and respond. Set to 0 to disable the hard cap.",
          int: true,
          min: 0,
          max: 100,
          slider: { min: 0, max: 100, step: 1 },
        },
        50,
      )
      .field(
        "contextLength",
        "numeric",
        {
          displayName: "Context Length (tokens)",
          subtitle: "Token budget used to decide when the session is running out of room. As it fills, the agent is told to call compact_context to summarize and shed history before the model hard-fails. Clamped to the loaded model's actual context length, so setting it higher than the model supports has no effect. Set to 0 to use the model's own context length.",
          int: true,
          min: 0,
          max: 262144,
          slider: { min: 0, max: 262144, step: 1024 },
        },
        0,
      )
      .field(
        "reservedOutputTokens",
        "numeric",
        {
          displayName: "Reserved Output Tokens",
          subtitle: "Tokens held back from the context budget for the model's own answer. The budget is window minus this, minus the tool definitions, minus a small safety margin — so raising it makes vibeLM compact earlier and leaves more room to reply.",
          int: true,
          min: 0,
          max: 32768,
          slider: { min: 0, max: 32768, step: 128 },
        },
        DEFAULT_RESERVED_OUTPUT_TOKENS,
      )
      .field(
        "toolSchemaBudget",
        "numeric",
        {
          displayName: "Tool Definition Budget (tokens)",
          subtitle: "Cap on how many tokens the enabled tools' definitions may occupy in the prompt. Tool schemas are sent on every single turn and are usually the largest fixed cost in a small window. When the enabled set exceeds this, vibeLM withholds the least relevant tools for that turn (never one the model just used) and says so in the log. Set to 0 for no cap.",
          int: true,
          min: 0,
          max: 32768,
          slider: { min: 0, max: 32768, step: 256 },
        },
        DEFAULT_TOOL_SCHEMA_BUDGET,
      )
      .field(
        "compactionThreshold",
        "numeric",
        {
          displayName: "Compact At (% of budget)",
          subtitle: "How full the usable prompt budget gets before the agent is told to compact. Lower compacts sooner and keeps more headroom; higher uses more of the window before acting.",
          int: true,
          min: 20,
          max: 95,
          slider: { min: 20, max: 95, step: 5 },
        },
        Math.round(DEFAULT_COMPACTION_THRESHOLD * 100),
      )
      .field(
        "compactionFloor",
        "numeric",
        {
          displayName: "Compact Down To (% of budget)",
          subtitle: "The target compaction aims for, which is what stops it retriggering on the very next turn. Always kept at least 5 points below Compact At.",
          int: true,
          min: 10,
          max: 90,
          slider: { min: 10, max: 90, step: 5 },
        },
        Math.round(DEFAULT_COMPACTION_FLOOR * 100),
      )
      .field(
        "reasoningEffort",
        "select",
        {
          displayName: "Reasoning Effort",
          subtitle: "Calibrates how much the model 'thinks' before answering. Mapped per model family: gpt-oss uses its native Harmony 'Reasoning: low/medium/high' tiers (deterministic); Qwen uses /no_think and /think soft switches; other models get an equivalent natural-language directive. 'off' keeps sessions leanest and avoids reasoning-loop hangs.",
          options: [
            { value: "off", displayName: "Off — answer directly" },
            { value: "low", displayName: "Low — brief reasoning" },
            { value: "medium", displayName: "Medium — moderate reasoning" },
            { value: "high", displayName: "High — full reasoning" },
          ],
        },
        "off",
      )
      .field(
        "maxThinkingSteps",
        "numeric",
        {
          displayName: "Max Thinking Steps",
          subtitle: "Caps the number of prediction rounds an unattended vibe_bridge tick may take, so a model stuck reasoning without calling a tool (looping on 'Wait... Actually...') can't run unbounded — it is canceled and counted as a failed tick instead. Lower this to fail fast; raise it to allow more multi-step work per tick.",
          int: true,
          min: 1,
          max: 50,
          slider: { min: 1, max: 50, step: 1 },
        },
        8,
      )
      .field(
        "vibe_bridge_prompt",
        "string",
        {
          displayName: "Vibe Bridge: Default Prompt",
          subtitle: "The prompt injected on each keep-alive cycle. Override per-call with the prompt parameter.",
          isParagraph: true,
          placeholder: DEFAULT_VIBE_BRIDGE_PROMPT,
        },
        DEFAULT_VIBE_BRIDGE_PROMPT,
      )
      .field(
        "vibe_bridge_interval",
        "numeric",
        {
          displayName: "Vibe Bridge: Interval (seconds)",
          subtitle: "Seconds between keep-alive injections. E.g. 600 = every 10 minutes.",
          int: true,
          min: 5,
          max: 3600,
          slider: { min: 5, max: 3600, step: 5 },
        },
        DEFAULT_VIBE_BRIDGE_INTERVAL,
      )
      .field(
        "vibe_bridge_maxDuration",
        "numeric",
        {
          displayName: "Vibe Bridge: Max Duration (seconds)",
          subtitle: "Maximum total runtime before auto-stop. E.g. 21600 = 6 hours. Set 0 for unlimited.",
          int: true,
          min: 0,
          max: 86400,
          slider: { min: 0, max: 86400, step: 600 },
        },
        DEFAULT_VIBE_BRIDGE_MAX_DURATION,
      );

    for (const tool of TOOL_TOGGLES) {
      scoped = scoped.field(
        tool.name,
        "boolean",
        {
          displayName: tool.displayName,
          subtitle: tool.subtitle,
        },
        tool.defaultEnabled,
      );
    }

    return scoped;
  })
  .build();
