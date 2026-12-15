import type { ReplicationSegment } from "../domain/hypitReplication";
export function dialogueEdit(segment: ReplicationSegment, text: string): Partial<ReplicationSegment> {
  const changed = !!text.trim() && text.trim() !== (segment.originalDialogue ?? "").trim();
  return { dialogue: text, dialogueMode: changed ? "replace" : "keep" };
}
export function originalDialogueEdit(segment: ReplicationSegment, text: string): Partial<ReplicationSegment> {
  return {
    originalDialogue: text,
    ...(segment.dialogueMode === "silent"
      ? {}
      : dialogueEdit({ ...segment, originalDialogue: text }, segment.dialogue ?? "")),
  };
}
