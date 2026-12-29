import { useCallback, useEffect, useState } from "react";

import { queryJimengNovelCliStatus, type JimengNovelCliStatus } from "@/commands/jimengNovelCli";
import { useJimengNovelCliStore } from "@/stores/jimengNovelCliStore";

export function useJimengNovelCliStatus() {
  const executable = useJimengNovelCliStore((state) => state.executable);
  const [status, setStatus] = useState<JimengNovelCliStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await queryJimengNovelCliStatus(executable);
      setStatus(next);
      return next;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message);
      return null;
    } finally {
      setLoading(false);
    }
  }, [executable]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { status, loading, error, refresh, executable };
}