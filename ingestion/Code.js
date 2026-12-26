function ferryHeader(payload, name) {
  const values = (payload.headers || []).filter(item => item.name.toLowerCase() === name);
  return values.length === 1 ? values[0].value : "";
}

function ferryBody(payload) {
  const plain = [];
  function visit(part) {
    if (part.filename || (part.body && part.body.attachmentId)) throw new Error("unsupported_mail");
    if (part.mimeType === "text/plain" && part.body && part.body.data) {
      plain.push(Utilities.newBlob(Utilities.base64DecodeWebSafe(part.body.data)).getDataAsString());
    }
    (part.parts || []).forEach(visit);
  }
  visit(payload);
  if (plain.length !== 1) throw new Error("unsupported_mail");
  return plain[0];
}

function ferryPoll() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    ferryPollLocked();
  } finally {
    lock.releaseLock();
  }
}

function ferryFailureCode(error) {
  const known = [
    "invalid_catalog", "empty_catalog", "invalid_envelope", "invalid_received_at",
    "invalid_id", "invalid_feed", "missing_archive", "invalid_public_path",
    "invalid_repository", "missing_configuration", "invalid_processed_label",
    "poll_incomplete", "invalid_health", "health_not_initialized", "health_unavailable"
  ];
  return error && (known.includes(error.message) || /^github_http_\d{3}$/.test(error.message)) ?
    error.message : "poll_failed";
}

function ferryHealthSnapshot(raw, enabled) {
  const empty = {
    schema_version: 1, state: enabled ? "error" : "not_configured",
    last_attempt_at: null, last_success_at: null, stale_after_seconds: 300,
    publication_enabled: enabled, last_error_code: enabled ? "health_not_initialized" : null
  };
  if (!raw) return empty;
  let value;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    return { ...empty, state: "error", last_error_code: "invalid_health" };
  }
  if (!value || value.schema_version !== 1 ||
      !["not_configured", "ok", "backlog", "error"].includes(value.state) ||
      ![value.last_attempt_at, value.last_success_at].every(time => time === null || FerryAlerts.iso(time)) ||
      !(value.last_error_code === null || (typeof value.last_error_code === "string" &&
        ferryFailureCode({ message: value.last_error_code }) === value.last_error_code))) {
    return { ...empty, state: "error", last_error_code: "invalid_health" };
  }
  // Only these public fields leave Google; never serialize a property store or request.
  return {
    schema_version: 1, state: enabled ? value.state : "not_configured",
    last_attempt_at: value.last_attempt_at, last_success_at: value.last_success_at,
    stale_after_seconds: 300, publication_enabled: enabled,
    last_error_code: enabled ? value.last_error_code : null
  };
}

function doGet() {
  let health;
  try {
    const properties = PropertiesService.getScriptProperties();
    health = ferryHealthSnapshot(properties.getProperty("PUBLIC_HEALTH_JSON"),
      properties.getProperty("ENABLED") === "true");
  } catch (error) {
    console.error("Public health read failed; reporting unknown checker health.");
    health = {
      ...ferryHealthSnapshot(null, false), state: "error", last_error_code: "health_unavailable"
    };
  }
  return ContentService.createTextOutput(JSON.stringify(health)).setMimeType(ContentService.MimeType.JSON);
}

function ferryPollLocked() {
  const properties = PropertiesService.getScriptProperties();
  const config = properties.getProperties();
  if (config.ENABLED !== "true") return;
  const now = new Date().toISOString();
  const previous = ferryHealthSnapshot(config.PUBLIC_HEALTH_JSON, true);
  try {
    properties.setProperty("PUBLIC_HEALTH_JSON", JSON.stringify({
      ...previous, state: "error", last_attempt_at: now, last_error_code: "poll_incomplete"
    }));
    const catalog = JSON.parse(config.CATALOG_JSON || "[]");
    FerryAlerts.validateCatalog(catalog);
    const publishUnlisted = config.PUBLISH_UNLISTED === "true";
    if (!catalog.length && !publishUnlisted) throw new Error("empty_catalog");
    const envelope = JSON.parse(config.ENVELOPE_JSON || "null");
    FerryAlerts.validateEnvelope(envelope);
    const inputLabel = config.INPUT_LABEL_ID;
    const processedLabel = config.PROCESSED_LABEL_ID;
    const heldLabel = config.HELD_LABEL_ID;
    const reviewLabel = config.REVIEW_LABEL_ID;
    const token = config.GITHUB_TOKEN;
    if (![inputLabel, processedLabel, heldLabel, reviewLabel, token].every(Boolean) ||
        new Set([inputLabel, processedLabel, heldLabel, reviewLabel]).size !== 4) {
      throw new Error("missing_configuration");
    }
    if (Gmail.Users.Labels.get("me", processedLabel).name !== "MadFerry/processed") {
      throw new Error("invalid_processed_label");
    }
    const listed = Gmail.Users.Messages.list("me", {
      labelIds: [inputLabel], q: "-label:MadFerry/processed", maxResults: 21
    });
    const messages = (listed.messages || []).slice(0, 20);
    const results = [];
    for (const stub of messages) {
      const mail = Gmail.Users.Messages.get("me", stub.id, { format: "full" });
      let body;
      try {
        body = ferryBody(mail.payload);
      } catch (error) {
        if (error.message !== "unsupported_mail") throw error;
        results.push({ gmailId: stub.id, disposition: "held" });
        continue;
      }
      const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, stub.id);
      const id = digest.map(value => ((value + 256) % 256).toString(16).padStart(2, "0")).join("");
      const result = FerryAlerts.classify({
        from: ferryHeader(mail.payload, "from"), to: ferryHeader(mail.payload, "to"),
        subject: ferryHeader(mail.payload, "subject"), body,
        received_at: new Date(Number(mail.internalDate)).toISOString()
      }, envelope, catalog, id, now, publishUnlisted);
      results.push({ ...result, gmailId: stub.id });
    }
    if (results.some(result => result.alert)) {
      const github = ferryGitHub(token, "noahwelter/MadFerry-data");
      const base = github.head();
      const current = github.read("alerts.json", base.sha);
      const index = github.read("alerts/index.json", base.sha);
      const months = {};
      results.filter(result => result.alert).forEach(result => {
        const month = result.alert.received_at.slice(0, 7);
        if (!months[month] && index.archives.some(entry => entry.month === month)) {
          months[month] = github.read(`alerts/history/${month}.json`, base.sha);
        }
      });
      for (const result of results.filter(item => item.disposition === "review")) {
        github.review(base, FerryAlerts.updateFeed(current, index, months, [result.alert], now),
          result.alert.id);
      }
      for (const result of results.filter(item => item.alert &&
        item.alert.category === "schedule_change")) {
        github.scheduleReview(base, result.alert);
      }
      const files = FerryAlerts.updateFeed(current, index, months,
        results.filter(item => item.disposition === "auto").map(item => item.alert), now);
      if (JSON.stringify(files["alerts.json"].alerts) === JSON.stringify(current.alerts)) {
        delete files["alerts.json"];
      }
      if (JSON.stringify(files["alerts/index.json"].archives) === JSON.stringify(index.archives)) {
        delete files["alerts/index.json"];
      }
      if (Object.keys(files).length) github.publish(base, files);
    }
    // Recognized messages are acknowledged only after durable publication/review creation.
    results.forEach(result => Gmail.Users.Messages.modify({
      addLabelIds: [processedLabel, ...(
        result.disposition === "held" ? [heldLabel] :
          result.disposition === "review" ? [reviewLabel] : []
      )]
    }, "me", result.gmailId));
    const backlog = Boolean(listed.nextPageToken || (listed.messages || []).length > 20);
    properties.setProperties({
      LAST_POLL_SUCCESS: now,
      PUBLIC_HEALTH_JSON: JSON.stringify({
        schema_version: 1, state: backlog ? "backlog" : "ok", last_attempt_at: now,
        last_success_at: now, stale_after_seconds: 300, publication_enabled: true,
        last_error_code: null
      })
    });
  } catch (error) {
    // Never log provider responses, mail, configured addresses, or exception details.
    const code = ferryFailureCode(error);
    console.error(`Ferry ingestion failed (${code}); inspect configuration and private execution state.`);
    try {
      properties.setProperty("PUBLIC_HEALTH_JSON", JSON.stringify({
        ...previous, state: "error", last_attempt_at: now, last_error_code: code
      }));
    } catch (healthError) {
      console.error("Public health update failed; consumers must use the stale checker.");
    }
    throw new Error(`ferry_${code}`);
  }
}

function installFerryTrigger() {
  const properties = PropertiesService.getScriptProperties();
  const success = properties.getProperty("LAST_POLL_SUCCESS");
  const age = new Date().getTime() - Date.parse(success);
  if (properties.getProperty("ENABLED") !== "true" || !FerryAlerts.iso(success) ||
      age < 0 || age > 300000) {
    throw new Error("Configure and manually authorize a successful poll before installing.");
  }
  if (ScriptApp.getProjectTriggers().some(trigger => trigger.getHandlerFunction() === "ferryPoll")) {
    throw new Error("Ferry trigger already exists.");
  }
  ScriptApp.newTrigger("ferryPoll").timeBased().everyMinutes(1).create();
}

if (typeof module !== "undefined") module.exports = { ferryBody, ferryHeader, ferryPollLocked };
