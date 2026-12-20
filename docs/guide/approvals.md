# Approvals

[The guide](README.md)

![A real run waiting at an approval gate on the run page](images/run-waiting.png)

Top-level **approval** steps pause a **Real** run in segments: once hosts reach the gate, the server
records the waiting state and releases the worker container, so waiting runs consume zero runner
slots and survive server restarts. **Check** runs pass approval gates automatically without asking
or notifying anyone.

![The Approvals page showing a pending decision and consequences](images/approvals.png)

## Who may decide

- Users or groups with the `approve` grant on the flow or workspace (see
  [Access levels](people-and-sign-in.md#access-levels)) — narrowed to the step's named `approvers`
  when set in the flow. Administrators can always decide.
- **No self-approval by default**: whoever launched the run cannot approve it unless an
  administrator enables **A launcher decides their own approvals** under **Govern › Access**
  (`selfApprove`).

## Reviewing, deciding and timeouts

Open **Work › Approvals** (`/approvals`), the run's **Details** side bar, or the step on the canvas.
Before you decide, each gate shows what happens next:

- **If approved**: the step sequence hosts will run next (`Upgrade › Post-checks › Done`).
- **If rejected**: where hosts route instead (`Not approved`).
- **If nobody decides (`settings.timeout`)**: when an approval step configures `settings.timeout`
  and nobody decides in time, the gate times out and sends waiting hosts through its **`timeout`
  port, or through `rejected` when `timeout` is not wired**. A gate with no timeout says it has no
  time limit and waits until someone decides.
- **Evidence**: the latest completed **Check** run of the same operation that had ended
  before this run was launched (how it went, when, and whether at the same commit).
- **Summary**: when the approval step has a **Summary** in the flow, what the run computed for the
  approvers when the hosts got there, under the step's message: for example which hosts will
  change and from which version to which.
- **Message**: the step's message, like the summary rendered by the run with its values and shown
  as Markdown and HTML (sanitised the same way, the run's secret values masked). Flows made with a
  designer before 1.4.0-rc.9, and approvals the run had not reached, show the message as written.
  Emails, webhooks and the MCP tools give it as text.

### The summary a flow computes

An approval step and an end of a flow can have a **Summary**: a Markdown template with values of
the run, which the flow's playbook renders once when hosts reach the step (set it in the step's
Details in the editor; see the designer's guide on approvals).

- **Where it shows**: an approval's, on its card (on **Work › Approvals** and on the run's page),
  in the email and webhook that say it waits, and in the MCP tools' `approval_list`; an end's, on
  the run's page under **Summary**, above the hosts, and in `run_status` (`summaries`).
- **What is shown**: Markdown and plain HTML (emphasis, lists, tables, headings, links to `http`,
  `https` and `mailto`, opened in a new tab). Scripts, styles, forms, pictures, frames and every
  other attribute are removed; the text inside them stays. Emails, webhooks and the MCP tools get
  it as text, without the tags, at most 2,000 characters.
- **Styles and pictures**: when your flows come from your own sources, an administrator can set
  **Summary HTML** to `trusted` (**Settings** → **Runs**, or `AFS_SUMMARY_HTML=trusted`). Then
  summaries also keep `style` and `class` attributes and pictures (`<img>` from `https` or inline
  `data:` images), for example
  `<p style="color:red;">Checked {{ afd_hosts | length }} hosts</p>`. Scripts, event handlers,
  forms, frames and `<style>` elements are removed at both levels. The flow's canvas renders the
  summaries in its run panel at the same level.
- **Secrets**: the run's secret values are masked in it, as in the run's output. A value that is
  secret but not known to the server as one (computed on a device, say) is not: do not put such
  values in a summary.
- A summary that could not be rendered is left out, and the run's output says why; the run goes
  on. Each is kept up to 20,000 characters.
- It needs a flow made with a designer that has summaries; older flows show none.

Enter a **Comment** (optional when approving, **required** when rejecting) and confirm **Approve…**
or **Reject…**. The keyboard's focus follows: to the confirm's button, back to **Approve…** or
**Reject…** on **Keep waiting**, and once decided to the line that says so (on the run's page, to
its approvals' heading). On **Work › Approvals** each comment box and button names its run for
screen readers. Every decision is recorded on the run, in [notifications](notifications.md) (the
email's subject starts with **Approved**, **Rejected** or **Not decided in time**) and in the
[audit log](audit.md). Runs that fail because an approval was rejected or timed out read and
filter as **rejected** (or **not decided in time**) rather than failed.

## Limits

- Approval steps must sit at the top level of a flow and two gates cannot wait simultaneously
  (`awx-segments`).
- Stopping a waiting run closes its gate and notifies the asked approvers that no decision is needed.

The [API reference](/docs/api) lists `/api/v1/approvals`, `/api/v1/runs/:id/approvals` and who may
call each.
