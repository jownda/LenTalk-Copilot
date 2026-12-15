import { describe, expect, it, vi } from "vitest";
import { runJimengCanvasLogin, type JimengCanvasLoginEvents, jimengCanvasLoginPorts } from "./jimengCanvasLogin";

function fixture() {
  const command = "C:\\Users\\新用户\\AppData\\Local\\LenTalk tools\\dreamina-canvas.exe";
  const ports: typeof jimengCanvasLoginPorts = {
    ensure: vi.fn().mockResolvedValue({ executable: command, installed: true, version: "1.5.2" }),
    start: vi.fn().mockResolvedValue({ needAuth: true, verificationUri: "https://example.invalid/auth", deviceCode: "same-device-code", userCode: "user" }),
    wait: vi.fn().mockResolvedValue({ success: true, message: "ok" }),
    status: vi.fn().mockResolvedValue({ found: true, loggedIn: true, version: "1.5.2", account: "test", message: "ok" }),
    now: vi.fn(() => 1000),
  };
  const events: JimengCanvasLoginEvents = {
    isCurrent: vi.fn(() => true),
    onPrepared: vi.fn(), onChallenge: vi.fn(), onWaiting: vi.fn(), openPage: vi.fn().mockResolvedValue(undefined),
  };
  return { command, ports, events };
}

describe("one-click JiMeng Canvas login", () => {
  it("installs first and uses the resolved local binary for the entire login", async () => {
    const { command, ports, events } = fixture();
    await expect(runJimengCanvasLogin("D:\\old-computer\\missing.exe", false, events, ports)).resolves.toMatchObject({ loggedIn: true });
    expect(ports.ensure).toHaveBeenCalledWith("D:\\old-computer\\missing.exe");
    expect(events.onPrepared).toHaveBeenCalledWith(command);
    expect(ports.start).toHaveBeenCalledExactlyOnceWith(command, { force: false });
    expect(events.openPage).toHaveBeenCalledExactlyOnceWith("https://example.invalid/auth");
    expect(ports.wait).toHaveBeenCalledExactlyOnceWith(command, "same-device-code", 300);
    expect(ports.status).toHaveBeenCalledExactlyOnceWith(command);
  });

  it("does not open a new page or wait when a login can be reused", async () => {
    const { ports, events } = fixture();
    vi.mocked(ports.start).mockResolvedValue({ needAuth: false, verificationUri: null, deviceCode: null, userCode: null, expiresAt: null, message: "reused" });
    await runJimengCanvasLogin("dreamina-canvas", false, events, ports);
    expect(events.openPage).not.toHaveBeenCalled();
    expect(ports.wait).not.toHaveBeenCalled();
    expect(ports.status).toHaveBeenCalledTimes(1);
  });

  it("does not request authorization when installation fails", async () => {
    const { ports, events } = fixture();
    vi.mocked(ports.ensure).mockRejectedValue(new Error("installer blocked"));
    await expect(runJimengCanvasLogin("dreamina-canvas", false, events, ports)).rejects.toThrow("installer blocked");
    expect(ports.start).not.toHaveBeenCalled();
  });

  it("keeps the original challenge and remaining budget after a wait timeout", async () => {
    const { command, ports, events } = fixture();
    let time = 0;
    ports.now = () => time;
    vi.mocked(ports.wait).mockImplementationOnce(async () => { time = 100000; return { success: false, message: "pending" }; });
    await runJimengCanvasLogin("dreamina-canvas", false, events, ports);
    expect(ports.wait).toHaveBeenNthCalledWith(1, command, "same-device-code", 300);
    expect(ports.wait).toHaveBeenNthCalledWith(2, command, "same-device-code", 200);
    expect(ports.start).toHaveBeenCalledTimes(1);
    expect(events.openPage).toHaveBeenCalledTimes(1);
  });

  it("ends after five minutes without generating another challenge", async () => {
    const { ports, events } = fixture();
    let time = 0;
    ports.now = () => time;
    vi.mocked(ports.wait).mockImplementation(async () => { time += 300000; return { success: false, message: "pending" }; });
    await expect(runJimengCanvasLogin("dreamina-canvas", false, events, ports)).rejects.toThrow("jimengCanvasLogin.timeout");
    expect(ports.start).toHaveBeenCalledTimes(1);
    expect(ports.status).not.toHaveBeenCalled();
  });

  it("never reports success when credentials cannot be read after authorization", async () => {
    const { ports, events } = fixture();
    vi.mocked(ports.status).mockResolvedValue({ found: true, loggedIn: false, version: "1.5.2", account: null, message: "not logged in" });
    await expect(runJimengCanvasLogin("dreamina-canvas", false, events, ports)).rejects.toThrow("jimengCanvasLogin.notPersisted");
  });

  it("stops on terminal credential errors instead of scanning again", async () => {
    const { ports, events } = fixture();
    vi.mocked(ports.wait).mockRejectedValue(new Error("credential_store_permission_denied"));
    await expect(runJimengCanvasLogin("dreamina-canvas", false, events, ports)).rejects.toThrow("credential_store_permission_denied");
    expect(ports.start).toHaveBeenCalledTimes(1);
    expect(ports.wait).toHaveBeenCalledTimes(1);
  });

  it("does not start a login after the component's request is invalidated", async () => {
    const { ports, events } = fixture();
    events.isCurrent = () => false;
    await expect(runJimengCanvasLogin("dreamina-canvas", false, events, ports)).resolves.toBeNull();
    expect(ports.start).not.toHaveBeenCalled();
  });

  it("does not open a page when the device code is missing", async () => {
    const { ports, events } = fixture();
    vi.mocked(ports.start).mockResolvedValue({ needAuth: true, verificationUri: "https://example.invalid/auth", deviceCode: null, userCode: "user", expiresAt: null, message: "" });
    await expect(runJimengCanvasLogin("dreamina-canvas", false, events, ports)).rejects.toThrow("jimengCanvasLogin.invalidChallenge");
    expect(events.openPage).not.toHaveBeenCalled();
  });

  it("only uses force when the user explicitly switches accounts", async () => {
    const { command, ports, events } = fixture();
    await runJimengCanvasLogin("dreamina-canvas", true, events, ports);
    expect(ports.start).toHaveBeenCalledExactlyOnceWith(command, { force: true });
  });
});
