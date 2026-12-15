import i18n from '@/i18n';
import { useCanvasStore } from '@/stores/canvasStore';
import { checkpointCurrentProject, useProjectStore } from '@/stores/projectStore';
import { useJimengCanvasCliStore } from '@/stores/jimengCanvasCliStore';
import { CANVAS_NODE_TYPES } from '../domain/canvasNodes';
import type { JimengPostEditGateway, JimengPostEditPlan, JimengPostEditResult, JimengPostEditTask } from '../domain/jimengPostEdit';
import { jimengPostEditGateway } from '../infrastructure/jimengPostEditGateway';
import { ensureJimengCanvasProject } from './jimengCanvasProject';
import { imageUrlToDataUrl } from './imageData';
import { CURRENT_RUNTIME_SESSION_ID } from './generationErrorReport';

const active = new Set<string>();
const starting = new Set<string>();
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isObservationInterrupted(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /No final result was observed|\b40012\b|\b20089\b|timed? out|timeout|超过 \d+ 秒未返回|正在执行其它任务|network error|connection reset/i.test(message);
}

async function executeOnce(handle: NonNullable<JimengPostEditTask['handle']>, gateway: JimengPostEditGateway, credits?: number) {
  try { return await (credits === undefined ? gateway.execute(handle) : gateway.execute(handle, credits)); }
  catch (error) {
    if (!isObservationInterrupted(error)) throw error;
    // The submit request may have reached the server. Only read the same identity.
    return { state: 'pending' as const };
  }
}

export function getJimengPostEditTask(nodeId: string): JimengPostEditTask | undefined {
  return useCanvasStore.getState().nodes.find((n) => n.id === nodeId)?.data.jimengPostEdit as JimengPostEditTask | undefined;
}

function applyResult(nodeId: string, result: JimengPostEditResult) {
  const task = getJimengPostEditTask(nodeId);
  if (!task?.handle) return;
  const done = result.state === 'succeeded' && Boolean(result.path);
  useCanvasStore.getState().updateNodeData(nodeId, {
    jimengPostEdit: { ...task, stage: done ? 'succeeded' : result.state === 'approval' ? 'approval' : 'pending', minimumCredits: result.minimumCredits },
    isGenerating: !done && result.state !== 'approval',
    generationError: result.state === 'approval' ? i18n.t('jimengPostEdit.awaitingCredit', { credits: result.minimumCredits }) : null,
    ...(done ? {
      ...(task.handle.plan.operation.endsWith('image') ? { imageUrl: result.path } : { sourcePath: result.path, mediaType: 'video' }),
      generationResultProtected: true, generationStartedAt: null, generationClientSessionId: null,
    } : {}),
  });
}

async function observe(nodeId: string, projectId: string | null, gateway: JimengPostEditGateway) {
  const started = Date.now();
  let interruptions = 0;
  while (Date.now() - started < 20 * 60_000) {
    if (useProjectStore.getState().currentProjectId !== projectId) return;
    const task = getJimengPostEditTask(nodeId);
    if (!task?.handle) return;
    let result: JimengPostEditResult;
    try { result = await gateway.status(task.handle); interruptions = 0; }
    catch (error) {
      if (!isObservationInterrupted(error)) throw error;
      if (++interruptions > 2) break;
      await delay(5000);
      continue;
    }
    if (useProjectStore.getState().currentProjectId !== projectId) return;
    applyResult(nodeId, result);
    if (result.state === 'approval' || (result.state === 'succeeded' && result.path)) return;
    await delay(5000);
  }
  if (useProjectStore.getState().currentProjectId !== projectId) return;
  const task = getJimengPostEditTask(nodeId);
  if (task?.handle) useCanvasStore.getState().updateNodeData(nodeId, {
    jimengPostEdit: { ...task, stage: 'paused' }, isGenerating: false,
    generationError: i18n.t('jimengPostEdit.waitTimeout'),
  });
}

function fail(nodeId: string, error: unknown) {
  const task = getJimengPostEditTask(nodeId);
  if (!task) return;
  useCanvasStore.getState().updateNodeData(nodeId, {
    jimengPostEdit: { ...task, stage: 'error' }, isGenerating: false,
    generationError: error instanceof Error ? error.message : String(error),
  });
}

/** Queries always recover the original submission; only an explicit quote approval can execute it again. */
export async function recoverJimengPostEdit(nodeId: string, approveCredits?: number, gateway = jimengPostEditGateway) {
  if (active.has(nodeId)) return;
  const projectId = useProjectStore.getState().currentProjectId;
  active.add(nodeId);
  try {
    const task = getJimengPostEditTask(nodeId);
    if (!task?.handle) return;
    useCanvasStore.getState().updateNodeData(nodeId, { isGenerating: true, generationError: null });
    if (approveCredits !== undefined) {
      if (task.stage !== 'approval' || task.minimumCredits !== approveCredits) throw new Error(i18n.t('jimengPostEdit.quoteChanged'));
      // Re-query before approval: a remount or a second window must not replay an accepted task.
      const current = await gateway.status(task.handle);
      if (useProjectStore.getState().currentProjectId !== projectId) return;
      applyResult(nodeId, current);
      if (current.state !== 'approval' || current.minimumCredits !== approveCredits) {
        if (current.state === 'approval') return;
        await observe(nodeId, projectId, gateway);
        return;
      }
      useCanvasStore.getState().updateNodeData(nodeId, { jimengPostEdit: { ...task, stage: 'submitting' }, isGenerating: true });
      if (projectId) await checkpointCurrentProject(projectId);
      if (useProjectStore.getState().currentProjectId !== projectId) return;
      const accepted = await executeOnce(task.handle, gateway, approveCredits);
      if (useProjectStore.getState().currentProjectId !== projectId) return;
      applyResult(nodeId, accepted);
      if (accepted.state === 'approval') return;
    }
    await observe(nodeId, projectId, gateway);
  } catch (error) {
    if (useProjectStore.getState().currentProjectId === projectId) fail(nodeId, error);
  } finally { active.delete(nodeId); }
}

export async function startJimengPostEdit(sourceNodeId: string, source: string, plan: JimengPostEditPlan, gateway = jimengPostEditGateway): Promise<string> {
  if (starting.has(sourceNodeId)) throw new Error(i18n.t('jimengPostEdit.busy'));
  const projectId = useProjectStore.getState().currentProjectId;
  const store = useCanvasStore.getState();
  const sourceNode = store.nodes.find((n) => n.id === sourceNodeId);
  const nodeId = store.addNode(plan.operation.endsWith('image') ? CANVAS_NODE_TYPES.exportImage : CANVAS_NODE_TYPES.audio,
    store.findNodePosition(sourceNodeId, 240, 180), {
      displayName: i18n.t(`jimengPostEdit.${plan.operation}`),
      aspectRatio: sourceNode?.data.aspectRatio || '16:9', mediaType: 'video',
      isGenerating: true, generationStartedAt: Date.now(), generationDurationMs: 120000,
      generationClientSessionId: CURRENT_RUNTIME_SESSION_ID, jimengPostEdit: { stage: 'preparing' },
    });
  store.addEdge(sourceNodeId, nodeId);
  store.setSelectedNode(nodeId);
  starting.add(sourceNodeId);
  active.add(nodeId);
  // Start independently of toolbar mounting. Persist the returned handle before any paid command.
  void (async () => {
    try {
      const executable = useJimengCanvasCliStore.getState().executable;
      const cloudProjectId = await ensureJimengCanvasProject(executable);
      if (useProjectStore.getState().currentProjectId !== projectId) return;
      const normalized = plan.operation.endsWith('image') ? await imageUrlToDataUrl(source) : source;
      const handle = await gateway.prepare({ executable, projectId: cloudProjectId, source: normalized, plan });
      if (useProjectStore.getState().currentProjectId !== projectId) return;
      useCanvasStore.getState().updateNodeData(nodeId, { jimengPostEdit: { handle, stage: 'submitting' } });
      if (projectId) await checkpointCurrentProject(projectId);
      if (useProjectStore.getState().currentProjectId !== projectId) return;
      const result = await executeOnce(handle, gateway);
      if (useProjectStore.getState().currentProjectId !== projectId) return;
      applyResult(nodeId, result);
      if (result.state !== 'approval') await observe(nodeId, projectId, gateway);
    } catch (error) {
      if (useProjectStore.getState().currentProjectId === projectId) fail(nodeId, error);
    } finally { active.delete(nodeId); starting.delete(sourceNodeId); }
  })();
  return nodeId;
}
