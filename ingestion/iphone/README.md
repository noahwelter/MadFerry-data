# Ferry texts from an iPhone (testing)

An iPhone that gets the ferry line's texts sends each one to the
[Add ferry text](../../.github/workflows/add-ferry-text.yml) job. The job checks the
text and publishes it to the Nichevo app. No Google account, email or server is involved.

This is for testing. Alerts depend on one phone being on, connected and running its
automation, and nothing reports a text the phone failed to send. The feed's
`checker_url` stays null because there is no text checker in this setup.

## Create the key (repository owner)

GitHub only lets the repository's owner make this kind of key.

1. Open [New fine-grained token](https://github.com/settings/personal-access-tokens/new).
2. Name it `Nichevo iPhone texts` and choose an expiry date.
3. Under **Repository access**, choose **Only select repositories**, then `Nichevo-data`.
4. Under **Permissions > Repository permissions**, set **Actions** to **Read and write**.
   Add nothing else (GitHub adds read-only Metadata itself).
5. Generate the token and send it privately to whoever has the iPhone. Never put it in
   this repository, an issue or a pull request.

The key can't change code or data directly. It can start, stop and re-run any job here,
including the daily scrape, which may use paid AI credit, and can turn jobs off or
delete their logs. If it leaks, delete it on GitHub and make a new one.

## Shortcut

`send-ferry-text.plist` is the unsigned source, with no key in it. On a Mac:

```sh
cp send-ferry-text.plist "Send ferry text unsigned.shortcut"
shortcuts sign --mode anyone --input "Send ferry text unsigned.shortcut" --output "Send ferry text.shortcut"
```

Installing the signed file asks for the key. Tapping the shortcut without a text checks
the connection and publishes nothing.

The file includes an iOS 27 **Message** automation with no sender. Without one it might
run for every text, so add the key last:

1. Install the file and type `x` when it asks for the key.
2. Tap **Edit** and set the automation's **Sender** to a contact with the ferry line's number.
3. Replace the `x` in the **Text** action with the key.
4. Turn the automation on and turn off **Confirm Before Run**. Under **ⓘ > Privacy**, turn
   on **Allow Running When Locked**.

After setup the shortcut contains the key, so don't share it from the phone.

## What the job does

- Texts go through the same checks as `PUBLISH_UNLISTED` in the [main guide](../README.md).
  They are published word for word, without a person reading them first.
- A text that passes is sent to the AI service set by `LLM_API_KEY` for a short title and
  a type. If that fails, it is published with the title "Ferry line text".
- If a text is held or can't be added, the run fails, so GitHub can notify the key's
  owner. The text itself isn't printed; read it on the phone. To add it anyway, edit the
  feed files by hand.
- The same text within 10 minutes is ignored, and at most 20 are published in 24 hours.
- **Run logs are public.** The text is read from the event file so that it isn't logged.
  Never use an input directly in the workflow file.
- **Anyone with the key can publish text that passes the checks.** The job can't tell who
  really sent a text; it trusts the phone's sender filter.

A text that never arrived can be added by hand: **Actions > Add ferry text > Run workflow**.
To stop, delete the key, or disable the workflow on its Actions page.
