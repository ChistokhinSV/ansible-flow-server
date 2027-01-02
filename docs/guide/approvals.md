# Approvals

[The guide](README.md)

![A real run waiting at an approval gate on the run page](images/run-waiting.png)

Top-level **approval** steps pause a **Real** run in segments: once hosts reach the gate, the server
records the waiting state and releases the worker container, so waiting runs consume zero runner
slots and survive server restarts. **Check** runs pass approval gates automatically without asking
or notifying anyone.

Hosts that wait at an approval on one branch of a parallel meet the other branch again only after the
decision. If the designer version in this server cannot run such a flow that way, it refuses a
**Real** run and names the step: put the approval before the parallel or after its join.

The values that steps after the approval read are kept with the run while it waits, but never one that
holds the text of a secret. If a later step reads such a value, the run fails before anybody is asked
and names the step, the output and the secrets the run was given (never their values): give that step
the secret as an input of its own. A value that is
only the same as a secret by chance is treated the same way. With the designer version in this server,
a run also ends there when the name of a waiting device holds the text of a secret.

![The Approvals page showing a pending decision and consequences](images/approvals.png)

## Who may decide

- Users or groups with the `approve` grant on the flow or workspace (see
  [Access levels](people-and-sign-in.md#access-levels)) — narrowed to the step's named `approvers`
  when set in the flow. Administrators can always decide.
- **No self-approval by default**: whoever launched the run cannot approve it unless an
  administrator enables **Who launched a run may decide its approvals** under **Govern › Access**
  (`selfApprove`).
- **When nobody can decide**: on a server with one administrator, a run they launch has no one left
  to decide it. The launch page says so before you start it, and the approval says so while it
  waits, with the link to **Govern › Access**: give someone else **Approve**, or turn that setting
  on.
- **The same holds for who chose what an unattended run does.** A schedule or a
  [signed link](actions.md#signed-links-automated-triggers) launches as its owner, whoever changed
  it last. So the run's approvals are not decided by:
  - whoever made the schedule, or last changed its devices, inputs, mode, commit or rule, even when
    somebody else owns it;
  - whoever changed the operation it runs (its flow, inventory, devices, inputs and stored secret
    inputs, mode, credentials, environment or its published form, also by removing the form) after the schedule or the link was made.

  They are not asked for the decision. Those who may decide read which schedule started the run, who
  set it, who changed the operation, or which signed link was used, beside who launched the run. **Run again** keeps this. A new name, a new
  description or pausing the schedule bars nobody, and neither does a change made after the run was
  launched. Who edits the flow in Git or a workspace inventory is not barred: the evidence below
  shows those changes.

## Reviewing, deciding and timeouts

Open **Work › Approvals** (`/approvals`), the run's **Details** side bar, or the step on the canvas.
Before you decide, each gate shows what happens next:

- **Approve**: "The run continues now with Upgrade": the step the hosts go to next.
- **Reject**: "The run takes its rejected path: Notify on-call › Open a ticket, then ends". Runs
  that reached their approval on 1.3 name only the first step of that path.
- **If nobody decides (`settings.timeout`)**: when an approval step configures `settings.timeout`
  and nobody decides in time, the gate times out and sends waiting hosts through its **`timeout`
  port, or through `rejected` when `timeout` is not wired**. A gate with no timeout says it has no
  time limit and waits until someone decides. The time counts from when the approval opens on the
  server, by the server's clock: when a worker was cut off as its run got there, the approvers still
  have all of it. A decision sent after the time ran out is refused
  and says so: the run takes the path for no decision, never the approved one.
- **If the server stops right after a decision**: a run that did not go on before the server
  stopped goes on by itself only when the decision is at most 15 minutes old. An older one ends as
  **failed** and says when it was decided and by whom: nothing after the approval ran, and someone
  may have done the work by hand since. Check its devices, then start it again.
- **This run found**: what this run found before the approval. When the approval step has a
  **Summary** in the flow, it is what the run computed for the approvers when the hosts got there,
  for example which hosts will change and from which version to which. Then the hosts that wait
  there, and the hosts that did not get there, each with the step where it fell out and why. The
  decision is not about those. The mail to the approvers names them too.
- **Earlier check**: the latest **Check** run of the same operation that had ended before this
  run was launched: how it went and when, then that check compared with this run. Each line reads
  **same**, **differs** (and how) or **not verified**:
  - **Commit**: the flow's commit.
  - **Inputs**: the values each run was launched with, compared on the server. A plain input that
    differs is named; a secret that differs reads "a protected input differs" and is never shown.
  - **Limit filter**: the limit the run was launched with ("none, all hosts of the inventory"
    without one), the hosts chosen for a run again on some hosts, and hosts typed at launch for
    a check run. Every host is compared, also the ones a long list does not show: when two runs
    picked other hosts, the line says which, as "chosen hosts +sw-edge-08 −sw-edge-07". The
    flow's own host inputs are compared under **Inputs**.
  - **Devices**: the hosts each run actually had. A group of the same name with other members
    reads "Limit filter: same" and "Devices: differ: +fw-02"; a host the check had and this run
    does not is shown as "−sw-edge-03". When both runs used a workspace inventory, the addresses
    are compared too: "another address for fw-01" means that name now points at another device than
    the one that was checked. Hosts of a file of the repository are compared by name.
  - **Inventory**: for a workspace inventory, its name and version: "same version" when both runs
    used the same version, and the two versions when they did not. A dynamic inventory read again
    between the runs still reads "same version" and names both reads; hosts and addresses are
    compared under **Devices**, and "other variables for sw-edge-01" names the hosts that got other
    values, without showing them. For a file of the repository, "same file" means the same file
    name: its content is not compared, and it may have changed between the two runs.

  A line whose data one of the runs did not keep (an older run, a run that never got its hosts)
  reads **not verified**. With no such check run, it says "No earlier check of this operation".
  A check proves nothing about what the steps before the approval changed in this run.

  The earlier check is kept with the approval when the run reaches it, and the card says "Kept
  when the approval opened" with the time. It does not change afterwards: a later check run, or
  a change to the check run, leaves it as it was. A decided approval shows the same lines on the
  run's page, so the history says what the decision was made on. Approvals decided before the
  server kept this say "Evidence not recorded"; nothing is worked out again for them.

  An approval that was already waiting when the server was upgraded to keep it shows the facts
  as they are now, said as "Read now" with the time. To decide it, review those facts first:
  Approve and Reject send what the card showed, and if the facts changed in the meantime the
  decision is refused and the card shows them again. A decision through the API names the
  evidence it was shown in `evidenceVersion`; when that is not the approval's, it is refused with
  `409 evidence_changed` and the current evidence, and nothing is decided. Once decided, the
  approval keeps the facts it was decided on, with their version and the check they compare with.
- **Message**: the step's message, like the summary rendered by the run with its values and shown
  as Markdown and HTML (sanitised the same way, the run's secret values masked). Flows made with a
  designer before 2.0, and approvals the run had not reached, show the message as written.
  Emails, webhooks and the MCP tools give it as text.

### The summary a flow computes

An approval step and an end of a flow can have a **Summary**: a Markdown template with values of
the run, which the flow's playbook renders once when hosts reach the step (set it in the step's
Details in the editor; see the designer's guide on approvals).

- **Where it shows**: an approval's, on its card (on **Work › Approvals** and on the run's page),
  in the email and webhook that say it waits, and in the MCP tools' `approval_list` (which also
  gives `found`, `ifApproved`, `ifRejected` and the `earlierCheck` lines); an end's, on
  the run's page under **Summary**, above the hosts, and in `run_status` (`summaries`).
- **What is shown**: Markdown and plain HTML (emphasis, lists, tables, headings, links to `http`,
  `https` and `mailto`, opened in a new tab). Scripts, styles, forms, pictures, frames and every
  other attribute are removed; the text inside them stays. Emails, webhooks and the MCP tools get
  it as text, without the tags, at most 2,000 characters.
- **Styles and pictures**: when your flows come from your own sources, an administrator can set
  **Summary HTML** to `trusted` (**Settings** → **Runs**, or `AFS_SUMMARY_HTML=trusted`). Then
  summaries also keep `style` attributes and pictures (`<img>` from `https` or inline `data:`
  images), for example `<p style="color:red;">Checked {{ afd_hosts | length }} hosts</p>`.
  Whatever its styles say, a summary stays inside its own box on the page. `class` attributes,
  scripts, event handlers, forms, frames and `<style>` elements are removed at both levels. The flow's canvas renders the
  summaries in its run panel at the same level.
- **Secrets**: the run's secret values are masked in it, as in the run's output. A value that is
  secret but not known to the server as one (computed on a device, say) is not: do not put such
  values in a summary.
- A summary that could not be rendered is left out, and the run's output says why; the run goes
  on. Each is kept up to 20,000 characters.
- It needs a flow made with a designer that has summaries; older flows show none.

Enter a **Comment** (optional when approving, **required** when rejecting) and press **Approve…**
or **Reject…**: both stay at the bottom edge while you scroll through what is asked. A question then names the run, whether it is a real one, and where its hosts go. The
keyboard's focus starts on its **Keep waiting**, so a double tap decides nothing; it goes back to
**Approve…** or **Reject…** from there, and once decided to the line that says so (on the run's page,
to its approvals' heading). On **Work › Approvals** each comment box and button names its run for
screen readers. Every decision is recorded on the run, in [notifications](notifications.md) (the
email's subject starts with **Approved**, **Rejected** or **Not decided in time**) and in the
[audit log](audit.md). Runs that fail because an approval was rejected or timed out read and
filter as **rejected** (or **not decided in time**) rather than failed. When somebody else decides
while you write, the page says that your comment was not sent and shows it.

## Limits

- Approval steps must sit at the top level of a flow and two gates cannot wait simultaneously
  (`awx-segments`). A real launch of a flow with another one (in a subflow, two at once, or one that
  is turned off) is refused with the reason (422), and so are its check (`/check`), a schedule and
  a run again: nothing is queued. A check run goes, as it asks nobody.
- Stopping a waiting run closes its gate and notifies the asked approvers that no decision is needed.

The [API reference](/docs/api) lists `/api/v2/approvals`, `/api/v2/runs/:id/approvals` and who may
call each.
