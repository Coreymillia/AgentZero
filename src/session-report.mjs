import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export default function (pi) {
  const report = process.env.AGENTZERO_SESSION_REPORT;
  if (!report) return;

  const writeSession = (_event, ctx) => {
    const session = ctx.sessionManager.getSessionFile();
    const pending = `${report}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(report), { recursive: true, mode: 0o700 });
      writeFileSync(pending, JSON.stringify({ cwd: ctx.cwd, session }), { mode: 0o600 });
      renameSync(pending, report);
    } catch {
      // Reporting is best effort; Pi should continue even if it fails.
    }
  };

  pi.on("session_start", writeSession);
  pi.on("session_shutdown", writeSession);
}
