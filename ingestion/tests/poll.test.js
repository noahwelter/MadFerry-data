const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const now = "2026-12-22T18:00:00.000Z";
const envelope = {
  from: "synthetic-voice@example.invalid", to: "synthetic-inbox@example.invalid",
  subject: "Synthetic fixture", prefix: "BEGIN SYNTHETIC\n", suffix: "\nEND SYNTHETIC"
};
const rule = {
  match: "Ferry service suspended due to high winds.", category: "service_disruption",
  title: "Ferry service suspended", text: "Ferry service suspended due to high winds.",
  publication: "auto", safe_to_disclose: true
};

function harness(options = {}) {
  const props = {
    ENABLED: "true", CATALOG_JSON: JSON.stringify([rule]), ENVELOPE_JSON: JSON.stringify(envelope),
    INPUT_LABEL_ID: "input", PROCESSED_LABEL_ID: "processed", HELD_LABEL_ID: "held",
    REVIEW_LABEL_ID: "review", GITHUB_TOKEN: "synthetic-secret", ...options.props
  };
  const stored = {
    "alerts.json": { schema_version: 1, alerts: [] },
    "alerts/index.json": { schema_version: 1, archives: [] },
    "alerts/health.json": {
      schema_version: 1, state: "not_configured", last_attempt_at: null, last_success_at: null,
      publication_enabled: false, last_error_code: null, stale_after_seconds: 300
    }
  };
  const sent = [], reviews = [], schedules = [], acknowledged = [], logs = [];
  let publishes = 0;
  const encode = text => Buffer.from(text).toString("base64url");
  const payload = {
    mimeType: "text/plain", body: { data: encode(
      options.body || envelope.prefix + rule.match + envelope.suffix) },
    headers: ["from", "to", "subject"].map(name => ({ name, value: envelope[name] }))
  };
  const context = vm.createContext({
    Date: class extends Date { constructor(...args) { super(...(args.length ? args : [now])); } },
    console: { error: value => logs.push(value) },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: key => props[key], setProperty: (key, value) => { props[key] = value; }
    }) },
    Utilities: {
      DigestAlgorithm: { SHA_256: "sha256" },
      computeDigest: (_, text) => [...crypto.createHash("sha256").update(text).digest()],
      base64DecodeWebSafe: text => Buffer.from(text, "base64url"),
      newBlob: bytes => ({ getDataAsString: () => bytes.toString("utf8") })
    },
    Gmail: { Users: {
      Labels: { get: () => ({ name: options.processedName || "MadFerry/processed" }) },
      Messages: {
        list: (_, params) => {
          assert.equal(params.labelIds[0], "input");
          assert.equal(params.q, "-label:MadFerry/processed");
          return {
            messages: options.noMessages ? [] : Array.from({ length: options.count || 1 },
              (_, i) => ({ id: `private-gmail-id-${i}` })),
            ...(options.backlog ? { nextPageToken: "private-page-token" } : {})
          };
        },
        get: () => ({ internalDate: String(Date.parse(now) - 60000), payload }),
        modify: (body, _, id) => {
          if (options.failAck) throw new Error("private provider failure");
          acknowledged.push({ body, id });
        }
      }
    } },
    ferryGitHub: () => ({
      head: () => ({ sha: "snapshot", tree: "tree" }),
      read: name => JSON.parse(JSON.stringify(stored[name])),
      publish: (_, files) => {
        publishes++;
        if (options.failPublish && publishes === 1) throw new Error("private provider failure");
        sent.push(files);
        Object.assign(stored, JSON.parse(JSON.stringify(files)));
      },
      review: (_, files) => {
        if (options.failReview) throw new Error("private provider failure");
        reviews.push(files);
      },
      scheduleReview: (_, alert) => schedules.push(alert)
    })
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../Core.js"), "utf8") + "\n" +
    fs.readFileSync(path.join(__dirname, "../Code.js"), "utf8"), context);
  return {
    poll: () => vm.runInContext("ferryPollLocked()", context),
    context, props, stored, sent, reviews, schedules, acknowledged, logs, payload
  };
}

test("disabled-by-default poll makes no Gmail or GitHub changes", () => {
  const h = harness({ props: { ENABLED: undefined } });
  h.poll();
  assert.equal(h.sent.length, 0);
  assert.equal(h.acknowledged.length, 0);
});

test("private hold only publishes generic health, never message or mailbox IDs", () => {
  const privateText = "Personal private note: phone +1 555 123 4567";
  const h = harness({ body: privateText });
  h.poll();
  const publicBytes = JSON.stringify(h.sent);
  for (const text of [privateText, "private-gmail", "@", "synthetic-secret"]) {
    assert.equal(publicBytes.includes(text), false);
  }
  assert.deepEqual([...h.acknowledged[0].body.addLabelIds], ["processed", "held"]);
  assert.equal(h.stored["alerts/health.json"].state, "ok");
  h.poll();
  assert.equal(h.sent.length, 1);
  assert.equal(h.acknowledged.length, 2);
});

test("safe automatic publication and ack are durable and retry-idempotent", () => {
  const h = harness();
  h.poll();
  h.poll();
  assert.equal(h.stored["alerts.json"].alerts.length, 1);
  assert.equal(h.stored["alerts/history/2026-12.json"].alerts.length, 1);
  assert.equal(h.stored["alerts/index.json"].archives[0].count, 1);
  assert.equal(h.acknowledged.length, 2);
});

test("public review contains only approved text and stays out of current until merge", () => {
  const h = harness({ props: { CATALOG_JSON: JSON.stringify([{ ...rule, publication: "review" }]) } });
  h.poll();
  assert.equal(h.reviews.length, 1);
  assert.equal(h.reviews[0]["alerts.json"].alerts[0].original_text, rule.match);
  assert.equal(h.stored["alerts.json"].alerts.length, 0);
  assert.deepEqual([...h.acknowledged[0].body.addLabelIds], ["processed", "review"]);
});

test("failed publish or PR leaves mail pending; failure details never escape", () => {
  for (const options of [{ failPublish: true }, { failReview: true,
    props: { CATALOG_JSON: JSON.stringify([{ ...rule, publication: "review" }]) } }]) {
    const h = harness(options);
    assert.throws(h.poll, /^Error: ferry_poll_failed$/);
    assert.equal(h.acknowledged.length, 0);
    assert.equal(h.stored["alerts/health.json"].state, "error");
    assert.equal(h.stored["alerts/health.json"].last_success_at, null);
    assert.equal(JSON.stringify(h.sent).includes("private provider"), false);
    assert.equal(h.logs.join("").includes("private provider"), false);
  }
});

test("backlog is explicit, bounded to twenty messages, and not a healthy empty inbox", () => {
  const h = harness({ count: 21, backlog: true });
  h.poll();
  assert.equal(h.acknowledged.length, 20);
  assert.equal(h.stored["alerts/health.json"].state, "backlog");
});

test("heartbeat updates even with no messages and coalesces within two minutes", () => {
  const h = harness({ noMessages: true });
  h.poll();
  h.poll();
  assert.equal(h.sent.length, 1);
  assert.equal(h.stored["alerts/health.json"].last_success_at, now);
});

test("due heartbeat does not rewrite unchanged current/index or conflict with alert review", () => {
  const h = harness({ noMessages: true });
  h.poll();
  h.props.LAST_HEARTBEAT = "2026-12-22T17:00:00.000Z";
  h.poll();
  assert.equal(h.sent.length, 2);
  assert.deepEqual(Object.keys(h.sent[1]), ["alerts/health.json"]);
});

test("broken acknowledgement retries without losing already published alert", () => {
  const h = harness({ failAck: true });
  assert.throws(h.poll, /ferry_poll_failed/);
  assert.equal(h.stored["alerts.json"].alerts.length, 1);
  assert.throws(h.poll, /ferry_poll_failed/);
  assert.equal(h.stored["alerts/history/2026-12.json"].alerts.length, 1);
});

test("unsupported attachments and multiple plain bodies are held privately", () => {
  for (const multipart of [false, true]) {
    const h = harness();
    if (multipart) {
      h.payload.parts = [{ mimeType: "text/plain", body: { data: Buffer.from("private").toString("base64") } }];
    } else h.payload.filename = "private.txt";
    h.poll();
    assert.equal(h.stored["alerts.json"].alerts.length, 0);
    assert.deepEqual([...h.acknowledged[0].body.addLabelIds], ["processed", "held"]);
  }
});

test("wrong processed label is a configuration error, not a forever replay loop", () => {
  const h = harness({ processedName: "wrong-name" });
  assert.throws(h.poll, /ferry_invalid_processed_label/);
  assert.equal(h.acknowledged.length, 0);
});

test("empty inbox cannot mask absent envelope or an empty safe catalog", () => {
  for (const props of [{ ENVELOPE_JSON: undefined }, { CATALOG_JSON: "[]" }]) {
    const h = harness({ noMessages: true, props });
    assert.throws(h.poll, /ferry_(invalid_envelope|empty_catalog)/);
    assert.equal(h.sent.length, 0);
    assert.equal(h.props.LAST_POLL_SUCCESS, undefined);
  }
});

test("safe schedule alert can publish without changing trips, while proposing manual review", () => {
  const h = harness({ props: {
    CATALOG_JSON: JSON.stringify([{ ...rule, category: "schedule_change" }])
  } });
  h.poll();
  assert.equal(h.stored["alerts.json"].alerts[0].category, "schedule_change");
  assert.equal(h.schedules.length, 1);
  assert.equal(JSON.stringify(h.sent).includes("schedule.json"), false);
  assert.equal(JSON.stringify(h.sent).includes("live.json"), false);
});

test("trigger installation requires a recent successful poll and rejects duplicates", () => {
  const h = harness();
  let created = 0;
  h.context.ScriptApp = {
    getProjectTriggers: () => created ? [{ getHandlerFunction: () => "ferryPoll" }] : [],
    newTrigger: handler => {
      assert.equal(handler, "ferryPoll");
      return { timeBased: () => ({ everyMinutes: minutes => {
        assert.equal(minutes, 1);
        return { create: () => { created++; } };
      } }) };
    }
  };
  const install = () => vm.runInContext("installFerryTrigger()", h.context);
  assert.throws(install, /successful poll/);
  h.poll();
  install();
  assert.equal(created, 1);
  assert.throws(install, /already exists/);
});
