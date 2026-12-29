import type { ImageModelDefinition } from "../../types";
import { CODEX_IMAGE, CODEX_PROVIDER } from "../../codex";

// Published by the registry only after the user connects the CLI.
export const codexImageModel: ImageModelDefinition = {
  id: CODEX_IMAGE,
  providerId: CODEX_PROVIDER.id,
  mediaType: "image",
  displayName: "Codex Image",
  description: "Codex CLI · image_generation",
  eta: "",
  expectedDurationMs: 90000,
  maxImageCountUnits: 1,
  defaultAspectRatio: "1:1",
  aspectRatios: ["1:1", "3:2", "2:3", "16:9", "9:16", "4:3", "3:4"].map((value) => ({ value, label: value })),
  defaultResolution: "auto",
  resolutions: [{ value: "auto", label: "Auto" }],
  resolveRequest: ({ referenceImageCount }) => ({
    requestModel: CODEX_IMAGE,
    modeLabel: referenceImageCount ? "image-to-image" : "text-to-image",
  }),
};
