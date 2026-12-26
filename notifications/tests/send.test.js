const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { currentAlerts, kindOf, signedRequest, send } = require("../send.js");

const now = "2026-12-26T18:00:00.000Z";
const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
  privateKeyEncoding: { type: "sec1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" }
});
const settings = { environment: "production", keyID: "key", privateKey, now };
const text = (id, fields) => ({ id, category: "cancellation", title: "Cancelled: 3:00 PM from Bayfield", text: "3 PM is cancelled.",
  received_at: "2026-12-26T17:59:00.000Z", ends_at: null, ...fields });
const reply = (records, status = 200) => async () => ({ ok: status === 200, status, json: async () => ({ records }) });

test("new texts and website alerts are sent; old and ended texts are not", () => {
  const texts = { alerts: [
    text("new"), text("old", { received_at: "2026-12-25T17:59:00.000Z" }),
    text("ended", { ends_at: "2026-12-26T17:59:30.000Z" }), text("later", { ends_at: "2026-12-26T20:00:00.000Z" })
  ] };
  const live = { advisories: [{ text: "Dock work." }, { text: "Dock work." }, { text: "Ice.", title: "Delayed: See details" }] };
  const alerts = currentAlerts(texts, live, now);
  assert.deepEqual(alerts.map(a => a.title),
    ["Cancelled: 3:00 PM from Bayfield", "Cancelled: 3:00 PM from Bayfield", "Ferry line alert", "Delayed: See details"]);
  assert.deepEqual(alerts.slice(0, 2).map(a => a.id), ["text-new", "text-later"]);
  assert.deepEqual(alerts.map(a => a.kind), ["disruption", "disruption", "unclear", "unclear"]);
  assert.deepEqual(currentAlerts(texts, live, now), alerts);
});

test("each alert gets the kind people choose from in the app", () => {
  const kind = (category, words, titled = true) => kindOf({ category, text: words }, titled);
  assert.equal(kind("cancellation", "The 3 PM is cancelled."), "disruption");
  assert.equal(kind("delay", "The 3 PM is late."), "disruption");
  assert.equal(kind("service_disruption", "The dock is closed."), "disruption");
  assert.equal(kind("schedule_change", "Extra trips on Friday."), "schedule");
  assert.equal(kind("holiday", "Happy New Year."), "schedule");
  assert.equal(kind("general", "The office moved."), "update");
});

test("an alert that is unlabelled or might stop a trip goes to everyone", () => {
  const kind = (category, words, titled = true) => kindOf({ category, text: words }, titled);
  assert.equal(kind("general", "The office moved.", false), "unclear");
  assert.equal(kind(undefined, "The office moved."), "unclear");
  assert.equal(kind("constructor", "The office moved."), "unclear");
  assert.equal(kind("general", "Trips may be cancelled due to wind."), "unclear");
  assert.equal(kind("schedule_change", "Limited trips. Expect delays."), "unclear");
  assert.equal(kind("general", "Boats are not running."), "unclear");
  assert.equal(kind("general", "No ferry service today."), "unclear");
});

test("the request is signed the way iCloud checks it", () => {
  const { url, options } = signedRequest({ alerts: [{ id: "a", title: "T", text: "Words", kind: "update" }], ...settings });
  assert.equal(url, "https://api.apple-cloudkit.com/database/1/iCloud.com.toluin.nichevo/production/public/records/modify");
  const date = options.headers["X-Apple-CloudKit-Request-ISO8601Date"];
  assert.equal(date, "2026-12-26T18:00:00Z");
  const hash = crypto.createHash("sha256").update(options.body).digest("base64");
  assert.ok(crypto.verify("sha256", Buffer.from(`${date}:${hash}:${new URL(url).pathname}`), publicKey,
    Buffer.from(options.headers["X-Apple-CloudKit-Request-SignatureV1"], "base64")));
  assert.deepEqual(JSON.parse(options.body).operations[0], { operationType: "create",
    record: { recordType: "FerryAlert", recordName: "a", fields: { title: { value: "T" }, text: { value: "Words" }, kind: { value: "update" } } } });
});

test("a very long alert is shortened at a word", () => {
  const { options } = signedRequest({ alerts: [{ id: "a", title: "T", text: "ferry ".repeat(300) }], ...settings });
  const { value } = JSON.parse(options.body).operations[0].record.fields.text;
  assert.ok(value.length <= 1001 && value.endsWith("ferry…"));
});

test("an alert that was already sent is not a failure, but a refusal is", async () => {
  const alerts = [{ id: "a", title: "T", text: "x" }, { id: "b", title: "T", text: "y" }];
  assert.deepEqual(await send({ alerts, ...settings, request: reply([{ recordName: "a" }, { serverErrorCode: "CONFLICT" }]) }),
    { sent: 1, problems: [], failed: false });
  assert.deepEqual(await send({ alerts, ...settings, request: reply([{ recordName: "a" }, { serverErrorCode: "ACCESS_DENIED" }]) }),
    { sent: 1, problems: ["ACCESS_DENIED"], failed: true });
  assert.deepEqual(await send({ alerts, ...settings, request: reply([], 401) }),
    { sent: 0, problems: ["HTTP_401"], failed: true });
});

test("nothing is requested when there are no alerts", async () => {
  const request = () => assert.fail("no request expected");
  assert.deepEqual(await send({ alerts: [], ...settings, request }), { sent: 0, problems: [], failed: false });
});
