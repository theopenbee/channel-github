export const DEFAULT_API_URL = "https://api.github.com";

const REQUEST_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const PAGE_SIZE = 100;
export const MAX_PAGES = 10;
const MAX_CACHED = 200;
const USER_AGENT = "openbee-channel-github";
const API_VERSION = "2022-11-28";
const JSON_ACCEPT = "application/vnd.github+json";
const FULL_ACCEPT = "application/vnd.github.full+json";

export interface User {
  login: string;
  type?: string;
}

export interface Label {
  name: string;
}

export interface Issue {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: string;
  html_url: string;
  user: User | null;
  labels: (Label | string)[];
  created_at: string;
  updated_at: string;
  pull_request?: unknown;
}

export interface Comment {
  id: number;
  body: string | null;
  html_url: string;
  issue_url: string;
  user: User | null;
  created_at: string;
  updated_at: string;
}

export interface IssueEvent {
  event: string;
  actor: User | null;
  label?: Label;
}

export type ReactionTarget = { issue: number } | { comment: number };

export class GitHubApiError extends Error {
  readonly status: number;
  readonly retryAfterMs: number;
  readonly timedOut: boolean;

  constructor(message: string, status = 0, retryAfterMs = 0, timedOut = false) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.timedOut = timedOut;
  }

  get authFailed(): boolean {
    return this.status === 401;
  }

  get rateLimited(): boolean {
    return this.retryAfterMs > 0;
  }

  get retryable(): boolean {
    return this.status === 0 || this.status >= 500;
  }
}

export class MediaTooLargeError extends GitHubApiError {}

interface Cached {
  etag: string;
  data: unknown;
  next: string | null;
}

interface ApiResult {
  data: unknown;
  next: string | null;
}

function withTimeout(ms: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function nextLink(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(",")) {
    const m = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (m) return m[1];
  }
  return null;
}

function rateLimitWait(res: Response, message: string): number {
  const retryAfter = Number(res.headers.get("retry-after") ?? "");
  if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000;
  if (res.status !== 403 && res.status !== 429) return 0;
  if (res.headers.get("x-ratelimit-remaining") === "0") {
    const reset = Number(res.headers.get("x-ratelimit-reset") ?? "");
    if (!Number.isFinite(reset) || reset <= 0) return 60_000;
    return Math.max(1000, reset * 1000 - Date.now());
  }
  return res.status === 429 || /rate limit/i.test(message) ? 60_000 : 0;
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && err.name === "TimeoutError";
}

async function readLimited(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (maxBytes > 0 && total > maxBytes) {
      await reader.cancel();
      throw new MediaTooLargeError(`image exceeds max size: more than ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

export function repoPath(repo: string): string {
  const [owner, name] = repo.split("/");
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

export class GitHubApi {
  private readonly cache = new Map<string, Cached>();
  serverTime: string | undefined;

  constructor(
    private readonly token: string,
    private readonly baseUrl: string = DEFAULT_API_URL,
  ) {}

  private url(path: string): string {
    return path.startsWith("http://") || path.startsWith("https://") ? path : this.baseUrl.replace(/\/+$/, "") + path;
  }

  private async request(method: string, path: string, opts: { body?: unknown; accept?: string; cache?: boolean; signal?: AbortSignal } = {}): Promise<ApiResult> {
    const url = this.url(path);
    const headers: Record<string, string> = {
      Accept: opts.accept ?? JSON_ACCEPT,
      Authorization: `Bearer ${this.token}`,
      "User-Agent": USER_AGENT,
      "X-GitHub-Api-Version": API_VERSION,
    };
    const cached = opts.cache ? this.cache.get(url) : undefined;
    if (cached) headers["If-None-Match"] = cached.etag;
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: withTimeout(REQUEST_TIMEOUT_MS, opts.signal),
      });
    } catch (err) {
      throw new GitHubApiError(`${method} ${path}: ${err instanceof Error ? err.message : String(err)}`, 0, 0, isTimeout(err));
    }
    const date = res.headers.get("date");
    if (date) {
      const t = Date.parse(date);
      if (Number.isFinite(t)) this.serverTime = new Date(t).toISOString();
    }
    if (res.status === 304 && cached) {
      await res.body?.cancel();
      return { data: cached.data, next: cached.next };
    }
    if (!res.ok) {
      const text = (await res.text()).slice(0, 300);
      let message = text;
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? text;
      } catch {}
      throw new GitHubApiError(`${method} ${path}: http ${res.status}: ${message}`, res.status, rateLimitWait(res, message));
    }
    const text = await res.text();
    const data: unknown = text ? JSON.parse(text) : null;
    const next = nextLink(res.headers.get("link"));
    const etag = res.headers.get("etag");
    if (opts.cache && etag) {
      this.cache.delete(url);
      this.cache.set(url, { etag, data, next });
      if (this.cache.size > MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
    }
    return { data, next };
  }

  private async pages<T>(path: string, signal?: AbortSignal): Promise<{ items: T[]; complete: boolean }> {
    const items: T[] = [];
    let url: string | null = path;
    for (let page = 0; url && page < MAX_PAGES; page++) {
      const res: ApiResult = await this.request("GET", url, { cache: true, signal });
      items.push(...((res.data as T[]) ?? []));
      url = res.next;
    }
    return { items, complete: url === null };
  }

  private async list<T>(path: string, signal?: AbortSignal): Promise<T[]> {
    return (await this.pages<T>(path, signal)).items;
  }

  async viewer(signal?: AbortSignal): Promise<User> {
    return (await this.request("GET", "/user", { signal })).data as User;
  }

  async repo(repo: string, signal?: AbortSignal): Promise<{ full_name: string }> {
    return (await this.request("GET", repoPath(repo), { signal })).data as { full_name: string };
  }

  issuesSince(repo: string, since: string, signal?: AbortSignal) {
    const q = new URLSearchParams({ state: "all", sort: "updated", direction: "asc", since, per_page: String(PAGE_SIZE) });
    return this.pages<Issue>(`${repoPath(repo)}/issues?${q}`, signal);
  }

  commentsSince(repo: string, since: string, signal?: AbortSignal) {
    const q = new URLSearchParams({ sort: "updated", direction: "asc", since, per_page: String(PAGE_SIZE) });
    return this.pages<Comment>(`${repoPath(repo)}/issues/comments?${q}`, signal);
  }

  labeledOpenIssues(repo: string, label: string, signal?: AbortSignal) {
    const q = new URLSearchParams({ state: "open", labels: label, per_page: String(PAGE_SIZE) });
    return this.list<Issue>(`${repoPath(repo)}/issues?${q}`, signal);
  }

  issueComments(repo: string, number: number, signal?: AbortSignal) {
    const q = new URLSearchParams({ per_page: String(PAGE_SIZE) });
    return this.list<Comment>(`${repoPath(repo)}/issues/${number}/comments?${q}`, signal);
  }

  issueEvents(repo: string, number: number, signal?: AbortSignal) {
    const q = new URLSearchParams({ per_page: String(PAGE_SIZE) });
    return this.list<IssueEvent>(`${repoPath(repo)}/issues/${number}/events?${q}`, signal);
  }

  async issue(repo: string, number: number, signal?: AbortSignal): Promise<Issue> {
    return (await this.request("GET", `${repoPath(repo)}/issues/${number}`, { signal })).data as Issue;
  }

  async issueHtml(repo: string, number: number, signal?: AbortSignal): Promise<string> {
    const data = (await this.request("GET", `${repoPath(repo)}/issues/${number}`, { accept: FULL_ACCEPT, signal })).data as { body_html?: string };
    return data.body_html ?? "";
  }

  async commentHtml(repo: string, id: number, signal?: AbortSignal): Promise<string> {
    const data = (await this.request("GET", `${repoPath(repo)}/issues/comments/${id}`, { accept: FULL_ACCEPT, signal })).data as { body_html?: string };
    return data.body_html ?? "";
  }

  async permission(repo: string, login: string, signal?: AbortSignal): Promise<string> {
    const data = (await this.request("GET", `${repoPath(repo)}/collaborators/${encodeURIComponent(login)}/permission`, { signal })).data as { permission?: string };
    return data.permission ?? "none";
  }

  async createComment(repo: string, number: number, body: string, signal?: AbortSignal): Promise<number> {
    const data = (await this.request("POST", `${repoPath(repo)}/issues/${number}/comments`, { body: { body }, signal })).data as { id: number };
    return data.id;
  }

  async react(repo: string, target: ReactionTarget, content: string, signal?: AbortSignal): Promise<void> {
    const path = "issue" in target ? `${repoPath(repo)}/issues/${target.issue}/reactions` : `${repoPath(repo)}/issues/comments/${target.comment}/reactions`;
    await this.request("POST", path, { body: { content }, signal });
  }

  async download(url: string, maxBytes: number, signal?: AbortSignal): Promise<{ data: Uint8Array; contentType: string }> {
    let res: Response;
    try {
      res = await fetch(url, { headers: { "User-Agent": USER_AGENT }, signal: withTimeout(DOWNLOAD_TIMEOUT_MS, signal) });
    } catch (err) {
      throw new GitHubApiError(`download: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new GitHubApiError(`download: http ${res.status}`, res.status);
    }
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.startsWith("text/html")) {
      await res.body?.cancel();
      throw new GitHubApiError("download: got an HTML page instead of an image", res.status);
    }
    const length = Number(res.headers.get("content-length") ?? "");
    if (maxBytes > 0 && Number.isFinite(length) && length > maxBytes) {
      await res.body?.cancel();
      throw new MediaTooLargeError(`image exceeds max size: ${length} bytes (max ${maxBytes})`);
    }
    return { data: await readLimited(res, maxBytes), contentType };
  }
}
