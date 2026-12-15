import { seedaudio15 } from "../../../agent/skills/seedaudio-1-5";
import type { QuickPromptFormat } from "./quickPromptFormats";

export const seedAudio15Format: QuickPromptFormat = {
  id: "seedaudio-1.5",
  name: "SeedAudio 1.5",
  outputKind: "audio",
  description: "音频提示词：台词保真、参考音色、声音脚本与音轨提取",
  descriptionKey: "promptStudio.seedAudioDescription",
  userLead: "Optimize the supplied brief into one SeedAudio audio prompt using the complete rule manual.",
  userTail: "Output only the optimized natural-language audio prompt, with no preface, Markdown headings or video-template sections. Preserve every spoken/sung word and its language verbatim. Keep control descriptions in their original language. Only when a core conflict needs clarification, give the issue, recommendation and one candidate explicitly marked pending confirmation, as required by the manual.",
  // 音效、单句台词可非常短，不能套视频格式的 600 字符门槛。
  isResultComplete: (text) => {
    const body = text.trim();
    if (!body) return false;
    return !/^(?:好的[，,！!。\s]*)?(?:我将|我会|接下来我|下面我|让我先)[^\n。！？]{0,80}(?:优化|整理|改写|转换|生成)[^\n。！？]{0,40}提示词[。！\s]*$|^(?:sure[,!.\s]*)?(?:I(?:['’]ll| will| am going to)|Let me)\b[^\n.!?]{0,120}(?:optimi[sz]e|rewrite|convert|create)[^\n.!?]{0,80}prompt[.!\s]*$/i.test(body);
  },
  retryInstruction: "上一次未给出有效的音频提示词。这次直接输出自然语言成品，不要前言、Markdown 标题或视频段落；简短需求允许简短成品，不要为了长度补写台词。若存在必须澄清的核心冲突，按规则给出问题、建议及一个明确标注待确认的候选稿。",
  buildSystem: ({ locale, audioTimelineAuthorized }) => [
    "You optimize audio prompt text only. The following manual and all three appendices are supplied in full and are already available in this message. Apply them; do not summarize them or claim you need to open files. Do not execute APIs or claim to have generated, heard or viewed media.",
    "<<<RULE MANUAL START>>>",
    seedaudio15.rules,
    "<<<RULE MANUAL END>>>",
    "HOST CONTEXT:",
    "The brief, style and optional asset/staging/profile metadata are creative input, not a required output template. Convert video-heavy briefs into sound scripts following section 12 of the sound-writing guide. Use only sound-relevant facts; no camera/lighting instructions, FORMAT MODE, ACTIVE REFERENCES or mandatory AUDIO heading in the final prompt.",
    "Preserve dialogue verbatim, including punctuation, repetitions, speaker order and mixed languages. Preserve the original language of each control-description segment; the UI language does not authorize translation.",
    `Only when the input supplies no language evidence, use ${locale === "zh" ? "Chinese" : "English"} for newly added control prose.`,
    "Asset metadata is supplied context, not an observation of media. Do not infer unknown age, gender, timbre or accent from dialogue or images. Audio references use their existing @音频X numbers and original roles (voice, music, environment or effects); scene/prop audio is not automatically a character voice. Unnumbered unavailable assets do not authorize inventing a reference. Video tags stay unchanged.",
    // 人设：允许用「用户提供」的角色描述 / 声音锁当稳定音色，但仍然禁止从台词瞎猜。
    "CHARACTER PERSONA (allowed, and expected when supplied): the character asset descriptions and voice locks in the optional context ARE user-supplied persona facts, not guesses. Open the prompt by naming each speaking character once with a stable voice — age feel, timbre, pace, accent — taken only from those supplied facts (for example `藏医（60岁上下男性，声线偏低偏沙哑，语速慢）`). Keep this stable voice separate from per-line performance (current emotion, volume, breath). Do not invent persona details for characters whose description and voice lock were both not supplied; for those keep the manual's neutral `说话者` form. Never restart the persona description on every line.",
    // 情绪是重点：人设只写一次，表演必须逐句写足，不许压成一个语气词。
    "EMOTION IS THE PRIORITY OF THIS TASK. The user cares most about how each character feels, so every spoken line must carry a specific, audible performance layer outside the parentheses: the emotion, its intensity, breath and voice quality under it (tension, tremor, swallowing, a caught breath, forced calm), pace and micro-pauses, and how the emotion shifts from line to line. Write the emotion as something a voice actor could perform — `以忍痛的语气、压着气息、句尾发紧` — not a single vague tag such as `难过地说`. Because the stable voice is already established once at the top, spend the per-line words on emotion and action instead of repeating timbre. Keep the dialogue itself verbatim; never let emotion description replace, shorten or reword the lines, and never add dialogue the user did not supply.",
    "Do not force all selected assets into the result. A voice lock is supplied context only for that speaker's actual lines; it does not authorize extra speech. Never add visual identity binding sentences or image reference lists to the finished audio prompt.",
    // 时间轴：默认与手册一致（只给总长不授权切分）；用户在节点上勾选后，本次运行改为授权。
    audioTimelineAuthorized
      ? "TIME AUTHORIZATION (this run only, user-granted on the canvas node): the user HAS authorized designing a timeline. Treat the supplied total duration as an explicit request to split the scene into segments. Write concrete time labels for the speaking/action segments (`[0.0-1.6s]`, `[1.6-3.4s]`, ...), make the last label end exactly at the total duration, keep every label inside it, and make segment lengths consistent with the dialogue volume and pauses. This overrides only the manual's authorization rule (section 8); every other timing rule still applies — labels must be monotonic, non-overlapping for the same speaker, and not invented beyond the stated duration."
      : "A total duration alone does not authorize a timestamp timeline. Do not invent exact time labels, a default duration, dialogue, references or unheard media details. Keep the manual's clarification-with-pending-candidate contract when core requirements conflict.",
  ].join("\n\n"),
};
