import { useAuthStore } from "./stores/auth-store";
import type {
  AuthTokenResponse,
  ChangePasswordPayload,
  ConversionOptions,
  ConversionTask,
  EngineChoice,
  HealthResponse,
  LoginPayload,
  RegisterPayload,
  ServerConfig,
  SourcePreviewResponse,
  StreamTicketResponse,
  TaskEventMessage,
  TaskListResponse,
  UserPublic,
  VlmConfig,
} from "./types";

export function normalizeBaseUrl(url: string): string {
  return (url || "http://127.0.0.1:8000").trim().replace(/\/+$/, "");
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getAuthSessionForUrl(baseUrl: string) {
  const normalized = normalizeBaseUrl(baseUrl);
  const state = useAuthStore.getState();
  if (state.serverBaseUrl === normalized) {
    return {
      accessToken: state.accessToken,
      refreshToken: state.refreshToken,
      user: state.user,
      streamTicket: state.streamTicket,
      streamTicketExpiresAt: state.streamTicketExpiresAt,
    };
  }
  return state.getSessionForServer(normalized);
}

function hasJwtSession(baseUrl: string): boolean {
  const session = getAuthSessionForUrl(baseUrl);
  return Boolean(session.accessToken || session.refreshToken || session.user);
}

function getActiveStreamTicket(baseUrl: string, explicitTicket?: string | null): string | null {
  if (explicitTicket?.trim()) return explicitTicket.trim();
  const session = getAuthSessionForUrl(baseUrl);
  if (
    session.streamTicket &&
    typeof session.streamTicketExpiresAt === "number" &&
    session.streamTicketExpiresAt > Date.now() + 5_000
  ) {
    return session.streamTicket;
  }
  return null;
}

function getEffectiveBearerToken(config: Pick<ServerConfig, "baseUrl" | "token">): string | null {
  const session = getAuthSessionForUrl(config.baseUrl);
  if (session.accessToken?.trim()) {
    return session.accessToken.trim();
  }
  if (!hasJwtSession(config.baseUrl) && config.token?.trim()) {
    return config.token.trim();
  }
  return null;
}

function buildHeaders(
  config: Pick<ServerConfig, "baseUrl" | "token">,
  extra?: Record<string, string>,
  overrideToken?: string | null,
): HeadersInit {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  const token = overrideToken !== undefined ? overrideToken : getEffectiveBearerToken(config);
  if (token?.trim()) {
    headers["Authorization"] = `Bearer ${token.trim()}`;
  }
  return headers;
}

function buildVlmPayload(
  config: Pick<VlmConfig, "vlmEnabled" | "vlmBaseUrl" | "vlmApiKey" | "vlmModel" | "vlmPrompt">,
) {
  return {
    enabled: Boolean(config.vlmEnabled),
    base_url: config.vlmBaseUrl?.trim() || "",
    api_key: config.vlmApiKey?.trim() || "",
    model: config.vlmModel?.trim() || "",
    prompt: config.vlmPrompt?.trim() || "",
  };
}

async function extractErrorDetail(res: Response): Promise<string> {
  const raw = await res.text();
  if (!raw) return res.statusText || `HTTP ${res.status}`;
  try {
    const parsed = JSON.parse(raw) as { detail?: unknown };
    if (typeof parsed.detail === "string" && parsed.detail.trim()) {
      return parsed.detail.trim();
    }
    if (Array.isArray(parsed.detail) && parsed.detail.length > 0) {
      const first = parsed.detail[0] as { msg?: string };
      if (first?.msg) return first.msg;
    }
  } catch {
    // ignore json parse error
  }
  return raw;
}

async function parseErrorDetail(res: Response, fallbackPrefix: string): Promise<string> {
  const detail = await extractErrorDetail(res);
  return `${fallbackPrefix} (${res.status}): ${detail || res.statusText}`;
}

// Single-flight refresh lock per normalized server baseUrl + sessionVersion
const refreshInFlight = new Map<string, Promise<AuthTokenResponse | null>>();

export async function refreshSessionSingleFlight(
  config: Pick<ServerConfig, "baseUrl">,
  expectedVersion?: number,
): Promise<AuthTokenResponse | null> {
  const normalized = normalizeBaseUrl(config.baseUrl);
  const store = useAuthStore.getState();
  const startVersion = expectedVersion ?? store.getSessionVersion(normalized);
  if (store.getSessionVersion(normalized) !== startVersion) {
    return null;
  }

  const lockKey = `${normalized}#${startVersion}`;
  const existing = refreshInFlight.get(lockKey);
  if (existing) return existing;

  const session = getAuthSessionForUrl(normalized);
  const currentRefreshToken = session.refreshToken;
  if (!currentRefreshToken) {
    if (
      (session.accessToken || session.user) &&
      useAuthStore.getState().getSessionVersion(normalized) === startVersion
    ) {
      useAuthStore.getState().clearSession(normalized);
    }
    return null;
  }

  const task = (async (): Promise<AuthTokenResponse | null> => {
    try {
      const res = await fetch(`${normalized}/api/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: currentRefreshToken }),
      });
      // If user logged out or switched accounts while refresh was in flight, discard result.
      if (useAuthStore.getState().getSessionVersion(normalized) !== startVersion) {
        return null;
      }
      if (!res.ok) {
        useAuthStore.getState().clearSession(normalized);
        return null;
      }
      const data = (await res.json()) as AuthTokenResponse;
      if (useAuthStore.getState().getSessionVersion(normalized) !== startVersion) {
        return null;
      }
      useAuthStore.getState().setSession({
        baseUrl: normalized,
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        user: data.user,
      });
      return data;
    } catch {
      if (useAuthStore.getState().getSessionVersion(normalized) === startVersion) {
        useAuthStore.getState().clearSession(normalized);
      }
      return null;
    } finally {
      refreshInFlight.delete(lockKey);
    }
  })();

  refreshInFlight.set(lockKey, task);
  return task;
}

async function authorizedFetch(
  config: Pick<ServerConfig, "baseUrl" | "token">,
  path: string,
  init: RequestInit = {},
  extraHeaders?: Record<string, string>,
  retryOn401 = true,
): Promise<Response> {
  const normalized = normalizeBaseUrl(config.baseUrl);
  const url = `${normalized}${path}`;
  const startVersion = useAuthStore.getState().getSessionVersion(normalized);
  const startToken = getEffectiveBearerToken(config);
  const res = await fetch(url, {
    ...init,
    headers: buildHeaders(config, extraHeaders, startToken),
  });

  if (res.status !== 401 || !retryOn401) {
    return res;
  }

  // Never replay a stale 401 request if the session was logged out or replaced.
  if (useAuthStore.getState().getSessionVersion(normalized) !== startVersion) {
    return res;
  }

  const session = getAuthSessionForUrl(normalized);
  if (!session.refreshToken && !session.accessToken) {
    return res;
  }

  const refreshed = await refreshSessionSingleFlight({ baseUrl: normalized }, startVersion);
  if (!refreshed?.access_token) {
    return res;
  }

  return fetch(url, {
    ...init,
    headers: buildHeaders(config, extraHeaders, refreshed.access_token),
  });
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Build asset image URL.
 * - Enterprise mode: attaches short-lived `?ticket=...`, NEVER long-lived `access_token`.
 * - Local mode: preserves `?token=...` backward compatibility if static `API_TOKEN` is set.
 */
export function getAssetUrl(
  config: Pick<ServerConfig, "baseUrl" | "token">,
  taskId: string,
  assetFilename: string,
  streamTicket?: string | null,
): string {
  const cleanName = assetFilename.replace(/^assets\//, "");
  const base = `${normalizeBaseUrl(config.baseUrl)}/api/tasks/${encodeURIComponent(taskId)}/assets/${encodeURIComponent(cleanName)}`;
  const ticket = getActiveStreamTicket(config.baseUrl, streamTicket);
  if (ticket) {
    return `${base}?ticket=${encodeURIComponent(ticket)}`;
  }
  if (!hasJwtSession(config.baseUrl) && config.token?.trim()) {
    return `${base}?token=${encodeURIComponent(config.token.trim())}`;
  }
  return base;
}

/**
 * Build original source file URL.
 * - Enterprise mode: attaches short-lived `?ticket=...`, NEVER long-lived `access_token`.
 * - Local mode: preserves `?token=...` backward compatibility if static `API_TOKEN` is set.
 */
export function getSourceUrl(
  config: Pick<ServerConfig, "baseUrl" | "token">,
  taskId: string,
  streamTicket?: string | null,
): string {
  const base = `${normalizeBaseUrl(config.baseUrl)}/api/tasks/${encodeURIComponent(taskId)}/source`;
  const ticket = getActiveStreamTicket(config.baseUrl, streamTicket);
  if (ticket) {
    return `${base}?ticket=${encodeURIComponent(ticket)}`;
  }
  if (!hasJwtSession(config.baseUrl) && config.token?.trim()) {
    return `${base}?token=${encodeURIComponent(config.token.trim())}`;
  }
  return base;
}

export async function fetchHealth(
  config: Pick<ServerConfig, "baseUrl" | "token">,
): Promise<HealthResponse> {
  const res = await fetch(`${normalizeBaseUrl(config.baseUrl)}/api/health`);
  if (!res.ok) {
    throw new Error(`健康检查失败 (HTTP ${res.status})`);
  }
  return res.json();
}

// ====================================================================
// Auth & Account APIs (/api/auth/*)
// ====================================================================

export async function registerAccount(
  config: Pick<ServerConfig, "baseUrl">,
  payload: RegisterPayload,
): Promise<AuthTokenResponse> {
  const body: Record<string, string> = {
    username: payload.username.trim(),
    email: payload.email.trim(),
    password: payload.password,
  };
  if (payload.display_name?.trim()) {
    body.display_name = payload.display_name.trim();
  }
  const res = await fetch(`${normalizeBaseUrl(config.baseUrl)}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(await extractErrorDetail(res));
  }
  return res.json();
}

export async function loginAccount(
  config: Pick<ServerConfig, "baseUrl">,
  payload: LoginPayload,
): Promise<AuthTokenResponse> {
  const res = await fetch(`${normalizeBaseUrl(config.baseUrl)}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      identifier: payload.identifier.trim(),
      password: payload.password,
    }),
  });
  if (!res.ok) {
    throw new Error(await extractErrorDetail(res));
  }
  return res.json();
}

export async function refreshSession(
  config: Pick<ServerConfig, "baseUrl">,
  refreshToken: string,
): Promise<AuthTokenResponse> {
  const res = await fetch(`${normalizeBaseUrl(config.baseUrl)}/api/auth/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refresh_token: refreshToken }),
  });
  if (!res.ok) {
    throw new Error(await extractErrorDetail(res));
  }
  return res.json();
}

export async function logoutAccount(
  config: Pick<ServerConfig, "baseUrl" | "token">,
  refreshToken?: string | null,
): Promise<{ ok: boolean }> {
  const res = await fetch(`${normalizeBaseUrl(config.baseUrl)}/api/auth/logout`, {
    method: "POST",
    headers: buildHeaders(config, { "Content-Type": "application/json" }),
    body: JSON.stringify(refreshToken ? { refresh_token: refreshToken } : {}),
  });
  if (!res.ok) {
    throw new Error(await extractErrorDetail(res));
  }
  return res.json();
}

export async function fetchCurrentUser(
  config: Pick<ServerConfig, "baseUrl" | "token">,
): Promise<UserPublic> {
  const res = await authorizedFetch(config, "/api/auth/me");
  if (!res.ok) {
    throw new Error(await extractErrorDetail(res));
  }
  const data = (await res.json()) as { user: UserPublic };
  return data.user;
}

export async function updateCurrentUser(
  config: Pick<ServerConfig, "baseUrl" | "token">,
  payload: { display_name: string },
): Promise<UserPublic> {
  const res = await authorizedFetch(
    config,
    "/api/auth/me",
    {
      method: "PATCH",
      body: JSON.stringify({ display_name: payload.display_name.trim() }),
    },
    { "Content-Type": "application/json" },
  );
  if (!res.ok) {
    throw new Error(await extractErrorDetail(res));
  }
  const data = (await res.json()) as { user: UserPublic };
  return data.user;
}

export async function changePassword(
  config: Pick<ServerConfig, "baseUrl" | "token">,
  payload: ChangePasswordPayload,
): Promise<{ ok: boolean }> {
  const res = await authorizedFetch(
    config,
    "/api/auth/change-password",
    {
      method: "POST",
      body: JSON.stringify({
        current_password: payload.current_password,
        new_password: payload.new_password,
      }),
    },
    { "Content-Type": "application/json" },
  );
  if (!res.ok) {
    throw new Error(await extractErrorDetail(res));
  }
  return res.json();
}

export async function fetchStreamTicket(
  config: Pick<ServerConfig, "baseUrl" | "token">,
): Promise<StreamTicketResponse> {
  const res = await authorizedFetch(config, "/api/auth/stream-ticket", {
    method: "POST",
  });
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, "获取实时连接票据失败"));
  }
  return res.json();
}

// ====================================================================
// Server & VLM Connectivity Tests
// ====================================================================

export async function testServerConnection(
  config: Pick<ServerConfig, "baseUrl" | "token">,
): Promise<{ health: HealthResponse; latencyMs: number; authOk: boolean }> {
  const start = performance.now();
  const health = await fetchHealth(config);
  const latencyMs = Math.max(1, Math.round(performance.now() - start));

  let authOk = true;
  const isEnterprise = health.deployment_mode === "enterprise" || health.auth_mode === "jwt";
  if (isEnterprise) {
    const session = getAuthSessionForUrl(config.baseUrl);
    if (session.accessToken) {
      const res = await authorizedFetch(config, "/api/auth/me");
      if (res.status === 401 || res.status === 403) {
        authOk = false;
      }
    }
  } else if (health.auth_required || config.token?.trim()) {
    const res = await fetch(`${normalizeBaseUrl(config.baseUrl)}/api/tasks`, {
      headers: config.token?.trim()
        ? { Authorization: `Bearer ${config.token.trim()}` }
        : undefined,
    });
    if (res.status === 401 || res.status === 403) {
      authOk = false;
    }
  }
  return { health, latencyMs, authOk };
}

export async function testVlmConnection(
  config: ServerConfig,
): Promise<{ ok: boolean; model: string; reply: string }> {
  const res = await authorizedFetch(
    config,
    "/api/vlm/test",
    {
      method: "POST",
      body: JSON.stringify(buildVlmPayload({ ...config, vlmEnabled: true })),
    },
    { "Content-Type": "application/json" },
  );
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, "VLM 连接测试失败"));
  }
  return res.json();
}

// ====================================================================
// Conversion & Task APIs
// ====================================================================

export async function uploadFile(
  config: ServerConfig,
  file: File,
  engine: EngineChoice,
  options?: ConversionOptions,
): Promise<ConversionTask> {
  const form = new FormData();
  form.append("file", file);
  form.append("engine", engine);
  if (options) {
    form.append("page_range", options.pageRange || "");
    form.append("ocr_mode", options.ocrMode || "auto");
    form.append("extract_images", String(options.extractImages));
    form.append("use_vlm", String(options.useVlm && config.vlmEnabled));
    form.append("frontmatter", String(options.frontmatter));
    if (options.useVlm && config.vlmEnabled) {
      form.append("vlm_config", JSON.stringify(buildVlmPayload(config)));
    }
  }

  const res = await authorizedFetch(config, "/api/convert", {
    method: "POST",
    body: form,
  });
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, "上传失败"));
  }
  return res.json();
}

export async function convertTextSnippet(
  config: ServerConfig,
  payload: {
    title: string;
    content: string;
    format: "html" | "txt" | "csv" | "json" | "xml" | "md";
    engine?: EngineChoice;
    frontmatter?: boolean;
  },
): Promise<ConversionTask> {
  const res = await authorizedFetch(
    config,
    "/api/convert-text",
    {
      method: "POST",
      body: JSON.stringify({
        title: payload.title || "剪贴板文稿",
        content: payload.content,
        format: payload.format,
        engine: payload.engine ?? "markitdown",
        frontmatter: payload.frontmatter ?? false,
      }),
    },
    { "Content-Type": "application/json" },
  );
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, "片段转换失败"));
  }
  return res.json();
}

export async function convertUrl(
  config: ServerConfig,
  url: string,
  engine: EngineChoice,
  options?: ConversionOptions,
): Promise<ConversionTask> {
  const res = await authorizedFetch(
    config,
    "/api/convert-url",
    {
      method: "POST",
      body: JSON.stringify({
        url: url.trim(),
        engine,
        page_range: options?.pageRange || "",
        ocr_mode: options?.ocrMode || "auto",
        extract_images: options?.extractImages ?? true,
        use_vlm: Boolean(options?.useVlm && config.vlmEnabled),
        frontmatter: options?.frontmatter ?? false,
        vlm_config: options?.useVlm && config.vlmEnabled ? buildVlmPayload(config) : null,
      }),
    },
    { "Content-Type": "application/json" },
  );
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, "URL 抓取转换失败"));
  }
  return res.json();
}

export async function listTasksResponse(
  config: ServerConfig,
  query?: string,
): Promise<TaskListResponse> {
  const params = new URLSearchParams();
  if (query && query.trim()) {
    params.set("q", query.trim());
  }
  const qs = params.toString() ? `?${params.toString()}` : "";
  const res = await authorizedFetch(config, `/api/tasks${qs}`);
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, "获取任务列表失败"));
  }
  const data = (await res.json()) as Partial<TaskListResponse>;
  const tasks = data.tasks ?? [];
  return {
    tasks,
    total: typeof data.total === "number" ? data.total : tasks.length,
  };
}

export async function listTasks(config: ServerConfig, query?: string): Promise<ConversionTask[]> {
  const data = await listTasksResponse(config, query);
  return data.tasks;
}

export function subscribeTaskEvents(
  config: Pick<ServerConfig, "baseUrl" | "token">,
  onEvent: (event: TaskEventMessage) => void,
  onError?: () => void,
  streamTicket?: string | null,
): () => void {
  const base = `${normalizeBaseUrl(config.baseUrl)}/api/tasks/events`;
  const ticket = getActiveStreamTicket(config.baseUrl, streamTicket);
  let url = base;
  if (ticket) {
    url = `${base}?ticket=${encodeURIComponent(ticket)}`;
  } else if (!hasJwtSession(config.baseUrl) && config.token?.trim()) {
    url = `${base}?token=${encodeURIComponent(config.token.trim())}`;
  }
  const es = new EventSource(url);
  es.onmessage = (evt) => {
    try {
      const parsed = JSON.parse(evt.data) as TaskEventMessage;
      onEvent(parsed);
    } catch {
      // ignore malformed event
    }
  };
  es.onerror = () => {
    onError?.();
  };
  return () => {
    es.close();
  };
}

export async function getTask(config: ServerConfig, taskId: string): Promise<ConversionTask> {
  const res = await authorizedFetch(config, `/api/tasks/${encodeURIComponent(taskId)}`);
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, "获取任务详情失败"));
  }
  return res.json();
}

export async function updateTaskMarkdown(
  config: ServerConfig,
  taskId: string,
  markdown: string,
): Promise<ConversionTask> {
  const res = await authorizedFetch(
    config,
    `/api/tasks/${encodeURIComponent(taskId)}/markdown`,
    {
      method: "PUT",
      body: JSON.stringify({ markdown }),
    },
    { "Content-Type": "application/json" },
  );
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, "保存失败"));
  }
  return res.json();
}

export async function updateTaskMeta(
  config: ServerConfig,
  taskId: string,
  payload: { filename?: string; pinned?: boolean },
): Promise<ConversionTask> {
  const res = await authorizedFetch(
    config,
    `/api/tasks/${encodeURIComponent(taskId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(payload),
    },
    { "Content-Type": "application/json" },
  );
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, "更新文档属性失败"));
  }
  return res.json();
}

export async function retryTask(
  config: ServerConfig,
  taskId: string,
  engine?: EngineChoice,
  options?: ConversionOptions,
): Promise<ConversionTask> {
  const body: Record<string, unknown> = { engine: engine ?? null };
  if (options) {
    body.page_range = options.pageRange || "";
    body.ocr_mode = options.ocrMode || "auto";
    body.extract_images = options.extractImages;
    body.use_vlm = Boolean(options.useVlm && config.vlmEnabled);
    body.frontmatter = options.frontmatter;
    if (options.useVlm && config.vlmEnabled) {
      body.vlm_config = buildVlmPayload(config);
    }
  }
  const res = await authorizedFetch(
    config,
    `/api/tasks/${encodeURIComponent(taskId)}/retry`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
    { "Content-Type": "application/json" },
  );
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, "重试失败"));
  }
  return res.json();
}

export async function cancelTask(config: ServerConfig, taskId: string): Promise<ConversionTask> {
  const res = await authorizedFetch(config, `/api/tasks/${encodeURIComponent(taskId)}/cancel`, {
    method: "POST",
  });
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, "取消任务失败"));
  }
  return res.json();
}

export async function deleteTask(config: ServerConfig, taskId: string): Promise<void> {
  const res = await authorizedFetch(config, `/api/tasks/${encodeURIComponent(taskId)}`, {
    method: "DELETE",
  });
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, "删除任务失败"));
  }
}

export async function batchDeleteTasks(config: ServerConfig, taskIds: string[]): Promise<string[]> {
  const res = await authorizedFetch(
    config,
    "/api/tasks/batch-delete",
    {
      method: "POST",
      body: JSON.stringify({ task_ids: taskIds }),
    },
    { "Content-Type": "application/json" },
  );
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, "批量删除失败"));
  }
  const data = (await res.json()) as { deleted?: string[] };
  return data.deleted ?? [];
}

export async function analyzeTaskAsset(
  config: ServerConfig,
  taskId: string,
  assetFilename: string,
  prompt?: string,
): Promise<{ filename: string; model: string; description: string }> {
  const cleanName = assetFilename.replace(/^assets\//, "");
  const res = await authorizedFetch(
    config,
    `/api/tasks/${encodeURIComponent(taskId)}/assets/${encodeURIComponent(cleanName)}/analyze`,
    {
      method: "POST",
      body: JSON.stringify({
        vlm_config: buildVlmPayload({ ...config, vlmEnabled: true }),
        prompt: prompt || null,
      }),
    },
    { "Content-Type": "application/json" },
  );
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, "AI 视觉解读失败"));
  }
  return res.json();
}

export async function fetchSourcePreview(
  config: ServerConfig,
  taskId: string,
): Promise<SourcePreviewResponse> {
  const res = await authorizedFetch(
    config,
    `/api/tasks/${encodeURIComponent(taskId)}/source-preview`,
  );
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, "加载 Office 原件预览失败"));
  }
  return res.json();
}

export async function exportTaskToVault(
  config: ServerConfig,
  taskId: string,
  markdownOverride?: string,
): Promise<{ md_path: string; assets_dir?: string | null; assets_copied: number }> {
  const res = await authorizedFetch(
    config,
    `/api/tasks/${encodeURIComponent(taskId)}/export-to-vault`,
    {
      method: "POST",
      body: JSON.stringify({
        vault_path: config.vaultPath,
        subfolder: config.vaultSubfolder || "MarkItDown",
        include_frontmatter: config.vaultAutoFrontmatter,
        markdown: markdownOverride ?? null,
      }),
    },
    { "Content-Type": "application/json" },
  );
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, "写入知识库失败"));
  }
  return res.json();
}

// ====================================================================
// Local Export / Print Helpers (100% self-contained, zero external CDN)
// ====================================================================

const INLINE_MATH_TYPOGRAPHY_CSS = `
    .katex { font: normal 1.05em/1.35 "Cambria Math", "STIX Two Math", Georgia, "Times New Roman", serif; }
    .katex-display { display: block; margin: 1.1em 0; text-align: center; overflow-x: auto; overflow-y: hidden; }
    .katex-mathml { position: absolute; clip: rect(1px, 1px, 1px, 1px); padding: 0; border: 0; height: 1px; width: 1px; overflow: hidden; }
    .katex .mfrac { display: inline-flex; flex-direction: column; vertical-align: middle; text-align: center; margin: 0 0.15em; }
    .katex .frac-line { display: block; border-bottom: 1px solid currentColor; margin: 0.12em 0; }
    .katex .msupsub { font-size: 0.78em; }
    .katex .mord, .katex .mbin, .katex .mrel, .katex .mop { white-space: nowrap; }
    .katex .mbin, .katex .mrel { margin: 0 0.2em; }
`;

export function downloadLocalMarkdown(markdown: string, filename: string, taskId: string): void {
  const stem = filename.replace(/\.[^.]+$/, "") || taskId;
  const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
  triggerBlobDownload(blob, `${stem}.md`);
}

export function downloadLocalTxt(plainText: string, filename: string, taskId: string): void {
  const stem = filename.replace(/\.[^.]+$/, "") || taskId;
  const blob = new Blob([plainText], { type: "text/plain;charset=utf-8" });
  triggerBlobDownload(blob, `${stem}.txt`);
}

export function stripCredentialQueryFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl, window.location.origin);
    parsed.searchParams.delete("ticket");
    parsed.searchParams.delete("token");
    parsed.searchParams.delete("access_token");
    return parsed.toString();
  } catch {
    return rawUrl.replace(/([?&])(ticket|token|access_token)=[^&#]*/gi, "").replace(/[?&]$/, "");
  }
}

export function stripCredentialsFromHtml(htmlBody: string): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(htmlBody, "text/html");
  doc.querySelectorAll("img[src], a[href], source[src]").forEach((el) => {
    const attr = el.hasAttribute("src") ? "src" : "href";
    const val = el.getAttribute(attr);
    if (!val || val.startsWith("data:")) return;
    if (/[?&](ticket|token|access_token)=/i.test(val)) {
      el.setAttribute(attr, stripCredentialQueryFromUrl(val));
    }
  });
  return doc.body.innerHTML;
}

async function inlineHtmlImagesAsBase64(htmlBody: string): Promise<string> {
  const parser = new DOMParser();
  const doc = parser.parseFromString(htmlBody, "text/html");
  const imgs = Array.from(doc.querySelectorAll("img"));
  await Promise.all(
    imgs.map(async (img) => {
      const src = img.getAttribute("src");
      if (!src || src.startsWith("data:")) return;
      try {
        const resp = await fetch(src);
        if (!resp.ok) {
          if (/[?&](ticket|token|access_token)=/i.test(src)) {
            img.setAttribute("src", stripCredentialQueryFromUrl(src));
          }
          return;
        }
        const blob = await resp.blob();
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = reject;
          reader.readAsDataURL(blob);
        });
        img.setAttribute("src", dataUrl);
      } catch {
        if (/[?&](ticket|token|access_token)=/i.test(src)) {
          img.setAttribute("src", stripCredentialQueryFromUrl(src));
        }
      }
    }),
  );
  return doc.body.innerHTML;
}

export async function downloadLocalHtml(
  htmlBody: string,
  filename: string,
  taskId: string,
): Promise<void> {
  const stem = filename.replace(/\.[^.]+$/, "") || taskId;
  const safeTitle = escapeHtml(stem);
  const inlinedBody = await inlineHtmlImagesAsBase64(htmlBody);
  const fullHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle}</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI", sans-serif;
      max-width: 780px;
      margin: 40px auto;
      padding: 0 24px 64px;
      line-height: 1.75;
      color: #1d1d1f;
      background: #ffffff;
    }
    @media (prefers-color-scheme: dark) {
      body { color: #f5f5f7; background: #161618; }
      pre, code { background: #242428 !important; }
      th, td { border-color: rgba(255,255,255,0.14) !important; }
      blockquote { background: rgba(10,132,255,0.08) !important; color: #a1a1a6 !important; }
    }
    h1, h2, h3, h4 { letter-spacing: -0.015em; font-weight: 650; }
    h2 { border-bottom: 1px solid rgba(128,128,128,0.2); padding-bottom: 0.3em; margin-top: 1.8em; }
    pre { background: #f5f6f8; padding: 14px 16px; border-radius: 10px; overflow-x: auto; font-size: 0.88em; }
    code { font-family: "SF Mono", ui-monospace, Menlo, Consolas, monospace; background: rgba(128,128,128,0.12); padding: 2px 5px; border-radius: 5px; font-size: 0.88em; }
    pre code { background: transparent; padding: 0; }
    table { width: 100%; border-collapse: collapse; margin: 1.4em 0; font-size: 0.92em; }
    th, td { border: 1px solid rgba(128,128,128,0.22); padding: 8px 12px; text-align: left; }
    th { background: rgba(128,128,128,0.08); font-weight: 600; }
    blockquote { margin: 1.2em 0; padding: 8px 16px; border-left: 3px solid #007aff; background: rgba(0,122,255,0.05); border-radius: 0 8px 8px 0; color: #555; }
    img { max-width: 100%; border-radius: 8px; }
${INLINE_MATH_TYPOGRAPHY_CSS}
  </style>
</head>
<body>
${inlinedBody}
</body>
</html>`;
  const blob = new Blob([fullHtml], { type: "text/html;charset=utf-8" });
  triggerBlobDownload(blob, `${stem}.html`);
}

export function printDocumentAsPdf(htmlBody: string, filename: string): void {
  const stem = filename.replace(/\.[^.]+$/, "") || "Document";
  const safeTitle = escapeHtml(stem);
  const win = window.open("", "_blank", "width=900,height=720");
  if (!win) {
    window.print();
    return;
  }
  win.document.write(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>${safeTitle}</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI", sans-serif;
      max-width: 740px;
      margin: 24px auto;
      padding: 0 20px;
      line-height: 1.7;
      color: #111;
    }
    h2 { border-bottom: 1px solid #ddd; padding-bottom: 4px; }
    pre { background: #f4f5f7; padding: 12px; border-radius: 8px; overflow-x: auto; font-size: 12px; }
    code { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 0.9em; }
    table { width: 100%; border-collapse: collapse; margin: 14px 0; font-size: 13px; }
    th, td { border: 1px solid #ccc; padding: 6px 10px; text-align: left; }
    th { background: #f3f4f6; }
    blockquote { border-left: 3px solid #007aff; margin: 12px 0; padding: 4px 14px; color: #555; }
    img { max-width: 100%; }
${INLINE_MATH_TYPOGRAPHY_CSS}
    @media print {
      body { margin: 0; max-width: none; }
      pre, table, blockquote { break-inside: avoid; }
    }
  </style>
</head>
<body>
${htmlBody}
<script>
  window.onload = function() { setTimeout(function() { window.print(); }, 250); };
</script>
</body>
</html>`);
  win.document.close();
}

export async function downloadExportZip(config: ServerConfig, taskIds?: string[]): Promise<void> {
  const query = taskIds && taskIds.length > 0 ? `?ids=${encodeURIComponent(taskIds.join(","))}` : "";
  const res = await authorizedFetch(config, `/api/tasks/export-zip${query}`);
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, "批量导出失败"));
  }
  const blob = await res.blob();
  triggerBlobDownload(blob, "markitdown-export.zip");
}

export async function fetchSourceBlobUrl(
  config: ServerConfig,
  taskId: string,
  streamTicket?: string | null,
): Promise<{ url: string; contentType: string; blob: Blob }> {
  const enterpriseMode = Boolean(streamTicket) || hasJwtSession(config.baseUrl);
  let res: Response;

  if (enterpriseMode) {
    let ticket = getActiveStreamTicket(config.baseUrl, streamTicket);
    if (!ticket) {
      const issued = await fetchStreamTicket(config);
      useAuthStore.getState().setStreamTicket(issued.ticket, issued.expires_in, config.baseUrl);
      ticket = issued.ticket;
    }

    res = await fetch(getSourceUrl(config, taskId, ticket));
    if (res.status === 401) {
      const renewed = await fetchStreamTicket(config);
      useAuthStore.getState().setStreamTicket(renewed.ticket, renewed.expires_in, config.baseUrl);
      res = await fetch(getSourceUrl(config, taskId, renewed.ticket));
    }
  } else {
    res = await authorizedFetch(config, `/api/tasks/${encodeURIComponent(taskId)}/source`);
  }

  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, "加载原文件失败"));
  }
  const blob = await res.blob();
  return {
    url: URL.createObjectURL(blob),
    contentType: res.headers.get("content-type") || blob.type || "application/octet-stream",
    blob,
  };
}
