/* Shared by Apps Script V8 and the offline Node tests. */
const FerryAlerts = (() => {
  const categories = ["cancellation", "delay", "service_disruption", "schedule_change", "holiday", "general", "fallback"];
  const source = {
    type: "google_voice_sms", name: "Madeline Island Ferry SMS", url: "https://madferry.com/"
  };
  const normalize = value => value.replace(/\r\n/g, "\n").trim();
  const iso = value => typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

  function safeText(value) {
    return typeof value === "string" && value.length > 0 && value.length <= 2000 &&
      !/[\u0000-\u0008\u000b-\u001f\u007f<>]|@|https?:|www\.|\+?\d[\d ().-]{6,}\d/i.test(value);
  }

  // Extra checks for text no one has read yet: hold bare links, unformatted phone
  // numbers, account or sign-up messages, and codes.
  // The ferry line's own site is the one link allowed; look-alike hosts still fail.
  function safeUnlistedText(original) {
    const value = original.replace(
      /(?<![\w.@\/:-])(?:https?:\/\/)?(?:www\.)?madferry\.com(?![\w:-]|\.\w)(?:\/[\w\/-]*)?/gi,
      "ferry site");
    return original.length <= 2000 && safeText(value) && !/\d{7,}/.test(value) &&
      !/\b[a-z0-9-]+\.(?:com|org|net|gov|edu|info|io|co|us|ly|me|app|gl)\b/i.test(value) &&
      !/\b(?:(?:un)?subscri\w+|password|passcode|(?:verification|security|login|access|private) code|opt(?:ed)?[ -]?in|th(?:x|xs|anks) for (?:texting|signing up|joining)|mobile updates)\b/i.test(value);
  }

  // Drop a trailing opt-out line: it only makes sense to the phone that got the text.
  const withoutFooter = value => normalize(value)
    .replace(/\s*\b(?:rply|reply|text|txt) stop to (?:stop|end|quit|cancel|opt[ -]?out|unsubscribe)\b[^\n]{0,20}$/i, "")
    .trim();

  // Verbatim and uncategorized: never guess meaning, dates, or whether service resumed.
  function unlistedAlert(original, id, receivedAt, now) {
    if (typeof original !== "string") return null;
    const text = withoutFooter(original);
    if (!safeUnlistedText(text)) return null;
    if (!iso(receivedAt) || !iso(now) || receivedAt > now) throw new Error("invalid_received_at");
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("invalid_id");
    return {
      id, category: "general", title: "Ferry line text", text, original_text: text,
      received_at: receivedAt, published_at: now, starts_at: null, ends_at: null,
      source: { ...source }, verification: "unverified_forward"
    };
  }

  function validateCatalog(catalog) {
    if (!Array.isArray(catalog) || catalog.length > 100) throw new Error("invalid_catalog");
    const seen = new Set();
    catalog.forEach(rule => {
      if (!rule || !categories.includes(rule.category) ||
          !["auto", "review"].includes(rule.publication) ||
          rule.safe_to_disclose !== true ||
          ![rule.match, rule.title, rule.text].every(safeText) ||
          !/\b(ferry|crossings?)\b/i.test(rule.match) ||
          normalize(rule.match) !== rule.match || seen.has(rule.match) ||
          (rule.starts_at != null && !iso(rule.starts_at)) ||
          (rule.ends_at != null && !iso(rule.ends_at)) ||
          (rule.starts_at && rule.ends_at && rule.starts_at >= rule.ends_at)) {
        throw new Error("invalid_catalog");
      }
      seen.add(rule.match);
    });
  }

  function validateEnvelope(envelope) {
    if (!envelope || !["from", "to", "subject", "prefix", "suffix"].every(
      key => typeof envelope[key] === "string" && envelope[key].length > 0
    )) throw new Error("invalid_envelope");
  }

  function classify(message, envelope, catalog, id, now, publishUnlisted = false) {
    validateCatalog(catalog);
    validateEnvelope(envelope);
    if (!iso(message.received_at) || !iso(now) || message.received_at > now) {
      throw new Error("invalid_received_at");
    }
    if (message.from !== envelope.from || message.to !== envelope.to ||
        message.subject !== envelope.subject || typeof message.body !== "string" ||
        message.body.length > 16000) return { disposition: "held" };
    const body = normalize(message.body);
    if (!body.startsWith(envelope.prefix) || !body.endsWith(envelope.suffix)) {
      return { disposition: "held" };
    }
    const text = normalize(body.slice(envelope.prefix.length, -envelope.suffix.length));
    const rule = catalog.find(item => item.match === text &&
      (!item.ends_at || message.received_at < item.ends_at));
    if (!rule) {
      const alert = publishUnlisted === true ?
        unlistedAlert(text, id, message.received_at, now) : null;
      return alert ? { disposition: "auto", alert } : { disposition: "held" };
    }
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("invalid_id");
    return {
      disposition: rule.publication,
      alert: {
        id, category: rule.category, title: rule.title, text: rule.text,
        original_text: text, received_at: message.received_at, published_at: now,
        starts_at: rule.starts_at || null, ends_at: rule.ends_at || null,
        source: { ...source }, verification: "unverified_forward"
      }
    };
  }

  function updateFeed(current, index, months, incoming, now) {
    if (!iso(now) || current.schema_version !== 1 || index.schema_version !== 1 ||
        !Array.isArray(current.alerts) || !Array.isArray(index.archives)) {
      throw new Error("invalid_feed");
    }
    const archives = index.archives.map(item => ({ ...item }));
    const changed = {};
    incoming.forEach(alert => {
      const month = alert.received_at.slice(0, 7);
      const path = `alerts/history/${month}.json`;
      const entry = archives.find(item => item.month === month);
      const document = changed[path] || months[month] ||
        (!entry ? { schema_version: 1, month, alerts: [] } : null);
      if (!document || document.schema_version !== 1 || document.month !== month ||
          !Array.isArray(document.alerts)) throw new Error("missing_archive");
      if (document.alerts.some(item => item.id === alert.id)) return;
      const alerts = [...document.alerts, alert].sort((a, b) =>
        a.received_at.localeCompare(b.received_at) || a.id.localeCompare(b.id));
      changed[path] = { schema_version: 1, month, alerts };
      const metadata = { month, path, count: alerts.length, updated_at: now };
      if (entry) Object.assign(entry, metadata);
      else archives.push(metadata);
    });
    const active = new Map(current.alerts.map(alert => [alert.id, alert]));
    Object.values(changed).forEach(document => document.alerts.forEach(alert => {
      if (!active.has(alert.id)) active.set(alert.id, alert);
    }));
    changed["alerts.json"] = {
      schema_version: 1, generated_at: now,
      alerts: [...active.values()].filter(alert => !alert.ends_at || alert.ends_at > now)
        .sort((a, b) => b.received_at.localeCompare(a.received_at) || a.id.localeCompare(b.id))
    };
    changed["alerts/index.json"] = {
      schema_version: 1, generated_at: now,
      archives: archives.sort((a, b) => b.month.localeCompare(a.month))
    };
    return changed;
  }

  function isStale(health, now) {
    if (!health || !iso(health.last_success_at) || !iso(now)) return true;
    const age = Date.parse(now) - Date.parse(health.last_success_at);
    return age < 0 || age > 300000 || health.state !== "ok";
  }

  return { classify, unlistedAlert, updateFeed, validateCatalog, validateEnvelope, isStale, iso };
})();

if (typeof module !== "undefined") module.exports = FerryAlerts;
