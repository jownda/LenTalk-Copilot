import {
  checkJimengCanvasCliLogin,
  ensureJimengCanvasCli,
  queryJimengCanvasCliStatus,
  startJimengCanvasCliLogin,
  type JimengCanvasCliLoginStart,
  type JimengCanvasCliStatus,
} from "@/commands/jimengCanvasCli";

const AUTH_BUDGET_MS = 5 * 60 * 1000;

export interface JimengCanvasLoginEvents {
  isCurrent: () => boolean;
  onPrepared: (executable: string) => void;
  onChallenge: (challenge: JimengCanvasCliLoginStart) => void;
  onWaiting: (elapsedSeconds: number) => void;
  openPage: (uri: string) => Promise<void>;
}

export const jimengCanvasLoginPorts = {
  ensure: ensureJimengCanvasCli,
  start: startJimengCanvasCliLogin,
  wait: checkJimengCanvasCliLogin,
  status: queryJimengCanvasCliStatus,
  now: () => Date.now(),
};

/** 安装、授权、凭据交换、落盘复检始终使用同一个已解析的绝对路径。 */
export async function runJimengCanvasLogin(
  executable: string,
  force: boolean,
  events: JimengCanvasLoginEvents,
  ports = jimengCanvasLoginPorts,
): Promise<JimengCanvasCliStatus | null> {
  const prepared = await ports.ensure(executable);
  if (!events.isCurrent()) return null;
  events.onPrepared(prepared.executable);
  const challenge = await ports.start(prepared.executable, { force });
  if (!events.isCurrent()) return null;
  if (challenge.needAuth) {
    if (!challenge.verificationUri || !challenge.deviceCode) throw new Error("jimengCanvasLogin.invalidChallenge");
    events.onChallenge(challenge);
    await events.openPage(challenge.verificationUri);
    if (!events.isCurrent()) return null;
    const started = ports.now();
    const deadline = started + AUTH_BUDGET_MS;
    let completed = false;
    while (events.isCurrent()) {
      const remaining = deadline - ports.now();
      if (remaining <= 0) break;
      events.onWaiting(Math.floor((ports.now() - started) / 1000));
      const result = await ports.wait(prepared.executable, challenge.deviceCode, Math.max(1, Math.floor(remaining / 1000)));
      if (!events.isCurrent()) return null;
      if (result.success) { completed = true; break; }
    }
    if (!events.isCurrent()) return null;
    if (!completed) throw new Error("jimengCanvasLogin.timeout");
  }
  const verified = await ports.status(prepared.executable);
  if (!events.isCurrent()) return null;
  if (!verified.found || !verified.loggedIn) {
    throw new Error("jimengCanvasLogin.notPersisted");
  }
  return verified;
}
