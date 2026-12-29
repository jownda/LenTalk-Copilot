import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { X, Eye, EyeOff, Pencil, Plus, Trash2, ChevronDown, ChevronRight, Terminal } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { buildCustomModelId, isAudioModelName, isChatCompletionModelName, isVideoGenerationModelName, useSettingsStore } from '@/stores/settingsStore';
import type { CustomApiCapabilities, CustomApiProvider } from '@/stores/settingsStore';
import { detectProviderCapabilities, fetchProviderModels, verifyProviderUrl, jimengCliLoginStart, jimengCliLoginCheck, jimengCliLogout, jimengCliInstall, jimengCliUpgradeCheck, jimengCliUpgrade, type JimengCliUpgradeStatus, jimengCliOpenLoginUrl, jimengCliOpenLoginWindow, jimengCliCloseLoginWindow } from '@/commands/ai';
import {
  formatProviderBalance,
  queryJimengCliCredit,
  queryProviderBalance,
  type JimengCliCredit,
  type ProviderBalance,
} from '@/commands/balance';
import { openUrl } from '@tauri-apps/plugin-opener';
import {
  chooseMediaOutputDir,
  cleanupUnreferencedMedia,
  loadMediaOutputDirSetting,
  migrateMediaOutputFiles,
  resolveDefaultMediaOutputDir,
  saveMediaOutputDir,
} from '@/commands/mediaOutput';
import { runExistingMediaLocalization } from '@/features/mediaMaintenance/localizeMedia';
import {
  chooseLibraryDirectory,
  migrateLibraryFiles,
  resolveLibraryDirectory,
  setLibraryDirectory,
  type LibraryDirectoryInfo,
} from '@/commands/assetLibrary';
import { applyAssetPathRemap } from '@/features/library/assetPathRemap';
import { useAssetLibraryStore } from '@/features/library/assetStore';
import {
  findRecommendedApiByBaseUrl,
  listVisibleRecommendedApis,
  visibleRecommendedApiIds,
  type RecommendedApi,
} from '@/features/settings/recommendedApis';
import { UiCheckbox, UiModal, UiSelect } from '@/components/ui';
import { OverlayLayerProvider } from '@/components/ui/overlayLayer';
import {
  UI_CONTENT_OVERLAY_INSET_CLASS,
  UI_DIALOG_TRANSITION_MS,
  UI_SETTINGS_LAYER_Z,
  UI_SETTINGS_OVERLAY_LAYER_Z,
} from '@/components/ui/motion';
import { useDialogTransition } from '@/components/ui/useDialogTransition';
import { listModelProviders } from '@/features/canvas/models';
import { refreshLegacyJimengCatalog } from '@/features/canvas/models/jimengCatalog';
import type { SettingsCategory } from '@/features/settings/settingsEvents';
import { WanCliSettings } from '@/features/settings/WanCliSettings';
import { JimengCanvasCliSettings } from '@/features/settings/JimengCanvasCliSettings';
import { JimengNovelCliSettings } from '@/features/settings/JimengNovelCliSettings';
import { CodexCliSettings } from '@/features/settings/CodexCliSettings';
import { McpServerSettings } from '@/features/settings/McpServerSettings';
import { RhtvCanvasSettings } from '@/features/settings/RhtvCanvasSettings';
import { RunningHubCliSettings } from '@/features/settings/RunningHubCliSettings';
import { isZhenjianProvider } from '@/commands/zhenjianApi';
import { formatApiKeyTail } from '@/features/settings/apiKeyTail';

const JIMENG_LOGIN_POLL_INTERVAL_MS = 3000;
// 授权码有效期约 10 分钟; 6 分钟封顶, 别等到过期后还在空转轮询。
const JIMENG_LOGIN_MAX_ATTEMPTS = 120;
/** 即梦网页端的视频生成页 —— 首次用某个模型时要在那里完成一次 AIGC 合规确认。 */
const JIMENG_SITE_URL = 'https://jimeng.jianying.com/ai-tool/generate/?type=video';

const JIMENG_LOGIN_NO_PERMISSION_MESSAGE = 'OAuth 授权成功，但当前账号没有 dreamina_cli 使用权限（仅限高级或高级以上的会员等级）。请升级会员后重试。';

interface SettingsDialogProps {
  isOpen: boolean;
  onClose: () => void;
  initialCategory?: SettingsCategory;
  onCheckUpdate?: () => Promise<'has-update' | 'up-to-date' | 'failed'>;
}

interface SettingsCheckboxCardProps {
  title: string;
  description: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}

const PROVIDER_REGISTER_URLS: Record<string, string> = {
  ppio: 'https://ppio.com/user/register?invited_by=WGY0DZ',
  grsai: 'https://grsai.com',
  kie: 'https://kie.ai?ref=eef20ef0b0595cad227d45b29c635f6c',
  fal: 'https://fal.ai',
};

const PROVIDER_GET_KEY_URLS: Record<string, string> = {
  ppio: 'https://ppio.com/settings/key-management',
  grsai: 'https://grsai.com/zh/dashboard/api-keys',
  kie: 'https://kie.ai/api-key',
  fal: 'https://fal.ai/dashboard/keys',
};

// 内置平台简介(原 provider-guide.md 引导面板的内容,直接写在对应模型卡片底下)
const PROVIDER_DESCRIPTIONS: Record<string, string> = {
  kie: '价格和稳定性都还不错,国内用户可以去账单页面申请一些优惠',
  ppio: '价格没啥优惠,但是比较稳定,该供应商仅支持 Nano Banana 2',
  fal: '比较适合国外用户,价格没啥优惠,但胜在稳定正规',
  grsai: '虽然价格便宜,但是不太稳定,如果一直报错,建议使用别的供应商。注意接入点的区别,不是所有接入点都便宜',
};

function SettingsCheckboxCard({
  title,
  description,
  checked,
  onCheckedChange,
}: SettingsCheckboxCardProps) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onCheckedChange(!checked)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onCheckedChange(!checked);
        }
      }}
      className="w-full rounded-lg border border-border-dark bg-bg-dark p-4 text-left transition-colors hover:border-[rgba(255,255,255,0.2)]"
    >
      <div className="flex items-start gap-3">
        <UiCheckbox
          checked={checked}
          onCheckedChange={(nextChecked) => onCheckedChange(nextChecked)}
          onClick={(event) => event.stopPropagation()}
          className="mt-0.5 shrink-0"
        />
        <div>
          <h3 className="text-sm font-medium text-text-dark">{title}</h3>
          <p className="mt-1 text-xs text-text-muted">{description}</p>
        </div>
      </div>
    </div>
  );
}

/** 把字节数写成人看的体积（清理结果里用）。 */
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  // 到了 MB 以上保留一位小数，否则大数字看着没概念。
  const digits = unitIndex >= 2 ? 1 : 0;
  return `${value.toFixed(digits)} ${units[unitIndex]}`;
}

export function SettingsDialog({
  isOpen,
  onClose,
  initialCategory = 'general',
  onCheckUpdate,
}: SettingsDialogProps) {
  const { t, i18n } = useTranslation();
  const {
    apiKeys,
    customApis,
    jimengCli,
    jimengCliAutoInstallStatus,
    showNodePrice,
    priceDisplayCurrencyMode,
    usdToCnyRate,
    uiRadiusPreset,
    themeTonePreset,
    accentColor,
    canvasEdgeRoutingMode,
    autoCheckAppUpdateOnLaunch,
    enableUpdateDialog,
    setProviderApiKey,
    setJimengCliExecutable,
    setJimengCliAutoInstallStatus,
    addCustomApi,
    updateCustomApi,
    removeCustomApi,
    setShowNodePrice,
    setPriceDisplayCurrencyMode,
    setUsdToCnyRate,
    setUiRadiusPreset,
    setThemeTonePreset,
    setAccentColor,
    setCanvasEdgeRoutingMode,
    setAutoCheckAppUpdateOnLaunch,
    setEnableUpdateDialog,
  } = useSettingsStore();
  const providers = useMemo(() => {
    const providerOrder = ['zhiniao', 'zhenjian', 'runninghub', 'runninghub-cn', 'modelscope'];
    const providerIndex = new Map(providerOrder.map((id, index) => [id, index]));
    // 密钥页展示内置推荐平台，帧间 API 也在这里提供专有链路配置。
    // 隐藏 ≠ 删除: 平台定义与链路仍完整保留在 registry / recommendedApis 中,
    // 自定义平台按 Base URL 依旧会命中对应链路(isZhiniao / isZzdh / isSub2Api 等)。
    const visibleProviderIds = new Set(visibleRecommendedApiIds);
    return (
      listModelProviders()
        .filter((provider) => !provider.id.startsWith('custom:'))
        .filter((provider) => visibleProviderIds.has(provider.id))
        .slice()
        .sort((left, right) => {
          const leftIndex = providerIndex.get(left.id) ?? Number.MAX_SAFE_INTEGER;
          const rightIndex = providerIndex.get(right.id) ?? Number.MAX_SAFE_INTEGER;
          return leftIndex - rightIndex;
        })
    );
  }, []);
  /** 「推荐平台」网格实际渲染的卡片(隐藏条目仍保留配置, 只是不展示)。 */
  const visibleRecommendedApis = useMemo(() => listVisibleRecommendedApis(), []);

  /** 推荐平台 id → 已连接的配置记录（按 Base URL 匹配）。 */
  /**
   * 同一个推荐平台历史上可能连着不止一条记录（重复「保存」会生成 `知鸟ai-23oa`
   * 这种带后缀的 id），而且第一条往往是空壳。
   * 取「模型最多、其次最新」的那条作为卡片代表：否则点「手动配置」会去编辑
   * 一条没有模型的旧记录，用户改完发现「没有效果」。
   */
  const pickPrimaryRecommendedMirror = useCallback((candidates: CustomApiProvider[]) => {
    const score = (api: CustomApiProvider) =>
      api.models.length + api.videoModels.length + api.audioModels.length + api.chatModels.length;
    return candidates.reduce((best, item) => {
      const diff = score(item) - score(best);
      if (diff !== 0) {
        return diff > 0 ? item : best;
      }
      return item.createdAt > best.createdAt ? item : best;
    });
  }, []);

  const connectedRecommendedApis = useMemo(() => {
    const buckets = new Map<string, CustomApiProvider[]>();
    for (const customApi of customApis) {
      const matched = findRecommendedApiByBaseUrl(customApi.baseUrl);
      if (!matched) continue;
      const bucket = buckets.get(matched.id);
      if (bucket) {
        bucket.push(customApi);
      } else {
        buckets.set(matched.id, [customApi]);
      }
    }
    return new Map(
      Array.from(buckets, ([id, list]) => [id, pickPrimaryRecommendedMirror(list)] as const)
    );
  }, [customApis, pickPrimaryRecommendedMirror]);
  /**
   * 推荐平台的配置记录仍复用统一的运行时模型注册，但不应在「自定义平台」重复展示。
   * 仅隐藏当前「推荐平台」实际展示的四个预设；其他推荐预设或手工配置保持可见。
   */
  const visibleCustomApis = useMemo(
    () => customApis.filter((api) => {
      const recommendedApi = findRecommendedApiByBaseUrl(api.baseUrl);
      return !recommendedApi || !visibleRecommendedApiIds.includes(recommendedApi.id);
    }),
    [customApis],
  );
  const [activeCategory, setActiveCategory] = useState<SettingsCategory>(initialCategory);
  const [localApiKeys, setLocalApiKeys] = useState<Record<string, string>>(apiKeys);
  const [localShowNodePrice, setLocalShowNodePrice] = useState(showNodePrice);
  const [localPriceDisplayCurrencyMode, setLocalPriceDisplayCurrencyMode] = useState(
    priceDisplayCurrencyMode
  );
  const [localUsdToCnyRate, setLocalUsdToCnyRate] = useState(String(usdToCnyRate));
  const [localUiRadiusPreset, setLocalUiRadiusPreset] = useState(uiRadiusPreset);
  const [localThemeTonePreset, setLocalThemeTonePreset] = useState(themeTonePreset);
  const [localAccentColor, setLocalAccentColor] = useState(accentColor);
  const [localCanvasEdgeRoutingMode, setLocalCanvasEdgeRoutingMode] = useState(canvasEdgeRoutingMode);
  const [localAutoCheckAppUpdateOnLaunch, setLocalAutoCheckAppUpdateOnLaunch] = useState(
    autoCheckAppUpdateOnLaunch
  );
  const [localEnableUpdateDialog, setLocalEnableUpdateDialog] = useState(enableUpdateDialog);
  // 生成媒体的落盘位置。空串 = 用默认位置（<系统下载文件夹>/LenTalk）。
  // 它存在 app_settings 表里而不是 settingsStore：Rust 每次落盘都要读它，
  // 放表里就不必把路径一路当参数传进每个落盘调用。
  const [localMediaOutputDir, setLocalMediaOutputDir] = useState('');
  const [defaultMediaOutputDir, setDefaultMediaOutputDir] = useState('');
  const [mediaOutputError, setMediaOutputError] = useState<string | null>(null);
  // 素材库位置：默认在 AppData 下，可改到别的盘（素材原文件通常几个 GB）。
  const [libraryDirInfo, setLibraryDirInfo] = useState<LibraryDirectoryInfo | null>(null);
  const [localLibraryDir, setLocalLibraryDir] = useState('');
  const [libraryDirError, setLibraryDirError] = useState<string | null>(null);
  const [libraryDirStatus, setLibraryDirStatus] = useState<string | null>(null);
  const [isSavingLibraryDir, setIsSavingLibraryDir] = useState(false);
  const [isMigratingLibrary, setIsMigratingLibrary] = useState(false);
  const [isLocalizingMedia, setIsLocalizingMedia] = useState(false);
  const [mediaLocalizeStatus, setMediaLocalizeStatus] = useState<string | null>(null);
  const [isMigratingMedia, setIsMigratingMedia] = useState(false);
  const [mediaMigrateStatus, setMediaMigrateStatus] = useState<string | null>(null);
  const [isCleaningMedia, setIsCleaningMedia] = useState(false);
  const [mediaCleanupStatus, setMediaCleanupStatus] = useState<string | null>(null);
  const [checkUpdateStatus, setCheckUpdateStatus] = useState<'' | 'checking' | 'has-update' | 'up-to-date' | 'failed'>('');
  const [revealedApiKeys, setRevealedApiKeys] = useState<Record<string, boolean>>({});
  // 推荐平台卡片上直接填 Key 的状态(只有正在连接的卡片会用到)。
  const [connectingRecommendedApiId, setConnectingRecommendedApiId] = useState<string | null>(null);
  const [recommendedApiKeyDraft, setRecommendedApiKeyDraft] = useState('');
  const [revealedRecommendedApiKey, setRevealedRecommendedApiKey] = useState(false);
  const [recommendedApiError, setRecommendedApiError] = useState<string | null>(null);
  // 已连接推荐平台卡片的余额(按推荐平台 id 缓存; 查不到的平台不会出现在这里)。
  const [providerBalances, setProviderBalances] = useState<Record<string, ProviderBalance>>({});
  const [providerBalanceLoading, setProviderBalanceLoading] = useState<Record<string, boolean>>({});
  // 已经查过的「平台 + Key」组合, 避免 customApis 每次变化都重发请求。
  const fetchedBalanceKeysRef = useRef<Set<string>>(new Set());
  const [expandedProviderIds, setExpandedProviderIds] = useState<Record<string, boolean>>({});
  const [recommendedApisExpanded, setRecommendedApisExpanded] = useState(false);
  /** CLI 工具组（即梦 / 即梦画布 / Wan / RunningHub / RHTV）默认折叠，点开才展开。 */
  const [cliToolsExpanded, setCliToolsExpanded] = useState(false);
  const [showJimengCliSettings, setShowJimengCliSettings] = useState(false);
  const [localJimengCliExecutable, setLocalJimengCliExecutable] = useState(jimengCli.executable);
  /** 升级即梦 CLI：状态就地存, 关掉弹窗即忘 —— 版本信息没有跨会话价值。 */
  const [jimengUpgradeStatus, setJimengUpgradeStatus] = useState<JimengCliUpgradeStatus | null>(null);
  const [jimengUpgradeBusy, setJimengUpgradeBusy] = useState<'idle' | 'checking' | 'upgrading'>('idle');
  const [jimengLoginState, setJimengLoginState] = useState<'idle' | 'opening' | 'polling' | 'success' | 'error'>('idle');
  const [jimengLoginInfo, setJimengLoginInfo] = useState<{ verificationUri: string; userCode: string; deviceCode: string } | null>(null);
  /** 本次授权是否走「切换账号」(决定重开授权页时仍用无痕窗口)。 */
  const jimengLoginForceRef = useRef(false);
  // 即梦 CLI 剩余积分(dreamina user_credit); 未登录或 CLI 不可用时保持 null。
  const [jimengCredit, setJimengCredit] = useState<JimengCliCredit | null>(null);
  const [jimengLoginMessage, setJimengLoginMessage] = useState('');
  const jimengLoginTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const jimengLoginCheckingRef = useRef(false);
  const jimengLoginProbeRef = useRef(false);
  /**
   * 每次发起登录自增，用来作废**上一轮**轮询的回调。
   *
   * 即梦的设备码是「一次一码、发新码即废旧码」：点第二次「登录/切换账号」后，
   * 上一轮那个还在飞行的 `checklogin` 会拿旧码回来报「登录已过期，请重新执行
   * dreamina login --headless」。而旧回调里的 `stopPolling()` 按 ref 清的是**当前**
   * 计时器 —— 于是新轮询被误杀，界面永远停在过期提示上。
   */
  const jimengLoginSeqRef = useRef(0);
  const customApiSectionRef = useRef<HTMLDivElement>(null);
  const [showAddCustomApi, setShowAddCustomApi] = useState(false);
  const [editingCustomApiId, setEditingCustomApiId] = useState<string | null>(null);
  const [customApiDraft, setCustomApiDraft] = useState({
    name: '',
    baseUrl: '',
    apiKey: '',
    modelsText: '',
    videoModelsText: '',
    audioModelsText: '',
    chatModelsText: '',
    requestMode: 'sync' as 'sync' | 'async',
    protocol: 'images' as 'images' | 'responses' | 'chat',
    referenceImageField: 'image' as 'image' | 'input_image' | 'images' | 'reference_images',
    referenceImageEncoding: 'data_url' as 'auto' | 'data_url' | 'raw_base64' | 'url',
    imageTransport: 'auto' as 'auto' | 'generations_json' | 'edits_multipart' | 'apimart_json',
    referenceAssetUploadUrl: '',
    referenceAssetUploadToken: '',
    modelPrices: {} as Record<string, number>,
    capabilities: undefined as CustomApiCapabilities | undefined,
  });
  const [customApiBusy, setCustomApiBusy] = useState<'idle' | 'testing' | 'fetching'>('idle');
  const [customApiStatus, setCustomApiStatus] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [isModelPickerOpen, setIsModelPickerOpen] = useState(false);
  const [modelPickerMediaType, setModelPickerMediaType] = useState<'image' | 'video' | 'audio' | 'chat'>('image');
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [pickedModels, setPickedModels] = useState<string[]>([]);
  const [modelPickerSearch, setModelPickerSearch] = useState('');
  const usableModelIds = useSettingsStore((state) => state.usableModelIds);
  const { shouldRender, isVisible } = useDialogTransition(isOpen, UI_DIALOG_TRANSITION_MS);

  /**
   * 把推荐平台的预设翻译成一条自定义平台记录。
   *
   * 抽成公共函数是因为两条路径共用它：卡片上直接「连接」落库，以及「手动配置」
   * 预填到下面的表单。两条路径必须产出同一套协议字段，否则同一个平台走两条路
   * 会得到不同的链路行为。
   */
  const buildCustomApiInputFromRecommended = useCallback(
    (api: RecommendedApi, apiKey: string): Omit<CustomApiProvider, 'id' | 'createdAt'> => ({
      name: api.name,
      baseUrl: api.baseUrl,
      apiKey: apiKey.trim(),
      models: api.models,
      videoModels: api.videoModels ?? [],
      audioModels: api.audioModels ?? [],
      chatModels: api.chatModels ?? [],
      requestMode: 'sync',
      protocol: api.imageConfig?.protocol ?? 'images',
      referenceImageField: api.imageConfig?.referenceImageField ?? 'image',
      referenceImageEncoding: api.imageConfig?.referenceImageEncoding ?? 'auto',
      imageTransport: api.imageConfig?.imageTransport ?? 'auto',
      modelPrices: {},
      capabilities: api.videoConfig ? {
        detectedAt: Date.now(),
        detectionSource: 'manual',
        confidence: 'high',
        imageProtocol: 'unknown',
        imageReferenceField: 'unknown',
        imageReferenceEncoding: 'unknown',
        imageTransport: 'unknown',
        videoSubmitPath: api.videoConfig.submitPath,
        videoQueryPath: api.videoConfig.queryPath,
        videoReferenceEncoding: api.videoConfig.referenceEncoding,
        taskProtocol: 'generic',
        videoTransport: api.videoConfig.transport,
        ...(api.videoConfig.transportByModel ? { videoTransports: api.videoConfig.transportByModel } : {}),
      } : undefined,
    }),
    []
  );

  /**
   * 推荐卡片上点「保存」：将预设连接写入统一运行时配置。
   *
   * 推荐平台不会出现在下方「自定义平台」列表；该列表只保留用户手工添加的平台。
   * 已经存在的同 Base URL 条目走更新，避免重复配置。
   */
  const connectRecommendedApi = useCallback(
    (api: RecommendedApi, apiKey: string, existing?: CustomApiProvider) => {
      const payload = buildCustomApiInputFromRecommended(api, apiKey);
      if (existing) {
        updateCustomApi(existing.id, payload);
      } else {
        addCustomApi(payload);
      }
      setConnectingRecommendedApiId(null);
      setRecommendedApiKeyDraft('');
      setRevealedRecommendedApiKey(false);
      setRecommendedApiError(null);
    },
    [addCustomApi, buildCustomApiInputFromRecommended, updateCustomApi]
  );

  /**
   * 断开推荐平台：移除其运行时配置，推荐预设本身不动。
   *
   * 同一个 baseUrl 的重复记录一起清掉 —— 「断开」的语义是整个平台断开，
   * 只删一条会留下无法在界面里删除的残留（自定义平台列表里它被隐藏）。
   */
  const disconnectRecommendedApi = useCallback(
    (existing: CustomApiProvider) => {
      const recommended = findRecommendedApiByBaseUrl(existing.baseUrl);
      const targets = recommended
        ? customApis.filter(
            (api) => findRecommendedApiByBaseUrl(api.baseUrl)?.id === recommended.id
          )
        : [existing];
      for (const target of targets) removeCustomApi(target.id);
      setConnectingRecommendedApiId(null);
      setRecommendedApiKeyDraft('');
      setRecommendedApiError(null);
    },
    [customApis, removeCustomApi]
  );

  /** 校验后连接：Key 为空只提示、不落库,避免在列表里留下一条没有密钥的空平台。 */
  const handleConfirmConnectRecommendedApi = useCallback(
    (api: RecommendedApi, existing?: CustomApiProvider) => {
      if (!recommendedApiKeyDraft.trim()) {
        setRecommendedApiError(t('settings.recommendedApisKeyRequired'));
        return;
      }
      connectRecommendedApi(api, recommendedApiKeyDraft, existing);
    },
    [connectRecommendedApi, recommendedApiKeyDraft, t]
  );

  /**
   * 查询推荐平台的余额（已连接的卡片上展示）。
   *
   * 查不到（平台没有额度接口 / Key 失效 / 网络不通）就把结果清掉、不渲染徽章 ——
   * 余额是顺带信息，显示一个猜出来的数字比不显示更糟。
   */
  const refreshRecommendedApiBalance = useCallback(
    async (api: RecommendedApi, credentials: { baseUrl: string; apiKey: string }) => {
      if (!api.balanceKind || !credentials.apiKey.trim()) {
        return;
      }
      setProviderBalanceLoading((previous) => ({ ...previous, [api.id]: true }));
      try {
        const balance = await queryProviderBalance(
          api.balanceKind,
          credentials.baseUrl,
          credentials.apiKey
        );
        setProviderBalances((previous) => ({ ...previous, [api.id]: balance }));
      } catch {
        setProviderBalances((previous) => {
          const next = { ...previous };
          delete next[api.id];
          return next;
        });
      } finally {
        setProviderBalanceLoading((previous) => ({ ...previous, [api.id]: false }));
      }
    },
    []
  );

  /** 查询即梦 CLI 剩余积分（`dreamina user_credit`）；查不到就清空、不显示。 */
  const refreshJimengCredit = useCallback(async (executable: string) => {
    try {
      const credit = await queryJimengCliCredit(executable.trim() || 'dreamina');
      setJimengCredit(credit);
      return credit;
    } catch {
      setJimengCredit(null);
      return null;
    }
  }, []);

  /** 打开密钥页时，给已连接的推荐平台补一次余额，顺手取一次即梦 CLI 积分。 */
  useEffect(() => {
    if (!isOpen || activeCategory !== 'providers') {
      return;
    }
    for (const api of visibleRecommendedApis) {
      const connected = connectedRecommendedApis.get(api.id);
      if (!api.balanceKind || !connected?.apiKey.trim()) {
        continue;
      }
      // 同一平台换了 Key 要重查, 但只要 Key 没变就不重复请求。
      const cacheKey = `${api.id}:${connected.apiKey}`;
      if (fetchedBalanceKeysRef.current.has(cacheKey)) {
        continue;
      }
      fetchedBalanceKeysRef.current.add(cacheKey);
      void refreshRecommendedApiBalance(api, connected);
    }
    // 即梦 CLI 的积分也直接显示在密钥页的卡片上, 不必打开弹窗才看得到。
    const jimengCacheKey = `jimeng-cli:${jimengCli.executable}`;
    if (!fetchedBalanceKeysRef.current.has(jimengCacheKey)) {
      fetchedBalanceKeysRef.current.add(jimengCacheKey);
      void refreshJimengCredit(jimengCli.executable);
    }
  }, [
    activeCategory,
    connectedRecommendedApis,
    isOpen,
    jimengCli.executable,
    refreshJimengCredit,
    refreshRecommendedApiBalance,
    visibleRecommendedApis,
  ]);

  /**
   * 推荐卡片上「手动配置」：把平台送到下面的自定义平台表单,需要改协议 / 模型 / 价格时用。
   *
   * 已经连上的平台(传 existing)**直接进「编辑」状态并优先用记录里的字段** —— 尤其 apiKey。
   * 之前的实现固定 `apiKey: ''` 且总是新建,导致刚在卡片上填过 Key 的用户点一次手动配置
   * 又要重填一遍,保存下去还会多出一条重复平台。
   * 没连上时才按预设预填(此时本来就没有 Key 可带)。
   */
  const applyRecommendedApi = useCallback((api: RecommendedApi, existing?: CustomApiProvider) => {
    setEditingCustomApiId(existing?.id ?? null);
    setCustomApiDraft({
      name: existing?.name ?? api.name,
      baseUrl: existing?.baseUrl ?? api.baseUrl,
      apiKey: existing?.apiKey ?? '',
      modelsText: (existing?.models ?? api.models).join('\n'),
      videoModelsText: (existing?.videoModels ?? api.videoModels ?? []).join('\n'),
      audioModelsText: (existing?.audioModels ?? api.audioModels ?? []).join('\n'),
      chatModelsText: (existing?.chatModels ?? api.chatModels ?? []).join('\n'),
      requestMode: existing?.requestMode ?? 'sync',
      protocol: existing?.protocol ?? api.imageConfig?.protocol ?? 'images',
      referenceImageField: existing?.referenceImageField ?? api.imageConfig?.referenceImageField ?? 'image',
      referenceImageEncoding:
        existing?.referenceImageEncoding ?? api.imageConfig?.referenceImageEncoding ?? 'auto',
      imageTransport: existing?.imageTransport ?? api.imageConfig?.imageTransport ?? 'auto',
      referenceAssetUploadUrl: existing?.referenceAssetUploadUrl ?? '',
      referenceAssetUploadToken: existing?.referenceAssetUploadToken ?? '',
      modelPrices: existing?.modelPrices ?? {},
      capabilities: existing?.capabilities ?? (api.videoConfig ? {
        detectedAt: Date.now(),
        detectionSource: 'manual',
        confidence: 'high',
        imageProtocol: 'unknown',
        imageReferenceField: 'unknown',
        imageReferenceEncoding: 'unknown',
        imageTransport: 'unknown',
        videoSubmitPath: api.videoConfig.submitPath,
        videoQueryPath: api.videoConfig.queryPath,
        videoReferenceEncoding: api.videoConfig.referenceEncoding,
        taskProtocol: 'generic',
        videoTransport: api.videoConfig.transport,
        ...(api.videoConfig.transportByModel ? { videoTransports: api.videoConfig.transportByModel } : {}),
      } : undefined),
    });
    setShowAddCustomApi(true);
    setCustomApiStatus(null);
    // 滚动到自定义平台表单,让用户看到已预填内容
    requestAnimationFrame(() => {
      customApiSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }, []);

  const openJimengCliSettings = useCallback(() => {
    setLocalJimengCliExecutable(jimengCli.executable);
    setShowJimengCliSettings(true);
  }, [jimengCli.executable]);

  // 打开设置时只探测本地登录态，不会发起新的授权或打开浏览器。
  // 用 `user_credit` 探测是**只读**的: 旧的 `login --headless` 探测在未登录时会顺手
  // 申请一个没人用的 device_code, 既多一次网络往返, 又会在服务端堆积待授权会话。
  const probeJimengLoginStatus = useCallback(async (executable: string) => {
    const value = executable.trim() || 'dreamina';
    if (jimengLoginProbeRef.current) {
      return;
    }
    jimengLoginProbeRef.current = true;
    try {
      const credit = await refreshJimengCredit(value);
      if (credit) {
        setJimengLoginState('success');
        setJimengLoginMessage('已登录即梦账号');
      } else {
        setJimengLoginState('idle');
        setJimengLoginMessage('');
      }
    } catch {
      // CLI 未安装或当前不可用时不覆盖设置弹窗，用户点击登录后再显示具体错误。
      setJimengLoginState('idle');
      setJimengLoginMessage('');
    } finally {
      jimengLoginProbeRef.current = false;
    }
  }, [refreshJimengCredit]);

  useEffect(() => {
    if (!showJimengCliSettings) {
      return;
    }
    void probeJimengLoginStatus(localJimengCliExecutable);
  }, [showJimengCliSettings, probeJimengLoginStatus]);

  // 组件卸载/关闭时清理登录轮询
  useEffect(() => {
    return () => {
      // 关闭设置后，飞行中的 checklogin 回调必须一起失效，否则它会用一句
      // 「登录已过期」把重开后的界面又打成错误态。
      jimengLoginSeqRef.current += 1;
      if (jimengLoginTimerRef.current) {
        clearInterval(jimengLoginTimerRef.current);
        jimengLoginTimerRef.current = null;
      }
      jimengLoginCheckingRef.current = false;
    };
  }, []);

  /**
   * 申请登录材料(设备码/授权链接)。
   * 正常路径**不做前置 CLI 检测**: `dreamina` 单次冷启动实测 4 秒以上, 先检测再登录等于白等一轮。
   * 只有真的报「启动不了」时才自动安装并重试一次。
   */
  const requestJimengLoginMaterial = useCallback(
    async (initialExecutable: string, force: boolean) => {
      try {
        return await jimengCliLoginStart(initialExecutable, { force });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const cliUnavailable = /无法启动|未找到|无法解析|not found|cannot find|could not find/i.test(
          message
        );
        if (!cliUnavailable) {
          throw error;
        }
        setJimengLoginMessage('未检测到可用的即梦 CLI，正在自动安装（约 1-2 分钟）…');
        const install = await jimengCliInstall();
        if (!install.success || !install.resolvedPath) {
          throw new Error(`未检测到即梦 CLI 且自动安装失败：${install.message || '请手动安装'}`);
        }
        setJimengCliExecutable(install.resolvedPath);
        setLocalJimengCliExecutable(install.resolvedPath);
        return await jimengCliLoginStart(install.resolvedPath, { force });
      }
    },
    [setJimengCliExecutable, setLocalJimengCliExecutable]
  );

  /**
   * 打开即梦授权页, 逐级兜底: 应用内独立 WebView 窗口 → 无痕浏览器 → 系统默认浏览器。
   * `resetSession` 只在「切换账号」第一次打开时为 true: 重建一份干净会话。
   * 重新打开同一个授权页时必须为 false —— 否则会把用户刚登录好的会话清掉。
   */
  const openJimengAuthPage = useCallback(
    async (
      uri: string,
      options: { privateMode: boolean; resetSession: boolean }
    ): Promise<string> => {
      try {
        const result = await jimengCliOpenLoginWindow(uri, {
          resetSession: options.resetSession,
        });
        if (result.opened) {
          return options.resetSession
            ? '（已在应用内打开干净的登录窗口，可直接登录要切换的账号）'
            : '（已在应用内打开登录窗口）';
        }
      } catch {
        // 内置窗口不可用（少见）时继续往下兜底。
      }
      try {
        const opened = await jimengCliOpenLoginUrl(uri, { privateMode: options.privateMode });
        if (opened.opened) {
          return `（已用 ${opened.browser ?? '浏览器'} 无痕窗口打开）`;
        }
      } catch {
        // 同上。
      }
      try {
        await openUrl(uri);
      } catch {
        return `请在浏览器手动打开: ${uri}`;
      }
      return options.privateMode ? '（请在打开的页面里先「切换账号」再确认授权）' : '';
    },
    []
  );

  /**
   * 一键登录即梦: 获取设备码 → 自动打开浏览器 → 轮询登录结果。
   * `force=true` 走「切换账号」: 先清本地 OAuth 记录强制发新材料, 并用**干净会话**打开授权页
   * —— 设备码授权认的是打开页面那个会话里登录的即梦账号, 复用旧会话会直接把旧账号授出去。
   */
  const startJimengLogin = useCallback(async (force = false) => {
    const executable = localJimengCliExecutable.trim() || 'dreamina';
    jimengLoginForceRef.current = force;
    setJimengLoginState('opening');
    setJimengLoginMessage(
      force
        ? '正在为「切换账号」重新申请授权，请稍候…'
        : '正在获取授权链接，稍后会自动打开浏览器，通常需要几秒钟，请稍候…'
    );
    setJimengLoginInfo(null);
    if (force) {
      // 换号后旧账号的积分不再有意义, 先清掉避免误读。
      setJimengCredit(null);
    }
    if (jimengLoginTimerRef.current) {
      clearInterval(jimengLoginTimerRef.current);
      jimengLoginTimerRef.current = null;
    }
    // 作废上一轮的回调：它可能正带着已被新码废掉的 device_code 在飞行中。
    const seq = (jimengLoginSeqRef.current += 1);
    // 不再「先检测再登录」—— 即梦 CLI 单次冷启动实测 4 秒多, 检测一次纯属白等。
    // 改成直接申请授权材料, 只有真正报「启动不了」时才去检测/安装再重试一次。
    try {
      const result = await requestJimengLoginMaterial(executable, force);
      // 申请材料期间用户可能又点了一次；此时这一份材料已经作废，直接丢弃。
      if (seq !== jimengLoginSeqRef.current) return;
      if (!result.needAuth) {
        setJimengLoginState('success');
        setJimengLoginMessage(result.message || '已登录即梦账号');
        void refreshJimengCredit(executable);
        return;
      }
      if (!result.verificationUri || !result.userCode || !result.deviceCode) {
        throw new Error(result.message || '无法获取登录信息，请确认 CLI 已安装且可执行');
      }
      setJimengLoginInfo({
        verificationUri: result.verificationUri,
        userCode: result.userCode,
        deviceCode: result.deviceCode,
      });
      // 打开授权页: 优先应用内独立窗口, 失败再退到无痕/默认浏览器。
      const authNote = await openJimengAuthPage(result.verificationUri, {
        privateMode: force,
        resetSession: force,
      });
      if (seq !== jimengLoginSeqRef.current) return;
      setJimengLoginMessage(`等待授权完成…${authNote}`);
      setJimengLoginState('polling');

      const deviceCode = result.deviceCode;
      let attempts = 0;
      jimengLoginTimerRef.current = setInterval(async () => {
        // 上一轮的计时器可能还没被 clear 掉（回调已在队列里），带着旧码的错误结果
        // 绝不能影响本轮的状态。
        if (seq !== jimengLoginSeqRef.current) return;
        // A CLI keyring write can take longer than the polling interval. Do
        // not overlap checklogin processes, otherwise concurrent OAuth saves
        // can make the CLI report "store unavailable".
        if (jimengLoginCheckingRef.current) return;
        jimengLoginCheckingRef.current = true;
        attempts += 1;
        const stopPolling = () => {
          // 只允许本轮结束自己的计时器。旧轮次的回调若在这里清表，会把新一轮
          // 刚建好的计时器一起清掉 —— 界面就永远停在「登录已过期」上了。
          if (seq !== jimengLoginSeqRef.current) return;
          if (jimengLoginTimerRef.current) {
            clearInterval(jimengLoginTimerRef.current);
            jimengLoginTimerRef.current = null;
          }
        };
        try {
          const check = await jimengCliLoginCheck(executable, deviceCode);
          // 结果回来时，用户可能已经点了新的一次登录；这一份已经作废，丢弃。
          if (seq !== jimengLoginSeqRef.current) return;
          if (check.message.includes('使用权限') || check.message.includes('没有权限')) {
            stopPolling();
            setJimengLoginState('error');
            setJimengLoginMessage(JIMENG_LOGIN_NO_PERMISSION_MESSAGE);
            return;
          }
          if (check.success) {
            stopPolling();
            setJimengLoginState('success');
            setJimengLoginMessage(
              force ? '已切换到新账号，授权完成' : check.message || '登录成功'
            );
            // 授权已完成, 内置登录窗口没有继续开着的必要。
            void jimengCliCloseLoginWindow().catch(() => {});
            // 刚登录进来才拿得到积分/用户 ID —— 顺手把账号尾号写进提示, 切号是否生效一眼可辨。
            void refreshJimengCredit(executable).then((credit) => {
              if (credit?.userId) {
                setJimengLoginMessage(
                  `${force ? '已切换到新账号' : '登录成功'}（账号 …${credit.userId.slice(-6)}）`
                );
              }
            });
            return;
          }
          const lower = check.message.toLowerCase();
          if (lower.includes('fail') || lower.includes('expired') || lower.includes('invalid') || check.message.includes('过期') || check.message.includes('失效')) {
            stopPolling();
            setJimengLoginState('error');
            setJimengLoginMessage(check.message || '登录失败，请重试');
            return;
          }
          if (attempts >= JIMENG_LOGIN_MAX_ATTEMPTS) {
            stopPolling();
            setJimengLoginState('error');
            setJimengLoginMessage('等待授权超时。若已在浏览器完成授权，可在终端手动执行: dreamina login checklogin --device_code=<设备码>');
            return;
          }
          setJimengLoginMessage(`等待浏览器授权完成…（已等待 ${attempts * (JIMENG_LOGIN_POLL_INTERVAL_MS / 1000)} 秒）`);
        } catch (error) {
          // 旧轮次的失败（多半就是「登录已过期」）不能污染本轮界面。
          if (seq !== jimengLoginSeqRef.current) return;
          const errorMessage = error instanceof Error ? error.message : String(error);
          const errorLower = errorMessage.toLowerCase();
          const pendingError = errorLower.includes('not logged in') || errorLower.includes('pending') || errorLower.includes('waiting') || errorMessage.includes('未登录') || errorMessage.includes('等待') || errorMessage.includes('尚未');
          const permissionDenied = errorMessage.includes('使用权限') || errorMessage.includes('没有权限');
          if (permissionDenied) {
            stopPolling();
            setJimengLoginState('error');
            setJimengLoginMessage(JIMENG_LOGIN_NO_PERMISSION_MESSAGE);
            return;
          }
          const terminalError = !pendingError && (errorLower.includes('expired') || errorLower.includes('invalid') || errorLower.includes('fail') || errorMessage.includes('过期') || errorMessage.includes('失效') || errorMessage.includes('失败') || errorMessage.includes('未找到') || errorMessage.includes('无法启动'));
          if (attempts >= JIMENG_LOGIN_MAX_ATTEMPTS) {
            stopPolling();
            setJimengLoginState('error');
            setJimengLoginMessage('等待授权超时。若已在浏览器完成授权，可在终端手动执行: dreamina login checklogin --device_code=<设备码>');
          } else if (terminalError) {
            stopPolling();
            setJimengLoginState('error');
            // 即梦的设备码「一次一码、发新码即废旧码」：这条原文几乎总是重复点击导致的，
            // 直接照抄给用户只会让他一直重试同一个死循环，这里翻成人话 + 下一步。
            setJimengLoginMessage(
              errorMessage.includes('登录已过期')
                ? '这次授权码已失效：每点一次「登录 / 切换账号」都会发放新码并作废上一个（等超过 10 分钟也会失效）。请重新点一次，然后在弹出的窗口里一次完成授权，中间不要再点。'
                : errorMessage
            );
          } else {
            setJimengLoginMessage('等待浏览器授权完成…（已等待 ' + (attempts * (JIMENG_LOGIN_POLL_INTERVAL_MS / 1000)) + ' 秒）');
          }
        } finally {
          // 只有本轮才能释放防重入闸门，否则会和下一轮的请求叠在一起。
          if (seq === jimengLoginSeqRef.current) {
            jimengLoginCheckingRef.current = false;
          }
        }
      }, JIMENG_LOGIN_POLL_INTERVAL_MS);
    } catch (error) {
      if (seq !== jimengLoginSeqRef.current) return;
      setJimengLoginState('error');
      setJimengLoginMessage(error instanceof Error ? error.message : String(error));
    }
  }, [localJimengCliExecutable, refreshJimengCredit, setJimengCliExecutable, setLocalJimengCliExecutable]);

  /**
   * 打开即梦网页端的视频生成页。
   * 首次使用某个模型时后端会回 `AigcComplianceConfirmationRequired`（ret=4010），
   * 任务在提交接口就被拒、不会创建也不会扣费 —— 必须先在网页端用**同一个账号**
   * 完成一次合规确认，CLI 才能提交。
   */
  const openJimengSite = useCallback(async () => {
    try {
      await jimengCliOpenLoginWindow(JIMENG_SITE_URL, {
        resetSession: false,
        title: '即梦网页',
      });
    } catch {
      try {
        await openUrl(JIMENG_SITE_URL);
      } catch {
        setJimengLoginMessage(`请手动在浏览器打开: ${JIMENG_SITE_URL}`);
      }
    }
  }, []);

  /**
   * 用系统默认浏览器打开同一个授权页。
   * 第三方登录（抖音等）在 WebView 里被风控拦下时的逃生口 —— device_code 不变, 在浏览器里
   * 完成授权后这边的轮询照样能收到。
   */
  const openJimengAuthInBrowser = useCallback(async () => {
    if (!jimengLoginInfo) {
      return;
    }
    try {
      await openUrl(jimengLoginInfo.verificationUri);
      setJimengLoginMessage('已在系统浏览器中打开授权页，完成后这里会自动更新');
    } catch {
      setJimengLoginMessage(`请在浏览器手动打开: ${jimengLoginInfo.verificationUri}`);
    }
  }, [jimengLoginInfo]);

  /** 重新打开授权页(polling 中窗口被关掉 / 找不到窗口时用)。复用当前会话, 不清登录态。 */
  const reopenJimengAuthPage = useCallback(async () => {
    if (!jimengLoginInfo) {
      return;
    }
    const note = await openJimengAuthPage(jimengLoginInfo.verificationUri, {
      privateMode: jimengLoginForceRef.current,
      resetSession: false,
    });
    setJimengLoginMessage(`等待授权完成…${note}`);
  }, [jimengLoginInfo, openJimengAuthPage]);

    const handleJimengLogout = useCallback(() => {
    setJimengLoginState('idle');
    setJimengLoginInfo(null);
    // 退出登录后积分不再代表当前账号, 直接清掉。
    setJimengCredit(null);
    setJimengLoginMessage('已退出登录');
    void jimengCliCloseLoginWindow().catch(() => {});
    void jimengCliLogout(localJimengCliExecutable).catch((error) => {
      setJimengLoginState('error');
      setJimengLoginMessage(error instanceof Error ? error.message : String(error));
    });
  }, [localJimengCliExecutable]);

  const saveJimengCliSettings = useCallback(() => {
    setJimengCliExecutable(localJimengCliExecutable);
    setShowJimengCliSettings(false);
  }, [localJimengCliExecutable, setJimengCliExecutable]);

  /** 自动安装即梦 CLI：失败不致命，只写用户目录；安装成功后自动探测本地登录态。 */
  const handleAutoInstallJimengCli = useCallback(async () => {
    if (jimengCliAutoInstallStatus.state === 'installing') {
      return;
    }
    setJimengCliAutoInstallStatus({
      state: 'installing',
      message: t('settings.jimengCliAutoInstalling'),
      resolvedPath: null,
      detectedAt: Date.now(),
    });
    try {
      const result = await jimengCliInstall();
      setJimengCliAutoInstallStatus({
        state: result.success ? 'ready' : 'failed',
        message: result.message,
        resolvedPath: result.resolvedPath,
        detectedAt: Date.now(),
      });
      if (result.success) {
        if (result.resolvedPath) {
          setJimengCliExecutable(result.resolvedPath);
          setLocalJimengCliExecutable(result.resolvedPath);
        }
        // 安装成功后 CLI 才可用，重新探测本地登录态。
        void probeJimengLoginStatus(result.resolvedPath ?? localJimengCliExecutable);
      }
    } catch (error) {
      setJimengCliAutoInstallStatus({
        state: 'failed',
        message: error instanceof Error ? error.message : String(error),
        resolvedPath: null,
        detectedAt: Date.now(),
      });
    }
  }, [jimengCliAutoInstallStatus.state, setJimengCliAutoInstallStatus, t, probeJimengLoginStatus, localJimengCliExecutable]);

  /** 检查即梦 CLI 更新：只读。CLI 每次启动要联网自检, 单次约 20 秒, 所以只在点击时跑。 */
  const handleCheckJimengCliUpgrade = useCallback(async () => {
    if (jimengUpgradeBusy !== 'idle') {
      return;
    }
    setJimengUpgradeBusy('checking');
    try {
      const status = await jimengCliUpgradeCheck(localJimengCliExecutable);
      setJimengUpgradeStatus(status);
    } catch (error) {
      setJimengUpgradeStatus({
        supported: true,
        currentVersion: '',
        latestVersion: '',
        releaseDate: '',
        releaseNotes: '',
        targetPath: null,
        upToDate: false,
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setJimengUpgradeBusy('idle');
    }
  }, [jimengUpgradeBusy, localJimengCliExecutable]);

  /** 下载官方最新版并替换当前二进制；旧文件备份为 `.bak`, 失败可原样拷回。 */
  const handleJimengCliUpgrade = useCallback(async () => {
    if (jimengUpgradeBusy !== 'idle') {
      return;
    }
    setJimengUpgradeBusy('upgrading');
    try {
      const result = await jimengCliUpgrade(localJimengCliExecutable);
      setJimengUpgradeStatus({
        supported: true,
        currentVersion: result.currentVersion,
        latestVersion: result.latestVersion,
        releaseDate: '',
        releaseNotes: result.backupPath ? `备份: ${result.backupPath}` : '',
        targetPath: result.resolvedPath,
        upToDate: result.success,
        message: result.message,
      });
      if (result.resolvedPath) {
        setLocalJimengCliExecutable(result.resolvedPath);
      }
      // 换过二进制, 登录态要重新确认；同时强制重拉旧 CLI 的型号清单
      // （CLI 升级后 `-h` 与型号集合可能都变了，不刷新的话下拉里还是旧清单）。
      if (result.updated) {
        void probeJimengLoginStatus(result.resolvedPath ?? localJimengCliExecutable);
        void refreshLegacyJimengCatalog();
      }
    } catch (error) {
      setJimengUpgradeStatus({
        supported: true,
        currentVersion: '',
        latestVersion: '',
        releaseDate: '',
        releaseNotes: '',
        targetPath: null,
        upToDate: false,
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setJimengUpgradeBusy('idle');
    }
  }, [jimengUpgradeBusy, localJimengCliExecutable, probeJimengLoginStatus]);

  /** 验证链接:仅检查 Base URL 是否可达(不需要 Key) */
  const handleVerifyCustomUrl = useCallback(async () => {
    const baseUrl = customApiDraft.baseUrl.trim().replace(/\/+$/, '');
    if (!baseUrl) {
      setCustomApiStatus({ type: 'err', text: t('settings.customApiTestNeedUrl') });
      return;
    }
    setCustomApiBusy('testing');
    setCustomApiStatus(null);
    try {
      const result = await verifyProviderUrl(baseUrl);
      setCustomApiStatus(
        result.ok
          ? { type: 'ok', text: t('settings.customApiUrlOk', { status: result.status }) }
          : { type: 'err', text: t('settings.customApiUrlFailed', { status: result.status }) }
      );
    } catch (error) {
      setCustomApiStatus({
        type: 'err',
        text: `${t('settings.customApiUrlFailed2')} ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      setCustomApiBusy('idle');
    }
  }, [customApiDraft.baseUrl, t]);

  /** 验证协议:带 Key 调 /v1/models,检测 OpenAI 兼容 */
  /** 拉取平台模型列表并打开对应媒体类型的模型选择弹窗。 */
  const handleFetchModels = useCallback(async (mediaType: 'image' | 'video' | 'audio' | 'chat') => {
    const baseUrl = customApiDraft.baseUrl.trim().replace(/\/+$/, '');
    if (!baseUrl) {
      setCustomApiStatus({ type: 'err', text: t('settings.customApiTestNeedUrl') });
      return;
    }
    setCustomApiBusy('fetching');
    setCustomApiStatus(null);
    try {
      const { models, prices } = await fetchProviderModels(baseUrl, customApiDraft.apiKey.trim());
      if (prices && Object.keys(prices).length > 0) {
        setCustomApiDraft((previous) => ({
          ...previous,
          modelPrices: { ...previous.modelPrices, ...prices },
        }));
        // 编辑已保存的平台时立即落库，避免用户拉取模型后未再次点击“保存”
        // 导致节点注册表仍看不到官方价格。
        if (editingCustomApiId) {
          const currentApi = useSettingsStore.getState().customApis.find(
            (api) => api.id === editingCustomApiId,
          );
          updateCustomApi(editingCustomApiId, {
            modelPrices: { ...(currentApi?.modelPrices ?? {}), ...prices },
          });
        }
      }
      if (models.length === 0) {
        setCustomApiStatus({ type: 'err', text: t('settings.customApiNoModels', '未从平台拉取到模型') });
        return;
      }
      const videoModelIds = new Set(
        customApiDraft.videoModelsText
          .split(/[\n,]/)
          .map((model) => model.trim().toLowerCase())
          .filter(Boolean)
      );
      const audioModelIds = new Set(
        customApiDraft.audioModelsText
          .split(/[\n,]/)
          .map((model) => model.trim().toLowerCase())
          .filter(Boolean)
      );
      const isZhenjian = isZhenjianProvider('', baseUrl);
      const targetModels = models.filter(
        (model) => isZhenjian && (mediaType === 'image' || mediaType === 'video')
          ? true
          : mediaType === 'video'
          ? isVideoGenerationModelName(model)
          : mediaType === 'audio'
            ? isAudioModelName(model)
            : mediaType === 'chat'
              ? isChatCompletionModelName(model)
              : !videoModelIds.has(model.trim().toLowerCase())
                && !audioModelIds.has(model.trim().toLowerCase())
                && !isVideoGenerationModelName(model)
                && !isAudioModelName(model)
                && !isChatCompletionModelName(model)
      );
      setFetchedModels(targetModels);
      const existing = new Set(
        (mediaType === 'video'
          ? customApiDraft.videoModelsText
          : mediaType === 'audio'
            ? customApiDraft.audioModelsText
            : mediaType === 'chat'
              ? customApiDraft.chatModelsText
              : customApiDraft.modelsText)
          .split(/[\n,]/)
          .map((model) => model.trim())
          .filter(Boolean)
      );
      setPickedModels(targetModels.filter((model) => existing.has(model)));
      setModelPickerSearch('');
      setModelPickerMediaType(mediaType);
      setIsModelPickerOpen(true);
    } catch (error) {
      setCustomApiStatus({
        type: 'err',
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setCustomApiBusy('idle');
    }
  }, [
    customApiDraft.apiKey,
    customApiDraft.baseUrl,
    customApiDraft.modelsText,
    customApiDraft.videoModelsText,
    customApiDraft.audioModelsText,
    customApiDraft.chatModelsText,
    editingCustomApiId,
    updateCustomApi,
    t,
  ]);

  const togglePickedModel = useCallback((model: string) => {
    setPickedModels((previous) =>
      previous.includes(model)
        ? previous.filter((item) => item !== model)
        : [...previous, model]
    );
  }, []);

  const confirmPickedModels = useCallback(() => {
    const field =
      modelPickerMediaType === 'video'
        ? 'videoModels'
        : modelPickerMediaType === 'audio'
          ? 'audioModels'
          : modelPickerMediaType === 'chat'
            ? 'chatModels'
            : 'models';
    const textField =
      modelPickerMediaType === 'video'
        ? 'videoModelsText'
        : modelPickerMediaType === 'audio'
          ? 'audioModelsText'
          : modelPickerMediaType === 'chat'
            ? 'chatModelsText'
            : 'modelsText';
    setCustomApiDraft((previous) => ({ ...previous, [textField]: pickedModels.join('\n') }));
    setIsModelPickerOpen(false);
    // 编辑已保存的平台时立即落库：这类平台的卡片由「推荐平台」接管展示，
    // 光改表单看不出任何变化，用户会以为「选了模型没效果」。
    // 与上面「拉取模型」顺手写价格是同一套做法。
    if (editingCustomApiId) {
      updateCustomApi(editingCustomApiId, { [field]: pickedModels });
      setCustomApiStatus({
        type: 'ok',
        text: t('settings.customApiModelsAppliedSaved', {
          count: pickedModels.length,
          defaultValue: '已保存所选模型（{{count}} 个）',
        }),
      });
    } else {
      setCustomApiStatus({
        type: 'ok',
        text: t('settings.customApiModelsApplied', '已应用所选模型（点「保存」落库）'),
      });
    }
  }, [editingCustomApiId, modelPickerMediaType, pickedModels, t, updateCustomApi]);

  const filteredFetchedModels = useMemo(() => {
    const keyword = modelPickerSearch.trim().toLowerCase();
    if (!keyword) {
      return fetchedModels;
    }
    return fetchedModels.filter((model) => model.toLowerCase().includes(keyword));
  }, [fetchedModels, modelPickerSearch]);

  const handleSelectAllPickedModels = useCallback(() => {
    setPickedModels(filteredFetchedModels);
  }, [filteredFetchedModels]);

  const handleClearPickedModels = useCallback(() => {
    setPickedModels([]);
  }, []);

  const handleTestCustomApi = useCallback(async () => {
    const baseUrl = customApiDraft.baseUrl.trim().replace(/\/+$/, '');
    const apiKey = customApiDraft.apiKey.trim();
    if (!baseUrl) {
      setCustomApiStatus({ type: 'err', text: t('settings.customApiTestNeedUrl') });
      return;
    }
    setCustomApiBusy('testing');
    setCustomApiStatus(null);
    try {
      const result = await detectProviderCapabilities(baseUrl, apiKey);
      // 「验证协议」只做协议探测：不写模型清单（那是「拉取模型」的职责），
      // 否则用户手填/手选的模型会被一次探测悄悄覆盖掉。
      setCustomApiDraft((previous) => {
        // 探测结果优先; 但探测为低置信度 images 默认且用户已手动选择 chat/responses
        // 时保留用户选择(OPTIONS 探测常被网关中间件统一响应, 不足以推翻手动配置)。
        const detectedProtocol = result.capabilities.imageProtocol === 'responses'
          ? 'responses'
          : result.capabilities.imageProtocol === 'chat' ? 'chat' : 'images';
        const keepManualProtocol =
          result.capabilities.confidence !== 'high'
          && detectedProtocol === 'images'
          && (previous.protocol === 'chat' || previous.protocol === 'responses');
        return {
          ...previous,
          // 能力探测只确认协议和编码，不足以证明平台支持任务查询；保持同步默认。
          protocol: keepManualProtocol ? previous.protocol : detectedProtocol,
          referenceImageField: result.capabilities.imageReferenceField === 'input_image'
            ? 'input_image'
            : result.capabilities.imageReferenceField === 'images' ? 'images' : 'image',
          referenceImageEncoding: result.capabilities.imageReferenceEncoding === 'raw_base64'
            ? 'raw_base64'
            : result.capabilities.imageReferenceEncoding === 'url' ? 'url' : 'data_url',
          imageTransport: result.capabilities.imageTransport === 'generations_json'
            || result.capabilities.imageTransport === 'edits_multipart'
            || result.capabilities.imageTransport === 'apimart_json'
            ? result.capabilities.imageTransport
            : previous.imageTransport,
          capabilities: result.capabilities,
          modelPrices: result.modelPrices
            ? { ...previous.modelPrices, ...result.modelPrices }
            : previous.modelPrices,
        };
      });
      const encodingLabel = result.capabilities.imageReferenceEncoding === 'raw_base64'
        ? 'Base64'
        : result.capabilities.imageReferenceEncoding === 'url'
          ? 'URL'
          : result.capabilities.imageReferenceEncoding === 'multipart'
            ? 'Multipart'
            : 'Data URL';
      const protocolLabel = result.capabilities.imageProtocol === 'responses'
        ? '/v1/responses'
        : result.capabilities.imageProtocol === 'chat'
          ? '/v1/chat/completions'
          : result.capabilities.imageProtocol === 'images'
            ? '/v1/images/generations'
            : '未识别';
      const transportLabel = result.capabilities.imageTransport === 'generations_json'
        ? '/v1/images/generations JSON'
        : result.capabilities.imageTransport === 'edits_multipart'
          ? '/v1/images/edits Multipart'
          : result.capabilities.imageTransport === 'apimart_json'
            ? 'APIMart image_urls'
            : '未确定';
      const confidenceLabel = result.capabilities.confidence === 'high' ? '高' : '低（仅非计费探测）';
      setCustomApiStatus({
        type: 'ok',
        text: t('settings.customApiTestOk', {
          protocol: protocolLabel,
          field: result.capabilities.imageReferenceField,
          encoding: encodingLabel,
          transport: transportLabel,
          confidence: confidenceLabel,
        }),
      });
    } catch (error) {
      setCustomApiStatus({
        type: 'err',
        text: `${t('settings.customApiTestFailed')} ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      setCustomApiBusy('idle');
    }
  }, [customApiDraft.apiKey, customApiDraft.baseUrl, t]);

  const startEditCustomApi = useCallback((id: string) => {
    const api = useSettingsStore.getState().customApis.find((item) => item.id === id);
    if (!api) {
      return;
    }
    setEditingCustomApiId(id);
    setCustomApiDraft({
      name: api.name,
      baseUrl: api.baseUrl,
      apiKey: api.apiKey,
      modelsText: api.models.join('\n'),
      videoModelsText: api.videoModels.join('\n'),
      audioModelsText: (api.audioModels ?? []).join('\n'),
      chatModelsText: (api.chatModels ?? []).join('\n'),
      requestMode: api.requestMode,
      protocol: api.protocol,
      referenceImageField: api.referenceImageField ?? 'image',
      referenceImageEncoding: api.referenceImageEncoding ?? 'auto',
      imageTransport: api.imageTransport ?? 'auto',
      referenceAssetUploadUrl: api.referenceAssetUploadUrl ?? '',
      referenceAssetUploadToken: api.referenceAssetUploadToken ?? '',
      modelPrices: api.modelPrices ?? {},
      capabilities: api.capabilities,
    });
    setShowAddCustomApi(true);
  }, []);

  const resetCustomApiForm = useCallback(() => {
    setShowAddCustomApi(false);
    setEditingCustomApiId(null);
    setCustomApiDraft({
      name: '',
      baseUrl: '',
      apiKey: '',
      modelsText: '',
      videoModelsText: '',
      audioModelsText: '',
      chatModelsText: '',
      requestMode: 'sync',
      protocol: 'images',
      referenceImageField: 'image',
      referenceImageEncoding: 'data_url',
      imageTransport: 'auto',
      referenceAssetUploadUrl: '',
      referenceAssetUploadToken: '',
      modelPrices: {},
      capabilities: undefined,
    });
  }, []);

  const submitCustomApi = useCallback(() => {
    const name = customApiDraft.name.trim();
    const baseUrl = customApiDraft.baseUrl.trim().replace(/\/+$/, '');
    const models = customApiDraft.modelsText
      .split(/[\n,]/)
      .map((model) => model.trim())
      .filter(Boolean);
    const videoModels = customApiDraft.videoModelsText
      .split(/[\n,]/)
      .map((model) => model.trim())
      .filter(Boolean);
    // 音频模型：仍按名称启发式过滤，避免把手填的图片模型挪走。
    const audioModels = customApiDraft.audioModelsText
      .split(/[\n,]/)
      .map((model) => model.trim())
      .filter(Boolean)
      .filter((model) => isAudioModelName(model));
    const chatModels = customApiDraft.chatModelsText
      .split(/[\n,]/)
      .map((model) => model.trim())
      .filter(Boolean)
      .filter((model) => isChatCompletionModelName(model));
    const videoModelIds = new Set(videoModels.map((model) => model.toLowerCase()));
    const audioModelIds = new Set(audioModels.map((model) => model.toLowerCase()));
    const chatModelIds = new Set(chatModels.map((model) => model.toLowerCase()));
    const imageModels = models.filter(
      (model) =>
        !videoModelIds.has(model.toLowerCase()) &&
        !audioModelIds.has(model.toLowerCase()) &&
        !chatModelIds.has(model.toLowerCase()) &&
        !isVideoGenerationModelName(model) &&
        !isAudioModelName(model) &&
        !isChatCompletionModelName(model)
    );
    // 不满足条件时以前是静默 return，用户点了「新增平台」看起来毫无反应。
    // 现在把缺什么直接说出来。
    if (!name) {
      setCustomApiStatus({ type: 'err', text: t('settings.customApiErrNeedName', '请先填写平台名称') });
      return;
    }
    if (!baseUrl) {
      setCustomApiStatus({
        type: 'err',
        text: t('settings.customApiErrNeedUrl', '请先填写接口地址（Base URL）'),
      });
      return;
    }
    if (
      models.length === 0 &&
      videoModels.length === 0 &&
      audioModels.length === 0 &&
      chatModels.length === 0
    ) {
      setCustomApiStatus({
        type: 'err',
        text: t('settings.customApiErrNeedModel', '请先填入或拉取至少一个模型'),
      });
      return;
    }
    if (editingCustomApiId) {
      updateCustomApi(editingCustomApiId, {
        name,
        baseUrl,
        apiKey: customApiDraft.apiKey.trim(),
        models: imageModels,
        videoModels,
        audioModels,
        chatModels,
        requestMode: customApiDraft.requestMode,
        protocol: customApiDraft.protocol,
        referenceImageField: customApiDraft.referenceImageField,
        referenceImageEncoding: customApiDraft.referenceImageEncoding,
        imageTransport: customApiDraft.imageTransport,
        referenceAssetUploadUrl: customApiDraft.referenceAssetUploadUrl.trim(),
        referenceAssetUploadToken: customApiDraft.referenceAssetUploadToken.trim(),
        modelPrices: customApiDraft.modelPrices,
        capabilities: customApiDraft.capabilities,
      });
    } else {
      addCustomApi({
        name,
        baseUrl,
        apiKey: customApiDraft.apiKey.trim(),
        models: imageModels,
        videoModels,
        audioModels,
        chatModels,
        requestMode: customApiDraft.requestMode,
        protocol: customApiDraft.protocol,
        referenceImageField: customApiDraft.referenceImageField,
        referenceImageEncoding: customApiDraft.referenceImageEncoding,
        imageTransport: customApiDraft.imageTransport,
        referenceAssetUploadUrl: customApiDraft.referenceAssetUploadUrl.trim(),
        referenceAssetUploadToken: customApiDraft.referenceAssetUploadToken.trim(),
        modelPrices: customApiDraft.modelPrices,
        capabilities: customApiDraft.capabilities,
      });
    }
    resetCustomApiForm();
  }, [addCustomApi, customApiDraft, editingCustomApiId, resetCustomApiForm, t, updateCustomApi]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setLocalApiKeys(apiKeys);
    // 每次打开设置都收起「推荐平台填 Key」的临时状态，避免上次填一半的内容残留。
    setConnectingRecommendedApiId(null);
    setRecommendedApiKeyDraft('');
    setRecommendedApiError(null);
    setLocalShowNodePrice(showNodePrice);
    setLocalPriceDisplayCurrencyMode(priceDisplayCurrencyMode);
    setLocalUsdToCnyRate(String(usdToCnyRate));
    setLocalUiRadiusPreset(uiRadiusPreset);
    setLocalThemeTonePreset(themeTonePreset);
    setLocalAccentColor(accentColor);
    setLocalCanvasEdgeRoutingMode(canvasEdgeRoutingMode);
    setLocalAutoCheckAppUpdateOnLaunch(autoCheckAppUpdateOnLaunch);
    setLocalEnableUpdateDialog(enableUpdateDialog);
    setCheckUpdateStatus('');
    setRevealedApiKeys({});

    // 落盘位置不在 settingsStore 里，得单独从 app_settings 表读；
    // 同时取一次默认值，好在输入框里当作 placeholder 显示。
    setMediaOutputError(null);
    void (async () => {
      try {
        const [configured, fallback] = await Promise.all([
          loadMediaOutputDirSetting(),
          resolveDefaultMediaOutputDir(),
        ]);
        setLocalMediaOutputDir(configured);
        setDefaultMediaOutputDir(fallback);
      } catch (error) {
        console.warn('[SettingsDialog] 读取默认落盘位置失败', error);
      }
    })();

    // 素材库位置同理：不在 settingsStore 里，单独从 app_settings 读。
    setLibraryDirError(null);
    setLibraryDirStatus(null);
    void (async () => {
      try {
        const info = await resolveLibraryDirectory();
        setLibraryDirInfo(info);
        // 输入框只在「自定义」时填值；用默认位置时留空、由占位符显示默认路径。
        setLocalLibraryDir(info.isCustom ? info.root : '');
      } catch (error) {
        console.warn('[SettingsDialog] 读取素材库位置失败', error);
      }
    })();

    // 面板内的弹窗/表单状态也要复位：设置面板只是 return null，state 并不会随关闭清空。
    // 不重置的话，上次没关干净的「新增/编辑平台」弹窗会在下次打开设置、切到「密钥」时自己弹出来。
    setShowAddCustomApi(false);
    setEditingCustomApiId(null);
    setCustomApiStatus(null);
    setIsModelPickerOpen(false);
    setShowJimengCliSettings(false);
  }, [
    isOpen,
  ]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    setActiveCategory(initialCategory);
  }, [initialCategory, isOpen]);

  /**
   * 切换设置分类时收起面板内的临时弹窗与表单。
   *
   * 这些弹窗的 JSX 只挂在「密钥」分类下，但开关它们是独立的 state。切分类时若不复位，
   * 上次留在打开状态的「编辑平台」表单就会跟着新分类一起弹出来 —— 表现为
   * "点一下「密钥」就自己蹦出一个编辑页面"。
   */
  useEffect(() => {
    setShowAddCustomApi(false);
    setEditingCustomApiId(null);
    setCustomApiStatus(null);
    setIsModelPickerOpen(false);
    setShowJimengCliSettings(false);
  }, [activeCategory]);

  /** 用系统目录选择器挑落盘位置；只挑不改，真正落库在「保存」时。 */
  const handleChooseMediaOutputDir = useCallback(async () => {
    try {
      const picked = await chooseMediaOutputDir();
      if (!picked) return;
      setLocalMediaOutputDir(picked);
      setMediaOutputError(null);
    } catch (error) {
      setMediaOutputError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  /**
   * 把存量节点/模板里指向第三方临时链接的素材搬回本地。
   *
   * 会**先把界面上（可能刚改过、还没保存）的落盘位置落库** —— 否则刚下载下来的文件
   * 会写进旧目录，用户在自己选的文件夹里找不到。路径不合法时直接报错退出，
   * 不会留下改一半的中间状态。
   */
  const handleLocalizeExistingMedia = useCallback(async () => {
    if (isLocalizingMedia) return;
    setIsLocalizingMedia(true);
    setMediaLocalizeStatus(null);
    try {
      await saveMediaOutputDir(localMediaOutputDir);
      const report = await runExistingMediaLocalization({
        onProgress: ({ phase, label, done, total }) => {
          setMediaLocalizeStatus(
            t('settings.mediaLocalizeProgress', {
              phase:
                phase === 'templates'
                  ? t('settings.mediaLocalizePhaseTemplates')
                  : t('settings.mediaLocalizePhaseProjects'),
              label: label || '—',
              done: Math.min(done + 1, total),
              total,
            }),
          );
        },
      });
      setMediaLocalizeStatus(
        report.failed.length > 0
          ? t('settings.mediaLocalizeDonePartial', {
              localized: report.localized,
              templates: report.templatesChanged,
              projects: report.projectsChanged,
              failed: report.failed.length,
            })
          : t('settings.mediaLocalizeDone', {
              localized: report.localized,
              templates: report.templatesChanged,
              projects: report.projectsChanged,
            }),
      );
    } catch (error) {
      setMediaLocalizeStatus(
        t('settings.mediaLocalizeFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setIsLocalizingMedia(false);
    }
  }, [isLocalizingMedia, localMediaOutputDir, t]);

  /**
   * 把旧落盘位置里的素材复制到当前位置。
   *
   * 与本地化同样：**先把界面上（可能刚改过、还没保存）的位置落库**，否则迁移目标还是旧值，
   * 用户会在自己刚选的文件夹里找不到东西。
   *
   * 是复制不是移动 —— 画布/工程里存的是绝对路径，文件离开旧目录那些引用立刻失效。
   */
  const handleMigrateMediaOutputFiles = useCallback(async () => {
    if (isMigratingMedia) return;
    setIsMigratingMedia(true);
    setMediaMigrateStatus(null);
    try {
      await saveMediaOutputDir(localMediaOutputDir);
      const report = await migrateMediaOutputFiles();
      const size = formatBytes(report.copiedBytes);
      setMediaMigrateStatus(
        report.failedFiles > 0
          ? t('settings.mediaMigrateDonePartial', {
              sources: report.sourceRoots.length,
              files: report.copiedFiles,
              size,
              skipped: report.skippedFiles,
              failed: report.failedFiles,
            })
          : t('settings.mediaMigrateDone', {
              sources: report.sourceRoots.length,
              files: report.copiedFiles,
              size,
              skipped: report.skippedFiles,
            }),
      );
    } catch (error) {
      setMediaMigrateStatus(
        t('settings.mediaMigrateFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setIsMigratingMedia(false);
    }
  }, [isMigratingMedia, localMediaOutputDir, t]);

  /** 保存素材库位置（只影响之后导入的素材，已有文件不搬）。 */
  const handleSaveLibraryDir = useCallback(async () => {
    if (isSavingLibraryDir) return;
    setIsSavingLibraryDir(true);
    setLibraryDirError(null);
    setLibraryDirStatus(null);
    try {
      const info = await setLibraryDirectory(localLibraryDir.trim());
      setLibraryDirInfo(info);
      setLocalLibraryDir(info.isCustom ? info.root : '');
      setLibraryDirStatus(t('settings.libraryDirSaved', { path: info.root }));
    } catch (error) {
      setLibraryDirError(error instanceof Error ? error.message : String(error));
    } finally {
      setIsSavingLibraryDir(false);
    }
  }, [isSavingLibraryDir, localLibraryDir, t]);

  /**
   * 把已有素材搬进当前素材库位置。
   *
   * 两步：Rust 侧只做**复制**（旧文件保留，避免中途失败丢素材），返回旧→新路径映射；
   * 前端再用这个映射改写素材记录、画布节点、工程与模板里的引用 —— 少改任何一处，
   * 那些地方就会指向一个已经不存在的路径，表现为白屏。
   */
  const handleMigrateLibrary = useCallback(async () => {
    if (isMigratingLibrary) return;
    setIsMigratingLibrary(true);
    setLibraryDirError(null);
    setLibraryDirStatus(null);
    try {
      // 先把输入框里的位置落库，迁移才会复制到「用户刚填的那个目录」。
      const info = await setLibraryDirectory(localLibraryDir.trim());
      setLibraryDirInfo(info);
      setLocalLibraryDir(info.isCustom ? info.root : '');

      const report = await migrateLibraryFiles();
      const pathMap = new Map(
        Object.entries(report.pathMap).filter(([from, to]) => from && to && from !== to),
      );

      if (pathMap.size > 0) {
        const store = useAssetLibraryStore.getState();
        const assets = store.assets.map((asset) => {
          const next = { ...asset };
          const mappedSource = pathMap.get(asset.sourcePath);
          if (mappedSource) next.sourcePath = mappedSource;
          const mappedPreview = asset.previewImageUrl
            ? pathMap.get(asset.previewImageUrl)
            : undefined;
          if (mappedPreview) next.previewImageUrl = mappedPreview;
          return next;
        });
        useAssetLibraryStore.getState().upsertAssets(assets);
        await applyAssetPathRemap(pathMap);
      }

      setLibraryDirStatus(
        report.failed.length > 0
          ? t('settings.libraryDirMigrateDonePartial', {
              files: report.copiedFiles,
              skipped: report.skippedFiles,
              failed: report.failed.length,
            })
          : t('settings.libraryDirMigrateDone', {
              files: report.copiedFiles,
              skipped: report.skippedFiles,
            }),
      );
    } catch (error) {
      setLibraryDirError(error instanceof Error ? error.message : String(error));
    } finally {
      setIsMigratingLibrary(false);
    }
  }, [isMigratingLibrary, localLibraryDir, t]);

  /**
   * 把落盘目录里已经没人引用的文件清掉（图片/视频/音频都清）。
   *
   * 未被引用的文件先移进 `.quarantine`，放满保留期才真正删除 —— 所以这一步的即时收益
   * 显示为「移出多少」，而「释放多少」是暂存区里过期被删掉的部分。
   */
  const handleCleanupMedia = useCallback(async () => {
    if (isCleaningMedia) return;
    setIsCleaningMedia(true);
    setMediaCleanupStatus(null);
    try {
      const report = await cleanupUnreferencedMedia();
      const movedText = t('settings.mediaCleanupMoved', {
        count: report.quarantinedFileCount,
        size: formatBytes(report.quarantinedBytes),
      });
      const purgedText = t('settings.mediaCleanupPurged', {
        count: report.purgedFileCount,
        size: formatBytes(report.purgedBytes),
      });
      if (report.quarantinedFileCount === 0 && report.purgedFileCount === 0) {
        setMediaCleanupStatus(t('settings.mediaCleanupNothing'));
      } else {
        setMediaCleanupStatus(t('settings.mediaCleanupDone', { moved: movedText, purged: purgedText }));
      }
    } catch (error) {
      setMediaCleanupStatus(
        t('settings.mediaCleanupFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setIsCleaningMedia(false);
    }
  }, [isCleaningMedia, t]);

  const handleSave = useCallback(() => {
    // 落盘位置先保存：它是唯一会失败的一项（路径要建得出来、写得进去）。
    // 放到最后才做的话，路径报错时其余设置已经写进去了、弹窗却还开着，
    // 用户会以为整次保存都没生效。失败就把错误留在弹窗里，不关。
    void saveMediaOutputDir(localMediaOutputDir).then(
      () => {
        providers.forEach((provider) => {
          setProviderApiKey(provider.id, localApiKeys[provider.id] ?? '');
        });
        setShowNodePrice(localShowNodePrice);
        setPriceDisplayCurrencyMode(localPriceDisplayCurrencyMode);
        setUsdToCnyRate(Number(localUsdToCnyRate));
        setUiRadiusPreset(localUiRadiusPreset);
        setThemeTonePreset(localThemeTonePreset);
        setAccentColor(localAccentColor);
        setCanvasEdgeRoutingMode(localCanvasEdgeRoutingMode);
        setAutoCheckAppUpdateOnLaunch(localAutoCheckAppUpdateOnLaunch);
        setEnableUpdateDialog(localEnableUpdateDialog);
        onClose();
      },
      (error: unknown) => {
        setMediaOutputError(error instanceof Error ? error.message : String(error));
      },
    );
  }, [
    localApiKeys,
    localMediaOutputDir,
    localShowNodePrice,
    localPriceDisplayCurrencyMode,
    localUsdToCnyRate,
    localUiRadiusPreset,
    localThemeTonePreset,
    localAccentColor,
    localCanvasEdgeRoutingMode,
    localAutoCheckAppUpdateOnLaunch,
    localEnableUpdateDialog,
    providers,
    setProviderApiKey,
    setShowNodePrice,
    setPriceDisplayCurrencyMode,
    setUsdToCnyRate,
    setUiRadiusPreset,
    setThemeTonePreset,
    setAccentColor,
    setCanvasEdgeRoutingMode,
    setAutoCheckAppUpdateOnLaunch,
    setEnableUpdateDialog,
    onClose,
  ]);

  const handleCheckUpdate = useCallback(async () => {
    if (!onCheckUpdate) {
      return;
    }

    setCheckUpdateStatus('checking');
    const status = await onCheckUpdate();
    setCheckUpdateStatus(status);
  }, [onCheckUpdate]);

  if (!shouldRender) return null;

  return (
    // 面板内部的弹窗/下拉都会被 portal 到 body, 默认层级低于面板自身,
    // 会被面板整个遮住(表现为"点了没反应")。这里把面板层级传下去, 内部浮层自动抬到面板之上。
    <OverlayLayerProvider value={UI_SETTINGS_OVERLAY_LAYER_Z}>
      <div
        className={`fixed ${UI_CONTENT_OVERLAY_INSET_CLASS} flex items-center justify-center`}
        style={{ zIndex: UI_SETTINGS_LAYER_Z }}
      >
      <div
        className={`absolute inset-0 bg-black/90 transition-opacity duration-200 ${isVisible ? 'opacity-100' : 'opacity-0'}`}
        onClick={onClose}
      />
      <div className="relative w-[min(96vw,1120px)]">
        <div
          className={`relative mx-auto h-[500px] w-[700px] overflow-hidden rounded-lg border border-border-dark bg-surface-dark shadow-xl transition-opacity duration-200 ${isVisible ? 'opacity-100' : 'opacity-0'} flex`}
        >
          {/* Close button */}
          <button
            onClick={onClose}
            className="absolute top-3 right-3 p-1 hover:bg-bg-dark rounded transition-colors z-10"
          >
            <X className="w-5 h-5 text-text-muted" />
          </button>

          {/* Sidebar */}
          <div className="w-[180px] bg-bg-dark border-r border-border-dark flex flex-col">
            <div className="px-4 py-4">
              <span className="text-xs font-medium text-text-muted uppercase tracking-wider">
                {t('settings.title')}
              </span>
            </div>

            <nav className="flex-1">
              <button
                onClick={() => setActiveCategory('general')}
                className={`
                w-full flex items-center gap-3 px-4 py-2.5 text-left
                transition-colors
                ${activeCategory === 'general'
                    ? 'bg-accent/10 text-text-dark border-l-2 border-accent'
                    : 'text-text-muted hover:bg-bg-dark hover:text-text-dark'
                  }
              `}
              >
                <span className="text-sm">{t('settings.general')}</span>
              </button>

              <button
                onClick={() => setActiveCategory('providers')}
                className={`
                w-full flex items-center gap-3 px-4 py-2.5 text-left
                transition-colors
                ${activeCategory === 'providers'
                    ? 'bg-accent/10 text-text-dark border-l-2 border-accent'
                    : 'text-text-muted hover:bg-bg-dark hover:text-text-dark'
                  }
              `}
              >
                <span className="text-sm">{t('settings.providers')}</span>
              </button>

              <button
                onClick={() => setActiveCategory('appearance')}
                className={`
                w-full flex items-center gap-3 px-4 py-2.5 text-left
                transition-colors
                ${activeCategory === 'appearance'
                    ? 'bg-accent/10 text-text-dark border-l-2 border-accent'
                    : 'text-text-muted hover:bg-bg-dark hover:text-text-dark'
                  }
              `}
              >
                <span className="text-sm">{t('settings.appearance')}</span>
              </button>

              <button
                onClick={() => setActiveCategory('pricing')}
                className={`
                w-full flex items-center gap-3 px-4 py-2.5 text-left
                transition-colors
                ${activeCategory === 'pricing'
                    ? 'bg-accent/10 text-text-dark border-l-2 border-accent'
                    : 'text-text-muted hover:bg-bg-dark hover:text-text-dark'
                  }
              `}
              >
                <span className="text-sm">{t('settings.pricing')}</span>
              </button>
            </nav>
          </div>

          {/* Content */}
          <div className="flex-1 flex flex-col">
            {activeCategory === 'providers' && (
              <>
                <div className="px-6 py-5 border-b border-border-dark">
                  <h2 className="text-lg font-semibold text-text-dark">
                    {t('settings.providers')}
                  </h2>
                  <p className="text-sm text-text-muted mt-1">
                    {t('settings.providersDesc')}
                  </p>
                </div>

                <div className="ui-scrollbar flex-1 space-y-4 overflow-y-auto p-6">
                  {/* 内置平台折叠卡片已并入下方「推荐平台」网格 */}

                  {/* 推荐平台(可折叠) */}
                  <div className="rounded-lg border border-border-dark bg-bg-dark/60 p-4">
                    <button
                      type="button"
                      onClick={() => setRecommendedApisExpanded((previous) => !previous)}
                      className="flex w-full items-center justify-between gap-3 text-left transition-colors hover:opacity-80"
                    >
                      <div>
                        <h3 className="text-sm font-medium text-text-dark">
                          {t('settings.recommendedApisTitle')}
                        </h3>
                        <p className="mt-0.5 text-xs text-text-muted">
                          {t('settings.recommendedApisDesc')}
                        </p>
                      </div>
                      {recommendedApisExpanded ? (
                        <ChevronDown className="h-4 w-4 shrink-0 text-text-muted" />
                      ) : (
                        <ChevronRight className="h-4 w-4 shrink-0 text-text-muted" />
                      )}
                    </button>

                    {recommendedApisExpanded && (
                    <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {/* 内置平台(折叠卡片,点击展开配置密钥) */}
                      {providers.map((provider) => {
                        const displayName = i18n.language.startsWith('zh') ? provider.label : provider.name;
                        const isRevealed = Boolean(revealedApiKeys[provider.id]);
                        const isExpanded = Boolean(expandedProviderIds[provider.id]);
                        const hasConfiguredKey = Boolean((localApiKeys[provider.id] ?? '').trim());
                        const hasRegisterLinks =
                          Boolean(PROVIDER_REGISTER_URLS[provider.id]) && Boolean(PROVIDER_GET_KEY_URLS[provider.id]);

                        return (
                          <div key={provider.id} className="overflow-hidden rounded-md border border-border-dark bg-bg-dark">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedProviderIds((previous) => ({
                                  ...previous,
                                  [provider.id]: !isExpanded,
                                }))
                              }
                              className="flex w-full items-start justify-between gap-2 px-3 py-2.5 text-left transition-colors hover:bg-bg-dark/70"
                            >
                              <div className="min-w-0">
                                <div className="flex items-center gap-2">
                                  <span className="truncate text-xs font-medium text-text-dark">{displayName}</span>
                                  <span
                                    className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                                      hasConfiguredKey
                                        ? 'bg-emerald-500/15 text-emerald-400'
                                        : 'bg-bg-dark text-text-muted/60'
                                    }`}
                                  >
                                    {hasConfiguredKey
                                      ? t('settings.providerConfigured')
                                      : t('settings.providerNotConfigured')}
                                  </span>
                                  {hasConfiguredKey && (
                                    <span
                                      className="shrink-0 font-mono text-[10px] tracking-wide text-text-muted/70"
                                      title={t('settings.apiKeyTailHint')}
                                    >
                                      {formatApiKeyTail(localApiKeys[provider.id])}
                                    </span>
                                  )}
                                </div>
                                {PROVIDER_DESCRIPTIONS[provider.id] && (
                                  <p className="mt-1 text-[10px] leading-4 text-text-muted/80">
                                    {PROVIDER_DESCRIPTIONS[provider.id]}
                                  </p>
                                )}
                              </div>
                              {isExpanded ? (
                                <ChevronDown className="mt-0.5 h-3.5 w-3.5 shrink-0 text-text-muted" />
                              ) : (
                                <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-text-muted" />
                              )}
                            </button>

                            {isExpanded && (
                              <div className="border-t border-border-dark px-3 py-2.5">
                                {hasRegisterLinks ? (
                                  <p className="mb-2 text-[11px] text-text-muted">
                                    {t('settings.providerApiKeyGuidePrefix')}{' '}
                                    <a
                                      href={PROVIDER_REGISTER_URLS[provider.id]}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="text-accent hover:underline"
                                    >
                                      {t('settings.providerRegisterLink')}
                                    </a>
                                    {t('settings.providerApiKeyGuideMiddle')}{' '}
                                    <a
                                      href={PROVIDER_GET_KEY_URLS[provider.id]}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="text-accent hover:underline"
                                    >
                                      {t('settings.getApiKeyLink')}
                                    </a>
                                  </p>
                                ) : (
                                  <p className="mb-2 text-[11px] text-text-muted">{provider.id}</p>
                                )}

                                <div className="relative">
                                  <input
                                    type={isRevealed ? 'text' : 'password'}
                                    value={localApiKeys[provider.id] ?? ''}
                                    onChange={(event) => {
                                      const nextValue = event.target.value;
                                      setLocalApiKeys((previous) => ({
                                        ...previous,
                                        [provider.id]: nextValue,
                                      }));
                                      setProviderApiKey(provider.id, nextValue);
                                    }}
                                    placeholder={t('settings.enterApiKey')}
                                    className="w-full rounded border border-border-dark bg-surface-dark px-2.5 py-1.5 pr-9 text-xs text-text-dark placeholder:text-text-muted"
                                  />
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setRevealedApiKeys((previous) => ({
                                        ...previous,
                                        [provider.id]: !isRevealed,
                                      }))
                                    }
                                    className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 hover:bg-bg-dark"
                                  >
                                    {isRevealed ? (
                                      <EyeOff className="h-3.5 w-3.5 text-text-muted" />
                                    ) : (
                                      <Eye className="h-3.5 w-3.5 text-text-muted" />
                                    )}
                                  </button>
                                </div>
                                {hasConfiguredKey && (
                                  <p className="mt-1 font-mono text-[10px] tracking-wide text-text-muted/70">
                                    {t('settings.apiKeyTailHint')}：{formatApiKeyTail(localApiKeys[provider.id])}
                                  </p>
                                )}

                              </div>
                            )}
                          </div>
                        );
                      })}

                      {/* 推荐平台卡片：点「添加」直接在卡片里填 API Key 完成接入，
                          配好即显示绿色「已连接」，不必再跑到下面的自定义平台表单。 */}
                      {visibleRecommendedApis.map((api) => {
                        const connected = connectedRecommendedApis.get(api.id);
                        const hasApiKey = Boolean(connected?.apiKey.trim());
                        const isConnecting = connectingRecommendedApiId === api.id;
                        const balance = providerBalances[api.id];
                        const isBalanceLoading = Boolean(api.balanceKind) && Boolean(providerBalanceLoading[api.id]);

                        return (
                          <div
                            key={api.id}
                            className="flex flex-col rounded-md border border-border-dark bg-bg-dark p-3"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-xs font-medium text-text-dark">
                                {api.name}
                              </span>
                              {hasApiKey ? (
                                <>
                                  {/* 「已连接」顺带显示余额(查得到才有); 点一下重新查询。
                                     查不到的平台(如 ModelScope 没有额度接口)只显示「已连接」。 */}
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (connected) {
                                        void refreshRecommendedApiBalance(api, connected);
                                      }
                                    }}
                                    title={
                                      balance?.detail ?? t('settings.recommendedApisBalanceHint')
                                    }
                                    className="shrink-0 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400 transition-colors hover:bg-emerald-500/25"
                                  >
                                    {t('settings.recommendedApisConnected')}
                                    {balance ? ` · ${formatProviderBalance(balance)}` : ''}
                                    {!balance && isBalanceLoading ? ' · …' : ''}
                                  </button>
                                  <span
                                    className="shrink-0 font-mono text-[10px] tracking-wide text-text-muted/70"
                                    title={t('settings.apiKeyTailHint')}
                                  >
                                    {formatApiKeyTail(connected?.apiKey)}
                                  </span>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setConnectingRecommendedApiId(isConnecting ? null : api.id);
                                    setRecommendedApiKeyDraft(connected?.apiKey ?? '');
                                    setRevealedRecommendedApiKey(false);
                                    setRecommendedApiError(null);
                                  }}
                                  className="shrink-0 rounded-md bg-accent/15 px-2 py-1 text-[11px] font-medium text-accent transition-colors hover:bg-accent/25"
                                >
                                  {t('settings.recommendedApisAdd')}
                                </button>
                              )}
                            </div>
                            {/* 已连接时把已登记的四类模型数量摊开：这类平台的记录不会出现在
                                下面的自定义平台列表里，「手动配置 → 拉取模型 → 应用所选」之后
                                只有这里能看出到底存进去了什么。 */}
                            {connected && hasApiKey && (
                              <p className="mt-1 text-[11px] text-text-muted/80">
                                {t('settings.recommendedApisModelsSummary', {
                                  image: connected.models.length,
                                  video: connected.videoModels.length,
                                  audio: connected.audioModels.length,
                                  chat: connected.chatModels.length,
                                  defaultValue: '图片 {{image}} · 视频 {{video}} · 音频 {{audio}} · Chat {{chat}}',
                                })}
                              </p>
                            )}
                            <p className="mt-1 text-[11px] text-text-muted">{api.summary}</p>

                            {isConnecting && (
                              <div className="mt-2 space-y-1.5">
                                <div className="relative">
                                  <input
                                    autoFocus
                                    type={revealedRecommendedApiKey ? 'text' : 'password'}
                                    value={recommendedApiKeyDraft}
                                    onChange={(event) => {
                                      setRecommendedApiKeyDraft(event.target.value);
                                      setRecommendedApiError(null);
                                    }}
                                    onKeyDown={(event) => {
                                      if (event.key === 'Enter') {
                                        event.preventDefault();
                                        handleConfirmConnectRecommendedApi(api, connected);
                                      }
                                    }}
                                    placeholder={t('settings.recommendedApisKeyPlaceholder')}
                                    className="w-full rounded border border-border-dark bg-surface-dark px-2.5 py-1.5 pr-9 text-xs text-text-dark placeholder:text-text-muted"
                                  />
                                  <button
                                    type="button"
                                    onClick={() => setRevealedRecommendedApiKey((previous) => !previous)}
                                    className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 hover:bg-bg-dark"
                                  >
                                    {revealedRecommendedApiKey ? (
                                      <EyeOff className="h-3.5 w-3.5 text-text-muted" />
                                    ) : (
                                      <Eye className="h-3.5 w-3.5 text-text-muted" />
                                    )}
                                  </button>
                                </div>
                                {recommendedApiError && (
                                  <p className="text-[10px] text-red-400">{recommendedApiError}</p>
                                )}
                                <div className="flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => handleConfirmConnectRecommendedApi(api, connected)}
                                    className="rounded-md bg-accent/15 px-2 py-1 text-[11px] font-medium text-accent transition-colors hover:bg-accent/25"
                                  >
                                    {t('settings.recommendedApisSave')}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setConnectingRecommendedApiId(null);
                                      setRecommendedApiKeyDraft('');
                                      setRecommendedApiError(null);
                                    }}
                                    className="rounded-md px-2 py-1 text-[11px] text-text-muted transition-colors hover:bg-bg-dark hover:text-text-dark"
                                  >
                                    {t('common.cancel')}
                                  </button>
                                </div>
                              </div>
                            )}

                            {connected && !isConnecting && (
                              <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-text-muted">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setConnectingRecommendedApiId(api.id);
                                    setRecommendedApiKeyDraft(connected.apiKey);
                                    setRevealedRecommendedApiKey(false);
                                    setRecommendedApiError(null);
                                  }}
                                  className="transition-colors hover:text-text-dark"
                                >
                                  {t('settings.recommendedApisChangeKey')}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => applyRecommendedApi(api, connected)}
                                  className="transition-colors hover:text-text-dark"
                                >
                                  {t('settings.recommendedApisManual')}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => disconnectRecommendedApi(connected)}
                                  className="transition-colors hover:text-red-400"
                                >
                                  {t('settings.recommendedApisDisconnect')}
                                </button>
                              </div>
                            )}

                            {/* 卡片数据层字段一律保留 —— 尤其 pricingRange, 节点右上角的
                                价格徽章还要靠它兜底(nodePriceBadge.ts), 删了会连带丢价格。 */}
                            <a
                              href={api.pricingUrl ?? api.registerUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="mt-1.5 text-[11px] text-accent hover:underline"
                            >
                              {api.pricingUrl
                                ? t('settings.recommendedApisPricing')
                                : t('settings.recommendedApisRegister')}
                            </a>
                          </div>
                        );
                      })}
                    </div>
                    )}
                  </div>

                  {/* CLI 工具(可折叠)：与「推荐平台」同一套折叠交互，默认收起 */}
                  <div className="rounded-lg border border-border-dark bg-bg-dark/60 p-4">
                    <button
                      type="button"
                      onClick={() => setCliToolsExpanded((previous) => !previous)}
                      className="flex w-full items-center justify-between gap-3 text-left transition-colors hover:opacity-80"
                    >
                      <div>
                        <h3 className="text-sm font-medium text-text-dark">
                          {t('settings.cliToolsTitle', 'CLI 工具')}
                        </h3>
                        <p className="mt-0.5 text-xs text-text-muted">
                          {t('settings.cliToolsDesc', '即梦 / 即梦画布 / Wan / RunningHub / RHTV 的命令行通道，点开配置登录与参数')}
                        </p>
                      </div>
                      <span className="flex shrink-0 items-center gap-2">
                        {/* 折叠时也把即梦积分露在外面 —— 之前它挂在被收起的卡片里，收起来就看不见了 */}
                        {jimengCredit && (
                          <span className="rounded-full bg-accent/10 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                            {t('settings.jimengCliCredit')} {Math.round(jimengCredit.totalCredit)}
                          </span>
                        )}
                        {cliToolsExpanded ? (
                          <ChevronDown className="h-4 w-4 shrink-0 text-text-muted" />
                        ) : (
                          <ChevronRight className="h-4 w-4 shrink-0 text-text-muted" />
                        )}
                      </span>
                    </button>

                    {cliToolsExpanded && (
                    <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="rounded-lg border border-border-dark bg-bg-dark/60 p-4">
                    <button
                      type="button"
                      onClick={openJimengCliSettings}
                      className="flex w-full items-start gap-3 text-left transition-colors hover:opacity-80"
                    >
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-accent/10 text-accent">
                        <Terminal className="h-4 w-4" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center justify-between gap-3">
                          <span className="text-sm font-medium text-text-dark">
                            {t('settings.jimengCliTitle')}
                          </span>
                          <span className="flex shrink-0 items-center gap-1.5">
                            {/* 即梦积分（dreamina user_credit）；未登录 / 查不到就不显示。 */}
                            {jimengCredit && (
                              <span className="rounded-full bg-accent/10 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                                {t('settings.jimengCliCredit')}{' '}
                                {Math.round(jimengCredit.totalCredit)}
                              </span>
                            )}
                            <ChevronRight className="h-4 w-4 shrink-0 text-text-muted" />
                          </span>
                        </span>
                        <span className="mt-0.5 block text-xs text-text-muted">
                          {t('settings.jimengCliDesc')}
                        </span>
                      </span>
                    </button>
                  </div>

                  {/* 即梦 CLI 与即梦画布 CLI 是两个独立工具, 并排放在同一行。 */}
                  <JimengCanvasCliSettings />
                  <JimengNovelCliSettings />
                  <WanCliSettings />
                  <RunningHubCliSettings />
                  <RhtvCanvasSettings />
                    </div>
                    )}
                  </div>

                  {/* MCP：让 Codex / 豆包等外部 Agent 直接控制当前画布。 */}
                  <McpServerSettings />
                  <CodexCliSettings />

                  {/* 自定义平台(OpenAI 兼容) */}
                  <div ref={customApiSectionRef} className="rounded-lg border border-border-dark bg-bg-dark/60 p-4">
                    <div className="mb-3 flex items-center justify-between">
                      <div>
                        <h3 className="text-sm font-medium text-text-dark">
                          {t('settings.customApiTitle')}
                        </h3>
                        <p className="mt-0.5 text-xs text-text-muted">
                          {t('settings.customApiDesc')}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowAddCustomApi(true)}
                        className="flex items-center gap-1 rounded-md border border-border-dark px-2.5 py-1.5 text-xs text-text-muted transition-colors hover:border-accent/50 hover:text-text-dark"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        {t('settings.customApiAdd')}
                      </button>
                    </div>

                    {visibleCustomApis.length === 0 && !showAddCustomApi && (
                      <p className="py-2 text-xs text-text-muted/60">
                        {t('settings.customApiEmpty')}
                      </p>
                    )}

                    {showAddCustomApi && (
                      <UiModal
                        isOpen={showAddCustomApi}
                        title={
                          editingCustomApiId
                            ? t('settings.customApiEditTitle', '编辑平台')
                            : t('settings.customApiAdd')
                        }
                        onClose={resetCustomApiForm}
                        widthClassName="w-[560px]"
                      >
                      {/* 字段变多后弹窗会超出窗口高度, 这里让表单自身滚动, 避免保存按钮不可达。 */}
                      <div className="ui-scrollbar max-h-[62vh] space-y-2 overflow-y-auto pr-1">
                        <div className="grid grid-cols-2 gap-2">
                          <label className="block">
                            <span className="mb-1 block text-[11px] text-text-muted">
                              {t('settings.customApiName')}
                            </span>
                            <input
                              value={customApiDraft.name}
                              onChange={(event) =>
                                setCustomApiDraft({ ...customApiDraft, name: event.target.value })
                              }
                              placeholder={t('settings.customApiNamePlaceholder')}
                              className="w-full rounded border border-border-dark bg-surface-dark px-2.5 py-1.5 text-xs text-text-dark placeholder:text-text-muted"
                            />
                          </label>
                          <label className="block">
                            <span className="mb-1 block text-[11px] text-text-muted">
                              {t('settings.customApiBaseUrl')}
                            </span>
                            <input
                              value={customApiDraft.baseUrl}
                              onChange={(event) =>
                                setCustomApiDraft({ ...customApiDraft, baseUrl: event.target.value })
                              }
                              placeholder="https://api.example.com"
                              className="w-full rounded border border-border-dark bg-surface-dark px-2.5 py-1.5 text-xs text-text-dark placeholder:text-text-muted"
                            />
                          </label>
                        </div>
                        <label className="block">
                          <span className="mb-1 block text-[11px] text-text-muted">
                            {t('settings.customApiKey')}
                          </span>
                          <input
                            type="password"
                            value={customApiDraft.apiKey}
                            onChange={(event) =>
                              setCustomApiDraft({ ...customApiDraft, apiKey: event.target.value })
                            }
                            placeholder={t('settings.customApiKeyPlaceholder')}
                            className="w-full rounded border border-border-dark bg-surface-dark px-2.5 py-1.5 text-xs text-text-dark placeholder:text-text-muted"
                          />
                        </label>
                        <div className="grid grid-cols-2 gap-2">
                          <label className="block">
                            <span className="mb-1 block text-[11px] text-text-muted">
                              {t('settings.customApiReferenceAssetUploadUrl')}
                            </span>
                            <input
                              value={customApiDraft.referenceAssetUploadUrl}
                              onChange={(event) =>
                                setCustomApiDraft({ ...customApiDraft, referenceAssetUploadUrl: event.target.value })
                              }
                              placeholder="https://assets.example.com/v1/reference-assets"
                              className="w-full rounded border border-border-dark bg-surface-dark px-2.5 py-1.5 text-xs text-text-dark placeholder:text-text-muted"
                            />
                          </label>
                          <label className="block">
                            <span className="mb-1 block text-[11px] text-text-muted">
                              {t('settings.customApiReferenceAssetUploadToken')}
                            </span>
                            <input
                              type="password"
                              value={customApiDraft.referenceAssetUploadToken}
                              onChange={(event) =>
                                setCustomApiDraft({ ...customApiDraft, referenceAssetUploadToken: event.target.value })
                              }
                              placeholder={t('settings.customApiReferenceAssetUploadTokenPlaceholder')}
                              className="w-full rounded border border-border-dark bg-surface-dark px-2.5 py-1.5 text-xs text-text-dark placeholder:text-text-muted"
                            />
                          </label>
                        </div>
                        <p className="text-[10px] leading-4 text-text-muted">
                          {t('settings.customApiReferenceAssetUploadHint')}
                        </p>
                        <label className="block">
                          <span className="mb-1 flex items-center justify-between text-[11px] text-text-muted">
                            <span>{t('settings.customApiVideoModels')}</span>
                            <button
                              type="button"
                              onClick={() => void handleFetchModels('video')}
                              disabled={customApiBusy !== 'idle'}
                              className="rounded-md border border-border-dark px-2 py-0.5 text-[11px] text-text-muted transition-colors hover:border-accent/50 hover:text-text-dark disabled:opacity-50"
                            >
                              {customApiBusy === 'fetching'
                                ? t('settings.customApiFetching', '拉取中…')
                                : t('settings.customApiFetchModels', '拉取模型')}
                            </button>
                          </span>
                          <textarea
                            value={customApiDraft.videoModelsText}
                            onChange={(event) =>
                              setCustomApiDraft({ ...customApiDraft, videoModelsText: event.target.value })
                            }
                            rows={2}
                            placeholder={t('settings.customApiVideoModelsPlaceholder')}
                            className="ui-scrollbar w-full resize-none rounded border border-border-dark bg-surface-dark px-2.5 py-1.5 text-xs text-text-dark placeholder:text-text-muted"
                          />
                        </label>
                        <label className="block">
                          <span className="mb-1 flex items-center justify-between text-[11px] text-text-muted">
                            <span>{t('settings.customApiModels')}</span>
                            <button
                              type="button"
                              onClick={() => void handleFetchModels('image')}
                              disabled={customApiBusy !== 'idle'}
                              className="rounded-md border border-border-dark px-2 py-0.5 text-[11px] text-text-muted transition-colors hover:border-accent/50 hover:text-text-dark disabled:opacity-50"
                            >
                              {customApiBusy === 'fetching'
                                ? t('settings.customApiFetching', '拉取中…')
                                : t('settings.customApiFetchModels', '拉取模型')}
                            </button>
                          </span>
                          <textarea
                            value={customApiDraft.modelsText}
                            onChange={(event) =>
                              setCustomApiDraft({ ...customApiDraft, modelsText: event.target.value })
                            }
                            rows={3}
                            placeholder={t('settings.customApiModelsPlaceholder')}
                            className="ui-scrollbar w-full resize-none rounded border border-border-dark bg-surface-dark px-2.5 py-1.5 text-xs text-text-dark placeholder:text-text-muted"
                          />
                        </label>
                        <label className="block">
                          <span className="mb-1 flex items-center justify-between text-[11px] text-text-muted">
                            <span>{t('settings.customApiAudioModels')}</span>
                            <button
                              type="button"
                              onClick={() => void handleFetchModels('audio')}
                              disabled={customApiBusy !== 'idle'}
                              className="rounded-md border border-border-dark px-2 py-0.5 text-[11px] text-text-muted transition-colors hover:border-accent/50 hover:text-text-dark disabled:opacity-50"
                            >
                              {customApiBusy === 'fetching'
                                ? t('settings.customApiFetching', '拉取中…')
                                : t('settings.customApiFetchModels', '拉取模型')}
                            </button>
                          </span>
                          <textarea
                            value={customApiDraft.audioModelsText}
                            onChange={(event) =>
                              setCustomApiDraft({ ...customApiDraft, audioModelsText: event.target.value })
                            }
                            rows={2}
                            placeholder={t('settings.customApiAudioModelsPlaceholder')}
                            className="ui-scrollbar w-full resize-none rounded border border-border-dark bg-surface-dark px-2.5 py-1.5 text-xs text-text-dark placeholder:text-text-muted"
                          />
                        </label>
                        <label className="block">
                          <span className="mb-1 flex items-center justify-between text-[11px] text-text-muted">
                            <span>{t('settings.customApiChatModels')}</span>
                            <button
                              type="button"
                              onClick={() => void handleFetchModels('chat')}
                              disabled={customApiBusy !== 'idle'}
                              className="rounded-md border border-border-dark px-2 py-0.5 text-[11px] text-text-muted transition-colors hover:border-accent/50 hover:text-text-dark disabled:opacity-50"
                            >
                              {customApiBusy === 'fetching'
                                ? t('settings.customApiFetching', '拉取中…')
                                : t('settings.customApiFetchModels', '拉取模型')}
                            </button>
                          </span>
                          <textarea
                            value={customApiDraft.chatModelsText}
                            onChange={(event) =>
                              setCustomApiDraft({ ...customApiDraft, chatModelsText: event.target.value })
                            }
                            rows={2}
                            placeholder={t('settings.customApiChatModelsPlaceholder')}
                            className="ui-scrollbar w-full resize-none rounded border border-border-dark bg-surface-dark px-2.5 py-1.5 text-xs text-text-dark placeholder:text-text-muted"
                          />
                        </label>
                        {/* 请求模式 / 图片协议 / 参考图字段 / 参考图编码 / 图生图适配器
                            一律不再暴露：这几项由「验证协议」的探测结果自动决定，
                            放出来只会让用户误配。值仍随表单提交（draft 里保留默认值）。 */}
                        <div className="flex flex-wrap items-center gap-2 pt-0.5">
                          <button
                            type="button"
                            onClick={() => void handleVerifyCustomUrl()}
                            disabled={customApiBusy !== 'idle'}
                            className="rounded-md border border-border-dark px-2.5 py-1 text-[11px] text-text-muted transition-colors hover:border-accent/50 hover:text-text-dark disabled:opacity-50"
                          >
                            {customApiBusy === 'testing'
                              ? t('settings.customApiTesting')
                              : t('settings.customApiVerifyUrl')}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleTestCustomApi()}
                            disabled={customApiBusy !== 'idle'}
                            className="rounded-md border border-border-dark px-2.5 py-1 text-[11px] text-text-muted transition-colors hover:border-accent/50 hover:text-text-dark disabled:opacity-50"
                          >
                            {customApiBusy === 'testing'
                              ? t('settings.customApiTesting')
                              : t('settings.customApiVerifyProtocol')}
                          </button>
                          {customApiStatus && (
                            <span
                              className={`text-[11px] ${customApiStatus.type === 'ok' ? 'text-emerald-400' : 'text-red-400'}`}
                            >
                              {customApiStatus.text}
                            </span>
                          )}
                        </div>

                        <div className="flex justify-end gap-2 pt-1">
                          <button
                            type="button"
                            onClick={resetCustomApiForm}
                            className="rounded-md border border-border-dark px-3 py-1.5 text-xs text-text-muted transition-colors hover:text-text-dark"
                          >
                            {t('common.cancel')}
                          </button>
                          <button
                            type="button"
                            onClick={submitCustomApi}
                            className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-accent/85"
                          >
                            {editingCustomApiId ? t('common.save') : t('settings.customApiAdd')}
                          </button>
                        </div>
                      </div>
                      </UiModal>
                    )}

                    <UiModal
                      isOpen={isModelPickerOpen}
                      title={t(
                        'settings.customApiPickModels',
                        modelPickerMediaType === 'video'
                          ? '选择视频模型'
                          : modelPickerMediaType === 'audio'
                            ? '选择音频模型'
                            : modelPickerMediaType === 'chat'
                              ? '选择 Chat 模型'
                              : '选择图片模型'
                      )}
                      onClose={() => setIsModelPickerOpen(false)}
                      widthClassName="w-[480px]"
                      footer={
                        <>
                          <button
                            type="button"
                            onClick={() => setIsModelPickerOpen(false)}
                            className="rounded-md border border-border-dark px-3 py-1.5 text-xs text-text-muted transition-colors hover:text-text-dark"
                          >
                            {t('common.cancel')}
                          </button>
                          <button
                            type="button"
                            onClick={confirmPickedModels}
                            disabled={pickedModels.length === 0}
                            className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-accent/85 disabled:opacity-40"
                          >
                            {t('settings.customApiApplyModels', '应用所选')} ({pickedModels.length})
                          </button>
                        </>
                      }
                    >
                      <div className="space-y-3">
                        <input
                          value={modelPickerSearch}
                          onChange={(event) => setModelPickerSearch(event.target.value)}
                          placeholder={t('settings.customApiSearchModels', '搜索模型…')}
                          className="w-full rounded border border-border-dark bg-surface-dark px-2.5 py-1.5 text-xs text-text-dark placeholder:text-text-muted"
                        />
                        <div className="flex items-center justify-between text-[11px] text-text-muted">
                          <span>
                            {t('settings.customApiModelCount', { count: fetchedModels.length })}
                          </span>
                          <div className="flex gap-2">
                            <button
                              type="button"
                              onClick={handleSelectAllPickedModels}
                              className="text-accent transition-colors hover:opacity-80"
                            >
                              {t('settings.customApiSelectAll', '全选')}
                            </button>
                            <button
                              type="button"
                              onClick={handleClearPickedModels}
                              className="text-text-muted transition-colors hover:text-text-dark"
                            >
                              {t('settings.customApiSelectNone', '清空')}
                            </button>
                          </div>
                        </div>
                        <div className="ui-scrollbar max-h-[320px] space-y-1 overflow-y-auto rounded-lg border border-[rgba(255,255,255,0.08)] bg-bg-dark/60 p-2">
                          {filteredFetchedModels.map((model) => (
                            <label
                              key={model}
                              className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs text-text-dark transition-colors hover:bg-bg-dark"
                            >
                              <input
                                type="checkbox"
                                checked={pickedModels.includes(model)}
                                onChange={() => togglePickedModel(model)}
                                className="accent-accent"
                              />
                              <span className="min-w-0 truncate">{model}</span>
                              {editingCustomApiId && usableModelIds.includes(buildCustomModelId(editingCustomApiId, model)) && (
                                <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-300">
                                  可用
                                </span>
                              )}
                            </label>
                          ))}
                          {filteredFetchedModels.length === 0 && (
                            <p className="py-4 text-center text-xs text-text-muted/60">
                              {t('settings.customApiNoModelsMatch', '没有匹配的模型')}
                            </p>
                          )}
                        </div>
                      </div>
                    </UiModal>

                    {/* 平台卡片一行两个(sm 以上并排, 窄窗回退单列)。
                        两列后横向空间减半, 因此「名称 / 地址 / 统计」改为竖排各占一行,
                        比原来「名称 + 地址」挤在同一行更好读。
                        间距交给父级 gap —— 卡片自身不再带 mb-2, 否则两列时下边距会叠加。 */}
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {visibleCustomApis.map((api) => (
                        <div
                          key={api.id}
                          className="flex min-w-0 items-center justify-between gap-2 rounded-md border border-border-dark bg-bg-dark px-3 py-2"
                        >
                          <div className="min-w-0 flex-1">
                            <span className="block truncate text-xs font-medium text-text-dark">
                              {api.name}
                            </span>
                            <span className="mt-0.5 block truncate text-[10px] text-text-muted/70">
                              {api.baseUrl}
                            </span>
                            <span className="mt-0.5 block truncate text-[11px] text-text-muted">
                              {api.models.length} {t('settings.customApiModelCount')} ·{' '}
                              {api.apiKey ? t('settings.customApiKeySet') : t('settings.customApiKeyMissing')}
                              {api.apiKey && (
                                <span
                                  className="ml-1 font-mono tracking-wide text-text-muted/70"
                                  title={t('settings.apiKeyTailHint')}
                                >
                                  {formatApiKeyTail(api.apiKey)}
                                </span>
                              )}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              onClick={() => startEditCustomApi(api.id)}
                              className="rounded p-1 text-text-muted transition-colors hover:bg-bg-dark hover:text-text-dark"
                              title={t('common.edit')}
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => removeCustomApi(api.id)}
                              className="rounded p-1 text-text-muted transition-colors hover:bg-bg-dark hover:text-red-400"
                              title={t('common.delete')}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="px-6 py-4 border-t border-border-dark flex justify-end">
                  <button
                    onClick={handleSave}
                    className="px-4 py-2 text-sm font-medium bg-accent text-white rounded
                             hover:bg-accent/80 transition-colors"
                  >
                    {t('common.save')}
                  </button>
                </div>
              </>
            )}

            <UiModal
              isOpen={showJimengCliSettings}
              title={t('settings.jimengCliTitle')}
              onClose={() => setShowJimengCliSettings(false)}
              widthClassName="w-[520px]"
              footer={
                <>
                  <button
                    type="button"
                    onClick={() => setShowJimengCliSettings(false)}
                    className="rounded-md border border-border-dark px-3 py-1.5 text-xs text-text-muted transition-colors hover:text-text-dark"
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    onClick={saveJimengCliSettings}
                    className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-accent/85"
                  >
                    {t('common.save')}
                  </button>
                </>
              }
            >
              <div className="space-y-4">
                <p className="text-xs leading-5 text-text-muted">{t('settings.jimengCliDialogDesc')}</p>

                <div className="rounded-md border border-border-dark bg-surface-dark/50 p-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-medium text-text-dark">
                        {jimengCliAutoInstallStatus.state === 'ready'
                          ? t('settings.jimengCliAutoReady')
                          : jimengCliAutoInstallStatus.state === 'failed'
                            ? t('settings.jimengCliAutoInstallFailed')
                            : jimengCliAutoInstallStatus.state === 'installing'
                              ? t('settings.jimengCliAutoInstalling')
                              : jimengCliAutoInstallStatus.state === 'detecting'
                                ? t('settings.jimengCliAutoDetecting')
                                : t('settings.jimengCliAutoMissing')}
                      </p>
                      {jimengCliAutoInstallStatus.resolvedPath && (
                        <p className="mt-0.5 break-all text-[11px] leading-4 text-text-muted">
                          {t('settings.jimengCliAutoPath')}: {jimengCliAutoInstallStatus.resolvedPath}
                        </p>
                      )}
                      {jimengCliAutoInstallStatus.message &&
                        jimengCliAutoInstallStatus.state !== 'ready' && (
                          <p className="mt-0.5 break-all text-[11px] leading-4 text-text-muted">
                            {jimengCliAutoInstallStatus.message}
                          </p>
                        )}
                    </div>
                    {(jimengCliAutoInstallStatus.state === 'failed' ||
                      jimengCliAutoInstallStatus.state === 'idle') && (
                      <button
                        type="button"
                        onClick={() => void handleAutoInstallJimengCli()}
                        className="shrink-0 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-accent/85 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {t('settings.jimengCliAutoInstallBtn')}
                      </button>
                    )}
                  </div>
                  <p className="mt-2 text-[11px] leading-4 text-text-muted">
                    {t('settings.jimengCliAutoInstallNotice')}
                  </p>
                </div>

                <div className="rounded-md border border-border-dark bg-surface-dark/50 p-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-medium text-text-dark">
                        {t('settings.jimengCliUpgradeTitle', '即梦 CLI 版本')}
                      </p>
                      <p className="mt-0.5 break-all text-[11px] leading-4 text-text-muted">
                        {jimengUpgradeBusy === 'checking'
                          ? t('settings.jimengCliUpgradeChecking')
                          : jimengUpgradeBusy === 'upgrading'
                            ? t('settings.jimengCliUpgrading')
                            : jimengUpgradeStatus
                              ? jimengUpgradeStatus.message
                              : t('settings.jimengCliUpgradeIdle')}
                      </p>
                      {jimengUpgradeStatus?.releaseNotes && (
                        <p className="mt-0.5 break-all text-[11px] leading-4 text-text-muted">
                          {jimengUpgradeStatus.releaseNotes}
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        disabled={jimengUpgradeBusy !== 'idle'}
                        onClick={() => void handleCheckJimengCliUpgrade()}
                        className="rounded-md border border-border-dark px-3 py-1.5 text-xs text-text-muted transition-colors hover:text-text-dark disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {jimengUpgradeBusy === 'checking'
                          ? t('settings.jimengCliUpgradeChecking')
                          : t('settings.jimengCliUpgradeCheckBtn')}
                      </button>
                      {jimengUpgradeStatus?.supported &&
                        !jimengUpgradeStatus.upToDate &&
                        jimengUpgradeStatus.latestVersion && (
                          <button
                            type="button"
                            disabled={jimengUpgradeBusy !== 'idle'}
                            onClick={() => void handleJimengCliUpgrade()}
                            className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-accent/85 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {jimengUpgradeBusy === 'upgrading'
                              ? t('settings.jimengCliUpgrading')
                              : t('settings.jimengCliUpgradeBtn', {
                                  version: jimengUpgradeStatus.latestVersion,
                                })}
                          </button>
                        )}
                    </div>
                  </div>
                  <p className="mt-2 text-[11px] leading-4 text-text-muted">
                    {t('settings.jimengCliUpgradeNotice')}
                  </p>
                </div>

                <label className="block text-xs font-medium text-text-dark">
                  {t('settings.jimengCliExecutable')}
                  <input
                    value={localJimengCliExecutable}
                    onChange={(event) => setLocalJimengCliExecutable(event.target.value)}
                    placeholder="dreamina"
                    className="mt-1.5 w-full rounded border border-border-dark bg-surface-dark px-2.5 py-2 text-xs text-text-dark placeholder:text-text-muted"
                  />
                  <span className="mt-1 block text-[11px] font-normal leading-4 text-text-muted">
                    {t('settings.jimengCliExecutableDesc')}
                  </span>
                </label>

                <div className="rounded-md border border-border-dark bg-surface-dark/50 p-3">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-xs font-medium text-text-dark">
                        {t('settings.jimengCliLoginTitle', '即梦账号登录')}
                      </p>
                      <p className="mt-0.5 text-[11px] leading-4 text-text-muted">
                        {jimengLoginState === 'success'
                          ? t(
                              'settings.jimengCliLoginDescSwitching',
                              '切换账号会用无痕窗口重新授权，不影响浏览器里原来的登录'
                            )
                          : t(
                              'settings.jimengCliLoginDesc',
                              '点击后自动打开浏览器完成授权，无需手动执行命令'
                            )}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
{jimengLoginState === 'opening' || jimengLoginState === 'polling' ? (
<button
  type="button"
  disabled
  className="shrink-0 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white transition-colors disabled:cursor-not-allowed disabled:opacity-50"
>
  {t('settings.jimengCliLogining', '获取授权中…')}
</button>
) : jimengLoginState === 'success' ? (
<>
<button
  type="button"
  onClick={() => void startJimengLogin(true)}
  className="shrink-0 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-accent/85 disabled:cursor-not-allowed disabled:opacity-50"
>
  {t('settings.jimengCliSwitchAccount', '切换账号')}
</button>
<button
  type="button"
  onClick={handleJimengLogout}
  className="shrink-0 rounded-md border border-border-dark bg-surface-dark px-3 py-1.5 text-xs font-medium text-text-dark transition-colors hover:bg-surface-dark/70 disabled:cursor-not-allowed disabled:opacity-50"
>
  {t('settings.jimengCliLogout', '退出登录')}
</button>
</>
) : (
<button
  type="button"
  onClick={() => void startJimengLogin(false)}
  className="shrink-0 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-accent/85 disabled:cursor-not-allowed disabled:opacity-50"
>
  {t('settings.jimengCliLoginBtn', '一键登录')}
</button>
)}
</div>
                  </div>

                  {jimengLoginMessage && (
                    <p className={`mt-2 break-all text-[11px] leading-4 ${
                      jimengLoginState === 'error' ? 'text-red-400' : 'text-text-muted'
                    }`}>
                      {jimengLoginState === 'error' && '✗ '}
                      {jimengLoginState === 'success' && '✓ '}
                      {jimengLoginMessage}
                    </p>
                  )}

                  {/* 授权中: 给出用户码 + 重开入口, 避免浏览器窗口被关掉后只能干等。 */}
                  {jimengLoginState === 'polling' && jimengLoginInfo && (
                    <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md bg-bg-dark px-2 py-1.5">
                      <span className="text-[11px] text-text-muted">
                        {t('settings.jimengCliUserCode', '用户码')}
                      </span>
                      <code className="select-all font-mono text-[11px] text-text-dark">
                        {jimengLoginInfo.userCode}
                      </code>
                      <button
                        type="button"
                        onClick={() => void reopenJimengAuthPage()}
                        className="ml-auto shrink-0 text-[11px] font-medium text-accent hover:underline"
                      >
                        {t('settings.jimengCliReopenAuth', '重新打开授权页')}
                      </button>
                      <button
                        type="button"
                        onClick={() => void openJimengAuthInBrowser()}
                        className="shrink-0 text-[11px] font-medium text-text-muted hover:text-accent hover:underline"
                      >
                        {t('settings.jimengCliOpenInBrowser', '改用浏览器')}
                      </button>
                    </div>
                  )}

                  {/* 即梦 CLI 剩余积分(dreamina user_credit); 未登录 / 查不到时整块不渲染。 */}
                  {jimengCredit && (
                    <div className="mt-2 flex items-center gap-2 rounded-md bg-accent/10 px-2 py-1.5">
                      <span className="text-[11px] text-text-muted">
                        {t('settings.jimengCliCredit')}
                      </span>
                      <span className="text-xs font-medium text-text-dark">
                        {Math.round(jimengCredit.totalCredit)}
                      </span>
                      {jimengCredit.vipLevel && (
                        <span className="text-[10px] text-text-muted">{jimengCredit.vipLevel}</span>
                      )}
                      {/* 切号后靠这个尾号核对到底登的是哪个账号 —— CLI 拿不到昵称。 */}
                      {jimengCredit.userId && (
                        <span
                          className="ml-auto shrink-0 text-[10px] text-text-muted"
                          title={`用户 ID：${jimengCredit.userId}`}
                        >
                          {t('settings.jimengCliAccount', '账号')} …{jimengCredit.userId.slice(-6)}
                        </span>
                      )}
                    </div>
                  )}

                  {/* 首次用某个模型时后端回 4010 AigcComplianceConfirmationRequired:
                      任务在提交接口就被拒、不扣费, 但必须先去网页端同账号点一次合规确认。 */}
                  <div className="mt-2 border-t border-border-dark/60 pt-2">
                    <button
                      type="button"
                      onClick={() => void openJimengSite()}
                      className="text-[11px] font-medium text-accent hover:underline"
                    >
                      {t('settings.jimengCliOpenSite', '打开即梦网页')}
                    </button>
                    <span className="ml-1.5 text-[11px] leading-4 text-text-muted">
                      {t(
                        'settings.jimengCliOpenSiteHint',
                        '首次使用某个模型报 4010（合规确认）时，用同一个账号在这里生成一次即可'
                      )}
                    </span>
                  </div>
                </div>

                <div className="space-y-3 rounded-md border border-border-dark bg-surface-dark/50 p-3 text-xs text-text-muted">
                  <p className="font-medium text-text-dark">{t('settings.jimengCliManualTitle')}</p>
                  <ol className="list-decimal space-y-2 pl-4">
                    <li className="space-y-1">
                      <p>{t('settings.jimengCliManualInstall')}</p>
                      <code className="block overflow-x-auto rounded bg-bg-dark px-2 py-1.5 text-[11px] text-text-dark">curl -fsSL https://jimeng.jianying.com/cli | bash</code>
                    </li>
                    <li className="space-y-1">
                      <p>{t('settings.jimengCliManualVerify')}</p>
                      <code className="block overflow-x-auto rounded bg-bg-dark px-2 py-1.5 text-[11px] text-text-dark">dreamina -h</code>
                    </li>
                    <li className="space-y-1">
                      <p>{t('settings.jimengCliManualLogin')}</p>
                      <code className="block overflow-x-auto rounded bg-bg-dark px-2 py-1.5 text-[11px] text-text-dark">dreamina login</code>
                    </li>
                    <li className="space-y-1">
                      <p>{t('settings.jimengCliManualOpenLink')}</p>
                    </li>
                    <li className="space-y-1">
                      <p>{t('settings.jimengCliManualFirstVideo')}</p>
                    </li>
                  </ol>
                </div>
              </div>
            </UiModal>

            {activeCategory === 'appearance' && (
              <>
                <div className="px-6 py-5 border-b border-border-dark">
                  <h2 className="text-lg font-semibold text-text-dark">
                    {t('settings.appearance')}
                  </h2>
                  <p className="text-sm text-text-muted mt-1">
                    {t('settings.appearanceDesc')}
                  </p>
                </div>

                <div className="ui-scrollbar flex-1 space-y-4 overflow-y-auto p-6">
                  <div className="rounded-lg border border-border-dark bg-bg-dark p-4">
                    <h3 className="text-sm font-medium text-text-dark">
                      {t('settings.radiusPreset')}
                    </h3>
                    <p className="mt-1 text-xs text-text-muted">
                      {t('settings.radiusPresetDesc')}
                    </p>
                    <div className="mt-3">
                      <UiSelect
                        value={localUiRadiusPreset}
                        onChange={(event) =>
                          setLocalUiRadiusPreset(event.target.value as typeof localUiRadiusPreset)
                        }
                        className="h-9 text-sm"
                      >
                        <option value="compact">{t('settings.radiusCompact')}</option>
                        <option value="default">{t('settings.radiusDefault')}</option>
                        <option value="large">{t('settings.radiusLarge')}</option>
                      </UiSelect>
                    </div>
                  </div>

                  <div className="rounded-lg border border-border-dark bg-bg-dark p-4">
                    <h3 className="text-sm font-medium text-text-dark">
                      {t('settings.themeTone')}
                    </h3>
                    <p className="mt-1 text-xs text-text-muted">
                      {t('settings.themeToneDesc')}
                    </p>
                    <div className="mt-3">
                      <UiSelect
                        value={localThemeTonePreset}
                        onChange={(event) =>
                          setLocalThemeTonePreset(event.target.value as typeof localThemeTonePreset)
                        }
                        className="h-9 text-sm"
                      >
                        <option value="neutral">{t('settings.toneNeutral')}</option>
                        <option value="warm">{t('settings.toneWarm')}</option>
                        <option value="cool">{t('settings.toneCool')}</option>
                      </UiSelect>
                    </div>
                  </div>

                  <div className="rounded-lg border border-border-dark bg-bg-dark p-4">
                    <h3 className="text-sm font-medium text-text-dark">
                      {t('settings.edgeRoutingMode')}
                    </h3>
                    <p className="mt-1 text-xs text-text-muted">
                      {t('settings.edgeRoutingModeDesc')}
                    </p>
                    <div className="mt-3">
                      <UiSelect
                        value={localCanvasEdgeRoutingMode}
                        onChange={(event) =>
                          setLocalCanvasEdgeRoutingMode(
                            event.target.value as typeof localCanvasEdgeRoutingMode
                          )
                        }
                        className="h-9 text-sm"
                      >
                        <option value="spline">{t('settings.edgeRoutingSpline')}</option>
                        <option value="orthogonal">{t('settings.edgeRoutingOrthogonal')}</option>
                        <option value="smartOrthogonal">{t('settings.edgeRoutingSmartOrthogonal')}</option>
                      </UiSelect>
                    </div>
                  </div>

                  <div className="rounded-lg border border-border-dark bg-bg-dark p-4">
                    <h3 className="text-sm font-medium text-text-dark">
                      {t('settings.accentColor')}
                    </h3>
                    <p className="mt-1 text-xs text-text-muted">
                      {t('settings.accentColorDesc')}
                    </p>
                    <div className="mt-3 flex items-center gap-2">
                      <input
                        type="color"
                        value={localAccentColor}
                        onChange={(event) => setLocalAccentColor(event.target.value)}
                        className="h-9 w-12 rounded border border-border-dark bg-surface-dark p-1"
                      />
                      <input
                        value={localAccentColor}
                        onChange={(event) => setLocalAccentColor(event.target.value)}
                        placeholder="#3B82F6"
                        className="h-9 flex-1 rounded border border-border-dark bg-surface-dark px-3 text-sm text-text-dark outline-none placeholder:text-text-muted"
                      />
                      <button
                        type="button"
                        className="inline-flex h-9 items-center justify-center rounded border border-border-dark bg-surface-dark px-3 text-xs text-text-dark transition-colors hover:bg-bg-dark"
                        onClick={() => setLocalAccentColor('#3B82F6')}
                      >
                        {t('settings.resetAccentColor')}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="flex justify-end border-t border-border-dark px-6 py-4">
                  <button
                    onClick={handleSave}
                    className="rounded bg-accent px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent/80"
                  >
                    {t('common.save')}
                  </button>
                </div>
              </>
            )}

            {activeCategory === 'pricing' && (
              <>
                <div className="px-6 py-5 border-b border-border-dark">
                  <h2 className="text-lg font-semibold text-text-dark">
                    {t('settings.pricing')}
                  </h2>
                  <p className="text-sm text-text-muted mt-1">
                    {t('settings.pricingDesc')}
                  </p>
                </div>

                <div className="ui-scrollbar flex-1 space-y-4 overflow-y-auto p-6">
                  <SettingsCheckboxCard
                    checked={localShowNodePrice}
                    onCheckedChange={setLocalShowNodePrice}
                    title={t('settings.showNodePrice')}
                    description={t('settings.showNodePriceDesc')}
                  />

                  <div className="rounded-lg border border-border-dark bg-bg-dark p-4">
                    <h3 className="text-sm font-medium text-text-dark">
                      {t('settings.priceDisplayCurrencyMode')}
                    </h3>
                    <p className="mt-1 text-xs text-text-muted">
                      {t('settings.priceDisplayCurrencyModeDesc')}
                    </p>
                    <div className="mt-3">
                      <UiSelect
                        value={localPriceDisplayCurrencyMode}
                        onChange={(event) =>
                          setLocalPriceDisplayCurrencyMode(
                            event.target.value as typeof localPriceDisplayCurrencyMode
                          )
                        }
                        className="h-9 text-sm"
                      >
                        <option value="auto">{t('settings.priceCurrencyAuto')}</option>
                        <option value="cny">{t('settings.priceCurrencyCny')}</option>
                        <option value="usd">{t('settings.priceCurrencyUsd')}</option>
                      </UiSelect>
                    </div>
                  </div>

                  <div className="rounded-lg border border-border-dark bg-bg-dark p-4">
                    <h3 className="text-sm font-medium text-text-dark">
                      {t('settings.usdToCnyRate')}
                    </h3>
                    <p className="mt-1 text-xs text-text-muted">
                      {t('settings.usdToCnyRateDesc')}
                    </p>
                    <div className="mt-3">
                      <input
                        type="number"
                        min="0.01"
                        step="0.01"
                        value={localUsdToCnyRate}
                        onChange={(event) => setLocalUsdToCnyRate(event.target.value)}
                        className="h-9 w-full rounded border border-border-dark bg-surface-dark px-3 text-sm text-text-dark outline-none placeholder:text-text-muted"
                      />
                    </div>
                  </div>

                </div>

                <div className="flex justify-end border-t border-border-dark px-6 py-4">
                  <button
                    onClick={handleSave}
                    className="rounded bg-accent px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent/80"
                  >
                    {t('common.save')}
                  </button>
                </div>
              </>
            )}

            {activeCategory === 'general' && (
              <>
                <div className="px-6 py-5 border-b border-border-dark">
                  <h2 className="text-lg font-semibold text-text-dark">
                    {t('settings.general')}
                  </h2>
                  <p className="text-sm text-text-muted mt-1">
                    {t('settings.generalDesc')}
                  </p>
                </div>

                <div className="ui-scrollbar flex-1 space-y-4 overflow-y-auto p-6">
                  {/* 原本这里还有四个开关（分镜图风格与参考图保持一致 / 复制保存文本时忽略 @ 标签 /
                      分镜图禁止生成描述文本 / 上传节点自动使用文件名作为标题），按要求已从设置页移除。
                      字段仍留在 `settingsStore` 里（默认开启），画布节点继续直接订阅，
                      因此既有用户的行为与之前完全一致。 */}

                  {/* 默认落盘位置：生成的图片/视频会落到这里 */}
                  <div className="rounded-lg border border-border-dark bg-bg-dark p-4 space-y-3">
                    <div>
                      <p className="text-sm font-medium text-text-dark">
                        {t('settings.mediaOutputDir')}
                      </p>
                      <p className="mt-1 text-xs text-text-muted">
                        {t('settings.mediaOutputDirDesc')}
                      </p>
                    </div>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={localMediaOutputDir}
                        placeholder={defaultMediaOutputDir}
                        onChange={(event) => {
                          setLocalMediaOutputDir(event.target.value);
                          setMediaOutputError(null);
                        }}
                        spellCheck={false}
                        className="min-w-0 flex-1 rounded border border-border-dark bg-surface-dark px-3 py-2 text-sm text-text-dark placeholder:text-text-muted focus:border-accent focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          void handleChooseMediaOutputDir();
                        }}
                        className="shrink-0 rounded border border-border-dark bg-surface-dark px-3 py-2 text-sm text-text-dark transition-colors hover:bg-bg-dark"
                      >
                        {t('settings.mediaOutputDirChoose')}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setLocalMediaOutputDir('');
                          setMediaOutputError(null);
                        }}
                        disabled={!localMediaOutputDir.trim()}
                        className="shrink-0 rounded border border-border-dark bg-surface-dark px-3 py-2 text-sm text-text-dark transition-colors hover:bg-bg-dark disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {t('settings.mediaOutputDirReset')}
                      </button>
                    </div>
                    <p className="text-xs text-text-muted">
                      {localMediaOutputDir.trim()
                        ? t('settings.mediaOutputDirCustom', { path: localMediaOutputDir.trim() })
                        : defaultMediaOutputDir
                          ? t('settings.mediaOutputDirUsingDefault', { path: defaultMediaOutputDir })
                          : t('settings.mediaOutputDirLoading')}
                    </p>
                    {mediaOutputError && (
                      <p className="text-xs text-red-400">{mediaOutputError}</p>
                    )}

                    {/* 一键迁移：把旧落盘位置里的素材复制到当前位置 */}
                    <div className="space-y-2 border-t border-border-dark pt-3">
                      <p className="text-xs text-text-muted">
                        {t('settings.mediaMigrateDesc')}
                      </p>
                      <button
                        type="button"
                        onClick={() => {
                          void handleMigrateMediaOutputFiles();
                        }}
                        disabled={isMigratingMedia}
                        className="rounded border border-border-dark bg-surface-dark px-3 py-2 text-sm text-text-dark transition-colors hover:bg-bg-dark disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {isMigratingMedia
                          ? t('settings.mediaMigrateRunning')
                          : t('settings.mediaMigrateStart')}
                      </button>
                      {mediaMigrateStatus && (
                        <p className="text-xs text-text-muted">{mediaMigrateStatus}</p>
                      )}
                    </div>
                  </div>

                  {/* 存量素材本地化：把还挂在第三方临时链接上的节点/模板搬回本地 */}
                  <div className="rounded-lg border border-border-dark bg-bg-dark p-4 space-y-3">
                    <div>
                      <p className="text-sm font-medium text-text-dark">
                        {t('settings.mediaLocalize')}
                      </p>
                      <p className="mt-1 text-xs text-text-muted">
                        {t('settings.mediaLocalizeDesc')}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        void handleLocalizeExistingMedia();
                      }}
                      disabled={isLocalizingMedia}
                      className="rounded border border-border-dark bg-surface-dark px-3 py-2 text-sm text-text-dark transition-colors hover:bg-bg-dark disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isLocalizingMedia
                        ? t('settings.mediaLocalizeRunning')
                        : t('settings.mediaLocalizeStart')}
                    </button>
                    {mediaLocalizeStatus && (
                      <p className="text-xs text-text-muted">{mediaLocalizeStatus}</p>
                    )}
                  </div>

                  {/* 未引用文件回收：生成的图片/视频/音频里已经没人用的那些 */}
                  <div className="rounded-lg border border-border-dark bg-bg-dark p-4 space-y-3">
                    <div>
                      <p className="text-sm font-medium text-text-dark">
                        {t('settings.mediaCleanup')}
                      </p>
                      <p className="mt-1 text-xs text-text-muted">
                        {t('settings.mediaCleanupDesc')}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        void handleCleanupMedia();
                      }}
                      disabled={isCleaningMedia}
                      className="rounded border border-border-dark bg-surface-dark px-3 py-2 text-sm text-text-dark transition-colors hover:bg-bg-dark disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isCleaningMedia
                        ? t('settings.mediaCleanupRunning')
                        : t('settings.mediaCleanupStart')}
                    </button>
                    {mediaCleanupStatus && (
                      <p className="text-xs text-text-muted">{mediaCleanupStatus}</p>
                    )}
                  </div>

                  {/* 素材库位置：素材原文件通常几个 GB，允许整体放到别的盘 */}
                  <div className="rounded-lg border border-border-dark bg-bg-dark p-4 space-y-3">
                    <div>
                      <p className="text-sm font-medium text-text-dark">
                        {t('settings.libraryDir')}
                      </p>
                      <p className="mt-1 text-xs text-text-muted">
                        {t('settings.libraryDirDesc')}
                      </p>
                    </div>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={localLibraryDir}
                        placeholder={libraryDirInfo?.defaultRoot ?? ''}
                        onChange={(event) => {
                          setLocalLibraryDir(event.target.value);
                          setLibraryDirError(null);
                          setLibraryDirStatus(null);
                        }}
                        spellCheck={false}
                        className="min-w-0 flex-1 rounded border border-border-dark bg-surface-dark px-3 py-2 text-sm text-text-dark placeholder:text-text-muted focus:border-accent focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          void (async () => {
                            try {
                              const picked = await chooseLibraryDirectory();
                              if (!picked) return;
                              setLocalLibraryDir(picked);
                              setLibraryDirError(null);
                              setLibraryDirStatus(null);
                            } catch (error) {
                              setLibraryDirError(
                                error instanceof Error ? error.message : String(error),
                              );
                            }
                          })();
                        }}
                        className="shrink-0 rounded border border-border-dark bg-surface-dark px-3 py-2 text-sm text-text-dark transition-colors hover:bg-bg-dark"
                      >
                        {t('settings.libraryDirChoose')}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setLocalLibraryDir('');
                          setLibraryDirError(null);
                          setLibraryDirStatus(null);
                        }}
                        disabled={!localLibraryDir.trim()}
                        className="shrink-0 rounded border border-border-dark bg-surface-dark px-3 py-2 text-sm text-text-dark transition-colors hover:bg-bg-dark disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {t('settings.libraryDirReset')}
                      </button>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          void handleSaveLibraryDir();
                        }}
                        disabled={isSavingLibraryDir || isMigratingLibrary}
                        className="rounded border border-border-dark bg-surface-dark px-3 py-2 text-sm text-text-dark transition-colors hover:bg-bg-dark disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {isSavingLibraryDir
                          ? t('settings.libraryDirSaving')
                          : t('settings.libraryDirSave')}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          void handleMigrateLibrary();
                        }}
                        disabled={isSavingLibraryDir || isMigratingLibrary}
                        className="rounded border border-border-dark bg-surface-dark px-3 py-2 text-sm text-text-dark transition-colors hover:bg-bg-dark disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {isMigratingLibrary
                          ? t('settings.libraryDirMigrateRunning')
                          : t('settings.libraryDirMigrateStart')}
                      </button>
                    </div>
                    <p className="text-xs text-text-muted">
                      {libraryDirInfo
                        ? libraryDirInfo.isCustom
                          ? t('settings.libraryDirCustom', { path: libraryDirInfo.root })
                          : t('settings.libraryDirUsingDefault', {
                              path: libraryDirInfo.defaultRoot,
                            })
                        : t('settings.libraryDirLoading')}
                    </p>
                    <p className="text-xs text-text-muted">
                      {t('settings.libraryDirMigrateDesc')}
                    </p>
                    {libraryDirError && <p className="text-xs text-red-400">{libraryDirError}</p>}
                    {libraryDirStatus && <p className="text-xs text-text-muted">{libraryDirStatus}</p>}
                  </div>

                  {/* 更新(原「关于」页移入) */}
                  <div className="rounded-lg border border-border-dark bg-bg-dark p-4 space-y-3">
                    <SettingsCheckboxCard
                      checked={localAutoCheckAppUpdateOnLaunch}
                      onCheckedChange={setLocalAutoCheckAppUpdateOnLaunch}
                      title={t('settings.autoCheckUpdateOnLaunch')}
                      description={t('settings.autoCheckUpdateOnLaunchDesc')}
                    />
                    <SettingsCheckboxCard
                      checked={localEnableUpdateDialog}
                      onCheckedChange={setLocalEnableUpdateDialog}
                      title={t('settings.enableUpdateDialog')}
                      description={t('settings.enableUpdateDialogDesc')}
                    />
                    <div className="pt-1">
                      <button
                        type="button"
                        onClick={() => {
                          void handleCheckUpdate();
                        }}
                        className="rounded border border-border-dark bg-surface-dark px-3 py-2 text-sm text-text-dark transition-colors hover:bg-bg-dark disabled:cursor-not-allowed disabled:opacity-50"
                        disabled={checkUpdateStatus === 'checking'}
                      >
                        {checkUpdateStatus === 'checking'
                          ? t('settings.checkingUpdate')
                          : t('settings.checkUpdateNow')}
                      </button>
                      {checkUpdateStatus !== '' && (
                        <p className="mt-2 text-xs text-text-muted">
                          {checkUpdateStatus === 'has-update' && t('settings.checkUpdateHasUpdate')}
                          {checkUpdateStatus === 'up-to-date' && t('settings.checkUpdateUpToDate')}
                          {checkUpdateStatus === 'failed' && t('settings.checkUpdateFailed')}
                          {checkUpdateStatus === 'checking' && t('settings.checkingUpdate')}
                        </p>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex justify-end border-t border-border-dark px-6 py-4">
                  <button
                    onClick={handleSave}
                    className="rounded bg-accent px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent/80"
                  >
                    {t('common.save')}
                  </button>
                </div>
              </>
            )}

          </div>
        </div>
      </div>
      </div>
    </OverlayLayerProvider>
  );
}
