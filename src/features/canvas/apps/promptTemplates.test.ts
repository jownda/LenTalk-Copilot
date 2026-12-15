import { describe, expect, it } from "vitest";

import {
  BUILTIN_PROMPT_TEMPLATES,
  mergePromptTemplates,
  resolvePromptTemplateName,
} from "./promptTemplates";

describe("内置提示词模版", () => {
  it("两个内置模版：数字人口播 + 数字人唱歌", () => {
    expect(BUILTIN_PROMPT_TEMPLATES.map((template) => template.id)).toEqual([
      "builtin:digital-human-oral",
      "builtin:digital-human-singing",
    ]);
    expect(BUILTIN_PROMPT_TEMPLATES.map((template) => template.name)).toEqual([
      "数字人口播",
      "数字人唱歌",
    ]);
    expect(BUILTIN_PROMPT_TEMPLATES.every((template) => template.builtin)).toBe(true);
  });

  it("两个模版都是完整的 H3 段落体，九个小节都在", () => {
    for (const template of BUILTIN_PROMPT_TEMPLATES) {
      for (const heading of [
        "subject_definitions（主体定义）",
        "summary（概述）",
        "retention_analysis（保持性分析）",
        "detailed_description（详细描述）",
        "GLOBAL PERFORMANCE AND CONTINUITY（整体表演与连续性）",
        "STRICT CAMERA RULES（严格机位规则）",
        "STRICT EXCLUSIONS（严格排除项）",
        "overall_soundscape（整体声场）",
        "non_diegetic_music（非画内音乐）",
      ]) {
        expect(template.content, `${template.name} 缺少 ${heading}`).toContain(heading);
      }
      // 绑定参考图、绑定音频、禁止换机位 —— 两个模版都必须有
      expect(template.content).toContain("<Picture 1>");
      expect(template.content).toContain("<Audio 1>");
      expect(template.content).toContain("LOCKED-OFF");
    }
  });

  it("模版都做过通用化：不写死秒数，也不写死人物外观", () => {
    for (const template of BUILTIN_PROMPT_TEMPLATES) {
      // 时长只绑 <Audio 1>，换素材不用改数字
      expect(template.content).not.toMatch(/\d+\s*秒/);
      // 外观交给参考图，不出现具体发际线/服装细节这类一次性描述
      expect(template.content).not.toContain("发际线");
      expect(template.content).not.toContain("亚麻衬衫");
    }
  });

  it("不点名具体器材与场地，避免把参考图里没有的东西加进去", () => {
    // 「录音棚 / 麦克风 / 防震架 / 隔窗 / 墙裙」这类词会反过来引导模型去生成它们 ——
    // 参考图里没有麦克风时，写着「不触碰麦克风」也会让画面长出一支麦克风。
    for (const template of BUILTIN_PROMPT_TEMPLATES) {
      for (const banned of ["录音棚", "麦克风", "防震架", "悬臂", "隔窗", "墙裙", "扩散板"]) {
        expect(template.content, `${template.name} 里出现了具体器材「${banned}」`).not.toContain(banned);
      }
    }
  });
});

describe("mergePromptTemplates", () => {
  const userTemplate = (id: string, createdAt: number, content = "自定义内容") => ({
    id,
    name: id,
    content,
    createdAt,
  });

  it("内置模版永远排在最前，用户模版接在后面", () => {
    const merged = mergePromptTemplates([userTemplate("a", 1)]);
    expect(merged.slice(0, 2).map((item) => item.id)).toEqual([
      "builtin:digital-human-oral",
      "builtin:digital-human-singing",
    ]);
    expect(merged[2].id).toBe("a");
  });

  it("用户模版按最近保存排序（新 → 旧）", () => {
    const merged = mergePromptTemplates([userTemplate("old", 100), userTemplate("new", 300)]);
    expect(merged.slice(2).map((item) => item.id)).toEqual(["new", "old"]);
  });

  it("丢掉内容为空的脏数据，不让它占一个点不动的条目", () => {
    const merged = mergePromptTemplates([
      userTemplate("blank", 10, "   "),
      userTemplate("ok", 20),
    ]);
    expect(merged.map((item) => item.id)).toEqual([
      "builtin:digital-human-oral",
      "builtin:digital-human-singing",
      "ok",
    ]);
  });

  it("没有用户模版时只返回内置项（空值/null 都安全）", () => {
    expect(mergePromptTemplates(undefined)).toHaveLength(BUILTIN_PROMPT_TEMPLATES.length);
    expect(mergePromptTemplates(null)).toHaveLength(BUILTIN_PROMPT_TEMPLATES.length);
    expect(mergePromptTemplates([])).toHaveLength(BUILTIN_PROMPT_TEMPLATES.length);
  });
});

describe("resolvePromptTemplateName", () => {
  it("留空时按已有用户模版数自动编号", () => {
    const existing = mergePromptTemplates([
      { id: "a", name: "a", content: "x", createdAt: 1 },
      { id: "b", name: "b", content: "y", createdAt: 2 },
    ]);
    // 内置项不算进编号，否则第一个自定义模版会变成「自定义模版 2」
    expect(resolvePromptTemplateName("   ", existing)).toBe("自定义模版 3");
  });

  it("填了就用填的，并裁掉多余空白与超长名字", () => {
    expect(resolvePromptTemplateName("  产品口播  ", [])).toBe("产品口播");
    expect(resolvePromptTemplateName("长".repeat(80), []).length).toBe(40);
  });
});
