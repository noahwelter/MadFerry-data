/* Adds one ferry text to the public feed. Run by .github/workflows/add-ferry-text.yml.
   Output is public: never print the text or a raw error. */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync, spawnSync } = require("node:child_process");
const FerryAlerts = require("../Core.js");

const DAY_LIMIT = 20;
const MESSAGES = {
  connected: "Connected. No text was included, so nothing was added.",
  published: "Ferry text added.",
  duplicate: "This ferry text was already added in the last 10 minutes.",
  held: "Not added: this text needs a person to check it. Read it on the phone that got it.",
  limit: `Not added: ${DAY_LIMIT} texts were already added in 24 hours.`,
  error: "The ferry text could not be added."
};
const TITLES = {
  ok: "Title: written by AI.",
  no_key: "Title: plain, because LLM_API_KEY is not set.",
  not_usable: "Title: plain, because the AI was unsure or its title failed the checks.",
  ai_error: "Title: plain, because the AI did not answer."
};

function readText(inputs) {
  const { text, encoded_text: encoded } = inputs || {};
  if (typeof encoded !== "string" || !encoded) return typeof text === "string" ? text : "";
  try { return decodeURIComponent(encoded); } catch (error) { return null; }
}

// Asks the AI for a short title and a type. Any problem means the plain title is used instead.
function describe(text) {
  try {
    const run = spawnSync("python3", ["-m", "nichevo_coordinator.titles"], {
      cwd: path.join(__dirname, "../../coordinator"), input: text, encoding: "utf8", timeout: 25000
    });
    const { label, reason } = JSON.parse(run.stdout);
    return { label, reason: ["ok", "no_key", "not_usable"].includes(reason) ? reason : "ai_error" };
  } catch (error) {
    return { label: null, reason: "ai_error" };
  }
}

function addText({ text, now, repo, title = () => null, beforePush = () => {}, attempts = 3 }) {
  if (text === null) return "held";
  if (!text.trim()) return "connected";
  const id = crypto.createHash("sha256").update(`${now}\n${text}`).digest("hex");
  const alert = FerryAlerts.unlistedAlert(text, id, now, now);
  if (!alert) return "held";
  alert.source.type = "iphone_shortcut_sms";

  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  const file = name => path.join(repo, "data/v1", name);
  const read = name => JSON.parse(fs.readFileSync(file(name), "utf8"));
  const age = item => Date.parse(now) - Date.parse(item.received_at);
  let titled = false;
  for (let attempt = 1; ; attempt++) {
    // Start from the newest feed each time, so another update is never overwritten.
    git("fetch", "--quiet", "origin", "main");
    git("reset", "--quiet", "--hard", "FETCH_HEAD");
    const current = read("alerts.json");
    if (current.alerts.some(item => item.original_text === alert.original_text && age(item) < 600000)) {
      return "duplicate";
    }
    if (current.alerts.filter(item => age(item) < 86400000).length >= DAY_LIMIT) return "limit";
    // Only a text that passed every check is sent to the AI, and only once.
    if (!titled) {
      const label = title(alert.text);
      if (label) Object.assign(alert, { title: label.title, category: label.category });
      titled = true;
    }
    const index = read("alerts/index.json");
    const month = now.slice(0, 7);
    const months = index.archives.some(entry => entry.month === month) ?
      { [month]: read(`alerts/history/${month}.json`) } : {};
    const files = FerryAlerts.updateFeed(current, index, months, [alert], now);
    for (const [name, value] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(file(name)), { recursive: true });
      fs.writeFileSync(file(name), JSON.stringify(value, null, 2) + "\n");
    }
    git("add", "data/v1/alerts.json", "data/v1/alerts");
    git("-c", "user.name=nichevo-bot",
      "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com",
      "commit", "--quiet", "-m", "Add ferry text alert");
    beforePush(attempt);
    try {
      git("push", "--quiet", "origin", "HEAD:refs/heads/main");
      return "published";
    } catch (error) {
      if (attempt >= attempts) throw new Error("push_failed");
    }
  }
}

function main() {
  let result, titleResult;
  try {
    const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    result = addText({
      text: readText(event.inputs), now: new Date().toISOString(), repo: process.cwd(),
      title: value => {
        const { label, reason } = describe(value);
        titleResult = reason;
        return label;
      }
    });
  } catch (error) {
    result = "error";
  }
  const failed = ["held", "limit", "error"].includes(result);
  console.log(`${failed ? "::error::" : ""}${MESSAGES[result]}`);
  if (result === "published") console.log(TITLES[titleResult]);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `published=${result === "published"}\n`);
  }
  // A failed run is how GitHub tells the key's owner that a text needs a look.
  if (failed) process.exitCode = 1;
}

if (require.main === module) main();
module.exports = { addText, readText };
