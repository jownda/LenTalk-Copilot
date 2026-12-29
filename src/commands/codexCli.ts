import { invoke, isTauri } from "@tauri-apps/api/core";
import i18n from "@/i18n";
import { useCodexCliStore } from "@/stores/codexCliStore";
import type { ChatCompletionMessage, GenerateRequest } from "./ai";

type Part = { type: "text"; text: string } | { type: "image"; url: string };

function failure(reason: unknown) {
  const message = reason instanceof Error ? reason.message : String(reason);
  const [code, detail] = message.split("|", 2);
  const key = `settings.codex.errors.${code}`;
  return new Error(i18n.exists(key) ? [i18n.t(key), detail].filter(Boolean).join(" ") : message);
}

async function call<T>(command: string, args: Record<string, unknown>) {
  if (!isTauri()) throw failure("desktop");
  try {
    return await invoke<T>(command, args);
  } catch (reason) {
    throw failure(reason);
  }
}

export const discoverCodexModels = (executable: string) =>
  call<string[]>("codex_cli_models", { executable });

function run(input: Part[], image: boolean, model?: string, effort?: string) {
  const { executable, models } = useCodexCliStore.getState();
  if (!models.length) throw failure("disabled");
  return call<string>("codex_cli_run", {
    request: { executable, input, image, model: model || null, effort: effort || null },
  });
}

export async function codexChat(model: string, messages: ChatCompletionMessage[], effort?: string) {
  const input: Part[] = [];
  for (const { role, content } of messages) {
    if (typeof content === "string") {
      input.push({ type: "text", text: `\n[${role}]\n${content}\n` });
      continue;
    }
    input.push({ type: "text", text: `\n[${role}]\n` });
    for (const part of content) {
      if (part.type === "image_url") input.push({ type: "image", url: part.image_url.url });
      else if (part.type === "text") input.push(part);
      else throw failure("audio");
    }
  }
  return run(input, false, model, effort);
}

export async function codexImage(request: GenerateRequest) {
  if ((request.image_count ?? 1) > 1) throw failure("count");
  const text = [
    request.prompt,
    request.aspect_ratio && `Aspect ratio: ${request.aspect_ratio}`,
    request.negative_prompt && `Avoid: ${request.negative_prompt}`,
  ].filter(Boolean).join("\n");
  return run([
    { type: "text", text },
    ...(request.reference_images ?? []).map((url) => ({ type: "image" as const, url })),
  ], true);
}
