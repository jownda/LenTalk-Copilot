import { useMemo } from "react";
import { useSettingsStore, type CustomApiProvider } from "@/stores/settingsStore";
import { useCodexCliStore, useCodexModels } from "@/stores/codexCliStore";
import { CODEX_CHAT, CODEX_PROVIDER } from "../models/codex";

export type ChatProvider = Pick<CustomApiProvider, "id" | "name" | "baseUrl" | "apiKey" | "chatModels">;

function providers(apis: ChatProvider[], models: string[]): ChatProvider[] {
  if (!models.length) return apis;
  return [...apis, { ...CODEX_PROVIDER, baseUrl: CODEX_CHAT, apiKey: "", chatModels: models }];
}

export function useChatProviders() {
  const apis = useSettingsStore((s) => s.customApis);
  const models = useCodexModels();
  return useMemo(() => providers(apis, models), [apis, models]);
}

export function getChatProviders() {
  return providers(useSettingsStore.getState().customApis, useCodexCliStore.getState().models);
}

export function hasChatAccess(provider?: ChatProvider): provider is ChatProvider {
  return !!provider && (provider.id === CODEX_PROVIDER.id || !!provider.apiKey?.trim());
}
