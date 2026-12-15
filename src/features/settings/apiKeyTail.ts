/**
 * 把 API Key 转成只露尾号的短串，方便在设置页核对「这是哪一把 Key」。
 *
 * 设置页里已配置的 Key 原先只显示「已填 Key」或一串圆点 —— 有多把同平台 Key 时
 * 根本分不清是哪一把。这里统一露末尾几位（默认 6 位），前面用圆点盖住，既不泄露
 * 全貌，又能一眼核对。
 */
export function formatApiKeyTail(key: string | undefined | null, tailLength = 6): string {
  const value = (key ?? "").trim();
  if (!value) return "";
  const tail = value.slice(-tailLength);
  // 短 Key（含 tailLength 以内）没有可遮蔽的前缀，直接原样返回。
  return value.length <= tailLength ? tail : `••••${tail}`;
}
