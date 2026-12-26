const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const key = "k".repeat(64);
const text = "Limited trips on New Year's Day (1/1). Schedule changes THIS Monday (1/4). " +
  "Go to madferry.com/ferry-schedule for info.\nRply STOP to stop";

function harness(options = {}) {
  const props = { ENABLED: "true", GITHUB_TOKEN: "synthetic-token", RECEIVER_KEY: key, ...options.props };
  const stored = {
    "alerts.json": { schema_version: 1, alerts: [] },
    "alerts/index.json": { schema_version: 1, archives: [] }
  };
  const logs = [];
  let clock = "2026-12-22T18:00:00.000Z", publishes = 0, github = 0, locked = false;
  const context = vm.createContext({
    Date: class extends Date { constructor(...args) { super(...(args.length ? args : [clock])); } },
    console: { error: value => logs.push(value) },
    PropertiesService: { getScriptProperties: () => ({
      getProperties: () => ({ ...props }), getProperty: name => props[name],
      setProperty: (name, value) => { props[name] = value; }
    }) },
    LockService: { getScriptLock: () => ({
      tryLock: () => !options.busy && (locked = true), releaseLock: () => { locked = false; }
    }) },
    ContentService: { MimeType: { JSON: "json" },
      createTextOutput: value => ({ setMimeType: () => JSON.parse(value) }) },
    Utilities: {
      DigestAlgorithm: { SHA_256: 1 }, Charset: { UTF_8: 1 }, sleep: () => {},
      getUuid: () => crypto.randomUUID(),
      computeDigest: (_, value) => [...new Int8Array(crypto.createHash("sha256").update(value).digest())]
    },
    ferryGitHub: () => { github++; return {
      head: () => ({ sha: "head", tree: "tree" }),
      read: name => JSON.parse(JSON.stringify(stored[name])),
      publish: (_, files) => {
        if (++publishes <= (options.failures || 0)) throw new Error("github_http_422");
        Object.assign(stored, JSON.parse(JSON.stringify(files)));
      }
    }; }
  });
  for (const file of ["../Core.js", "../receiver/Receiver.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, file), "utf8"), context);
  }
  const raw = contents => context.doPost({ postData: { contents } });
  return {
    context, props, stored, logs, raw, post: body => raw(JSON.stringify({ key, ...body })),
    advance: value => { clock = value; }, github: () => github, publishes: () => publishes,
    locked: () => locked
  };
}

test("a ferry-shaped text is published verbatim without its opt-out line", () => {
  const h = harness();
  assert.equal(h.post({ text }).result, "published");
  const [alert] = h.stored["alerts.json"].alerts;
  assert.equal(alert.text, text.split("\n")[0]);
  assert.equal(alert.ends_at, null);
  assert.equal(alert.source.type, "iphone_shortcut_sms");
  assert.equal(h.stored["alerts/history/2026-12.json"].alerts.length, 1);
  assert.equal(h.locked(), false);
});

test("missing setup or a wrong key never reaches GitHub", () => {
  for (const props of [{ ENABLED: "false" }, { ENABLED: undefined }, { GITHUB_TOKEN: "" },
    { RECEIVER_KEY: undefined }, { RECEIVER_KEY: "short" }]) {
    const h = harness({ props });
    assert.equal(h.post({ text }).result, "off");
    assert.equal(h.github(), 0);
  }
  const h = harness();
  for (const body of [{ key: "wrong" }, { key: "" }, { key: null }, { key: [key] }]) {
    assert.equal(h.post({ text, ...body }).result, "denied");
  }
  for (const contents of ["", "not json", "null", "[]", "x".repeat(10001)]) {
    assert.equal(h.raw(contents).result, "denied");
  }
  assert.equal(h.context.doPost().result, "denied");
  assert.equal(h.github(), 0);
});

test("a run without a text confirms the connection and publishes nothing", () => {
  const h = harness();
  for (const body of [{}, { text: "" }, { text: "  " }]) assert.equal(h.post(body).result, "connected");
  assert.equal(h.github(), 0);
});

test("unsafe text is held and never logged", () => {
  const h = harness();
  assert.equal(h.post({ text: "Call me at 715-555-0100" }).result, "held");
  assert.equal(h.github(), 0);
  assert.deepEqual(h.logs, []);
});

test("quick repeats are ignored but a later identical text is new", () => {
  const h = harness();
  h.post({ text });
  h.advance("2026-12-22T18:05:00.000Z");
  assert.equal(h.post({ text }).result, "duplicate");
  h.advance("2026-12-22T19:00:00.000Z");
  assert.equal(h.post({ text }).result, "published");
  assert.equal(h.stored["alerts.json"].alerts.length, 2);
});

test("a day limit contains a leaked key", () => {
  const h = harness();
  for (let i = 0; i < 20; i++) assert.equal(h.post({ text: `Trip ${i} cancelled.` }).result, "published");
  assert.equal(h.post({ text: "Trip 21 cancelled." }).result, "held");
});

test("conflicts retry, then fail without exposing details", () => {
  const recovered = harness({ failures: 2 });
  assert.equal(recovered.post({ text }).result, "published");
  const failed = harness({ failures: 9 });
  assert.equal(failed.post({ text }).result, "error");
  assert.equal(failed.publishes(), 3);
  assert.equal(failed.locked(), false);
  assert.deepEqual(failed.logs, ["Ferry receiver failed (github_http_422)."]);
  assert.equal(harness({ busy: true }).post({ text }).result, "error");
});

test("key creation makes a long key and never replaces one silently", () => {
  const h = harness({ props: { RECEIVER_KEY: undefined } });
  h.context.createReceiverKey();
  assert.match(h.props.RECEIVER_KEY, /^[a-f0-9]{64}$/);
  assert.throws(() => h.context.createReceiverKey(), /already exists/);
});
