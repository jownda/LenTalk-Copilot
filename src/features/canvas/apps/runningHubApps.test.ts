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

  it('人像精修：三个节点都叫 value，key 必须按节点号区分', () => {
    const app = findRunningHubApp('2128670247568896002');
    expect(app?.output).toBe('image');
    expect(app?.category).toBe('图像');
    expect(app?.inputs).toHaveLength(6);

    const at = (key: string) => app?.inputs.find((input) => input.key === key);
    expect(at('image')?.nodeId).toBe('642');
    expect(at('prompt')?.nodeId).toBe('641');
    expect(at('prompt')?.fieldName).toBe('text');
    // 755 / 748 / 737 三个节点的 fieldName 全是 `value`。
    expect(at('resolution')?.nodeId).toBe('755');
    expect(at('background')?.nodeId).toBe('745');
    expect(at('whiteBg')?.nodeId).toBe('748');
    expect(at('keepTone')?.nodeId).toBe('737');
    expect(new Set([at('resolution'), at('whiteBg'), at('keepTone')].map((i) => i?.fieldName))).toEqual(
      new Set(['value']),
    );
    // 开关是字符串 "true"/"false"。
    expect(at('whiteBg')?.defaultValue).toBe('false');
    expect(at('keepTone')?.options?.map((option) => option.value)).toEqual(['false', 'true']);
  });

  it('数字人唱歌：1=image / 2=audio / 3 双字段 / 9=value', () => {
    const app = findRunningHubApp('2126860198320103425');
    expect(app?.output).toBe('video');
    expect(app?.category).toBe('数字人');
    expect(app?.inputs).toHaveLength(5);

    const at = (key: string) => app?.inputs.find((input) => input.key === key);
    expect(at('image')?.nodeId).toBe('1');
    expect(at('audio')?.nodeId).toBe('2');
    expect(at('aspect')?.nodeId).toBe('3');
    expect(at('aspect')?.fieldName).toBe('aspect_ratio');
    expect(at('megapixels')?.nodeId).toBe('3');
    expect(at('megapixels')?.fieldName).toBe('megapixels');
    expect(at('prompt')?.nodeId).toBe('9');
    expect(at('prompt')?.fieldName).toBe('value');
  });

  it('视频角色替换：554=video / 200=image / 557=text / 515 双字段 / 338=steps', () => {
    const app = findRunningHubApp('2128719462324068354');
    expect(app?.output).toBe('video');
    expect(app?.category).toBe('视频');
    expect(app?.inputs).toHaveLength(7);

    const at = (key: string) => app?.inputs.find((input) => input.key === key);
    expect(at('video')?.nodeId).toBe('554');
    expect(at('video')?.fieldName).toBe('video');
    expect(at('image')?.nodeId).toBe('200');
    expect(at('image')?.fieldName).toBe('image');
    // 提示词字段名是 `text`，不是 `prompt` —— 按 kind 推会写到空字段上。
    expect(at('prompt')?.nodeId).toBe('557');
    expect(at('prompt')?.fieldName).toBe('text');
    expect(at('duration')?.nodeId).toBe('386');
    expect(at('duration')?.fieldName).toBe('value');
    // 515 同一节点两个字段：aspect_ratio + megapixels。
    expect(at('aspect')?.nodeId).toBe('515');
    expect(at('aspect')?.fieldName).toBe('aspect_ratio');
    expect(at('megapixels')?.nodeId).toBe('515');
    expect(at('megapixels')?.fieldName).toBe('megapixels');
    expect(at('steps')?.nodeId).toBe('338');
    expect(at('steps')?.fieldName).toBe('steps');
    // 默认用通用换人模板，别用平台围着具体角色写的那份。
    expect(at('prompt')?.defaultValue).toContain('<Image 1>');
    expect(at('prompt')?.defaultValue).toContain('video 1');
  });

  it('产品口播演绎：1=角色图 / 60=产品图 / 2=audio / 3 双字段 / 9=value', () => {
    const app = findRunningHubApp('2130879373359280130');
    expect(app?.output).toBe('video');
    expect(app?.category).toBe('数字人');
    expect(app?.inputs).toHaveLength(6);

    const at = (key: string) => app?.inputs.find((input) => input.key === key);
    // 两个 image 槽必须分属不同节点，否则产品图会覆盖角色图。
    expect(at('image')?.nodeId).toBe('1');
    expect(at('image')?.fieldName).toBe('image');
    expect(at('product')?.nodeId).toBe('60');
    expect(at('product')?.fieldName).toBe('image');
    expect(at('audio')?.nodeId).toBe('2');
    expect(at('audio')?.fieldName).toBe('audio');
    // 3 同一节点两个字段。
    expect(at('aspect')?.nodeId).toBe('3');
    expect(at('aspect')?.fieldName).toBe('aspect_ratio');
    expect(at('megapixels')?.nodeId).toBe('3');
    expect(at('megapixels')?.fieldName).toBe('megapixels');
    expect(at('prompt')?.nodeId).toBe('9');
    expect(at('prompt')?.fieldName).toBe('value');
    // 提示词必须带三个素材引用名 —— 改成中文描述平台就认不出素材了。
    for (const marker of ['<Picture 1>', '<Picture 2>', '<Audio 1>']) {
      expect(at('prompt')?.defaultValue).toContain(marker);
    }
  });

  it('视频超分：148=file（字段名不是 video）/ 155=value 开关', () => {
    const app = findRunningHubApp('2127326143073312769');
    expect(app?.output).toBe('video');
    expect(app?.inputs).toHaveLength(2);

    const video = app?.inputs.find((input) => input.key === 'video');
    const scale = app?.inputs.find((input) => input.key === 'scale');
    expect(video?.nodeId).toBe('148');
    // 上传字段叫 `file`，按 kind 推成 `video` 会写到空字段上。
    expect(video?.fieldName).toBe('file');
    expect(scale?.nodeId).toBe('155');
    expect(scale?.fieldName).toBe('value');
    // 开关取值是字符串 "true"/"false"，默认 4 倍。
    expect(scale?.defaultValue).toBe('true');
    expect(scale?.options?.map((option) => option.value)).toEqual(['false', 'true']);
  });

  it('视频动作迁移：200=image / 591=video / 386=value / 515 双字段', () => {
    const app = findRunningHubApp('2129878289505415170');
    expect(app?.output).toBe('video');
    expect(app?.inputs).toHaveLength(5);

    const at = (key: string) => app?.inputs.find((input) => input.key === key);
    expect(at('image')?.nodeId).toBe('200');
    expect(at('video')?.nodeId).toBe('591');
    expect(at('duration')?.nodeId).toBe('386');
    expect(at('duration')?.fieldName).toBe('value');
    // 515 又是一个「一节点两字段」：aspect_ratio / megapixels。
    expect(at('aspect')?.nodeId).toBe('515');
    expect(at('aspect')?.fieldName).toBe('aspect_ratio');
    expect(at('megapixels')?.nodeId).toBe('515');
    expect(at('megapixels')?.fieldName).toBe('megapixels');
  });

  it('Omnivoice 声音克隆：13=audio / 36=text（字段名不是 prompt）', () => {
    const app = findRunningHubApp('2107042606944448513');
    expect(app?.output).toBe('audio');
    expect(app?.inputs).toHaveLength(2);

    const audio = app?.inputs.find((input) => input.key === 'audio');
    const text = app?.inputs.find((input) => input.key === 'text');
    expect(audio?.nodeId).toBe('13');
    expect(audio?.fieldName).toBe('audio');
    expect(text?.nodeId).toBe('36');
    // 这个应用的台词字段叫 `text`，不是 indexTTS 那个 `prompt` —— 照抄会写到空字段上。
    expect(text?.fieldName).toBe('text');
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

  it('人声分离：6=audio / 15 一节点两字段（start_time / end_time）', () => {
    const app = findRunningHubApp('2129152893923192834');
    expect(app?.output).toBe('audio');
    expect(app?.category).toBe('音频');
    expect(app?.inputs).toHaveLength(3);

    const at = (key: string) => app?.inputs.find((input) => input.key === key);
    expect(at('audio')?.nodeId).toBe('6');
    expect(at('audio')?.fieldName).toBe('audio');
    // 115/177 那类「一个节点挂两个字段」的又一次出现：15 同时管开始与结束。
    expect(at('startTime')?.nodeId).toBe('15');
    expect(at('startTime')?.fieldName).toBe('start_time');
    expect(at('endTime')?.nodeId).toBe('15');
    expect(at('endTime')?.fieldName).toBe('end_time');
    // 开始/结束要并排成一行，否则三个框会把节点下半截空出来。
    expect(at('startTime')?.half).toBe(true);
    expect(at('endTime')?.half).toBe(true);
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

describe('图片一键放大 4 倍（2126870372569149442）', () => {
  const app = RUNNINGHUB_APPS.find((item) => item.id === '2126870372569149442');

  it('只有一个图片上传槽，映射到 4/image', () => {
    expect(app?.output).toBe('image');
    expect(app?.category).toBe('图像');
    expect(app?.inputs).toHaveLength(1);
    const input = app?.inputs[0];
    expect(input?.kind).toBe('image');
    expect(input?.nodeId).toBe('4');
    expect(input?.fieldName).toBe('image');
    expect(input?.required).toBe(true);
  });
});
