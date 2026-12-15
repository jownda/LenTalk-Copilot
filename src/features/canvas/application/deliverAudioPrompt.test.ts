import { describe, expect, it, vi } from "vitest";
import { deliverAudioPrompt } from "./deliverAudioPrompt";

describe("deliverAudioPrompt", () => {
  it("preserves literal dialogue and produces a connected AI audio node", () => {
    const prompt = '说话者（@音频4）说：“Wait... @Audio2，我会回来。”\n结尾只有风声。';
    const ports = {
      savePrompt: vi.fn(),
      createAudioNode: vi.fn(() => "audio-node"),
      connectResult: vi.fn(),
      selectResult: vi.fn(),
    };
    deliverAudioPrompt(prompt, ports);
    expect(ports.savePrompt).toHaveBeenCalledExactlyOnceWith(prompt);
    expect(ports.createAudioNode).toHaveBeenCalledExactlyOnceWith(prompt);
    expect(ports.connectResult).toHaveBeenCalledExactlyOnceWith("audio-node");
    expect(ports.selectResult).toHaveBeenCalledExactlyOnceWith("audio-node");
  });

  it("does not create empty results", () => {
    const ports = { savePrompt: vi.fn(), createAudioNode: vi.fn(), connectResult: vi.fn(), selectResult: vi.fn() };
    deliverAudioPrompt(" \n ", ports);
    for (const port of Object.values(ports)) expect(port).not.toHaveBeenCalled();
  });
});
