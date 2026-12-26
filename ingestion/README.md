# Ferry SMS ingestion (not live)

For the iPhone shortcut used in testing, which needs no mail access, see
[receiver/README.md](receiver/README.md). The rest of this page is the Gmail poller.

This is an opt-in Google Apps Script V8 program, separate from the daily Python
scraper. Nothing is deployed, authorized, or enabled by merging it. The initial
empty feed and `not_configured` health are intentional, not evidence of no alerts.
Companion consumer: [noahwelter/MadFerry#17](https://github.com/noahwelter/MadFerry/issues/17).

**Rollout is blocked:** only a subscription confirmation has been observed.
There is no verified ferry advisory, forwarding sender, subject, or body format.
Do not treat the synthetic test envelope as a real Google Voice format.
Until a real message can be reviewed privately and confidently, keep it held.

## Trust boundary

Google Voice forwards to the owner's Gmail; Apps Script reads a dedicated Gmail
label, checks an exact envelope, and matches an entire normalized SMS against a
finite, locally reviewed catalog. With `PUBLISH_UNLISTED=true` it also publishes
other text from that exact envelope, as described below. It never uses an LLM, sends SMS, calls Voice
APIs, or sends mail content to an AI service. Only disclosure-approved
catalog text, or unlisted text that passes the automatic checks, reaches GitHub. All configuration, sender/recipient details, Gmail
IDs, attachments and unknown message bodies stay in Google. A digest of the Gmail
message ID is the public deduplication key; identical text in a new message is a
new alert, while retries of the same Gmail message are idempotent.

Sender checks **do not authenticate the ferry**. A spoofed message containing an
exact approved text can pass. Published records are `unverified_forward`, never
authenticated service status. The text guard blocks obvious phone numbers,
addresses, web links, markup and controls, but is not a general PII detector.
Human review of every complete catalog entry is the primary disclosure gate
unless `PUBLISH_UNLISTED` is on. Never add free-form captures, keyword-only recognition, or templates containing
personal details. Messages are matched with outer whitespace and CRLF normalized;
there is no paraphrasing or guessing.

### Publishing unlisted texts

`PUBLISH_UNLISTED` is off unless set to exactly `true`. When on, a text that
matches the exact envelope but no active catalog entry is published word for
word, without a person reading it first. It is titled "Ferry text alert", filed
as `general`, and has no start or end time: nothing is guessed from the wording,
and it never changes status or schedules. Catalog entries still take priority,
including `review` entries, so use one to give known wording a better title.

A trailing opt-out line such as `Rply STOP to stop` is removed first. A text is
held if it contains a link or web address other than `madferry.com` (exact host,
optional `www.`, plain path only), an email address, phone number, long run of digits, markup or control characters, or looks like a
sign-up, subscription or access-code message. These checks are pattern matching:
they can miss private details such as a name, and can hold a genuine alert (for
example one that includes a phone number or a date written `12-24-2026`), so check
`MadFerry/held` regularly. **A spoofed message with the expected envelope would be
published.** Turn this on only after the envelope has been verified against real
messages, and only for a mailbox label that receives nothing but ferry texts.

To correct a published text, edit both `alerts.json` and its monthly history file.
To go back to approved texts only, remove the property.

Unknown messages, subscription confirmations, altered wrappers, HTML-only
messages, attachments, multiple plain-text parts, and unrecognized wording (when
`PUBLISH_UNLISTED` is off) get
private `MadFerry/held` plus `MadFerry/processed` labels. They are never uploaded
as artifacts, issues, PRs or logs. Review them in Gmail. To reconsider a held
message after safe configuration changes, remove its processed label. Do not
paste private mail, phone numbers, access tokens or account details into issues.

For recognized text with uncertain interpretation, `publication: "review"`
opens an idempotent public alert-review PR **only if** `safe_to_disclose: true`
was explicitly set after private review. Otherwise leave the text out of the
catalog and hold it. An alert-review PR updates only alert feeds, not schedules.
Closing it rejects publication; retries do not reopen it. Preserve the union of
alert history and newer current alerts if resolving a concurrent PR conflict.

`schedule_change` also opens a separate **draft**, `schedule-review`-labeled proposal PR containing
only the already disclosure-approved alert. No trip data is inferred. A human
must verify the source, complete the actual schedule edits, run the existing
Python validator, and use the normal manual schedule-review process. The proposal
alone never changes schedules. Neither path writes `live.json` or overrides.

## Manual setup

1. Review the [Voice policy](https://support.google.com/voice/answer/9230450)
   and [messaging limitations](https://support.google.com/voice/answer/115116).
   Google documents forwarding under
   [Get notifications in Gmail](https://support.google.com/voice/answer/165221?hl=en&co=GENIE.Platform=Android).
   Enable **Messages > Forward messages to email** yourself in Google Voice.
   This is receiving-only, not automated sending or a short-code workaround.
   Google may reclaim inactive numbers; receiving alone is not promised to
   prevent reclamation. Monitor Google's notices and do not automate activity.
2. Privately inspect a genuine advisory and its complete Gmail MIME structure.
   Confirm it contains exactly one plain-text body and can be split by an exact
   nonempty prefix/suffix without exposing the wrapper, phone numbers, or links.
   The exact From, To and Subject must be consistent. If they vary or the adapter
   cannot safely isolate the text, stop; extend and test the adapter privately
   before enabling it. An unknown real format is a blocker, not a reason to loosen
   matching. A dedicated alert-only mailbox is preferable.
3. In Gmail create four distinct labels: `MadFerry/input`,
   `MadFerry/processed`, `MadFerry/held`, `MadFerry/review`. Create a narrow Gmail
   filter applying input to candidate Voice forwards; do not label the whole inbox.
   Filter and sender matching are candidate selection, not authenticity checks.
   Obtain label IDs privately through Gmail API's labels list / Apps Script.
4. Create a private standalone Apps Script project. Copy `Core.js`, `GitHub.js`
   and `Code.js` into separate script files; copy `appsscript.json` into the
   manifest. Enable advanced **Gmail API v1**; enable the Gmail API in the linked
   Google Cloud project if using a standard project. Do not share the editor
   project. Only the read-only health handler described below may be published.
   The explicit `gmail.modify` scope grants broad
   mailbox read/label access; it cannot be constrained to just one label.
5. Create a fine-grained GitHub token restricted to **this repository** with
   Contents read/write and Pull requests read/write. Store it only as the
   `GITHUB_TOKEN` Script Property. It writes safe alert data directly to main
   and opens review PRs; branch rules may prevent direct publishing. Do not
   weaken branch protection silently: if an authorized bot cannot write main,
   keep disabled and resolve that deployment decision with the maintainer.
   A PAT push, unlike the default Actions token, can trigger the existing Pages
   workflow. The new implementation has no GitHub Actions secret requirement.
6. Add Script Properties below in the private project. There is deliberately no
   deployed catalog or default sender. The JSON must be valid; all string
   comparisons are exact. Do not configure production from the synthetic example.

| Property | Value |
|---|---|
| `ENABLED` | Leave absent or `false` until all gates pass; then explicitly `true` |
| `GITHUB_TOKEN` | Restricted token described above |
| `INPUT_LABEL_ID` | ID of the input label |
| `PROCESSED_LABEL_ID` | ID of the label named exactly `MadFerry/processed` |
| `HELD_LABEL_ID` | ID of the private held label |
| `REVIEW_LABEL_ID` | ID of the private review label |
| `ENVELOPE_JSON` | Object with nonempty exact `from`, `to`, `subject`, `prefix`, `suffix` strings |
| `CATALOG_JSON` | Array of reviewed entries described below; may be empty only when `PUBLISH_UNLISTED` is `true` |
| `PUBLISH_UNLISTED` | Optional. Exactly `true` publishes unlisted texts that pass the checks above |

Each catalog entry has `match` (complete clean original SMS), `category`, `title`,
`text` (human-reviewed cleaned summary), `publication` (`auto` or `review`),
and explicit `safe_to_disclose: true`. `match` must include ferry/crossing context.
The categories are `service_disruption`, `schedule_change`, `holiday`, `general`,
and `fallback`. Fallback is a recognized and disclosure-approved text, not an
unknown-message escape hatch. The catalog limit is 100 entries of at most 2,000
characters per text field.
The entire `CATALOG_JSON` property must also fit Google's **9 KB per-value**
limit; the entry count is not a promise that 100 long templates will fit.

Optional `starts_at` / `ends_at` must be complete UTC ISO timestamps with
milliseconds, derived from **explicit known source information**, never guessed
from "today", "until further notice", missing dates, or assumptions about service
resuming. Leave null/absent unless the date and timezone are certain. Exact
one-off dated templates must be retired; a received message at/after a rule's
explicit end is held rather than reusing that rule. A rule is not a date parser.

7. Run the offline tests first: `node --test ingestion/tests/*.test.js`
   (Node 22 or later; no packages). These use synthetic mail and mocked APIs.
   Then explicitly enable and run `ferryPoll` manually in your private project,
   accepting Google's authorization only after checking the scopes. Confirm
   approved content only, private holds, duplicate retry, GitHub writes and Pages
   deployment. No live authorization or end-to-end testing was done by this PR.
8. For public checker health, manually deploy this project's `doGet` handler as
   an Apps Script **Web app**, executing as the owner, with **Anyone** access
   (including signed-out clients). Follow Google's
   [web app](https://developers.google.com/apps-script/guides/web) and
   [JSON Content Service](https://developers.google.com/apps-script/guides/content)
   documentation. The handler ignores all request parameters, cannot trigger
   polling, and returns only allowlisted health fields; it never exposes OAuth
   tokens, properties, Gmail data or configuration. There is no `doPost` handler.
   Public code still executes under the owner's authority: review it before
   deployment. Do not share editor access or use the editor-only `/dev` URL.
   Verify the `/exec` URL signed out, including stale, disabled and error states.
   If anonymous access is unavailable under the account's policies, keep the
   feature disabled rather than asking consumers to authorize Gmail access.
   **No deployment or authorization is performed by this repository.**
9. In a one-time manually reviewed repository change, set `checker_url` in
   `data/v1/alerts/health.json` to the verified
   `https://script.google.com/macros/s/<deployment-id>/exec` URL. This URL is public,
   not a secret. The static document is a discovery descriptor, not a heartbeat.
   Its initial null URL and `not_configured` state must not be changed to `ok`
   merely because a URL was entered. Consumers fetch live health separately.
10. Run `installFerryTrigger` manually to install one one-minute trigger. It
   refuses duplicates. Monitor the Apps Script execution dashboard, Gmail holds,
   GitHub Actions/Pages and the public health endpoint, including failure alerts
   Google sends to the trigger owner. Do not declare operational until these
   checks and runtime measurements succeed.

## Public contract: version 1

All paths below are relative to the existing public feed root, whose current
`v1` prefix is `https://noahwelter.github.io/MadFerry-data/v1/`.
Timestamps are UTC ISO-8601 with milliseconds. Feed `generated_at` starts as null
before the first real content publication, not before the first empty poll.
JSON strings are plain text; consumers
must render them as text, not HTML.

- `alerts.json`: `{schema_version:1, generated_at, alerts:[...]}`.
  Alert fields are `id` (opaque stable 64-character lowercase hex),
  `category`, `title`, `text`, `original_text`, `received_at` (Gmail reception,
  **not** guaranteed SMS send time), `published_at` (first automatic publication
  or review proposal time), nullable `starts_at`, nullable `ends_at`,
  `source:{type:"google_voice_sms"|"iphone_shortcut_sms",name:"Madeline Island Ferry SMS",url:"https://madferry.com/"}`,
  and `verification:"unverified_forward"`. In a merged review PR the recorded
  proposal time can precede actual availability; it is not the merge timestamp.
  `original_text` is only the matched, whitespace-cleaned SMS, not the email.
- `alerts/index.json`: `{schema_version:1, generated_at, archives:[{month,path,count,updated_at}]}`.
  Month keys are `YYYY-MM`, newest first, by `received_at`.
  Paths such as `alerts/history/2026-12.json` resolve relative to the `v1/` root
  (not relative to `alerts/`). Refresh this small index; fetch only changed
  `updated_at` months or fetch history on demand. HTTP conditional GETs can
  further reduce transfer. Empty polls and health reads do not touch GitHub,
  feed `generated_at`, or archive `updated_at`. The current and index documents are small at expected SMS volume;
  no full-history download is needed at app launch.
- `alerts/history/YYYY-MM.json`: `{schema_version:1,month,alerts:[...]}`.
  All published history, including ended alerts, is retained in month files and
  Git. Never prune months to fix stale current alerts. At unexpected volume,
  archive size can exceed GitHub Contents API's supported inline encoding; this
  fails closed rather than silently dropping history and needs a new shard
  contract/version. Unknown/held mail is not public history.
- `alerts/health.json`: `{schema_version:1,state,last_attempt_at,last_success_at,stale_after_seconds:300,publication_enabled,last_error_code,checker_url:null|string}`.
  This is a static discovery document. `checker_url` is an additive optional v1
  field, initially null. If present, it must be a reviewed HTTPS Apps Script
  `/macros/s/<deployment-id>/exec` URL. Fetch it once per refresh, follow Google's
  redirect to `script.googleusercontent.com`, and validate the returned JSON
  using the same health schema (without needing a nested `checker_url`).
  Only the live response is authoritative when a checker URL is configured;
  if it fails, reports a login page, or has invalid data, report health unknown,
  never use the static descriptor as a fresh success or follow nested pointers.
  With no URL, the initial static `not_configured`/null timestamps remain truthful.
  Older clients that ignore the field will conservatively see unknown health.
  Native HTTP clients must follow redirects; browser CORS behavior needs separate
  deployment testing. Do not add JSONP or execute returned text as JavaScript.
  The dynamic response is
  `{schema_version:1,state,last_attempt_at,last_success_at,stale_after_seconds:300,publication_enabled,last_error_code}`.
  State is `not_configured`, `ok`, `backlog`, or `error`.
  Error code is null, a safe configuration/validation code (such as
  `invalid_envelope`), an HTTP status code such as `github_http_403`, or generic
  `poll_failed`; raw provider responses and private error details are never logged.
  Successful polls, including empty inboxes, store fresh health in Script
  Properties after required publication and Gmail acknowledgements succeed.
  A poll records `poll_incomplete` before work and preserves the previous success
  until completion; known failures record a safe error code locally, without a
  failure commit. `doGet` only reads that state. A read, deployment or HTTP request
  **never manufactures a success timestamp**. Disabled, absent, malformed or
  inaccessible state is not healthy. A killed/exhausted trigger cannot finish
  its stored attempt; consumers must independently check age and state.

Consumers must independently discard explicit ended alerts from current view.
The current file is the last published content snapshot, not an idle clock:
explicit ended alerts are pruned on the next content update, with no expiry-only
or heartbeat commits. They disappear from the app's current view at `ends_at`
even while ingestion is idle or stopped. An unknown end remains
null indefinitely, not "resolved". Mark undated alerts potentially outdated after
24 hours from `received_at`; never infer resumed ferry service or alter trips.
Fetch full history on demand. A future `starts_at` is an upcoming notice, not
evidence of a present disruption.

Treat null, invalid, future or more-than-300-second-old `last_success_at` as stale;
anything other than `state: "ok"` is unhealthy even with a recent success. Missing
or failed health fetch is unknown/unhealthy, not healthy by default. `isStale` in
`Core.js` is the reference timestamp logic. Recent `ok` means only that the Gmail
query completed and any required alert publications/reviews and acknowledgements
succeeded. Idle success does not probe GitHub credentials or availability.
It cannot prove upstream SMS delivery,
sender authenticity, absence of held alerts, or successful Pages deployment.

## Operations, limits and recovery

As checked on 2026-12-22, Google documents
[one-minute installable triggers](https://developers.google.com/apps-script/guides/triggers/installable)
and consumer [daily quotas](https://developers.google.com/apps-script/guides/services/quotas)
of 90 minutes trigger runtime, 20,000 mail read/write operations and 20,000 URL
Fetch calls. These can change and are shared with other scripts. At 1,440 polls
per day the average runtime budget is just **3.75 seconds per poll**. The idle
baseline lists one label and verifies one label name, batches configuration
reads, and stores local health. **There are no idle GitHub requests, commits,
Pages runs or URL Fetch calls**, including on known Gmail/configuration failures.
An offline regression simulates all 1,440 daily polls and verifies zero GitHub
activity while success timestamps advance only on completed polls. This proves
the removed work, **not real Google latency or daily quota feasibility**.
Mail bursts add reads, labels, archives and PR calls.
**Feasibility of sustained one-minute operation is not established by
offline tests.** Measure a full day with the real account before promising it.
If quotas/runtime cannot sustain it, stop, report degraded health and revisit
cadence/hosting; do not add billing, paid AI or silently claim one-minute service.

The original two-minute static heartbeat would have caused roughly 720 idle
commits/Pages runs per day. It has been removed. GitHub now changes only for
actual safe alert content or disclosure-approved review proposals; retrying an
already published alert does not create another main-branch commit.
The health endpoint needs no new paid service or billing account, but is not
unlimited: Google also documents 50,000 daily Properties read/write operations
and 30 simultaneous executions per user. Each health request reads two properties;
polling, other scripts and public traffic share relevant account quotas. Fetch
health on demand while viewing alerts, coalesce requests in the client, and test
real traffic. Unavailable, cached-old, rate-limited or denied responses are
unknown/stale, not healthy. Do not promise arbitrary audience scale.

GitHub provides free standard Actions usage for public repositories, but
[API limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api),
secondary content-creation limits, Actions availability, deployment latency,
shared quotas and future policy changes still apply. Polling approximately each
minute is not an end-to-end one-minute delivery SLA. A fresh dynamic checker
does not prove Pages has deployed a newly committed alert. Never equate a commit
with a deployed page.
This script does not use or require the existing scraper's paid-capable LLM key.

**Remaining rollout gate:** measure a full day of trigger runtime, Gmail/API
operations, Properties usage, and on-demand health traffic in the real account.
No live measurements exist yet, and authorization is intentionally not automated.
If the 3.75-second average budget or anonymous health delivery cannot be met, the
free approximately-one-minute requirement remains blocked. Feasible conditional
alternatives are a user-approved slower cadence with an explicitly revised
freshness contract, or the same polling/health design on an already-owned
always-on host if one is available. Neither is silently selected here. Do not
hide quota exhaustion by extending timestamps or add paid services.

A script lock prevents overlapping polls. Each poll handles at most 20 messages
and reports `backlog` when more remain; a sustained flood requires intervention,
not broader inbox access or unbounded processing. Held messages are acknowledged
individually so a new message on the same thread is still processed. Messages
are neither deleted, marked read, moved, nor automatically replied to. Removing
input from private mail and reviewing labels is an owner's decision.

GitHub writes a single tree/commit and advances main only fast-forward; concurrent
scraper/reviewer updates fail instead of overwriting them. Pending mail retries
next poll; archive deduplication preserves first publication. A successful commit
followed by a label failure also safely retries. Review branch creation followed
by PR failure is recovered on retry. Do not delete pending review branches or
their PRs while processing; closed PRs are an intentional rejected decision.
Public PRs/branches are disclosure, even before merge. Never use review PRs as a
privacy queue.

To disable: delete the `ferryPoll` trigger and set `ENABLED=false`; the dynamic
endpoint immediately reports `not_configured` with `publication_enabled:false`,
preserving last-success timestamps for audit. Do not delete the stored snapshot
to fake a fresh state. If the endpoint is unavailable, the independent stale
check will age out. Retire the public web deployment and remove its static
`checker_url` when appropriate. Revoke the GitHub token and Google's authorization when
retiring it. Keep existing archives. If private content is ever disclosed, stop
ingestion immediately and follow GitHub's sensitive-data removal process; deleting
only the latest JSON does not remove Git history, public PRs, forks or caches.
