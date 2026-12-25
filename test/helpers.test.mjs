import { test } from "node:test";
import assert from "node:assert/strict";

import { CONTEXT_COMMENTS, CONTEXT_COMMENT_LENGTH, introText, mentions, normalizeRepo, parseDuration, splitBody, stripMention, visibleText } from "../dist/helpers.js";
import { imagesInHtml, isUploadedImage, mayHaveUploads } from "../dist/images.js";

test("mentions need the exact login outside quotes and code", () => {
  assert.equal(mentions("@bee look", "bee"), true);
  assert.equal(mentions("hey @Bee, look", "bee"), true);
  assert.equal(mentions("(@bee)", "bee"), true);
  assert.equal(mentions("@beekeeper", "bee"), false);
  assert.equal(mentions("@bee-two", "bee"), false);
  assert.equal(mentions("me@bee.dev", "bee"), false);
  assert.equal(mentions("org/@bee", "bee"), false);
  assert.equal(mentions("@bee/core please", "bee"), false);
  assert.equal(mentions("> @bee said", "bee"), false);
  assert.equal(mentions("use `@bee`", "bee"), false);
  assert.equal(mentions("~~~\n@bee\n~~~", "bee"), false);
  assert.equal(mentions("```js\n@bee\n```\n@bee", "bee"), true);
  assert.equal(mentions("<!-- @bee -->", "bee"), false);
  assert.equal(mentions("@bee", ""), false);
  assert.equal(mentions(null, "bee"), false);
  assert.equal(mentions("@a.b", "a.b"), true);
  assert.equal(mentions("@axb", "a.b"), false);
});

test("the account mention is dropped from the text openbee gets", () => {
  assert.equal(stripMention("@bee 你给我看一下", "bee"), "你给我看一下");
  assert.equal(stripMention("@Bee, please look", "bee"), "please look");
  assert.equal(stripMention("ask @bee about it", "bee"), "ask about it");
  assert.equal(stripMention("line one\n@bee: line two", "bee"), "line one\nline two");
  assert.equal(stripMention("@beekeeper and me@bee.dev", "bee"), "@beekeeper and me@bee.dev");
  assert.equal(stripMention("@bee", "bee"), "@bee");
  assert.equal(stripMention("@bee hi", ""), "@bee hi");
});

test("visible text drops fences until the matching close", () => {
  assert.equal(visibleText("a\n````\n```\nb\n````\nc"), "a\nc");
});

test("repositories are normalised from names and URLs", () => {
  assert.equal(normalizeRepo("acme/app"), "acme/app");
  assert.equal(normalizeRepo("https://github.com/acme/app.git"), "acme/app");
  assert.equal(normalizeRepo("https://github.com/acme/app/"), "acme/app");
  assert.equal(normalizeRepo("acme"), undefined);
  assert.equal(normalizeRepo("acme/app/issues"), undefined);
  assert.equal(normalizeRepo("ac me/app"), undefined);
});

test("durations use Go syntax", () => {
  assert.equal(parseDuration("30s"), 30_000);
  assert.equal(parseDuration("1m30s"), 90_000);
  assert.equal(parseDuration("250ms"), 250);
  assert.equal(parseDuration("30"), undefined);
});

test("long bodies split at line breaks", () => {
  assert.deepEqual(splitBody("short", 10), ["short"]);
  assert.deepEqual(splitBody("aaaa\nbbbb\ncccc", 10), ["aaaa\nbbbb", "cccc"]);
  assert.deepEqual(splitBody("abcdefghijkl", 5), ["abcde", "fghij", "kl"]);
});

test("the intro keeps only the latest comments", () => {
  const issue = { number: 3, title: "T", html_url: "u", pull_request: {} };
  const comments = Array.from({ length: CONTEXT_COMMENTS + 2 }, (_, i) => ({ id: i, body: `c${i}`, user: { login: "x" } }));
  const text = introText("a/b", issue, "", comments);
  assert.ok(text.startsWith("Pull request a/b#3: T\nu\n\n---\nComments (22):\n\n(2 earlier comments omitted)\n\n[x]: c2"));
  assert.ok(text.endsWith("[x]: c21"));
  const long = introText("a/b", issue, "body", [{ id: 1, body: "y".repeat(CONTEXT_COMMENT_LENGTH + 5), user: { login: "x" } }]);
  assert.ok(long.endsWith("[x]: " + "y".repeat(CONTEXT_COMMENT_LENGTH) + "…"));
});

test("only images uploaded to GitHub are taken from rendered bodies", () => {
  const html = [
    '<img src="https://private-user-images.githubusercontent.com/1/2-a%20b.png?jwt=x&amp;y=1" alt="image">',
    '<img alt="dup" src="https://private-user-images.githubusercontent.com/1/2-a%20b.png?jwt=x&amp;y=1">',
    "<img src='https://github.com/user-attachments/assets/abc'>",
    '<img src="https://camo.githubusercontent.com/abc">',
    '<img src="http://private-user-images.githubusercontent.com/1/x.png">',
  ].join("");
  assert.deepEqual(imagesInHtml(html), [
    { url: "https://private-user-images.githubusercontent.com/1/2-a%20b.png?jwt=x&y=1", name: "2-a b.png" },
    { url: "https://github.com/user-attachments/assets/abc", name: "abc" },
  ]);
  assert.equal(isUploadedImage("https://user-images.githubusercontent.com/1/x.png"), true);
  assert.equal(isUploadedImage("not a url"), false);
  assert.equal(mayHaveUploads("![x](https://github.com/user-attachments/assets/abc)"), true);
  assert.equal(mayHaveUploads("![x](https://example.com/a.png)"), false);
});
