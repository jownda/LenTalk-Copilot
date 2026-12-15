import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAssetLibraryStore } from "@/features/library/assetStore";
import { cinematicImageAssets } from "@/features/library/cinematicMirror";
import type { ReplicationElementKind } from "../domain/hypitReplication";
import { QuickAssetPickerCard } from "./QuickAssetPicker";

const categories = { person: "character", background: "location", product: "prop" } as const;
export function HypitReplacementAssetPicker({
  kind,
  value,
  disabled,
  onSelect,
}: {
  kind: ReplicationElementKind;
  value?: string;
  disabled: boolean;
  onSelect: (source: string) => void;
}) {
  const { t } = useTranslation();
  const assets = useAssetLibraryStore((s) => s.assets);
  const hydrated = useAssetLibraryStore((s) => s.isHydrated);
  const hydrate = useAssetLibraryStore((s) => s.hydrate);
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const candidates = useMemo(() => cinematicImageAssets(assets, categories[kind]), [assets, kind]);
  const items = useMemo(
    () =>
      candidates.map((asset) => ({
        id: asset.id,
        name: asset.name,
        source: asset.previewImageUrl || asset.sourcePath,
        active: asset.sourcePath === value,
      })),
    [candidates, value],
  );
  useEffect(() => {
    if (open && !hydrated) void hydrate();
  }, [open, hydrated, hydrate]);
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
  return (
    <>
      <button
        ref={anchor}
        type="button"
        disabled={disabled}
        onClick={() => setOpen(!open)}
        className="rounded border border-border px-2 py-1 hover:border-accent disabled:opacity-50"
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        {t("hypit.replication.fromLibrary")}
      </button>
      <QuickAssetPickerCard
        open={open && !disabled}
        anchorRef={anchor}
        title={t("hypit.replication.pickLibrary", { kind: t("hypit.replication." + kind) })}
        emptyHint={t(hydrated ? "hypit.replication.libraryEmpty" : "assetLibrary.loading")}
        items={items}
        onClose={() => setOpen(false)}
        onToggleItem={(id) => {
          if (disabled) return;
          const asset = candidates.find((item) => item.id === id);
          if (asset) onSelect(asset.sourcePath);
          setOpen(false);
        }}
      />
    </>
  );
}
