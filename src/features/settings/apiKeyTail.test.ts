import { describe, expect, it } from "vitest";
import { formatApiKeyTail } from "./apiKeyTail";

describe("formatApiKeyTail", () => {
  it("露末尾 6 位，前面用圆点盖住", () => {
    expect(formatApiKeyTail("sk-4db05eddae4c06cf95db1148ef9f802ae0836ef89a8a7849e411e9839c4eb30f")).toBe(
      "••••4eb30f",
    );
  });

  it("RunningHub 32 位十六进制 Key 只露末 6 位", () => {
    expect(formatApiKeyTail("f87744d7133847949c5793ce8c8308ce")).toBe("••••8308ce");
  });

  it("空值返回空串", () => {
    expect(formatApiKeyTail("")).toBe("");
    expect(formatApiKeyTail("   ")).toBe("");
    expect(formatApiKeyTail(undefined)).toBe("");
    expect(formatApiKeyTail(null)).toBe("");
  });

  it("短 Key 原样返回（长度不超过 tail）", () => {
    expect(formatApiKeyTail("abc123")).toBe("abc123");
    expect(formatApiKeyTail("abc123", 8)).toBe("abc123");
  });

  it("支持自定义尾号长度", () => {
    expect(formatApiKeyTail("sk-abcdefghijklmnop", 4)).toBe("••••mnop");
  });
});
