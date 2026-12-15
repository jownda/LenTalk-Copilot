import { isTauri } from "@tauri-apps/api/core";

import {
  applyJimengCanvasCliUpdate,
  checkJimengCanvasCliUpdate,
  type JimengCanvasUpdateStatus,
} from "@/commands/jimengCanvasCli";
import { useJimengCanvasCliStore } from "@/stores/jimengCanvasCliStore";

/**
 * 即梦画布 CLI 的自动更新入口 —— 启动时静默跑一次，设置页也能手动触发。
 *
 * 为什么必须自动：这个 CLI 的小版本会**改命令名和必填参数**（1.5.0：`model list` →
 * `model ls`、`--voice-id` 变必填）。不跟版的症状是「模型列表突然空了、音色选不了」，
 * 用户不会想到是本地 CLI 太旧，也几乎不会自己换 exe。
 *
 * 失败一律静默：更新是锦上添花，不该在启动时弹一个红色错误框挡住主流程。
 * 设置页里有手动入口（能看到失败原因）。
 */
export async function runJimengCanvasAutoUpdate(options: { manual?: boolean } = {}): Promise<
  JimengCanvasUpdateStatus | null
> {
  if (!isTauri()) return null;
  const { executable, autoUpdate } = useJimengCanvasCliStore.getState();
  if (!options.manual && !autoUpdate) return null;
  if (!executable.trim()) return null;

  try {
    // 手动检查时强制问服务端；启动检查走后端 6 小时节流，不会每次开 App 都打网络。
    const status = await checkJimengCanvasCliUpdate(executable, Boolean(options.manual));
    if (!status.updateAvailable) return status;
    return await applyJimengCanvasCliUpdate(executable);
  } catch {
    return null;
  }
}
