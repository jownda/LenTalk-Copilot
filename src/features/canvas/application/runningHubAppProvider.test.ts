import { describe, expect, it } from "vitest";
import { resolveRunningHubAppProvider } from "./runningHubAppProvider";

const providers = [
  { id: "global", baseUrl: "https://www.runninghub.ai" },
  { id: "cn", baseUrl: "https://www.runninghub.cn" },
];

describe("AI 应用渠道选择", () => {
  it("新电脑无原渠道时使用已配置密钥的渠道，避开列表里的空白预设", () => {
    expect(resolveRunningHubAppProvider(providers, { "custom:cn": "key" }, "old-computer"))
      .toBe(providers[1]);
    expect(resolveRunningHubAppProvider(providers, { "custom:cn": "key" }, ""))
      .toBe(providers[1]);
  });

  it("保留用户明确选择的渠道，不因密钥缺失静默切换账号", () => {
    expect(resolveRunningHubAppProvider(providers, { "custom:cn": "key" }, "global"))
      .toBe(providers[0]);
  });

  it("忽略空白密钥和其他域名，没有渠道时交给界面提示配置", () => {
    expect(resolveRunningHubAppProvider(providers, { "custom:global": "  ", "custom:cn": "key" }, ""))
      .toBe(providers[1]);
    expect(resolveRunningHubAppProvider([
      { id: "fake", baseUrl: "https://runninghub.cn.example.com" },
    ], { "custom:fake": "key" }, "fake")).toBeUndefined();
    expect(resolveRunningHubAppProvider([], {}, "missing")).toBeUndefined();
  });
});
