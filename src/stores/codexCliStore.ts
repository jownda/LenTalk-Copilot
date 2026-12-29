import { create } from "zustand";
import { persist } from "zustand/middleware";

interface CodexConnection {
  executable: string;
  models: string[];
  connect: (executable: string, models: string[]) => void;
  disconnect: () => void;
}

// Only local preferences and public model IDs. Auth remains with the CLI.
export const useCodexCliStore = create<CodexConnection>()(
  persist(
    (set) => ({
      executable: "codex",
      models: [],
      connect: (executable, models) => set({ executable, models }),
      disconnect: () => set({ models: [] }),
    }),
    { name: "lentalk-codex-cli" },
  ),
);

export const useCodexModels = () => useCodexCliStore((s) => s.models);
