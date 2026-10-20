import { execSync } from "node:child_process";

const PORT = Number(process.env.SOLIDRAW_E2E_PORT ?? 5173);

/** Release the dev-server port after a run so the next back-to-back CLI invocation can bind cleanly. */
export default async function globalTeardown() {
  await new Promise((r) => setTimeout(r, 300));
  try {
    const pids = execSync(`lsof -ti:${PORT} -sTCP:LISTEN 2>/dev/null`, { encoding: "utf8" }).trim();
    if (!pids) return;
    for (const pid of pids.split(/\s+/)) {
      try {
        execSync(`kill -TERM ${pid}`, { stdio: "ignore" });
      } catch {
        /* already gone */
      }
    }
  } catch {
    /* port free */
  }
}
