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
    "invalid_repository", "missing_configuration", "invalid_processed_label"
  ];
  return error && (known.includes(error.message) || /^github_http_\d{3}$/.test(error.message)) ?
    error.message : "poll_failed";
}

function ferryPollLocked() {
  const properties = PropertiesService.getScriptProperties();
  if (properties.getProperty("ENABLED") !== "true") return;
  const now = new Date().toISOString();
  let github;
  let base;
  try {
    const catalog = JSON.parse(properties.getProperty("CATALOG_JSON") || "[]");
    FerryAlerts.validateCatalog(catalog);
    if (!catalog.length) throw new Error("empty_catalog");
    const envelope = JSON.parse(properties.getProperty("ENVELOPE_JSON") || "null");
    FerryAlerts.validateEnvelope(envelope);
    const inputLabel = properties.getProperty("INPUT_LABEL_ID");
    const processedLabel = properties.getProperty("PROCESSED_LABEL_ID");
    const heldLabel = properties.getProperty("HELD_LABEL_ID");
    const reviewLabel = properties.getProperty("REVIEW_LABEL_ID");
    const token = properties.getProperty("GITHUB_TOKEN");
    if (![inputLabel, processedLabel, heldLabel, reviewLabel, token].every(Boolean) ||
        new Set([inputLabel, processedLabel, heldLabel, reviewLabel]).size !== 4) {
      throw new Error("missing_configuration");
    }
    if (Gmail.Users.Labels.get("me", processedLabel).name !== "MadFerry/processed") {
      throw new Error("invalid_processed_label");
    }
    github = ferryGitHub(token, "noahwelter/MadFerry-data");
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
      }, envelope, catalog, id, now);
      results.push({ ...result, gmailId: stub.id });
    }
    const lastHeartbeat = properties.getProperty("LAST_HEARTBEAT");
    const due = !FerryAlerts.iso(lastHeartbeat) || Date.parse(now) < Date.parse(lastHeartbeat) ||
      Date.parse(now) - Date.parse(lastHeartbeat) >= 120000;
    if (results.some(result => result.alert) || due) {
      base = github.head();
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
      if (current.generated_at &&
          JSON.stringify(files["alerts.json"].alerts) === JSON.stringify(current.alerts)) {
        delete files["alerts.json"];
      }
      if (index.generated_at &&
          JSON.stringify(files["alerts/index.json"].archives) === JSON.stringify(index.archives)) {
        delete files["alerts/index.json"];
      }
      const backlog = Boolean(listed.nextPageToken || (listed.messages || []).length > 20);
      files["alerts/health.json"] = {
        schema_version: 1, state: backlog ? "backlog" : "ok", last_attempt_at: now,
        last_success_at: now, stale_after_seconds: 300, publication_enabled: true,
        last_error_code: null
      };
      github.publish(base, files);
      properties.setProperty("LAST_HEARTBEAT", now);
    }
    // Recognized messages are acknowledged only after durable publication/review creation.
    results.forEach(result => Gmail.Users.Messages.modify({
      addLabelIds: [processedLabel, ...(
        result.disposition === "held" ? [heldLabel] :
          result.disposition === "review" ? [reviewLabel] : []
      )]
    }, "me", result.gmailId));
    properties.setProperty("LAST_POLL_SUCCESS", now);
  } catch (error) {
    // Never log provider responses, mail, configured addresses, or exception details.
    const code = ferryFailureCode(error);
    console.error(`Ferry ingestion failed (${code}); inspect configuration and private execution state.`);
    if (github) {
      try {
        const latest = github.head();
        const health = github.read("alerts/health.json", latest.sha);
        github.publish(latest, { "alerts/health.json": {
          ...health, state: "error", last_attempt_at: now, publication_enabled: true,
          last_error_code: code
        } });
      } catch (healthError) {
        console.error("Public health update failed; consumers must use the stale checker.");
      }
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
