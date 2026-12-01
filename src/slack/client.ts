import { createHash } from "node:crypto";
import { ErrorCode, WebClient } from "@slack/web-api";
import { getUserAgent } from "../lib/version.ts";
import {
  normalizeSlackWorkspaceUrl,
  slackApiUrlForWorkspace,
  slackAppOriginForWorkspace,
} from "./workspace-url.ts";

export type SlackAuth =
  | { auth_type: "standard"; token: string }
  | { auth_type: "browser"; xoxc_token: string; xoxd_cookie: string };

const DEFAULT_SLACK_API_TIMEOUT_MS = 20_000;
const DEFAULT_SLACK_RATE_LIMIT_MAX_WAIT_MS = 0;
const SLACK_EDGE_CACHE_ID = /^[ET][A-Z0-9]{8,}$/;

function getSlackApiTimeoutMs(): number {
  const raw =
    process.env.AGENT_SLACK_API_TIMEOUT_MS?.trim() || process.env.SLACK_API_TIMEOUT_MS?.trim();
  if (!raw) {
    return DEFAULT_SLACK_API_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_SLACK_API_TIMEOUT_MS;
  }
  return Math.floor(parsed);
}

function getSlackRateLimitMaxWaitMs(): number {
  const raw = process.env.AGENT_SLACK_RATE_LIMIT_MAX_WAIT_MS?.trim();
  if (!raw) {
    return DEFAULT_SLACK_RATE_LIMIT_MAX_WAIT_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_SLACK_RATE_LIMIT_MAX_WAIT_MS;
  }
  return Math.floor(parsed);
}

function slackApiTimeoutError(method: string, timeoutMs: number): Error {
  return new Error(
    `Slack API call ${method} timed out after ${timeoutMs}ms. Set AGENT_SLACK_API_TIMEOUT_MS to adjust.`,
  );
}

function slackRateLimitError(input: {
  method: string;
  retryAfterSec: number;
  maxWaitMs: number;
}): Error {
  return Object.assign(
    new Error(
      `Slack API call ${input.method} was rate limited; retry-after ${input.retryAfterSec}s exceeds AGENT_SLACK_RATE_LIMIT_MAX_WAIT_MS=${input.maxWaitMs}.`,
    ),
    { code: ErrorCode.RateLimitedError, retryAfter: input.retryAfterSec },
  );
}

export function isSlackRateLimitedError(error: unknown): boolean {
  if (!isRecord(error)) {
    return false;
  }
  if (
    error.code === ErrorCode.RateLimitedError ||
    (error.code === ErrorCode.HTTPError && error.statusCode === 429) ||
    (error.code === ErrorCode.PlatformError &&
      isRecord(error.data) &&
      (error.data.error === "ratelimited" || error.data.error === "rate_limited"))
  ) {
    return true;
  }
  const message = typeof error.message === "string" ? error.message : "";
  return (
    message === "rate_limited" ||
    message === "ratelimited" ||
    /^Slack HTTP 429 calling [A-Za-z][A-Za-z0-9_.]*$/.test(message)
  );
}

function timeoutSignal(timeoutMs: number): AbortSignal | undefined {
  return typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
}

function isAbortOrTimeoutError(error: unknown): boolean {
  if (!isRecord(error)) {
    return false;
  }
  const name = typeof error.name === "string" ? error.name : "";
  const code = typeof error.code === "string" ? error.code : "";
  return (
    name === "AbortError" ||
    name === "TimeoutError" ||
    code === "ABORT_ERR" ||
    code === "ECONNABORTED"
  );
}

export class SlackApiClient {
  private auth: SlackAuth;
  private web?: WebClient;
  private workspaceUrl?: string;

  /**
   * Workspace URL of the Enterprise Grid organization endpoint when a call
   * on this client was rerouted there by the enterprise fallback (see
   * attachEnterpriseFallback in the CLI layer). Undefined when no call has
   * been rerouted. Read by callers to note the substitution in their output
   * as `routed_via_workspace_url`.
   */
  routedViaWorkspaceUrl?: string;

  constructor(auth: SlackAuth, options?: { workspaceUrl?: string }) {
    this.auth = auth;
    this.workspaceUrl = options?.workspaceUrl
      ? normalizeSlackWorkspaceUrl(options.workspaceUrl)
      : undefined;
    if (auth.auth_type === "standard") {
      this.web = new WebClient(auth.token, {
        slackApiUrl: this.workspaceUrl
          ? slackApiUrlForWorkspace(this.workspaceUrl)
          : "https://slack.com/api/",
        allowAbsoluteUrls: false,
        timeout: getSlackApiTimeoutMs(),
        retryConfig: { retries: 0 },
        rejectRateLimitedCalls: true,
      });
    }
  }

  cacheScopeKey(): string {
    return this.credentialFingerprint();
  }

  async lookupUserByEmail(email: string, edgeCacheId?: string): Promise<Record<string, unknown>> {
    if (this.auth.auth_type === "standard") {
      return this.api("users.lookupByEmail", { email });
    }
    if (!edgeCacheId || !SLACK_EDGE_CACHE_ID.test(edgeCacheId)) {
      throw new Error("Browser email lookup requires an authenticated Slack team or enterprise ID");
    }
    const atIndex = email.lastIndexOf("@");
    if (atIndex <= 0) {
      throw new Error("Browser email lookup requires a valid email address");
    }
    return this.browserEdgeUserSearch({
      edgeCacheId,
      auth: this.auth,
      searchQuery: email.slice(0, atIndex),
    });
  }

  /**
   * One-way local identity for the exact credential scope used by Slack APIs.
   * This must never be logged or included in command output.
   */
  credentialFingerprint(): string {
    const secretTuple =
      this.auth.auth_type === "standard"
        ? [this.auth.auth_type, this.auth.token]
        : [this.auth.auth_type, this.auth.xoxc_token, this.auth.xoxd_cookie];
    return createHash("sha256").update(JSON.stringify(secretTuple), "utf8").digest("hex");
  }

  /**
   * Call a Slack API method using multipart/form-data encoding.
   * Some internal Slack APIs (e.g. saved.update) require multipart encoding
   * and silently ignore parameters sent as application/x-www-form-urlencoded.
   */
  async apiMultipart(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    if (this.auth.auth_type === "standard") {
      // Standard tokens can use the normal API path
      return this.api(method, params);
    }
    if (!this.workspaceUrl) {
      throw new Error("Browser auth requires workspace URL.");
    }
    const auth = this.auth as Extract<SlackAuth, { auth_type: "browser" }>;
    return this.browserApiMultipart({
      workspaceUrl: this.workspaceUrl,
      auth,
      method,
      params,
    });
  }

  private async browserApiMultipart(input: {
    workspaceUrl: string;
    auth: Extract<SlackAuth, { auth_type: "browser" }>;
    method: string;
    params: Record<string, unknown>;
    attempt?: number;
  }): Promise<Record<string, unknown>> {
    const attempt = input.attempt ?? 0;
    const workspaceUrl = normalizeSlackWorkspaceUrl(input.workspaceUrl);
    const url = `${workspaceUrl}/api/${input.method}`;
    const fd = new FormData();
    fd.append("token", input.auth.xoxc_token);
    for (const [k, v] of Object.entries(input.params)) {
      if (v !== undefined) {
        fd.append(k, typeof v === "object" ? JSON.stringify(v) : String(v));
      }
    }
    const timeoutMs = getSlackApiTimeoutMs();
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        redirect: "error",
        headers: {
          Cookie: `d=${encodeURIComponent(input.auth.xoxd_cookie)}`,
          Origin: slackAppOriginForWorkspace(workspaceUrl),
          "User-Agent": getUserAgent(),
        },
        body: fd,
        signal: timeoutSignal(timeoutMs),
      });
    } catch (error) {
      if (isAbortOrTimeoutError(error)) {
        throw slackApiTimeoutError(input.method, timeoutMs);
      }
      throw error;
    }

    if (response.status === 429 && attempt < 3) {
      const retryAfter = Number(response.headers.get("Retry-After") ?? "5");
      const delayMs = Math.min(Math.max(retryAfter, 1) * 1000, 30000);
      const maxWaitMs = getSlackRateLimitMaxWaitMs();
      if (delayMs > maxWaitMs) {
        throw slackRateLimitError({ method: input.method, retryAfterSec: retryAfter, maxWaitMs });
      }
      await new Promise((r) => setTimeout(r, delayMs));
      return this.browserApiMultipart({
        ...input,
        attempt: attempt + 1,
      });
    }

    const data: unknown = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(`Slack HTTP ${response.status} calling ${input.method}`);
    }
    if (!isRecord(data) || data.ok !== true) {
      const error = isRecord(data) && typeof data.error === "string" ? data.error : null;
      throw new Error(error || `Slack API error calling ${input.method}`);
    }
    return data;
  }

  async api(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    if (this.auth.auth_type === "standard") {
      if (!this.web) {
        throw new Error("WebClient not initialized");
      }
      return (await this.web.apiCall(method, params)) as unknown as Record<string, unknown>;
    }

    if (!this.workspaceUrl) {
      throw new Error(
        "Browser auth requires workspace URL. Provide --workspace-url or set SLACK_WORKSPACE_URL, or call via a Slack message URL.",
      );
    }
    return this.fetchApi({
      workspaceUrl: this.workspaceUrl,
      auth: this.auth,
      method,
      params,
      httpMethod: "POST",
    });
  }

  async apiGet(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    if (this.auth.auth_type === "browser" && !this.workspaceUrl) {
      throw new Error("Browser auth requires workspace URL.");
    }
    return this.fetchApi({
      workspaceUrl: this.workspaceUrl,
      auth: this.auth,
      method,
      params,
      httpMethod: "GET",
    });
  }

  private async fetchApi(input: {
    workspaceUrl?: string;
    auth: SlackAuth;
    method: string;
    params: Record<string, unknown>;
    httpMethod: "GET" | "POST";
    attempt?: number;
  }): Promise<Record<string, unknown>> {
    const { auth, httpMethod } = input;
    const attempt = input.attempt ?? 0;
    const workspaceUrl = input.workspaceUrl && normalizeSlackWorkspaceUrl(input.workspaceUrl);
    const apiBase = workspaceUrl
      ? auth.auth_type === "browser"
        ? `${workspaceUrl}/api/`
        : slackApiUrlForWorkspace(workspaceUrl)
      : "https://slack.com/api/";
    // Keep the method a path segment and keep credentials out of the URL.
    const url = new URL(encodeURIComponent(input.method), apiBase);
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(input.params)) {
      if (value !== undefined) {
        params.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
      }
    }
    const headers: Record<string, string> = { "User-Agent": getUserAgent() };
    if (auth.auth_type === "browser") {
      headers.Cookie = `d=${encodeURIComponent(auth.xoxd_cookie)}`;
      headers.Origin = slackAppOriginForWorkspace(workspaceUrl!);
    }
    if (httpMethod === "GET") {
      headers.Authorization = `Bearer ${auth.auth_type === "browser" ? auth.xoxc_token : auth.token}`;
      url.search = params.toString();
    } else if (auth.auth_type === "browser") {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      params.set("token", auth.xoxc_token);
    }

    const timeoutMs = getSlackApiTimeoutMs();
    let response: Response;
    try {
      response = await fetch(url.toString(), {
        method: httpMethod,
        redirect: "error",
        headers,
        body: httpMethod === "POST" ? params : undefined,
        signal: timeoutSignal(timeoutMs),
      });
    } catch (error) {
      if (isAbortOrTimeoutError(error)) {
        throw slackApiTimeoutError(input.method, timeoutMs);
      }
      throw error;
    }

    if (response.status === 429 && attempt < 3) {
      const retryAfter = Number(response.headers.get("Retry-After") ?? "5");
      const delayMs = Math.min(Math.max(retryAfter, 1) * 1000, 30000);
      const maxWaitMs = getSlackRateLimitMaxWaitMs();
      if (delayMs > maxWaitMs) {
        throw slackRateLimitError({ method: input.method, retryAfterSec: retryAfter, maxWaitMs });
      }
      await new Promise((r) => setTimeout(r, delayMs));
      return this.fetchApi({
        ...input,
        attempt: attempt + 1,
      });
    }

    const data: unknown = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(`Slack HTTP ${response.status} calling ${input.method}`);
    }
    if (!isRecord(data) || data.ok !== true) {
      const error = isRecord(data) && typeof data.error === "string" ? data.error : null;
      throw new Error(error || `Slack API error calling ${input.method}`);
    }
    return data;
  }

  private async browserEdgeUserSearch(input: {
    edgeCacheId: string;
    auth: Extract<SlackAuth, { auth_type: "browser" }>;
    searchQuery: string;
    attempt?: number;
  }): Promise<Record<string, unknown>> {
    const attempt = input.attempt ?? 0;
    const method = "users/search";
    const url = `https://edgeapi.slack.com/cache/${input.edgeCacheId}/${method}`;
    const timeoutMs = getSlackApiTimeoutMs();
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${input.auth.xoxc_token}`,
          Cookie: `d=${encodeURIComponent(input.auth.xoxd_cookie)}`,
          "Content-Type": "application/json",
          Origin: this.workspaceUrl
            ? slackAppOriginForWorkspace(this.workspaceUrl)
            : "https://app.slack.com",
          "User-Agent": getUserAgent(),
        },
        body: JSON.stringify({
          query: input.searchQuery,
          count: 25,
          include_profile_only_users: false,
          fuzz: 0,
          uax29_tokenizer: false,
          filter: "NOT deactivated",
        }),
        signal: timeoutSignal(timeoutMs),
      });
    } catch (error) {
      if (isAbortOrTimeoutError(error)) {
        throw slackApiTimeoutError(method, timeoutMs);
      }
      throw error;
    }

    if (response.status === 429 && attempt < 3) {
      const retryAfter = Number(response.headers.get("Retry-After") ?? "5");
      const delayMs = Math.min(Math.max(retryAfter, 1) * 1000, 30000);
      const maxWaitMs = getSlackRateLimitMaxWaitMs();
      if (delayMs > maxWaitMs) {
        throw slackRateLimitError({ method, retryAfterSec: retryAfter, maxWaitMs });
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return this.browserEdgeUserSearch({ ...input, attempt: attempt + 1 });
    }

    const data: unknown = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(`Slack HTTP ${response.status} calling ${method}`);
    }
    if (!isRecord(data) || data.ok !== true) {
      const error = isRecord(data) && typeof data.error === "string" ? data.error : null;
      throw new Error(error || `Slack API error calling ${method}`);
    }
    return data;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
