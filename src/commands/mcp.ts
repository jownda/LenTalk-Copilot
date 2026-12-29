import { invoke, isTauri } from "@tauri-apps/api/core";

export interface McpServerInfo {
  enabled: boolean;
  port: number;
  version: string;
  url: string;
  urlWithToken: string;
  token: string;
  exePath: string;
  stdioJson: string;
  codexToml: string;
  discoveryPath: string;
  tools: string[];
}

export async function getMcpServerInfo(): Promise<McpServerInfo | null> {
  if (!isTauri()) return null;
  return invoke<McpServerInfo>("mcp_server_info");
}

export interface McpToolResponsePayload {
  requestId: string;
  ok: boolean;
  message: string;
  data?: unknown;
}

export async function sendMcpToolResponse(payload: McpToolResponsePayload): Promise<void> {
  await invoke("mcp_tool_response", {
    requestId: payload.requestId,
    ok: payload.ok,
    message: payload.message,
    data: payload.data ?? null,
  });
}