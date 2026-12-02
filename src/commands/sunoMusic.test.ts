import { describe, expect, it } from "vitest";

import {
  buildSunoInvokeBody,
  describeSunoValidation,
  extractSunoClipId,
  extractSunoFileUrls,
  extractSunoLyricsText,
  extractSunoTaskId,
  isSunoFailureState,
  isSunoMusicModel,
  normalizeSunoMode,
  normalizeSunoOperation,
  normalizeSunoVersion,
  normalizeSunoVocalGender,
  readSunoTaskStatus,
  resolveSunoMusicOperation,
  resolveSunoTaskPath,
  SUNO_INVOKE_PATH,
  SUNO_MEDIA_OPERATIONS,
  SUNO_OPERATION_SPECS,
  extractSunoPersonaId,
  sunoAudioUrlNodeField,
  isSunoDryRunRedacted,
  sunoDryRunCarriesSource,
  sunoDryRunSourceVerdict,
  validateSunoMusicInput,
} from "./sunoMusic";

/**
 * Suno 链路的协议回归。
 *
 * 这层最贵的错误是**静默放行**: 平台按提交次数计费(⚡0.17/次), 参数错了也是在扣费
 * 之后才报错, 所以「模型判定」「必填校验」「请求体形状」三者错一个就是一次白扣费。
 */

describe("resolveSunoMusicOperation", () => {
  it("只认知鸟 Suno 的模型 id", () => {
    expect(resolveSunoMusicOperation("music")).toBe("generate");
    expect(resolveSunoMusicOperation("MUSIC")).toBe("generate");
  });

  it("不吃别家的音乐模型 —— 它们的协议完全不同", () => {
    // 字子动画: /v1/audio/music + metadata{lyrics_text, music_length_ms}
    expect(resolveSunoMusicOperation("music-2.6")).toBeNull();
    expect(resolveSunoMusicOperation("music-cover")).toBeNull();
    // FHL: OpenAI 兼容
    expect(resolveSunoMusicOperation("suno-v3")).toBeNull();
    // 同平台的语音模型不该被当成音乐
    expect(resolveSunoMusicOperation("speech-2.8")).toBeNull();
    expect(resolveSunoMusicOperation("tts-1")).toBeNull();
    expect(resolveSunoMusicOperation("")).toBeNull();
    expect(resolveSunoMusicOperation(undefined)).toBeNull();

    expect(isSunoMusicModel("music")).toBe(true);
    expect(isSunoMusicModel("music-2.6")).toBe(false);
  });
});

describe("operations", () => {
  it("媒体操作 16 个；lyrics / persona / import 产出文本, 被摘出去", () => {
    expect(SUNO_MEDIA_OPERATIONS).toHaveLength(16);
    expect(SUNO_MEDIA_OPERATIONS).toContain("upload_cover");
    for (const textOp of ["lyrics", "persona", "import"] as const) {
      expect(SUNO_MEDIA_OPERATIONS).not.toContain(textOp);
      expect(SUNO_OPERATION_SPECS[textOp].output).toBe("text");
    }
  });

  it("六种「加工已有素材」的模式都有对应操作", () => {
    // 翻唱这首 / 从某一秒接着写 / 当作参考生成新歌 / 加人声 / 加伴奏 / 截一段扩写
    expect(SUNO_OPERATION_SPECS.cover.audioUrlSource).toBeNull();
    expect(SUNO_OPERATION_SPECS.upload_cover.audioUrlSource).toBe("cover_audio_url");
    expect(SUNO_OPERATION_SPECS.extend.clipSource).toBe("continue_clip_id");
    expect(SUNO_OPERATION_SPECS.upload_extend.audioUrlSource).toBe("audio_url");
    expect(SUNO_OPERATION_SPECS.inspo.audioUrlSource).toBe("audio_urls");
    expect(SUNO_OPERATION_SPECS.add_vocals.clipSource).toBe("clip_id");
    expect(SUNO_OPERATION_SPECS.add_instrumental.clipSource).toBe("clip_id");
    expect(SUNO_OPERATION_SPECS.sample.clipSource).toBe("clip_id");
    // 「Suno 工具」里那三条：都吃 clip，各有自己的额外字段。
    expect(SUNO_OPERATION_SPECS.add_stem.clipSource).toBe("clip_id");
    expect(SUNO_OPERATION_SPECS.replace_section.clipSource).toBe("clip_id");
    expect(SUNO_OPERATION_SPECS.mashup.clipSource).toBe("clip_id");
  });

  it("源 clip 字段按 param_schema 逐条对得上", () => {
    expect(SUNO_OPERATION_SPECS.generate.clipSource).toBeNull();
    expect(SUNO_OPERATION_SPECS.lyrics.clipSource).toBeNull();
    expect(SUNO_OPERATION_SPECS.extend.clipSource).toBe("continue_clip_id");
    expect(SUNO_OPERATION_SPECS.cover.clipSource).toBe("cover_clip_id");
    for (const operation of ["stems", "stems_all", "mp4", "concat"] as const) {
      expect(SUNO_OPERATION_SPECS[operation].clipSource).toBe("clip_id");
    }
  });

  it("upload_cover 走「源音频」而不是 clip —— 这是它能翻唱本地 mp3 的唯一原因", () => {
    expect(SUNO_OPERATION_SPECS.upload_cover.clipSource).toBeNull();
    expect(SUNO_OPERATION_SPECS.upload_cover.audioUrlSource).toBe("cover_audio_url");
    expect(SUNO_OPERATION_SPECS.upload_cover.output).toBe("audio");
    // 只有它需要源音频; 其余操作不该悄悄多带一个字段。
    for (const operation of ["generate", "cover", "extend", "stems", "mp4"] as const) {
      expect(SUNO_OPERATION_SPECS[operation].audioUrlSource).toBeNull();
    }
    expect(sunoAudioUrlNodeField("upload_cover")).toBe("sunoCoverAudioUrl");
    expect(sunoAudioUrlNodeField("cover")).toBeNull();
  });

  it("只有 mp4 产出视频, 分离类是多轨", () => {    expect(SUNO_OPERATION_SPECS.mp4.output).toBe("video");
    expect(SUNO_OPERATION_SPECS.stems.multiTrack).toBe(true);
    expect(SUNO_OPERATION_SPECS.stems_all.multiTrack).toBe(true);
    expect(SUNO_OPERATION_SPECS.generate.multiTrack).toBe(false);
  });
});

describe("buildSunoInvokeBody", () => {
  it("信封形状: model_id / modality / operation / params", () => {
    const body = buildSunoInvokeBody("music", { operation: "generate", prompt: "古风 治愈" });
    expect(body).toMatchObject({ model_id: "music", modality: "audio", operation: "generate" });
    expect(body.params.prompt).toBe("古风 治愈");
  });

  it("generate: 歌曲参数全在 params 里, 且有 version/mode/vocal_gender", () => {
    const body = buildSunoInvokeBody("music", {
      operation: "generate",
      prompt: "古风 治愈",
      version: "chirp-v6",
      mode: "song",
      style: "古风, 钢琴",
      lyrics: "山高水长",
      title: "归途",
      vocalGender: "f",
      negativeTags: "重金属",
    });
    expect(body.params).toMatchObject({
      prompt: "古风 治愈",
      version: "chirp-v6",
      mode: "song",
      style: "古风, 钢琴",
      lyrics: "山高水长",
      title: "归途",
      vocal_gender: "f",
      negative_tags: "重金属",
    });
    // 顶层扁平是 /v1/audio/generations 的写法, 别混进来。
    expect(body).not.toHaveProperty("model");
    expect(body).not.toHaveProperty("input");
  });

  it("🔴 不再发到语音端点 —— 那条路固定按 TTS 处理, 会 400 params.voice is required for speech", () => {
    // App 1.2.64 的实际报错就是这个：音乐请求打到了 /v1/audio/speech/async。
    expect(SUNO_INVOKE_PATH).toBe("/api/v1/model-runtime/invoke");
    expect(SUNO_INVOKE_PATH).not.toContain("/audio/speech");
  });

  it("不再发字子动画的 metadata 信封, 也不再发 music_length_ms / voice", () => {
    const body = buildSunoInvokeBody("music", { operation: "generate", prompt: "x" });
    expect(body.params).not.toHaveProperty("metadata");
    expect(body.params).not.toHaveProperty("music_length_ms");
    // Suno 的 param_schema 里没有 voice —— 旧 UI 那个「演唱音色」是凭空造的。
    expect(body.params).not.toHaveProperty("voice");
  });

  it("后处理操作也必须带 params.prompt(空串), 否则平台 400 params.input is required", () => {
    const body = buildSunoInvokeBody("music", { operation: "stems", clipId: "clip-abc" });
    expect(body.params).toHaveProperty("prompt", "");
  });

  it("pure instrumental: 不发 vocal_gender(param_schema 原文「纯音乐模式无效」)", () => {
    const body = buildSunoInvokeBody("music", {
      operation: "generate",
      prompt: "x",
      mode: "instrumental",
      vocalGender: "m",
    });
    expect(body.params.mode).toBe("instrumental");
    expect(body.params).not.toHaveProperty("vocal_gender");
  });

  it("非法枚举值退回默认, 不把平台不认的值发出去", () => {
    const body = buildSunoInvokeBody("music", {
      operation: "generate",
      prompt: "x",
      version: "chirp-v99",
      mode: "karaoke",
      vocalGender: "x",
    });
    expect(body.params.version).toBe("chirp-v6");
    expect(body.params.mode).toBe("song");
    expect(body.params.vocal_gender).toBe("auto");
  });

  /**
   * 输出规格三项 + 歌手音色 —— 都是 `param_schema` 里真实存在的字段
   * （`sample_rate` / `bitrate` / `duration` / `persona_id`），2026-12 随音乐台改版接入。
   */
  it("采样率与码率进 params, 非法值退回默认而不是把脏值发出去", () => {
    const body = buildSunoInvokeBody("music", {
      operation: "generate",
      prompt: "古风",
      sampleRate: "48000",
      bitrate: "192000",
    });
    expect(body.params.sample_rate).toBe("48000");
    expect(body.params.bitrate).toBe("192000");

    const dirty = buildSunoInvokeBody("music", {
      operation: "generate",
      prompt: "古风",
      sampleRate: "96000",
      bitrate: "999",
    });
    expect(dirty.params.sample_rate).toBe("48000");
    expect(dirty.params.bitrate).toBe("256000");
  });

  it("目标时长只在 generate 下发给平台 —— 别的操作发了也被忽略", () => {
    expect(
      buildSunoInvokeBody("music", { operation: "generate", prompt: "古风", durationSeconds: "90" }).params.duration,
    ).toBe(90);
    // 「自动」= null / 缺省 = 不发这个键。
    expect(buildSunoInvokeBody("music", { operation: "generate", prompt: "古风" }).params).not.toHaveProperty("duration");
    expect(
      buildSunoInvokeBody("music", { operation: "extend", continueClipId: "clip-1", durationSeconds: 90 }).params,
    ).not.toHaveProperty("duration");
  });

  it("歌手音色只在歌曲模式下发 persona_id(纯音乐时人声不存在)", () => {
    const song = buildSunoInvokeBody("music", {
      operation: "generate",
      prompt: "古风",
      mode: "song",
      lyrics: "山高水长",
      personaId: "persona-abc",
    });
    expect(song.params.persona_id).toBe("persona-abc");

    const instrumental = buildSunoInvokeBody("music", {
      operation: "generate",
      prompt: "古风",
      mode: "instrumental",
      personaId: "persona-abc",
    });
    expect(instrumental.params).not.toHaveProperty("persona_id");
  });

  it("上传续写 / 参考生成走 audio_url(s), 不走 clip", () => {
    const extend = buildSunoInvokeBody("music", {
      operation: "upload_extend",
      sourceAudioUrl: "https://cdn.example.com/a.mp3",
      continueAt: "42",
    });
    expect(extend.params.audio_url).toBe("https://cdn.example.com/a.mp3");
    expect(extend.params.continue_at).toBe("42");
    expect(extend.params).not.toHaveProperty("continue_clip_id");

    const inspo = buildSunoInvokeBody("music", {
      operation: "inspo",
      prompt: "海边的民谣",
      audioUrls: "https://cdn.example.com/a.mp3,https://cdn.example.com/b.mp3",
    });
    expect(inspo.params.audio_urls).toContain("b.mp3");
    expect(inspo.params).not.toHaveProperty("audio_url");
  });

  it("截一段扩写: start_s / end_s 成对下发", () => {
    const body = buildSunoInvokeBody("music", {
      operation: "sample",
      clipId: "clip-1",
      startS: "12.5",
      endS: 30,
    });
    expect(body.params.clip_id).toBe("clip-1");
    expect(body.params.start_s).toBe("12.5");
    expect(body.params.end_s).toBe("30");
  });

  it("工具类的三条：second_clip_id / infill_lyrics / 区间都进 params", () => {
    const mashup = buildSunoInvokeBody("music", { operation: "mashup", clipId: "a", secondClipId: "b" });
    expect(mashup.params.clip_id).toBe("a");
    expect(mashup.params.second_clip_id).toBe("b");

    const rewrite = buildSunoInvokeBody("music", {
      operation: "replace_section",
      clipId: "a",
      startS: "12",
      endS: "30",
      infillLyrics: "新的一段词",
    });
    expect(rewrite.params.infill_lyrics).toBe("新的一段词");
    expect(rewrite.params.start_s).toBe("12");
    expect(rewrite.params.end_s).toBe("30");
  });

  it("stems: 只带 clip_id, 不带生成类字段", () => {
    const body = buildSunoInvokeBody("music", {
      operation: "stems",
      clipId: "clip-abc",
      style: "不该出现",
      lyrics: "不该出现",
      version: "chirp-v5",
    });
    expect(body.params).toMatchObject({ clip_id: "clip-abc" });
    expect(body.params).not.toHaveProperty("style");
    expect(body.params).not.toHaveProperty("lyrics");
    expect(body.params).not.toHaveProperty("version");
  });

  it("extend: continue_clip_id + continue_at, 只有数值才带起点", () => {
    const withAt = buildSunoInvokeBody("music", {
      operation: "extend",
      continueClipId: "clip-1",
      continueAt: "12.5",
    });
    expect(withAt.params.continue_clip_id).toBe("clip-1");
    expect(withAt.params.continue_at).toBe("12.5");

    // 「不传默认从结尾续」—— 非法值宁可漏发也不发一个看不懂的字符串。
    const withoutAt = buildSunoInvokeBody("music", {
      operation: "extend",
      continueClipId: "clip-1",
      continueAt: "abc",
    });
    expect(withoutAt.params).not.toHaveProperty("continue_at");
  });

  it("cover: 只带 cover_clip_id", () => {
    const body = buildSunoInvokeBody("music", { operation: "cover", coverClipId: "clip-2", prompt: "爵士" });
    expect(body.params.cover_clip_id).toBe("clip-2");
    expect(body.params).not.toHaveProperty("clip_id");
    expect(body.params).not.toHaveProperty("continue_clip_id");
  });

  it("upload_cover: 源走 cover_audio_url, 不带任何 clip 字段", () => {
    const body = buildSunoInvokeBody("music", {
      operation: "upload_cover",
      prompt: "",
      coverAudioUrl: "  https://cdn.example.com/my.mp3 ",
      mode: "song",
      lyrics: "第一句\n第二句",
      style: "city pop",
    });
    expect(body.operation).toBe("upload_cover");
    expect(body.params.cover_audio_url).toBe("https://cdn.example.com/my.mp3");
    expect(body.params.lyrics).toBe("第一句\n第二句");
    expect(body.params.mode).toBe("song");
    expect(body.params).not.toHaveProperty("clip_id");
    expect(body.params).not.toHaveProperty("cover_clip_id");
    expect(body.params).not.toHaveProperty("continue_clip_id");
    // 音频模态要求 params.prompt 键存在（空串也算）。
    expect(body.params).toHaveProperty("prompt");
  });
});

/**
 * `operation=persona`（存为歌手音色）—— 和 `lyrics` 一样是「产出文本」的操作。
 *
 * 它必须留在 `SUNO_MEDIA_OPERATIONS` 之外：混进生成下拉里，「生成」按钮就会在一条
 * 只回 persona_id 的操作上等媒体文件，最后报「任务完成但没有产出文件」。
 */
describe("persona（存为歌手音色）", () => {
  it("吃 clip_id、产出文本、不进生成下拉", () => {
    expect(SUNO_OPERATION_SPECS.persona.clipSource).toBe("clip_id");
    expect(SUNO_OPERATION_SPECS.persona.output).toBe("text");
    expect(SUNO_MEDIA_OPERATIONS).not.toContain("persona");
  });

  it("请求体带 persona_name", () => {
    const body = buildSunoInvokeBody("music", {
      operation: "persona",
      clipId: "clip-1",
      personaName: "  我的男声  ",
    });
    expect(body.operation).toBe("persona");
    expect(body.params.clip_id).toBe("clip-1");
    expect(body.params.persona_name).toBe("我的男声");
    // 文本类操作不吃歌曲参数，别把 version/mode 塞进去。
    expect(body.params).not.toHaveProperty("version");
  });

  it("名字必填、超长就地拦住（平台 1–50 字符）", () => {
    expect(validateSunoMusicInput({ operation: "persona", clipId: "clip-1" })).toBe("needPersonaName");
    expect(
      validateSunoMusicInput({ operation: "persona", clipId: "clip-1", personaName: "x".repeat(51) }),
    ).toBe("personaNameTooLong");
    expect(validateSunoMusicInput({ operation: "persona", clipId: "clip-1", personaName: "我的男声" })).toBeNull();
    expect(validateSunoMusicInput({ operation: "persona", personaName: "我的男声" })).toBe("needClipId");
  });

  it("从 texts[0] 里取 persona_id，不把说明文字当成 ID", () => {
    expect(extractSunoPersonaId({ texts: ["persona_abc123"] })).toBe("persona_abc123");
    expect(extractSunoPersonaId({ data: { result: { texts: ["abc"] } } })).toBe("abc");
    expect(extractSunoPersonaId({ persona_id: "p-1" })).toBe("p-1");
    // 带空格 / 是 URL 的字符串不是 ID。
    expect(extractSunoPersonaId({ texts: ["任务已提交，请稍候"] })).toBeNull();
    expect(extractSunoPersonaId({ texts: ["https://cdn.example.com/a.mp3"] })).toBeNull();
    expect(extractSunoPersonaId(null)).toBeNull();
  });
});

describe("validateSunoMusicInput", () => {
  it("生成需要主题", () => {
    expect(validateSunoMusicInput({ operation: "generate" })).toBe("needPrompt");
    expect(validateSunoMusicInput({ operation: "generate", prompt: "   " })).toBe("needPrompt");
    expect(validateSunoMusicInput({ operation: "generate", prompt: "城市夜景 lo-fi" })).toBeNull();
  });

  it("后处理操作缺源 clip 就地拦住(别扣了费再报错)", () => {
    expect(validateSunoMusicInput({ operation: "stems" })).toBe("needClipId");
    expect(validateSunoMusicInput({ operation: "concat", clipId: "c" })).toBeNull();
    expect(validateSunoMusicInput({ operation: "extend" })).toBe("needContinueClipId");
    expect(validateSunoMusicInput({ operation: "cover" })).toBe("needCoverClipId");
  });

  it("后处理操作不需要主题", () => {
    expect(validateSunoMusicInput({ operation: "stems_all", clipId: "c" })).toBeNull();
    expect(validateSunoMusicInput({ operation: "mp4", clipId: "c" })).toBeNull();
  });

  it("upload_cover: 缺源音频挡在提交前; 歌曲模式还要歌词", () => {
    expect(validateSunoMusicInput({ operation: "upload_cover" })).toBe("needCoverAudioUrl");
    expect(validateSunoMusicInput({ operation: "upload_cover", coverAudioUrl: "  " })).toBe("needCoverAudioUrl");
    // 有源但没歌词 → 平台会回 400（原文「非纯音乐模式须同时给 lyrics」）
    expect(
      validateSunoMusicInput({ operation: "upload_cover", coverAudioUrl: "/tmp/a.mp3", mode: "song" }),
    ).toBe("needCoverLyrics");
    // 纯音乐模式不需要歌词
    expect(
      validateSunoMusicInput({ operation: "upload_cover", coverAudioUrl: "/tmp/a.mp3", mode: "instrumental" }),
    ).toBeNull();
    // 歌曲模式带歌词就放行；本地路径也照样放行（换公网地址是链路层的事）
    expect(
      validateSunoMusicInput({
        operation: "upload_cover",
        coverAudioUrl: "asset://localhost/%2Ftmp%2Fa.mp3",
        mode: "song",
        lyrics: "歌词",
      }),
    ).toBeNull();
  });

  it("时长越界就地拦住(平台对越界值是忽略+回执, 用户看不出问题)", () => {
    expect(
      validateSunoMusicInput({ operation: "generate", prompt: "古风", durationSeconds: "5" }),
    ).toBe("durationOutOfRange");
    expect(
      validateSunoMusicInput({ operation: "generate", prompt: "古风", durationSeconds: "400" }),
    ).toBe("durationOutOfRange");
    expect(
      validateSunoMusicInput({ operation: "generate", prompt: "古风", durationSeconds: "120" }),
    ).toBeNull();
    // 「自动」= 空, 不算非法。
    expect(validateSunoMusicInput({ operation: "generate", prompt: "古风", durationSeconds: null })).toBeNull();
  });

  it("歌手音色: 纯音乐或没歌词都会被平台拒 —— 客户端先拦", () => {
    expect(
      validateSunoMusicInput({
        operation: "generate",
        prompt: "古风",
        mode: "instrumental",
        personaId: "persona-abc",
      }),
    ).toBe("personaNeedsSong");
    expect(
      validateSunoMusicInput({ operation: "generate", prompt: "古风", mode: "song", personaId: "persona-abc" }),
    ).toBe("personaNeedsLyrics");
    expect(
      validateSunoMusicInput({
        operation: "generate",
        prompt: "古风",
        mode: "song",
        lyrics: "山高水长",
        personaId: "persona-abc",
      }),
    ).toBeNull();
  });

  it("上传续写缺起点、参考生成缺音频、截段缺区间都要在提交前拦住", () => {
    expect(
      validateSunoMusicInput({ operation: "upload_extend", sourceAudioUrl: "https://x/a.mp3" }),
    ).toBe("needContinueAt");
    expect(validateSunoMusicInput({ operation: "inspo", prompt: "民谣" })).toBe("needSourceAudio");
    expect(validateSunoMusicInput({ operation: "sample", clipId: "clip-1" })).toBe("needSampleRange");
    expect(
      validateSunoMusicInput({ operation: "sample", clipId: "clip-1", startS: "30", endS: "10" }),
    ).toBe("sampleRangeInvalid");
    expect(
      validateSunoMusicInput({ operation: "sample", clipId: "clip-1", startS: "10", endS: "30" }),
    ).toBeNull();
  });

  it("重写某一段：区间与替换歌词缺一不可；混搭必须有第二首", () => {
    expect(
      validateSunoMusicInput({ operation: "replace_section", clipId: "a", infillLyrics: "词" }),
    ).toBe("needSampleRange");
    expect(
      validateSunoMusicInput({ operation: "replace_section", clipId: "a", startS: "1", endS: "9" }),
    ).toBe("needInfillLyrics");
    expect(
      validateSunoMusicInput({
        operation: "replace_section",
        clipId: "a",
        startS: "1",
        endS: "9",
        infillLyrics: "词",
      }),
    ).toBeNull();
    expect(validateSunoMusicInput({ operation: "mashup", clipId: "a" })).toBe("needSecondClipId");
    expect(validateSunoMusicInput({ operation: "mashup", clipId: "a", secondClipId: "b" })).toBeNull();
  });

  it("每种失败都有中文兜底文案", () => {
    for (const key of [
      "needClipId",
      "needContinueClipId",
      "needCoverClipId",
      "needCoverAudioUrl",
      "needCoverLyrics",
      "needPrompt",
      "durationOutOfRange",
      "needSourceAudio",
      "needContinueAt",
      "needSampleRange",
      "sampleRangeInvalid",
      "needInfillLyrics",
      "needSecondClipId",
      "personaNeedsSong",
      "personaNeedsLyrics",
    ]) {
      expect(describeSunoValidation(key)).not.toBe(key);
    }
  });
});

/**
 * 这组断言守的是「别白扣费」：平台对未实现的字段是**静默丢弃**而不是报错，
 * dry-run 的 wire body 是唯一能在提交前看到真相的地方。
 */
/**
 * 2026-12 起平台把 dry-run 的请求体打码：字段名换成 `upstream_field_N`、
 * URL 换成 `https://<upstream>/<upstream-native-api>`，还写明「不要用 dry-run
 * 判断参考素材是否生效」。这组断言守的是「别再拿打码的预览去拦正常提交」——
 * 拦错一次，用户的上传翻唱就永远报「渠道没透传」。
 */
describe("dry-run 打码后的三态判定", () => {
  const redacted = {
    wire: {
      url: "https://<upstream>/<upstream-native-api>",
      body: '{"prompt":"la la","upstream_field_1":true,"version":"v6"}',
    },
  };
  const readable = {
    wire: { url: "https://api.example.com/v1/music", body: '{"style":"jazz","instrumental":true}' },
  };

  it("打码的预览判为 unknown —— 不能据此说平台丢了源", () => {
    expect(isSunoDryRunRedacted(redacted)).toBe(true);
    expect(sunoDryRunSourceVerdict(redacted, "https://cdn.example.com/a.mp3")).toBe("unknown");
  });

  it("可读且确实没有源 → missing（这时才该拦）", () => {
    expect(isSunoDryRunRedacted(readable)).toBe(false);
    expect(sunoDryRunSourceVerdict(readable, "https://cdn.example.com/a.mp3")).toBe("missing");
  });

  it("可读且带源 → carried", () => {
    const carried = {
      wire: { url: "https://api.example.com/v1/music", body: '{"audio_url":"https://cdn.example.com/a.mp3"}' },
    };
    expect(sunoDryRunSourceVerdict(carried, "https://cdn.example.com/a.mp3")).toBe("carried");
  });

  it("没有源地址时一律 unknown（不误判）", () => {
    expect(sunoDryRunSourceVerdict(readable, "")).toBe("unknown");
  });
});

describe("sunoDryRunCarriesSource", () => {
  const source = "https://files.example.com/upload/ref-1.mp3";

  it("source 出现在 wire.body 里就算带上（整串 / host / 路径 / 文件名逐级放宽）", () => {
    expect(
      sunoDryRunCarriesSource({ wire: { body: `{"cover_audio_url":"${source}"}` } }, source),
    ).toBe(true);
    expect(sunoDryRunCarriesSource({ wire: { body: '{"audio":"files.example.com/x"}' } }, source)).toBe(true);
    expect(sunoDryRunCarriesSource({ wire: { body: '{"name":"ref-1.mp3"}' } }, source)).toBe(true);
    // 有的渠道把源放 query 而不是 body —— 只要 wire 里出现就算。
    expect(
      sunoDryRunCarriesSource({ wire: { url: `https://up.example.com/gen?src=${encodeURIComponent(source)}` } }, source),
    ).toBe(true);
  });

  it("源被丢弃时判 false —— APM / MXH 两条渠道的真实形状", () => {
    const apm = { wire: { body: '{"custom":true,"instrumental":true,"style":"jazz","version":"v6"}' } };
    const mxh = { wire: { body: '{"make_instrumental":true,"mv":"chirp-hawk","prompt":"","tags":"jazz"}' } };
    expect(sunoDryRunCarriesSource(apm, source)).toBe(false);
    expect(sunoDryRunCarriesSource(mxh, source)).toBe(false);
  });

  it("没有 wire / 空源一律 false（拿不到证据就不替平台担保）", () => {
    expect(sunoDryRunCarriesSource(null, source)).toBe(false);
    expect(sunoDryRunCarriesSource({}, source)).toBe(false);
    expect(sunoDryRunCarriesSource({ wire: { body: "" } }, source)).toBe(false);
    expect(sunoDryRunCarriesSource({ wire: { body: '{"x":1}' } }, "   ")).toBe(false);
  });
});

describe("extractSunoFileUrls", () => {  it("结果里同时有音频和封面图时, 取音频", () => {
    const payload = {
      data: {
        clips: [
          {
            image_url: "https://cdn.example.com/cover.jpg",
            audio_url: "https://cdn.example.com/song.mp3",
          },
        ],
      },
    };
    expect(extractSunoFileUrls(payload)[0]).toBe("https://cdn.example.com/song.mp3");
  });

  it("分离类: 人声轨优先", () => {
    const payload = {
      result: {
        instrumental_url: "https://cdn.example.com/inst.mp3",
        vocal_url: "https://cdn.example.com/vocal.mp3",
      },
    };
    expect(extractSunoFileUrls(payload)[0]).toBe("https://cdn.example.com/vocal.mp3");
  });

  it("wantsVideo 时优先 mp4", () => {
    const payload = {
      data: { audio_url: "https://cdn.example.com/song.mp3", video_url: "https://cdn.example.com/clip.mp4" },
    };
    expect(extractSunoFileUrls(payload, { wantsVideo: true })[0]).toBe("https://cdn.example.com/clip.mp4");
    expect(extractSunoFileUrls(payload)[0]).toBe("https://cdn.example.com/song.mp3");
  });

  it("只有封面图时返回空 —— 宁可报「没有产出」也不要拿图片当音频", () => {
    expect(extractSunoFileUrls({ data: { image_url: "https://cdn.example.com/cover.png" } })).toEqual([]);
  });

  it("data:audio/... 也能识别", () => {
    const urls = extractSunoFileUrls({ audio: "data:audio/mp3;base64,AAAA" });
    expect(urls).toHaveLength(1);
    expect(urls[0].startsWith("data:audio/")).toBe(true);
  });
});

describe("任务与响应解析", () => {
  it("任务 ID 在顶层或嵌套里都能捞到", () => {
    expect(extractSunoTaskId({ task_id: "t1" })).toBe("t1");
    expect(extractSunoTaskId({ data: { id: "t2" } })).toBe("t2");
    expect(extractSunoTaskId({ code: 0 })).toBeNull();
  });

  it("状态读取同时认 state 与 status", () => {
    expect(readSunoTaskStatus({ state: "success" })).toBe("SUCCESS");
    expect(readSunoTaskStatus({ data: { status: "completed" } })).toBe("COMPLETED");
    expect(readSunoTaskStatus({ nothing: true })).toBe("");
  });

  it("失败态判定包含常见写法", () => {
    for (const state of ["failed", "FAILURE", "error", "canceled", "rejected", "expired"]) {
      expect(isSunoFailureState(state)).toBe(true);
    }
    expect(isSunoFailureState("success")).toBe(false);
    expect(isSunoFailureState("running")).toBe(false);
  });

  it("clip 标识优先取 source_id", () => {
    expect(extractSunoClipId({ data: { source_id: "src-1", clip_id: "clip-1" } })).toBe("src-1");
    expect(extractSunoClipId({ clip_id: "clip-2" })).toBe("clip-2");
    expect(extractSunoClipId({ audio_url: "https://x/a.mp3" })).toBeNull();
  });

  it("歌词文本抽取不把 URL 当歌词", () => {
    expect(extractSunoLyricsText({ data: { lyrics: "[Verse]\n夜色" } })).toBe("[Verse]\n夜色");
    expect(extractSunoLyricsText({ data: { audio_url: "https://cdn/x.mp3" } })).toBeNull();
  });

  it("任务路径走网关统一的 /v1/tasks, 不做字符串拼接", () => {
    expect(resolveSunoTaskPath("abc")).toBe("/v1/tasks/abc");
    expect(resolveSunoTaskPath("a/b c")).toBe("/v1/tasks/a%2Fb%20c");
  });
});

describe("normalize*", () => {
  it("非法值一律退回默认", () => {
    expect(normalizeSunoOperation("stems_all")).toBe("stems_all");
    expect(normalizeSunoOperation("nope")).toBe("generate");
    expect(normalizeSunoVersion("chirp-v4-5")).toBe("chirp-v4-5");
    expect(normalizeSunoVersion("")).toBe("chirp-v6");
    expect(normalizeSunoMode("Instrumental")).toBe("instrumental");
    expect(normalizeSunoMode("")).toBe("song");
    expect(normalizeSunoVocalGender("F")).toBe("f");
    expect(normalizeSunoVocalGender("")).toBe("auto");
  });
});
