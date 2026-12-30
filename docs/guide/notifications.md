# Notifications

[The guide](README.md)

A message about a check run says so in its subject and in its text; its hosts are counted by where
the check would have taken them.

The server sends notifications by **email** and **webhook** whenever action or attention is needed:

| Event                                             | Recipients                                                                                                                               |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Run waiting at an [approval](approvals.md)        | Named approvers (or `approve` holders on the flow/workspace) + `notify` list                                                             |
| Approval decided or timed out                     | Run launcher + the approval's `notify` list                                                                                              |
| Run ended                                         | Configured `notify` recipients on the [operation](runs.md#operations) (`failed` or `ended`)                                              |
| TLS certificate expiring (30/14/7/3/1 d)          | Administrators                                                                                                                           |
| [Event stream](event-streaming.md) stalled 15 min | Administrators                                                                                                                           |
| [Worker](workers.md) offline 10 min               | Administrators, once per outage                                                                                                          |
| Run out of contact with its worker                | Run launcher + the flow's operators, once per run                                                                                        |
| [Schedule](schedules.md) launched nothing         | Its owner + the operation's `notify` recipients, once for a reason (see below)                                                           |
| [Signed link](actions.md) launched nothing        | Who made it + the operation's `notify` recipients, once for a reason (see below)                                                         |
| A project's source lost commits it had            | Those with `rw` on the workspace, once for each time (see [Projects](workspaces-and-projects.md#keeping-an-external-repository-in-sync)) |

**When a schedule or a signed link launches nothing** (the flow has errors, the owner may no longer
launch it, a device is gone from the inventory, a value is missing or wrong), nobody sits in front of it.
The message says why. The same reason is told once, not at every try, until it has launched again or
the schedule was changed; scenarios that did not pass are told once for each commit. When none of those
people has an address, the flow's operators are told, then the administrators. A time skipped because
the schedule says so (**skip** after downtime or while its run goes) is not told.

**When everybody a message is for is gone** (deleted, disabled, without an address or without access
to the flow, or a group with nobody left in it), it goes to whose the run is, else to the flow's
operators, else to the administrators. The message and the delivery log say why they get it; when
nobody at all has an address, the log says **told to nobody** and why. An approval that nobody else
can both decide and be told of is told to the administrators: who may decide it stays the same. The
operation's page says which of its recipients is gone; it can still be changed and saved.

## Email, webhooks and signing

- **Email (SMTP)**: administrators configure SMTP (`STARTTLS` on `587`, `TLS` on `465`, or local
  relay) under **Govern › Settings › Notifications** (`/admin/notifications/settings`, requires an
  administrator password session). Set `AFS_PUBLIC_URL` so links in messages resolve.
  While no mail server is set, an operation that tells somebody says so on its page.
- **Webhooks and headers**: payloads are JSON with a Slack / Mattermost / Rocket.Chat compatible
  `text` line plus `event`, `at`, `server`, `run` (with its `operation`, by name, when it came from
  one) and `approval` (for a waiting approval with its `message` or `intent`, its `hosts`, and the
  [summary](approvals.md#the-summary-a-flow-computes)
  the flow computed, as text). What people typed shows in a chat as they typed it, never as a link
  or a call to the channel: in `text`, `&`, `<` and `>` are written as `&amp;`, `&lt;` and `&gt;`. A
  program reads the other fields, which hold the values as they are. Every delivery sends:
  - `X-AFS-Event` (event type, e.g. `approval.waiting`),
  - `X-AFS-Delivery` (unique delivery ID),
  - `X-AFS-Timestamp` (timestamp needed to verify the signature), and
  - `X-AFS-Signature: sha256=<hex>` — HMAC-SHA256 of `<timestamp>.<body>` using the webhook signing
    key (once generated on the settings page).
- **Signing key and redirects**: generating a new signing key **immediately invalidates the
  previous key**, and HTTP **redirects are never followed**.
- **Internal addresses are allowed**: the server calls whatever address a webhook has, also one on
  your own network, since chat and ticket systems often run there. Only administrators set webhook
  addresses. To keep the server from reaching a network, block it in the firewall in front of the
  server.
- **Test**: **Test** on a destination sends one message now and says how it went beside it. A
  destination that is switched off can still be tested; it stays off.
- **Delivery log**: **Govern › Settings › Notifications › Delivery log** lists the newest 50
  messages, newest first, and says so; **Show older** brings the next 50. Its tab is marked while a
  message was given up on in the last 24 hours; a **Test** you sent is not counted (its result is
  said where you sent it).
- **Recipients and access**: anyone sets their own email on **Account › Profile**; administrators
  set user/group webhook URLs and group emails under **Govern › People**. Run notifications are sent
  only to people who currently have permission to view that flow's runs.
- **Secrets and retries**: credentials and secrets never appear in notifications (webhook payloads
  omit run inputs entirely; approval emails mask secret-like inputs as `***`). Transient network,
  `408`/`429`/`5xx` or SMTP `4xx` errors retry from the database outbox after 1, 5 and 15 minutes,
  then 1 and 3 hours; permanent `4xx` / SMTP `5xx` refusals do not retry.

The [API reference](/docs/api) lists every `/api/v2/notifications` endpoint and who may call it.
