import { useEffect, useState } from "react";

import { listJimengCanvasVoices, type JimengVoice } from "@/commands/jimengCanvasCli";
import { listJimengNovelVoices } from "@/commands/jimengNovelCli";
import { JIMENG_NOVEL_CLI_PROVIDER_ID } from "@/features/canvas/models";
import { useJimengCanvasCliStore } from "@/stores/jimengCanvasCliStore";
import { useJimengNovelCliStore } from "@/stores/jimengNovelCliStore";

/**
 * 音色名册的进程内缓存。
 *
 * `voice list` 免费只读，但一次要打一两秒网络；节点会随画布交互频繁重渲染，
 * 每次进面板都重拉会让音色下拉一直在转圈。
 *
 * 不落库：名册服务端会调，存下来容易变成「一条点了没反应的音色」。
 */
const voiceCache = new Map<string, JimengVoice[]>();
const voiceInFlight = new Map<string, Promise<JimengVoice[]>>();

function loadVoices(
  providerId: string,
  executable: string,
  model: string,
): Promise<JimengVoice[]> {
  const cacheKey = `${providerId}:${model}`;
  const cached = voiceCache.get(cacheKey);
  if (cached) return Promise.resolve(cached);
  const running = voiceInFlight.get(cacheKey);
  if (running) return running;
  const task = (
    providerId === JIMENG_NOVEL_CLI_PROVIDER_ID
      ? listJimengNovelVoices(executable)
      : listJimengCanvasVoices(executable, model).then((catalog) => catalog.items)
  )
    .then((items) => {
      voiceCache.set(cacheKey, items);
      return items;
    })
    .finally(() => {
      voiceInFlight.delete(cacheKey);
    });
  voiceInFlight.set(cacheKey, task);
  return task;
}

/**
 * 按需拉某个即梦 TTS 模型的音色名册。
 *
 * `enabled=false` 时完全不发请求 —— 全能配音这类不需要音色的场景，
 * 不该为了一个用不上的下拉去打一次网络。
 */
export function useJimengVoices(model: string, enabled: boolean, providerId?: string) {
  const canvasExecutable = useJimengCanvasCliStore((state) => state.executable);
  const novelExecutable = useJimengNovelCliStore((state) => state.executable);
  const resolvedProvider = providerId || "jimeng-canvas";
  const executable =
    resolvedProvider === JIMENG_NOVEL_CLI_PROVIDER_ID ? novelExecutable : canvasExecutable;
  const cacheKey = `${resolvedProvider}:${model}`;
  const [voices, setVoices] = useState<JimengVoice[]>(() => voiceCache.get(cacheKey) ?? []);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled || !model || !executable.trim()) return;
    const cached = voiceCache.get(cacheKey);
    if (cached) {
      setVoices(cached);
      return;
    }
    let canceled = false;
    setLoading(true);
    setError(null);
    loadVoices(resolvedProvider, executable.trim(), model)
      .then((items) => {
        if (!canceled) setVoices(items);
      })
      .catch((cause: unknown) => {
        if (!canceled) setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!canceled) setLoading(false);
      });
    return () => {
      canceled = true;
    };
  }, [cacheKey, enabled, executable, model, resolvedProvider]);

  return { voices, loading, error };
}
