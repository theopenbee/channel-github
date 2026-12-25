import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { REPO, TOKEN, issue, startFakeGitHub } from "./fake-github.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, "..", "dist", "index.js");
const fixture = join(here, "fixtures", "entry.mjs");

function startPlugin(args) {
  const child = spawn(process.execPath, args, { stdio: ["pipe", "pipe", "pipe"] });
  const messages = [];
  const waiters = [];
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    messages.push(msg);
    for (const w of [...waiters]) {
      if (w.match(msg)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(msg);
      }
    }
  });
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  let nextId = 1;
  return {
    child,
    exited,
    messages,
    stderr: () => stderr,
    waitFor(match, ms = 5000) {
      const found = messages.find(match);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out; stderr: ${stderr}`)), ms);
        waiters.push({ match, resolve: (m) => (clearTimeout(timer), resolve(m)) });
      });
    },
    request(method, params) {
      const id = nextId++;
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return this.waitFor((m) => m.id === id, 15000);
    },
  };
}

function initParams(config) {
  return {
    protocol_version: 1,
    openbee_version: "test",
    channel_id: "github",
    language: "zh",
    bot_name: "",
    config,
    data_dir: mkdtempSync(join(tmpdir(), "github-data-")),
    media_dir: mkdtempSync(join(tmpdir(), "github-media-")),
  };
}

test("the plugin process speaks the openbee channel protocol", async (t) => {
  const fake = await startFakeGitHub();
  fake.state.issues.push(issue({ number: 4, body: "please check", labels: [{ name: "openbee" }] }));
  const p = startPlugin([fixture]);
  t.after(async () => {
    p.child.stdin.end();
    await p.exited;
    await fake.close();
  });
  const init = await p.request("initialize", initParams({ token: TOKEN, repos: [REPO], allowed_users: ["alice"], poll_interval: "50ms", api_url: fake.apiUrl }));
  assert.deepEqual(init.result, { protocol_version: 1 });
  const initIndex = p.messages.indexOf(init);

  const inbound = await p.waitFor((m) => m.method === "inbound");
  assert.ok(p.messages.indexOf(inbound) > initIndex);
  assert.equal(inbound.params.chat_id, REPO);
  assert.equal(inbound.params.session_scope, "4");
  assert.match(inbound.params.text, /please check/);

  const sent = await p.request("send", {
    session_key: `github:${REPO}:4`,
    chat_id: REPO,
    session_scope: "4",
    proactive: false,
    reply_to: { message_id: inbound.params.message_id },
    content: "On it",
  });
  assert.deepEqual(sent.result, { platform_message_id: String(fake.state.posted[0].id) });
  assert.equal(fake.state.posted[0].body, "<!-- openbee -->\nOn it");
  assert.ok(!p.stderr().includes(TOKEN));
  assert.ok(!JSON.stringify(p.messages).includes(TOKEN));

  const shutdown = await p.request("shutdown", {});
  assert.deepEqual(shutdown.result, {});
  assert.equal(await p.exited, 0);
});

test("a missing token is reported as a config error", async (t) => {
  const p = startPlugin([entry]);
  t.after(async () => {
    p.child.stdin.end();
    await p.exited;
  });
  const init = await p.request("initialize", initParams({ repos: [REPO] }));
  assert.equal(init.error.code, -32001);
  assert.match(init.error.message, /token is required/);
});
