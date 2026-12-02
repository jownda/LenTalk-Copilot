import { describe, expect, it } from 'vitest';

import { findRunningHubApp, RUNNINGHUB_APPS } from './runningHubApps';

/**
 * 应用目录是手维的（平台没有公开的应用清单接口），所以这里守住的是「加一条记录时
 * 少写一个字段」这类错误 —— 它们不会让构建失败，只会让用户点了「立即运行」之后
 * 收到一条看不懂的平台报错，而钱已经扣了。
 */
describe('RunningHub 应用目录', () => {
  it('webappId 都是平台那串数字', () => {
    for (const app of RUNNINGHUB_APPS) {
      expect(app.id, app.title).toMatch(/^\d{6,}$/);
    }
  });

  it('id 不重复（重复会让后一条永远点不到）', () => {
    const ids = RUNNINGHUB_APPS.map((app) => app.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('每个应用都有可提交的输入项，且节点号/字段名齐全', () => {
    for (const app of RUNNINGHUB_APPS) {
      expect(app.inputs.length, app.title).toBeGreaterThan(0);
      for (const input of app.inputs) {
        expect(input.nodeId, `${app.title}/${input.key}`).toMatch(/^\d+$/);
        expect(input.label.trim(), `${app.title}/${input.key}`).not.toBe('');
        // 素材类允许省略 fieldName（默认按 kind 取），文本/数字类必须写明。
        if (!['image', 'video', 'audio'].includes(input.kind)) {
          expect(input.fieldName?.trim(), `${app.title}/${input.key}`).toBeTruthy();
        }
      }
    }
  });

  it('同一应用内 key 唯一（否则两个框会写同一个值）', () => {
    for (const app of RUNNINGHUB_APPS) {
      const keys = app.inputs.map((input) => input.key);
      expect(new Set(keys).size, app.title).toBe(keys.length);
    }
  });

  it('枚举必须有选项，且默认值落在选项里', () => {
    for (const app of RUNNINGHUB_APPS) {
      for (const input of app.inputs) {
        if (input.kind !== 'select') continue;
        expect(input.options?.length, `${app.title}/${input.key}`).toBeGreaterThan(0);
        if (input.defaultValue) {
          expect(
            input.options?.some((option) => option.value === input.defaultValue),
            `${app.title}/${input.key} 的默认值不在选项里`,
          ).toBe(true);
        }
      }
    }
  });

  it('数字人口播：八个字段的节点号与官方 curl 一致', () => {
    const app = findRunningHubApp('2127265799999152130');
    expect(app?.output).toBe('video');
    expect(app?.inputs).toHaveLength(8);

    const at = (key: string) => app?.inputs.find((input) => input.key === key);
    // 171=audio / 137=image
    expect(at('audio')?.nodeId).toBe('171');
    expect(at('image')?.nodeId).toBe('137');
    // 177 一个节点挂两个字段：start_time / end_time。
    expect(at('startTime')?.nodeId).toBe('177');
    expect(at('startTime')?.fieldName).toBe('start_time');
    expect(at('endTime')?.nodeId).toBe('177');
    expect(at('endTime')?.fieldName).toBe('end_time');
    // 115 同样双字段：aspect_ratio / megapixels。
    expect(at('aspect')?.nodeId).toBe('115');
    expect(at('aspect')?.fieldName).toBe('aspect_ratio');
    expect(at('megapixels')?.nodeId).toBe('115');
    expect(at('megapixels')?.fieldName).toBe('megapixels');
    // 138=value（提示词）· 124=steps
    expect(at('prompt')?.nodeId).toBe('138');
    expect(at('prompt')?.fieldName).toBe('value');
    expect(at('steps')?.nodeId).toBe('124');
    // 提示词要带上作者写好的默认值，否则用户得自己从零写一套表演指导。
    expect((at('prompt')?.defaultValue ?? '').length).toBeGreaterThan(300);
  });

  it('声音克隆：换成新应用后映射跟着换（不能只换 id）', () => {
    const app = findRunningHubApp('2126515216996458498');
    expect(app?.output).toBe('audio');
    // 官方 curl 示例：77=audio（上传音色）· 123=prompt（台词）· 111=language。
    expect(app?.inputs.find((input) => input.key === 'voice')?.nodeId).toBe('77');
    expect(app?.inputs.find((input) => input.key === 'text')?.nodeId).toBe('123');
    expect(app?.inputs.find((input) => input.key === 'language')?.nodeId).toBe('111');
    // 新版只要一段参考音色，旧的「情感样音」不该再出现。
    expect(app?.inputs.some((input) => input.key === 'emotion')).toBe(false);
    // 旧 id 已经从目录里移除，避免两张卡指向同一个能力。
    expect(findRunningHubApp('2088185966304518146')).toBeUndefined();
  });

  it('完美视频去水印：节点号与平台 API 示例一致', () => {
    const app = findRunningHubApp('2127231189953110017');
    expect(app?.title).toBe('完美视频去水印');
    expect(app?.output).toBe('video');
    const video = app?.inputs.find((input) => input.key === 'video');
    const prompt = app?.inputs.find((input) => input.key === 'text');
    // 官方 curl 示例：71=video，70=text。
    expect(video?.nodeId).toBe('71');
    expect(video?.fieldName).toBe('video');
    expect(prompt?.nodeId).toBe('70');
    expect(prompt?.fieldName).toBe('text');
  });
});
