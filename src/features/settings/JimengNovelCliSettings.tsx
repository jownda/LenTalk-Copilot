import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight, Clapperboard, ExternalLink, RefreshCw } from "lucide-react";
import { UiButton, UiInput, UiModal } from "@/components/ui";
import { jimengCliCloseLoginWindow, jimengCliOpenLoginWindow } from "@/commands/ai";
import {
  checkJimengNovelCliLogin,
  logoutJimengNovelCli,
  queryJimengNovelCliStatus,
  startJimengNovelCliLogin,
  type JimengNovelCliStatus,
} from "@/commands/jimengNovelCli";
import {
  refreshJimengNovelCatalog,
  useJimengNovelCatalogStore,
} from "@/features/canvas/models/jimengNovelCatalog";
import { useJimengNovelCliStore } from "@/stores/jimengNovelCliStore";

const NOVEL_CLI_INSTALL = "curl -s https://jimeng.jianying.com/novel-cli | bash";
const AUTH_BUDGET_MS = 5 * 60 * 1000;

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : String(error);
}

export function JimengNovelCliSettings() {
  const executable = useJimengNovelCliStore((state) => state.executable);
  const setExecutable = useJimengNovelCliStore((state) => state.setExecutable);
  const catalog = useJimengNovelCatalogStore((state) => state.catalog);
  const catalogLoading = useJimengNovelCatalogStore((state) => state.loading);
  const catalogError = useJimengNovelCatalogStore((state) => state.error);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(executable);
  const [status, setStatus] = useState<JimengNovelCliStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyLogin, setBusyLogin] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [challenge, setChallenge] = useState<{
    uri: string;
    userCode: string;
    deviceCode: string;
  } | null>(null);
  const [polling, setPolling] = useState(false);
  const loginSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loginSeqRef.current += 1;
    };
  }, []);

  const refreshStatus = useCallback(async (target = useJimengNovelCliStore.getState().executable) => {
    setBusy(true);
    try {
      const next = await queryJimengNovelCliStatus(target);
      if (!mountedRef.current) return;
      setStatus(next);
      if (next.found) {
        setMessage(next.message);
        setFailed(false);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setStatus(null);
      setMessage(errorText(error));
      setFailed(true);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setDraft(executable);
    setMessage("");
    setFailed(false);
    setChallenge(null);
    setPolling(false);
    loginSeqRef.current += 1;
    void refreshStatus(executable);
  }, [open, executable, refreshStatus]);

  const handleSave = useCallback(async () => {
    const next = draft.trim() || "jimeng-novel";
    setExecutable(next);
    await refreshStatus(next);
  }, [draft, refreshStatus, setExecutable]);

  const handleLogin = useCallback(async (force: boolean) => {
    const target = draft.trim() || "jimeng-novel";
    setExecutable(target);
    loginSeqRef.current += 1;
    const seq = loginSeqRef.current;
    setBusyLogin(true);
    setPolling(false);
    setChallenge(null);
    setMessage("正在获取即梦短剧 CLI 授权链接…");
    setFailed(false);
    try {
      const started = await startJimengNovelCliLogin(target, { force });
      if (!mountedRef.current || seq !== loginSeqRef.current) return;
      if (!started.needAuth) {
        setMessage(started.message || "已登录即梦短剧 CLI");
        await refreshStatus(target);
        return;
      }
      const uri = started.verificationUriComplete || started.verificationUri;
      const deviceCode = started.deviceCode || "";
      if (uri && deviceCode) {
        setChallenge({
          uri,
          userCode: started.userCode || "",
          deviceCode,
        });
        setMessage(`请在浏览器确认授权${started.userCode ? `，授权码：${started.userCode}` : ""}`);
        try {
          await jimengCliOpenLoginWindow(uri, {
            resetSession: force,
            title: "即梦短剧 CLI 登录",
          });
        } catch {
          // 内置窗口打不开时保留授权链接，用户可自行复制到浏览器打开。
        }
      } else if (!/等待|wait/i.test(started.message)) {
        throw new Error(started.message || "即梦短剧 CLI 未返回可用授权链接");
      } else {
        setMessage(started.message || "已有等待中的登录授权，正在跟进状态…");
      }
      setPolling(true);
      void (async () => {
        const deadline = Date.now() + AUTH_BUDGET_MS;
        while (Date.now() < deadline) {
          if (!mountedRef.current || seq !== loginSeqRef.current) return;
          const remaining = Math.max(5, Math.floor((deadline - Date.now()) / 1000));
          const checked = await checkJimengNovelCliLogin(target, deviceCode, Math.min(90, remaining));
          if (!mountedRef.current || seq !== loginSeqRef.current) return;
          if (checked.success) {
            setPolling(false);
            setChallenge(null);
            setMessage(checked.message || "即梦短剧 CLI 登录成功");
            await jimengCliCloseLoginWindow().catch(() => undefined);
            await refreshStatus(target);
            await refreshJimengNovelCatalog();
            return;
          }
          if (/过期|expired|拒绝|denied|取消|cancel/i.test(checked.message)) {
            setPolling(false);
            setMessage(checked.message);
            setFailed(true);
            return;
          }
        }
        if (!mountedRef.current || seq !== loginSeqRef.current) return;
        setPolling(false);
        setMessage("授权等待超时，请重新点击登录");
        setFailed(true);
      })().catch((error) => {
        if (!mountedRef.current || seq !== loginSeqRef.current) return;
        setPolling(false);
        setMessage(errorText(error));
        setFailed(true);
      });
    } catch (error) {
      if (!mountedRef.current || seq !== loginSeqRef.current) return;
      setMessage(errorText(error));
      setFailed(true);
      await refreshStatus(target);
    } finally {
      if (mountedRef.current && seq === loginSeqRef.current) setBusyLogin(false);
    }
  }, [draft, refreshStatus, setExecutable]);

  const handleLogout = useCallback(async () => {
    const target = draft.trim() || "jimeng-novel";
    setBusyLogin(true);
    setMessage("正在退出登录…");
    setFailed(false);
    try {
      await logoutJimengNovelCli(target);
      if (!mountedRef.current) return;
      setMessage("已退出即梦短剧 CLI 登录");
      await refreshStatus(target);
    } catch (error) {
      if (!mountedRef.current) return;
      setMessage(errorText(error));
      setFailed(true);
    } finally {
      if (mountedRef.current) setBusyLogin(false);
    }
  }, [draft, refreshStatus]);

  const counts = {
    image: catalog?.image.length ?? 0,
    video: catalog?.video.length ?? 0,
    audio: catalog?.audio.length ?? 0,
    text: catalog?.text.length ?? 0,
  };

  return (
    <div>
      <button
        type="button"
        onClick={() => {
          setDraft(executable);
          setMessage("");
          setFailed(false);
          setOpen(true);
          void refreshStatus();
        }}
        className="flex w-full items-center gap-3 rounded-lg border border-border-dark bg-bg px-3 py-2.5 text-left transition-colors hover:border-accent/50"
      >
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-accent/10 text-accent">
          <Clapperboard className="h-4 w-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center justify-between gap-3">
            <span className="text-sm font-medium text-text-dark">即梦短剧 CLI</span>
            <span className="flex shrink-0 items-center gap-1.5">
              {status?.loggedIn && (
                <span className="rounded-full bg-accent/10 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                  已登录
                </span>
              )}
              <ChevronRight className="h-4 w-4 shrink-0 text-text-muted" />
            </span>
          </span>
          <span className="mt-0.5 block text-xs text-text-muted">
            给 LenTalk 的图片 / 视频 / 音频节点提供即梦短剧模型（独立于即梦画布 CLI）
          </span>
        </span>
      </button>

      <UiModal
        isOpen={open}
        title="即梦短剧 CLI"
        widthClassName="w-[580px]"
        onClose={() => {
          if (!busyLogin) {
            loginSeqRef.current += 1;
            setOpen(false);
            void jimengCliCloseLoginWindow().catch(() => undefined);
          }
        }}
      >
        <div className="ui-scrollbar max-h-[calc(100vh-180px)] space-y-4 overflow-y-auto text-sm text-text-dark">
          <p className="text-xs leading-5 text-text-muted">
            即梦短剧 CLI（命令名 <code className="text-text-dark">jimeng-novel</code>）用于在终端或
            Agent 环境里生成剧本、图片、视频和音频。LenTalk 接入后会把它作为独立模型平台出现在
            AI 图片 / AI 视频 / AI 音频节点的模型下拉里。
          </p>

          <div className="space-y-1">
            <p className="text-xs text-text-muted">安装命令（Git Bash 或 WSL 中执行）</p>
            <code className="block select-all overflow-x-auto rounded bg-bg-dark px-2 py-1.5 text-[11px]">
              {NOVEL_CLI_INSTALL}
            </code>
          </div>

          <label className="block space-y-1">
            <span className="text-xs">可执行命令</span>
            <UiInput
              value={draft}
              disabled={busy || busyLogin}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="jimeng-novel"
            />
            <span className="block text-[11px] leading-4 text-text-muted">
              默认填 <code>jimeng-novel</code> 即可；LenTalk 会优先扫描官方安装目录
              （<code>~/.local/share/jimeng-novel/releases</code>）里最新的 exe。也可填完整路径。
            </span>
          </label>

          <div className="flex flex-wrap items-center gap-2">
            <UiButton size="sm" disabled={busy || busyLogin} onClick={() => void handleSave()}>
              {busy ? "检测中…" : "保存并检测"}
            </UiButton>
            <UiButton
              size="sm"
              disabled={busy || busyLogin || polling}
              onClick={() => void handleLogin(true)}
            >
              {busyLogin || polling ? "等待授权…" : "登录即梦短剧 CLI"}
            </UiButton>
            {status?.loggedIn && (
              <UiButton size="sm" disabled={busyLogin} onClick={() => void handleLogout()}>
                退出登录
              </UiButton>
            )}
          </div>

          <div className="space-y-2 border-t border-border-dark pt-4">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-text-muted">状态</span>
              <span className={status?.found ? "text-text-dark" : "text-text-muted"}>
                {status
                  ? status.found
                    ? `v${status.version ?? "?"} · ${status.loggedIn ? "已登录" : "未登录"}`
                    : "未检测到"
                  : "—"}
              </span>
              {status?.loggedIn && status.account && (
                <span className="rounded-full bg-accent/10 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                  {status.account}
                </span>
              )}
            </div>

            {message && (
              <p className={failed ? "text-xs leading-5 text-red-500" : "text-xs leading-5 text-text-muted"}>
                {message}
              </p>
            )}

            {challenge && (
              <div className="space-y-1 rounded border border-border-dark bg-bg-dark/40 p-2">
                <p className="text-[11px] text-text-muted">如果没有自动弹出授权页，请复制下面的链接到浏览器打开：</p>
                <code className="block select-all break-all rounded bg-bg px-2 py-1 text-[11px] text-text-dark">
                  {challenge.uri}
                </code>
                <div className="flex flex-wrap items-center gap-2">
                  {challenge.userCode && (
                    <span className="text-[11px] text-text-muted">
                      授权码：<code className="text-text-dark">{challenge.userCode}</code>
                    </span>
                  )}
                  <UiButton
                    size="sm"
                    onClick={() => {
                      void jimengCliOpenLoginWindow(challenge.uri, {
                        title: "即梦短剧 CLI 登录",
                      }).catch(() => undefined);
                    }}
                  >
                    <ExternalLink className="mr-1 h-3.5 w-3.5" />
                    打开授权页
                  </UiButton>
                </div>
              </div>
            )}
          </div>

          <div className="space-y-2 border-t border-border-dark pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-xs text-text-dark">模型目录</p>
                <p className="mt-0.5 text-[11px] leading-4 text-text-muted">
                  登录后从 CLI 同步真实模型与参数（24 小时内复用缓存）。
                </p>
              </div>
              <UiButton
                size="sm"
                disabled={catalogLoading || busyLogin}
                onClick={() => void refreshJimengNovelCatalog()}
              >
                <RefreshCw className={`mr-1 h-3.5 w-3.5 ${catalogLoading ? "animate-spin" : ""}`} />
                {catalogLoading ? "同步中…" : "刷新模型列表"}
              </UiButton>
            </div>
            <div className="flex flex-wrap gap-2 text-[11px] text-text-muted">
              <span className="rounded bg-bg-dark px-2 py-0.5">图片 {counts.image}</span>
              <span className="rounded bg-bg-dark px-2 py-0.5">视频 {counts.video}</span>
              <span className="rounded bg-bg-dark px-2 py-0.5">音频 {counts.audio}</span>
              <span className="rounded bg-bg-dark px-2 py-0.5">剧本模型 {counts.text}</span>
            </div>
            {catalogError && !catalogLoading && (
              <p className="text-[11px] leading-4 text-text-muted">
                未同步到模型目录：{catalogError}
              </p>
            )}
            <p className="text-[11px] leading-4 text-text-muted">
              说明：即梦短剧 CLI 的文本模型（DreamScript）只支持大纲 / 单集剧本生成，不提供通用聊天或
              提示词改写接口，因此不会出现在扒视频、提示词工作室、文本节点的 AI 修改模型列表里。
            </p>
          </div>
        </div>
      </UiModal>
    </div>
  );
}