import { useEffect, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import { HashRouter, Route, Routes } from 'react-router-dom';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { Canvas } from './features/canvas/Canvas';
import { TitleBar } from './components/TitleBar';
import { SettingsDialog } from './components/SettingsDialog';
import { BillingDialog } from './components/BillingDialog';
import { UpdateAvailableDialog, type UpdateIgnoreMode } from './components/UpdateAvailableDialog';
import { GlobalErrorDialog } from './components/GlobalErrorDialog';
import { ProjectManager } from './features/project/ProjectManager';
import { useThemeStore } from './stores/themeStore';
import { useAssetLibraryStore } from './features/library/assetStore';
import type { LibraryAsset } from './features/library/types';
import { useProjectStore } from './stores/projectStore';
import { useSettingsStore } from './stores/settingsStore';
import { jimengCliDetect, jimengCliInstall } from './commands/ai';
import {
  checkForUpdate,
  isUpdateVersionSuppressed,
  suppressUpdateVersion
} from './features/update/application/checkForUpdate';
import { subscribeOpenGlobalErrorDialog, type GlobalErrorDialogDetail } from './features/app/errorDialogEvents';
import { subscribeOpenSettingsDialog, type SettingsCategory } from './features/settings/settingsEvents';
import { bootstrapJimengCatalog, refreshJimengCatalog } from './features/canvas/models/jimengCatalog';
import { bootstrapJimengNovelCatalog } from './features/canvas/models/jimengNovelCatalog';
import { runJimengCanvasAutoUpdate } from './features/settings/jimengCanvasAutoUpdate';
import { bootstrapRhtvCatalog } from './features/canvas/models/rhtvCatalog';
import { TemplatePage } from './features/templates/TemplatePage';
import { TemplateDetailPage } from './features/templates/TemplateDetailPage';
import { TemplateGraphPage } from './features/templates/TemplateGraphPage';
import { startMcpToolBridge } from './features/mcp/mcpBridgeClient';

function toRgbCssValue(hexColor: string): string {
  const hex = hexColor.replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) {
    return '59 130 246';
  }
  const r = Number.parseInt(hex.slice(0, 2), 16);
  const g = Number.parseInt(hex.slice(2, 4), 16);
  const b = Number.parseInt(hex.slice(4, 6), 16);
  return `${r} ${g} ${b}`;
}

function AppShell() {
  const { theme } = useThemeStore();
  const uiRadiusPreset = useSettingsStore((state) => state.uiRadiusPreset);
  const themeTonePreset = useSettingsStore((state) => state.themeTonePreset);
  const accentColor = useSettingsStore((state) => state.accentColor);
  const autoCheckAppUpdateOnLaunch = useSettingsStore((state) => state.autoCheckAppUpdateOnLaunch);
  const enableUpdateDialog = useSettingsStore((state) => state.enableUpdateDialog);
  const setEnableUpdateDialog = useSettingsStore((state) => state.setEnableUpdateDialog);
  const jimengCliExecutable = useSettingsStore((state) => state.jimengCli.executable);
  const setJimengCliAutoInstallStatus = useSettingsStore(
    (state) => state.setJimengCliAutoInstallStatus
  );
  const setJimengCliExecutable = useSettingsStore((state) => state.setJimengCliExecutable);
  const [showSettings, setShowSettings] = useState(false);
  const [showBilling, setShowBilling] = useState(false);
  const [settingsInitialCategory, setSettingsInitialCategory] = useState<SettingsCategory>('general');
  const [showUpdateDialog, setShowUpdateDialog] = useState(false);
  const [latestVersion, setLatestVersion] = useState<string>('');
  const [currentVersion, setCurrentVersion] = useState<string>('');
  const [globalError, setGlobalError] = useState<GlobalErrorDialogDetail | null>(null);

  const isHydrated = useProjectStore((state) => state.isHydrated);
  const hydrate = useProjectStore((state) => state.hydrate);
  const currentProjectId = useProjectStore((state) => state.currentProjectId);
  const closeProject = useProjectStore((state) => state.closeProject);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  useEffect(() => {
    // 即梦画布 CLI 的模型目录：缓存优先（24h），失败静默 —— 模型列表会退回内置策展表，
    // 所以这里不需要任何错误提示，也不该阻塞首屏。
    void bootstrapJimengCatalog();
    // 即梦短剧 CLI 的模型目录：同样缓存优先，未登录/未安装时静默，下拉先用内置兜底。
    void bootstrapJimengNovelCatalog();
    // RunningHub 画布的模型目录：装了 rhtvcli 才有内容，没装就静默（下拉里只少一个平台）。
    bootstrapRhtvCatalog();
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.uiRadius = uiRadiusPreset;
  }, [uiRadiusPreset]);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.themeTone = themeTonePreset;
  }, [themeTonePreset]);

  useEffect(() => {
    const root = document.documentElement;
    const isMac =
      typeof navigator !== 'undefined' &&
      /(Mac|iPhone|iPad|iPod)/i.test(`${navigator.platform} ${navigator.userAgent}`);
    root.dataset.platform = isMac ? 'macos' : 'default';
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    const normalized = accentColor.startsWith('#') ? accentColor : `#${accentColor}`;
    root.style.setProperty('--accent', normalized);
    root.style.setProperty('--accent-rgb', toRgbCssValue(normalized));
  }, [accentColor]);

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  // 浏览器扩展投递进来的素材：后端已经落库，这里只把它合并进内存态，
  // 否则下一次素材库保存会用旧内存态把服务端刚写的记录覆盖掉。
  useEffect(() => {
    if (!isTauri()) return;

    let cancelled = false;
    let unlisten: (() => void) | null = null;

    void (async () => {
      const { listen } = await import('@tauri-apps/api/event');
      const stop = await listen<LibraryAsset[]>('media-bridge://assets', (event) => {
        // store 还没 hydrate 时内存里是默认空态，这时候合并再持久化会把已有素材清掉；
        // 直接跳过即可 —— 记录已经在磁盘上，hydrate 时会读到。
        const store = useAssetLibraryStore.getState();
        if (!store.isHydrated) return;
        store.upsertAssets(event.payload ?? []);
      });
      if (cancelled) {
        stop();
        return;
      }
      unlisten = stop;
    })();

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // 外部 Agent（Codex / 豆包等）通过本机 MCP 服务调用画布工具时，由这里执行并回传结果。
  useEffect(() => {
    if (!isTauri()) return;

    let cancelled = false;
    let unlisten: (() => void) | null = null;

    void (async () => {
      try {
        const stop = await startMcpToolBridge();
        if (cancelled) {
          stop();
          return;
        }
        unlisten = stop;
      } catch (error) {
        console.warn('启动 MCP 画布工具桥失败', error);
      }
    })();

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    const unsubscribe = subscribeOpenGlobalErrorDialog((detail) => {
      setGlobalError(detail);
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    const unsubscribe = subscribeOpenSettingsDialog(({ category }) => {
      setSettingsInitialCategory(category ?? 'general');
      setShowSettings(true);
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof window.setTimeout> | null = null;

    const notifyFrontendReady = async (attempt = 1) => {
      if (cancelled) {
        return;
      }

      try {
        await invoke('frontend_ready');
      } catch (error) {
        if (cancelled) {
          return;
        }

        if (attempt === 1 || attempt % 10 === 0) {
          console.warn('failed to notify frontend readiness', error);
        }

        const retryDelayMs = Math.min(500, 80 * attempt);
        retryTimer = window.setTimeout(() => {
          void notifyFrontendReady(attempt + 1);
        }, retryDelayMs);
      }
    };

    requestAnimationFrame(() => {
      void notifyFrontendReady();
    });

    return () => {
      cancelled = true;
      if (retryTimer) {
        window.clearTimeout(retryTimer);
      }
    };
  }, []);

  // 启动时自动检测即梦 CLI：未安装则在后台静默自动安装（不阻塞 UI、不弹窗），
  // 安装成功后自动配置 executable（仅当原设置不可用时写入，尊重手动配置）；
  // 任何失败都不影响主流程，状态在 Settings 弹窗可见，保证"失败不致命"。
  useEffect(() => {
    if (!isTauri()) {
      return;
    }

    let cancelled = false;
    setJimengCliAutoInstallStatus({
      state: 'detecting',
      message: '',
      resolvedPath: null,
      detectedAt: Date.now(),
    });

    (async () => {
      try {
        const result = await jimengCliDetect(jimengCliExecutable);
        if (cancelled) {
          return;
        }
        if (result.found) {
          setJimengCliAutoInstallStatus({
            state: 'ready',
            message: '',
            resolvedPath: result.resolvedPath,
            detectedAt: Date.now(),
          });
          return;
        }
        // 未检测到：静默后台自动安装。
        setJimengCliAutoInstallStatus({
          state: 'detecting',
          message: '未检测到即梦 CLI，正在后台自动安装…',
          resolvedPath: null,
          detectedAt: Date.now(),
        });
        const install = await jimengCliInstall();
        if (cancelled) {
          return;
        }
        if (install.success && install.resolvedPath) {
          setJimengCliAutoInstallStatus({
            state: 'ready',
            message: install.message,
            resolvedPath: install.resolvedPath,
            detectedAt: Date.now(),
          });
          setJimengCliExecutable(install.resolvedPath);
        } else {
          setJimengCliAutoInstallStatus({
            state: 'failed',
            message: install.message || '自动安装未完成',
            resolvedPath: null,
            detectedAt: Date.now(),
          });
        }
      } catch (error) {
        if (cancelled) {
          return;
        }
        setJimengCliAutoInstallStatus({
          state: 'idle',
          message: error instanceof Error ? error.message : String(error),
          resolvedPath: null,
          detectedAt: Date.now(),
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [jimengCliExecutable, setJimengCliAutoInstallStatus, setJimengCliExecutable]);

  useEffect(() => {
    if (!isHydrated) {
      return;
    }

    let cancelled = false;
    const runUpdateCheck = async () => {
      if (!autoCheckAppUpdateOnLaunch) {
        return;
      }
      const result = await checkForUpdate();
      if (!cancelled && result.hasUpdate && result.latestVersion && enableUpdateDialog) {
        if (isUpdateVersionSuppressed(result.latestVersion)) {
          return;
        }
        setLatestVersion(result.latestVersion ?? '');
        setCurrentVersion(result.currentVersion ?? '');
        setShowUpdateDialog(true);
      }
    };

    void runUpdateCheck();
    return () => {
      cancelled = true;
    };
  }, [isHydrated, autoCheckAppUpdateOnLaunch, enableUpdateDialog]);

  /**
   * 即梦画布 CLI 的自动更新 —— 每次启动静默检查一次。
   *
   * 这个 CLI 升级会改命令名（1.5.0：`model list` → `model ls`）和必填参数，
   * 不跟版的表现是「模型列表空了、音色选不了」，用户不会想到是本地 CLI 太旧。
   * 更新成功后再拉一次模型目录，免得界面还挂着旧清单。
   * 失败静默（设置里有手动入口），启动流程不能因为它变慢或报错。
   */
  useEffect(() => {
    if (!isHydrated) {
      return;
    }
    let cancelled = false;
    void (async () => {
      const status = await runJimengCanvasAutoUpdate();
      if (cancelled || !status) {
        return;
      }
      // `updateAvailable` 在 apply 之后会被重新计算成 false，所以看 message 前缀判断是否真装上了。
      // 必须**强制**刷新目录：bootstrap 走 24h 缓存，刚升级完 CLI 也会原样返回旧清单，
      // 表现就是「CLI 提示已更新到 1.6.0，但新模型一个都没出来」。
      if (status.message.startsWith('已更新到')) {
        void refreshJimengCatalog();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isHydrated]);

  const handleManualCheckUpdate = async (): Promise<'has-update' | 'up-to-date' | 'failed'> => {
    const result = await checkForUpdate();
    if (!result.hasUpdate) {
      return result.error ? 'failed' : 'up-to-date';
    }

    setLatestVersion(result.latestVersion ?? '');
    setCurrentVersion(result.currentVersion ?? '');

    if (enableUpdateDialog) {
      setShowUpdateDialog(true);
    }

    return 'has-update';
  };

  const handleApplyIgnore = (mode: UpdateIgnoreMode) => {
    if (mode === 'forever-all') {
      setEnableUpdateDialog(false);
      return;
    }

    if (!latestVersion) {
      return;
    }

    suppressUpdateVersion(latestVersion, mode === 'today-version' ? 'today' : 'forever');
  };

  if (!isHydrated) {
    return (
      <ReactFlowProvider>
        {/*
          骨架屏：hydrate（读 SQLite 项目列表）完成前只挂一个纯色 div，窗口又是
          「加载完才 show」，用户看到的就是一整片空色块。给个极轻的标识 + 转圈，
          体感差别很大，成本只有几个 DOM 节点。
        */}
        <div className="flex h-full w-full items-center justify-center bg-bg-dark">
          <div className="flex flex-col items-center gap-3">
            <div className="h-6 w-6 animate-spin rounded-full border-2 border-text-muted/25 border-t-accent" />
            <span className="text-[11px] tracking-[0.35em] text-text-muted">LENTALK</span>
          </div>
        </div>
      </ReactFlowProvider>
    );
  }

  return (
    <ReactFlowProvider>
      <div className="w-full h-full flex flex-col bg-bg-dark">
        <TitleBar
          onSettingsClick={() => {
            setSettingsInitialCategory('general');
            setShowSettings(true);
          }}
          onBillingClick={() => setShowBilling(true)}
          showBackButton={!!currentProjectId}
          onBackClick={closeProject}
        />

        <main className="relative min-h-0 min-w-0 flex-1">
          <Routes>
            <Route path="/templates" element={<TemplatePage />} />
            <Route path="/templates/:templateId/graph" element={<TemplateGraphPage />} />
            <Route path="/templates/:templateId" element={<TemplateDetailPage />} />
            <Route path="*" element={currentProjectId ? <Canvas /> : <ProjectManager />} />
          </Routes>
        </main>

        <SettingsDialog
          isOpen={showSettings}
          onClose={() => setShowSettings(false)}
          initialCategory={settingsInitialCategory}
          onCheckUpdate={handleManualCheckUpdate}
        />
        <BillingDialog isOpen={showBilling} onClose={() => setShowBilling(false)} />
        <UpdateAvailableDialog
          isOpen={showUpdateDialog}
          onClose={() => setShowUpdateDialog(false)}
          latestVersion={latestVersion}
          currentVersion={currentVersion}
          onApplyIgnore={handleApplyIgnore}
        />
        <GlobalErrorDialog
          isOpen={Boolean(globalError)}
          title={globalError?.title ?? ''}
          message={globalError?.message ?? ''}
          details={globalError?.details}
          copyText={globalError?.copyText}
          onClose={() => setGlobalError(null)}
        />
      </div>
    </ReactFlowProvider>
  );
}

function App() {
  return (
    <HashRouter>
      <AppShell />
    </HashRouter>
  );
}

export default App;
