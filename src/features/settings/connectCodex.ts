import { discoverCodexModels } from "@/commands/codexCli";
import { useCodexCliStore } from "@/stores/codexCliStore";

export async function connectCodex(path: string) {
  const executable = path.trim() || "codex";
  const models = await discoverCodexModels(executable);
  useCodexCliStore.getState().connect(executable, models);
}
