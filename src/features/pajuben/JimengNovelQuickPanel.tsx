// ---------------------------------------------------------------------------
// 画布「扒视频」弹窗 →「即梦扒剧本」模式内容。
//
// 和本地双模型不同：这里不选视觉/音频模型，而是选看视频方式、是否提取台词、
// 固定生成 1 集单集剧本，然后整条链路交给即梦短剧 CLI 完成。
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CheckCircle2, CircleAlert, LoaderCircle, Play, RefreshCw, Settings2, Square } from "lucide-react";

import { UiButton } from "@/components/ui/primitives";
import { openSettingsDialog } from "@/features/settings/settingsEvents";
import type { CanvasNode } from "@/features/canvas/domain/canvasNodes";

import {
  JimengNovelPajubenFields,
  useJimengNovelPajubenFormState,
} from "./jimengNovelPajubenForm";
import {
  cancelJimengNovelQuickRun,
  isJimengNovelQuickRunActive,
  startJimengNovelQuickRun,
  useJimengNovelQuickRuns,
} from "./jimengNovelQuickRuns";
import { hasPajubenScript } from "./pajubenQuickRuns";
import { useJimengNovelCliStatus } from "./useJimengNovelCliStatus";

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

interface JimengNovelQuickPanelProps {
  node: CanvasNode;
  videoPath: string;
  videoName: string;
  episode: number;
  canExtract: boolean;
  onClose: () => void;
}

export function JimengNovelQuickPanel({
  node,
  videoPath,
  videoName,
  episode,
  canExtract,
  onClose,
}: JimengNovelQuickPanelProps) {
  const { t } = useTranslation();
  const { form, update } = useJimengNovelPajubenFormState();
  const { status, loading: statusLoading, refresh: refreshStatus, executable } = useJimengNovelCliStatus();
  const run = useJimengNovelQuickRuns((state) => state.runs[node.id]);
  const clearRun = useJimengNovelQuickRuns((state) => state.clear);
  const running = isJimengNovelQuickRunActive(run);
  const percent = run?.percent ?? 0;
  const statusText = run?.statusText ?? "";
  const alreadyExtracted = hasPajubenScript(node.data);
  const loggedIn = Boolean(status?.found && status.loggedIn);
  const [notice, setNotice] = useState<string | null>(null);
  const startedHereRef = useRef(false);

  useEffect(() => {
    if (!run) {
      setNotice(null);
      return;
    }
    if (run.status === "succeeded") {
      if (startedHereRef.current) {
        startedHereRef.current = false;
        clearRun(node.id);
        onClose();
      }
      return;
    }
    setNotice(run.status === "failed" ? (run.notice ?? "") : null);
  }, [clearRun, node.id, onClose, run]);

  const handleStart = useCallback(() => {
    if (running) return;
    if (!canExtract) {
      setNotice(t("pajuben.quickNeedLocal", "这个视频不是本机文件（是网络地址），请先下载到本地再扒"));
      return;
    }
    if (!loggedIn) {
      setNotice(
        t(
          "pajuben.jimeng.needLogin",
          "即梦短剧 CLI 尚未登录：请先到「设置 → 密钥 → 即梦短剧 CLI」完成登录授权。",
        ),
      );
      return;
    }
    // 一个视频默认且固定扒成 1 集剧本。
    const episodeCount: number | null = null;
    const episodeNumber = 1;
    const nodeEpisode = 1;
    setNotice(null);
    startedHereRef.current = true;
    void startJimengNovelQuickRun({
      nodeId: node.id,
      videoPath,
      episode: nodeEpisode,
      request: {
        executable,
        sourceVideo: videoPath,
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
        outputDir: null,
      },
    });
  }, [canExtract, episode, executable, form, loggedIn, node.id, running, t, videoPath]);

  const handleCancel = useCallback(async () => {
    try {
      const accepted = await cancelJimengNovelQuickRun(node.id);
      if (accepted) setNotice("正在停止：当前步骤完成后中断…");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    }
  }, [node.id]);

  const runLogs = run?.logs ?? [];

  return (
    <div className="space-y-3">
      <div className="rounded-lg border border-border-dark bg-bg-dark/60 px-3 py-2">
        <p className="truncate text-xs text-text-dark" title={videoPath}>
          {videoName || t("pajuben.quickNoSource", "这个视频节点还没有视频")}
        </p>
        <p className="mt-1 text-[11px] text-text-muted">
          先看视频并提取台词，再交给 DreamScript 生成 1 集剧本；结果会落到右侧文本节点。
        </p>
        {alreadyExtracted && (
          <p className="mt-1.5 flex items-start gap-1.5 text-[11px] leading-relaxed text-text-muted">
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
            这个视频节点已出过剧本，本次会新增一份结果节点。
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-dark bg-bg-dark/60 px-3 py-2">
        <div className="min-w-0 text-[11px] leading-relaxed text-text-muted">
          {statusLoading ? (
            "正在检测即梦短剧 CLI…"
          ) : !status?.found ? (
            <span className="text-red-400">{status?.message || "未检测到即梦短剧 CLI"}</span>
          ) : status.loggedIn ? (
            <span className="text-emerald-400">
              即梦短剧 CLI 已登录{status.version ? ` · v${status.version}` : ""}
            </span>
          ) : (
            <span className="text-amber-400">即梦短剧 CLI 尚未登录，需要先完成授权</span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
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

      <JimengNovelPajubenFields form={form} update={update} variant="quick" disabled={running} />

      <p className="flex items-start gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-[11px] leading-relaxed text-amber-400">
        <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        将调用即梦短剧 CLI：看视频（video analyze / video breakdown）、提取台词（transcribe）与 DreamScript 生成，可能产生积分消耗；此模式不会调用本地双模型。
      </p>

      {runLogs.length > 0 && (
        <details className="rounded-lg border border-border-dark bg-bg-dark/60 px-3 py-2 text-[11px]">
          <summary className="cursor-pointer text-text-muted">查看运行日志（{runLogs.length} 行）</summary>
          <pre className="mt-2 max-h-32 overflow-y-auto whitespace-pre-wrap break-words font-sans leading-relaxed text-text-muted">
            {runLogs.join("\n")}
          </pre>
        </details>
      )}

      {running && (
        <div className="space-y-1.5">
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-dark">
            <div
              className="h-full rounded-full bg-accent transition-[width] duration-300"
              style={{ width: `${percent}%` }}
            />
          </div>
          <p className="truncate text-[11px] text-text-muted" title={statusText}>
            {statusText || "正在准备即梦扒剧本…"}
          </p>
        </div>
      )}

      {notice && (
        <p className="flex items-start gap-1.5 whitespace-pre-wrap break-words rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-400">
          <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 flex-1">{notice}</span>
        </p>
      )}

      <div className="flex items-center justify-end gap-2 border-t border-border-dark pt-3">
        <UiButton type="button" variant="ghost" size="sm" onClick={onClose}>
          {t("common.close", "关闭")}
        </UiButton>
        {running && (
          <UiButton type="button" variant="muted" size="sm" onClick={() => void handleCancel()}>
            <Square className="mr-1.5 h-3.5 w-3.5" />
            {t("pajuben.stop", "停止")}
          </UiButton>
        )}
        <UiButton
          type="button"
          variant="primary"
          size="sm"
          disabled={running || !canExtract || statusLoading || !loggedIn}
          onClick={handleStart}
        >
          {running ? <LoaderCircle className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Play className="mr-1.5 h-3.5 w-3.5" />}
          {running ? "即梦扒剧本中…" : "生成单集剧本"}
        </UiButton>
      </div>
    </div>
  );
}