import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, LayoutGrid } from "lucide-react";
import { UiButton, UiInput, UiModal } from "@/components/ui";
import {
  listJimengCanvasProjects,
  logoutJimengCanvasCli,
  queryJimengCanvasCliStatus,
  type JimengCanvasUpdateStatus,
  type JimengCanvasCliStatus,
  type JimengCanvasProject,
} from "@/commands/jimengCanvasCli";
import { jimengCliCloseLoginWindow, jimengCliOpenLoginWindow } from "@/commands/ai";
import { runJimengCanvasLogin } from "@/features/settings/jimengCanvasLogin";
import { runJimengCanvasAutoUpdate } from "@/features/settings/jimengCanvasAutoUpdate";
import { useJimengCanvasCliStore } from "@/stores/jimengCanvasCliStore";
import { useProjectStore } from "@/stores/projectStore";
import { ensureJimengCanvasProject } from "@/features/canvas/application/jimengCanvasProject";
import {
  refreshJimengCatalog,
  refreshJimengPrices,
  useJimengCatalogStore,
} from "@/features/canvas/models/jimengCatalog";

/** 即梦画布 CLI 的安装脚本（与 `dreamina` 的 /cli 同构，程序名是 dreamina-canvas）。 */
const CANVAS_CLI_INSTALL = "curl -fsSL https://jimeng.jianying.com/canvas-cli | bash";
const CANVAS_CLI_DOC = "https://bytedance.larkoffice.com/wiki/QO66wGahSiakEHkJbxIcNBtDnAc";

export function JimengCanvasCliSettings() {
  const { t } = useTranslation();
  const executable = useJimengCanvasCliStore((state) => state.executable);
  const setExecutable = useJimengCanvasCliStore((state) => state.setExecutable);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(executable);
  const [busy, setBusy] = useState(false);
  const autoUpdate = useJimengCanvasCliStore((state) => state.autoUpdate);
  const setAutoUpdate = useJimengCanvasCliStore((state) => state.setAutoUpdate);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateMessage, setUpdateMessage] = useState("");
  const [updateStatus, setUpdateStatus] = useState<JimengCanvasUpdateStatus | null>(null);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [status, setStatus] = useState<JimengCanvasCliStatus | null>(null);
  const [loginState, setLoginState] = useState<"idle" | "opening" | "polling">("idle");
  const [challenge, setChallenge] = useState<{
    uri: string;
    userCode: string;
    deviceCode: string;
  } | null>(null);
  const loginLockRef = useRef(false);
  const loginProgressTimerRef = useRef<number | null>(null);
  const statusRequestRef = useRef<Promise<JimengCanvasCliStatus | null> | null>(null);
  /**
   * 每次发起授权自增，用来作废上一轮的轮询回调。
   *
   * 与「即梦 CLI」同一类坑：授权码一次一码、发新码即废旧码。上一轮那个还在飞行的
   * `auth wait` 回来报过期后，会把**新一轮**的计时器停掉并写错误信息 ——
   * 表现就是点了几次都停在「授权码已过期」。
   */
  const loginSeqRef = useRef(0);

  const catalog = useJimengCatalogStore((state) => state.catalog);
  const legacyCatalog = useJimengCatalogStore((state) => state.legacy);
  const prices = useJimengCatalogStore((state) => state.prices);
  const catalogLoading = useJimengCatalogStore((state) => state.loading);
  const catalogError = useJimengCatalogStore((state) => state.error);
  const probing = useJimengCatalogStore((state) => state.probing);
  const [syncMessage, setSyncMessage] = useState("");
  const [syncFailed, setSyncFailed] = useState(false);
  /**
   * 「刷新模型列表」自己的进行中标记。
   *
   * 不能只看 `catalogLoading`：那只覆盖画布 CLI 的 `model list`（几秒），而旧 CLI 的
   * 型号同步要起好几次本地进程（每次十几秒到几十秒），期间按钮会提前变回可点、再点一次
   * 又叠一轮同步。
   */
  const [refreshingCatalog, setRefreshingCatalog] = useState(false);
  /** 「刷新积分价格」是两步：先展开警告，确认后才真的动。 */
  const [priceConfirm, setPriceConfirm] = useState(false);

  // ── 画布分配 ──────────────────────────────────────────────────────────────
  const currentProjectId = useProjectStore((state) => state.currentProjectId);
  const currentProjectName = useProjectStore((state) => state.currentProject?.name ?? "");
  const bindings = useJimengCanvasCliStore((state) => state.bindings);
  const binding = currentProjectId ? bindings[currentProjectId] : undefined;
  const [canvasBusy, setCanvasBusy] = useState(false);
  const [canvasMessage, setCanvasMessage] = useState("");
  /** `null` = 还没点开过（不主动起 CLI，`canvas ls` 每次十几秒）。 */
  const [canvasList, setCanvasList] = useState<JimengCanvasProject[] | null>(null);
  const [canvasListError, setCanvasListError] = useState("");

  const reloadCanvasList = useCallback(async () => {
    setCanvasListError("");
    try {
      setCanvasList(await listJimengCanvasProjects(executable));
    } catch (error) {
      setCanvasListError(error instanceof Error ? error.message : String(error));
      setCanvasList([]);
    }
  }, [executable]);

  /** 给当前工程强制新建一张画布（旧的那张保留，只是不再写入）。 */
  const handleRebindCanvas = useCallback(async () => {
    if (!currentProjectId) return;
    setCanvasBusy(true);
    setCanvasListError("");
    setCanvasMessage("正在新建画布…");
    try {
      const projectId = await ensureJimengCanvasProject(executable, { forceNew: true });
      if (!projectId) {
        setCanvasMessage("新建失败，详见日志；本次生成会退回共享画布");
      } else {
        const created = useJimengCanvasCliStore.getState().bindings[currentProjectId];
        setCanvasMessage(`已改用新画布：${created?.name ?? projectId.slice(0, 8)}`);
        // 列表已经展开过就顺手刷新，免得看到的是旧的。
        if (canvasList !== null) await reloadCanvasList();
      }
    } finally {
      setCanvasBusy(false);
    }
  }, [canvasList, currentProjectId, executable, reloadCanvasList]);

  const handleListCanvases = useCallback(async () => {
    if (canvasList === null) setCanvasMessage("");
    setCanvasBusy(true);
    try {
      await reloadCanvasList();
    } finally {
      setCanvasBusy(false);
    }
  }, [canvasList, reloadCanvasList]);

  /**
   * 手动把当前工程绑到列表里某张画布。
   *
   * 用于两种情况：想让这个工程继续用旧画布，或者自动建的那张在官网上被删了。
   * 只改本地绑定，云端画布一个字节都不动。
   */
  const handleBindCanvas = useCallback(
    (item: JimengCanvasProject) => {
      if (!currentProjectId) return;
      useJimengCanvasCliStore.getState().setBinding(currentProjectId, {
        projectId: item.projectId,
        name: item.name,
        boundAt: Date.now(),
      });
      setCanvasMessage(`当前工程已改用：${item.name || item.projectId.slice(0, 8)}`);
    },
    [currentProjectId]
  );

  useEffect(() => () => {
    loginSeqRef.current += 1;
    if (loginProgressTimerRef.current !== null) window.clearInterval(loginProgressTimerRef.current);
  }, []);

  const refreshStatus = useCallback(async () => {
    // 卡片挂载、打开面板、每次 executable 变化都会触发一次。复用同一个在途请求 ——
    // 否则几次探测会排队抢同一把 CLI 进程锁, 后到的那次容易被拖到超时。
    if (statusRequestRef.current) {
      return statusRequestRef.current;
    }
    const request = (async () => {
      try {
        const next = await queryJimengCanvasCliStatus(executable);
        setStatus(next);
        setFailed(false);
        return next;
      } catch (error) {
        // 🔴 查询失败（CLI 忙 / 进程锁被占）**不等于未登录**。
        // 之前这里把 status 置 null, 于是卡片在「已登录 / 未检测到」之间反复跳。
        setFailed(true);
        setMessage(error instanceof Error ? error.message : String(error));
        return null;
      } finally {
        statusRequestRef.current = null;
      }
    })();
    statusRequestRef.current = request;
    return request;
  }, [executable]);

  // 打开密钥页时探测一次，卡片上能直接看到版本/登录态。
  useEffect(() => {
    if (!loginLockRef.current) void refreshStatus();
  }, [refreshStatus]);

  /** 默认使用系统浏览器，避免嵌入式 WebView 的扫码跳转和第三方会话兼容问题。 */
  const openAuthPage = useCallback(async (uri: string, force: boolean) => {
    try {
      const { openUrl } = await import("@tauri-apps/plugin-opener");
      await openUrl(uri);
      return;
    } catch {
      const result = await jimengCliOpenLoginWindow(uri, {
        resetSession: force,
        title: t("jimengCanvasLogin.authTitle"),
      }).catch(() => null);
      if (!result?.opened) setMessage(t("jimengCanvasLogin.openManually", { uri }));
    }
  }, [t]);

  const startLogin = useCallback(async (force: boolean) => {
    // React 状态提交前也拦住双击，避免发第二份 challenge 作废前一份。
    if (loginLockRef.current) return;
    loginLockRef.current = true;
    setLoginState("opening");
    setFailed(false);
    setChallenge(null);
    setMessage(t("jimengCanvasLogin.preparing"));
    const seq = ++loginSeqRef.current;
    let waitingStartedAt: number | undefined;
    try {
      const next = await runJimengCanvasLogin(draft.trim() || executable, force, {
        isCurrent: () => loginSeqRef.current === seq,
        onPrepared: (command) => {
          setExecutable(command);
          setDraft(command);
          setMessage(t("jimengCanvasLogin.requesting"));
        },
        onChallenge: (auth) => {
          setChallenge({ uri: auth.verificationUri!, userCode: auth.userCode ?? "", deviceCode: auth.deviceCode! });
        },
        openPage: (uri) => openAuthPage(uri, force),
        onWaiting: () => {
          setLoginState("polling");
          waitingStartedAt ??= Date.now();
          if (loginProgressTimerRef.current !== null) return;
          setMessage(t("jimengCanvasLogin.waiting", { seconds: 0 }));
          loginProgressTimerRef.current = window.setInterval(() => {
            if (seq === loginSeqRef.current) {
              setMessage(t("jimengCanvasLogin.waiting", { seconds: Math.floor((Date.now() - waitingStartedAt!) / 1000) }));
            }
          }, 1000);
        },
      });
      if (seq !== loginSeqRef.current || !next) return;
      setStatus(next);
      setChallenge(null);
      void jimengCliCloseLoginWindow().catch(() => {});
      setMessage(next.account ? t("jimengCanvasLogin.loggedInAs", { account: next.account }) : t("jimengCanvasLogin.success"));
    } catch (error) {
      if (seq !== loginSeqRef.current) return;
      setFailed(true);
      const reason = error instanceof Error ? error.message : String(error);
      setMessage(reason.startsWith("jimengCanvasLogin.") ? t(reason) : reason);
    } finally {
      if (loginProgressTimerRef.current !== null) {
        window.clearInterval(loginProgressTimerRef.current);
        loginProgressTimerRef.current = null;
      }
      if (seq === loginSeqRef.current) {
        loginLockRef.current = false;
        setLoginState("idle");
      }
    }
  }, [draft, executable, openAuthPage, setExecutable, t]);

  /**
   * 手动「检查更新」。
   *
   * 和启动时那次走同一套命令（`manual=true` 会跳过 6 小时节流），区别只是结果要显示出来：
   * 启动那次失败是静默的，这里失败必须能看见原因。
   */
  const handleCheckUpdate = useCallback(async () => {
    setUpdateBusy(true);
    setUpdateMessage("");
    try {
      const status = await runJimengCanvasAutoUpdate({ manual: true });
      if (!status) {
        setUpdateMessage("检查失败（详见日志）");
        return;
      }
      setUpdateStatus(status);
      setUpdateMessage(status.message);
      if (status.message.startsWith("已更新到")) {
        // 命令名/模型清单可能跟着变了，顺手把目录也刷新一遍。
        void refreshJimengCatalog();
      }
    } finally {
      setUpdateBusy(false);
    }
  }, []);

  const saveAndCheck = useCallback(async () => {
    setBusy(true);
    setFailed(false);
    setMessage("");
    const command = draft.trim() || "dreamina-canvas";
    setExecutable(command);
    try {
      const next = await queryJimengCanvasCliStatus(command);
      setStatus(next);
      if (!next.found) {
        setFailed(true);
        setMessage(next.message || "未找到即梦画布 CLI，请先按上面的命令安装");
      } else {
        setMessage(
          `已就绪 · v${next.version ?? "?"} · ${next.loggedIn ? `已登录${next.account ? `（${next.account}）` : ""}` : "未登录"}`
        );
      }
    } catch (error) {
      setFailed(true);
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }, [draft, setExecutable]);

  const handleLogout = useCallback(async () => {
    setFailed(false);
    setMessage("正在退出登录…");
    try {
      await logoutJimengCanvasCli(executable);
      setChallenge(null);
      const next = await refreshStatus();
      setMessage(next?.loggedIn ? "退出登录失败，请重试" : "已退出登录");
    } catch (error) {
      setFailed(true);
      setMessage(error instanceof Error ? error.message : String(error));
    }
  }, [executable, refreshStatus]);

  const busyLogin = loginState === "opening" || loginState === "polling";

  const handleRefreshCatalog = useCallback(async () => {
    setSyncFailed(false);
    setRefreshingCatalog(true);
    setSyncMessage("正在向 CLI 拉取模型列表（旧 CLI 同步较慢，可能几分钟）…");
    try {
      await refreshJimengCatalog();
    } finally {
      setRefreshingCatalog(false);
    }
    const state = useJimengCatalogStore.getState();
    if (state.error) {
      setSyncFailed(true);
      setSyncMessage(state.error);
      return;
    }
    const legacy = state.legacy;
    setSyncMessage(
      `已同步 画布 CLI 图片 ${state.catalog?.image.length ?? 0} / 视频 ${state.catalog?.video.length ?? 0}` +
        (legacy
          ? `；即梦 CLI 图片 ${legacy.image.length} / 视频 ${legacy.video.length}`
          : "；即梦 CLI 未同步")
    );
  }, []);

  const handleRefreshPrices = useCallback(async () => {
    setPriceConfirm(false);
    setSyncFailed(false);
    setSyncMessage("正在报价，需要几十秒…");
    try {
      const report = await refreshJimengPrices();
      setSyncMessage(
        report.failures.length > 0
          ? `已取到 ${report.quotes.length} 条价格，${report.failures.length} 条未取到`
          : `已取到 ${report.quotes.length} 条价格`
      );
    } catch (error) {
      setSyncFailed(true);
      setSyncMessage(error instanceof Error ? error.message : String(error));
    }
  }, []);

  const formatTime = (seconds?: number | null) => {
    if (!seconds) return "—";
    return new Date(seconds * 1000).toLocaleString("zh-CN", { hour12: false });
  };

  return (
    <>
      <div className="rounded-lg border border-border-dark bg-bg-dark/60 p-4">
        <button
          type="button"
          className="flex w-full items-start gap-3 text-left transition-colors hover:opacity-80"
          onClick={() => {
            setDraft(executable);
            setMessage("");
            setFailed(false);
            setOpen(true);
            void refreshStatus();
          }}
        >
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-accent/10 text-accent">
            <LayoutGrid className="h-4 w-4" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center justify-between gap-3">
              <span className="text-sm font-medium text-text-dark">即梦画布 CLI</span>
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
              给 Agent / 自动化流程操作即梦协同画布（独立于即梦 CLI 的另一个工具）
            </span>
          </span>
        </button>
      </div>

      <UiModal
        isOpen={open}
        title="即梦画布 CLI"
        widthClassName="w-[580px]"
        onClose={() => {
          if (!busy) {
            setOpen(false);
          }
        }}
      >
        <div className="ui-scrollbar max-h-[calc(100vh-180px)] space-y-4 overflow-y-auto text-sm text-text-dark">
          <p className="text-xs leading-5 text-text-muted">
            即梦画布 CLI（命令名 <code className="text-text-dark">dreamina-canvas</code>）用于在终端或
            Agent 环境里操作即梦协同画布：建画布、上传素材、生成图片/视频/音频、查任务、下载结果。
            它和上面那个「即梦 CLI」（<code className="text-text-dark">dreamina</code>）是两个独立工具，装在一起不冲突。
          </p>

          <div className="space-y-1">
            <p className="text-xs text-text-muted">{t("jimengCanvasLogin.installHelp")}</p>
            <code className="block select-all overflow-x-auto rounded bg-bg-dark px-2 py-1.5 text-[11px]">
              {CANVAS_CLI_INSTALL}
            </code>
          </div>

          <label className="block space-y-1">
            <span className="text-xs">可执行命令</span>
            <UiInput
              value={draft}
              disabled={busy || busyLogin}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="dreamina-canvas"
            />
            <span className="block text-[11px] leading-4 text-text-muted">
              装好后一般是 <code>dreamina-canvas</code>；不在 PATH 里就填完整路径。
            </span>
          </label>

          <UiButton size="sm" disabled={busy || busyLogin} onClick={() => void saveAndCheck()}>
            {busy ? "检测中…" : "保存并检测"}
          </UiButton>

          {/* 自动更新：这个 CLI 升级会改命令名（1.5.0 起 model list → model ls）和必填参数，
              不跟版的表现是「模型列表空了、音色选不了」，所以默认开着。 */}
          <div className="space-y-2 rounded border border-border-dark bg-bg-dark/40 p-2">
            <label className="flex items-start justify-between gap-3">
              <span>
                <span className="block text-xs text-text-dark">自动更新</span>
                <span className="mt-0.5 block text-[11px] leading-4 text-text-muted">
                  每次打开 LenTalk 检查一次，有新版就静默装好（一键同步 CLI 和配套 Skill）；升级会修命令改名一类的兼容问题。
                </span>
              </span>
              <input
                type="checkbox"
                className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
                checked={autoUpdate}
                onChange={(event) => setAutoUpdate(event.target.checked)}
              />
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <UiButton size="sm" disabled={updateBusy || busyLogin} onClick={() => void handleCheckUpdate()}>
                {updateBusy ? "检查中…" : "检查更新"}
              </UiButton>
              <span className="text-[11px] text-text-muted">
                {updateMessage ||
                  (updateStatus?.currentVersion
                    ? `当前 v${updateStatus.currentVersion}`
                    : "还没检查过")}
              </span>
            </div>
          </div>

          {/* 状态 / 登录 */}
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

            <div className="flex flex-wrap items-center gap-2">
              {busyLogin ? (
                <UiButton size="sm" disabled>
                  获取授权中…
                </UiButton>
              ) : status?.loggedIn ? (
                <>
                  <UiButton size="sm" disabled={busy || updateBusy} variant="primary" onClick={() => void startLogin(true)}>
                    切换账号
                  </UiButton>
                  <UiButton size="sm" onClick={() => void handleLogout()}>
                    退出登录
                  </UiButton>
                </>
              ) : (
                <UiButton size="sm" disabled={busy || updateBusy} variant="primary" onClick={() => void startLogin(false)}>
                  一键登录
                </UiButton>
              )}
              <button
                type="button"
                className="text-xs text-accent hover:underline"
                disabled={busyLogin}
                onClick={() => void refreshStatus()}
              >
                重新检测
              </button>
            </div>

            {loginState === "polling" && challenge && (
              <div className="flex flex-wrap items-center gap-2 rounded-md bg-bg-dark px-2 py-1.5">
                <span className="text-[11px] text-text-muted">用户码</span>
                <code className="select-all font-mono text-[11px] text-text-dark">
                  {challenge.userCode}
                </code>
                <button
                  type="button"
                  className="ml-auto shrink-0 text-[11px] font-medium text-accent hover:underline"
                  onClick={() => void openAuthPage(challenge.uri, false)}
                >
                  重新打开授权页
                </button>
              </div>
            )}
          </div>

          {/* 画布分配：一个 LenTalk 工程一张即梦画布 */}
          <div className="space-y-2 border-t border-border-dark pt-4">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-text-muted">工程</span>
              <span className={currentProjectId ? "text-text-dark" : "text-text-muted"}>
                {currentProjectId ? currentProjectName || "未命名工程" : "没有打开的工程"}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-text-muted">画布</span>
              <span className={binding ? "text-text-dark" : "text-text-muted"}>
                {currentProjectId
                  ? binding
                    ? binding.name
                    : "未分配（首次生成时自动新建）"
                  : "—"}
              </span>
              {binding && (
                <code className="rounded bg-bg-dark px-1 py-0.5 text-[10px] text-text-muted">
                  {binding.projectId.slice(0, 8)}
                </code>
              )}
            </div>
            <p className="text-[11px] leading-4 text-text-muted">
              生成进哪张即梦画布，由<strong className="text-text-dark">当前打开的 LenTalk 工程</strong>决定：
              每个工程第一次生成时自动建一张
              <code className="mx-1 text-text-dark">LenTalk-工程名-工程号</code>
              画布，之后都往这张里写，切工程自动跟着换。图 / 视频 / 音频三条链路共用同一张。
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <UiButton
                size="sm"
                disabled={canvasBusy || !currentProjectId || status?.found === false}
                onClick={() => void handleRebindCanvas()}
              >
                {canvasBusy ? "处理中…" : "为当前工程新建画布"}
              </UiButton>
              <UiButton size="sm" disabled={canvasBusy || !status?.found} onClick={() => void handleListCanvases()}>
                {canvasList === null ? "查看全部画布" : "刷新画布列表"}
              </UiButton>
              <span className="text-[11px] text-text-muted">旧画布不会被删，也不会再被写入</span>
            </div>
            {canvasMessage && (
              <p className="break-words text-[11px] leading-4 text-text-muted">{canvasMessage}</p>
            )}
            {canvasList !== null && (
              <div className="max-h-40 space-y-1 overflow-y-auto rounded-md bg-bg-dark px-2 py-1.5 ui-scrollbar">
                {canvasList.length === 0 ? (
                  <p className="text-[11px] text-text-muted">账号下没有画布</p>
                ) : (
                  canvasList.map((item) => {
                    const isCurrent = binding?.projectId === item.projectId;
                    return (
                      <div key={item.projectId} className="flex items-center gap-2 text-[11px]">
                        <span className={isCurrent ? "text-accent" : "text-text-dark"}>
                          {item.name || "(未命名)"}
                        </span>
                        {isCurrent && (
                          <span className="rounded bg-accent/10 px-1 text-[9px] text-accent">当前</span>
                        )}
                        {!isCurrent && currentProjectId && (
                          <button
                            type="button"
                            className="shrink-0 text-[10px] text-text-muted hover:text-accent hover:underline"
                            onClick={() => handleBindCanvas(item)}
                          >
                            用这张
                          </button>
                        )}
                        <span className="ml-auto shrink-0 text-text-muted">
                          {item.updatedAt ? new Date(item.updatedAt).toLocaleDateString("zh-CN") : "—"}
                        </span>
                      </div>
                    );
                  })
                )}
              </div>
            )}
            {canvasListError && (
              <p className="break-words text-[11px] leading-4 text-red-400">{canvasListError}</p>
            )}
          </div>

          {/* 模型目录 / 价目自动同步 */}
          <div className="space-y-2 border-t border-border-dark pt-4">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-text-muted">模型目录</span>
              <span className={catalog ? "text-text-dark" : "text-text-muted"}>
                {catalog
                  ? `CLI v${catalog.cliVersion || "?"} · 图片 ${catalog.image.length} · 视频 ${catalog.video.length}`
                  : "未同步"}
              </span>
              {catalog && (
                <span className="text-[11px] text-text-muted">上次 {formatTime(catalog.fetchedAt)}</span>
              )}
            </div>
            {legacyCatalog && (
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-text-muted">即梦 CLI（旧）</span>
                <span className="text-text-dark">
                  {`v${legacyCatalog.cliVersion || "?"} · 图片 ${legacyCatalog.image.length} · 视频 ${legacyCatalog.video.length}`}
                </span>
                {legacyCatalog.fetchedAt ? (
                  <span className="text-[11px] text-text-muted">
                    上次 {formatTime(legacyCatalog.fetchedAt)}
                  </span>
                ) : null}
                <span className="text-[11px] text-text-muted">档位取 CLI 说明 + 服务端型号清单</span>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-text-muted">积分价目</span>
              <span className={prices ? "text-text-dark" : "text-text-muted"}>
                {prices ? `${prices.quotes.length} 条` : "未采集"}
              </span>
              {prices && (
                <span className="text-[11px] text-text-muted">上次 {formatTime(prices.probedAt)}</span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <UiButton
                size="sm"
                disabled={refreshingCatalog || catalogLoading || probing}
                onClick={() => void handleRefreshCatalog()}
              >
                {refreshingCatalog || catalogLoading ? "同步中…" : "刷新模型列表"}
              </UiButton>
              <span className="text-[11px] text-text-muted">
                旧 CLI 每个型号都要起一次本地进程，同步可能要一两分钟到几分钟
              </span>
              {priceConfirm ? (
                <>
                  <UiButton size="sm" variant="primary" disabled={probing} onClick={() => void handleRefreshPrices()}>
                    确认探测价格
                  </UiButton>
                  <button
                    type="button"
                    className="text-xs text-text-muted hover:underline"
                    onClick={() => setPriceConfirm(false)}
                  >
                    取消
                  </button>
                </>
              ) : (
                <UiButton size="sm" disabled={probing || catalogLoading} onClick={() => setPriceConfirm(true)}>
                  {probing ? "报价中…" : "刷新积分价格"}
                </UiButton>
              )}
            </div>

            {priceConfirm && (
              <p className="rounded-md bg-bg-dark px-2 py-1.5 text-[11px] leading-4 text-text-muted">
                报价会在「LenTalk-价格探针」画布里建一批临时节点，报完立刻删除。
                <span className="text-text-dark">不消耗积分</span>，但会推高该画布的草稿版本号，
                需要几十秒。没有同步过模型列表时请先刷新模型列表。
              </p>
            )}

            <p className="text-[11px] leading-4 text-text-muted">
              模型列表来自 <code>dreamina-canvas model list</code>，缓存 24 小时；平台新增型号会自动出现在下拉里。
              价格只由平台报价决定，取不到就不显示，不会猜。
            </p>

            {(syncMessage || catalogError) && (
              <p
                role="status"
                className={`break-words text-xs ${syncFailed || (!syncMessage && catalogError) ? "text-red-400" : "text-text-muted"}`}
              >
                {syncMessage || catalogError}
              </p>
            )}
          </div>

          {message && (
            <p
              role="status"
              className={`break-words text-xs ${failed ? "text-red-400" : "text-text-muted"}`}
            >
              {message}
            </p>
          )}

          <div className="border-t border-border-dark pt-3">
            <a
              className="text-xs text-accent hover:underline"
              target="_blank"
              rel="noreferrer"
              href={CANVAS_CLI_DOC}
            >
              打开《即梦画布 CLI 使用说明》
            </a>
          </div>
        </div>
      </UiModal>
    </>
  );
}
