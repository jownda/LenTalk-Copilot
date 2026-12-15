import { HypitDialogueComparison } from "./HypitDialogueComparison";
import { useTranslation } from "react-i18next";
import { UiButton, UiInput, UiSelect, UiTextArea } from "@/components/ui/primitives";
import type { ReplicationAnalysis, ReplicationSegment } from "../domain/hypitReplication";
import type { VideoModelDefinition } from "../models/types";
import { closestDuration, durationChoices, suggestReplicationSegments, suggestSceneAlignedSegments } from "../application/hypitSegmentPlan";
export function HypitSegmentEditor({
  analysis,
  model,
  segments,
  disabled,
  onChange,
  onSeek,
}: {
  analysis: ReplicationAnalysis;
  model: VideoModelDefinition;
  segments: ReplicationSegment[];
  disabled: boolean;
  onChange: (segments: ReplicationSegment[]) => void;
  onSeek: (time: number) => void;
}) {
  const { t } = useTranslation();
  const choices = durationChoices(model);
  const patch = (index: number, change: Partial<ReplicationSegment>) =>
    onChange(segments.map((s, i) => (i === index ? { ...s, ...change } : s)));
  const split = (index: number) => {
    const s = segments[index],
      middle = (s.start + s.end) / 2;
    if (s.end - s.start < 0.2) return;
    const left = { ...s, end: middle, duration: closestDuration((s.duration ?? s.end - s.start) / 2, model) };
    const right = {
      start: middle,
      end: s.end,
      duration: closestDuration((s.duration ?? s.end - s.start) / 2, model),
      dialogueMode: s.dialogueMode,
      dialogue: "",
      direction: s.direction,
    };
    onChange([...segments.slice(0, index), left, right, ...segments.slice(index + 1)]);
  };
  const merge = (index: number) => {
    const a = segments[index],
      b = segments[index + 1];
    if (!b) return;
    const merged = {
      ...a,
      end: b.end,
      // Derive from the source interval, not the sum of rounded outputs, so repeated
      // split/merge cycles do not accumulate rounding drift.
      duration: closestDuration(b.end - a.start, model),
      dialogue: [a.dialogue, b.dialogue].filter(Boolean).join("\n"),
      originalDialogue: [a.originalDialogue, b.originalDialogue].filter(Boolean).join("\n"),
      direction: [a.direction, b.direction].filter(Boolean).join("\n"),
    };
    onChange([...segments.slice(0, index), merged, ...segments.slice(index + 2)]);
  };
  return (
    <div className="space-y-3">
      <p className="text-text-muted">{t("hypit.replication.segmentHint")}</p>
      <p>{t("hypit.replication.modelLimits", { min: choices[0], max: choices[choices.length - 1] })}</p>
      <details>
        <summary className="cursor-pointer text-text-muted">{t("hypit.replication.replan")}</summary>
        <p className="my-2">{t("hypit.replication.replanHint")}</p>
        <div className="flex flex-wrap gap-2">
          <UiButton size="sm" disabled={disabled} onClick={() => onChange(suggestReplicationSegments(analysis, model))}>
            {t("hypit.replication.replan")}
          </UiButton>
          <UiButton
            size="sm"
            disabled={disabled || !analysis.scenes.length}
            title={t("hypit.replication.replanBySceneHint")}
            onClick={() => onChange(suggestSceneAlignedSegments(analysis, model))}
          >
            {t("hypit.replication.replanByScene")}
          </UiButton>
        </div>
      </details>
      {segments.map((s, i) => (
        <article className="rounded-lg border border-border p-3 space-y-3" key={i} data-testid="hypit-segment">
          <div className="flex justify-between items-center">
            <button type="button" onClick={() => onSeek(s.start)} className="font-medium text-accent">
              {t("hypit.replication.segmentNumber", { index: i + 1 })} · {s.start.toFixed(1)}–{s.end.toFixed(1)}s
            </button>
            <div className="flex gap-1">
              <UiButton size="sm" disabled={disabled || s.end - s.start < 0.2} onClick={() => split(i)}>
                {t("hypit.replication.split")}
              </UiButton>
              {i < segments.length - 1 && (
                <UiButton
                  size="sm"
                  disabled={
                    disabled ||
                    s.dialogueMode !== segments[i + 1].dialogueMode ||
                    (s.duration ?? s.end - s.start) +
                      (segments[i + 1].duration ?? segments[i + 1].end - segments[i + 1].start) >
                      choices[choices.length - 1]
                  }
                  onClick={() => merge(i)}
                >
                  {t("hypit.replication.merge")}
                </UiButton>
              )}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span>{t("hypit.replication.sourceEnd")}</span>
              <UiInput
                type="number"
                step="0.1"
                min={s.start + 0.1}
                max={i === segments.length - 1 ? analysis.duration : segments[i + 1].end - 0.1}
                disabled={disabled || i === segments.length - 1}
                value={s.end}
                onChange={(e) => {
                  const end = Number(e.target.value);
                  if (!Number.isFinite(end) || end <= s.start || end >= segments[i + 1].end) return;
                  onChange(
                    segments.map((item, j) =>
                      j === i
                        ? { ...item, end, duration: closestDuration(end - item.start, model) }
                        : j === i + 1
                          ? { ...item, start: end, duration: closestDuration(item.end - end, model) }
                          : item,
                    ),
                  );
                }}
              />
            </label>
            <label className="space-y-1">
              <span>{t("hypit.replication.outputDuration")}</span>
              <UiSelect
                disabled={disabled}
                value={s.duration ?? ""}
                aria-label={t("hypit.replication.outputDuration")}
                onChange={(e) => patch(i, { duration: Number(e.target.value) })}
              >
                {s.duration != null && !choices.includes(s.duration) && (
                  <option value={s.duration}>
                    {s.duration}s · {t("hypit.replication.invalidDuration")}
                  </option>
                )}
                {choices.map((value) => (
                  <option key={value} value={value}>
                    {value}s
                  </option>
                ))}
              </UiSelect>
            </label>
          </div>
          <HypitDialogueComparison segment={s} disabled={disabled} onChange={(change) => patch(i, change)} />
          <details>
            <summary className="cursor-pointer text-text-muted">{t("hypit.replication.direction")}</summary>
            <UiTextArea
              className="w-full mt-2"
              rows={2}
              disabled={disabled}
              value={s.direction ?? ""}
              onChange={(e) => patch(i, { direction: e.target.value })}
            />
          </details>
        </article>
      ))}
      <p className="text-text-muted">{t("hypit.replication.dialogueHint")}</p>
    </div>
  );
}
