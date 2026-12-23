function ferryGitHub(token, repository) {
  if (repository !== "noahwelter/MadFerry-data") throw new Error("invalid_repository");
  const root = `https://api.github.com/repos/${repository}`;
  function request(method, path, body, allowMissing) {
    const response = UrlFetchApp.fetch(root + path, {
      method, headers: {
        Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28"
      },
      contentType: "application/json",
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      muteHttpExceptions: true
    });
    const code = response.getResponseCode();
    if (code === 404 && allowMissing) return null;
    if (code < 200 || code >= 300) throw new Error(`github_http_${code}`);
    return JSON.parse(response.getContentText());
  }
  function head() {
    const sha = request("get", "/git/ref/heads/main").object.sha;
    const tree = request("get", `/git/commits/${sha}`).tree.sha;
    return { sha, tree };
  }
  function read(path, revision) {
    const result = request("get", `/contents/data/v1/${path}?ref=${encodeURIComponent(revision)}`);
    return JSON.parse(Utilities.newBlob(Utilities.base64Decode(result.content)).getDataAsString());
  }
  function commit(base, files, message) {
    const tree = request("post", "/git/trees", {
      base_tree: base.tree,
      tree: Object.entries(files).map(([path, value]) => {
        const proposal = /^schedule-proposals\/[a-f0-9]{64}\.json$/.test(path);
        if (!proposal &&
            !/^alerts(?:\.json|\/(?:index\.json|health\.json|history\/\d{4}-\d{2}\.json))$/.test(path)) {
          throw new Error("invalid_public_path");
        }
        return {
          path: proposal ? `data/${path}` : `data/v1/${path}`, mode: "100644", type: "blob",
          content: JSON.stringify(value, null, 2) + "\n"
        };
      })
    }).sha;
    return request("post", "/git/commits", { message, tree, parents: [base.sha] }).sha;
  }
  function publish(base, files) {
    const sha = commit(base, files, "Update ferry SMS alerts and checker health");
    // Non-fast-forward updates fail; never overwrite a concurrent schedule/alert update.
    request("patch", "/git/refs/heads/main", { sha, force: false });
  }
  function openReview(base, files, branch, title, body, draft) {
    const pulls = request("get", `/pulls?state=all&head=noahwelter:${branch}&per_page=1`);
    if (pulls.length) return pulls[0];
    if (!request("get", `/git/ref/heads/${branch}`, undefined, true)) {
      const sha = commit(base, files, "Propose explicitly disclosure-approved ferry alert");
      request("post", "/git/refs", { ref: `refs/heads/${branch}`, sha });
    }
    return request("post", "/pulls", {
      title, head: branch, base: "main", body, draft
    });
  }
  function review(base, files, id) {
    openReview(base, files, `sms-review-${id}`, "Ferry SMS alert needs review",
      "This exact text was locally approved for public disclosure, not automatic publication. " +
        "Verify meaning, source and dates; preserve newer alerts when resolving conflicts. " +
        "Forwarding is not proof of authenticity. This PR must not alter schedules or live status. " +
        "If a schedule change is needed, use the separate draft schedule proposal.", false);
  }
  function scheduleReview(base, alert) {
    const pull = openReview(base, {
      [`schedule-proposals/${alert.id}.json`]: {
        schema_version: 1, decision: "manual_schedule_review_required", alert
      }
    }, `sms-schedule-${alert.id}`, "Ferry SMS schedule proposal needs manual completion",
    "Disclosure-approved ferry text suggests a schedule change. No schedule edits were inferred. " +
      "Verify against the official source, add only explicitly supported changes to data/v1/schedule.json, " +
      "run the existing coordinator check and obtain manual schedule review before marking ready. " +
      "Do not change live status automatically. Merging this proposal alone has no schedule effect.", true);
    request("post", `/issues/${pull.number}/labels`, { labels: ["schedule-review"] });
  }
  return { head, read, publish, review, scheduleReview };
}

if (typeof module !== "undefined") module.exports = ferryGitHub;
