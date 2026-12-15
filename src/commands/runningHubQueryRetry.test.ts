import { describe, expect, it } from 'vitest';

import { isRunningHubQueryTransientStatus } from './ai';

/**
 * RunningHub 的 `/openapi/v2/query` 会偶发 504（nginx 网关超时）。
 * 这类响应只说明「这次查询没拿到结果」，不说明平台任务失败——
 * 旧逻辑一次 504 就终止轮询，已生成的视频取不回来，用户还容易重提导致二次扣费。
 */
describe('RunningHub 查询状态分类', () => {
  it.each([408, 425, 429, 500, 502, 503, 504, 599])(
    '%i 属于瞬态，继续下一轮查询',
    (status) => {
      expect(isRunningHubQueryTransientStatus(status)).toBe(true);
    },
  );

  it.each([200, 400, 401, 403, 404, 422, 451])(
    '%i 不是瞬态，按正常结果或确定性失败处理',
    (status) => {
      expect(isRunningHubQueryTransientStatus(status)).toBe(false);
    },
  );

  it('用户报的 504 HTML 网关超时确实命中瞬态分支', () => {
    const status = 504;
    const raw =
      '<html><head><title>504 Gateway Time-out</title></head><body><center><h1>504 Gateway Time-out</h1></center><hr><center>nginx</center></body></html>';
    expect(isRunningHubQueryTransientStatus(status)).toBe(true);
    // 纯诊断用：确认这段报文来自 nginx，不是我们本地 HTTP 客户端超时。
    expect(raw).toContain('504 Gateway Time-out');
    expect(raw).toContain('nginx');
  });
});
