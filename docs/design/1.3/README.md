# 1.3 mock-ups: authoring on the web

What ADR-0040 decides, drawn before the pages are built. Each mock-up is a static HTML page (open it
in a browser; `?theme=light` shows the light theme) and its pictures at 1280 × 800 (`-desktop`) and
390 px (`-phone`, the whole page). Where a page and its mock-up differ once built, the page and the
guide are right. Names, hosts and addresses are fictional. The acceptance scenarios are in the KB
("1.3 Authoring on the web: user scenarios").

| Mock-up                                     | What it shows                                                                                                                                                                                | ADR-0040 | Scenarios |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | --------- |
| `inventory.html`                            | The project's Inventory tab: the inventory picked, the group tree with a range and a dynamic source read-only, a host's variables (one masked, one vaulted, one changed), the change set bar | §1       | 1, 2      |
| `inventory-save.html`                       | Save: the diff per file as the server will write it, and the message written from the changes                                                                                                | §1       | 1         |
| `library-menu.html`                         | Save to Library… in a subflow's context menu, in edit mode                                                                                                                                   | §2       | 3         |
| `library-save.html`                         | The dialog: library project, name and key, the contract, what the steps need, "use the library's copy here", the message                                                                     | §2       | 3         |
| `library-taken.html`                        | A key the library already has: Replace (a new version) or Rename                                                                                                                             | §2       | 3         |
| `awx-connect.html`                          | AWX import, step 1: an AWX credential (Test) or an export file                                                                                                                               | §3       | 4         |
| `awx-pick.html`                             | Step 2: the templates, with survey, schedules and earlier imports                                                                                                                            | §3       | 4         |
| `awx-preview.html`                          | Step 3: per template the flow file, steps, notes, configuration, inventory and credential mapping, start values, image and schedules; the target branch                                      | §3       | 4         |
| `awx-result.html`                           | Step 4: the branch and commit, what was made, what is left to do, Check run                                                                                                                  | §3       | 4         |
| `dot.html`                                  | The rippling dot: the menu open, folded and on a phone                                                                                                                                       | §4       | 5         |
| `action.html`                               | The action's Values (asked and fixed, a secret as "set") and the host picker for a one-host input                                                                                            | §5       | 6         |
| `run-hosts.html`                            | A line per host (changed, not changed, put back, failed, unreachable) with the first error, and the hints after a check run that went well                                                   | §5       | 7         |
| `first-check-menu.html`, `first-check.html` | Files: a playbook's Make a flow and check it, and its sheet                                                                                                                                  | §7       | 9         |

The MCP inbox tool (§6) has no page; scenario 8 says what it answers.

## Rules for every screen

- **Width:** at 390 px the menu folds behind its button, two columns stack, tables become one block
  per row, and dialogs and sheets take the whole screen. There is no horizontal scroll.
- **Words:**
  - A read-only place says why, on its row: a range, a dynamic source, a vaulted file.
  - A masked value says why it is masked, never its length.
  - Anything that writes says where: the branch, the file, and that it is one commit by you.
- **Keys:** every dialog and sheet closes with Escape and gives the focus back. The tree moves with
  the arrow keys. Ctrl+S in the inventory tab opens Save.
- **Icon-only buttons** (the menu button) have an `aria-label` and a `title`. The dot is
  `aria-hidden`; the link's name says the count and "new".
