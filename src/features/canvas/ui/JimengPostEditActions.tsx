import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Scissors, WandSparkles } from 'lucide-react';
import { UiButton, UiChipButton, UiModal, UiSelect, UiTextArea } from '@/components/ui';
import type { CanvasNode } from '../domain/canvasNodes';
import type { JimengPostEditOperation, JimengPostEditTask } from '../domain/jimengPostEdit';
import { recoverJimengPostEdit, startJimengPostEdit } from '../application/jimengPostEdit';

export function JimengPostEditActions({ node, imageSource, videoSource }: {
  node: CanvasNode; imageSource: string | null; videoSource: string | null;
}) {
  const { t } = useTranslation();
  const [operation, setOperation] = useState<JimengPostEditOperation | null>(null);
  const [fps, setFps] = useState('60');
  const [resolution, setResolution] = useState('480p');
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [quoteDismissed, setQuoteDismissed] = useState(false);
  const task = node.data.jimengPostEdit as JimengPostEditTask | undefined;
  const actions: JimengPostEditOperation[] = imageSource ? ['cutout-image'] : videoSource
    ? ['interpolate-video', 'video-edit', 'depth-capture-video'] : [];
  const submit = async () => {
    if (!operation || busy) return;
    const source = operation.endsWith('image') ? imageSource : videoSource;
    if (!source) return;
    setBusy(true); setError('');
    try {
      await startJimengPostEdit(node.id, source, {
        operation, ...(operation === 'interpolate-video' ? { fps: Number(fps) } : {}),
        ...(operation === 'depth-capture-video' ? { resolution } : {}),
        ...(operation === 'video-edit' ? { prompt } : {}),
      });
      setOperation(null);
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  return <>
    {actions.map((action) => <UiChipButton key={action}
      className="h-8 rounded-full px-2.5 text-xs"
      onClick={(event) => { event.stopPropagation(); setError(''); setOperation(action); }}>
      {action === 'cutout-image' ? <Scissors className="h-3.5 w-3.5" /> : <WandSparkles className="h-3.5 w-3.5" />}
      {t(`jimengPostEdit.${action}`)}
    </UiChipButton>)}
    {task?.handle && task.stage !== 'succeeded' && <UiChipButton className="h-8 rounded-full px-2.5 text-xs"
      onClick={(event) => { event.stopPropagation(); setQuoteDismissed(false); void recoverJimengPostEdit(node.id); }}>
      {t('jimengPostEdit.recover')}
    </UiChipButton>}
    <UiModal isOpen={Boolean(operation)} title={operation ? t(`jimengPostEdit.${operation}`) : ''}
      onClose={() => setOperation(null)} widthClassName="w-[440px]">
      <div className="space-y-3">
        <p className="text-xs text-text-muted">{t('jimengPostEdit.providerHint')}</p>
        {operation === 'interpolate-video' && <label className="block space-y-2 text-xs">
          <span>{t('jimengPostEdit.fps')}</span><UiSelect value={fps} onChange={(e) => setFps(e.target.value)}>
            <option value="30">30 FPS</option><option value="60">60 FPS</option>
          </UiSelect><p className="text-text-muted">{t('jimengPostEdit.fpsHint')}</p>
        </label>}
        {operation === 'depth-capture-video' && <label className="block space-y-2 text-xs">
          <span>{t('jimengPostEdit.resolution')}</span><UiSelect value={resolution} onChange={(e) => setResolution(e.target.value)}>
            <option value="480p">480p</option><option value="720p">720p</option>
          </UiSelect><p className="text-text-muted">{t('jimengPostEdit.depthHint')}</p>
        </label>}
        {operation === 'video-edit' && <UiTextArea rows={5} value={prompt} onChange={(e) => setPrompt(e.target.value)}
          placeholder={t('jimengPostEdit.promptHint')} />}
        {error && <p className="text-xs text-red-400">{error}</p>}
        <div className="flex justify-end gap-2"><UiButton size="sm" onClick={() => setOperation(null)}>{t('common.cancel')}</UiButton>
          <UiButton size="sm" variant="primary" disabled={busy || (operation === 'video-edit' && !prompt.trim())} onClick={() => void submit()}>
            {t('canvas.generate')}
          </UiButton></div>
      </div>
    </UiModal>
    <UiModal isOpen={task?.stage === 'approval' && !quoteDismissed} title={t('jimengPostEdit.creditTitle')}
      onClose={() => setQuoteDismissed(true)} widthClassName="w-[420px]">
      <p className="text-sm text-text-dark">{t('jimengPostEdit.creditHint', { credits: task?.minimumCredits })}</p>
      <p className="mt-2 text-xs text-text-muted">{t('jimengPostEdit.creditLater')}</p>
      <div className="mt-4 flex justify-end gap-2"><UiButton size="sm" onClick={() => setQuoteDismissed(true)}>{t('common.cancel')}</UiButton>
      <UiButton size="sm" variant="primary" disabled={busy || task?.minimumCredits == null}
        onClick={() => { setBusy(true); void recoverJimengPostEdit(node.id, task?.minimumCredits ?? undefined).finally(() => setBusy(false)); }}>
        {t('jimengPostEdit.approve')}
      </UiButton></div>
    </UiModal>
  </>;
}
