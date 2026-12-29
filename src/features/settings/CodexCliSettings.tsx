import { useState } from "react";
import { useTranslation } from "react-i18next";
import { UiButton, UiInput } from "@/components/ui";
import { useCodexCliStore } from "@/stores/codexCliStore";
import { connectCodex } from "./connectCodex";

export function CodexCliSettings() {
  const { t } = useTranslation();
  const { executable, models, disconnect } = useCodexCliStore();
  const [path, setPath] = useState(executable);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const connected = models.length > 0;

  async function check() {
    setError("");
    setBusy(true);
    try {
      await connectCodex(path);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 rounded-lg border border-border-dark bg-bg-dark/60 p-4">
      <div>
        <h3 className="text-sm font-medium text-text-dark">{t("settings.codex.title")}</h3>
        <p className="mt-1 text-xs text-text-muted">{t("settings.codex.desc")}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <UiInput value={path} className="min-w-40 flex-1" disabled={busy}
          aria-label={t("settings.codex.path")} placeholder="codex"
          onChange={(event) => setPath(event.target.value)} />
        <UiButton size="sm" disabled={busy} onClick={() => void check()}>
          {t(busy ? "settings.codex.checking" : connected ? "settings.codex.refresh" : "settings.codex.connect")}
        </UiButton>
        {connected && (
          <UiButton size="sm" disabled={busy} onClick={() => { disconnect(); setError(""); }}>
            {t("settings.codex.disconnect")}
          </UiButton>
        )}
      </div>
      <p role="status" className="break-words text-xs text-text-muted">
        {error || (connected ? t("settings.codex.ready", { count: models.length }) : t("settings.codex.hint"))}
      </p>
    </div>
  );
}
