# iPhone text receiver (testing)

An iPhone that gets the ferry line's texts sends each one to a private web address
(a Google Apps Script web app). The script checks the text and adds it to the feed.
It has no access to anyone's email. Nothing is deployed by merging this folder.

This is for testing. Alerts depend on one phone being on, connected and running its
automation, and nothing reports a text the phone failed to send. The feed's
`checker_url` stays null, so the app keeps saying that the text checker is unavailable.

## Switch it on (repository owner)

1. Create a **fine-grained GitHub token** limited to this repository, with
   **Contents: Read and write** and an expiry date.
2. At [script.google.com](https://script.google.com), create a new project. Keep it
   separate from the Gmail poller, and don't share it.
3. Add three script files with the contents of `../Core.js`, `../GitHub.js` and
   `Receiver.js`. In Project Settings, turn on **Show "appsscript.json"**, then
   replace that file with the one in this folder.
4. In the editor, run `createReceiverKey` once and accept the permission prompt.
5. In **Project Settings > Script Properties**, add `GITHUB_TOKEN` (the token) and
   `ENABLED` (`true`). Copy the value of `RECEIVER_KEY`.
6. **Deploy > New deployment > Web app**. Execute as **Me**, access **Anyone**. Copy
   the address ending in `/exec`.
7. Send the address and key privately to whoever has the iPhone. Never put the key or
   token in this public repository, an issue or a pull request.

After changing the code, use **Manage deployments > Edit > New version**, which keeps
the same address.

## Shortcut

`send-ferry-text.plist` is the unsigned source, with no address or key in it. On a Mac:

```sh
cp send-ferry-text.plist "Send ferry text.shortcut"
shortcuts sign --mode anyone --input "Send ferry text.shortcut" --output "Send ferry text signed.shortcut"
```

Installing the signed file asks for the address and key. Tapping the shortcut without a
text checks the connection and publishes nothing. On the iPhone, a personal automation
(**Message**, from the ferry line's number, **Run Immediately**) runs it for each text.
After setup the shortcut contains the key, so don't share it from the phone.

## What it accepts

`POST` JSON: `{"key": "...", "text": "..."}`. Replies are always HTTP 200 with
`{"result", "message"}`, where `result` is `published`, `held`, `duplicate`, `connected`,
`denied`, `off` or `error`.

- Texts go through the same checks as `PUBLISH_UNLISTED` in the [main guide](../README.md).
  They are published word for word, without a person reading them first.
- Held or failed texts are not stored or logged. They remain on the phone.
- The same text within 10 minutes is ignored, and at most 20 are published in 24 hours.
- **Anyone with the key can publish text that passes the checks.** The script can't tell
  who really sent a text; it trusts the phone's sender filter.

To stop, set `ENABLED` to `false`. If the key leaks, delete `RECEIVER_KEY`, run
`createReceiverKey` again and update the shortcut. When retiring this, also archive the
deployment and revoke the token.
