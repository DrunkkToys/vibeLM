// Where vibeLM keeps its persistent data, and how it reads/writes its own config.json.
//
// Extracted from toolsProvider.ts so the context-budget core (and, under Stage 2, the context
// governor) can reach the same paths without importing the 3.7k-line tools module — which would be
// a cycle, since that module imports the budget core back.
//
// Persistent runtime data lives under extensions/data, NOT extensions/plugins — `lms dev --install`
// wipes the plugin install directory on every deploy, which would otherwise destroy this data.
// VIBE_LM_DATA_DIR lets tests point this at an isolated directory instead of the real user install.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { resolve, dirname } from "path";
import { homedir } from "os";

export const DATA_DIR = process.env.VIBE_LM_DATA_DIR || resolve(homedir(), ".lmstudio", "extensions", "data", "drunkktoys", "vibe-lm");
export const CONFIG_PATH = resolve(DATA_DIR, "config.json");
export const RUNTIME_STATE_PATH = resolve(DATA_DIR, "runtime-state.json");
export const JSONL_CACHE_PATH = resolve(DATA_DIR, "session-log.jsonl");

export type VibeConfig = {
  workspacePath: string;
  preferredModel?: string;
  searchEndpoint?: string;
  vibeBridgePrompt?: string;
  vibeBridgeInterval?: number;
  vibeBridgeMaxDuration?: number;
  /**
   * Stage 2 gate for the prediction-loop context governor. Deliberately lives here rather than in
   * plugin settings: the switch has to be readable at plugin registration time, and
   * `getPluginConfig` only exists on the per-request ProcessingController, which does not exist
   * yet when `main()` runs. Restart-to-apply.
   */
  contextGovernor?: boolean;
};

export function defaultConfig(): VibeConfig {
  return { workspacePath: homedir() };
}

export function readConfigSync(): VibeConfig {
  try {
    const raw = existsSync(CONFIG_PATH) ? JSON.parse(readFileSync(CONFIG_PATH, "utf-8")) : {};
    if (raw && typeof raw === "object" && !Array.isArray(raw) && "enabledTools" in raw) {
      const { enabledTools, ...cleaned } = raw as Record<string, unknown>;
      writeConfigSync(cleaned);
      return { ...defaultConfig(), ...cleaned };
    }
    return { ...defaultConfig(), ...raw };
  } catch { return defaultConfig(); }
}

export function writeConfigSync(config: Record<string, unknown>): void {
  const dir = dirname(CONFIG_PATH);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), "utf-8");
}
