import type { JimengAudioProfile } from "@/features/canvas/models";

interface JimengAudioPanelProps {
  profile: JimengAudioProfile;
  /** 音乐时长（毫秒） */
  musicLengthMs: number;
  disabled?: boolean;
  onChange: (patch: { musicLengthMs?: number }) => void;
}

/**
 * 即梦音频的**时长**行（只有音乐模型有）。
 *
 * 场景与音色在顶部工具条里（和即梦网页端一致：`模型 / 场景 / 音色库` 并排一行），
 * 这里只放那些「一行塞不下」的东西。参数为什么不能复用 `AudioVoiceControls`：
 * 那套面向 HTTP body 平台，而即梦全是 CLI flag，字段一一对应但形状不同。
 */
export function JimengAudioPanel({ profile, musicLengthMs, disabled = false, onChange }: JimengAudioPanelProps) {
  const range = profile.duration;
  if (!range) {
    return profile.vipRequired ? (
      <span className="text-[9px] leading-3.5 text-text-muted/70">该模型需要即梦会员，免费账号会被平台拒绝</span>
    ) : null;
  }
  const seconds = Math.round((musicLengthMs || range.default * 1000) / 1000);

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <span className="shrink-0 text-[11px] text-text-muted">时长</span>
        <input
          type="range"
          className="nodrag min-w-0 flex-1 accent-[var(--accent)]"
          min={range.min}
          max={range.max}
          step={range.step}
          value={seconds}
          disabled={disabled}
          onChange={(event) => onChange({ musicLengthMs: Number(event.target.value) * 1000 })}
          onMouseDown={(event) => event.stopPropagation()}
          aria-label="时长"
        />
        <span className="w-12 shrink-0 text-right text-[10px] tabular-nums text-text-dark">{seconds}s</span>
      </div>
      {profile.vipRequired ? (
        <span className="text-[9px] leading-3.5 text-text-muted/70">该模型需要即梦会员，免费账号会被平台拒绝</span>
      ) : null}
    </div>
  );
}
