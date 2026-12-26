# Nichevo data

Unofficial machine-readable ferry schedule and service status for Madeline
Island, Wisconsin. Verify travel information with the
[official ferry website](https://madferry.com/).

The public feed is hosted at
[`noahwelter.github.io/Nichevo-data`](https://noahwelter.github.io/Nichevo-data/):

- [`v1/schedule.json`](https://noahwelter.github.io/Nichevo-data/v1/schedule.json)
- [`v1/live.json`](https://noahwelter.github.io/Nichevo-data/v1/live.json)
- [`v1/alerts.json`](https://noahwelter.github.io/Nichevo-data/v1/alerts.json)

The coordinator fetches the official pages, validates extracted schedules and
archives extraction records to retain seasons when source images disappear.
GitHub Actions runs it daily at 10:15 UTC. Live status is committed directly;
schedule changes require review in a pull request before publication. Extraction
problems are reported in an issue. GitHub Pages publishes the versioned feed files.
Ferry text alerts are being tested with an [iPhone shortcut](ingestion/iphone/README.md)
that starts the **Add ferry text** job for each text. They depend on one phone, so an
empty feed does not mean there are no ferry alerts. An alternative
[Gmail and Google Apps Script poller](ingestion/README.md) has never been switched on.

## Alert titles

Ferry texts and website alerts get a type and a title in one format, such as
"Cancelled: 3:00 PM from Bayfield". Code picks the first part from the type:

| Type | First part |
| --- | --- |
| `cancellation` | Cancelled |
| `delay` | Delayed |
| `schedule_change` | Schedule change |
| `service_disruption` | Service alert |
| `general` | Update |

An AI service suggests the type and the detail. The ferry line's own words are always
published unchanged. The detail may only use words from one sentence and must keep its
times, dates and places. "Cancelled" and "Delayed" need a sentence that plainly says so,
never "not", "may" or "resumed". If the detail is missing or could mislead, it becomes
"See details". If the AI is unsure, slow or unavailable, texts get the title "Ferry line
text" and website alerts get none. The type never changes the ferry
status. Each new alert uses one AI request, or two if the first fails; an alert that
already has a title uses none. Automatic tests never call the AI. **Try alert titles** in
the Actions tab does, for nine made-up messages, so run it by hand and only when needed.

## Notifications

After new alerts are published, the **Send notifications** job saves each one to the
Nichevo app's public iCloud database, and iCloud notifies everyone who turned on ferry
alerts in the app. An alert is sent once: iCloud refuses a second copy. Texts older than
a day are never sent. Each alert is marked with the kind people can choose in the app:
`disruption` (cancellations, delays and service alerts), `schedule` or `update`. An alert
without a clear type, or one that mentions a cancellation or delay without being labelled
as one, is marked `unclear` and goes to everyone with ferry alerts on. If sending fails, the next run tries again. Until the secrets below
are set, the job sends nothing.

| Actions secret | Value |
| --- | --- |
| `CLOUDKIT_PRIVATE_KEY` | Private key made with `openssl ecparam -name prime256v1 -genkey -noout` |
| `CLOUDKIT_KEY_ID` | Key ID that CloudKit Console shows for the production environment |
| `CLOUDKIT_DEV_KEY_ID` | The same for the development environment (only for tests) |

Start the job by hand to send a test notification. Choosing **production** sends it to
everyone who turned on ferry alerts. The database layout is in the app repository.

## Configuration

Enable GitHub Pages with **GitHub Actions** as the source, and allow Actions to
create pull requests in the repository settings. Set the `LLM_API_KEY` Actions
secret to an API key for an OpenAI-compatible provider, used to read schedules and
write alert titles. Optional
`LLM_MODEL` and `LLM_BASE_URL` repository variables select another model or
endpoint. Use a provider you trust with your API key. Provider usage may incur
charges. Never commit credentials.

## Coordinator

Python 3.9 or later is required; there are no third-party Python dependencies.
From the `coordinator/` directory:

```sh
python3 -m unittest discover -s tests -t .
python3 -m nichevo_coordinator check --data ../data
python3 -m nichevo_coordinator render --data ../data
python3 -m nichevo_coordinator run --data ../data --out ../out --no-llm
```

Set `LLM_API_KEY` to run extraction without `--no-llm`. The run writes
`out/report.md`: exit code `0` indicates success, `3` indicates reported
problems, and `1` indicates an unexpected failure. Schedule data with
validation problems is not published.

### Manual status overrides

Create `data/overrides.json` to override the automatic status, then run
**Daily schedule scrape** from the Actions tab:

```json
{
  "mode": "closed",
  "message": "No crossings due to high winds",
  "until": "2026-11-05",
  "disrupted": true
}
```

`mode` must be `ferry`, `windsled`, `ice_road`, or `closed`. The `until` date
is inclusive; omit it for an indefinite override. Remove the file or let it
expire to resume automatic status.

## License

Project code is available under the [MIT License](LICENSE). The license does
not cover third-party ferry data, images, trademarks, or website content.
