import i18n from "@/i18n";

const TEXT_TIMEOUT_MS = 15 * 60 * 1000;

/** Browser fallback keeps its deadline active through body consumption too.
 * Desktop text chat uses the native SSE transport instead of browser CORS.
 */
export async function browserTextChat(url: string, apiKey: string, body: unknown, externalSignal?: AbortSignal): Promise<string> {
  const controller = new AbortController();
  const abortFromExternal = () => controller.abort();
  if (externalSignal?.aborted) controller.abort();
  else externalSignal?.addEventListener("abort", abortFromExternal, { once: true });
  const timer = setTimeout(() => controller.abort(), TEXT_TIMEOUT_MS);
  let requestId = "-";
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    requestId = response.headers.get("x-request-id") ?? "-";
    // This compatibility path requests ordinary JSON, without requiring stream support.
    const raw = await response.text();
    let payload: {
      error?: { message?: string } | string;
      choices?: { finish_reason?: string; message?: { content?: unknown }; text?: unknown }[];
    };
    try { payload = JSON.parse(raw); } catch { throw new Error(i18n.t("textNodeEdit.aiInvalidResult")); }
    if (!payload || !response.ok || payload.error) {
      const error = typeof payload?.error === "string" ? payload.error : payload?.error?.message;
      throw new Error(`HTTP ${response.status}: ${error || response.statusText || i18n.t("textNodeEdit.aiInvalidResult")}`);
    }
    const choice = payload.choices?.[0];
    if (choice?.finish_reason && choice.finish_reason !== "stop") {
      throw new Error(`${i18n.t("textNodeEdit.aiIncompleteOutput")} (finish_reason=${choice.finish_reason})`);
    }
    const value = choice?.message?.content ?? choice?.text;
    const content = typeof value === "string" ? value : Array.isArray(value)
      ? value.map((part: unknown) => typeof part === "string" ? part
        : part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : "").join("") : "";
    if (!content.trim()) throw new Error(i18n.t("textNodeEdit.aiEmptyResult"));
    return content;
  } catch (error) {
    const message = controller.signal.aborted ? i18n.t("textNodeEdit.aiRequestTimeout")
      : error instanceof Error ? error.message : String(error);
    throw new Error(`${message}；request_id=${requestId}`);
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", abortFromExternal);
  }
}
