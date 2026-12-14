# ADR-0042: One launch template: the launch form belongs to the launch configuration

- Status: accepted (2026-12-14, AFS-401)
- Builds on: ADR-0014 (launch configurations), ADR-0020 (access levels)
- Supersedes: the storage and the settings page of ADR-0036 (actions) and ADR-0037 (links to
  actions). What an action is to the person who runs it, its links, its signed links and the
  result it sends back stay as those records decide.
- Scope: two changes. The first moves the data and changes nothing a person sees. The second
  changes the pages and the launch route.

## Context

A launch is set up in two places. The launch configuration holds the flow, the branch, the
inventory, the credentials and the start values. The action, "a launch configuration marked as
one", holds a second set: the labels of the values it asks, their choices, the group a host list
is taken from and how many hosts it takes, the mode, a confirmation, links and signed links, and
who may run it. Hands-on use showed what that costs:

- the same thing is edited on two pages, each with its own Save and its own access rule (action
  settings need read-write on the workspace, its fixed values read-write on the flow);
- the mode is kept twice, and the action's wins for its runs;
- the searchable host picker, the choices and the host limits exist only in the action's form.
  The launch page, used by operators and editors, has a free-text field with group chips;
- "may run this action" is a second kind of grant beside the access levels, shown in its own
  table.

The data was already one thing: an action uses its configuration's id, and one row beside it.

## Decision

1. **The launch configuration is the one launch template.** It may have a **launch form**: a
   title and a summary for the people who run it, the inputs it asks with their labels, help,
   choices, host group, host count and start value, the mode a run from the form has, whether Run
   asks first, whether a link with every value runs as it opens, where a result goes back, and
   whether the form is on. A configuration with a launch form is what the pages call an action:
   the name **Actions**, the card page, `/actions/:id` and `/a/:id` stay.

2. **Data.** The form is columns of `launch_config` (`form_title` … `form_updated_at`;
   `form_title` null: no form). `launch_action` is dropped. `action_grant`, `action_token` and
   `action_reply` are renamed `launch_grant`, `launch_token` and `launch_reply`: they hang on the
   configuration. The change (0052) keeps every row's id, every grant and every token hash, so an
   address someone saved, a link in NetBox or Zabbix and a signed link's token work as before.
   Removing a form clears the columns and ends its grants and signed links, as removing an
   action did.

3. **API.** No route is renamed or removed and no answer changes: `/api/v1/actions…` and
   `/api/v1/launch-configs/:id/action…` stay, and "action" in the API means "the launch form of
   this configuration". The audit actions keep their names (`action.set`, `action.run` and the
   rest), so older entries and newer ones read the same.

4. **One settings page.** The configuration's Settings tab gets a **Launch form** section with
   what the action settings page had: the form's words, what it asks, how it runs, links, the
   result back and who may run it. `/actions/:id/edit` opens that section. A value the form does
   not ask is the configuration's start value, edited in the same form as the other settings.
   Saving the section needs what saving the action needed (read-write on the workspace): it
   decides who may run without seeing the flow.

5. **One launch form.** Every form a person launches from uses the same fields: the label and
   help of the launch form where it has them, a select or chips for choices, and the searchable
   host picker (hosts and groups, the count, the group it is limited to) for host lists.
   - The card view (Actions) shows only what the form asks, as today.
   - The Launch tab shows the asked fields first, in that form. **All inputs** opens the rest by
     their names with the configuration's start values. Branch, commit, limit, mode and where it
     pauses stay there.
   - Without a launch form the Launch tab shows every input, with the host picker.
   - A host list no form limits can still be typed (a pattern such as `edge:!sw-edge-01`): the
     picker gives way to the text field when asked, when the value is not names of the inventory,
     and when the inventory finds its hosts as it runs or cannot be read.

6. **The form's limits hold for operators.** A launch by someone who is operator on the flow, and
   not read-write, of a configuration whose launch form is on is checked as a run from the form
   is: only asked inputs may differ from the start values, a value is one of its choices, a host
   list stays inside its group and count. Read-write on the flow launches with any input, as
   today. A configuration without a form, or with the form off, launches as today. The mode of
   the Launch tab stays the person's choice: the form's mode is what the card view and links use.

7. **"May run" is a grant on the configuration.** The grant is kept as it is (a person or a
   group, one configuration, nothing else of the workspace) and is named **May run** in the
   pages. The Access tab lists it with the levels, as it does since AFS-206, and says where it is
   given (the configuration's Settings, under Launch form). It is not a fourth level: a level is given on a workspace, a project or a flow and lets
   someone see runs and flows; "may run" lets someone start one launch form and follow the runs
   they started.

8. **People who may only run** keep the card view as their home page.

## Alternatives considered

- **Keep two objects and copy the host picker into the launch page.** Leaves two places to set a
  launch up and two modes.
- **Rename everything to "launch template" and drop "action".** Every link, guide page and
  habit would change for no gain to the people who run actions.
- **Make "may run" an access level below read-only.** A level reads flows and runs of what it is
  given on; "may run" must not. One kind of grant with two meanings is harder to explain than two
  names.
- **Rename the API to match.** Tokens in other systems call these routes.

## Migrations

- `0052_launch_form`: adds the `form_*` columns to `launch_config`, copies each `launch_action`
  row into its configuration, drops `launch_action`, renames the three tables. Forward only, as
  every change. A backup taken before it restores: the restore brings the database to the
  backup's last change, loads the rows, then applies 0052.

## Compatibility

- A server before this change cannot open a database after it (it refuses a database with a
  change it does not know).
- The designer is not involved.
- API clients and signed links need no change. An operator's API launch of a configuration with
  a launch form that is on is held to the form (decision 6): a client that sent other inputs gets
  the form's refusal and needs read-write on the flow, or the form asking that input.

## Consequences

- One place to set a launch up, one host picker, one table of who may do what.
- The settings of a launch are saved with two access rules on one page (the launch form:
  read-write on the workspace; the rest: read-write on the flow). The page says which part a
  person may not change.
- `launch_config` is wider by twelve columns that most rows leave empty.

## Order of work

1. This record, the data change and the server reading it (no page changes).
2. The Launch form section in Settings and `/actions/:id/edit` opening it; "May run" in the
   Access table.
3. The Launch tab on the shared form fields and the host picker; the form's limits for
   operators.
