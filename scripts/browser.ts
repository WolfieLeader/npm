// Runs cipher-kit/web-api and compress-kit inside real headless Chrome/Chromium: `pnpm browser`.
// Needs `pnpm build` first. Bundles with `platform: "browser"` and no `external` so any `node:*` import fails the build.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const TIMEOUT_MS = 30_000;
const CHROME_PATHS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
] as const;
const CHROME_NAMES = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"] as const;

const HTML = `<!doctype html>
<meta charset="utf-8" />
<script>
const postError = (message) => {
  fetch("/result", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ok: false, lines: ["✖ " + message] }),
  }).catch(() => {});
};
window.addEventListener("error", (event) => postError(String(event.error ?? event.message)));
window.addEventListener("unhandledrejection", (event) => postError(String(event.reason)));
</script>
<script type="module" src="/bundle.js"></script>
`;

interface CheckReport {
  ok: boolean;
  lines: string[];
}

function isCheckReport(value: unknown): value is CheckReport {
  if (typeof value !== "object" || value === null || !("ok" in value) || !("lines" in value)) return false;
  return (
    typeof value.ok === "boolean" && Array.isArray(value.lines) && value.lines.every((line) => typeof line === "string")
  );
}

function isCiEnv(): boolean {
  const ci = process.env["CI"];
  return ci !== undefined && ci !== "" && ci !== "false" && ci !== "0";
}

function findInPath(names: readonly string[]): string | undefined {
  const pathEnv = process.env["PATH"] ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir.length === 0) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

function findChrome(): string | undefined {
  const configured = process.env["CHROME_BIN"];
  if (configured !== undefined && configured.length > 0) {
    if (existsSync(configured)) return configured;
    throw new Error(`CHROME_BIN does not exist: ${configured}`);
  }
  const direct = CHROME_PATHS.find((candidate) => existsSync(candidate));
  return direct ?? findInPath(CHROME_NAMES);
}

async function buildBundle(): Promise<string> {
  const result = await build({
    entryPoints: ["scripts/browser/entry.mjs"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    conditions: ["browser"],
    // Resolves `cipher-kit` and `compress-kit` to their workspace directories, so the built `dist` is tested.
    // Intentionally no `external`: proves zero `node:*` imports (Browser and Convex default V8 functions).
    nodePaths: [fileURLToPath(new URL("../packages", import.meta.url))],
    logLevel: "error",
  });
  const file = result.outputFiles[0];
  if (file === undefined) throw new Error("esbuild produced no browser bundle");
  return file.text;
}

function handleResult(
  req: IncomingMessage,
  res: ServerResponse,
  onReport: (report: CheckReport) => void,
  onError: (error: Error) => void,
): void {
  const chunks: Uint8Array[] = [];
  req.on("data", (chunk: Uint8Array | string) => {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  });
  req.on("error", (error) => {
    res.writeHead(400).end("Request error");
    onError(error);
  });
  req.on("end", () => {
    try {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (isCheckReport(parsed)) {
        res.writeHead(204).end();
        onReport(parsed);
      } else {
        res.writeHead(400).end("Invalid report payload");
        onError(new Error("Browser posted an invalid report payload"));
      }
    } catch (error) {
      res.writeHead(400).end("Invalid JSON");
      onError(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

async function startHarnessServer(bundleJs: string): Promise<{
  server: Server;
  url: string;
  waitForReport: Promise<CheckReport>;
}> {
  let resolveReport: ((report: CheckReport) => void) | undefined;
  let rejectReport: ((error: Error) => void) | undefined;
  const waitForReport = new Promise<CheckReport>((resolve, reject) => {
    resolveReport = resolve;
    rejectReport = reject;
  });
  if (resolveReport === undefined || rejectReport === undefined) {
    throw new Error("Promise executor did not run synchronously");
  }
  const onReport = resolveReport;
  const onError = rejectReport;
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(HTML);
      return;
    }
    if (req.method === "GET" && req.url === "/bundle.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(bundleJs);
      return;
    }
    if (req.method === "POST" && req.url === "/result") {
      handleResult(req, res, onReport, onError);
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Failed to bind local harness server");
  return { server, url: `http://127.0.0.1:${address.port}/`, waitForReport };
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  child.kill("SIGTERM");
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const forced = new Promise<void>((resolve) => {
    killTimer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 2000);
    killTimer.unref();
  });
  await Promise.race([exited, forced]);
  clearTimeout(killTimer);
}

async function runInChrome(chromeBin: string, url: string, waitForReport: Promise<CheckReport>): Promise<CheckReport> {
  const profileDir = mkdtempSync(path.join(tmpdir(), "browser-check-"));
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    "--metrics-recording-only",
    "--mute-audio",
    `--user-data-dir=${profileDir}`,
    ...(process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : []),
    url,
  ];
  const child = spawn(chromeBin, args, { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-4000);
  });

  const earlyExit = new Promise<never>((_resolve, reject) => {
    child.once("error", (error) => reject(error));
    child.once("exit", (code, signal) => {
      const detail = stderr.trim();
      const tail = detail.length > 0 ? `\n${detail}` : "";
      reject(new Error(`Browser exited before reporting (code=${String(code)}, signal=${String(signal)})${tail}`));
    });
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Browser checks timed out after ${TIMEOUT_MS}ms`)), TIMEOUT_MS);
  });

  try {
    return await Promise.race([waitForReport, earlyExit, timedOut]);
  } finally {
    clearTimeout(timer);
    await stopChild(child);
    rmSync(profileDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const bundleJs = await buildBundle();
  const chromeBin = findChrome();
  if (chromeBin === undefined) {
    const allowMissing = process.argv.includes("--allow-missing") && !isCiEnv();
    if (allowMissing) {
      console.warn("\n⚠ No Chrome/Chromium binary found, so only CI runs browser checks (bundle verified).");
      return;
    }
    throw new Error("No Chrome/Chromium binary found. Install Chrome/Chromium or set CHROME_BIN.");
  }

  const { server, url, waitForReport } = await startHarnessServer(bundleJs);
  try {
    const report = await runInChrome(chromeBin, url, waitForReport);
    console.log(report.lines.join("\n"));
    if (report.ok) {
      console.log("\n✔ Browser checks passed");
    } else {
      console.error("\n✖ Browser checks failed");
      process.exitCode = 1;
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}

await main();
