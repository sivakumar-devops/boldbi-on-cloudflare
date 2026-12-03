import { Container } from "@cloudflare/containers";
import { WorkerEntrypoint } from "cloudflare:workers";

// Required for outbound interception (outboundByHost): the platform routes intercepted calls through it.
export { ContainerProxy } from "@cloudflare/containers";

export interface MultiEnv {
  ID_WEB_CONTAINER: DurableObjectNamespace<IdWebContainer>;
  ID_API_CONTAINER: DurableObjectNamespace<IdApiContainer>;
  ID_UMS_CONTAINER: DurableObjectNamespace<IdUmsContainer>;
  BI_WEB_CONTAINER: DurableObjectNamespace<BiWebContainer>;
  BI_API_CONTAINER: DurableObjectNamespace<BiApiContainer>;
  BI_JOBS_CONTAINER: DurableObjectNamespace<BiJobsContainer>;
  BI_DESIGNER_CONTAINER: DurableObjectNamespace<BiDesignerContainer>;
  BI_ETL_CONTAINER: DurableObjectNamespace<BiEtlContainer>;
  BOLD_AI_CONTAINER: DurableObjectNamespace<BoldAiContainer>;
  BOLD_MCP_CONTAINER: DurableObjectNamespace<BoldMcpContainer>;

  // Optional overrides / secrets
  SERVICE_COMMUNICATION?: string; // "internal" (default) | "public_url"
  INTERNAL_SERVICE_KEYS?: string; // optional: limit internal mode to these keys (troubleshooting)
  APP_BASE_URL?: string;
  DO_LOCATION_HINT?: string; // Durable Object location hint: enam (default) | apac | apac-ne | enam | ... | none
  DO_NAME_SUFFIX?: string; // optional, e.g. "v2": new Durable Object names, so new objects get created (and hinted)
  ADMIN_TOKEN?: string; // enables POST /_internal/restart and /_internal/diag/*
  STATIC_CACHE?: string; // "true" serves allow-listed static assets through the cached StaticAssets entrypoint (Workers Caching)
  STATIC_CACHE_UNVERSIONED_TTL?: string; // seconds for static files without a version in the URL (default 3600, 0 = do not cache)
  EXEC_ENABLED?: string; // "true" enables POST /_internal/diag/exec (run a shell command inside containers). Leave unset when not needed.
  READINESS_PROBE_SERVICES?: string; // opt-in HTTP readiness probe after the TCP port opens: comma-separated hosts (e.g. "bi-designer") or "all". Default: off.
  DIAG_ENABLED?: string; // "true" records timing for internal calls (Server-Timing header + structured console.log)

  // Shared file storage (AWS S3, vendor "storage type 3")
  BOLD_SERVICES_AMAZON_BUCKET_NAME?: string;
  BOLD_SERVICES_AMAZON_ROOTFOLDER_NAME?: string;
  BOLD_SERVICES_AWS_REGION?: string;
  BOLD_SERVICES_AWS_ACCESS_KEY_ID?: string;
  BOLD_SERVICES_AWS_SECRET_ACCESS_KEY?: string;

  // Shared file storage (Cloudflare R2, vendor "storage type 5"). Used instead of S3 when the bucket name is set.
  BOLD_SERVICES_CLOUDFLARE_R2_BUCKET_NAME?: string;
  BOLD_SERVICES_CLOUDFLARE_R2_ACCESS_KEY_ID?: string;
  BOLD_SERVICES_CLOUDFLARE_R2_SECRET_ACCESS_KEY?: string;
  BOLD_SERVICES_CLOUDFLARE_R2_ENDPOINT_URL?: string;
  BOLD_SERVICES_CLOUDFLARE_R2_ROOT_FOLDER_NAME?: string;
}

const S3_KEYS = [
  "BOLD_SERVICES_AMAZON_BUCKET_NAME",
  "BOLD_SERVICES_AMAZON_ROOTFOLDER_NAME",
  "BOLD_SERVICES_AWS_REGION",
  "BOLD_SERVICES_AWS_ACCESS_KEY_ID",
  "BOLD_SERVICES_AWS_SECRET_ACCESS_KEY",
] as const;

const R2_KEYS = [
  "BOLD_SERVICES_CLOUDFLARE_R2_BUCKET_NAME",
  "BOLD_SERVICES_CLOUDFLARE_R2_ACCESS_KEY_ID",
  "BOLD_SERVICES_CLOUDFLARE_R2_SECRET_ACCESS_KEY",
  "BOLD_SERVICES_CLOUDFLARE_R2_ENDPOINT_URL",
  "BOLD_SERVICES_CLOUDFLARE_R2_ROOT_FOLDER_NAME",
] as const;

// Every service gets the storage settings (R2 if configured, otherwise S3). Database settings are entered manually on the UMS startup page.
export function buildContainerEnv(requestUrl: string, env: MultiEnv): Record<string, string> {
  const url = new URL(requestUrl);
  const vars: Record<string, string> = {
    APP_BASE_URL: env.APP_BASE_URL || `${url.protocol}//${url.host}`,
    BOLD_SERVICES_PV_USED: "false",
    BOLD_SERVICES_HOSTING_ENVIRONMENT: "docker",
    // The entrypoint only writes local_service_url.json for a recognised DEPLOY_MODE (vendor compose value).
    DEPLOY_MODE: "docker_multi_container",
    INSTALL_OPTIONAL_LIBS: "mongodb,mysql,influxdb,snowflake,oracle,clickhouse,google",
    BOLD_SERVICES_CONSOLE_LOG_ENABLED: "true",
  };

  if (env.BOLD_SERVICES_CLOUDFLARE_R2_BUCKET_NAME) {
    vars.BOLD_SERVICES_STORAGETYPE = "5";
    for (const k of R2_KEYS) if (env[k]) vars[k] = env[k]!;
  } else if (env.BOLD_SERVICES_AMAZON_BUCKET_NAME) {
    vars.BOLD_SERVICES_STORAGETYPE = "3";
    for (const k of S3_KEYS) if (env[k]) vars[k] = env[k]!;
  }

  return vars;
}

function secureApplicationResponse(response: Response, publicUrl: URL): Response {
  if (publicUrl.protocol !== "https:" || response.status === 101) return response;
  const html = /\btext\/html\b/i.test(response.headers.get("Content-Type") ?? "");
  let upgradedLocation: string | undefined;
  const location = response.headers.get("Location");
  if (location) {
    try {
      const target = new URL(location, publicUrl);
      if (target.protocol === "http:" && target.host === publicUrl.host) {
        target.protocol = "https:";
        upgradedLocation = target.href;
      }
    } catch { /* Preserve unparseable locations */ }
  }
  if (!html && !upgradedLocation) return response;

  const secured = new Response(response.body, response);
  if (html && !secured.headers.get("Content-Security-Policy")?.includes("upgrade-insecure-requests")) {
    secured.headers.append("Content-Security-Policy", "upgrade-insecure-requests");
  }
  if (upgradedLocation) secured.headers.set("Location", upgradedLocation);
  return secured;
}

// The stock port check sends an HTTP request. Bold BI answers each one by resolving a tenant through
// the IdP and S3 (several seconds), so the 5s probes time out and pile up and the container never
// reports ready. A TCP connect is enough: Kestrel only listens once the app is up.
class BoldContainer extends Container<MultiEnv> {
  override async waitForPort(waitOptions: Parameters<Container["waitForPort"]>[0]): Promise<number> {
    const tcpPort = this.ctx.container!.getTcpPort(waitOptions.portToCheck);
    const interval = waitOptions.waitInterval ?? 300;
    const tries = waitOptions.retries ?? Math.ceil(30_000 / interval);
    for (let i = 0; i < tries; i++) {
      try {
        const socket = tcpPort.connect(`ping:${waitOptions.portToCheck}`);
        await socket.opened;
        await socket.close();
        return i;
      } catch (e) {
        if (!this.ctx.container?.running || i === tries - 1) throw e;
        await new Promise((resolve) => setTimeout(resolve, interval));
      }
    }
    return tries;
  }
}

// local_service_url.json: where each Bold service reaches the others.
//
// The vendor entrypoint (DEPLOY_MODE=docker_multi_container) writes Docker hostnames, which do not exist on
// Cloudflare, so we write the file first (the vendor script keeps an existing file that has no localhost/port
// and contains the Mcp/ReportsAi/ReportsMcp nodes). In the vendor's own Docker, ECS and Kubernetes modes EVERY key
// holds an address that only containers can reach (e.g. http://id-web-service:6000), so this file is
// backend-only; browser URLs come from APP_BASE_URL and the tenant domain. All keys can therefore be internal.
//
//   public:   the Worker's public URL + path (the Worker routes it) - used by SERVICE_COMMUNICATION=public_url
//   internal: http://<service-host><path> - the container's outbound call to <service-host> is intercepted
//             (outboundByHost, see OUTBOUND_HOSTS) and delivered straight to the target Durable Object.
//             Hosts and paths mirror the vendor's docker_multi_container block (the ETL prefix is not used
//             internally because the vendor nginx strips /etlservice).
export const SERVICE_URLS: Record<string, { publicPath: string; internal: string }> = {
  Idp: { publicPath: "", internal: "http://id-web" },
  IdpApi: { publicPath: "/api", internal: "http://id-api/api" },
  Ums: { publicPath: "/ums", internal: "http://id-ums/ums" },
  Bi: { publicPath: "/bi", internal: "http://bi-web/bi" },
  BiApi: { publicPath: "/bi/api", internal: "http://bi-api/bi/api" },
  BiJob: { publicPath: "/bi/jobs", internal: "http://bi-jobs/bi/jobs" },
  BiDesigner: { publicPath: "/bi/designer", internal: "http://bi-designer/bi/designer" },
  BiDesignerHelper: { publicPath: "/bi/designer/helper", internal: "http://bi-designer/bi/designer/helper" },
  Etl: { publicPath: "/etlservice", internal: "http://bi-etl" },
  EtlBlazor: { publicPath: "/etlservice/framework/blazor.server.js", internal: "http://bi-etl/framework/blazor.server.js" },
  Ai: { publicPath: "/aiservice", internal: "http://bold-ai/aiservice" },
  Mcp: { publicPath: "/mcp", internal: "http://bold-mcp/mcp" },
  // Bold Reports services are not part of this deployment (no containers); names follow the vendor block.
  Reports: { publicPath: "/reporting", internal: "http://reports-web/reporting" },
  ReportsApi: { publicPath: "/reporting/api", internal: "http://reports-api/reporting/api" },
  ReportsJob: { publicPath: "/reporting/jobs", internal: "http://reports-jobs/reporting/jobs" },
  ReportsService: { publicPath: "/reporting/reportservice", internal: "http://reports-reportservice/reporting/reportservice" },
  ReportsViewer: { publicPath: "/reporting/viewer", internal: "http://reports-viewer/reporting/viewer" },
  ReportsAi: { publicPath: "/reportsai", internal: "http://reports-ai/reportsai" },
  ReportsMcp: { publicPath: "/reportsmcp", internal: "http://reports-mcp/reportsmcp" },
};

export type CommunicationMode = "internal" | "public_url";

export function communicationMode(env: Pick<MultiEnv, "SERVICE_COMMUNICATION">): CommunicationMode {
  return (env.SERVICE_COMMUNICATION ?? "").trim().toLowerCase() === "public_url" ? "public_url" : "internal";
}

// Keys that use internal URLs. Default (internal mode): all of them. INTERNAL_SERVICE_KEYS (optional, comma
// separated) restricts internal mode to the listed keys for troubleshooting; the others stay public.
export function internalKeysFor(env: Pick<MultiEnv, "SERVICE_COMMUNICATION" | "INTERNAL_SERVICE_KEYS">): string[] {
  if (communicationMode(env) === "public_url") return [];
  const all = Object.keys(SERVICE_URLS);
  if (!env.INTERNAL_SERVICE_KEYS?.trim()) return all;
  const wanted = env.INTERNAL_SERVICE_KEYS.split(",").map((k) => k.trim());
  return all.filter((k) => wanted.includes(k));
}

export function buildServiceUrls(baseUrl: string, internalKeys: string[]): Record<string, string> {
  const base = baseUrl.replace(/\/+$/, "");
  return Object.fromEntries(
    Object.entries(SERVICE_URLS).map(([k, v]) => [k, internalKeys.includes(k) ? v.internal : `${base}${v.publicPath}`]),
  );
}

// The entrypoint override: writes the URL file from APP_BASE_URL (set per request), then runs the vendor script.
export function buildServiceEntrypoint(internalKeys: string[]): string[] {
  const json = JSON.stringify(
    Object.fromEntries(
      Object.entries(SERVICE_URLS).map(([k, v]) => [k, internalKeys.includes(k) ? v.internal : `\u0024base${v.publicPath}`]),
    ),
  ).replace(/\\u0024/g, "$");
  return [
    "bash",
    "-c",
    `set -eu; base="\${APP_BASE_URL%/}"; dir=/application/app_data/configuration; mkdir -p "$dir"; chmod 777 "$dir"; ` +
      `printf '%s' "${json.replace(/"/g, '\\"')}" > "$dir/local_service_url.json"; exec bash entrypoint.sh`,
  ];
}

// TEMPORARY diagnostic: health-check paths per internal host, used by /_internal/ping-internal.
const INTERNAL_HEALTH_PATHS: Record<string, string> = {
  "id-web": "/health-check", "id-api": "/api/health-check", "id-ums": "/ums/health-check",
  "bi-web": "/bi/health-check", "bi-api": "/bi/api/health-check", "bi-jobs": "/bi/jobs/health-check",
  "bi-designer": "/bi/designer/health-check", "bi-etl": "/health-check", "bold-ai": "/health-check", "bold-mcp": "/health-check",
};

const CLASS_HOSTS: Record<string, string> = {
  IdWebContainer: "id-web", IdApiContainer: "id-api", IdUmsContainer: "id-ums", BiWebContainer: "bi-web", BiApiContainer: "bi-api",
  BiJobsContainer: "bi-jobs", BiDesignerContainer: "bi-designer", BiEtlContainer: "bi-etl", BoldAiContainer: "bold-ai", BoldMcpContainer: "bold-mcp",
};

export function readinessProbeEnabled(env: Pick<MultiEnv, "READINESS_PROBE_SERVICES">, host: string | undefined): boolean {
  const list = (env.READINESS_PROBE_SERVICES ?? "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
  return !!host && (list.includes("all") || list.includes(host));
}

// Ready = the app answers HTTP with anything below 500 (a 404 still proves the app is serving).
// Bounded: after timeoutMs we continue anyway and log, so a wrong health path can never block a service.
export async function waitForHttpReady(probe: () => Promise<number>, timeoutMs = 90_000, intervalMs = 1_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if ((await probe()) < 500) return true;
    } catch { /* not accepting HTTP yet */ }
    if (Date.now() + intervalMs >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export const MAX_BODY_BYTES = 200 * 1024 * 1024;

abstract class BoldServiceContainer extends BoldContainer {
  defaultPort = 80;
  protected servicePort = 80;
  sleepAfter = "6h";
  enableInternet = true;

  // TEMPORARY diagnostic: runs inside this container and calls http://<host><health path> so the call goes
  // through the outbound interception. Uses curl when present, otherwise bash /dev/tcp.
  async pingInternal(host: string): Promise<{ host: string; ok: boolean; status?: string; ms?: number; error?: string }> {
    const path = INTERNAL_HEALTH_PATHS[host];
    if (!path) return { host, ok: false, error: "unknown host" };
    if (!this.ctx.container?.running) return { host, ok: false, error: "caller container is not running" };
    const script =
      `url="http://${host}${path}"; s=$(date +%s%N); ` +
      `if command -v curl >/dev/null 2>&1; then code=$(curl -s -o /dev/null -m 60 -w '%{http_code}' "$url") || code=curl-failed; ` +
      `else exec 3<>/dev/tcp/${host}/80 && printf 'GET ${path} HTTP/1.0\\r\\nHost: ${host}\\r\\n\\r\\n' >&3 && read -r -t 60 line <&3 && code=$(echo "$line" | cut -d' ' -f2) || code=tcp-failed; fi; ` +
      `e=$(date +%s%N); echo "$code $(( (e - s) / 1000000 ))"`;
    try {
      const proc = await this.ctx.container.exec(["bash", "-c", script]);
      const out = await proc.output();
      const [status, ms] = new TextDecoder().decode(out.stdout).trim().split(" ");
      const ok = /^[23]\d\d$/.test(status ?? "");
      return { host, ok, status, ms: Number(ms), error: ok ? undefined : new TextDecoder().decode(out.stderr).slice(0, 200) || undefined };
    } catch (e) {
      return { host, ok: false, error: String(e) };
    }
  }

  // DIAGNOSTIC (admin only): where this Durable Object itself runs. A subrequest made from a Durable Object leaves from
  // the data center that hosts it, so Cloudflare's trace endpoint reports the DO's own colo (the container's colo is separate).
  async doColo(): Promise<string> {
    try {
      const r = await fetch("https://www.cloudflare.com/cdn-cgi/trace");
      const t = await r.text();
      return (t.match(/^colo=(.*)$/m)?.[1] ?? "unknown") + " loc=" + (t.match(/^loc=(.*)$/m)?.[1] ?? "?");
    } catch (e) {
      return "error: " + String(e);
    }
  }

  // DIAGNOSTIC (admin only): run a script inside this container and return stdout/ms. Inputs are validated by callers.
  async diagExec(script: string): Promise<{ ok: boolean; out: string; err?: string }> {
    if (!this.ctx.container?.running) return { ok: false, out: "", err: "container is not running (not started yet)" };
    try {
      const proc = await this.ctx.container.exec(["bash", "-c", script]);
      const r = await proc.output();
      return { ok: true, out: new TextDecoder().decode(r.stdout).trim(), err: new TextDecoder().decode(r.stderr).slice(0, 300) || undefined };
    } catch (e) {
      return { ok: false, out: "", err: String(e) };
    }
  }

  async downloadApplicationLogs(): Promise<Response> {
    const container = this.ctx.container;
    if (!container?.running) return new Response("Container is not running.", { status: 503 });

    const process = await container.exec(["tar", "-czf", "-", "-C", "/application/app_data", "logs"]);
    const { exitCode, stdout } = await process.output();
    if (exitCode !== 0) return new Response("Could not archive the application logs.", { status: 502 });

    return new Response(new Uint8Array(stdout), {
      headers: {
        "Content-Type": "application/gzip",
        "Content-Disposition": 'attachment; filename="boldbi-application-logs.tar.gz"',
        "Cache-Control": "private, no-store",
      },
    });
  }

  // Stops the container so the next request starts a fresh one (re-writes local_service_url.json, re-reads env).
  async restartContainer(): Promise<boolean> {
    if (!this.ctx.container?.running) return false;
    await this.destroy();
    return true;
  }

  private starting?: Promise<void>;

  private async startAndProbe(request: Request): Promise<void> {
    // A start triggered by an internal call (http://id-api) must not bake that internal name into APP_BASE_URL.
    const internalCall = !new URL(request.url).hostname.includes(".");
    const baseUrl = internalCall && lastPublicBase ? lastPublicBase : request.url;
    await this.startAndWaitForPorts({
      ports: this.servicePort,
      startOptions: { envVars: buildContainerEnv(baseUrl, this.env), entrypoint: buildServiceEntrypoint(internalKeysFor(this.env)) },
      cancellationOptions: { portReadyTimeoutMS: 180_000 },
    });
    const host = CLASS_HOSTS[this.constructor.name];
    if (!readinessProbeEnabled(this.env, host)) return;
    const path = INTERNAL_HEALTH_PATHS[host!];
    const port = this.ctx.container!.getTcpPort(this.servicePort);
    const ready = await waitForHttpReady(async () => {
      const r = await port.fetch(`http://${host}${path}`, { signal: AbortSignal.timeout(10_000) });
      await r.body?.cancel();
      return r.status;
    });
    if (!ready) console.warn(JSON.stringify({ readiness: "timeout", host, path }));
  }

  override async fetch(request: Request): Promise<Response> {
    let startMs = 0;
    if (!this.ctx.container?.running || this.starting) {
      const t0 = Date.now();
      // Concurrent first requests share one start-up instead of each starting the container.
      this.starting ??= this.startAndProbe(request).finally(() => { this.starting = undefined; });
      await this.starting;
      startMs = Date.now() - t0;
    }
    const t1 = Date.now();
    const response = await super.fetch(request);
    return withTiming(response, `container-start;dur=${startMs}, container-app;dur=${Date.now() - t1}`);
  }
}

// Server-Timing lets us see where time goes: container-start (cold start), container-app (time until the
// app returned headers), worker-total (whole Worker), so hop overhead = worker-total - container-start - container-app.
function withTiming(response: Response, value: string): Response {
  if (response.status === 101) return response;
  const out = new Response(response.body, response);
  const prev = out.headers.get("Server-Timing");
  out.headers.set("Server-Timing", prev ? `${prev}, ${value}` : value);
  return out;
}

// Internal hostname -> container. Used for intercepted container-to-container calls.
let lastPublicBase = "";
const LOCATION_HINTS = ["wnam", "enam", "sam", "weur", "eeur", "apac", "apac-ne", "apac-se", "oc", "afr", "me"] as const;
type LocationHint = (typeof LOCATION_HINTS)[number];

// A hint only applies when a Durable Object is first created, and it is best effort (a region, not a city).
// Existing objects keep their location; a new DO_NAME_SUFFIX creates new objects that honour the hint.
export function locationHintFor(env: Pick<MultiEnv, "DO_LOCATION_HINT">): LocationHint | undefined {
  const v = (env.DO_LOCATION_HINT ?? "enam").trim().toLowerCase();
  if (v === "none" || v === "") return undefined;
  return (LOCATION_HINTS as readonly string[]).includes(v) ? (v as LocationHint) : "enam";
}

const SERVICE_BINDINGS: Record<string, keyof MultiEnv> = {
  "id-web": "ID_WEB_CONTAINER", "id-api": "ID_API_CONTAINER", "id-ums": "ID_UMS_CONTAINER",
  "bi-web": "BI_WEB_CONTAINER", "bi-api": "BI_API_CONTAINER", "bi-jobs": "BI_JOBS_CONTAINER",
  "bi-designer": "BI_DESIGNER_CONTAINER", "bi-etl": "BI_ETL_CONTAINER",
  "bold-ai": "BOLD_AI_CONTAINER", "bold-mcp": "BOLD_MCP_CONTAINER",
};

// The single place that resolves a service name to its Durable Object (and so its container).
export function serviceStub(env: MultiEnv, host: string): { fetch(r: Request): Promise<Response> } | undefined {
  const binding = SERVICE_BINDINGS[host];
  if (!binding) return undefined;
  const ns = env[binding] as unknown as DurableObjectNamespace;
  const suffix = (env.DO_NAME_SUFFIX ?? "").trim();
  const hint = locationHintFor(env);
  return ns.getByName(suffix ? `${host}-${suffix}` : host, hint ? { locationHint: hint } : undefined);
}

function internalTarget(env: MultiEnv, host: string): { fetch(r: Request): Promise<Response> } | undefined {
  return serviceStub(env, host);
}

// Samples kept per isolate (best effort: the outbound handler may run in a different isolate than the public
// fetch handler, so the structured console.log lines are the authoritative source for percentiles).
const internalStats = new Map<string, { totals: number[]; apps: number[]; errors: number }>();
const MAX_SAMPLES = 2000;

export function recordInternal(host: string, totalMs: number, appMs: number | undefined, error: boolean): void {
  const s = internalStats.get(host) ?? { totals: [], apps: [], errors: 0 };
  s.totals.push(totalMs);
  if (appMs !== undefined) s.apps.push(appMs);
  if (error) s.errors++;
  if (s.totals.length > MAX_SAMPLES) s.totals.shift();
  if (s.apps.length > MAX_SAMPLES) s.apps.shift();
  internalStats.set(host, s);
}

export function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function summarize(values: number[]) {
  const v = [...values].sort((a, b) => a - b);
  const avg = v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  return { n: v.length, avg: avg === null ? null : Math.round(avg), p50: percentile(v, 50), p95: percentile(v, 95), p99: percentile(v, 99) };
}

export function internalStatsReport() {
  return Object.fromEntries(
    [...internalStats].map(([host, s]) => [host, { total: summarize(s.totals), app: summarize(s.apps), errors: s.errors }]),
  );
}

function appDuration(serverTiming: string | null): number | undefined {
  const m = /container-app;dur=([\d.]+)/.exec(serverTiming ?? "");
  return m ? Number(m[1]) : undefined;
}

const PATH_ROUTES: [string, string][] = [
  ["/aiservice", "bold-ai"], ["/mcp", "bold-mcp"], ["/bi/api", "bi-api"], ["/bi/jobs", "bi-jobs"],
  ["/bi/designer", "bi-designer"], ["/bi", "bi-web"], ["/api", "id-api"], ["/ums", "id-ums"],
];

export function hostForPath(path: string): string | undefined {
  return PATH_ROUTES.find(([p]) => path === p || path.startsWith(p + "/"))?.[1];
}

export async function forwardInternal(request: Request, env: MultiEnv): Promise<Response> {
  const diag = env.DIAG_ENABLED === "true";
  const t0 = Date.now();
  const url = new URL(request.url);
  // In Kubernetes/nginx the Idp address is the ingress, so a service can call it with any service's path
  // (e.g. http://id-web/bi/jobs/health-check). Route such calls by path, like the public handler does.
  let targetHost = url.hostname;
  if (targetHost === "id-web") {
    const routed = hostForPath(url.pathname);
    if (routed && routed !== "id-web" && routed !== "bi-etl") targetHost = routed;
  }
  const target = internalTarget(env, targetHost);
  if (!target) return new Response(`Unknown internal service ${url.hostname}`, { status: 502 });
  // Same forwarding headers the public path sets, so the app resolves the tenant by the public host.
  const base = new URL(env.APP_BASE_URL || lastPublicBase || "https://localhost");
  const headers = new Headers(request.headers);
  headers.set("X-Forwarded-Proto", base.protocol.slice(0, -1));
  headers.set("X-Forwarded-Host", base.host);
  if (!diag) return target.fetch(new Request(request, { headers }));

  // Diagnostics only. Stages observable here: stub resolution, and the target fetch (DO RPC + container start + app).
  const tStub = Date.now();
  let response: Response;
  try {
    response = await target.fetch(new Request(request, { headers }));
  } catch (e) {
    recordInternal(url.hostname, Date.now() - t0, undefined, true);
    console.log(JSON.stringify({ diag: "internal", host: url.hostname, method: request.method, path: url.pathname, error: String(e), totalMs: Date.now() - t0 }));
    throw e;
  }
  const tDone = Date.now();
  const timing = response.headers.get("Server-Timing");
  const appMs = appDuration(timing);
  const totalMs = tDone - t0;
  recordInternal(url.hostname, totalMs, appMs, response.status >= 500);
  console.log(JSON.stringify({
    diag: "internal", host: url.hostname, method: request.method, path: url.pathname, status: response.status,
    totalMs, prepMs: tStub - t0, targetFetchMs: tDone - tStub, appMs,
    // targetFetchMs - appMs = DO RPC + container.fetch overhead (+ container start when cold)
    overheadMs: appMs === undefined ? undefined : tDone - tStub - appMs,
  }));
  if (response.status === 101) return response;
  const out = new Response(response.body, response);
  out.headers.append("Server-Timing", `internal-forward;dur=${totalMs}`);
  return out;
}

export class IdWebContainer extends BoldServiceContainer {}
export class IdApiContainer extends BoldServiceContainer {}
export class IdUmsContainer extends BoldServiceContainer {}
export class BiWebContainer extends BoldServiceContainer {}
export class BiApiContainer extends BoldServiceContainer {}
export class BiJobsContainer extends BoldServiceContainer {}
export class BiDesignerContainer extends BoldServiceContainer {}
export class BiEtlContainer extends BoldServiceContainer {}
export class BoldAiContainer extends BoldServiceContainer {
  override defaultPort = 8080; // the AI service listens on 8080 (vendor nginx: proxy_pass bold-ai:8080)
  protected override servicePort = 8080;
}
export class BoldMcpContainer extends BoldServiceContainer {}

export const OUTBOUND_HOSTS = ["id-web", "id-api", "id-ums", "bi-web", "bi-api", "bi-jobs", "bi-designer", "bi-etl", "bold-ai", "bold-mcp"];
for (const cls of [IdWebContainer, IdApiContainer, IdUmsContainer, BiWebContainer, BiApiContainer, BiJobsContainer, BiDesignerContainer, BiEtlContainer, BoldAiContainer, BoldMcpContainer]) {
  cls.outboundByHost = Object.fromEntries(
    OUTBOUND_HOSTS.map((h) => [h, (req: Request, env: unknown) => forwardInternal(req, env as MultiEnv)]),
  );
}

type DiagContainer = { diagExec(script: string): Promise<{ ok: boolean; out: string; err?: string }> };
const SAFE_HOST = /^[A-Za-z0-9.-]{1,253}$/;
const SAFE_PATH = /^\/[A-Za-z0-9._~\/-]{0,200}$/;
const SAFE_LOG_FILE = /^\/(application|var\/log|tmp)\/[A-Za-z0-9._\/-]{1,200}\.(log|txt)$/;

const EXEC_MAX_CMD = 4000;
const EXEC_MAX_OUT = 200_000;

// POST /_internal/diag/exec?from=bi-designer|all|id-web,bi-api&timeout=60   body = shell command (text/plain)
// Runs the command with bash inside the running container(s), like `docker exec`. Needs ADMIN_TOKEN and EXEC_ENABLED=true.
// Does not start stopped containers. Each call is logged (host + command) so use is auditable.
export async function handleExec(request: Request, url: URL, env: MultiEnv): Promise<Response> {
  if (env.EXEC_ENABLED !== "true") return Response.json({ error: "exec is disabled; set EXEC_ENABLED=true and redeploy the Worker" }, { status: 403 });
  if (request.method !== "POST") return Response.json({ error: "use POST with the command as the body" }, { status: 405 });
  const fromParam = url.searchParams.get("from") ?? "";
  const hosts = fromParam === "all" ? OUTBOUND_HOSTS : fromParam.split(",").filter(Boolean);
  if (!hosts.length || hosts.some((h) => !OUTBOUND_HOSTS.includes(h))) return Response.json({ error: "from must be all or a list of " + OUTBOUND_HOSTS.join(",") }, { status: 400 });
  const cmd = (await request.text()).trim();
  if (!cmd || cmd.length > EXEC_MAX_CMD) return Response.json({ error: `body must be a command of 1-${EXEC_MAX_CMD} characters` }, { status: 400 });
  const timeout = clampInt(url.searchParams.get("timeout"), 60, 1, 300);
  const quoted = `'${cmd.replace(/'/g, `'\\''`)}'`;
  const script = `timeout ${timeout} bash -c ${quoted} 2>&1; echo "[exit=$?]"`;
  console.log(JSON.stringify({ diag: "exec", hosts, command: cmd.slice(0, 500) }));
  const results = await Promise.all(hosts.map(async (h) => {
    const r = await (internalTarget(env, h) as unknown as DiagContainer).diagExec(script);
    return [h, r.ok ? { output: r.out.slice(-EXEC_MAX_OUT) } : { error: r.err }] as const;
  }));
  return Response.json(Object.fromEntries(results));
}

function clampInt(v: string | null, def: number, min: number, max: number): number {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}

// /_internal/diag/stats                       per-host internal forward stats (this isolate only)
// /_internal/diag/trace?host=all|id-web,...   container egress colo via cdn-cgi/trace (approximates container location)
// /_internal/diag/curl?from=bi-web&to=bi-api&path=/bi/api/health-check&n=20   timing breakdown per request, run inside "from"
// /_internal/diag/tcp?from=bi-api&host=<db-or-s3-host>&port=5432&n=10         TCP connect time from inside the container
// /_internal/diag/do-trace?host=all          colo of each Durable Object itself (separate from its container)
// /_internal/diag/logs?from=bi-designer                       list log files inside the container (newest first)
// /_internal/diag/logs?from=bi-designer&file=/application/x.log&lines=300&grep=ERROR   tail one file (optional filter)
// POST /_internal/diag/exec?from=all|bi-api,bi-web  body = shell command (needs EXEC_ENABLED=true)
// /_internal/diag/resources?host=all          load average, memory, CPU count, uptime inside each container
async function handleDiag(path: string, url: URL, env: MultiEnv, colo?: string): Promise<Response> {
  const hostsParam = url.searchParams.get("host") ?? "all";
  const hosts = hostsParam === "all" ? OUTBOUND_HOSTS : hostsParam.split(",").filter((h) => OUTBOUND_HOSTS.includes(h));
  const exec = (h: string, script: string) => (internalTarget(env, h) as unknown as DiagContainer).diagExec(script);

  if (path === "/_internal/diag/stats") return Response.json({ note: "samples are per isolate; use DIAG_ENABLED logs for full percentiles", hosts: internalStatsReport() });

  if (path === "/_internal/diag/trace") {
    const out: Record<string, unknown> = {};
    for (const h of hosts) {
      const r = await exec(h, "curl -s -m 10 https://www.cloudflare.com/cdn-cgi/trace | grep -E '^(colo|loc|ip|http)=' | tr '\\n' ' '");
      out[h] = r.ok ? r.out : r.err;
    }
    return Response.json({ worker: { colo: colo ?? null }, containers: out });
  }

  // Durable Object location, next to the container location from /diag/trace. They can differ.
  if (path === "/_internal/diag/do-trace") {
    const out: Record<string, unknown> = {};
    for (const h of hosts) out[h] = await (internalTarget(env, h) as unknown as { doColo(): Promise<string> }).doColo();
    return Response.json({ worker: { colo: colo ?? null }, durableObjects: out });
  }

  if (path === "/_internal/diag/resources") {
    const out: Record<string, unknown> = {};
    for (const h of hosts) {
      const r = await exec(h, "echo \"cpus=$(nproc) load=$(cut -d' ' -f1-3 /proc/loadavg) $(grep -E 'MemTotal|MemAvailable' /proc/meminfo | tr -s ' ' | tr '\\n' ' ') uptime_s=$(cut -d. -f1 /proc/uptime)\"; cat /sys/fs/cgroup/cpu.stat 2>/dev/null | grep -E 'throttled|nr_periods' | tr '\\n' ' '");
      out[h] = r.ok ? r.out : r.err;
    }
    return Response.json(out);
  }

  const from = url.searchParams.get("from") ?? "";
  if (!OUTBOUND_HOSTS.includes(from)) return Response.json({ error: "from must be one of " + OUTBOUND_HOSTS.join(",") }, { status: 400 });
  const n = clampInt(url.searchParams.get("n"), 10, 1, 100);

  if (path === "/_internal/diag/logs.tgz") {
    const target = internalTarget(env, from) as { downloadApplicationLogs(): Promise<Response> } | undefined;
    if (!target) return new Response("Service binding unavailable.", { status: 503 });
    return target.downloadApplicationLogs();
  }

  if (path === "/_internal/diag/logs") {
    const file = url.searchParams.get("file");
    if (!file) {
      const r = await exec(from, "find /application /var/log /tmp -type f \\( -name '*.log' -o -name '*.txt' \\) -printf '%T@ %s %p\\n' 2>/dev/null | sort -rn | head -50 | cut -d' ' -f2-");
      if (!r.ok) return Response.json({ error: r.err }, { status: 502 });
      return Response.json({ from, files: r.out.split("\n").filter(Boolean).map((l) => { const [size, ...f] = l.split(" "); return { size: Number(size), file: f.join(" ") }; }) });
    }
    if (!SAFE_LOG_FILE.test(file) || file.includes("..")) return Response.json({ error: "file must be a .log/.txt under /application, /var/log or /tmp" }, { status: 400 });
    const lines = clampInt(url.searchParams.get("lines"), 200, 1, 2000);
    const filter = url.searchParams.get("grep");
    if (filter !== null && !/^[A-Za-z0-9 ._:=-]{1,80}$/.test(filter)) return Response.json({ error: "bad grep" }, { status: 400 });
    const script = filter ? `tail -n 20000 '${file}' | grep -F -- '${filter}' | tail -n ${lines}` : `tail -n ${lines} '${file}'`;
    const r = await exec(from, script);
    if (!r.ok) return Response.json({ error: r.err }, { status: 502 });
    return new Response(r.out, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }

  if (path === "/_internal/diag/curl") {
    const to = url.searchParams.get("to") ?? "";
    const p = url.searchParams.get("path") ?? "/";
    const target = url.searchParams.get("target"); // optional absolute public URL host (for public_url comparison)
    if (!SAFE_PATH.test(p)) return Response.json({ error: "bad path" }, { status: 400 });
    let base: string;
    let extra = "";
    if (url.searchParams.get("local") === "1") {
      // App-only time: call the service on loopback inside its own container (no interception, no DO hop).
      // Forwarded headers mimic the Worker so tenant resolution behaves the same.
      base = `http://127.0.0.1:${from === "bold-ai" ? 8080 : 80}`;
      const pub = /^[A-Za-z0-9.:-]{1,260}$/.test(url.host) ? url.host : "localhost";
      extra = ` -H 'X-Forwarded-Host: ${pub}' -H 'X-Forwarded-Proto: https'`;
    } else if (target) {
      if (!SAFE_HOST.test(target)) return Response.json({ error: "bad target" }, { status: 400 });
      base = `https://${target}`;
    } else {
      if (!OUTBOUND_HOSTS.includes(to)) return Response.json({ error: "to must be an internal host or pass target=<public host>" }, { status: 400 });
      base = `http://${to}`;
    }
    // One curl per iteration (new connection each time, matching a fresh outbound call). Fields: code, dns, connect, ttfb, total (ms).
    const script = `for i in $(seq 1 ${n}); do curl -s -o /dev/null -m 60 -w '%{http_code} %{time_namelookup} %{time_connect} %{time_starttransfer} %{time_total}\\n'${extra} "${base}${p}" || echo "000 0 0 0 0"; done`;
    const r = await exec(from, script);
    if (!r.ok) return Response.json({ error: r.err }, { status: 502 });
    const rows = r.out.split("\n").map((l) => l.trim().split(" ")).filter((c) => c.length === 5);
    const col = (i: number) => rows.map((c) => Math.round(Number(c[i]) * 1000));
    const errors = rows.filter((c) => !/^[23]/.test(c[0])).length;
    return Response.json({
      from, url: `${base}${p}`, n: rows.length, errors, errorRate: rows.length ? errors / rows.length : null,
      ms: { dns: summarize(col(1)), connect: summarize(col(2)), ttfb: summarize(col(3)), total: summarize(col(4)) },
      note: "first sample may include cold start; discard it or warm up first",
    });
  }

  if (path === "/_internal/diag/tcp") {
    const host = url.searchParams.get("host") ?? "";
    const port = clampInt(url.searchParams.get("port"), 0, 1, 65535);
    if (!SAFE_HOST.test(host) || !port) return Response.json({ error: "host and port required" }, { status: 400 });
    const script = `for i in $(seq 1 ${n}); do s=$(date +%s%N); (exec 3<>/dev/tcp/${host}/${port}) 2>/dev/null && r=ok || r=fail; e=$(date +%s%N); echo "$r $(( (e - s) / 1000000 ))"; done`;
    const r = await exec(from, script);
    if (!r.ok) return Response.json({ error: r.err }, { status: 502 });
    const rows = r.out.split("\n").map((l) => l.trim().split(" "));
    return Response.json({
      from, host, port, errors: rows.filter((c) => c[0] !== "ok").length,
      connectMs: summarize(rows.filter((c) => c[0] === "ok").map((c) => Number(c[1]))),
      note: "TCP connect only (includes DNS). For S3 this is network RTT; HTTPS/API time is measured with /diag/curl target=<bucket host>.",
    });
  }

  return new Response("Not found", { status: 404 });
}

// ---- Static asset caching (Workers Caching) -------------------------------------------------------------
// The default export is the gateway (caching disabled in wrangler.jsonc, it runs on every request). Only requests that
// pass staticCacheEligible() are forwarded, stripped of Cookie/Authorization, to the StaticAssets entrypoint, which has
// caching enabled. Everything else (tenant content under /bi/site, APIs, UMS, logins) never reaches the cache.
const STATIC_PREFIXES = ["/bi/cdn/", "/bi/designer/cultures/"];
const STATIC_EXACT = ["/bi/js/localizationcontent.js"];
const STATIC_TYPE = /^(text\/css|(text|application)\/javascript|image\/|font\/|application\/(font|x-font)[-\w.]*|application\/vnd\.ms-fontobject)/i;

export function staticCacheEligible(request: Request, env: MultiEnv): boolean {
  if (env.STATIC_CACHE !== "true") return false;
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  if (request.headers.has("Range") || request.headers.has("Upgrade")) return false;
  const p = new URL(request.url).pathname;
  if (p.includes("//") || p.includes("..") || p.includes("%")) return false;
  return STATIC_EXACT.includes(p) || STATIC_PREFIXES.some((x) => p.startsWith(x) && p.length > x.length);
}

export function staticCacheTtl(url: URL, env: MultiEnv): number {
  const v = url.searchParams.get("v") ?? url.searchParams.get("version");
  if (url.pathname === "/bi/js/localizationcontent.js") return 600;
  if (v) return /^\d+(\.\d+)+$/.test(v) ? 86400 : 2592000; // release number: 1 day; content hash: 30 days
  const n = Number(env.STATIC_CACHE_UNVERSIONED_TTL ?? 3600);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 86400) : 0;
}

// Decides what the cache may keep. Anything doubtful becomes no-store.
export function applyStaticCachePolicy(response: Response, url: URL, env: MultiEnv): Response {
  const out = new Response(response.body, response);
  const ttl = staticCacheTtl(url, env);
  const ok = response.status === 200 && ttl > 0 && !response.headers.has("Set-Cookie") &&
    STATIC_TYPE.test(response.headers.get("Content-Type") ?? "") && !/\*/.test(response.headers.get("Vary") ?? "");
  if (ok) {
    const immutable = ttl >= 2592000 ? ", immutable" : "";
    out.headers.set("Cache-Control", `public, max-age=${ttl}${immutable}`);
    out.headers.set("Cache-Tag", "static");
  } else {
    out.headers.set("Cache-Control", "no-store");
  }
  return out;
}

export class StaticAssets extends WorkerEntrypoint<MultiEnv> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const host = url.pathname.startsWith("/bi/designer/") ? "bi-designer" : "bi-web";
    const response = await serviceStub(this.env, host)!.fetch(request);
    return applyStaticCachePolicy(response, url, this.env);
  }
}

const HEALTH_PATHS = new Set(["/health-check", "/api/health-check", "/ums/health-check"]);
const HEALTH_TTL_MS = 5000;
const healthCache = new Map<string, { at: number; status: number; body: string }>();

export default {
  async fetch(request: Request, env: MultiEnv, ctx?: { exports?: Record<string, { fetch(r: Request): Promise<Response> }> }): Promise<Response> {
    const startedAt = Date.now();
    const publicUrl = new URL(request.url);
    lastPublicBase = publicUrl.origin;
    const path = publicUrl.pathname;

    // Internal diagnostics
    if (path === "/_internal/health") {
      return Response.json({
        ok: true,
        mode: "multi-container-spike",
        services: ["id-web", "id-api", "id-ums", "bi-web", "bi-api", "bi-jobs", "bi-designer", "bi-etl", "bold-ai", "bold-mcp"],
      });
    }

    // POST /_internal/restart?host=all|id-api,bi-web  (header X-Admin-Token must equal the ADMIN_TOKEN secret).
    // Needed because `wrangler deploy` does not restart containers when only the Worker code changed.
    if (path === "/_internal/restart") {
      if (!env.ADMIN_TOKEN || request.headers.get("X-Admin-Token") !== env.ADMIN_TOKEN) {
        return new Response("Forbidden", { status: 403 });
      }
      if (request.method !== "POST") return new Response("Use POST", { status: 405 });
      const hostParam = publicUrl.searchParams.get("host") ?? "all";
      const hosts = hostParam === "all" ? OUTBOUND_HOSTS : hostParam.split(",").filter((h) => OUTBOUND_HOSTS.includes(h));
      const results: Record<string, string> = {};
      for (const h of hosts) {
        try {
          const c = internalTarget(env, h) as unknown as { restartContainer(): Promise<boolean> };
          results[h] = (await c.restartContainer()) ? "restarted" : "was not running";
        } catch (e) {
          results[h] = `error: ${e instanceof Error ? e.message : String(e)}`;
        }
      }
      return Response.json({ results });
    }

    // TEMPORARY diagnostic: /_internal/ping-internal?from=id-ums&to=id-api,bi-api,bi-jobs
    // Makes the running "from" container call each "to" host over its internal URL and reports status and time.
    if (path === "/_internal/ping-internal") {
      const from = publicUrl.searchParams.get("from") ?? "id-ums";
      const targets = (publicUrl.searchParams.get("to") ?? "id-api,bi-api,bi-jobs").split(",").filter((h) => h in INTERNAL_HEALTH_PATHS);
      const caller = internalTarget(env, from) as unknown as { pingInternal?(h: string): Promise<unknown> } | undefined;
      if (!caller?.pingInternal) return Response.json({ error: `unknown from host ${from}` }, { status: 400 });
      const results = [];
      for (const h of targets) results.push(await caller.pingInternal(h));
      return Response.json({ from, results });
    }

    // DIAGNOSTICS (admin only, read-only). See multi/DIAGNOSTICS.md.
    if (path.startsWith("/_internal/diag/")) {
      if (!env.ADMIN_TOKEN || request.headers.get("X-Admin-Token") !== env.ADMIN_TOKEN) return new Response("Forbidden", { status: 403 });
      if (path === "/_internal/diag/exec") return handleExec(request, publicUrl, env);
      return handleDiag(path, publicUrl, env, (request as Request & { cf?: { colo?: string } }).cf?.colo);
    }

    const cacheable = request.method === "GET" && HEALTH_PATHS.has(path);
    if (cacheable) {
      const hit = healthCache.get(path);
      if (hit && Date.now() - hit.at < HEALTH_TTL_MS) {
        return new Response(hit.body, { status: hit.status, headers: { "Content-Type": "text/plain" } });
      }
    }

    // Same cap as nginx client_max_body_size 200M. Cloudflare's own plan limit applies before this (see COMPATIBILITY_REPORT.md).
    if (Number(request.headers.get("Content-Length")) > MAX_BODY_BYTES) return new Response("Request Entity Too Large", { status: 413 });

    const headers = new Headers(request.headers);
    headers.set("X-Forwarded-Proto", publicUrl.protocol.slice(0, -1));
    headers.set("X-Forwarded-Host", publicUrl.host);
    const clientIp = request.headers.get("CF-Connecting-IP");
    if (clientIp && !headers.has("X-Forwarded-For")) headers.set("X-Forwarded-For", clientIp);

    const forwardRequest = new Request(request, { headers });

    if (staticCacheEligible(request, env) && ctx?.exports?.StaticAssets) {
      const clean = new Headers(headers);
      clean.delete("Cookie");
      clean.delete("Authorization");
      const cached = await ctx.exports.StaticAssets.fetch(new Request(request, { headers: clean }));
      return withTiming(secureApplicationResponse(cached, publicUrl), `worker-total;dur=${Date.now() - startedAt}`);
    }

    // Path-based routing matching Syncfusion multi-container default.conf. Longest prefix first.
    const under = (p: string) => path === p || path.startsWith(p + "/");
    let targetResponse: Response;

    if (under("/etlservice")) {
      // Vendor nginx: location /etlservice/ { proxy_pass http://bi-etl/; } strips the prefix.
      const target = new URL(request.url);
      target.pathname = path.slice("/etlservice".length) || "/";
      targetResponse = await serviceStub(env, "bi-etl")!.fetch(new Request(target, forwardRequest));
    } else if (under("/aiservice")) {
      targetResponse = await serviceStub(env, "bold-ai")!.fetch(forwardRequest);
    } else if (under("/mcp")) {
      targetResponse = await serviceStub(env, "bold-mcp")!.fetch(forwardRequest);
    } else if (under("/bi/api")) {
      targetResponse = await serviceStub(env, "bi-api")!.fetch(forwardRequest);
    } else if (under("/bi/jobs")) {
      targetResponse = await serviceStub(env, "bi-jobs")!.fetch(forwardRequest);
    } else if (under("/bi/designer")) {
      targetResponse = await serviceStub(env, "bi-designer")!.fetch(forwardRequest);
    } else if (under("/bi")) {
      targetResponse = await serviceStub(env, "bi-web")!.fetch(forwardRequest);
    } else if (under("/api")) {
      targetResponse = await serviceStub(env, "id-api")!.fetch(forwardRequest);
    } else if (under("/ums")) {
      targetResponse = await serviceStub(env, "id-ums")!.fetch(forwardRequest);
    } else {
      targetResponse = await serviceStub(env, "id-web")!.fetch(forwardRequest);
    }

    if (cacheable && targetResponse.status === 200) {
      healthCache.set(path, { at: Date.now(), status: 200, body: await targetResponse.clone().text() });
    }

    return withTiming(secureApplicationResponse(targetResponse, publicUrl), `worker-total;dur=${Date.now() - startedAt}`);
  },

  async scheduled(event: { cron: string; scheduledTime: number }, env: MultiEnv): Promise<void> {
    const hosts = Object.keys(SERVICE_BINDINGS);
    await Promise.allSettled(
      hosts.map(async (host) => {
        const stub = serviceStub(env, host);
        if (!stub) return;
        const path = INTERNAL_HEALTH_PATHS[host] || '/health-check';
        try {
          await stub.fetch(new Request('http://' + host + path, { headers: { 'User-Agent': 'Cloudflare-Worker-Warmup' } }));
        } catch (e) {
          console.warn('[warmup] failed for ' + host + ':', e);
        }
      })
    );
  },
};
