import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JimengPostEditGateway, JimengPostEditHandle, JimengPostEditTask } from '../domain/jimengPostEdit';

const mocks = vi.hoisted(() => ({
  nodes: [] as Array<{ id: string; data: Record<string, unknown> }>,
  checkpoint: vi.fn(),
  cloudProject: vi.fn(),
  source: vi.fn(),
}));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('@/stores/projectStore', () => ({
  useProjectStore: { getState: () => ({ currentProjectId: 'local-project' }) },
  checkpointCurrentProject: mocks.checkpoint,
}));
vi.mock('@/stores/canvasStore', () => ({ useCanvasStore: { getState: () => ({
  nodes: mocks.nodes,
  addNode: (_type: string, _position: unknown, data: Record<string, unknown>) => {
    mocks.nodes.push({ id: 'result', data }); return 'result';
  },
  addEdge: vi.fn(), setSelectedNode: vi.fn(), findNodePosition: () => ({ x: 0, y: 0 }),
  updateNodeData: (id: string, patch: Record<string, unknown>) => {
    const node = mocks.nodes.find((n) => n.id === id);
    if (node) Object.assign(node.data, patch);
  },
}) } }));
vi.mock('@/stores/jimengCanvasCliStore', () => ({ useJimengCanvasCliStore: { getState: () => ({ executable: 'dreamina-canvas' }) } }));
vi.mock('./jimengCanvasProject', () => ({ ensureJimengCanvasProject: mocks.cloudProject }));
vi.mock('./imageData', () => ({ imageUrlToDataUrl: mocks.source }));
vi.mock('../infrastructure/jimengPostEditGateway', () => ({ jimengPostEditGateway: {} }));
import { getJimengPostEditTask, recoverJimengPostEdit, startJimengPostEdit } from './jimengPostEdit';

const handle: JimengPostEditHandle = {
  executable: 'dreamina-canvas', projectId: 'cloud-project', sourceNodeId: 'original', submitId: 'stable-id',
  plan: { operation: 'cutout-image' },
};
function gateway(): JimengPostEditGateway {
  return { prepare: vi.fn().mockResolvedValue(handle), execute: vi.fn().mockResolvedValue({ state: 'approval', minimumCredits: 12 }),
    status: vi.fn().mockResolvedValue({ state: 'succeeded', path: 'D:/result.png' }) };
}
function saved(stage: JimengPostEditTask['stage'], minimumCredits?: number) {
  mocks.nodes.push({ id: 'result', data: { jimengPostEdit: { handle, stage, minimumCredits } } });
}
describe('Jimeng canvas post-edit recovery and credit approval', () => {
  beforeEach(() => {
    mocks.nodes.length = 0;
    mocks.nodes.push({ id: 'source', data: { imageUrl: 'original.png', aspectRatio: '3:4' } });
    mocks.checkpoint.mockReset().mockResolvedValue(undefined);
    mocks.cloudProject.mockResolvedValue('cloud-project');
    mocks.source.mockReset().mockResolvedValue('data:image/png;base64,source');
  });
  it('saves the original handle before executing and preserves the source node', async () => {
    const port = gateway();
    mocks.checkpoint.mockImplementation(async () => {
      expect(getJimengPostEditTask('result')?.handle?.submitId).toBe('stable-id');
      expect(port.execute).not.toHaveBeenCalled();
    });
    await startJimengPostEdit('source', 'original.png', handle.plan, port);
    await vi.waitFor(() => expect(getJimengPostEditTask('result')?.stage).toBe('approval'));
    expect(port.prepare).toHaveBeenCalledWith(expect.objectContaining({ executable: 'dreamina-canvas', projectId: 'cloud-project' }));
    expect(port.execute).toHaveBeenCalledExactlyOnceWith(handle);
    expect(mocks.nodes[0].data.imageUrl).toBe('original.png');
  });
  it('does not execute if persisting the task identity fails', async () => {
    const port = gateway();
    mocks.checkpoint.mockRejectedValue(new Error('disk full'));
    await startJimengPostEdit('source', 'original.png', handle.plan, port);
    await vi.waitFor(() => expect(getJimengPostEditTask('result')?.stage).toBe('error'));
    expect(port.execute).not.toHaveBeenCalled();
    expect(getJimengPostEditTask('result')?.handle?.submitId).toBe('stable-id');
  });
  it('only queries the same task after uncertain submission or a download failure', async () => {
    const port = gateway(); saved('error');
    await recoverJimengPostEdit('result', undefined, port);
    expect(port.execute).not.toHaveBeenCalled();
    expect(port.prepare).not.toHaveBeenCalled();
    expect(port.status).toHaveBeenCalledExactlyOnceWith(handle);
    expect(mocks.nodes[1].data.imageUrl).toBe('D:/result.png');
  });
  it('approves the quoted limit using the same identity and queries its result', async () => {
    const port = gateway(); saved('approval', 12);
    vi.mocked(port.status).mockResolvedValueOnce({ state: 'approval', minimumCredits: 12 });
    vi.mocked(port.execute).mockResolvedValueOnce({ state: 'pending' });
    await recoverJimengPostEdit('result', 12, port);
    expect(port.execute).toHaveBeenCalledExactlyOnceWith(handle, 12);
    expect(port.prepare).not.toHaveBeenCalled();
    expect(getJimengPostEditTask('result')?.stage).toBe('succeeded');
  });
  it('never replays a task accepted while an old credit dialog was open', async () => {
    const port = gateway(); saved('approval', 12);
    await recoverJimengPostEdit('result', 12, port);
    expect(port.execute).not.toHaveBeenCalled();
    expect(getJimengPostEditTask('result')?.stage).toBe('succeeded');
  });
  it('requires a new confirmation when the quote changes', async () => {
    const port = gateway(); saved('approval', 12);
    vi.mocked(port.status).mockResolvedValueOnce({ state: 'approval', minimumCredits: 20 });
    await recoverJimengPostEdit('result', 12, port);
    expect(port.execute).not.toHaveBeenCalled();
    expect(getJimengPostEditTask('result')?.minimumCredits).toBe(20);
  });
  it('continues reading the same task after a submission wait times out without replaying', async () => {
    const port = gateway();
    vi.mocked(port.execute).mockRejectedValueOnce(new Error('No final result was observed within this wait period.'));
    await startJimengPostEdit('source', 'original.png', handle.plan, port);
    await vi.waitFor(() => expect(getJimengPostEditTask('result')?.stage).toBe('succeeded'));
    expect(port.execute).toHaveBeenCalledTimes(1);
    expect(port.status).toHaveBeenCalledExactlyOnceWith(handle);
  });
  it('retries only observation after transient status failures', async () => {
    vi.useFakeTimers();
    try {
      const port = gateway(); saved('paused');
      vi.mocked(port.status).mockRejectedValueOnce(new Error('CLI timeout'));
      const recovery = recoverJimengPostEdit('result', undefined, port);
      await vi.advanceTimersByTimeAsync(5000);
      await recovery;
      expect(port.status).toHaveBeenCalledTimes(2);
      expect(port.execute).not.toHaveBeenCalled();
      expect(getJimengPostEditTask('result')?.stage).toBe('succeeded');
    } finally { vi.useRealTimers(); }
  });
  it('keeps task identity available when the observation budget ends', async () => {
    vi.useFakeTimers();
    try {
      const port = gateway(); saved('pending');
      vi.mocked(port.status).mockResolvedValue({ state: 'pending' });
      const recovery = recoverJimengPostEdit('result', undefined, port);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      await recovery;
      expect(getJimengPostEditTask('result')).toEqual(expect.objectContaining({ handle, stage: 'paused' }));
      expect(port.execute).not.toHaveBeenCalled();
      expect(mocks.nodes[1].data.isGenerating).toBe(false);
      vi.mocked(port.status).mockResolvedValue({ state: 'succeeded', path: 'D:/recovered.png' });
      await recoverJimengPostEdit('result', undefined, port);
      expect(mocks.nodes[1].data.imageUrl).toBe('D:/recovered.png');
    } finally { vi.useRealTimers(); }
  });
  it('preserves a real authentication failure without automatically polling', async () => {
    const port = gateway(); saved('pending');
    vi.mocked(port.status).mockRejectedValueOnce(new Error('oauth_scope_insufficient'));
    await recoverJimengPostEdit('result', undefined, port);
    expect(getJimengPostEditTask('result')?.stage).toBe('error');
    expect(port.status).toHaveBeenCalledTimes(1);
    expect(port.execute).not.toHaveBeenCalled();
  });
  it('passes the existing video upscale model and resolution through and writes a video result', async () => {
    const port = gateway();
    const plan = { operation: 'upscale-video' as const, model: 'video_upscale_mediakit_professional', resolution: '2K' };
    const videoHandle = { ...handle, plan };
    vi.mocked(port.prepare).mockResolvedValue(videoHandle);
    await startJimengPostEdit('source', 'D:/source.mp4', plan, port);
    await vi.waitFor(() => expect(getJimengPostEditTask('result')?.stage).toBe('approval'));
    expect(port.prepare).toHaveBeenCalledWith(expect.objectContaining({ source: 'D:/source.mp4', plan }));
    expect(mocks.source).not.toHaveBeenCalled();
    vi.mocked(port.status).mockResolvedValue({ state: 'succeeded', path: 'D:/result.mp4' });
    await recoverJimengPostEdit('result', undefined, port);
    expect(mocks.nodes[1].data.sourcePath).toBe('D:/result.mp4');
    expect(mocks.nodes[1].data.mediaType).toBe('video');
    expect(port.execute).toHaveBeenCalledTimes(1);
  });
});
