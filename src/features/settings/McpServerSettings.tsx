import { useCallback, useEffect, useState } from 'react';
import { Check, Copy, RefreshCw, Server, ShieldCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { getMcpServerInfo, type McpServerInfo } from '@/commands/mcp';

function CopyButton({ value, label }: { value: string; label: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };

  return (
    <button
      type="button"
      onClick={() => void copy()}
      className="flex shrink-0 items-center gap-1 rounded-md border border-border-dark px-2 py-1 text-[11px] text-text-muted transition-colors hover:border-accent/50 hover:text-text-dark"
      title={label}
    >
      {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
      {t(copied ? 'settings.mcpCopied' : 'settings.mcpCopy')}
    </button>
  );
}

/**
 * 本机 MCP 服务设置卡片：展示 HTTP / stdio 接入配置，方便 Codex、豆包等 Agent 直接控制画布。
 * 服务本身由 Rust 侧随应用启动，这里只负责展示与复制配置。
 */
export function McpServerSettings() {
  const { t } = useTranslation();
  const [info, setInfo] = useState<McpServerInfo | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setInfo(await getMcpServerInfo());
    } catch {
      setInfo(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const running = Boolean(info?.enabled);
  const toolsText = info?.tools.join(', ');

  return (
    <div className="rounded-lg border border-border-dark bg-bg-dark/60 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-accent/10 text-accent">
            <Server className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <h3 className="text-sm font-medium text-text-dark">
              {t('settings.mcpTitle')}
            </h3>
            <p className="mt-0.5 text-xs text-text-muted">
              {t('settings.mcpDesc')}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] ${
              running
                ? 'bg-emerald-500/10 text-emerald-400'
                : 'bg-bg-dark text-text-muted'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${running ? 'bg-emerald-400' : 'bg-text-muted/50'}`}
            />
            {loading
              ? t('settings.mcpLoading')
              : running
                ? `${t('settings.mcpRunning')} · 127.0.0.1:${info?.port}`
                : t('settings.mcpStopped')}
          </span>
          <button
            type="button"
            onClick={() => void load()}
            className="flex h-7 w-7 items-center justify-center rounded-md border border-border-dark text-text-muted transition-colors hover:border-accent/50 hover:text-text-dark"
            title={t('settings.mcpRefresh')}
            aria-label={t('settings.mcpRefresh')}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {!loading && !info && (
        <p className="mt-3 text-xs text-red-400">{t('settings.mcpUnavailable')}</p>
      )}

      {info && (
        <div className="mt-3 space-y-3">
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-text-dark">{t('settings.mcpCodexLabel')}</span>
              <CopyButton value={info.codexToml} label={t('settings.mcpCodexLabel')} />
            </div>
            <pre className="ui-scrollbar overflow-x-auto rounded-md bg-black/30 px-2.5 py-2 text-[11px] leading-relaxed text-text-dark">
              {info.codexToml}
            </pre>
            <p className="text-[11px] text-text-muted">{t('settings.mcpCodexHint')}</p>
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-text-dark">
                {t('settings.mcpHttpLabel')}
              </span>
              {info.urlWithToken && <CopyButton value={info.urlWithToken} label={t('settings.mcpHttpLabel')} />}
            </div>
            <code className="block overflow-x-auto rounded-md bg-black/30 px-2.5 py-2 text-[11px] leading-relaxed text-text-dark">
              {info.url || t('settings.mcpStopped')}
            </code>
            <p className="text-[11px] text-text-muted">
              {t('settings.mcpHttpHint')}
            </p>
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-text-dark">
                {t('settings.mcpStdioLabel')}
              </span>
              <CopyButton value={info.stdioJson} label={t('settings.mcpStdioLabel')} />
            </div>
            <pre className="ui-scrollbar overflow-x-auto rounded-md bg-black/30 px-2.5 py-2 text-[11px] leading-relaxed text-text-dark">
              {info.stdioJson}
            </pre>
            <p className="text-[11px] text-text-muted">
              {t('settings.mcpStdioHint')}
            </p>
          </div>

          <div className="flex items-start gap-2 rounded-md bg-accent/5 px-2.5 py-2 text-[11px] text-text-muted">
            <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
            <span>
              {t('settings.mcpToolsDesc')}
              <code className="ml-1 break-all text-text-dark">{toolsText}</code>
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
