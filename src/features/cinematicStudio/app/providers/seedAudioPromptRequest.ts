import type { Locale } from "../i18n";
import type { QuickPromptInput, QuickPromptAsset } from "./quickPromptAgent";
import type { QuickPromptFormat } from "./quickPromptFormats";

/** 音频格式只传已知素材事实，不套视频用的声脸绑定、空间执行指令。 */
export function buildSeedAudioPromptRequest(
  input: QuickPromptInput,
  locale: Locale,
  format: QuickPromptFormat,
): { system: string; user: string } {
  const assetContext = (asset: QuickPromptAsset, role: string) => ({
    ...asset,
    role,
    ...(asset.mediaType === "audio" && Number.isInteger(asset.referenceIndex) && asset.referenceIndex! > 0
      ? { reference: `@音频${asset.referenceIndex}` }
      : {}),
  });
  const references = [
    ...input.sceneAssets.map((asset) => assetContext(asset, "scene")),
    ...input.characterAssets.map((asset) => assetContext(asset, "character")),
    ...(input.props ?? []).map((asset) => assetContext(asset, "prop")),
  ];
  const blocks = [format.userLead, "STYLE / SOUND DIRECTION:", input.style, "USER BRIEF / DIALOGUE / SCRIPT:", input.synopsis];
  if (references.length) {
    blocks.push("OPTIONAL ASSET CONTEXT (supplied metadata only; keep reference numbers and roles):", JSON.stringify(references, null, 2));
  }
  if (input.staging) {
    blocks.push("OPTIONAL SCENE CONTEXT (use only facts relevant to sound):", JSON.stringify(input.staging, null, 2));
  }
  if (input.characterProfiles?.length) {
    blocks.push("OPTIONAL CHARACTER CONTEXT (no extra dialogue or invented voice properties):", JSON.stringify(input.characterProfiles, null, 2));
  }
  // 时间授权既要进 system（改规则），也要在 user 里说一遍 —— 规则正文很长，
  // 只在 system 里写容易被当成又一条背景说明。
  if (input.audioTimelineAuthorized) {
    blocks.push(
      "TIME AUTHORIZATION: the user explicitly asked for a timestamp timeline. Split the stated total duration into segments and label each one (e.g. `[0.0-1.6s]`); the last segment must end exactly at the total duration.",
    );
  }
  blocks.push(format.userTail);
  return {
    system: format.buildSystem({
      outputLanguage: locale === "zh" ? "Chinese" : "English",
      locale,
      audioTimelineAuthorized: input.audioTimelineAuthorized === true,
    }),
    user: blocks.join("\n\n"),
  };
}
