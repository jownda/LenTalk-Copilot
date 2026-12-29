// ---------------------------------------------------------------------------
// 扒剧本工作台 →「即梦扒剧本」选项卡。
//
// 与原有双模型扒剧本不同：这条链路走即梦短剧 CLI ——
//   video analyze / video breakdown 看视频
//   → transcribe 提取台词
//   → DreamScript 生成单集剧本（默认 1 集）
// 所以页面按实际步骤重排为：视频来源 / 看视频与剧本设置 / 结果预览与日志。
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { open } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  CheckCircle2,
  CircleAlert,
  Clapperboard,
  FolderOpen,
  LoaderCircle,
  Play,
  RefreshCw,
  Settings2,
  Square,
} from "lucide-react";

import { UiButton } from "@/components/ui/primitives";
import {
  cancelJimengNovelExtract,
  makeJimengNovelRunId,
  onJimengNovelExtractProgress,
  runJimengNovelExtract,
  type JimengNovelExtractRequest,
  type JimengNovelExtractResult,
} from "@/commands/jimengNovelPajuben";
import { resolvePajubenOutputDir } from "@/commands/pajuben";
import { openSettingsDialog } from "@/features/settings/settingsEvents";

import {
  JIMENG_FIELD_CLASS,
  JIMENG_LABEL_CLASS,
  JimengNovelPajubenFields,
  useJimengNovelPajubenFormState,
} from "./jimengNovelPajubenForm";
import { useJimengNovelCliStatus } from "./useJimengNovelCliStatus";

const VIDEO_EXTENSIONS = ["mp4", "mkv", "mov", "avi", "flv", "ts", "m4v", "wmv"];
const CARD_CLASS = "rounded-xl border border-border-dark bg-surface-dark p-4";

function parsePositiveInt(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function parseOptionalPositiveInt(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  return parsePositiveInt(trimmed);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function JimengNovelPajubenTab() {
  const { t } = useTranslation();
  const { form, update } = useJimengNovelPajubenFormState();
  const { status, loading: statusLoading, refresh: refreshStatus, executable } = useJimengNovelCliStatus();

  const [sourceVideo, setSourceVideo] = useState("");
  const [outputDir, setOutputDir] = useState("");
  const [running, setRunning] = useState(false);
  const [runId, setRunId] = useState<string | null>(null);
  const [percent, setPercent] = useState(0);
  const [stageText, setStageText] = useState("");
  const [logs, setLogs] = useState<string[]>([]);
  const [notice, setNotice] = useState<{ kind: "error" | "success" | "info"; text: string } | null>(null);
  const [result, setResult] = useState<JimengNovelExtractResult | null>(null);
  const activeRunRef = useRef<string | null>(null);
  const logViewRef = useRef<HTMLDivElement>(null);

  const videoName = useMemo(
    () => sourceVideo.split(/[\\/]/).pop() ?? "",
    [sourceVideo],
  );
  const loggedIn = Boolean(status?.found && status.loggedIn);

  const appendLog = useCallback((line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    setLogs((previous) => {
      const next = [...previous, trimmed];
      return next.length > 400 ? next.slice(next.length - 400) : next;
    });
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void onJimengNovelExtractProgress((payload) => {
      if (disposed) return;
      if (activeRunRef.current && payload.runId !== activeRunRef.current) return;
      if (payload.log) {
        appendLog(payload.isError ? `✗ ${payload.log}` : payload.log);
      }
      if (payload.stage === "stage" || payload.stage === "log") {
        if (payload.text) {
          setStageText(payload.text);
          if (payload.stage === "stage") appendLog(payload.text);
        }
        if (payload.percent > 0) setPercent(payload.percent);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [appendLog]);

  useEffect(() => {
    if (!sourceVideo.trim()) {
      setOutputDir("");
      return;
    }
    let cancelled = false;
    resolvePajubenOutputDir(sourceVideo)
      .then((dir) => {
        if (!cancelled) setOutputDir(dir);
      })
      .catch(() => {
        if (!cancelled) setOutputDir("");
      });
    return () => {
      cancelled = true;
    };
  }, [sourceVideo]);

  useEffect(() => {
    const element = logViewRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [logs]);

  const handlePickVideo = useCallback(async () => {
    try {
      const selected = await open({
        multiple: false,
        title: t("pajuben.pickVideo", "选择视频文件"),
        filters: [{ name: t("pajuben.videoFiles", "视频"), extensions: VIDEO_EXTENSIONS }],
      });
      if (typeof selected === "string") {
        setSourceVideo(selected);
        setResult(null);
        setNotice(null);
      }
    } catch (error) {
      setNotice({ kind: "error", text: errorMessage(error) });
    }
  }, [t]);

  const handlePickOutputDir = useCallback(async () => {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: t("pajuben.pickOutputDir", "选择输出目录"),
      });
      if (typeof selected === "string") setOutputDir(selected);
    } catch (error) {
      setNotice({ kind: "error", text: errorMessage(error) });
    }
  }, [t]);

  const handleRevealOutput = useCallback(async () => {
    const target = result?.outputPath || outputDir.trim();
    if (!target) return;
    try {
      await revealItemInDir(target);
    } catch (error) {
      setNotice({ kind: "error", text: errorMessage(error) });
    }
  }, [outputDir, result?.outputPath]);

  const handleStart = useCallback(async () => {
    if (running) return;
    if (!loggedIn) {
      setNotice({
        kind: "error",
        text: t(
          "pajuben.jimeng.needLogin",
          "即梦短剧 CLI 尚未登录：请先到「设置 → 密钥 → 即梦短剧 CLI」完成登录授权。",
        ),
      });
      return;
    }
    if (!sourceVideo.trim()) {
      setNotice({ kind: "error", text: t("pajuben.needTarget", "请先选择视频文件或文件夹") });
      return;
    }
    // 一个视频默认且固定扒成 1 集剧本，不再提供集号/总集数输入。
    const episodeCount: number | null = null;
    const episodeNumber = 1;

    const nextRunId = makeJimengNovelRunId();
    activeRunRef.current = nextRunId;
    setRunId(nextRunId);
    setRunning(true);
    setPercent(0);
    setStageText("正在准备即梦扒剧本…");
    setLogs([]);
    setResult(null);
    setNotice(null);

    const request: JimengNovelExtractRequest = {
      executable,
      runId: nextRunId,
      sourceVideo: sourceVideo.trim(),
      videoAnalysis: form.videoAnalysis,
      extractDialogue: form.extractDialogue,
      outputType: "episode",
      episodeCount,
      episodeNumber,
      modelKey: form.modelKey.trim() || null,
      scriptLocalization: form.scriptLocalization,
      idea: form.idea.trim() || null,
      refContent: form.refContent.trim() || null,
      characters: form.characters.trim() || null,
      storyEngine: form.storyEngine.trim() || null,
      currentEpisodeSummary: form.currentEpisodeSummary.trim() || null,
      plotPositioning: form.plotPositioning.trim() || null,
      worldSetting: form.worldSetting.trim() || null,
      historySummary: form.historySummary.trim() || null,
      previousScript: form.previousScript.trim() || null,
      futureSummary: form.futureSummary.trim() || null,
      requirement: form.requirement.trim() || null,
      stageContent: form.stageContent.trim() || null,
      stageEpisodeRange: form.stageEpisodeRange.trim() || null,
      stageSequence: parseOptionalPositiveInt(form.stageSequence),
      outputDir: outputDir.trim() || null,
    };

    try {
      const value = await runJimengNovelExtract(request);
      setResult(value);
      setPercent(100);
      setStageText("即梦扒剧本完成");
      setNotice({
        kind: "success",
        text: value.warnings.length > 0
          ? `已完成，但有提示：${value.warnings.join("；")}`
          : "即梦扒剧本完成，结果已保存到输出目录。",
      });
      void refreshStatus();
    } catch (error) {
      const message = errorMessage(error);
      if (message.includes("已取消")) {
        setNotice({ kind: "info", text: message });
      } else {
        setNotice({ kind: "error", text: message });
        appendLog(`✗ ${message}`);
      }
    } finally {
      activeRunRef.current = null;
      setRunId(null);
      setRunning(false);
    }
  }, [
    appendLog,
    executable,
    form,
    loggedIn,
    outputDir,
    refreshStatus,
    running,
    sourceVideo,
    t,
  ]);

  const handleStop = useCallback(async () => {
    if (!runId) return;
    try {
      const accepted = await cancelJimengNovelExtract(runId);
      if (accepted) setStageText("正在停止：当前步骤完成后中断…");
      else setNotice({ kind: "info", text: "任务已结束或正在收尾。" });
    } catch (error) {
      setNotice({ kind: "error", text: errorMessage(error) });
    }
  }, [runId]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-6 py-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-medium text-text-dark">即梦扒剧本</h2>
          <p className="mt-0.5 text-xs leading-relaxed text-text-muted">
            先看视频并提取台词，再交给 DreamScript 生成 1 集剧本；整个过程由即梦短剧 CLI 完成。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {statusLoading ? (
            <span className="rounded-full border border-border-dark px-2.5 py-1 text-[11px] text-text-muted">
              正在检测即梦短剧 CLI…
            </span>
          ) : !status?.found ? (
            <span className="rounded-full border border-red-500/40 bg-red-500/10 px-2.5 py-1 text-[11px] text-red-400">
              {status?.message || "未检测到即梦短剧 CLI"}
            </span>
          ) : status.loggedIn ? (
            <span className="flex items-center gap-1.5 rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-[11px] text-emerald-400">
              <CheckCircle2 className="h-3.5 w-3.5" />
              已登录{status.version ? ` · v${status.version}` : ""}
            </span>
          ) : (
            <span className="flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-400">
              <CircleAlert className="h-3.5 w-3.5" />
              即梦短剧 CLI 未登录
            </span>
          )}
          {status?.found && !status.loggedIn && (
            <UiButton
              type="button"
              variant="primary"
              size="sm"
              className="gap-1.5"
              onClick={() => openSettingsDialog({ category: "providers" })}
            >
              <Settings2 className="h-3.5 w-3.5" />
              去设置登录
            </UiButton>
          )}
          <UiButton
            type="button"
            variant="muted"
            size="sm"
            className="gap-1.5"
            disabled={statusLoading}
            onClick={() => void refreshStatus()}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${statusLoading ? "animate-spin" : ""}`} />
            检测登录
          </UiButton>
        </div>
      </div>

      {notice && (
        <div
          className={`flex shrink-0 items-start gap-2 rounded-lg border px-3 py-2 text-sm ${
            notice.kind === "error"
              ? "border-red-500/40 bg-red-500/10 text-red-400"
              : notice.kind === "success"
                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-400"
                : "border-border-dark bg-surface-dark text-text-muted"
          }`}
        >
          {notice.kind === "error" ? <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" /> : null}
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{notice.text}</span>
        </div>
      )}

      <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="flex min-w-0 flex-col gap-3">
          <section className={CARD_CLASS}>
            <h3 className="mb-3 text-sm font-medium text-text-dark">视频来源</h3>
            <div className="flex items-center gap-2">
              <input
                className={`${JIMENG_FIELD_CLASS} h-9`}
                value={sourceVideo}
                onChange={(event) => {
                  setSourceVideo(event.target.value);
                  setResult(null);
                }}
                placeholder="选择本机视频文件（即梦短剧 CLI 只处理本地文件）"
                spellCheck={false}
                disabled={running}
              />
              <UiButton
                type="button"
                variant="muted"
                className="shrink-0"
                disabled={running}
                onClick={() => void handlePickVideo()}
              >
                <FolderOpen className="mr-1.5 h-4 w-4" />
                {t("pajuben.pick", "选择…")}
              </UiButton>
            </div>
            {videoName && (
              <p className="mt-2 flex items-center gap-1.5 text-[11px] text-text-muted">
                <Clapperboard className="h-3.5 w-3.5" />
                {videoName}
              </p>
            )}
          </section>

          <section className={CARD_CLASS}>
            <JimengNovelPajubenFields form={form} update={update} variant="studio" disabled={running} />
            <div className="mt-4 flex items-end gap-2 border-t border-border-dark pt-3">
              <div className="min-w-0 flex-1">
                <span className={JIMENG_LABEL_CLASS}>输出目录</span>
                <input
                  className={`${JIMENG_FIELD_CLASS} mt-1 h-9`}
                  value={outputDir}
                  onChange={(event) => setOutputDir(event.target.value)}
                  placeholder="默认保存到视频同目录的「剧本」文件夹"
                  spellCheck={false}
                  disabled={running}
                />
              </div>
              <UiButton
                type="button"
                variant="muted"
                className="shrink-0"
                disabled={running}
                onClick={() => void handlePickOutputDir()}
              >
                {t("pajuben.pick", "选择…")}
              </UiButton>
              <UiButton
                type="button"
                variant="muted"
                className="shrink-0"
                disabled={!outputDir.trim() && !result?.outputPath}
                onClick={() => void handleRevealOutput()}
              >
                <FolderOpen className="mr-1.5 h-4 w-4" />
                {t("pajuben.openDir", "打开目录")}
              </UiButton>
            </div>
          </section>

          <section className="flex shrink-0 flex-wrap items-center gap-3">
            <UiButton
              type="button"
              variant="primary"
              className="gap-2"
              disabled={running || !loggedIn || statusLoading}
              onClick={() => void handleStart()}
            >
              {running ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
              {running ? "即梦扒剧本中…" : "生成单集剧本"}
            </UiButton>
            <UiButton
              type="button"
              variant="muted"
              className="gap-2"
              disabled={!running}
              onClick={() => void handleStop()}
            >
              <Square className="h-4 w-4" />
              {t("pajuben.stop", "停止")}
            </UiButton>
            <div className="min-w-[180px] flex-1">
              <div className="h-2 w-full overflow-hidden rounded-full bg-bg-dark">
                <div
                  className="h-full rounded-full bg-accent transition-[width] duration-300"
                  style={{ width: `${percent}%` }}
                />
              </div>
              {stageText && (
                <p className="mt-1 truncate text-[11px] text-text-muted" title={stageText}>
                  {stageText}
                </p>
              )}
            </div>
            <span className="w-12 shrink-0 text-right text-xs tabular-nums text-text-muted">{percent}%</span>
          </section>
        </div>

        <div className="flex min-w-0 flex-col gap-3">
          <section className={`${CARD_CLASS} flex min-h-[220px] flex-col`}>
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-text-muted">剧本结果</span>
              {result?.elapsedMs != null && (
                <span className="text-[11px] text-text-muted">用时 {(result.elapsedMs / 1000).toFixed(1)} 秒</span>
              )}
            </div>
            {result ? (
              <>
                <div className="mb-2 flex flex-wrap gap-1.5 text-[11px]">
                  <span className="rounded-full border border-border-dark px-2 py-0.5 text-text-muted">
                    {result.analysisMode === "breakdown" ? "全片拆解" : "画面解析"} · {result.analysisText.length} 字
                  </span>
                  <span className="rounded-full border border-border-dark px-2 py-0.5 text-text-muted">
                    台词 · {result.transcriptText.length} 字
                  </span>
                </div>
                <pre className="max-h-[420px] min-h-[160px] flex-1 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-border-dark bg-black/30 p-3 font-sans text-xs leading-relaxed text-text-dark">
                  {result.content}
                </pre>
                {result.outputPath && (
                  <p className="mt-2 break-all text-[11px] text-text-muted">已保存：{result.outputPath}</p>
                )}
                <details className="mt-2 rounded-lg border border-border-dark bg-bg-dark/50 px-3 py-2 text-[11px]">
                  <summary className="cursor-pointer text-text-muted">查看视频分析文本</summary>
                  <pre className="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap break-words font-sans leading-relaxed text-text-muted">
                    {result.analysisText}
                  </pre>
                </details>
                <details className="mt-2 rounded-lg border border-border-dark bg-bg-dark/50 px-3 py-2 text-[11px]">
                  <summary className="cursor-pointer text-text-muted">查看提取台词</summary>
                  <pre className="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap break-words font-sans leading-relaxed text-text-muted">
                    {result.transcriptText || "（未识别到台词）"}
                  </pre>
                </details>
              </>
            ) : (
              <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-border-dark px-4 py-8 text-center text-xs leading-relaxed text-text-muted">
                {running
                  ? "正在按步骤执行：看视频 → 提取台词 → DreamScript 生成剧本…"
                  : "完成即梦扒剧本后，生成结果、视频分析文本与提取台词会显示在这里。"}
              </div>
            )}
          </section>

          <section className={`${CARD_CLASS} flex min-h-[140px] flex-col overflow-hidden`}>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium text-text-muted">运行日志</span>
              <span className="text-[11px] text-text-muted">{logs.length} 行</span>
            </div>
            <div
              ref={logViewRef}
              className="max-h-56 min-h-[96px] overflow-y-auto rounded-lg border border-border-dark bg-black/40 px-3 py-2 font-mono text-[11px] leading-relaxed"
            >
              {logs.length === 0 ? (
                <p className="font-sans text-text-muted">等待开始…</p>
              ) : (
                logs.map((line, index) => (
                  <div
                    key={`${index}-${line}`}
                    className={`whitespace-pre-wrap break-words ${
                      line.startsWith("✗") ? "text-red-400" : "text-text-muted"
                    }`}
                  >
                    {line}
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}