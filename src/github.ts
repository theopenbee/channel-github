import { ConfigError, type Attachment, type ChannelContext, type ChannelDefinition, type InboundMessage, type SendRequest } from "@theopenbee/channel-sdk";

import { DEFAULT_API_URL, GitHubApi, GitHubApiError, MediaTooLargeError, type Comment, type Issue, type ReactionTarget } from "./api.js";
import {
  BOT_MARKER,
  commentInbound,
  errorText,
  hasLabel,
  introInbound,
  isBotUser,
  isOwnComment,
  issueKey,
  issueNumber,
  loginOf,
  mentions,
  normalizeRepo,
  observedComment,
  observedIssue,
  parseDuration,
  retry,
  safeExtension,
  sleep,
  splitBody,
  stripMention,
  timeOf,
  type Resolved,
} from "./helpers.js";
import { imagesInHtml, isUploadedImage, mayHaveUploads } from "./images.js";
import { detectMime, extensionFromMime, mediaTypeFromMime } from "./mime.js";
import { State, type RepoCursor } from "./state.js";

export const DEFAULT_LABEL = "openbee";
export const DEFAULT_POLL_INTERVAL_MS = 30_000;
export const DEFAULT_MAX_MEDIA_SIZE = 50 * 1024 * 1024;
export const REACTION = "eyes";
export const GRACE_MS = 10 * 60_000;
export const TRUST_TTL_MS = 10 * 60_000;
export const MAX_IMAGES = 10;

const MAX_RATE_LIMIT_WAIT_MS = 60 * 60_000;
const TRUSTED_PERMISSIONS = new Set(["admin", "write"]);

export interface GitHubConfig {
  token: string;
  repos: string[];
  labelName: string;
  allowedUsers: string[];
  observeActivity: boolean;
  pollIntervalMs: number;
  maxMediaSize: number;
  apiUrl: string;
}

export interface Timings {
  retryAttempts: number;
  retryDelayMs: number;
}

export interface GitHubOptions {
  timings?: Partial<Timings>;
  acceptImage?: (url: string) => boolean;
}

const DEFAULT_TIMINGS: Timings = { retryAttempts: 3, retryDelayMs: 500 };

function stringValue(raw: Record<string, unknown>, key: string): string {
  const value = raw[key];
  return typeof value === "string" ? value.trim() : "";
}

function listValue(raw: Record<string, unknown>, key: string): string[] {
  const value = raw[key];
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean);
}

export function readConfig(raw: Record<string, unknown>): GitHubConfig {
  const token = stringValue(raw, "token");
  if (!token) throw new ConfigError("token is required; create one at https://github.com/settings/personal-access-tokens");
  const repos: string[] = [];
  for (const value of listValue(raw, "repos")) {
    const repo = normalizeRepo(value);
    if (!repo) throw new ConfigError(`repos: ${JSON.stringify(value)} is not owner/repo`);
    const key = repo.toLowerCase();
    if (!repos.includes(key)) repos.push(key);
  }
  if (repos.length === 0) throw new ConfigError("repos is required; list the repositories to watch as owner/repo");
  let pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
  const interval = stringValue(raw, "poll_interval");
  if (interval) {
    const parsed = parseDuration(interval);
    if (parsed === undefined || parsed <= 0) throw new ConfigError(`poll_interval ${JSON.stringify(interval)} is not a duration such as 30s or 1m`);
    pollIntervalMs = parsed;
  }
  const maxMediaSize = raw.max_media_size;
  return {
    token,
    repos,
    labelName: stringValue(raw, "label_name") || DEFAULT_LABEL,
    allowedUsers: [...new Set(listValue(raw, "allowed_users").map((u) => u.replace(/^@/, "").toLowerCase()))],
    observeActivity: raw.observe_activity === true,
    pollIntervalMs,
    maxMediaSize: typeof maxMediaSize === "number" && Number.isInteger(maxMediaSize) && maxMediaSize > 0 ? maxMediaSize : DEFAULT_MAX_MEDIA_SIZE,
    apiUrl: stringValue(raw, "api_url") || DEFAULT_API_URL,
  };
}

function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function later(a: string, b: string): string {
  return (timeOf(b) ?? 0) > (timeOf(a) ?? 0) ? isoSeconds(timeOf(b)!) : a;
}

function overlap(since: string): string {
  return isoSeconds((timeOf(since) ?? Date.now()) - GRACE_MS);
}

function isTransient(err: unknown): boolean {
  if (!(err instanceof GitHubApiError)) return false;
  return err.retryable || err.rateLimited;
}

export function parseScope(chatId: string, scope: string): { repo: string; number: number } {
  const repo = normalizeRepo(chatId);
  const number = Number(scope);
  if (!repo || !Number.isInteger(number) || number <= 0) throw new Error(`not a GitHub issue session: ${chatId}:${scope}`);
  return { repo: repo.toLowerCase(), number };
}

export function createGitHubChannel(options: GitHubOptions = {}): ChannelDefinition {
  const timings: Timings = { ...DEFAULT_TIMINGS, ...options.timings };
  const acceptImage = options.acceptImage ?? isUploadedImage;
  let api: GitHubApi | undefined;

  return {
    async start(ctx: ChannelContext) {
      const cfg = readConfig(ctx.config);
      const client = new GitHubApi(cfg.token, cfg.apiUrl);
      api = client;
      const state = new State(ctx.dataDir);
      await state.load();
      for (const repo of [...state.repos.keys()]) if (!cfg.repos.includes(repo)) state.repos.delete(repo);
      const allowed = new Set(cfg.allowedUsers);
      let viewer = "";

      try {
        viewer = (await client.viewer()).login;
        ctx.log.info("github connected", { login: viewer, repos: cfg.repos.join(","), label: cfg.labelName });
      } catch (err) {
        if (err instanceof GitHubApiError && err.authFailed) throw new ConfigError(`GitHub rejected the token: ${err.message}`);
        ctx.log.warn("github login check failed; polling anyway", { error: errorText(err) });
      }
      for (const repo of cfg.repos) {
        try {
          await client.repo(repo);
        } catch (err) {
          if (err instanceof GitHubApiError && (err.status === 404 || err.authFailed)) {
            throw new ConfigError(`${repo} was not found, or the token cannot read it`);
          }
          ctx.log.warn("github repository check failed", { repo, error: errorText(err) });
        }
      }

      const controller = new AbortController();
      const signal = controller.signal;
      const trust = new Map<string, { trusted: boolean; at: number }>();
      const labelers = new Map<string, boolean>();

      const dispatch = (message: InboundMessage) => {
        if (!signal.aborted) ctx.dispatch(message);
      };

      const react = (repo: string, target: ReactionTarget) => {
        retry(() => client.react(repo, target, REACTION, signal), timings.retryAttempts, timings.retryDelayMs, signal, isTransient).catch((err) => {
          if (!signal.aborted) ctx.log.warn("add reaction failed", { repo, error: errorText(err) });
        });
      };

      const trusted = async (repo: string, login: string): Promise<boolean> => {
        const who = login.toLowerCase();
        if (viewer && who === viewer.toLowerCase()) return true;
        if (allowed.has(who)) return true;
        const key = `${repo} ${who}`;
        const hit = trust.get(key);
        if (hit && Date.now() - hit.at < TRUST_TTL_MS) return hit.trusted;
        let ok: boolean;
        try {
          ok = TRUSTED_PERMISSIONS.has(await client.permission(repo, login, signal));
        } catch (err) {
          if (isTransient(err)) throw err;
          ctx.log.warn("permission check failed; treating the user as untrusted", { repo, login, error: errorText(err) });
          return false;
        }
        trust.set(key, { trusted: ok, at: Date.now() });
        if (!ok) ctx.log.debug("ignoring a request from a user without write access", { repo, login });
        return ok;
      };

      const labeledByTrusted = async (repo: string, issue: Issue): Promise<boolean> => {
        const key = `${issueKey(repo, issue.number)} ${issue.updated_at}`;
        const hit = labelers.get(key);
        if (hit !== undefined) return hit;
        const want = cfg.labelName.toLowerCase();
        const events = await client.issueEvents(repo, issue.number, signal);
        const last = events.filter((e) => e.event === "labeled" && e.label?.name.toLowerCase() === want).at(-1);
        const ok = !!last?.actor && !isBotUser(last.actor) && (await trusted(repo, last.actor.login));
        if (!ok) ctx.log.debug("ignoring a label added by someone without write access", { repo, number: issue.number, actor: loginOf(last?.actor) });
        labelers.set(key, ok);
        if (labelers.size > 1000) labelers.delete(labelers.keys().next().value!);
        return ok;
      };

      const saveImage = async (url: string, name: string): Promise<Attachment | undefined> => {
        try {
          const { data, contentType } = await retry(() => client.download(url, cfg.maxMediaSize, signal), timings.retryAttempts, timings.retryDelayMs, signal, (err) => {
            return !(err instanceof MediaTooLargeError) && (!(err instanceof GitHubApiError) || err.retryable);
          });
          const mime = contentType && contentType.startsWith("image/") ? contentType : detectMime(data, name);
          const path = await ctx.saveMedia(data, safeExtension(name) || extensionFromMime(mime));
          return { type: mediaTypeFromMime(mime), path, name };
        } catch (err) {
          if (!signal.aborted) ctx.log.warn("download image failed", { error: errorText(err) });
          return undefined;
        }
      };

      const resolve = async (markdown: string, html: () => Promise<string>): Promise<Resolved> => {
        const text = stripMention(markdown.trim(), viewer);
        if (!mayHaveUploads(text)) return { text, attachments: [] };
        let refs;
        try {
          refs = imagesInHtml(await html(), acceptImage).slice(0, MAX_IMAGES);
        } catch (err) {
          if (isTransient(err)) throw err;
          ctx.log.warn("fetch rendered body failed", { error: errorText(err) });
          return { text, attachments: [] };
        }
        const attachments: Attachment[] = [];
        for (const ref of refs) {
          if (signal.aborted) break;
          const a = await saveImage(ref.url, ref.name);
          if (a) attachments.push(a);
        }
        return { text, attachments };
      };

      const introduce = async (repo: string, issue: Issue, trigger?: Comment): Promise<void> => {
        const all = await client.issueComments(repo, issue.number, signal);
        const visible = all.filter((c) => !isOwnComment(c.body) && !isBotUser(c.user));
        let context = visible.filter((c) => !trigger || c.id !== trigger.id);
        if (trigger) {
          const at = visible.findIndex((c) => c.id === trigger.id);
          context = at >= 0 ? visible.slice(0, at) : context.filter((c) => (timeOf(c.created_at) ?? 0) <= (timeOf(trigger.created_at) ?? 0));
        }
        const body = await resolve(issue.body ?? "", () => client.issueHtml(repo, issue.number, signal));
        const resolvedTrigger = trigger ? { comment: trigger, body: await resolve(trigger.body ?? "", () => client.commentHtml(repo, trigger.id, signal)) } : undefined;
        if (signal.aborted) throw new Error("cancelled");
        dispatch(introInbound(repo, issue, body, context, resolvedTrigger));
        state.introduced.add(issueKey(repo, issue.number));
        for (const c of trigger ? [...context, trigger] : all) state.comments.add(String(c.id));
        react(repo, trigger ? { comment: trigger.id } : { issue: issue.number });
      };

      const handleIssue = async (repo: string, issue: Issue, settled: string): Promise<void> => {
        const id = String(issue.id);
        const labeled = issue.state === "open" && hasLabel(issue, cfg.labelName);
        const introduced = state.introduced.has(issueKey(repo, issue.number));
        const fresh = !state.issues.has(id) && (timeOf(issue.created_at) ?? 0) >= (timeOf(settled) ?? 0) - GRACE_MS;
        if (labeled && !introduced && (await labeledByTrusted(repo, issue))) {
          await introduce(repo, issue);
          state.issues.add(id);
          return;
        }
        if (!fresh) return;
        if (!isBotUser(issue.user)) {
          if (!introduced && mentions(issue.body, viewer) && (await trusted(repo, loginOf(issue.user)))) {
            await introduce(repo, issue);
          } else if (cfg.observeActivity) {
            ctx.observe(observedIssue(repo, issue));
          }
        }
        state.issues.add(id);
      };

      const handleComment = async (repo: string, comment: Comment, settled: string, issues: Map<number, Issue>): Promise<void> => {
        const id = String(comment.id);
        if (state.comments.has(id)) return;
        if ((timeOf(comment.created_at) ?? 0) < (timeOf(settled) ?? 0) - GRACE_MS) return;
        const number = issueNumber(comment);
        if (isOwnComment(comment.body) || isBotUser(comment.user) || number === undefined) {
          state.comments.add(id);
          return;
        }
        let issue = issues.get(number);
        if (!issue) {
          issue = await client.issue(repo, number, signal);
          issues.set(number, issue);
        }
        const labeled = issue.state === "open" && hasLabel(issue, cfg.labelName);
        if ((labeled || mentions(comment.body, viewer)) && (await trusted(repo, loginOf(comment.user)))) {
          if (!state.introduced.has(issueKey(repo, number))) {
            await introduce(repo, issue, comment);
          } else {
            const body = await resolve(comment.body ?? "", () => client.commentHtml(repo, comment.id, signal));
            if (signal.aborted) throw new Error("cancelled");
            dispatch(commentInbound(repo, issue, comment, body));
            react(repo, { comment: comment.id });
          }
        } else if (cfg.observeActivity) {
          ctx.observe(observedComment(repo, issue, comment));
        }
        state.comments.add(id);
      };

      const guarded = async (what: string, repo: string, seen: { add(id: string): unknown }, id: number, fn: () => Promise<void>): Promise<void> => {
        try {
          await fn();
        } catch (err) {
          if (signal.aborted || isTransient(err)) throw err;
          ctx.log.error(`skipping ${what} after an error`, { repo, id, error: errorText(err) });
          seen.add(String(id));
        }
      };

      const pollRepo = async (repo: string): Promise<void> => {
        const cursor = state.repos.get(repo);
        if (!cursor) {
          const baseline = client.serverTime ?? isoSeconds(Date.now());
          for (const issue of await client.labeledOpenIssues(repo, cfg.labelName, signal)) {
            if (signal.aborted) return;
            await guarded("issue", repo, state.issues, issue.id, () => handleIssue(repo, issue, baseline));
          }
          if (signal.aborted) return;
          const start = isoSeconds(timeOf(baseline) ?? Date.now());
          state.repos.set(repo, { issues_since: start, comments_since: start, issues_settled: start, comments_settled: start });
          return;
        }
        const next: RepoCursor = { ...cursor };
        const issuesSettled = cursor.issues_settled ?? cursor.issues_since;
        const commentsSettled = cursor.comments_settled ?? cursor.comments_since;
        const from = (since: string, settled: string) => (since === settled ? overlap(since) : since);
        const byNumber = new Map<number, Issue>();
        try {
          const issues = await client.issuesSince(repo, from(cursor.issues_since, issuesSettled), signal);
          for (const issue of issues.items) {
            if (signal.aborted) return;
            byNumber.set(issue.number, issue);
            await guarded("issue", repo, state.issues, issue.id, () => handleIssue(repo, issue, issuesSettled));
            next.issues_since = later(next.issues_since, issue.updated_at);
          }
          if (issues.complete) next.issues_settled = next.issues_since;
          const comments = await client.commentsSince(repo, from(cursor.comments_since, commentsSettled), signal);
          for (const comment of comments.items) {
            if (signal.aborted) return;
            await guarded("comment", repo, state.comments, comment.id, () => handleComment(repo, comment, commentsSettled, byNumber));
            next.comments_since = later(next.comments_since, comment.updated_at);
          }
          if (comments.complete) next.comments_settled = next.comments_since;
        } finally {
          state.repos.set(repo, next);
        }
      };

      const save = async () => {
        try {
          await state.save();
        } catch (err) {
          ctx.log.error("save state failed", { error: errorText(err) });
        }
      };

      const tick = async () => {
        if (!viewer) viewer = (await client.viewer(signal)).login;
        for (const repo of cfg.repos) {
          if (signal.aborted) return;
          try {
            await pollRepo(repo);
          } catch (err) {
            if (err instanceof GitHubApiError && err.rateLimited) throw err;
            if (!signal.aborted) ctx.log.error("poll failed", { repo, error: errorText(err) });
          } finally {
            await save();
          }
        }
      };

      const loop = (async () => {
        await sleep(0, signal);
        while (!signal.aborted) {
          let wait = cfg.pollIntervalMs;
          try {
            await tick();
          } catch (err) {
            if (signal.aborted) break;
            if (err instanceof GitHubApiError && err.rateLimited) {
              wait = Math.min(Math.max(err.retryAfterMs, cfg.pollIntervalMs), MAX_RATE_LIMIT_WAIT_MS);
              ctx.log.warn("github rate limit hit; pausing", { wait_ms: wait, error: err.message });
            } else {
              ctx.log.error("poll failed", { error: errorText(err) });
            }
          }
          await sleep(wait, signal);
        }
      })();

      return {
        stop: async () => {
          controller.abort();
          await loop;
          await save();
        },
      };
    },

    async send(msg: SendRequest, ctx: ChannelContext, signal: AbortSignal) {
      const client = api;
      if (!client) throw new Error("github channel is not started");
      if (msg.media?.path) {
        throw new Error("GitHub's API cannot attach files to issue comments; send the text, or a link to the file, instead");
      }
      const content = msg.content ?? "";
      if (!content.trim()) throw new Error("nothing to send");
      const { repo, number } = parseScope(msg.chat_id, msg.session_scope);
      let first: number | undefined;
      for (const part of splitBody(content)) {
        const id = await retry(() => client.createComment(repo, number, `${BOT_MARKER}\n${part}`, signal), timings.retryAttempts, timings.retryDelayMs, signal, (err) => err instanceof GitHubApiError && err.status === 0 && !err.timedOut);
        first ??= id;
        ctx.log.debug("comment posted", { repo, number, comment_id: id });
      }
      return { platform_message_id: String(first) };
    },
  };
}
