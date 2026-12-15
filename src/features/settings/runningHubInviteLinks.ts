/**
 * RunningHub 的注册 / 充值入口。
 *
 * 带邀请码，国内站与国际站各一份 —— 两个站是**独立账号、独立余额**，
 * 用户在国内站充了钱去国际站跑任务会照样报余额不足，所以引导页必须让两边都看得见。
 *
 * 放在这里而不是散在组件里：设置页的「推荐平台」卡片也用它，改邀请码只改一处。
 */
export const RUNNINGHUB_INVITE_CN = "https://www.runninghub.cn?inviteCode=0cthsuca";
export const RUNNINGHUB_INVITE_GLOBAL = "https://www.runninghub.ai?inviteCode=gg6f774v";

/** 按 baseUrl 猜用户在哪个站，决定引导弹窗把哪个链接放前面。 */
export function runningHubInviteForBaseUrl(baseUrl: string): string {
  return /runninghub\.ai/i.test(baseUrl) ? RUNNINGHUB_INVITE_GLOBAL : RUNNINGHUB_INVITE_CN;
}
