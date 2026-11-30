import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ALLOWED_HOSTNAME,
  assertLocalhostHostname,
  createServer,
  DEFAULT_PORT,
} from "./index.ts";

export type CliOptions = {
  port: number;
  noOpen: boolean;
  browser: boolean;
  cameraSafe: boolean;
  blur?: string;
  noDock: boolean;
  pin: boolean;
  rebuild: boolean;
  help: boolean;
};

export function formatUsage(): string {
  return [
    "Usage: traceCompanion [options]",
    "",
    "Start or reuse the local traceCompanion server on 127.0.0.1 and open the native macOS glass companion.",
    "",
    "Options:",
    `  --port <N>      Port to bind on ${ALLOWED_HOSTNAME} (default: ${DEFAULT_PORT}, or PORT env var)`,
    "  --camera-safe   Enable Camera Safe masking on launch",
    "  --blur <csv>    Comma-separated extra terms to mask in Camera Safe mode",
    "  --browser       Open in the default web browser",
    "  --no-open       Start the server without launching the app or browser",
    "  --no-dock       Launch the native glass app without docking beside WezTerm",
    "  --pin           Launch the native glass app pinned always on top",
    "  --rebuild       Rebuild dist/ UI bundle (and native app when launching it)",
    "  -h, --help      Show this help message and exit",
  ].join("\n");
}

export function parseCliArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): CliOptions {
  let portRaw = env.PORT;
  let noOpen = false;
  let browser = false;
  let cameraSafe = false;
  let blur: string | undefined;
  let noDock = false;
  let pin = false;
  let rebuild = false;
  let help = false;

  if (env.HOST) {
    assertLocalhostHostname(env.HOST);
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--no-open") {
      noOpen = true;
    } else if (arg === "--browser") {
      browser = true;
    } else if (arg === "--camera-safe") {
      cameraSafe = true;
    } else if (arg === "--no-dock") {
      noDock = true;
    } else if (arg === "--pin") {
      pin = true;
    } else if (arg === "--rebuild") {
      rebuild = true;
    } else if (arg === "--blur") {
      if (i + 1 >= argv.length) {
        throw new Error("Missing value for --blur");
      }
      blur = argv[++i]!.trim();
    } else if (arg.startsWith("--blur=")) {
      blur = arg.slice("--blur=".length).trim();
    } else if (arg === "--port") {
      if (i + 1 >= argv.length) {
        throw new Error("Missing value for --port");
      }
      portRaw = argv[++i];
    } else if (arg.startsWith("--port=")) {
      portRaw = arg.slice("--port=".length);
    } else if (arg === "--host") {
      if (i + 1 >= argv.length) {
        throw new Error("Missing value for --host");
      }
      assertLocalhostHostname(argv[++i]);
    } else if (arg.startsWith("--host=")) {
      assertLocalhostHostname(arg.slice("--host=".length));
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  let port = DEFAULT_PORT;
  if (portRaw !== undefined && portRaw !== "") {
    const parsed = Number.parseInt(portRaw, 10);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 65535) {
      throw new Error(
        `Invalid port "${portRaw}". Expected an integer between 1 and 65535.`,
      );
    }
    port = parsed;
  }

  const normalizedBlur = blur && blur.length > 0 ? blur : undefined;
  return {
    port,
    noOpen,
    browser,
    cameraSafe,
    ...(normalizedBlur ? { blur: normalizedBlur } : {}),
    noDock,
    pin,
    rebuild,
    help,
  };
}

export function buildBrowserUrl(opts: Pick<CliOptions, "port" | "cameraSafe" | "blur">): string {
  const base = `http://${ALLOWED_HOSTNAME}:${opts.port}/`;
  const params = new URLSearchParams();
  if (opts.cameraSafe) {
    params.set("cameraSafe", "1");
  }
  if (opts.blur) {
    params.set("blur", opts.blur);
  }
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

export function buildNativeAppArgs(opts: CliOptions): string[] {
  const args = ["--port", String(opts.port)];
  if (opts.cameraSafe) {
    args.push("--camera-safe");
  }
  if (opts.blur) {
    args.push("--blur", opts.blur);
  }
  if (opts.noDock) {
    args.push("--no-dock");
  }
  if (opts.pin) {
    args.push("--pin");
  }
  return args;
}

function isDistComplete(distDir: string): boolean {
  return (
    existsSync(join(distDir, "index.html")) &&
    existsSync(join(distDir, "main.js")) &&
    existsSync(join(distDir, "styles.css"))
  );
}

function isNativeAppComplete(distDir: string): boolean {
  return existsSync(
    join(distDir, "TraceCompanion.app", "Contents", "MacOS", "TraceCompanion"),
  );
}

function buildUi(repoRoot: string): void {
  const proc = Bun.spawnSync([process.execPath, "run", "build:ui"], {
    cwd: repoRoot,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`UI build failed with exit code ${proc.exitCode}`);
  }
}

function buildNativeApp(repoRoot: string): void {
  const scriptPath = join(repoRoot, "macos", "buildApp.sh");
  if (!existsSync(scriptPath)) {
    throw new Error(`Native app build script not found at ${scriptPath}`);
  }
  const proc = Bun.spawnSync(["bash", scriptPath], {
    cwd: repoRoot,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`Native app build failed with exit code ${proc.exitCode}`);
  }
}

async function isServerHealthy(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/api/health`, {
      signal: AbortSignal.timeout(600),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { ok?: boolean };
    return data.ok === true;
  } catch {
    return false;
  }
}

function openBrowser(url: string): void {
  const cmd =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "linux"
        ? ["xdg-open", url]
        : null;
  if (!cmd) return;
  try {
    const child = Bun.spawn(cmd, {
      stdout: "ignore",
      stderr: "ignore",
    });
    child.unref();
  } catch {
    // Browser open failure should never crash the server
  }
}

function launchNativeApp(repoRoot: string, distDir: string, opts: CliOptions): void {
  if (process.platform !== "darwin") {
    openBrowser(buildBrowserUrl(opts));
    return;
  }

  if (opts.rebuild || !isNativeAppComplete(distDir)) {
    console.log("Building native macOS app in dist/TraceCompanion.app...");
    buildNativeApp(repoRoot);
  }

  const appPath = join(distDir, "TraceCompanion.app");
  const appArgs = buildNativeAppArgs(opts);
  const child = Bun.spawn(["open", appPath, "--args", ...appArgs], {
    stdout: "ignore",
    stderr: "inherit",
  });
  child.unref();
}

function openClient(repoRoot: string, distDir: string, opts: CliOptions): void {
  if (opts.noOpen) return;
  if (opts.browser) {
    openBrowser(buildBrowserUrl(opts));
  } else {
    launchNativeApp(repoRoot, distDir, opts);
  }
}

async function main(): Promise<void> {
  let opts: CliOptions;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error("");
    console.error(formatUsage());
    process.exit(1);
  }

  if (opts.help) {
    console.log(formatUsage());
    process.exit(0);
  }

  const repoRoot = resolve(import.meta.dir, "..", "..");
  const distDir = join(repoRoot, "dist");

  if (opts.rebuild || !isDistComplete(distDir)) {
    console.log("Building UI bundle in dist/...");
    buildUi(repoRoot);
  }

  const baseUrl = `http://${ALLOWED_HOSTNAME}:${opts.port}`;
  const targetUrl = buildBrowserUrl(opts);

  if (await isServerHealthy(baseUrl)) {
    console.log(`traceCompanion is already running at ${targetUrl}`);
    openClient(repoRoot, distDir, opts);
    process.exit(0);
  }

  const server = createServer({ port: opts.port, distDir });
  console.log(`traceCompanion listening at ${targetUrl} (pid ${process.pid})`);

  openClient(repoRoot, distDir, opts);

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    server.stop(true);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (import.meta.main) {
  void main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
