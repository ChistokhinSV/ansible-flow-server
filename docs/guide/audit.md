# The audit log

[The guide](README.md)

![The audit log grouped by day](images/audit.png)

Every action that changes server state — or tries and is refused — writes an immutable entry to the
audit log:

- **What is recorded**: timestamp, actor (and token name if used), source (`ui`, `api`, `git`,
  `mcp`, `cli`), action (`run.launch`, `grant.change`, `session.sign-in`, `secret-provider.read`,
  …), target object ID and display name (preserved even after deletion), outcome (`ok`, `refused`,
  `failed`), HTTP status, client IP and request ID.
- **No secrets**: request text and secret values are never logged — only changed field names,
  booleans, numbers, refusal reasons and approval decision comments.
- **Requests nobody signed in for**: refused requests with an unknown token or a broken body are
  recorded too, at most 20 from one address (and 500 in all) within 15 minutes, so nobody can fill
  the log from outside. The last entry says `notRecorded`. Wrong passwords are always recorded.
- **Viewing and exporting**: administrators browse entries grouped by day under **Govern › Audit
  log** (`/admin/audit`), filter by actor, category, outcome, source or date range (a **Since**
  after **Until** is said, not shown as an empty log), and export up to 50,000 matching entries as
  **CSV** or **JSON** (`/api/v2/audit/export`). With more, the newest are taken and the file's name
  says so (`audit-20261118-0904-newest-50000-of-120227.csv`; also the `X-Total-Count` header):
  export the rest with **Until**.
- **Retention**: entries older than `AFS_AUDIT_KEEP_DAYS` (`365` by default; `0` keeps forever) are
  pruned hourly. For continuous forwarding to a SIEM, see [Event streaming](event-streaming.md).

The [API reference](/docs/api) lists `/api/v2/audit`, `/api/v2/audit/export`, their filter and
paging parameters, and who may call them.
