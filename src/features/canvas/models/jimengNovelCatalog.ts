import { create } from "zustand";

import {
  fetchJimengNovelModelCatalog,
  type JimengNovelModelCatalog,
} from "@/commands/jimengNovelCli";
import { useJimengNovelCliStore } from "@/stores/jimengNovelCliStore";

/**
 * 即梦短剧 CLI 模型目录的运行时缓存。
 *
 * 与即梦画布目录分开：两者来自不同 CLI、不同模型 key。`registry.ts` 每次
 * `listImageModels()` / `listVideoModels()` / `listAudioModels()` 时直接读 `getState()`，
 * 组件通过 `useJimengNovelCatalogRevision()` 订阅刷新。
 */
interface JimengNovelCatalogState {
  catalog: JimengNovelModelCatalog | null;
  loading: boolean;
  error: string | null;
  revision: number;
}

export const useJimengNovelCatalogStore = create<JimengNovelCatalogState>(() => ({
  catalog: null,
  loading: false,
  error: null,
  revision: 0,
}));

export function getJimengNovelCatalog(): JimengNovelModelCatalog | null {
  return useJimengNovelCatalogStore.getState().catalog;
}

export function useJimengNovelCatalogRevision(): number {
  return useJimengNovelCatalogStore((state) => state.revision);
}

let inFlight: Promise<void> | null = null;

async function loadCatalog(forceRefresh: boolean): Promise<void> {
  const executable = useJimengNovelCliStore.getState().executable.trim();
  if (!executable) return;
  useJimengNovelCatalogStore.setState({ loading: true });
  try {
    const catalog = await fetchJimengNovelModelCatalog(executable, forceRefresh);
    useJimengNovelCatalogStore.setState((state) => ({
      catalog,
      loading: false,
      error: null,
      revision: state.revision + 1,
    }));
  } catch (error) {
    // 未登录/未安装时同步失败是常态：registry 会退回内置兜底模型，这里只把原因留给设置页。
    useJimengNovelCatalogStore.setState({
      loading: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** 启动时调用一次（幂等）。后端带 24h 缓存，新鲜时不会真的起 CLI。 */
export function bootstrapJimengNovelCatalog(): Promise<void> {
  if (inFlight) return inFlight;
  const run = loadCatalog(false).finally(() => {
    inFlight = null;
  });
  inFlight = run;
  return run;
}

/** 设置页「刷新模型列表」：强制绕过缓存。 */
export async function refreshJimengNovelCatalog(): Promise<void> {
  await loadCatalog(true);
}

/** 测试用：直接注入目录，跳过 IPC。 */
export function __setJimengNovelCatalogForTest(
  catalog: JimengNovelModelCatalog | null,
): void {
  useJimengNovelCatalogStore.setState((state) => ({
    catalog,
    revision: state.revision + 1,
  }));
}