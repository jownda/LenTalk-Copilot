import type { ReplicationAnalysis } from "../domain/hypitReplication";
import type { VideoModelDefinition } from "../models/types";
export function sourceAspectRatio(analysis?: Pick<ReplicationAnalysis, "width" | "height">): string {
  if (
    !analysis ||
    !Number.isFinite(analysis.width) ||
    !Number.isFinite(analysis.height) ||
    analysis.width <= 0 ||
    analysis.height <= 0
  )
    return "";
  const ratio = analysis.width / analysis.height;
  // Extracted previews can differ by one pixel due to scaling; preserve common display ratios.
  const standard = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9", "9:21"];
  const known = standard.find((value) => {
    const [w, h] = value.split(":").map(Number);
    return Math.abs(w / h / ratio - 1) < 0.003;
  });
  if (known) return known;
  const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
  const w = Math.round(analysis.width),
    h = Math.round(analysis.height),
    d = gcd(w, h);
  return w / d + ":" + h / d;
}
export function sourceAspectSupported(
  analysis: Pick<ReplicationAnalysis, "width" | "height"> | undefined,
  model?: VideoModelDefinition,
): boolean {
  const ratio = sourceAspectRatio(analysis);
  return !!ratio && !!model?.aspectRatios.some((a) => a.value === ratio);
}
