import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { ConfigError } from "@theopenbee/channel-sdk";

import { DEFAULT_MAX_MEDIA_SIZE, DEFAULT_POLL_INTERVAL_MS, readConfig } from "../dist/github.js";

test("defaults fill everything but the token, repositories and allowed accounts", () => {
  assert.deepEqual(readConfig({ token: " ghp_x ", repos: ["Acme/App"], allowed_users: ["Alice"] }), {
    token: "ghp_x",
    repos: ["acme/app"],
    labelName: "openbee",
    allowedUsers: ["alice"],
    observeActivity: false,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    maxMediaSize: DEFAULT_MAX_MEDIA_SIZE,
    apiUrl: "https://api.github.com",
  });
});

test("repositories accept URLs and are deduplicated", () => {
  const cfg = readConfig({
    token: "t",
    repos: ["https://github.com/acme/app.git", "acme/app", " acme/web/ "],
    allowed_users: ["@Carol", "carol", "dave"],
    observe_activity: true,
    poll_interval: "1m30s",
    label_name: "bee",
    max_media_size: 1024,
    api_url: "https://ghe.example.com/api/v3",
  });
  assert.deepEqual(cfg.repos, ["acme/app", "acme/web"]);
  assert.deepEqual(cfg.allowedUsers, ["carol", "dave"]);
  assert.equal(cfg.observeActivity, true);
  assert.equal(cfg.pollIntervalMs, 90_000);
  assert.equal(cfg.labelName, "bee");
  assert.equal(cfg.maxMediaSize, 1024);
  assert.equal(cfg.apiUrl, "https://ghe.example.com/api/v3");
});

test("bad settings are config errors", () => {
  const cases = [
    [{ repos: ["acme/app"], allowed_users: ["a"] }, /token is required/],
    [{ token: "t", allowed_users: ["a"] }, /repos is required/],
    [{ token: "t", repos: ["acme"], allowed_users: ["a"] }, /"acme" is not owner\/repo/],
    [{ token: "t", repos: ["acme/app"] }, /allowed_users is required/],
    [{ token: "t", repos: ["acme/app"], allowed_users: ["@"] }, /allowed_users is required/],
    [{ token: "t", repos: ["acme/app"], allowed_users: ["a"], poll_interval: "soon" }, /poll_interval "soon"/],
    [{ token: "t", repos: ["acme/app"], allowed_users: ["a"], poll_interval: "0s" }, /poll_interval "0s"/],
  ];
  for (const [raw, message] of cases) {
    assert.throws(() => readConfig(raw), (err) => err instanceof ConfigError && message.test(err.message));
  }
});

test("the manifest lists every setting readConfig reads", () => {
  const manifest = JSON.parse(readFileSync(new URL("../openbee.plugin.json", import.meta.url), "utf8"));
  assert.equal(manifest.id, "github");
  assert.deepEqual(manifest.config.filter((c) => c.required).map((c) => c.key), ["token", "repos", "allowed_users"]);
  assert.deepEqual(
    manifest.config.map((c) => c.key),
    ["token", "repos", "allowed_users", "label_name", "observe_activity", "poll_interval", "max_media_size", "api_url"],
  );
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(pkg.files.includes("openbee.plugin.json"));
});
