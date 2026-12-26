/* Receives one ferry text per POST from an iPhone shortcut. Separate Apps Script
   project from the Gmail poller: it has no mail access. See README.md. */
const RECEIVER_DAY_LIMIT = 20;

function receiverReply(result, message) {
  return ContentService.createTextOutput(JSON.stringify({ result, message }))
    .setMimeType(ContentService.MimeType.JSON);
}

function receiverHash(text) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8)
    .map(value => ((value + 256) % 256).toString(16).padStart(2, "0")).join("");
}

function doPost(event) {
  try {
    const config = PropertiesService.getScriptProperties().getProperties();
    if (config.ENABLED !== "true" || !config.GITHUB_TOKEN ||
        !config.RECEIVER_KEY || config.RECEIVER_KEY.length < 32) {
      return receiverReply("off", "The ferry text script is not switched on.");
    }
    const contents = event && event.postData && event.postData.contents;
    let body = null;
    if (typeof contents === "string" && contents.length <= 10000) {
      try { body = JSON.parse(contents); } catch (error) { body = null; }
    }
    // Compare digests, so response time says nothing about how much of a guess was right.
    if (!body || typeof body.key !== "string" ||
        receiverHash(body.key.trim()) !== receiverHash(config.RECEIVER_KEY)) {
      return receiverReply("denied", "The key is missing or wrong.");
    }
    if (typeof body.text !== "string" || !body.text.trim()) {
      return receiverReply("connected", "Connected. No text was included, so nothing was added.");
    }
    return receiverPublish(body.text, config.GITHUB_TOKEN);
  } catch (error) {
    // Never log or return the text, key, token or provider response.
    const code = error && /^github_http_\d{3}$/.test(error.message) ? error.message : "failed";
    console.error(`Ferry receiver failed (${code}).`);
    return receiverReply("error", "The ferry text could not be added to the app.");
  }
}

function receiverPublish(text, token) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return receiverReply("error", "The script was busy. The text was not added.");
  try {
    const now = new Date().toISOString();
    const alert = FerryAlerts.unlistedAlert(text, receiverHash(`${now}\n${text}`), now, now);
    if (!alert) {
      return receiverReply("held", "Not added: this text needs a person to check it first.");
    }
    alert.source.type = "iphone_shortcut_sms";
    const github = ferryGitHub(token, "noahwelter/MadFerry-data");
    for (let attempt = 1; ; attempt++) {
      try {
        const base = github.head();
        const current = github.read("alerts.json", base.sha);
        const age = item => Date.parse(now) - Date.parse(item.received_at);
        if (current.alerts.some(item => item.original_text === alert.original_text && age(item) < 600000)) {
          return receiverReply("duplicate", "This ferry text was already added.");
        }
        // Limits the damage if the key leaks.
        if (current.alerts.filter(item => age(item) < 86400000).length >= RECEIVER_DAY_LIMIT) {
          return receiverReply("held", "Not added: too many texts in one day.");
        }
        const index = github.read("alerts/index.json", base.sha);
        const month = now.slice(0, 7);
        const months = index.archives.some(entry => entry.month === month) ?
          { [month]: github.read(`alerts/history/${month}.json`, base.sha) } : {};
        github.publish(base, FerryAlerts.updateFeed(current, index, months, [alert], now));
        return receiverReply("published", "Ferry text added to MadFerry.");
      } catch (error) {
        // Usually another update landed first. Re-read everything; never force.
        if (attempt === 3) throw error;
        Utilities.sleep(1000 * attempt);
      }
    }
  } finally {
    lock.releaseLock();
  }
}

/* Run once by hand. Copy the key from Project Settings > Script Properties. */
function createReceiverKey() {
  const properties = PropertiesService.getScriptProperties();
  if (properties.getProperty("RECEIVER_KEY")) {
    throw new Error("A key already exists. Delete RECEIVER_KEY first to replace it.");
  }
  properties.setProperty("RECEIVER_KEY", (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ""));
}
