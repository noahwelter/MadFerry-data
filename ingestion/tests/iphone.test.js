const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");
const { addText, readText } = require("../iphone/add-text.js");

const now = "2026-12-22T18:00:00.000Z";
const text = "Limited trips on New Year's Day (1/1). Schedule changes THIS Monday (1/4). " +
  "Go to madferry.com/ferry-schedule for info.\nRply STOP to stop";
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid",
  ...args], { cwd, stdio: "pipe" }).toString().trim();

function repos(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ferry-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, "remote.git"), repo = path.join(root, "repo"), other = path.join(root, "other");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  git(root, "clone", "-q", remote, other);
  git(other, "checkout", "-q", "-B", "main");
  fs.mkdirSync(path.join(other, "data/v1/alerts"), { recursive: true });
  const empty = { schema_version: 1, generated_at: null };
  fs.writeFileSync(path.join(other, "data/v1/alerts.json"), JSON.stringify({ ...empty, alerts: [] }));
  fs.writeFileSync(path.join(other, "data/v1/alerts/index.json"), JSON.stringify({ ...empty, archives: [] }));
  git(other, "add", "."); git(other, "commit", "-qm", "start"); git(other, "push", "-q", "origin", "main");
  git(root, "clone", "-q", remote, repo);
  const show = name => JSON.parse(git(remote, "show", `main:data/v1/${name}`));
  const interfere = () => {
    git(other, "pull", "-q", "origin", "main");
    fs.appendFileSync(path.join(other, "other.txt"), "x\n");
    git(other, "add", "."); git(other, "commit", "-qm", "other update"); git(other, "push", "-q", "origin", "main");
  };
  return { remote, repo, show, interfere, commits: () => Number(git(remote, "rev-list", "--count", "main")) };
}

test("a ferry-shaped text is published verbatim without its opt-out line", t => {
  const r = repos(t);
  assert.equal(addText({ text, now, repo: r.repo }), "published");
  const [alert] = r.show("alerts.json").alerts;
  assert.equal(alert.text, text.split("\n")[0]);
  assert.equal(alert.source.type, "iphone_shortcut_sms");
  assert.equal(alert.received_at, now);
  assert.equal(r.show("alerts/history/2026-12.json").alerts.length, 1);
  assert.equal(git(r.remote, "log", "-1", "--format=%s", "main"), "Add ferry text alert");
});

test("an AI title and type are added without changing the text", t => {
  const r = repos(t), asked = [];
  const title = value => { asked.push(value); return { title: "Limited trips", category: "schedule_change" }; };
  assert.equal(addText({ text, now, repo: r.repo, title, beforePush: n => n === 1 && r.interfere() }), "published");
  const [alert] = r.show("alerts.json").alerts;
  assert.deepEqual([alert.title, alert.category], ["Limited trips", "schedule_change"]);
  assert.equal(alert.text, text.split("\n")[0]);
  assert.equal(alert.original_text, alert.text);
  assert.deepEqual(asked, [alert.text]);
});

test("without an AI title the plain one is used, and held or repeated texts never reach the AI", t => {
  const r = repos(t);
  let asked = 0;
  const title = () => { asked++; return null; };
  assert.equal(addText({ text: "Call me at 715-555-0100", now, repo: r.repo, title }), "held");
  assert.equal(asked, 0);
  assert.equal(addText({ text, now, repo: r.repo, title }), "published");
  assert.equal(addText({ text, now, repo: r.repo, title }), "duplicate");
  assert.equal(asked, 1);
  const [alert] = r.show("alerts.json").alerts;
  assert.deepEqual([alert.title, alert.category], ["Ferry line text", "general"]);
});

test("empty, unsafe and undecodable text changes nothing", t => {
  const r = repos(t);
  for (const [value, result] of [["", "connected"], [" \n", "connected"],
    ["Call me at 715-555-0100", "held"], [null, "held"]]) {
    assert.equal(addText({ text: value, now, repo: r.repo }), result);
  }
  assert.equal(r.commits(), 1);
});

test("quick repeats are ignored, later ones are new, and a day limit applies", t => {
  const r = repos(t);
  const at = minutes => new Date(Date.parse(now) + minutes * 60000).toISOString();
  assert.equal(addText({ text, now, repo: r.repo }), "published");
  assert.equal(addText({ text, now: at(5), repo: r.repo }), "duplicate");
  for (let i = 1; i < 20; i++) {
    assert.equal(addText({ text, now: at(11 * i), repo: r.repo }), "published");
  }
  assert.equal(addText({ text: "Another trip cancelled.", now: at(300), repo: r.repo }), "limit");
  assert.equal(r.show("alerts.json").alerts.length, 20);
});

test("a competing update is kept, and repeated conflicts fail", t => {
  const r = repos(t);
  assert.equal(addText({ text, now, repo: r.repo, beforePush: n => n === 1 && r.interfere() }), "published");
  assert.equal(git(r.remote, "show", "main:other.txt"), "x");
  assert.throws(() => addText({ text: "Trip cancelled.", now, repo: r.repo, beforePush: r.interfere }),
    /^Error: push_failed$/);
  assert.equal(r.show("alerts.json").alerts.length, 1);
});

test("the shortcut's encoded text takes priority and survives special characters", () => {
  const tricky = "Dogs & \"cats\" 50% off\nBoat's $(id) `x` ${{ y }} é";
  assert.equal(readText({ text: "ignored", encoded_text: encodeURIComponent(tricky) }), tricky);
  assert.equal(readText({ text: tricky, encoded_text: "" }), tricky);
  assert.equal(readText({ encoded_text: "%" }), null);
  assert.equal(readText(undefined), "");
});

test("public output never contains the text", t => {
  const r = repos(t);
  const event = path.join(r.repo, "..", "event.json"), output = path.join(r.repo, "..", "output");
  const run = inputs => {
    fs.writeFileSync(event, JSON.stringify({ inputs })); fs.writeFileSync(output, "");
    return spawnSync(process.execPath, [path.join(__dirname, "../iphone/add-text.js")], {
      cwd: r.repo, encoding: "utf8", env: { ...process.env, GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: output,
        LLM_API_KEY: "" }
    });
  };
  const held = run({ text: "Private 715-555-0100" });
  assert.equal(held.status, 1);
  assert.equal((held.stdout + held.stderr).includes("715"), false);
  assert.equal(fs.readFileSync(output, "utf8"), "published=false\n");
  const sent = run({ encoded_text: encodeURIComponent(text) });
  assert.equal(sent.status, 0);
  assert.equal(sent.stdout, "Ferry text added.\nTitle: plain, because LLM_API_KEY is not set.\n");
  assert.equal(fs.readFileSync(output, "utf8"), "published=true\n");
});

test("the workflow never expands an input", () => {
  const yaml = fs.readFileSync(path.join(__dirname, "../../.github/workflows/add-ferry-text.yml"), "utf8");
  assert.doesNotMatch(yaml, /\$\{\{[^}]*(?:inputs|github\.event)/);
});
