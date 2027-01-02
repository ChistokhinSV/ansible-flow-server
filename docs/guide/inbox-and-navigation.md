# Inbox and navigation

[The guide](README.md)

![Home inbox showing day stats, items needing attention, and recent runs](images/home.png)

## Side menu

Once signed in, the side menu organizes everything into groups plus your account menu (fold it
to a compact icon rail with **«** at the bottom, which hands the keyboard's focus to **»** that
unfolds it; on phones it collapses into **Menu**). On the page of a flow or a run it starts as that
rail, to leave the canvas its room, until you fold or unfold it yourself: then every page has it as
you left it. The menu follows your rights only: a group you
have nothing in is not shown.

- **Work** (spans _every_ workspace you can see):
  - **Inbox** (`/`, or `/inbox` when Operations is your home): your daily triage, badged with how
    many items need you and you have not marked read.
  - **Runs** (`/runs`): all runs across workspaces, filterable by workspace, state, project, launch
    operation and **Mine**. **Not ended** lists every run that has not ended (queued, running,
    paused, waiting for an approval); **Running** and **Waiting** are narrower, and each choice
    says what it holds when you point at it.
  - **Approvals** (`/approvals`): gates waiting for a decision, badged with your pending count.
  - **Operations** (`/operations`): every operation you can launch, in all workspaces, the
    [published ones](actions.md#the-operations-page) marked (people who may only run published operations see **Operations** as their entire
    menu).
- **Build** (for people who may edit something: `rw` on a workspace or a flow, Manage, or
  administrators; scoped to the **workspace switcher** at the top of the group): **Projects** and
  **Library** (shared subflows across all readable workspaces). The switcher shows the workspace of the page you are on (a run's page and a
  published operation's settings count as their workspace's), else the one you picked last. Switching workspaces
  keeps you on the same tab in the newly selected workspace. With one workspace and no right to add
  another, its name is a heading and there is nothing to switch.
- **Administration** (what keeps the server and a workspace running): **Environments** and
  **Credentials** of the switcher's workspace (administrators and that workspace's managers), and
  **Workers** (the server's own worker and the remote ones, see [Workers](workers.md)) and
  **Secret providers** (administrators).
- **Govern** (administrators): **Access** (for the selected workspace), **Audit log**, **People**
  (users, service accounts and groups) and **Settings** (the server's settings, after a live
  overview linking Sign-in, Secret providers, Server certificate, Notifications, Event streaming
  and Default image).
- **The dot**: **Inbox** gets a small dot when an approval waits for you or a run of yours is paused,
  and **Approvals** when an approval waits for you. Failed runs, drafts and the certificate notice
  are counted but get no dot: they wait for no one. The dot ripples three times when something new
  arrives since you last opened Inbox or Approvals (this browser remembers when), then stays still
  while it waits; with reduced motion it never ripples. In the folded menu it sits on the icon; on a
  phone it is on the **Menu** button as well. Screen readers do not read the dot: the link says
  "Approvals, 1 waiting for you", and ", new" while it ripples.
- **Account menu** (your name at the bottom): **Profile**, **Access tokens**, **Home** (where
  you can reach both: **Home: Inbox** or **Home: Operations**), **Theme** (dark,
  light, or follow device — the flow canvas adopts the page's palette automatically), **Help** and
  **Sign out**.

## Your home page

The address `/` opens your home: **Inbox** or **Operations**. Pick it in the account menu; the server
keeps the choice for you, on every device, and a new grant does not change it. Until you pick, it is
**Operations** if you can run a published operation and edit nothing, and **Inbox** otherwise (an
approver with nothing to run lands on Inbox). Only homes you can reach are offered: someone who may
only run published operations always lands on Operations.

## Home inbox

**Inbox** (`/`) surfaces what needs your attention across all workspaces (use **Workspace** in the
top right to narrow to one workspace via `?workspace=<key>`):

- **The day in numbers**: runs today, 7-day success rate, and active runner capacity (the running
  runs against the slots of every worker that takes jobs now, the server's own and the remote
  ones). **Runs today** opens **Runs** with the runs made since the start of your day; **Any date**
  there shows the rest.
- **Paused runs** show **Stepping…** or **Continuing…** after **Step** or **Continue** until the run
  moves on, and the button keeps the keyboard's focus. They answer the pause the row shows: at
  another one by then, nothing is sent and the row says so.
- **Needs you**, with how many. The first item's main button is the filled one: what to do next.
  **Why** in a row opens the error as the server or Ansible gave it.
  - **Approvals** you may decide (**Review**).
  - **Paused runs** you started (**Continue**, **Step**, **Open**).
  - **Failed runs** of yours from the last 7 days until that operation or flow runs again
    (**Open**, **Run again**). A run lost with its worker stays until read, also after a later
    run, with its worker and the hosts that were part-way through a step.
  - **Schedules and signed links that did not run**: yours, and those of operations that tell you of
    failed runs, with the reason and since when (**Open**). The flow's operators see them when the
    owner is gone or a service account. They leave when it launches again.
  - **Commits gone from a project's source**, for those with `rw` on the workspace, until somebody has
    read it on the [project's page](workspaces-and-projects.md#keeping-an-external-repository-in-sync).
  - **Runs out of contact** you launched, or of flows you operate, while their worker is silent.
  - **Hosts changed twice** by a lost run's late report and its run again, for who launched either
    run and the flow's operators, until read.
  - **Unsaved drafts** you edited (**Open draft**, noting co-editors and whether the branch moved).
  - **Expiring server certificate** within 30 days, for administrators (**Replace**).
  - At most 100 approvals, paused runs, runs out of contact and runs that wait for others are
    listed, those that wait longest, and the newest 20 of every other kind. A line under the list
    says how many of what are not in it, with a link to where they are. All of them count.
- **Waiting for others**, **Running now** (**Queued now** when the runs only wait, **Running and
  queued** for both), **Launch again** shortcuts (each with its workspace and project), and
  **Latest runs**. The runners tile counts the whole server's runners, said so when the page shows
  one workspace.

### Marking items read

Failed runs, schedules and signed links that did not run, hosts changed twice, drafts and the certificate notice wait for no one, so they can
be marked read. Read
items leave **Needs you** and the menu's count at once, on every device you sign in on.

- **Opening a failed or lost run's page** marks its item read.
- Each of these items has a checkbox. Pick some, or **Select all** above the list, then
  **Mark 3 read** (the button says how many; with none picked it is greyed out). The checkboxes
  are named by the item's title for screen readers.
- After **Mark read** a line says how many were marked, and takes the focus so screen readers say
  it. **Undo** on it brings the items back for 10 seconds. After Undo, or when the line ends while
  it has the focus, the focus goes back to the list.
- `/?workspace=<key>` of a workspace you may not see (mistyped, or gone) says so, with a link back
  to every workspace.
- Where the page is too narrow for two columns, **Running now** comes right after **Needs you**,
  before **Latest runs**, also for `Tab` and screen readers. On a phone, screen readers hear that something waits for you on the
  **Menu** button, where the dot shows.
- Approvals for you and your paused runs have no checkbox: they leave when they are decided or
  continued.
- A new failure of the same operation is a new item. A schedule or a signed link comes back when it is
  refused for another reason. A draft comes back when someone
  changes it again. The certificate notice comes back when fewer days are left than when you read
  it: read at 30 days, it is back at 7 and at 1.

![A run page in the light theme](images/run-light.png)

## Search, help and shortcuts

- **Quick search** (`/` or `Ctrl+K`, works even when the flow canvas is focused): jump to
  workspaces, projects, flows, operations, runs (`#12` or `run 12` lists only the runs
  with that number, newest first),
  environments, published operations, settings pages, every page of the menu by its name (**Inbox**, **Runs**,
  **Queue**, **Operations**, **Workers** and the others; a workspace's pages with the workspace
  named, such as **Credentials · Network team**), **Help**, the **User guide**, **Access tokens**,
  and (for administrators) people and groups. Results whose name starts with or contains what you typed come
  first, before those that match only by other words.
- **Contextual help**: click **Help** (or **?** on compact headers) on any page to open its guide
  section in a new tab. Everything in `/help/guide/` and `/docs/api` is served locally by the server
  with no internet dependency; external links note where they open.
- **Missing or restricted pages**: if you open a URL for something that does not exist or is not
  shared with you, the page names what was requested, links back to a page you can access, and lists
  administrators who can grant access.
- **The keyboard's focus after a button**: a button that closes its form, goes away or waits while
  it works hands the focus to what comes next, so the next `Tab` does not start again at the top
  of the page. A form opened by **Add** or an item's **Change** (schedules, sign-in providers and
  directories, secret providers, event streams) gives it back to that button when it closes; after
  **Remove** it goes to the section's **Add**. **Not now** on a published operation's Run confirm gives it back
  to **Run**; **What would run** to its answer; **Save values** to the line that says saved; a host
  chip's **×** to the next chip, or to the search.

| Keys                | Action                                                              |
| ------------------- | ------------------------------------------------------------------- |
| `/` or `Ctrl+K`     | Focus global search (`↑` / `↓` and `Enter` to open, `Esc` to clear) |
| `Ctrl+S` (`Cmd+S`)  | Submit the active form, or save a flow draft or file change         |
| `Ctrl+Enter`        | Launch a run from any field on the Launch form                      |
| `Ctrl+B` / `Ctrl+J` | Toggle left side bar / bottom panel on run and debug pages          |
| `Esc`               | Close open menu, dialog or full-screen canvas                       |

The [API reference](/docs/api) lists `/api/v2/inbox`, `/api/v2/inbox/read`, `/api/v2/search` and
every other call with who may make it.
