import { isRunningHubBaseUrl } from "@/commands/runningHubProtocol";

/** 工程中的渠道 ID 可能来自另一台电脑；优先沿用本机存在的选择，再找已授权渠道。 */
export function resolveRunningHubAppProvider<T extends { id: string; baseUrl: string }>(
  providers: T[],
  apiKeys: Record<string, string>,
  storedProviderId: string,
): T | undefined {
  const candidates = providers.filter((provider) => isRunningHubBaseUrl(provider.baseUrl));
  return candidates.find((provider) => provider.id === storedProviderId)
    ?? candidates.find((provider) => (apiKeys[`custom:${provider.id}`] ?? "").trim())
    ?? candidates[0];
}
