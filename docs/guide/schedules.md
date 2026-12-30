# Schedules

[The guide](README.md)

An operation can run automatically on a **cron** expression (`minute hour day month
weekday` or `@daily`, `@hourly`, …; at most once per minute) or **once** at a scheduled date and
time. Open an operation's **Schedules** tab to view upcoming fire times and last-run
outcomes; editors (`rw` on the flow) add, edit, pause and delete schedules, and `ro` reads them.

## Rules and behaviour

- **Time zones**: cron and one-time rules evaluate in the schedule's configured IANA time zone
  (following daylight saving transitions), while the page displays next and past fire times in your
  local browser time zone too.
- **Pausing**: **Pause** stops a schedule until **Resume**, a one-time one too while its time is ahead.
  Pausing always works, also when the flow is broken or gone.
  A one-time schedule whose time went by while it was paused reads **off** and did not run. **Change**
  with a new time turns on one that is **done** or **off**; one that is **paused** stays paused.
- **A value for an input the flow lost**: a schedule that gives one launches nothing. The Schedules
  and Launch tabs say so before its next time; **Change** removes the value or moves it to another
  input.
- **Its time has come, but its run is not made yet** (the server is still reading the project's
  repository): until then the schedule can be paused, deleted or given another time, and nothing
  runs; the schedule and the audit log then say who did it. Any other change is used by that very run.
- **Deleting** a schedule asks first; afterwards the focus is on the **Schedules** heading and a
  screen reader hears which schedule was deleted. After **Add schedule**, **Save** or **Cancel** the
  focus goes back to the button that opened the form (**Add schedule**, or the schedule's
  **Change**).
- **No answer**: when the server's answer to **Add schedule** is lost, the page says that it is not
  known whether it was added and reads the list again; pressed again, it asks first. Adding a
  credential, a person, a project and the like does the same.
- **Who launched it**: a run a schedule started reads "scheduled" in its header and the Runs list.
  **Run again ▾** or **Launch for real** on it starts a run of the person who pressed it, not of the
  schedule.
- **Owner and permissions**: each fire runs as the schedule's owner (administrators can reassign
  ownership to a [service account](people-and-sign-in.md#service-accounts)). The owner's permissions
  are checked at every fire; if the owner is gone, disabled or lacks `operator` on the flow, the
  fire is refused and recorded. A schedule whose owner is deleted or disabled says that it does not
  run; an administrator hands it to a service account or takes it over.
- **Approvals**: whoever made the schedule, last changed what it runs, or changed its operation since
  does not decide the approvals of its runs, as if they had launched them (see
  [Who may decide](approvals.md#who-may-decide)).
- **Scenarios**: when its operation says **Real runs need passing scenarios**, a real fire whose
  commit's [scenarios](scenarios.md) did not pass in Ansible is refused.
- **Commits lost at the source**: when the project's branch went back to an older state, a real fire is
  refused until somebody has [read the notice](workspaces-and-projects.md#keeping-an-external-repository-in-sync).
- **When it launches nothing**: a schedule that is refused, fails to launch or is turned off is told
  to its owner and to those the operation tells of a failed run, once for a reason
  ([notifications](notifications.md)), and stays in their [inbox](inbox-and-navigation.md) until it
  launches again.
- **Its commit**: a schedule runs the newest commit of the operation's branch, or its own pinned
  commit, also when the operation is [published at another one](actions.md): its line then names the
  published commit. Give that commit as the schedule's pinned one to run only what is published.
- **Overrides**: a schedule can override the operation's mode (`check` or `real`), non-secret
  inputs, and pinned commit. An input field left empty takes the operation's start value (one the schedule was given empty stays
  empty until you type in it); over the
  API, an input sent as `""` or `[]` is given empty, and a host list may be a JSON list
  (`["fw-01", "fw-02"]`).
- **Secret inputs**: a schedule keeps none. A flow that needs one runs on a schedule once the value
  is [stored with its operation](runs.md#operations), or a
  [credential](credentials.md) gives it.
- **Downtime and overlap**: choose whether to run **one catch-up run** (default) or skip missed
  fires after server downtime, and whether to **skip** (default) or queue when the previous
  scheduled run is still active. A queued one starts only after the schedule's run before it has ended,
  also when the project may run several at once; a run that waits for an approval has not ended. A fire that the stopping server did not get to start counts as
  missed too: it is started after the server is back (about a minute later when the server was
  killed), or skipped, as you chose. It is recorded as missed and not run when the schedule was
  changed meanwhile, or when the server stopped a second time in the middle of the same fire.
- **A git source that does not answer** holds up only the schedules of its own project. A fire that
  is started more than two minutes late counts as missed, whatever the reason, and a run always shows
  the time it was really made. Times that pass while an earlier one of the same schedule is being
  started, or while the server is down, are one catch-up run, not one each.
- **The server's clock was ahead and is set right**: a repeating schedule that fired meanwhile goes
  on from its next time by the clock of now, and the server's log names it. A time that the clock
  jumped over is a missed one, and a skipped fire says that it was the clock.
- **After a restore from a backup** there is no catch-up run: a one-time schedule whose time has
  passed is turned off and says why, a repeating one goes on from its next time
  ([Operations](operations.md#backup-and-restore)).
- **Flow errors, renames and removals**:
  - **Adding a new schedule or re-enabling a disabled one is refused while the flow has validation
    errors or is missing** (an existing schedule on a broken or missing flow can still be paused,
    edited or deleted).
  - Deleting a flow in the web UI or API immediately turns off its branch schedules and records why
    (`offWhy`); moving a flow on **Files** with **Point them at the new file in the same save**
    keeps its schedules active.
  - **If a flow is removed by a `git push`**, its schedule turns off automatically at its next fire
    time (`offWhy`) and **must be turned back on manually** once the flow is restored.

Every fire (launched, skipped, refused or failed) is recorded on the schedule and in the
[audit log](audit.md) (`schedule.fire`). The [API reference](/docs/api) lists every
`/api/v2/operations/:id/schedules` and `/schedule-times` call and who may make it.
