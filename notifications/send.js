/* Tells people who turned on ferry alerts about new ones, by saving each alert to the app's
   public iCloud database. iCloud then notifies everyone who subscribed. See README.md.
   Run logs are public: never print the key or a raw error. */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const HOST = "https://api.apple-cloudkit.com";
const CONTAINER = "iCloud.com.toluin.nichevo";
const DAY = 86400000;
const BATCH = 100;
// What ingestion/Core.js calls a text when the AI couldn't write a title.
const PLAIN_TITLE = "Ferry line text";

const sha256 = (value, encoding) => crypto.createHash("sha256").update(value).digest(encoding);
// The kinds people can choose from in the app. The names must match FerryAlertTopic there.
const KINDS = {
  cancellation: "disruption", delay: "disruption", service_disruption: "disruption",
  schedule_change: "schedule", holiday: "schedule", general: "update"
};
const MAY_STOP_TRIPS = /cancel|suspend|delay|\blate\b|behind schedule|\b(?:not|no|isn['’]t|aren['’]t)\b[^.!?\n]*\b(?:run|running|operat\w*|sail\w*|service|trips?|ferr\w*)\b/i;

// "unclear" goes to everyone with ferry alerts on, whatever kinds they chose: an alert without a
// clear type, or one that mentions a cancellation or delay but isn't labelled as one.
function kindOf({ category, text }, hasTitle) {
  const kind = (hasTitle && Object.hasOwn(KINDS, category)) ? KINDS[category] : "unclear";
  return kind !== "disruption" && MAY_STOP_TRIPS.test(text) ? "unclear" : kind;
}

// iCloud drops words from a notification that is too long. The app always shows the full alert.
const shorten = text => text.length <= 1000 ? text : `${text.slice(0, 1000).replace(/\s+\S*$/, "")}…`;

// The same alert always gets the same id, so iCloud refuses a repeat and nobody is told twice.
function currentAlerts(texts, live, now) {
  const time = Date.parse(now);
  const fromTexts = texts.alerts
    .filter(alert => time - Date.parse(alert.received_at) < DAY)
    .filter(alert => !alert.ends_at || Date.parse(alert.ends_at) > time)
    .map(alert => ({ id: `text-${alert.id}`, title: alert.title, text: alert.text,
      kind: kindOf(alert, alert.title !== PLAIN_TITLE) }));
  const fromWebsite = live.advisories
    .map(alert => ({ id: `web-${sha256(alert.text, "hex")}`, title: alert.title || "Ferry line alert", text: alert.text,
      kind: kindOf(alert, Boolean(alert.title)) }));
  return [...new Map([...fromTexts, ...fromWebsite].map(alert => [alert.id, alert])).values()];
}

function signedRequest({ alerts, environment, keyID, privateKey, now }) {
  const subpath = `/database/1/${CONTAINER}/${environment}/public/records/modify`;
  const body = JSON.stringify({
    operations: alerts.map(({ id, title, text, kind }) => ({
      operationType: "create",
      record: { recordType: "FerryAlert", recordName: id,
        fields: { title: { value: title }, text: { value: shorten(text) }, kind: { value: kind } } }
    }))
  });
  const date = now.replace(/\.\d{3}Z$/, "Z");
  const signature = crypto.sign("sha256", Buffer.from(`${date}:${sha256(body, "base64")}:${subpath}`), privateKey);
  return {
    url: HOST + subpath,
    options: {
      method: "POST", body,
      headers: {
        "Content-Type": "application/json",
        "X-Apple-CloudKit-Request-KeyID": keyID,
        "X-Apple-CloudKit-Request-ISO8601Date": date,
        "X-Apple-CloudKit-Request-SignatureV1": signature.toString("base64")
      }
    }
  };
}

async function send({ alerts, request = fetch, ...settings }) {
  let sent = 0;
  const problems = new Set();
  for (let start = 0; start < alerts.length; start += BATCH) {
    const { url, options } = signedRequest({ alerts: alerts.slice(start, start + BATCH), ...settings });
    const response = await request(url, { ...options, signal: AbortSignal.timeout(30000) });
    if (!response.ok) {
      problems.add(`HTTP_${response.status}`);
      continue;
    }
    for (const record of (await response.json()).records) {
      if (!record.serverErrorCode) sent++;
      // These two mean the alert was sent before.
      else if (!["CONFLICT", "EXISTS"].includes(record.serverErrorCode)) problems.add(record.serverErrorCode);
    }
  }
  return { sent, problems: [...problems].filter(code => /^[A-Z0-9_]+$/.test(code)), failed: problems.size > 0 };
}

async function main() {
  const { CLOUDKIT_KEY_ID: keyID, CLOUDKIT_PRIVATE_KEY: privateKey } = process.env;
  if (!keyID || !privateKey) {
    console.log("Notifications are not set up yet, so none were sent.");
    return;
  }
  const environment = process.env.CLOUDKIT_ENVIRONMENT || "production";
  const read = name => JSON.parse(fs.readFileSync(path.join(__dirname, "../data/v1", name), "utf8"));
  const now = new Date().toISOString();
  const alerts = process.env.TEST_NOTIFICATION === "true" ?
    [{ id: `test-${crypto.randomUUID()}`, title: "Test notification", kind: "unclear", text: "Nichevo ferry alerts are working. Nothing has changed with the ferry." }] :
    currentAlerts(read("alerts.json"), read("live.json"), now);
  const { sent, problems, failed } = await send({ alerts, environment, keyID, privateKey, now });
  console.log(`New alerts sent: ${sent}.`);
  if (failed) {
    console.log(`::error::Some alerts could not be sent (${problems.join(", ") || "unknown reason"}).`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch(() => {
    console.log("::error::Alerts could not be sent. Check the iCloud key and that iCloud can be reached.");
    process.exitCode = 1;
  });
}
module.exports = { currentAlerts, kindOf, signedRequest, send };
