import { create } from "zustand";
import { persist } from "zustand/middleware";

/**
 * 即梦短剧 CLI（`jimeng-novel`）的本机设置。
 *
 * 凭据由 CLI 自己的登录态维护，不进这个 store；这里只记可执行命令。
 * 与即梦画布 CLI 一样，默认按裸命令名填写，后端会优先扫描官方 releases 目录定位 exe。
 */
export const useJimengNovelCliStore = create<{
  executable: string;
  setExecutable: (executable: string) => void;
}>()(
  persist(
    (set) => ({
      executable: "jimeng-novel",
      setExecutable: (executable) => set({ executable: executable.trim() || "jimeng-novel" }),
    }),
    {
      name: "lentalk-jimeng-novel-cli",
      partialize: ({ executable }) => ({ executable }),
    },
  ),
);