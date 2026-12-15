import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, ClipboardPaste, LoaderCircle, Sparkles } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  buildAppFromCurl,
  parseRunningHubAppCurl,
  type ParsedAppInput,
  type ParsedRunningHubApp,
} from "@/features/canvas/apps/runningHubAppCurlParser";
import { fetchRunningHubAppMeta } from "@/features/canvas/apps/runningHubAppMeta";
import { useSettingsStore } from "@/stores/settingsStore";

/** 控件类型的中文名 —— 只是给「解析预览」看的，不参与提交。 */
const KIND_LABEL: Record<ParsedAppInput["kind"], string> = {
  image: "图片",
  video: "视频",
  audio: "音频",
  text: "单行文本",
  textarea: "多行文本",
  number: "数值",
  select: "选项",
};

/**
 * 「导入 AI 应用」面板。
 *
 * 用户把平台「API 调用」里的 curl 粘进来，这里做三件事：
 *   1. 解析出 `nodeId + fieldName`，并按示例值推断该用哪种控件；
 *   2. 去详情页取标题与封面（取不到就留占位，不阻断）；
 *   3. 存进本机设置，之后它就和内置应用一样出现在图库里。
 *
 * 之所以让用户粘 curl 而不是填表单：平台没有公开 schema 接口，而 curl 里本来
 * 就带着全部信息（字段名、示例值、枚举选项、作者写的中文说明）。
 */
export function RunningHubAppImportPanel({
  open,
  onClose,
  onImported,
}: {
  open: boolean;
  onClose: () => void;
  onImported: (appId: string) => void;
}) {
  const { t } = useTranslation();
  const upsertCustomRhApp = useSettingsStore((state) => state.upsertCustomRhApp);

  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<ParsedRunningHubApp | null>(null);
  const [title, setTitle] = useState("");
  const [cover, setCover] = useState("");
  const taRef = useRef<HTMLTextAreaElement>(null);

  // 每次打开都从空白开始：上次的 curl 留在框里会让人以为已经导入过。
  useEffect(() => {
    if (!open) return;
    setText("");
    setError(null);
    setDraft(null);
    setTitle("");
    setCover("");
    const timer = window.setTimeout(() => taRef.current?.focus(), 80);
    return () => window.clearTimeout(timer);
  }, [open]);

  const handleParse = useCallback(async () => {
    setError(null);
    setBusy(true);
    setDraft(null);
    try {
      const parsed = parseRunningHubAppCurl(text);
      setDraft(parsed);
      setTitle("");
      setCover("");
      // 元信息抓取失败不算错：没有标题就用 ID，没有封面就用渐变。
      const meta = await fetchRunningHubAppMeta(parsed.appId).catch(
        (): { title?: string; cover?: string } => ({}),
      );
      setTitle(meta.title ?? "");
      setCover(meta.cover ?? "");
    } catch (parseError) {
      setError(parseError instanceof Error ? parseError.message : String(parseError));
    } finally {
      setBusy(false);
    }
  }, [text]);

  const handleImport = useCallback(() => {
    if (!draft) return;
    upsertCustomRhApp(buildAppFromCurl(draft, { title, cover }));
    onImported(draft.appId);
    onClose();
  }, [cover, draft, onClose, onImported, title, upsertCustomRhApp]);

  if (!open) return null;

  return (
    <div className="absolute inset-0 z-50 flex flex-col gap-2 rounded-xl border border-accent/40 bg-surface-dark p-3 shadow-2xl">
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          className="nodrag flex h-6 w-6 items-center justify-center rounded border border-border-dark text-text-muted transition-colors hover:border-accent/60 hover:text-text-dark"
          title={t("node.aiApps.importBack")}
          aria-label={t("node.aiApps.importBack")}
          onClick={onClose}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <ArrowLeft className="h-3.5 w-3.5" />
        </button>
        <span className="text-xs font-medium text-text-dark">{t("node.aiApps.importTitle")}</span>
      </div>

      <p className="shrink-0 text-[10px] leading-4 text-text-muted/85">
        {t("node.aiApps.importHint")}
      </p>

      <textarea
        ref={taRef}
        className="nodrag nowheel ui-scrollbar min-h-[72px] w-full flex-1 resize-none rounded-md border border-border-dark bg-bg-dark/60 p-2 font-mono text-[10px] leading-4 text-text-dark outline-none placeholder:text-text-muted/70 focus:border-accent/60"
        value={text}
        spellCheck={false}
        placeholder={t("node.aiApps.importPlaceholder")}
        onChange={(event) => setText(event.target.value)}
        onMouseDown={(event) => event.stopPropagation()}
      />

      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          className="nodrag flex h-7 items-center gap-1 rounded border border-border-dark px-2 text-[11px] text-text-dark transition-colors hover:border-accent/60 disabled:opacity-45"
          disabled={busy || !text.trim()}
          onClick={(event) => {
            event.stopPropagation();
            void handleParse();
          }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          {busy ? <LoaderCircle className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
          {t("node.aiApps.importParse")}
        </button>
        {!text.trim() ? (
          <button
            type="button"
            className="nodrag flex h-7 items-center gap-1 rounded border border-dashed border-border-dark px-2 text-[10px] text-text-muted transition-colors hover:border-accent/60 hover:text-text-dark"
            onClick={async (event) => {
              event.stopPropagation();
              try {
                const pasted = await navigator.clipboard.readText();
                if (pasted?.trim()) setText(pasted);
              } catch {
                // 读剪贴板被拒（权限/非安全上下文）时静默 —— 用户自己粘就行。
              }
            }}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <ClipboardPaste className="h-3 w-3" />
            {t("node.aiApps.importPaste")}
          </button>
        ) : null}
      </div>

      {error ? (
        <div className="max-h-16 shrink-0 overflow-auto rounded bg-red-500/10 px-2 py-1 text-[10px] leading-4 text-red-300">
          {error}
        </div>
      ) : null}

      {draft ? (
        <div className="ui-scrollbar flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto border-t border-border-dark pt-2">
          <div className="flex items-center gap-1.5">
            <span className="text-[10px] text-text-muted">{t("node.aiApps.importTitleLabel")}</span>
            <input
              className="nodrag h-7 min-w-0 flex-1 rounded border border-border-dark bg-bg-dark/60 px-2 text-[11px] text-text-dark outline-none placeholder:text-text-muted/70 focus:border-accent/60"
              value={title}
              placeholder={draft.appId}
              onChange={(event) => setTitle(event.target.value)}
              onMouseDown={(event) => event.stopPropagation()}
            />
          </div>

          <div className="flex items-center gap-1.5 text-[10px] text-text-muted/85">
            <span className="shrink-0">{t("node.aiApps.importCoverLabel")}</span>
            {cover ? (
              <span
                className="h-10 w-[30px] shrink-0 rounded border border-border-dark bg-cover bg-center"
                style={{ backgroundImage: `url(${cover})` }}
                aria-hidden="true"
              />
            ) : null}
            <span className="min-w-0 flex-1 truncate">
              {cover ? t("node.aiApps.importCoverFound") : t("node.aiApps.importCoverMissing")}
            </span>
          </div>

          <div className="text-[10px] text-text-muted/85">
            {t("node.aiApps.importFields", { count: draft.inputs.length })}
          </div>
          <div className="flex flex-col gap-1">
            {draft.inputs.map((input) => (
              <div
                key={input.key}
                className="flex items-center gap-1.5 rounded border border-border-dark/70 bg-bg-dark/40 px-1.5 py-1"
              >
                <span className="min-w-0 flex-1 truncate text-[10px] text-text-dark">{input.label}</span>
                <span className="shrink-0 rounded bg-white/8 px-1 text-[9px] text-text-muted">
                  {KIND_LABEL[input.kind] ?? input.kind}
                </span>
                <span className="shrink-0 text-[9px] tabular-nums text-text-muted/60">#{input.nodeId}</span>
              </div>
            ))}
          </div>

          {draft.warnings.length ? (
            <div className="rounded bg-amber-500/10 px-2 py-1 text-[10px] leading-4 text-amber-300">
              {draft.warnings.join("；")}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border-dark pt-2">
        <button
          type="button"
          className="nodrag h-7 rounded border border-border-dark px-2.5 text-[11px] text-text-muted transition-colors hover:text-text-dark"
          onClick={onClose}
          onMouseDown={(event) => event.stopPropagation()}
        >
          {t("common.cancel")}
        </button>
        <button
          type="button"
          className="nodrag flex h-7 items-center gap-1 rounded-md bg-accent px-3 text-[11px] font-medium text-white disabled:cursor-not-allowed disabled:opacity-45"
          disabled={!draft}
          onClick={(event) => {
            event.stopPropagation();
            handleImport();
          }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          {t("node.aiApps.importConfirm")}
        </button>
      </div>
    </div>
  );
}
