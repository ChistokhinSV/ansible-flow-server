# 1.4 mock-ups: distributed workers

What ADR-0041 proposes, drawn before the pages are built. Each mock-up is a static HTML page (open
it in a browser; `?theme=light` shows the light theme) and its pictures at 1280 × 800 (`-desktop`)
and 390 px (`-phone`, the whole page). Where a page and its mock-up differ once built, the page and
the guide are right. Names, hosts and addresses are fictional. The acceptance scenarios are in the
KB ("1.4 Distributed workers: user scenarios").

| Mock-up                | What it shows                                                                                                                                                             | ADR-0041 | Scenarios |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | --------- |
| `settings.html`        | Govern › Settings: the parts with their own page, settings by group, one set by the environment (fixed), two changed and not saved, ones needing a restart or never shown | §4       | 5         |
| `workers.html`         | Govern › Workers: the built-in worker and four remote ones, online, offline, update needed and draining, with tags, workspaces and slots                                  | §1, §2   | 1, 3      |
| `worker-register.html` | Register a worker: the one-time token inside the command to start it, with the certificate's fingerprint, and what the worker needs                                       | §1.3     | 1         |
| `worker.html`          | A worker's page: its runs now, recent jobs (a lost one, a scenario check, a probe), details, images; Drain, Rotate token, Revoke                                          | §1, §3   | 1, 3      |
| `launch-tags.html`     | A launch configuration's worker tags with the offered tags, where its runs go, and "Real runs need passing scenarios"                                                     | §2, §5   | 2, 6      |
| `queue.html`           | Runs › Queue: the workers' free slots and each waiting run with its tags and why it waits                                                                                 | §2       | 2, 4      |
| `run-worker.html`      | A real run lost with its worker: the reason, the output with lines received late, the worker per segment                                                                  | §3       | 3         |
| `scenarios.html`       | A flow's Scenarios tab: verdicts per commit (failed, reused, simulated only, passed) and one commit's scenarios with the host that ended elsewhere                        | §5       | 6         |

The job protocol between server and workers (§1.5) and the MCP additions (§6) have no page;
scenarios 1, 3 and 7 say what they do.

## Rules for every screen

- **Width:** at 390 px the menu folds behind its button, two columns stack, tables become one block
  per row, dialogs take the whole screen, and the settings' save bar follows the last group. There
  is no horizontal scroll.
- **Words:**
  - A run that waits says why, in one line, naming the worker or the limit.
  - A worker's state is a word and a mark (online, offline, update needed, draining), never colour
    alone.
  - A setting says where its value comes from: the environment (with its variable), this page
    (who, when) or the default.
  - A secret setting says "set" or "not set", never its value or length.
- **Keys:** the registration dialog closes with Escape and gives the focus back. The tag field
  takes Enter to add a tag and Backspace to remove the last. Ctrl+S on Settings opens Save.
- **Icon-only buttons** (the menu button) have an `aria-label` and a `title`. The state marks are
  `aria-hidden`; the word beside them is read.
