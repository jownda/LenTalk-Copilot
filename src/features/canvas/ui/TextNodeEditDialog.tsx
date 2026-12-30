import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ArrowLeft, ArrowRight, Bot, Check, CheckCircle2, Loader2, Pencil, Plus, Redo2, Replace, RotateCcw, Search, Send, Sparkles, Square, Trash2, Undo2, Zap } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { UiButton, UiCheckbox, UiInput, UiModal, UiSelect } from '@/components/ui';
import { replaceAllText, replaceTextAt, resolveTextMatchIndexes } from '../application/textNodeEditing';
import {
  appendQuickPhrase,
  loadQuickPhrases,
  saveQuickPhrases,
} from '../application/quickPhrases';
import { isTextAnnotationNode, type CanvasNode } from '@/features/canvas/domain/canvasNodes';
import { useCanvasStore } from '@/stores/canvasStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useChatProviders } from '../application/chatProviders';
import { useTextAiEditStore } from '@/stores/textAiEditStore';

type TextNodeEditDialogMode = 'ai' | 'find';

interface TextNodeEditDialogProps {
  mode: TextNodeEditDialogMode | null;
  node: CanvasNode;
  onClose: () => void;
}


/** 快捷句式浮层：宽度、兜底高度、与按钮的间距、离视口的最小边距。 */
const QUICK_PANEL_WIDTH = 288;
const QUICK_PANEL_FALLBACK_HEIGHT = 300;
const QUICK_PANEL_GAP = 8;
const QUICK_PANEL_MARGIN = 8;

interface ChatModelOption {
  key: string;
  providerId: string;
  providerName: string;
  model: string;
  baseUrl: string;
  apiKey: string;
}

function renderHighlightedText(text: string, query: string, caseSensitive: boolean, activeIndex: number): ReactNode {
  const indexes = resolveTextMatchIndexes(text, query, caseSensitive);
  if (indexes.length === 0) return <span>{text || ' '}</span>;
  const queryLength = query.trim().length;
  const parts: ReactNode[] = [];
  let cursor = 0;
  indexes.forEach((index, matchIndex) => {
    if (index > cursor) parts.push(<span key={`text-${index}`}>{text.slice(cursor, index)}</span>);
    parts.push(
      <mark
        key={`match-${index}`}
        data-active={matchIndex === activeIndex ? 'true' : 'false'}
        className={`rounded px-0.5 ${matchIndex === activeIndex ? 'bg-amber-400 text-black' : 'bg-accent/35 text-text-dark'}`}
      >
        {text.slice(index, index + queryLength)}
      </mark>,
    );
    cursor = index + queryLength;
  });
  if (cursor < text.length) parts.push(<span key="text-tail">{text.slice(cursor)}</span>);
  return parts;
}

export function TextNodeEditDialog({ mode, node, onClose }: TextNodeEditDialogProps) {
  const { t } = useTranslation();
  const updateNodeData = useCanvasStore((state) => state.updateNodeData);
  const customApis = useChatProviders();
  const apiKeys = useSettingsStore((state) => state.apiKeys);
  const cinematicAiSelection = useSettingsStore((state) => state.cinematicAiSelection);
  const textNodeAiSelection = useSettingsStore((state) => state.textNodeAiSelection);
  const setTextNodeAiSelection = useSettingsStore((state) => state.setTextNodeAiSelection);
  const [instruction, setInstruction] = useState('');
  // 快捷句式：本地持久化的一批「常用修改要求」，点一下直接追加到输入框。
  const [quickPhrases, setQuickPhrases] = useState<string[]>(() => loadQuickPhrases());
  const [quickPanelOpen, setQuickPanelOpen] = useState(false);
  const [quickEditing, setQuickEditing] = useState(false);
  const quickPanelRef = useRef<HTMLDivElement | null>(null);
  const quickButtonRef = useRef<HTMLButtonElement | null>(null);
  // 面板 portal 到 body 上，坐标得自己算（见 updateQuickPanelPosition）。
  const [quickPanelPosition, setQuickPanelPosition] = useState<{ left: number; top: number } | null>(null);
  const [preserveMarkdown, setPreserveMarkdown] = useState(true);
  const [selectedModelKey, setSelectedModelKey] = useState('');
  // 会话状态放在 store 里, 弹窗只是它的视图 —— 关窗后请求继续跑、对话记忆也保留。
  const session = useTextAiEditStore((state) => state.sessions[node.id] ?? null);
  const startTextAiEdit = useTextAiEditStore((state) => state.start);
  const applyTextAiEdit = useTextAiEditStore((state) => state.apply);
  const undoTextAiEdit = useTextAiEditStore((state) => state.undo);
  const redoTextAiEdit = useTextAiEditStore((state) => state.redo);
  const cancelTextAiEdit = useTextAiEditStore((state) => state.cancel);
  const clearTextAiEdit = useTextAiEditStore((state) => state.clear);
  const aiResult = session?.result ?? null;
  const isGenerating = session?.status === 'running';
  const [clockMs, setClockMs] = useState(() => Date.now());
  useEffect(() => {
    if (!isGenerating) return;
    setClockMs(Date.now());
    const timer = window.setInterval(() => setClockMs(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [isGenerating]);
  const elapsedSeconds = isGenerating && session?.startedAt
    ? Math.max(0, Math.floor((clockMs - session.startedAt) / 1000))
    : 0;
  const progressChars = session?.progress?.chars ?? 0;
  const progressDetail = isGenerating
    ? `${t('textNodeEdit.elapsedSeconds', { seconds: elapsedSeconds })}${progressChars > 0 ? ` · ${t('textNodeEdit.streamedChars', { chars: progressChars })}` : ''}`
    : '';
  const messages = session?.messages ?? [];
  const canUndo = !isGenerating && (session?.past.length ?? 0) > 0;
  const canRedo = !isGenerating && (session?.future.length ?? 0) > 0;
  const [query, setQuery] = useState('');
  const [replacement, setReplacement] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [replaceNotice, setReplaceNotice] = useState<string | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const initializedNodeIdRef = useRef<string | null>(null);

  const text = isTextAnnotationNode(node) ? node.data.content : '';
  const chatModels = useMemo<ChatModelOption[]>(
    () => customApis.flatMap((api) => (api.chatModels ?? []).map((model) => ({
      key: `${api.id}:${model}`,
      providerId: api.id,
      providerName: api.name,
      model,
      baseUrl: api.baseUrl,
      apiKey: (apiKeys[`custom:${api.id}`] ?? api.apiKey ?? '').trim(),
    }))),
    [apiKeys, customApis],
  );
  const selectedModel = chatModels.find((option) => option.key === selectedModelKey) ?? chatModels[0] ?? null;
  const matchIndexes = useMemo(() => resolveTextMatchIndexes(text, query, caseSensitive), [caseSensitive, query, text]);

  useEffect(() => {
    const isNewNode = initializedNodeIdRef.current !== node.id;
    if (!isNewNode && selectedModelKey) return;
    if (isNewNode) {
      initializedNodeIdRef.current = node.id;
      setInstruction('');
      setQuery('');
      setReplacement('');
      setReplaceNotice(null);
      setActiveMatchIndex(0);
      setQuickPanelOpen(false);
      setQuickEditing(false);
    }
    const rememberedKey = `${textNodeAiSelection.provider}:${textNodeAiSelection.model}`;
    const globalKey = `${cinematicAiSelection.provider}:${cinematicAiSelection.model}`;
    const preferredKey = chatModels.some((option) => option.key === rememberedKey)
      ? rememberedKey
      : chatModels.some((option) => option.key === globalKey)
        ? globalKey
        : chatModels[0]?.key ?? '';
    setSelectedModelKey(preferredKey);
  }, [
    chatModels,
    cinematicAiSelection.model,
    cinematicAiSelection.provider,
    node.id,
    selectedModelKey,
    textNodeAiSelection.model,
    textNodeAiSelection.provider,
  ]);

  useEffect(() => {
    if (matchIndexes.length === 0) setActiveMatchIndex(0);
    else setActiveMatchIndex((current) => Math.min(current, matchIndexes.length - 1));
  }, [matchIndexes.length]);

  useEffect(() => {
    if (!previewRef.current || mode !== 'find') return;
    previewRef.current.querySelector<HTMLElement>('[data-active="true"]')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [activeMatchIndex, mode, query]);

  // 新消息、生成完成/失败时，对话区自动滚到底部（和 AI Agent 面板一致）。
  useEffect(() => {
    if (mode !== 'ai') return;
    const element = chatScrollRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [messages.length, mode, session?.status]);

  /** 点一条句式 → 追加到输入框末尾，并收起面板（选完即走，不挡视线）。 */
  const applyQuickPhrase = (phrase: string) => {
    setInstruction((current) => appendQuickPhrase(current, phrase));
    closeQuickPanel();
  };

  /** 编辑态只改内存；离开编辑态（或收起面板）时统一落盘，避免每敲一个字就写一次。 */
  const commitQuickPhrases = () => {
    setQuickPhrases((current) => saveQuickPhrases(current));
  };

  const closeQuickPanel = () => {
    commitQuickPhrases();
    setQuickPanelOpen(false);
    setQuickEditing(false);
  };

  const toggleQuickEditing = () => {
    if (quickEditing) commitQuickPhrases();
    setQuickEditing((current) => !current);
  };

  const updateQuickPhraseAt = (index: number, value: string) => {
    setQuickPhrases((current) =>
      current.map((item, position) => (position === index ? value : item)),
    );
  };

  const addQuickPhrase = () => {
    setQuickEditing(true);
    setQuickPhrases((current) => [...current, '']);
  };

  const removeQuickPhrase = (index: number) => {
    setQuickPhrases((current) =>
      saveQuickPhrases(current.filter((_, position) => position !== index)),
    );
  };

  /**
   * 面板贴住按钮弹出：右边缘对齐按钮、优先往上翻。
   *
   * 面板是 portal 到 body 的，不能靠父级的 `absolute` —— 弹窗内容区是可滚动的，
   * 绝对定位会被 `overflow` 裁掉一截（表现为「卡片下半截消失」）。所以这里用
   * `position: fixed` + 视口坐标，并做四边夹取，保证永远留在可视区内。
   */
  const updateQuickPanelPosition = useCallback(() => {
    const trigger = quickButtonRef.current;
    if (!trigger || typeof window === 'undefined') return;
    const rect = trigger.getBoundingClientRect();
    const panel = quickPanelRef.current;
    const width = panel?.offsetWidth || QUICK_PANEL_WIDTH;
    const height = panel?.offsetHeight || QUICK_PANEL_FALLBACK_HEIGHT;
    const margin = QUICK_PANEL_MARGIN;
    const gap = QUICK_PANEL_GAP;

    const left = Math.min(
      Math.max(margin, rect.right - width),
      Math.max(margin, window.innerWidth - width - margin),
    );
    // 上方放得下就往上，否则往下；两种都放不下时贴着视口底边。
    const aboveTop = rect.top - gap - height;
    const belowTop = rect.bottom + gap;
    const top = aboveTop >= margin
      ? aboveTop
      : Math.min(belowTop, Math.max(margin, window.innerHeight - height - margin));

    setQuickPanelPosition({ left, top });
  }, []);

  // 打开时定位一次；之后跟随窗口缩放与滚动（捕获阶段才能收到内层容器的滚动）。
  useEffect(() => {
    if (!quickPanelOpen) return;
    updateQuickPanelPosition();
    window.addEventListener('resize', updateQuickPanelPosition);
    window.addEventListener('scroll', updateQuickPanelPosition, true);
    return () => {
      window.removeEventListener('resize', updateQuickPanelPosition);
      window.removeEventListener('scroll', updateQuickPanelPosition, true);
    };
  }, [quickPanelOpen, quickEditing, quickPhrases.length, updateQuickPanelPosition]);

  /**
   * 点面板外面即收起。
   *
   * 用**捕获阶段**监听：弹窗（UiModal）内部多处会 `stopPropagation`，
   * 冒泡到 document 的 mousedown 会被吞掉，表现为「点旁边没反应」。
   */
  useEffect(() => {
    if (!quickPanelOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (quickPanelRef.current?.contains(target)) return;
      if (quickButtonRef.current?.contains(target)) return;
      closeQuickPanel();
    };
    document.addEventListener('mousedown', handlePointerDown, true);
    return () => document.removeEventListener('mousedown', handlePointerDown, true);
  }, [quickPanelOpen]);

  const handleSend = async () => {
    const trimmed = instruction.trim();
    if (!trimmed || !selectedModel || isGenerating) return;
    setTextNodeAiSelection({ provider: selectedModel.providerId, model: selectedModel.model });
    // 先清空输入框，让对话手感像聊天；请求交给 store，关掉弹窗也不会中断。
    setInstruction('');
    void startTextAiEdit({
      nodeId: node.id,
      text,
      instruction: trimmed,
      preserveMarkdown,
      baseUrl: selectedModel.baseUrl,
      apiKey: selectedModel.apiKey,
      model: selectedModel.model,
      modelLabel: `${selectedModel.providerName} · ${selectedModel.model}`,
    });
  };

  // 快捷键：弹窗打开且焦点不在输入框时，Ctrl/Cmd+Z 撤销本轮修改，Ctrl/Cmd+Shift+Z 或 Ctrl/Cmd+Y 重做。
  // 用捕获阶段拦截，避免同时触发画布的全局撤销；输入框内仍保留浏览器原生的文字撤销。
  useEffect(() => {
    if (mode !== 'ai') return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const tagName = target?.tagName;
      if (tagName === 'INPUT' || tagName === 'TEXTAREA' || target?.isContentEditable) return;
      const key = event.key.toLowerCase();
      const isUndo = key === 'z' && !event.shiftKey;
      const isRedo = (key === 'z' && event.shiftKey) || (key === 'y' && !event.shiftKey);
      if (!isUndo && !isRedo) return;
      // 弹窗打开时由对话修改自己接管撤销/重做，避免误撤画布背后别的节点操作。
      event.preventDefault();
      event.stopPropagation();
      if (isGenerating) return;
      if (isUndo) undoTextAiEdit(node.id);
      else redoTextAiEdit(node.id);
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isGenerating, mode, node.id, redoTextAiEdit, undoTextAiEdit]);

  const handleNewConversation = () => {
    if (isGenerating) return;
    clearTextAiEdit(node.id);
    setInstruction('');
    closeQuickPanel();
  };

  const replaceAll = () => {
    if (!query.trim()) {
      setReplaceNotice(t('textNodeEdit.enterFind'));
      return;
    }
    if (matchIndexes.length === 0) {
      setReplaceNotice(t('textNodeEdit.noMatches'));
      return;
    }
    updateNodeData(node.id, { content: replaceAllText(text, query, replacement, caseSensitive) });
    setActiveMatchIndex(0);
    setReplaceNotice(t('textNodeEdit.replacedAll', { count: matchIndexes.length }));
  };

  const replaceCurrent = () => {
    if (!query.trim()) {
      setReplaceNotice(t('textNodeEdit.enterFind'));
      return;
    }
    if (matchIndexes.length === 0) {
      setReplaceNotice(t('textNodeEdit.noMatches'));
      return;
    }
    const nextText = replaceTextAt(text, query, replacement, matchIndexes[activeMatchIndex] ?? matchIndexes[0]);
    updateNodeData(node.id, { content: nextText });
    setActiveMatchIndex(Math.min(activeMatchIndex, Math.max(0, resolveTextMatchIndexes(nextText, query, caseSensitive).length - 1)));
    setReplaceNotice(t('textNodeEdit.replacedOne'));
  };

  const title = mode === 'ai' ? t('textNodeEdit.aiTitle') : t('textNodeEdit.findTitle');
  return (
    <UiModal
      isOpen={Boolean(mode)}
      title={title}
      onClose={onClose}
      widthClassName={mode === 'ai' ? 'w-[min(1180px,calc(100vw-32px))]' : 'w-[min(680px,calc(100vw-32px))]'}
      footer={
        mode === 'ai' ? (
          <>
            <UiButton variant="ghost" size="sm" onClick={onClose}>{t('common.close')}</UiButton>
            {aiResult ? <UiButton variant="primary" size="sm" disabled={isGenerating} onClick={() => { applyTextAiEdit(node.id); onClose(); }}>{t('textNodeEdit.applyResult')}</UiButton> : null}
          </>
        ) : (
          <UiButton variant="ghost" size="sm" onClick={onClose}>{t('common.close')}</UiButton>
        )
      }
    >
      {mode === 'ai' ? (
        <div className="grid gap-3 lg:h-[min(640px,calc(100vh-15rem))] lg:grid-cols-[minmax(0,1fr)_360px]">
          {/* 左侧：修改预览。原文 / 修改稿左右对照，应用前不会写回文本节点。 */}
          <div className="flex h-[360px] min-h-0 flex-col overflow-hidden rounded-lg border border-white/10 bg-bg-dark/25 lg:h-auto">
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-white/10 px-3 py-1.5">
              <span className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-text-dark">
                <Sparkles className="h-3.5 w-3.5 text-accent" />
                {t('textNodeEdit.previewPanel')}
              </span>
              <div className="flex min-w-0 items-center gap-1.5">
                <span
                  className={`hidden min-w-0 truncate text-[11px] sm:block ${
                    isGenerating ? 'text-accent' : aiResult ? 'text-emerald-300' : 'text-text-muted'
                  }`}
                >
                  {isGenerating ? (
                    <span className="flex items-center gap-1.5">
                      <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                      <span className="truncate">
                        {t('textNodeEdit.generating')} · {progressDetail}
                      </span>
                    </span>
                  ) : aiResult ? (
                    t('textNodeEdit.previewNotApplied')
                  ) : session?.messages.length ? (
                    t('textNodeEdit.appliedHint')
                  ) : (
                    t('textNodeEdit.previewHint')
                  )}
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => undoTextAiEdit(node.id)}
                    disabled={!canUndo}
                    title={t('textNodeEdit.undoTitle')}
                    aria-label={t('textNodeEdit.undoTitle')}
                    className="inline-flex items-center gap-1 rounded-md border border-white/10 px-1.5 py-1 text-[11px] text-text-muted transition-colors hover:bg-bg-dark hover:text-text-dark disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <Undo2 className="h-3 w-3" />
                    {t('textNodeEdit.undo')}
                  </button>
                  <button
                    type="button"
                    onClick={() => redoTextAiEdit(node.id)}
                    disabled={!canRedo}
                    title={t('textNodeEdit.redoTitle')}
                    aria-label={t('textNodeEdit.redoTitle')}
                    className="inline-flex items-center gap-1 rounded-md border border-white/10 px-1.5 py-1 text-[11px] text-text-muted transition-colors hover:bg-bg-dark hover:text-text-dark disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <Redo2 className="h-3 w-3" />
                    {t('textNodeEdit.redo')}
                  </button>
                </div>
              </div>
            </div>
            <div className="grid min-h-0 flex-1 md:grid-cols-2">
              <section className="flex min-h-0 flex-col border-b border-white/10 md:border-b-0 md:border-r md:border-white/10">
                <div className="shrink-0 px-3 pt-2 text-[11px] font-medium text-text-muted">{t('textNodeEdit.original')}</div>
                <div className="ui-scrollbar min-h-[150px] flex-1 overflow-auto whitespace-pre-wrap break-words p-3 text-xs leading-5 text-text-muted">
                  {text || t('node.textAnnotation.empty')}
                </div>
              </section>
              <section className="flex min-h-0 flex-col">
                <div className="shrink-0 px-3 pt-2 text-[11px] font-medium text-text-muted">{t('textNodeEdit.preview')}</div>
                <div className={`ui-scrollbar min-h-[150px] flex-1 overflow-auto whitespace-pre-wrap break-words p-3 text-xs leading-5 ${aiResult ? 'text-text-dark' : 'text-text-muted'}`}>
                  {aiResult?.text || t('textNodeEdit.previewHint')}
                </div>
              </section>
            </div>
          </div>

          {/* 右侧：多轮修改对话。历史与上下文按节点保留，关窗重开还在。 */}
          <section className="flex h-[420px] min-h-0 flex-col overflow-hidden rounded-lg border border-border-dark bg-bg-dark/35 lg:h-auto">
            <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border-dark px-3 py-2">
              <span className="flex items-center gap-1.5 text-xs font-medium text-text-dark">
                <Bot className="h-3.5 w-3.5 text-accent" />
                {t('textNodeEdit.chatTitle')}
              </span>
              <button
                type="button"
                onClick={handleNewConversation}
                disabled={isGenerating || messages.length === 0}
                title={t('textNodeEdit.newChatTitle')}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-text-muted transition-colors hover:bg-bg-dark hover:text-text-dark disabled:cursor-not-allowed disabled:opacity-40"
              >
                <RotateCcw className="h-3 w-3" />
                {t('textNodeEdit.newChat')}
              </button>
            </header>

            <div ref={chatScrollRef} className="ui-scrollbar min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3">
              {messages.length === 0 ? (
                <div className="space-y-2 rounded-lg bg-surface-dark px-3 py-2 text-xs leading-relaxed text-text-dark">
                  <p>{t('textNodeEdit.chatEmpty')}</p>
                  <p className="text-text-muted">{t('textNodeEdit.chatHint')}</p>
                </div>
              ) : (
                messages.map((message) => (
                  <div
                    key={message.id}
                    className={`rounded-lg px-3 py-2 text-xs leading-relaxed ${
                      message.role === 'user'
                        ? 'ml-auto max-w-[88%] whitespace-pre-wrap break-words bg-accent text-white'
                        : 'w-full bg-surface-dark text-text-dark'
                    }`}
                  >
                    {message.role === 'user' ? (
                      message.content
                    ) : message.status === 'pending' ? (
                      <span className="flex items-start gap-2 text-text-muted">
                        <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                        <span className="min-w-0">
                          {t('textNodeEdit.assistantThinking')}
                          {progressDetail ? <span className="mt-0.5 block text-[11px]">{progressDetail}</span> : null}
                        </span>
                      </span>
                    ) : message.status === 'error' ? (
                      <span className="flex gap-1.5 text-red-300">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span className="min-w-0 break-words">{message.error || session?.error || t('textNodeEdit.aiInvalidResult')}</span>
                      </span>
                    ) : (
                      <div className="space-y-1.5">
                        <div className="flex items-start gap-1.5 text-emerald-300">
                          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                          <span className="min-w-0 break-words">{message.summary?.assessment || t('textNodeEdit.assessed')}</span>
                        </div>
                        {message.summary?.issues.length ? (
                          <div className="break-words text-amber-200">{t('textNodeEdit.issues')}: {message.summary.issues.join('；')}</div>
                        ) : null}
                        {message.summary?.changes.length ? (
                          <div className="break-words text-text-muted">{t('textNodeEdit.changes')}: {message.summary.changes.join('；')}</div>
                        ) : null}
                        <div className="text-[10px] text-text-muted">{t('textNodeEdit.previewUpdated')}</div>
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>

            <div className="shrink-0 border-t border-border-dark p-2.5">
              <div className="rounded-lg border border-border-dark bg-surface-dark px-2 py-1.5">
                <textarea
                  value={instruction}
                  onChange={(event) => setInstruction(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      void handleSend();
                    }
                  }}
                  placeholder={t('textNodeEdit.instructionPlaceholder')}
                  rows={3}
                  className="min-h-[64px] max-h-40 w-full resize-none overflow-y-auto bg-transparent py-1 text-xs leading-relaxed text-text-dark outline-none placeholder:text-text-muted"
                />
                <div className="flex items-center justify-between gap-2">
                  <label className="flex min-w-0 cursor-pointer items-center gap-1.5 text-[11px] text-text-muted">
                    <UiCheckbox checked={preserveMarkdown} onCheckedChange={setPreserveMarkdown} />
                    <span className="truncate">{t('textNodeEdit.preserveMarkdown')}</span>
                  </label>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {/* 快捷句式：常用修改要求一键追加，句式由用户自己维护；紧挨发送按钮左侧 */}
                    <button
                      ref={quickButtonRef}
                      type="button"
                      aria-label={t('textNodeEdit.quickPhrases')}
                      title={t('textNodeEdit.quickPhrases')}
                      onClick={() => (quickPanelOpen ? closeQuickPanel() : setQuickPanelOpen(true))}
                      className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border transition-colors ${quickPanelOpen ? 'border-accent/60 bg-accent/20 text-accent' : 'border-white/15 text-text-muted hover:bg-bg-dark hover:text-text-dark'}`}
                    >
                      <Zap className="h-3.5 w-3.5" />
                    </button>
                    {isGenerating ? (
                      <UiButton
                        variant="ghost"
                        size="sm"
                        className="shrink-0 gap-1 px-2.5 text-[11px]"
                        onClick={() => cancelTextAiEdit(node.id)}
                      >
                        <Square className="h-3 w-3" />
                        {t('textNodeEdit.cancelGeneration')}
                      </UiButton>
                    ) : (
                      <UiButton
                        variant="primary"
                        size="sm"
                        className="shrink-0 gap-1 px-2.5 text-[11px]"
                        disabled={!instruction.trim() || !selectedModel}
                        onClick={() => void handleSend()}
                      >
                        <Send className="h-3.5 w-3.5" />
                        {t('textNodeEdit.send')}
                      </UiButton>
                    )}
                  </div>
                </div>
              </div>
              <div className="mt-2 flex items-center gap-2">
                <span className="shrink-0 text-[11px] text-text-muted">{t('textNodeEdit.model')}</span>
                <UiSelect
                  value={selectedModelKey}
                  onChange={(event) => {
                    const nextKey = event.target.value;
                    setSelectedModelKey(nextKey);
                    const nextModel = chatModels.find((option) => option.key === nextKey);
                    if (nextModel) setTextNodeAiSelection({ provider: nextModel.providerId, model: nextModel.model });
                  }}
                  disabled={chatModels.length === 0 || isGenerating}
                  aria-label={t('textNodeEdit.model')}
                  className="min-w-0 flex-1"
                >
                  {chatModels.length === 0 ? <option value="">{t('textNodeEdit.noModel')}</option> : chatModels.map((option) => <option key={option.key} value={option.key}>{option.providerName} / {option.model}</option>)}
                </UiSelect>
              </div>
            </div>

            {quickPanelOpen && typeof document !== 'undefined' && createPortal(
              <div
                ref={quickPanelRef}
                style={{
                  left: quickPanelPosition?.left ?? 0,
                  top: quickPanelPosition?.top ?? 0,
                  // 首次渲染还没量到尺寸，先藏起来，避免在错误位置闪一下。
                  visibility: quickPanelPosition ? 'visible' : 'hidden',
                }}
                className="fixed z-[1200] w-72 rounded-lg border border-border-dark bg-surface-dark p-2 shadow-2xl"
              >
                <div className="flex items-center justify-between px-1 pb-1.5">
                  <span className="text-[11px] font-medium text-text-dark">{t('textNodeEdit.quickPhrases')}</span>
                  <button type="button" onClick={toggleQuickEditing} className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-text-muted transition-colors hover:bg-bg-dark hover:text-text-dark">
                    {quickEditing ? <><Check className="h-3 w-3" />{t('textNodeEdit.quickPhrasesDone')}</> : <><Pencil className="h-3 w-3" />{t('textNodeEdit.quickPhrasesEdit')}</>}
                  </button>
                </div>
                <div className="ui-scrollbar max-h-56 space-y-1 overflow-y-auto">
                  {quickPhrases.length === 0 && <p className="px-1 py-2 text-[11px] text-text-muted">{t('textNodeEdit.quickPhrasesEmpty')}</p>}
                  {quickPhrases.map((phrase, index) => (quickEditing ? (
                    <div key={`phrase-edit-${index}`} className="flex items-center gap-1">
                      <UiInput value={phrase} onChange={(event) => updateQuickPhraseAt(index, event.target.value)} placeholder={t('textNodeEdit.quickPhrasesPlaceholder')} spellCheck={false} className="h-7 px-2 py-1 text-xs" />
                      <button type="button" onClick={() => removeQuickPhrase(index)} title={t('textNodeEdit.quickPhrasesRemove')} className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border border-white/15 text-text-muted transition-colors hover:bg-bg-dark hover:text-red-300"><Trash2 className="h-3 w-3" /></button>
                    </div>
                  ) : (
                    <button key={`phrase-${index}`} type="button" onClick={() => applyQuickPhrase(phrase)} title={phrase} className="block w-full truncate rounded px-1.5 py-1 text-left text-[11px] text-text-dark transition-colors hover:bg-bg-dark">{phrase}</button>
                  )))}
                </div>
                <div className="mt-1.5 flex items-center justify-between border-t border-border-dark pt-1.5">
                  <button type="button" onClick={addQuickPhrase} className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-text-muted transition-colors hover:bg-bg-dark hover:text-text-dark"><Plus className="h-3 w-3" />{t('textNodeEdit.quickPhrasesAdd')}</button>
                  {!quickEditing && <span className="text-[10px] text-text-muted">{t('textNodeEdit.quickPhrasesHint')}</span>}
                </div>
              </div>,
              document.body,
            )}
          </section>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="grid gap-2 md:grid-cols-[1fr_1fr_auto]">
            <label className="space-y-1"><span className="block text-xs text-text-muted">{t('textNodeEdit.find')}</span><UiInput value={query} onChange={(event) => { setQuery(event.target.value); setReplaceNotice(null); }} placeholder={t('textNodeEdit.findPlaceholder')} autoFocus /></label>
            <label className="space-y-1"><span className="block text-xs text-text-muted">{t('textNodeEdit.replaceWith')}</span><UiInput value={replacement} onChange={(event) => { setReplacement(event.target.value); setReplaceNotice(null); }} placeholder={t('textNodeEdit.replacePlaceholder')} /></label>
            <label className="flex items-end gap-2 pb-2 text-xs text-text-muted"><UiCheckbox checked={caseSensitive} onCheckedChange={setCaseSensitive} />{t('textNodeEdit.caseSensitive')}</label>
          </div>
          <div className="flex flex-wrap items-center gap-2 border-b border-white/10 pb-3"><span className="mr-auto text-xs text-text-muted">{query.trim() ? t('textNodeEdit.matchCount', { count: matchIndexes.length }) : t('textNodeEdit.enterFind')}</span><UiButton variant="muted" size="sm" disabled={matchIndexes.length === 0} onClick={() => setActiveMatchIndex((activeMatchIndex - 1 + matchIndexes.length) % matchIndexes.length)}><ArrowLeft className="h-3.5 w-3.5" />{t('textNodeEdit.previous')}</UiButton><UiButton variant="muted" size="sm" disabled={matchIndexes.length === 0} onClick={() => setActiveMatchIndex((activeMatchIndex + 1) % matchIndexes.length)}>{t('textNodeEdit.next')}<ArrowRight className="h-3.5 w-3.5" /></UiButton><UiButton variant="muted" size="sm" disabled={!query.trim()} onClick={replaceCurrent}><Replace className="h-3.5 w-3.5" />{t('textNodeEdit.replace')}</UiButton><UiButton variant="primary" size="sm" disabled={!query.trim()} onClick={replaceAll}><Replace className="h-3.5 w-3.5" />{t('textNodeEdit.replaceAll')}</UiButton></div>
          {replaceNotice ? <div className="flex items-center gap-2 rounded-lg border border-emerald-400/25 bg-emerald-400/10 px-3 py-2 text-xs text-emerald-200"><CheckCircle2 className="h-3.5 w-3.5 shrink-0" />{replaceNotice}</div> : null}
          <div ref={previewRef} className="ui-scrollbar max-h-[48vh] overflow-auto whitespace-pre-wrap rounded-lg border border-white/10 bg-bg-dark/35 p-4 text-sm leading-6 text-text-dark">{renderHighlightedText(text, query, caseSensitive, activeMatchIndex)}</div>
          <div className="flex items-center gap-2 text-[11px] text-text-muted"><Search className="h-3.5 w-3.5" />{t('textNodeEdit.findHint')}</div>
        </div>
      )}
    </UiModal>
  );
}