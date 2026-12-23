const test = require("node:test");
const assert = require("node:assert/strict");
const ferryGitHub = require("../GitHub.js");

const root = "https://api.github.com/repos/noahwelter/MadFerry-data";
const base = { sha: "old-head", tree: "old-tree" };
const id = "a".repeat(64);

function fakeGitHub(handler) {
  const calls = [];
  global.UrlFetchApp = {
    fetch: (url, options) => {
      assert.equal(url.startsWith(root + "/"), true);
      assert.equal(options.headers.Authorization, "Bearer synthetic-token");
      const call = {
        method: options.method, path: url.slice(root.length),
        body: options.payload && JSON.parse(options.payload)
      };
      calls.push(call);
      const result = handler(call);
      return {
        getResponseCode: () => result.code || 200,
        getContentText: () => JSON.stringify(result.body === undefined ? {} : result.body)
      };
    }
  };
  return { github: ferryGitHub("synthetic-token", "noahwelter/MadFerry-data"), calls };
}

test("publishes only allowed files in one tree and one fast-forward main update", () => {
  const { github, calls } = fakeGitHub(call => {
    if (call.path === "/git/trees") return { body: { sha: "new-tree" } };
    if (call.path === "/git/commits") return { body: { sha: "new-head" } };
    return {};
  });
  github.publish(base, {
    "alerts.json": { alerts: [] }, "alerts/health.json": { state: "ok" },
    "alerts/history/2026-12.json": { alerts: [] }
  });
  assert.deepEqual(calls.map(call => call.path), ["/git/trees", "/git/commits", "/git/refs/heads/main"]);
  assert.equal(calls[0].body.base_tree, "old-tree");
  assert.deepEqual(calls[0].body.tree.map(item => item.path),
    ["data/v1/alerts.json", "data/v1/alerts/health.json", "data/v1/alerts/history/2026-12.json"]);
  assert.deepEqual(calls[1].body.parents, ["old-head"]);
  assert.deepEqual(calls[2].body, { sha: "new-head", force: false });
  assert.throws(() => github.publish(base, { "live.json": {} }), /invalid_public_path/);
  assert.throws(() => github.publish(base, { "../schedule.json": {} }), /invalid_public_path/);
});

test("concurrent main write fails explicitly without force retry or provider-body disclosure", () => {
  const { github, calls } = fakeGitHub(call => {
    if (call.path === "/git/refs/heads/main") {
      return { code: 422, body: { message: "private provider data" } };
    }
    return { body: { sha: "object" } };
  });
  assert.throws(() => github.publish(base, { "alerts.json": {} }), /^Error: github_http_422$/);
  assert.equal(calls.length, 3);
  assert.equal(calls.at(-1).body.force, false);
});

test("PR creation failure recovers existing branch, then a completed PR prevents duplicates", () => {
  let branch = false;
  let pull = false;
  let failedOnce = false;
  const { github, calls } = fakeGitHub(call => {
    if (call.path.startsWith("/pulls?")) return { body: pull ? [{ number: 42 }] : [] };
    if (call.method === "get") return { code: branch ? 200 : 404 };
    if (call.path === "/git/refs") { branch = true; return {}; }
    if (call.path === "/pulls") {
      if (!failedOnce) { failedOnce = true; return { code: 503 }; }
      pull = true;
      return { code: 201, body: { number: 42 } };
    }
    return { body: { sha: "object" } };
  });
  assert.throws(() => github.review(base, { "alerts.json": {} }, id), /github_http_503/);
  github.review(base, { "alerts.json": {} }, id);
  github.review(base, { "alerts.json": {} }, id);
  assert.equal(calls.filter(call => call.path === "/git/refs").length, 1);
  assert.equal(calls.filter(call => call.path === "/git/commits").length, 1);
  assert.equal(calls.filter(call => call.path === "/pulls").length, 2);
  const body = calls.find(call => call.path === "/pulls").body;
  assert.equal(body.draft, false);
  assert.equal(body.body.includes("Agent assessment"), false);
});

test("schedule change opens a separate draft proposal, never guesses actual trip edits", () => {
  const { github, calls } = fakeGitHub(call => {
    if (call.path.startsWith("/pulls?")) return { body: [] };
    if (call.method === "get") return { code: 404 };
    if (call.path === "/pulls") return { body: { number: 42 } };
    return { body: { sha: "object" } };
  });
  github.scheduleReview(base, { id, category: "schedule_change", text: "Synthetic ferry notice" });
  const tree = calls.find(call => call.path === "/git/trees").body.tree;
  assert.equal(tree.length, 1);
  assert.equal(tree[0].path, `data/schedule-proposals/${id}.json`);
  assert.equal(JSON.parse(tree[0].content).decision, "manual_schedule_review_required");
  const pr = calls.find(call => call.path === "/pulls").body;
  assert.equal(pr.draft, true);
  assert.equal(pr.head, `sms-schedule-${id}`);
  assert.deepEqual(calls.find(call => call.path === "/issues/42/labels").body,
    { labels: ["schedule-review"] });
  assert.equal(calls.some(call => call.path === "/git/refs/heads/main"), false);
});

test("read failures never substitute empty history", () => {
  const { github } = fakeGitHub(() => ({ code: 404 }));
  assert.throws(() => github.read("alerts/history/2026-12.json", base.sha), /github_http_404/);
  assert.throws(() => ferryGitHub("synthetic", "other/repository"), /invalid_repository/);
});
