import { beforeEach, describe, expect, it } from 'vitest';
import { useCanvasStore } from './canvasStore';
import { CANVAS_NODE_TYPES, type CanvasNode } from '@/features/canvas/domain/canvasNodes';

function resetStore() {
  useCanvasStore.setState({
    nodes: [],
    edges: [],
    routingRevision: 0,
    processingRevision: 0,
    inputGraphRevision: 0,
    selectedNodeId: null,
    activeToolDialog: null,
    history: { past: [], future: [] },
    dragHistorySnapshot: null,
    hoveredGroupId: null,
    flashGroupId: null,
    chargingGroupId: null,
  });
}

function audioNode(id: string, data: Record<string, unknown>): CanvasNode {
  return {
    id,
    type: CANVAS_NODE_TYPES.audio,
    position: { x: 0, y: 0 },
    width: 260,
    height: 180,
    data: {
      displayName: '测试音频',
      mediaType: 'audio',
      isGenerating: true,
      generationStartedAt: Date.now(),
      generationProviderId: 'jimeng-novel',
      generationModel: 'jimeng-novel/seedaudio_1.5',
      ...data,
    },
  } as CanvasNode;
}

function load(nodes: CanvasNode[]) {
  useCanvasStore.getState().setCanvasData(nodes, [], undefined);
  return useCanvasStore.getState().nodes;
}

describe('canvasStore 即梦短剧音频崩溃续查归一化', () => {
  beforeEach(resetStore);

  it('带 generationToken 的即梦短剧音频节点重启后保留 isGenerating，等待续查', () => {
    const [node] = load([
      audioNode('jimeng-audio-recoverable', {
        generationClientSessionId: 'old-session',
        generationRequest: {
          kind: 'audio',
          model: 'jimeng-novel/seedaudio_1.5',
          extraParams: { jimeng_generation_token: 'token-abc-123' },
        },
      }),
    ]);
    expect(node.data.isGenerating).toBe(true);
    expect(node.data.generationStartedAt).not.toBeNull();
    expect(node.data.generationError).toBeUndefined();
  });

  it('没有 generationToken 的音频节点仍按应用重启中断处理', () => {
    const [node] = load([
      audioNode('plain-audio-interrupted', {
        generationClientSessionId: 'old-session',
        generationRequest: { kind: 'audio', model: 'other/model' },
      }),
    ]);
    expect(node.data.isGenerating).toBe(false);
    expect(node.data.generationError).toContain('应用重启时生成被中断');
  });

  it('非即梦短剧模型的 token 节点不会被当作可续查任务', () => {
    const [node] = load([
      audioNode('other-provider-token', {
        generationProviderId: 'other-provider',
        generationModel: 'other/seedaudio_1.5',
        generationClientSessionId: 'old-session',
        generationRequest: {
          kind: 'audio',
          model: 'other/seedaudio_1.5',
          extraParams: { jimeng_generation_token: 'token-abc-123' },
        },
      }),
    ]);
    expect(node.data.isGenerating).toBe(false);
    expect(node.data.generationError).toContain('应用重启时生成被中断');
  });
});