import { describe, expect, it } from 'vitest';

import { CANVAS_NODE_TYPES } from './canvasNodes';
import { canvasNodeDefinitions, getConnectMenuNodeTypes, getMenuNodeDefinitions } from './nodeRegistry';

/**
 * 「AI 音乐」节点是从「AI 音频」里拆出来的(2026-12)。
 *
 * 这一层最容易悄悄回退的地方有两个:
 *   1. 菜单顺序 —— 它是**对象插入顺序**决定的, 谁把定义往表尾一贴, 排列就变了;
 *   2. 默认数据 —— 音乐节点若默认成 speech, 建出来会是一张 TTS 面板。
 * 所以两者都钉在这里。
 */
describe('AI 音乐节点', () => {
  it('菜单里是「提示词工作室 → AI 应用 → AI 音频 → AI 音乐」', () => {
    const order = getMenuNodeDefinitions().map((definition) => definition.type);
    const studioIndex = order.indexOf(CANVAS_NODE_TYPES.cinematicStudio);

    expect(studioIndex).toBeGreaterThanOrEqual(0);
    // AI 应用排在提示词工作室正下方（2026-12 按要求从「动作控制」后面挪过来）。
    expect(order[studioIndex + 1]).toBe(CANVAS_NODE_TYPES.runningHubWorkflow);
    // 「AI 音频 → AI 音乐」仍保持相邻 —— 这一步是拆节点时就钉住的。
    expect(order[studioIndex + 2]).toBe(CANVAS_NODE_TYPES.audioGen);
    expect(order[studioIndex + 3]).toBe(CANVAS_NODE_TYPES.musicGen);
  });

  it('菜单里不显示已隐藏的 Hypit 视频工作室入口', () => {
    const menuTypes = getMenuNodeDefinitions().map((definition) => definition.type);
    expect(menuTypes).not.toContain(CANVAS_NODE_TYPES.hypitStudio);
    // 定义本身保留，旧工程里的 Hypit 节点仍可正常渲染。
    expect(canvasNodeDefinitions[CANVAS_NODE_TYPES.hypitStudio]).toBeDefined();
  });

  it('默认数据就是一个音乐节点, 而不是语音节点', () => {
    const data = canvasNodeDefinitions[CANVAS_NODE_TYPES.musicGen].createDefaultData();

    expect(data.audioKind).toBe('music');
    expect(data.creativeMode).toBe('music');
    // Suno 的默认档位必须齐, 否则第一帧表单是空的。
    expect(data.sunoOperation).toBe('generate');
    expect(data.sunoMode).toBe('song');
  });

  it('AI 音频 与 AI 音乐 都收上游素材(AI 音乐要拿 clip 做续写/分离)', () => {
    const sourceTargets = getConnectMenuNodeTypes('source');

    expect(sourceTargets).toContain(CANVAS_NODE_TYPES.audioGen);
    expect(sourceTargets).toContain(CANVAS_NODE_TYPES.musicGen);
  });
});
