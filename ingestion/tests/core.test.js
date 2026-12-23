const test = require("node:test");
const assert = require("node:assert/strict");
const Alerts = require("../Core.js");

const now = "2026-12-22T18:00:00.000Z";
const earlier = "2026-12-22T17:00:00.000Z";
const id = "a".repeat(64);
const envelope = {
  from: "synthetic-voice@example.invalid", to: "synthetic-inbox@example.invalid",
  subject: "Synthetic fixture", prefix: "BEGIN SYNTHETIC\n", suffix: "\nEND SYNTHETIC"
};
const rule = {
  match: "Ferry service suspended due to high winds.",
  category: "service_disruption", title: "Ferry service suspended",
  text: "Ferry service suspended due to high winds.",
  publication: "auto", safe_to_disclose: true
};
const message = {
  ...envelope, received_at: earlier, body: envelope.prefix + rule.match + envelope.suffix
};
const empty = () => ({
  current: { schema_version: 1, alerts: [] },
  index: { schema_version: 1, archives: [] }
});
const classify = (mail = message, catalog = [rule]) =>
  Alerts.classify(mail, envelope, catalog, id, now);

test("exact reviewed ferry text yields safe public fields without mail envelope", () => {
  const result = classify();
  assert.equal(result.disposition, "auto");
  assert.equal(result.alert.original_text, rule.match);
  assert.equal(result.alert.ends_at, null);
  assert.equal(result.alert.verification, "unverified_forward");
  assert.equal(JSON.stringify(result).includes("@"), false);
  assert.deepEqual(Object.keys(result.alert).sort(), [
    "id", "category", "title", "text", "original_text", "received_at", "published_at",
    "starts_at", "ends_at", "source", "verification"
  ].sort());
});

test("unknown mail and unconfirmed subscription stay private", () => {
  for (const change of [
    { body: "Private code 12345678, call +1 555 123 4567" },
    { from: "unrelated@example.invalid" }, { to: "other@example.invalid" },
    { subject: "Different conversation" },
    { body: envelope.prefix + rule.match + "\nPrivate extra text" + envelope.suffix },
    { body: envelope.prefix + "Thxs for texting. More mobile updates coming soon." + envelope.suffix },
    { body: envelope.prefix + "Ferry rumors tomorrow" + envelope.suffix }
  ]) assert.deepEqual(classify({ ...message, ...change }), { disposition: "held" });
  assert.deepEqual(classify(message, []), { disposition: "held" });
});

test("catalog rejects unapproved disclosure, phone numbers, links and invalid dates", () => {
  for (const change of [
    { safe_to_disclose: false }, { publication: "guess" }, { category: "other" },
    { match: "Call ferry +1 (555) 123-4567" }, { text: "mail person@example.invalid" },
    { text: "See https://example.invalid" }, { text: "<script>unsafe</script>" },
    { match: "Completely unrelated content" }, { ends_at: "2026-02-31T12:00:00.000Z" },
    { starts_at: now, ends_at: earlier }
  ]) assert.throws(() => classify(message, [{ ...rule, ...change }]), /invalid_catalog/);
});

test("review requires explicit disclosure approval and does not generalize text", () => {
  const result = classify(message, [{ ...rule, category: "fallback", publication: "review" }]);
  assert.equal(result.disposition, "review");
  assert.deepEqual(classify({ ...message, body: envelope.prefix + "Ferry: " + rule.match +
    envelope.suffix }), { disposition: "held" });
});

test("expired dated templates are not reused for new messages", () => {
  assert.deepEqual(classify(message, [{ ...rule, ends_at: earlier }]), { disposition: "held" });
});

test("archives retain ended alerts and dedupe retries without replacing original publication date", () => {
  const { current, index } = empty();
  const alert = classify().alert;
  const ended = { ...alert, id: "b".repeat(64), ends_at: now };
  const first = Alerts.updateFeed(current, index, {}, [alert, ended], now);
  assert.deepEqual(first["alerts.json"].alerts, [alert]);
  const path = "alerts/history/2026-12.json";
  assert.equal(first[path].alerts.length, 2);
  assert.equal(first["alerts/index.json"].archives[0].path, path);
  const retry = Alerts.updateFeed(first["alerts.json"], first["alerts/index.json"],
    { "2026-12": first[path] }, [{ ...alert, published_at: "2026-12-23T18:00:00.000Z" }],
    "2026-12-23T18:00:00.000Z");
  assert.equal(retry[path], undefined);
  assert.equal(retry["alerts.json"].alerts[0].published_at, now);
  assert.equal(retry["alerts/index.json"].archives[0].count, 2);
  assert.equal(retry["alerts/index.json"].archives[0].updated_at, now);
});

test("heartbeat removes exact-ended current alerts without inferring end of undated alerts", () => {
  const { index } = empty();
  const alert = classify().alert;
  const files = Alerts.updateFeed({ schema_version: 1, alerts: [
    alert, { ...alert, id: "b".repeat(64), ends_at: now }
  ] }, index, {}, [], "2027-01-22T18:00:00.000Z");
  assert.deepEqual(files["alerts.json"].alerts, [alert]);
});

test("archive rollover and missing history fail safely", () => {
  const { current, index } = empty();
  const december = classify().alert;
  const january = { ...december, id: "b".repeat(64), received_at: "2027-01-01T00:00:00.000Z" };
  const files = Alerts.updateFeed(current, index, {}, [december, january],
    "2027-01-01T01:00:00.000Z");
  assert.deepEqual(files["alerts/index.json"].archives.map(item => item.month),
    ["2027-01", "2026-12"]);
  assert.throws(() => Alerts.updateFeed(current, files["alerts/index.json"], {},
    [december], now), /missing_archive/);
});

test("stale checker distrusts absent, invalid, future, old and unhealthy heartbeats", () => {
  assert.equal(Alerts.isStale({ state: "ok", last_success_at: now }, now), false);
  assert.equal(Alerts.isStale({ state: "ok", last_success_at: "2026-12-22T17:55:00.000Z" }, now), false);
  for (const health of [null, {}, { state: "ok", last_success_at: earlier },
    { state: "ok", last_success_at: "2026-12-22T18:00:01.000Z" },
    { state: "error", last_success_at: now }, { state: "backlog", last_success_at: now }]) {
    assert.equal(Alerts.isStale(health, now), true);
  }
});
