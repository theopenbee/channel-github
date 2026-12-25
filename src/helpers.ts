import type { Attachment, InboundMessage, ObservedMessage } from "@theopenbee/channel-sdk";

import type { Comment, Issue, User } from "./api.js";

export const BOT_MARKER = "<!-- openbee -->";
export const MAX_COMMENT_LENGTH = 65_000;
export const CONTEXT_COMMENTS = 20;
export const CONTEXT_COMMENT_LENGTH = 2000;

export interface Resolved {
  text: string;
  attachments: Attachment[];
}

const UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  "µs": 1e-3,
  "μs": 1e-3,
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
};

export function parseDuration(value: string): number | undefined {
  const s = value.trim();
  if (!s) return undefined;
  const re = /(\d+(?:\.\d*)?|\.\d+)(ns|us|µs|μs|ms|s|m|h)/y;
  let total = 0;
  let pos = 0;
  while (pos < s.length) {
    re.lastIndex = pos;
    const m = re.exec(s);
    if (!m) return undefined;
    total += Number(m[1]) * UNIT_MS[m[2]];
    pos = re.lastIndex;
  }
  return total;
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function normalizeRepo(value: string): string | undefined {
  const s = value.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  if (!REPO_RE.test(s)) return undefined;
  return s;
}

export function isOwnComment(body: string | null | undefined): boolean {
  return (body ?? "").trimStart().startsWith(BOT_MARKER);
}

export function isBotUser(user: User | null | undefined): boolean {
  return user?.type === "Bot";
}

export function loginOf(user: User | null | undefined): string {
  return user?.login || "ghost";
}

export function hasLabel(issue: Issue, label: string): boolean {
  const want = label.toLowerCase();
  return issue.labels.some((l) => (typeof l === "string" ? l : l.name).toLowerCase() === want);
}

export function kindOf(issue: Issue): "issue" | "pull_request" {
  return issue.pull_request ? "pull_request" : "issue";
}

export function issueNumber(comment: Comment): number | undefined {
  const m = /\/issues\/(\d+)$/.exec(comment.issue_url);
  return m ? Number(m[1]) : undefined;
}

export function visibleText(text: string): string {
  const out: string[] = [];
  let fence = "";
  for (const line of text.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/)) {
    const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = "";
      continue;
    }
    if (m) {
      fence = m[1];
      continue;
    }
    if (/^\s{0,3}>/.test(line)) continue;
    out.push(line.replace(/`+[^`]*`+/g, ""));
  }
  return out.join("\n");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mentionPattern(login: string, flags: string): RegExp {
  return new RegExp(`(^|[^A-Za-z0-9_/.\\-])@${escapeRegExp(login)}(?![A-Za-z0-9_/-])`, flags);
}

export function mentions(text: string | null | undefined, login: string): boolean {
  if (!text || !login) return false;
  return mentionPattern(login, "i").test(visibleText(text));
}

export function stripMention(text: string, login: string): string {
  if (!login) return text;
  const stripped = text.replace(new RegExp(mentionPattern(login, "").source + "[,:，：]?[^\\S\\n]*", "gi"), "$1").trim();
  return stripped || text;
}

export function timeOf(iso: string): number | undefined {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : undefined;
}

export function issueKey(repo: string, number: number): string {
  return `${repo}#${number}`;
}

function title(repo: string, issue: Issue): string {
  const kind = kindOf(issue) === "pull_request" ? "pull request" : "issue";
  return `${kind} ${repo}#${issue.number}: ${issue.title}`;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function issueContext(repo: string, issue: Issue, comment?: Comment): Record<string, unknown> {
  const context: Record<string, unknown> = { repo, number: issue.number, kind: kindOf(issue), title: issue.title, url: issue.html_url };
  if (comment) context.comment_url = comment.html_url;
  return context;
}

function inbound(repo: string, issue: Issue, fields: Omit<InboundMessage, "chat_id" | "session_scope">): InboundMessage {
  const message: InboundMessage = { chat_id: repo, session_scope: String(issue.number), ...fields };
  if (message.time === undefined) delete message.time;
  if (message.attachments?.length === 0) delete message.attachments;
  return message;
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + "…" : text;
}

export function introText(repo: string, issue: Issue, body: string, comments: Comment[], trigger?: { comment: Comment; body: string }): string {
  let out = `${capitalize(title(repo, issue))}\n${issue.html_url}`;
  if (body.trim()) out += "\n\n" + body.trim();
  if (comments.length > 0) {
    const shown = comments.slice(-CONTEXT_COMMENTS);
    out += `\n\n---\nComments (${comments.length}):`;
    if (shown.length < comments.length) out += `\n\n(${comments.length - shown.length} earlier comments omitted)`;
    for (const c of shown) out += `\n\n[${loginOf(c.user)}]: ${clip((c.body ?? "").trim(), CONTEXT_COMMENT_LENGTH)}`;
  }
  if (trigger) out += `\n\n---\n[${loginOf(trigger.comment.user)}]: ${trigger.body.trim()}`;
  return out;
}

export function introInbound(repo: string, issue: Issue, body: Resolved, comments: Comment[], trigger?: { comment: Comment; body: Resolved }): InboundMessage {
  const author = trigger ? trigger.comment.user : issue.user;
  return inbound(repo, issue, {
    sender_id: loginOf(author),
    message_id: trigger ? `comment:${trigger.comment.id}` : `issue:${issue.id}`,
    text: introText(repo, issue, body.text, comments, trigger && { comment: trigger.comment, body: trigger.body.text }),
    attachments: [...body.attachments, ...(trigger?.body.attachments ?? [])],
    context: issueContext(repo, issue, trigger?.comment),
    time: timeOf(trigger ? trigger.comment.created_at : issue.created_at) ?? Date.now(),
  });
}

export function commentInbound(repo: string, issue: Issue, comment: Comment, body: Resolved): InboundMessage {
  return inbound(repo, issue, {
    sender_id: loginOf(comment.user),
    message_id: `comment:${comment.id}`,
    text: body.text,
    attachments: body.attachments,
    context: issueContext(repo, issue, comment),
    time: timeOf(comment.created_at),
  });
}

function observed(repo: string, issue: Issue, user: User | null, fields: Pick<ObservedMessage, "message_id" | "text" | "time" | "context">): ObservedMessage {
  const message: ObservedMessage = { chat_id: repo, chat_name: repo, sender_id: loginOf(user), sender_name: loginOf(user), ...fields };
  if (message.time === undefined) delete message.time;
  return message;
}

export function observedIssue(repo: string, issue: Issue): ObservedMessage {
  const body = (issue.body ?? "").trim();
  return observed(repo, issue, issue.user, {
    message_id: `issue:${issue.id}`,
    text: `Opened ${title(repo, issue)}` + (body ? "\n\n" + body : ""),
    time: timeOf(issue.created_at),
    context: issueContext(repo, issue),
  });
}

export function observedComment(repo: string, issue: Issue, comment: Comment): ObservedMessage {
  return observed(repo, issue, comment.user, {
    message_id: `comment:${comment.id}`,
    text: `Commented on ${title(repo, issue)}\n\n${(comment.body ?? "").trim()}`,
    time: timeOf(comment.created_at),
    context: issueContext(repo, issue, comment),
  });
}

export function splitBody(text: string, max = MAX_COMMENT_LENGTH): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = max;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest || parts.length === 0) parts.push(rest);
  return parts;
}

export function safeExtension(name: string): string {
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(name);
  return m ? "." + m[1].toLowerCase() : "";
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

export async function retry<T>(
  fn: () => Promise<T>,
  attempts: number,
  delayMs: number,
  signal?: AbortSignal,
  shouldRetry?: (err: unknown) => boolean,
): Promise<T> {
  let delay = delayMs;
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts || signal?.aborted || (shouldRetry && !shouldRetry(err))) throw err;
    }
    await sleep(delay, signal);
    if (signal?.aborted) throw new Error("cancelled");
    delay *= 2;
  }
}
