# Event streaming

[The guide](README.md)

Administrators can forward [audit entries](audit.md) and run summaries in real time to a SIEM or
observability backend under **Govern › Settings › Event streaming** (`/admin/streams`):

| Destination       | Audit entries                              | Runs                                                                             |
| ----------------- | ------------------------------------------ | -------------------------------------------------------------------------------- |
| **Syslog**        | One RFC 5424 message per entry             | `run.started` and `run.ended` structured messages (`run@32473`)                  |
| **OpenTelemetry** | One OTLP log record (`afs.audit.<action>`) | One OTLP trace on completion (queue span + per-step spans with port host counts) |

Flow input values and secrets are never exported to either destination.

## Syslog and OpenTelemetry settings

- **Syslog**: supports **TLS** (RFC 5425, port `6514` default, optional custom CA), **TCP** (octet
  counting or newline framing) and **UDP** (labs only). Facility (`13` default), enterprise number
  (`32473`), hostname and BOM are configurable under **More options**. Deduplicate replayed messages
  on reconnect using `audit@32473 id`.
- **OpenTelemetry**: sends gzipped OTLP/HTTP JSON to `<endpoint>/v1/logs` and `<endpoint>/v1/traces`
  (for example `https://collector.example.com:4318`), with encrypted custom headers (`Authorization`,
  `api-key`), `deployment.environment.name`, and optional host names on spans. Audit entries for a
  run share its `traceId`.

Click **Test** on any destination to send a probe immediately and see plain-language diagnostics
(untrusted CA, hostname mismatch, gRPC port used instead of HTTP `4318`, or unreachable host). The
button reads **Testing…** until the answer comes. A test that fails also sets the destination's
**Status** to failing and its **Last error** (starting with `Test:`), and is a `failed` entry in
the audit log. A destination that is off stays off: a failed test is its last error only. Once a
destination's settings are changed, the last test's line goes: it was about the old ones. A
change's audit entry names only the fields that changed. Adding or changing a destination also
records where it sends (`to`: a syslog receiver's `host:port`, or the OTLP endpoint without any
user or password in it), and `from` when a change moved it elsewhere.

## Outbox and backpressure

While a destination is unreachable, events queue in the database (up to `100,000` rows or `7` days
by default) and drain in order in batches of `500` with exponential retry (5 s up to 1 min).
Each destination has a queue of its own, so one that is slow or stuck holds up no other. A syslog
receiver that stays connected and takes nothing for 30 seconds is disconnected and counts as
unreachable; what it was sent last comes again.
An OpenTelemetry collector that answers with an error counts as unreachable too: an expired token
(`401`) or a wrong path (`404`) loses nothing. Turn **Runs** off for a collector that takes no
traces: they wait otherwise. Only an entry it refuses while it takes others (`400`, `413`, `422`, or
`500` five times over about an hour and a half) is dropped. What is dropped, also over the limits, is
counted on the page and recorded in the audit log as `stream.dropped`.
Administrators are [notified](notifications.md) after 15 minutes of continuous failure, and backlog
metrics are exposed on `/metrics` (see [Operations](operations.md)).

The [API reference](/docs/api) lists every `/api/v2/admin/streams` call and who may make it.
