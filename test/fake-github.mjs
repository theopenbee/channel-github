import { createHash } from "node:crypto";
import { createServer } from "node:http";

export const TOKEN = "github_pat_test_token";
export const VIEWER = "openbee-bot";
export const REPO = "acme/app";

let nextId = 1000;

export function iso(ms = Date.now()) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function user(login, type = "User") {
  return { login, type };
}

export function issue(overrides = {}) {
  const number = overrides.number ?? 1;
  const at = overrides.created_at ?? iso(Date.now() - 3_600_000);
  return {
    id: overrides.id ?? 500 + number,
    number,
    title: "Login fails",
    body: "",
    state: "open",
    html_url: `https://github.com/${REPO}/issues/${number}`,
    user: user("alice"),
    labels: [],
    created_at: at,
    updated_at: overrides.updated_at ?? at,
    repo: REPO,
    ...overrides,
  };
}

export function comment(issueNumber, overrides = {}) {
  const id = overrides.id ?? nextId++;
  const at = overrides.created_at ?? iso();
  return {
    id,
    body: "hello",
    html_url: `https://github.com/${REPO}/issues/${issueNumber}#issuecomment-${id}`,
    issue_url: `https://api.github.com/repos/${REPO}/issues/${issueNumber}`,
    user: user("alice"),
    created_at: at,
    updated_at: overrides.updated_at ?? at,
    repo: REPO,
    ...overrides,
  };
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function strip(item, full) {
  const { repo, body_html, events, labeler, ...rest } = item;
  if (full) rest.body_html = body_html ?? "";
  return rest;
}

function byUpdated(a, b) {
  return Date.parse(a.updated_at) - Date.parse(b.updated_at) || a.id - b.id;
}

export async function startFakeGitHub() {
  const state = {
    viewer: user(VIEWER),
    repos: new Set([REPO]),
    issues: [],
    comments: [],
    permissions: { alice: "admin", bob: "write", mallory: "read", carol: "read" },
    reactions: [],
    posted: [],
    images: new Map(),
    imageDelayMs: 0,
    requests: [],
    failures: [],
    pageSize: 100,
  };

  const json = (req, res, status, data, extra = {}) => {
    const text = JSON.stringify(data);
    const etag = `"${createHash("sha1").update(text).digest("hex")}"`;
    const headers = { "Content-Type": "application/json", Date: new Date().toUTCString(), ETag: etag, ...extra };
    if (status === 200 && req.method === "GET" && req.headers["if-none-match"] === etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(status, headers);
    res.end(text);
  };

  const page = (req, res, url, items) => {
    const size = Number(url.searchParams.get("per_page") ?? 30);
    const per = Math.min(size, state.pageSize);
    const n = Number(url.searchParams.get("page") ?? 1);
    const slice = items.slice((n - 1) * per, n * per);
    const extra = {};
    if (n * per < items.length) {
      const next = new URL(url);
      next.searchParams.set("page", String(n + 1));
      extra.Link = `<${next}>; rel="next"`;
    }
    json(req, res, 200, slice, extra);
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const body = req.method === "POST" ? await readBody(req) : "";
    state.requests.push({ method: req.method, path: url.pathname, search: url.search, headers: req.headers, body });

    if (url.pathname.startsWith("/img/")) {
      if (state.imageDelayMs) await new Promise((r) => setTimeout(r, state.imageDelayMs));
      const data = state.images.get(url.pathname.slice(5));
      if (!data) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": data.length });
      res.end(data);
      return;
    }

    const failure = state.failures.findIndex((f) => f.match(req.method, url.pathname));
    if (failure >= 0) {
      const [f] = state.failures.splice(failure, 1);
      json(req, res, f.status, { message: f.message ?? "failure" }, f.headers ?? {});
      return;
    }

    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      json(req, res, 401, { message: "Bad credentials" });
      return;
    }
    const full = (req.headers.accept ?? "").includes("full+json");

    if (req.method === "GET" && url.pathname === "/user") return json(req, res, 200, state.viewer);

    const m = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(url.pathname);
    if (!m) return json(req, res, 404, { message: "Not Found" });
    const repo = `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`.toLowerCase();
    if (!state.repos.has(repo)) return json(req, res, 404, { message: "Not Found" });
    const rest = m[3] ?? "";
    const issues = state.issues.filter((i) => i.repo === repo);
    const comments = state.comments.filter((c) => c.repo === repo);
    const since = url.searchParams.get("since");
    const fresh = (item) => !since || Date.parse(item.updated_at) >= Date.parse(since);
    let r;

    if (req.method === "GET" && rest === "") return json(req, res, 200, { full_name: repo });

    if (req.method === "GET" && rest === "/issues") {
      const st = url.searchParams.get("state") ?? "open";
      const labels = (url.searchParams.get("labels") ?? "").split(",").filter(Boolean).map((l) => l.toLowerCase());
      const list = issues
        .filter((i) => st === "all" || i.state === st)
        .filter((i) => labels.every((l) => i.labels.some((x) => x.name.toLowerCase() === l)))
        .filter(fresh)
        .sort(byUpdated);
      return page(req, res, url, list.map((i) => strip(i, full)));
    }

    if (req.method === "GET" && rest === "/issues/comments") {
      return page(req, res, url, comments.filter(fresh).sort(byUpdated).map((c) => strip(c, full)));
    }

    if ((r = /^\/issues\/comments\/(\d+)$/.exec(rest)) && req.method === "GET") {
      const c = comments.find((x) => x.id === Number(r[1]));
      return c ? json(req, res, 200, strip(c, full)) : json(req, res, 404, { message: "Not Found" });
    }

    if ((r = /^\/issues\/comments\/(\d+)\/reactions$/.exec(rest)) && req.method === "POST") {
      state.reactions.push({ repo, comment: Number(r[1]), content: JSON.parse(body).content });
      return json(req, res, 201, { id: nextId++ });
    }

    if ((r = /^\/issues\/(\d+)$/.exec(rest)) && req.method === "GET") {
      const i = issues.find((x) => x.number === Number(r[1]));
      return i ? json(req, res, 200, strip(i, full)) : json(req, res, 404, { message: "Not Found" });
    }

    if ((r = /^\/issues\/(\d+)\/comments$/.exec(rest))) {
      const number = Number(r[1]);
      if (req.method === "GET") {
        const list = comments.filter((c) => c.issue_url.endsWith(`/issues/${number}`)).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id);
        return page(req, res, url, list.map((c) => strip(c, full)));
      }
      if (!issues.some((x) => x.number === number)) return json(req, res, 404, { message: "Not Found" });
      const posted = comment(number, { body: JSON.parse(body).body, user: state.viewer, repo });
      state.comments.push(posted);
      state.posted.push(posted);
      return json(req, res, 201, strip(posted, false));
    }

    if ((r = /^\/issues\/(\d+)\/events$/.exec(rest)) && req.method === "GET") {
      const i = issues.find((x) => x.number === Number(r[1]));
      if (!i) return json(req, res, 404, { message: "Not Found" });
      const events = i.events ?? i.labels.map((l) => ({ event: "labeled", label: { name: l.name }, actor: user(i.labeler ?? "alice") }));
      return page(req, res, url, events);
    }

    if ((r = /^\/issues\/(\d+)\/reactions$/.exec(rest)) && req.method === "POST") {
      state.reactions.push({ repo, issue: Number(r[1]), content: JSON.parse(body).content });
      return json(req, res, 201, { id: nextId++ });
    }

    if ((r = /^\/collaborators\/([^/]+)\/permission$/.exec(rest)) && req.method === "GET") {
      const login = decodeURIComponent(r[1]).toLowerCase();
      return json(req, res, 200, { permission: state.permissions[login] ?? "read", user: user(login) });
    }

    json(req, res, 404, { message: "Not Found" });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const apiUrl = `http://127.0.0.1:${port}`;
  return {
    state,
    apiUrl,
    imageUrl: (name) => `${apiUrl}/img/${name}`,
    calls: (method, pattern) => state.requests.filter((r) => r.method === method && pattern.test(r.path + r.search)),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
