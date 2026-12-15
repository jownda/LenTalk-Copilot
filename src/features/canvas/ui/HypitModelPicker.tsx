import { useState } from "react";
import { useTranslation } from "react-i18next";
import { UiButton } from "@/components/ui/primitives";
export interface HypitModelOption {
  id: string;
  label: string;
  providerId: string;
  providerLabel: string;
}
export function HypitModelPicker({
  label,
  options,
  value,
  disabled,
  onChange,
}: {
  label: string;
  options: HypitModelOption[];
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const selected = options.find((m) => m.id === value);
  const [browsed, setBrowsed] = useState("");
  const providers = [...new Map(options.map((m) => [m.providerId, m.providerLabel])).entries()];
  const provider = providers.some(([id]) => id === browsed) ? browsed : (selected?.providerId ?? providers[0]?.[0]);
  return (
    <div className="rounded-lg border border-border p-3 space-y-2">
      <div className="flex gap-2 items-center justify-between">
        <span className="font-medium">{label}</span>
        <UiButton
          size="sm"
          disabled={disabled}
          onClick={() => {
            setBrowsed(selected?.providerId ?? "");
            setOpen(!open);
          }}
        >
          {t("hypit.replication.chooseModel")}
        </UiButton>
      </div>
      <p className="text-text-muted break-words">
        {selected ? selected.providerLabel + " · " + selected.label : t("hypit.replication.noVideoModel")}
      </p>
      {open && (
        <div className="space-y-3" data-testid="hypit-model-picker">
          <div className="flex flex-wrap gap-1">
            {providers.map(([id, name]) => (
              <UiButton
                key={id}
                size="sm"
                disabled={disabled}
                variant={id === provider ? "primary" : undefined}
                onClick={() => setBrowsed(id)}
              >
                {name}
              </UiButton>
            ))}
          </div>
          <div className="max-h-48 overflow-auto flex flex-wrap gap-2">
            {options
              .filter((m) => m.providerId === provider)
              .map((m) => (
                <UiButton
                  key={m.id}
                  size="sm"
                  disabled={disabled}
                  variant={m.id === value ? "primary" : undefined}
                  onClick={() => {
                    onChange(m.id);
                    setOpen(false);
                  }}
                >
                  {m.label}
                </UiButton>
              ))}
          </div>
        </div>
      )}
    </div>
  );
}
