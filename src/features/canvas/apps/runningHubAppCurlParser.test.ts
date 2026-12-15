import { describe, expect, it } from 'vitest';

import {
  buildAppFromCurl,
  extractAppId,
  extractCurlJsonBody,
  inferInput,
  parseRunningHubAppCurl,
} from './runningHubAppCurlParser';

/** 一段真实的平台 curl —— 用它来守解析器，比手捏的假数据可靠。 */
const WATERMARK_CURL = `curl --location --request POST 'https://www.runninghub.cn/openapi/v2/run/ai-app/2127231189953110017' \\
--header "Content-Type: application/json" \\
--header "Authorization: Bearer \${RUNNINGHUB_API_KEY}" \\
--data-raw '{
  "nodeInfoList": [
    { "nodeId": "71", "fieldName": "video", "fieldValue": "82fa02eccb1f4a59e2b546be1afe80696598f31e4f71be704ef5f077fcdc7753.mp4", "description": "视频上传【自动匹配时长、帧率信息】" },
    { "nodeId": "70", "fieldName": "text", "fieldValue": "专业视频修复，完美去除画面中所有的台标、水印、字幕、弹窗、角标、logo标识，去除所有叠加在画面上的文字和图形元素；用周围匹配的背景、人物服饰、场景纹理自然填补修复区域，修补痕迹完全不可见；保持原始画面的人物、动作、光影、场景、画质完全不变，画面清晰稳定，和原视频质感完全一致", "description": "描述词【常规水印、字幕默认关键词即可，特殊元素需细化关键词】" }
  ],
  "instanceType": "default",
  "usePersonalQueue": "false"
}'`;

/** 带 COMBO 枚举 + 布尔开关 + 数字的 curl（数字人口播）。 */
const ORAL_CURL = `curl --location --request POST 'https://www.runninghub.cn/openapi/v2/run/ai-app/2127265799999152130' \\
--data-raw '{
  "nodeInfoList": [
    { "nodeId": "171", "fieldName": "audio", "fieldValue": "4c963b597cb2607fb76ffc1774116fa22952cf0c62367a86291f27d8c89008fb.mp3", "description": "驱动音频" },
    { "nodeId": "137", "fieldName": "image", "fieldValue": "2235b55b.json.png", "description": "角色场面图片" },
    { "nodeId": "177", "fieldName": "start_time", "fieldValue": "0:00", "description": "音频开始时间" },
    { "nodeId": "115", "fieldName": "aspect_ratio", "fieldData": "[\\"COMBO\\", {\\"default\\": \\"1:1 (Square)\\", \\"options\\": [\\"1:1 (Square)\\", \\"9:16 (Portrait Widescreen)\\", \\"16:9 (Widescreen)\\"]}]", "fieldValue": "9:16 (Portrait Widescreen)", "description": "画幅比例（要选对）" },
    { "nodeId": "115", "fieldName": "megapixels", "fieldValue": "1", "description": "像素（1080p填2）" },
    { "nodeId": "155", "fieldName": "value", "fieldValue": "true", "description": "4倍放大开关（开启放大4倍关闭放大两倍）" }
  ]
}'`;

describe('curl 解析', () => {
  it('从 curl 与详情页链接里都能取到 appId', () => {
    expect(extractAppId(WATERMARK_CURL)).toBe('2127231189953110017');
    expect(extractAppId('https://www.runninghub.cn/ai-detail/2127265799999152130')).toBe('2127265799999152130');
    expect(extractAppId('随便一段没有 id 的文字')).toBeNull();
  });

  it('从 --data-raw 里抠 JSON，退一步也能从裸 JSON 里抠', () => {
    const fromCurl = extractCurlJsonBody(WATERMARK_CURL);
    expect(fromCurl?.startsWith('{')).toBe(true);
    expect(JSON.parse(fromCurl!)).toHaveProperty('nodeInfoList');
    expect(extractCurlJsonBody('{"nodeInfoList": []}')).toBe('{"nodeInfoList": []}');
    expect(extractCurlJsonBody('没有 JSON')).toBeNull();
  });
});

describe('控件推断', () => {
  it('示例值是 .mp4 → 视频上传槽，且保留平台给的标签', () => {
    const input = inferInput({
      nodeId: '71',
      fieldName: 'video',
      fieldValue: 'abc.mp4',
      description: '视频上传【自动匹配时长、帧率信息】',
    });
    expect(input?.kind).toBe('video');
    expect(input?.label).toBe('视频上传');
    expect(input?.hint).toBe('自动匹配时长、帧率信息');
    expect(input?.nodeId).toBe('71');
    expect(input?.fieldName).toBe('video');
  });

  it('长文本 → 多行；短文本 → 单行', () => {
    expect(
      inferInput({ nodeId: '70', fieldName: 'text', fieldValue: '很长的描述'.repeat(30) })?.kind,
    ).toBe('textarea');
    expect(inferInput({ nodeId: '1', fieldName: 'name', fieldValue: '归途' })?.kind).toBe('text');
  });

  it('COMBO 的选项和默认值原样还原（示例值是数字也不当数值）', () => {
    const input = inferInput({
      nodeId: '115',
      fieldName: 'aspect_ratio',
      fieldData: JSON.stringify(['COMBO', { default: '1:1 (Square)', options: ['1:1 (Square)', '16:9 (Widescreen)'] }]),
      fieldValue: '16:9 (Widescreen)',
    });
    expect(input?.kind).toBe('select');
    expect(input?.options?.map((option) => option.value)).toEqual(['1:1 (Square)', '16:9 (Widescreen)']);
    expect(input?.defaultValue).toBe('1:1 (Square)');
  });

  it('true / false → 开关（下拉两项），标签里的括号拆成提示', () => {
    const input = inferInput({
      nodeId: '155',
      fieldName: 'value',
      fieldValue: 'true',
      description: '4倍放大开关（开启放大4倍关闭放大两倍）',
    });
    expect(input?.kind).toBe('select');
    expect(input?.defaultValue).toBe('true');
    expect(input?.options?.map((option) => option.value)).toEqual(['true', 'false']);
    expect(input?.label).toBe('4倍放大开关');
    expect(input?.hint).toBe('开启放大4倍关闭放大两倍');
  });

  it('纯数字 → 数值输入（curl 没有上下限，所以不给滑块）', () => {
    const input = inferInput({ nodeId: '386', fieldName: 'value', fieldValue: '5', description: '视频时长' });
    expect(input?.kind).toBe('number');
    expect(input?.defaultValue).toBe('5');
    expect(input?.min).toBeUndefined();
  });

  it('没有 nodeId 或 fieldName 的项直接丢掉（提交不出去）', () => {
    expect(inferInput({ fieldName: 'text', fieldValue: 'x' })).toBeNull();
    expect(inferInput({ nodeId: '1', fieldValue: 'x' })).toBeNull();
  });
});

describe('整段 curl → 应用草稿', () => {
  it('去水印：两个字段、产物是视频', () => {
    const parsed = parseRunningHubAppCurl(WATERMARK_CURL);
    expect(parsed.appId).toBe('2127231189953110017');
    expect(parsed.inputs).toHaveLength(2);
    expect(parsed.inputs[0].kind).toBe('video');
    expect(parsed.inputs[1].kind).toBe('textarea');
    expect(parsed.output).toBe('video');
    expect(parsed.category).toBe('视频');
  });

  it('数字人口播：枚举 / 素材 / 数值 / 开关都能认出来', () => {
    const parsed = parseRunningHubAppCurl(ORAL_CURL);
    expect(parsed.appId).toBe('2127265799999152130');
    expect(parsed.inputs).toHaveLength(6);
    const kinds = parsed.inputs.map((input) => input.kind);
    expect(kinds).toEqual(['audio', 'image', 'text', 'select', 'number', 'select']);
    // 同一节点两个字段不能丢：115 的 aspect_ratio 与 megapixels 都在。
    const from115 = parsed.inputs.filter((input) => input.nodeId === '115');
    expect(from115).toHaveLength(2);
    expect(new Set(from115.map((input) => input.fieldName))).toEqual(new Set(['aspect_ratio', 'megapixels']));
  });

  it('key 唯一（重名字段不会互相覆盖）', () => {
    const parsed = parseRunningHubAppCurl(ORAL_CURL);
    const keys = parsed.inputs.map((input) => input.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('只有 audio 素材 → 产物是音频', () => {
    const parsed = parseRunningHubAppCurl(`curl -X POST 'https://www.runninghub.cn/openapi/v2/run/ai-app/2107042606944448513' --data-raw '{"nodeInfoList":[{"nodeId":"13","fieldName":"audio","fieldValue":"a.mp3","description":"参考音频"},{"nodeId":"36","fieldName":"text","fieldValue":"台词","description":"台词文本"}]}'`);
    expect(parsed.output).toBe('audio');
    expect(parsed.category).toBe('音频');
  });

  it('空 nodeInfoList / 坏 JSON / 没有 id 都给出能看懂的报错', () => {
    expect(() => parseRunningHubAppCurl('')).toThrow(/请先粘贴/);
    expect(() => parseRunningHubAppCurl('{"nodeInfoList": []}')).toThrow(/没找到应用 ID/);
    expect(() =>
      parseRunningHubAppCurl(`curl 'https://www.runninghub.cn/openapi/v2/run/ai-app/2127231189953110017' --data-raw '{"nodeInfoList": []}'`),
    ).toThrow(/没有 nodeInfoList/);
    expect(() =>
      parseRunningHubAppCurl(`curl 'https://www.runninghub.cn/openapi/v2/run/ai-app/2127231189953110017' --data-raw '{"nodeInfoList": [{"nodeId":"1",}]}'`),
    ).toThrow(/不是合法 JSON/);
  });

  it('组装成目录记录：标题可覆盖，缺省有占位', () => {
    const parsed = parseRunningHubAppCurl(WATERMARK_CURL);
    const withMeta = buildAppFromCurl(parsed, { title: '完美视频去水印', cover: 'https://x/a.jpg' });
    expect(withMeta.title).toBe('完美视频去水印');
    expect(withMeta.cover).toBe('https://x/a.jpg');
    expect(withMeta.badges).toEqual(['自定义']);

    const withoutMeta = buildAppFromCurl(parsed);
    expect(withoutMeta.title).toMatch(/应用/);
    expect(withoutMeta.cover).toBeUndefined();
    expect(withoutMeta.detailUrl).toContain('2127231189953110017');
  });
});
