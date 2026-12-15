import { useTranslation } from "react-i18next";
import { UiButton, UiTextArea } from "@/components/ui/primitives";
import type { ReplicationSegment } from "../domain/hypitReplication";
import { dialogueEdit, originalDialogueEdit } from "../application/hypitDialogue";
export function HypitDialogueComparison({
  segment,
  disabled,
  onChange,
}: {
  segment: ReplicationSegment;
  disabled: boolean;
  onChange: (patch: Partial<ReplicationSegment>) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-2" data-testid="dialogue-comparison">
      <div className="grid grid-cols-2 gap-3">
        <label className="min-w-0 space-y-1">
          <span className="font-medium">{t("hypit.replication.originalDialogue")}</span>
          <UiTextArea
            rows={5}
            className="w-full"
            disabled={disabled}
            aria-label={t("hypit.replication.originalDialogue")}
            value={segment.originalDialogue ?? ""}
            placeholder={t("hypit.replication.originalDialoguePlaceholder")}
            onChange={(e) => onChange(originalDialogueEdit(segment, e.target.value))}
          />
        </label>
        <label className="min-w-0 space-y-1">
          <span className="font-medium">{t("hypit.replication.editedDialogue")}</span>
          <UiTextArea
            rows={5}
            className="w-full"
            disabled={disabled || segment.dialogueMode === "silent"}
            aria-label={t("hypit.replication.editedDialogue")}
            value={segment.dialogue ?? ""}
            placeholder={segment.originalDialogue || t("hypit.replication.editedDialoguePlaceholder")}
            onChange={(e) => onChange(dialogueEdit(segment, e.target.value))}
          />
        </label>
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <UiButton
          size="sm"
          disabled={disabled || !segment.originalDialogue?.trim()}
          onClick={() => onChange(dialogueEdit(segment, segment.originalDialogue ?? ""))}
        >
          {t("hypit.replication.copyOriginal")}
        </UiButton>
        <UiButton size="sm" disabled={disabled} onClick={() => onChange({ dialogue: "", dialogueMode: "keep" })}>
          {t("hypit.replication.keepSpeech")}
        </UiButton>
        <label className="flex items-center gap-1">
          <input
            type="checkbox"
            disabled={disabled}
            checked={segment.dialogueMode === "silent"}
            onChange={(e) =>
              onChange(e.target.checked ? { dialogueMode: "silent" } : dialogueEdit(segment, segment.dialogue ?? ""))
            }
          />
          {t("hypit.replication.silent")}
        </label>
        <span className="text-text-muted">
          {t(
            segment.dialogueMode === "silent"
              ? "hypit.replication.silent"
              : segment.dialogueMode === "replace"
                ? "hypit.replication.editedDialogue"
                : "hypit.replication.keepSpeech",
          )}
        </span>
      </div>
      <p className="text-text-muted">{t("hypit.replication.comparisonHint")}</p>
    </div>
  );
}
