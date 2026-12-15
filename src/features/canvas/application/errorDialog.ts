import { openGlobalErrorDialog } from '@/features/app/errorDialogEvents';

export interface ResolvedErrorContent {
  message: string;
  details?: string;
}

interface ErrorWithDetails extends Error {
  details?: string;
}

function stringifyUnknown(value: unknown): string | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }

  if (typeof value === 'string') {
    return value;
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }

  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** 余额不足错误的常见特征(大小写不敏感): OpenAI 兼容平台标准码 + 各平台变体 + 中文 */
const JIMENG_CREDIT_PREDEDUCT_PATTERN = /creditpre[ _-]?deduct[ _-]?notenough/i;
const BALANCE_INSUFFICIENT_PATTERNS = [
  /insufficient[ _-]?balance/i,
  /insufficient[ _-]?account[ _-]?balance/i,
  /insufficient[ _-]?credits?/i,
  /not[ _-]?enough[ _-]?balance/i,
  /balance[ _-]?is[ _-]?insufficient/i,
  /余额不足/,
  /积分不足/,
  /余额不够/,
];

const IMAGE_EDITS_NETWORK_ERROR_PATTERN = /network error[\s\S]*\/v1\/images\/edits/i;
const PROXY_REQUIRED_65535_HOST_PATTERN = /sub-proxy-us\.65535\.space/i;
const NETWORK_TRANSPORT_ERROR_PATTERN = /network error|error sending request|could not resolve host|dns|connection (?:refused|failed)|timed out/i;

export const IMAGE_EDITS_NETWORK_ERROR_MESSAGE =
  '当前平台无法使用 /v1/images/edits 上传参考图。请到 API 配置中将图生图适配器切换为 /v1/images JSON 后重试。';

export const PROXY_REQUIRED_65535_MESSAGE =
  '无法连接 65535 图片服务。当前网络无法直连该海外节点，请开启系统代理后重试。';

/** 判断错误文本是否为"余额/积分不足"类错误 */
export function isBalanceInsufficientError(text: string): boolean {
  if (!text) {
    return false;
  }
  return BALANCE_INSUFFICIENT_PATTERNS.some((pattern) => pattern.test(text));
}

/** 图生图 multipart 端点不可用时，提示用户改用图片 JSON 协议。 */
export function isImageEditsNetworkError(message: string, details?: string): boolean {
  return IMAGE_EDITS_NETWORK_ERROR_PATTERN.test(`${message}\n${details ?? ''}`);
}

/** 65535 的海外节点在当前网络无法直连时，给出与原因匹配的系统代理提示。 */
export function isProxyRequired65535NetworkError(message: string, details?: string): boolean {
  const combined = `${message}\n${details ?? ''}`;
  return PROXY_REQUIRED_65535_HOST_PATTERN.test(combined)
    && NETWORK_TRANSPORT_ERROR_PATTERN.test(combined);
}

function resolveImageEditsNetworkError(
  message: string,
  details: string | undefined
): { message: string; details?: string } {
  if (!isImageEditsNetworkError(message, details)) {
    return { message, details };
  }

  const rawDetails = details || message;
  return {
    message: IMAGE_EDITS_NETWORK_ERROR_MESSAGE,
    details: rawDetails.trim() || undefined,
  };
}

function resolveProxyRequired65535NetworkError(
  message: string,
  details: string | undefined
): { message: string; details?: string } {
  if (!isProxyRequired65535NetworkError(message, details)) {
    return { message, details };
  }

  const rawDetails = details || message;
  return {
    message: PROXY_REQUIRED_65535_MESSAGE,
    details: rawDetails.trim() || undefined,
  };
}

/** 余额不足时的用户可读提示(避免用户误以为是系统故障) */
export const BALANCE_INSUFFICIENT_MESSAGE =
  '余额不足：当前所选平台的账户余额/积分不足以完成本次生成。\n' +
  '请到对应平台（模型选择里显示的供应商）官网充值或购买积分后重试；刚充值过可稍等 1~2 分钟再试。';

/** 即梦 CLI 预扣失败明确代表可用积分不足。 */
export const JIMENG_CREDIT_INSUFFICIENT_MESSAGE =
  '积分不足，请前往即梦充值后重试。';

function resolveJimengCreditInsufficient(
  message: string,
  details: string | undefined
): { message: string; details?: string } {
  const combined = `${message} ${details ?? ''}`;
  if (!JIMENG_CREDIT_PREDEDUCT_PATTERN.test(combined)) {
    return { message, details };
  }
  const rawDetails = message && message !== JIMENG_CREDIT_INSUFFICIENT_MESSAGE
    ? (details ? `${message}\n${details}` : message)
    : details;
  return {
    message: JIMENG_CREDIT_INSUFFICIENT_MESSAGE,
    details: rawDetails?.trim() || undefined,
  };
}

/** 若命中余额不足, 把原始错误降级为 details, message 换成明确的充值提示 */
function resolveBalanceInsufficient(
  message: string,
  details: string | undefined
): { message: string; details?: string } {
  const combined = `${message} ${details ?? ''}`;
  if (!isBalanceInsufficientError(combined)) {
    return { message, details };
  }
  // 平台侧已经点明「是哪一本账」时不要用泛化文案盖掉它：
  // RunningHub 的 605 解释里带着「钱包 / 付费积分 + Key 类型」、821 带着「付费积分」，
  // 那正是用户需要的那句话，换成「账户余额/积分不足以完成本次生成」等于把答案删了。
  if (
    /RH\s*币|API 积分|remainPoint|remainCoins|钱包/.test(message)
    // RunningHub 的解释以「RunningHub …余额…」开头，本身就是结论 + 排查路径，
    // 泛化文案只会把它盖成一句「余额/积分不足」。别按平台硬编码，按句式认。
    || /^RunningHub.*余额/.test(message)
  ) {
    return { message, details };
  }
  const rawDetails = message && message !== BALANCE_INSUFFICIENT_MESSAGE
    ? (details ? `${message}\n${details}` : message)
    : details;
  return { message: BALANCE_INSUFFICIENT_MESSAGE, details: rawDetails?.trim() || undefined };
}

/**
 * 多行错误 → 第一行当标题，其余进详情。
 *
 * Rust 侧的失败文案是「第一行给用户能照做的那句话，后面几行是壳子码 / 服务端原文」。
 * 把整段塞进标题会被弹窗截断成半句，用户反而看不到要他做什么。
 */
export function splitErrorHeadline(text: string): ResolvedErrorContent {
  const trimmed = text.trim();
  const newline = trimmed.indexOf('\n');
  if (!trimmed || newline < 0) {
    return { message: trimmed };
  }
  const head = trimmed.slice(0, newline).trim();
  const rest = trimmed.slice(newline + 1).trim();
  if (!head || !rest) {
    return { message: trimmed };
  }
  return { message: head, details: rest };
}

export function resolveErrorContent(error: unknown, fallbackMessage: string): ResolvedErrorContent {
  let resolved: ResolvedErrorContent;
  if (error instanceof Error) {
    const errorWithDetails = error as ErrorWithDetails;
    const details = stringifyUnknown(errorWithDetails.details);
    const split = splitErrorHeadline(error.message?.trim() || fallbackMessage);
    resolved = {
      message: split.message,
      details:
        [split.details, details?.trim()].filter(Boolean).join('\n') || undefined,
    };
  } else if (typeof error === 'string') {
    const content = error.trim();
    const split = splitErrorHeadline(content || fallbackMessage);
    // 详情仍保留完整文本：折叠区里要能一次看到全部原文。
    resolved = {
      message: split.message,
      details: content || undefined,
    };
  } else if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    const candidate =
      (typeof record.message === 'string' && record.message) ||
      (typeof record.error === 'string' && record.error) ||
      (typeof record.details === 'string' && record.details) ||
      (typeof record.msg === 'string' && record.msg) ||
      '';
    const details = stringifyUnknown(record);
    const split = splitErrorHeadline(candidate.trim() || fallbackMessage);
    resolved = {
      message: split.message,
      details: details?.trim() || undefined,
    };
  } else {
    resolved = { message: fallbackMessage };
  }

  const balanceResolved = resolveBalanceInsufficient(resolved.message, resolved.details);
  const jimengResolved = resolveJimengCreditInsufficient(balanceResolved.message, balanceResolved.details);
  if (isImageEditsNetworkError(jimengResolved.message, jimengResolved.details)) {
    return resolveImageEditsNetworkError(jimengResolved.message, jimengResolved.details);
  }
  return resolveProxyRequired65535NetworkError(jimengResolved.message, jimengResolved.details);
}

export async function showErrorDialog(
  text: string,
  title: string,
  details?: string,
  copyText?: string
): Promise<void> {
  const split = splitErrorHeadline(text);
  const content = split.message;
  if (!content) {
    return;
  }
  // 标题只留第一行，其余整段进详情（调用方额外给的 details 也接在后面）。
  const mergedDetails =
    [split.details, details?.trim()].filter(Boolean).join('\n') || undefined;

  const balanceResolved = resolveBalanceInsufficient(content, mergedDetails);
  const jimengResolved = resolveJimengCreditInsufficient(balanceResolved.message, balanceResolved.details);
  const resolved = isImageEditsNetworkError(jimengResolved.message, jimengResolved.details)
    ? resolveImageEditsNetworkError(jimengResolved.message, jimengResolved.details)
    : resolveProxyRequired65535NetworkError(jimengResolved.message, jimengResolved.details);
  openGlobalErrorDialog({
    title,
    message: resolved.message,
    details: resolved.details,
    copyText: copyText?.trim() || undefined,
  });
}
