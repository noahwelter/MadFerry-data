const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const Alerts = require("../Core.js");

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
    "alerts/index.json": { schema_version: 1, archives: [] }
  };
  const sent = [], reviews = [], schedules = [], acknowledged = [], logs = [];
  const propertyReads = [], propertyWrites = [], githubCalls = [];
  let clock = now;
  let publishes = 0;
  const encode = text => Buffer.from(text).toString("base64url");
  const payload = {
    mimeType: "text/plain", body: { data: encode(
      options.body || envelope.prefix + rule.match + envelope.suffix) },
    headers: ["from", "to", "subject"].map(name => ({ name, value: envelope[name] }))
  };
  const context = vm.createContext({
    Date: class extends Date { constructor(...args) { super(...(args.length ? args : [clock])); } },
    console: { error: value => logs.push(value) },
    PropertiesService: { getScriptProperties: () => ({
      getProperties: () => { propertyReads.push("*"); return { ...props }; },
      getProperty: key => {
        propertyReads.push(key);
        if (options.failPropertyRead) throw new Error("private provider failure");
        return props[key];
      },
      setProperty: (key, value) => {
        if (options.failPropertyWrite) throw new Error("private provider failure");
        propertyWrites.push(key);
        props[key] = value;
      },
      setProperties: values => {
        if (options.failPropertyWrite) throw new Error("private provider failure");
        propertyWrites.push(...Object.keys(values));
        Object.assign(props, values);
      }
    }) },
    ContentService: {
      MimeType: { JSON: "application/json" },
      createTextOutput: text => ({ setMimeType: mimeType => ({ text, mimeType }) })
    },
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
    ferryGitHub: () => {
      githubCalls.push("create");
      return {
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
      };
    }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../Core.js"), "utf8") + "\n" +
    fs.readFileSync(path.join(__dirname, "../Code.js"), "utf8"), context);
  return {
    poll: () => vm.runInContext("ferryPollLocked()", context),
    health: () => JSON.parse(vm.runInContext("doGet()", context).text),
    advance: value => { clock = value; },
    context, props, stored, sent, reviews, schedules, acknowledged, logs, payload,
    propertyReads, propertyWrites, githubCalls
  };
}

test("disabled-by-default poll makes no Gmail or GitHub changes", () => {
  const h = harness({ props: { ENABLED: undefined } });
  h.poll();
  assert.equal(h.sent.length, 0);
  assert.equal(h.acknowledged.length, 0);
});

test("private hold updates only safe stored health, never GitHub or mail fields", () => {
  const privateText = "Personal private note: phone +1 555 123 4567";
  const h = harness({ body: privateText });
  h.poll();
  const publicBytes = JSON.stringify(h.health());
  for (const text of [privateText, "private-gmail", "@", "synthetic-secret"]) {
    assert.equal(publicBytes.includes(text), false);
  }
  assert.deepEqual([...h.acknowledged[0].body.addLabelIds], ["processed", "held"]);
  assert.equal(h.health().state, "ok");
  h.poll();
  assert.equal(h.sent.length, 0);
  assert.equal(h.githubCalls.length, 0);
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
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]["alerts/health.json"], undefined);
});

test("public review contains only approved text and stays out of current until merge", () => {
  const h = harness({ props: { CATALOG_JSON: JSON.stringify([{ ...rule, publication: "review" }]) } });
  h.poll();
  assert.equal(h.reviews.length, 1);
  assert.equal(h.reviews[0]["alerts.json"].alerts[0].original_text, rule.match);
  assert.equal(h.stored["alerts.json"].alerts.length, 0);
  assert.equal(h.sent.length, 0);
  assert.deepEqual([...h.acknowledged[0].body.addLabelIds], ["processed", "review"]);
});

test("failed publish or PR leaves mail pending; failure details never escape", () => {
  for (const options of [{ failPublish: true }, { failReview: true,
    props: { CATALOG_JSON: JSON.stringify([{ ...rule, publication: "review" }]) } }]) {
    const h = harness(options);
    assert.throws(h.poll, /^Error: ferry_poll_failed$/);
    assert.equal(h.acknowledged.length, 0);
    assert.equal(h.health().state, "error");
    assert.equal(h.health().last_success_at, null);
    assert.equal(JSON.stringify(h.sent).includes("private provider"), false);
    assert.equal(h.logs.join("").includes("private provider"), false);
  }
});

test("backlog is explicit, bounded to twenty messages, and not a healthy empty inbox", () => {
  const h = harness({ count: 21, backlog: true });
  h.poll();
  assert.equal(h.acknowledged.length, 20);
  assert.equal(h.health().state, "backlog");
});

test("a full day of empty polls has zero GitHub calls, commits or Pages-triggering writes", () => {
  const h = harness({ noMessages: true });
  let time;
  for (let minute = 0; minute < 1440; minute++) {
    time = new Date(Date.parse(now) + minute * 60000).toISOString();
    h.advance(time);
    h.poll();
  }
  assert.equal(h.githubCalls.length, 0);
  assert.equal(h.sent.length, 0);
  assert.equal(h.health().last_success_at, time);
  assert.equal(Alerts.isStale(h.health(), time), false);
});

test("reading health never advances checker time, invokes Gmail/GitHub, or echoes parameters", () => {
  const h = harness({ noMessages: true });
  h.poll();
  const writes = h.propertyWrites.length;
  const reads = h.propertyReads.length;
  h.context.Gmail = null;
  h.advance("2026-12-23T18:00:00.000Z");
  const output = vm.runInContext('doGet({parameter:{GITHUB_TOKEN:"exfiltrate",callback:"echo"}})', h.context);
  assert.equal(output.mimeType, "application/json");
  const health = JSON.parse(output.text);
  assert.deepEqual(Object.keys(health).sort(), [
    "schema_version", "state", "last_attempt_at", "last_success_at",
    "stale_after_seconds", "publication_enabled", "last_error_code"
  ].sort());
  assert.equal(health.last_success_at, now);
  assert.equal(Alerts.isStale(health, "2026-12-23T18:00:00.000Z"), true);
  assert.equal(h.propertyWrites.length, writes);
  assert.deepEqual(h.propertyReads.slice(reads), ["PUBLIC_HEALTH_JSON", "ENABLED"]);
  assert.equal(h.githubCalls.length, 0);
  assert.equal(output.text.includes("exfiltrate"), false);
  assert.equal(output.text.includes("synthetic"), false);
});

test("Gmail failures retain last real success and do not write failure commits", () => {
  const h = harness({ noMessages: true });
  h.poll();
  h.advance("2026-12-22T18:01:00.000Z");
  h.context.Gmail.Users.Messages.list = () => { throw new Error("private mailbox details"); };
  assert.throws(h.poll, /ferry_poll_failed/);
  const health = h.health();
  assert.equal(health.state, "error");
  assert.equal(health.last_attempt_at, "2026-12-22T18:01:00.000Z");
  assert.equal(health.last_success_at, now);
  assert.equal(h.githubCalls.length, 0);
  assert.equal(h.logs.join("").includes("private mailbox"), false);
});

test("uninitialized, disabled and inaccessible health cannot report a successful checker", () => {
  const h = harness();
  assert.equal(h.health().state, "error");
  assert.equal(h.health().last_success_at, null);
  h.props.ENABLED = "false";
  assert.equal(h.health().state, "not_configured");
  assert.equal(h.health().publication_enabled, false);
  const inaccessible = harness({ failPropertyRead: true });
  assert.equal(inaccessible.health().state, "error");
  assert.equal(inaccessible.health().last_error_code, "health_unavailable");
});

test("public health allowlists fields and rejects corrupted stored state", () => {
  const h = harness({ noMessages: true });
  h.poll();
  const value = JSON.parse(h.props.PUBLIC_HEALTH_JSON);
  h.props.PUBLIC_HEALTH_JSON = JSON.stringify({
    ...value, GITHUB_TOKEN: "private token", original_text: "unrelated private text"
  });
  assert.equal(JSON.stringify(h.health()).includes("private"), false);
  h.props.PUBLIC_HEALTH_JSON = '{"state":"ok","secret":"private"}';
  assert.equal(h.health().state, "error");
  assert.equal(h.health().last_error_code, "invalid_health");
  assert.equal(h.health().last_success_at, null);
});

test("property write failures never manufacture success or send health through GitHub", () => {
  const h = harness({ noMessages: true, failPropertyWrite: true });
  assert.throws(h.poll, /ferry_poll_failed/);
  assert.equal(h.health().last_success_at, null);
  assert.equal(h.health().state, "error");
  assert.equal(h.githubCalls.length, 0);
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

test("unlisted publishing is off by default and works end to end with an empty catalog", () => {
  const text = "3:00 PM trip cancelled due to wind.";
  const body = envelope.prefix + text + envelope.suffix;
  const off = harness({ body });
  off.poll();
  assert.equal(off.sent.length, 0);
  const on = harness({ body, props: { PUBLISH_UNLISTED: "true", CATALOG_JSON: "[]" } });
  on.poll();
  assert.equal(on.stored["alerts.json"].alerts[0].text, text);
  assert.equal(on.stored["alerts/history/2026-12.json"].alerts.length, 1);
  assert.equal(on.schedules.length, 0);
  assert.equal(on.health().state, "ok");
});
