# Changelog

## Unreleased

### Fixed

- A `.netrc` entry for the server's host no longer replaces the token, which made every task fail with 401.

## 2.0.0

Needs Ansible Flow Server 2.0 or newer: the server calls its launch configurations **operations** and its API is
`/api/v2`. With an older server the modules stop before they change anything and say so; use the collection of
the server's own version there.

### Added

- `approval` takes `evidence_version`, the version of the evidence the decider reviewed. An approval that was waiting
  when the server was upgraded to 2.0 needs it; without it the task fails with `evidence_required` and the version to
  review, in check mode too, instead of failing at the server.

### Changed

- Every module and the `runs` lookup use `/api/v2`.
- `run` and `run_relaunch` ask the server what would run right before they start it, and start only that. When the
  commit, the inventory or the devices change in between, the task fails and nothing runs. A start whose answer was
  lost is sent again without starting a second run.
- The module `launch_config` is `operation`. The old name still works and warns until 3.0; its result is in `operation`, not
  `launch_config`.
- `run` and `schedule` take `operation` in place of `launch_config` (still read as an alias), and `run` returns
  `operation`.
- The `runs` lookup takes `operation` in place of `config` (still read as an alias), and each run it returns names
  its operation in `operation`, not `config`.
- `schedule` returns the schedule's operation in `operation`.

### Fixed

- `run`, `run_relaunch` and `run_cancel` with `wait: true` keep asking until `wait_timeout` when the server is away
  for a while (it restarts, say), and no longer fail after a few seconds while the run goes on. A refusal still ends
  the wait at once. When no answer comes at all, the task fails, names the run, and says that its result is not known
  (`state: unknown`).
- A start whose answer was lost is sent again for as long as the task waits, and never starts a second run. When it
  gives up, it says that a run may have been started.

## 1.3.1

No changes: released with Ansible Flow Server 1.3.1.

## 1.3.0

No changes: released with Ansible Flow Server 1.3.0.

## 1.2.0

### Added

- `run_relaunch` takes `hosts` (`not-ok`, `failed`, `unreachable`, `stopped`, or host names), `include_handled`,
  `mode`, `commit` (`same` or `newest`), `step` and `pause_points`: run only the hosts that did not go well, in
  check mode, at the newest commit, or step by step.

## 1.0.3

### Changed

- Released with Ansible Flow Server 1.0.3. The modules are as in 1.0.2.

## 1.0.2

### Changed

- Released with Ansible Flow Server 1.0.2. The modules are as in 1.0.1.

## 1.0.1

### Changed

- Released with Ansible Flow Server 1.0.1. The modules are as in 1.0.0.

## 1.0.0

### Changed

- The collection has Ansible Flow Server's version and is released with it: 1.0.0 with the
  server's 1.0.0. The modules are as in 0.0.3.

## 0.0.3

### Added

- `run`, `run_relaunch` (with `wait: true`) and `run_info` return `outputs`: what the run gave back
  per host, the flow's outputs set in the designer (Ansible Flow Designer 0.97 and Ansible Flow
  Server with it).

### Changed

- `url` and `token` are no longer marked required: each can come from `AFS_URL` and
  `AFS_TOKEN`, which every run on the server has, and a module still fails clearly without them.

## 0.0.2

### Added

- `run_cancel` stops a run, and can wait until it has stopped; a run that ended or was asked to
  stop already is left as it is.
- `run_relaunch` runs a run again (same commit, flow, mode, inputs and credentials), and can wait
  for the new run and fail when it fails.
- In a flow on Ansible Flow Server the collection needs no settings: the server gives each run the
  collection, its address and a token of the run.

## 0.0.1

### Added

- `run` launches an operation, optionally waits for the run to end, returns how each host
  ended and a link to the run's page, and fails when the run did not succeed. A run that waits for an
  approval is returned as waiting, or waited through.
- `run_info` reads a run: its state, how each host ended, its approvals and the end of its output.
- `approval` approves or rejects an approval a run waits at; deciding it again the same way changes
  nothing.
- `workspace`, `project`, `launch_config`, `credential`, `schedule` and `grant` keep the server's
  objects as code, with check mode and diff. `project` can start a hosted project from a sample and
  look at its source now.
- Credentials send their secret only when made, unless `update_secret: always`.
- The `runs` lookup lists runs by project, operation, flow, state or who launched them.
- One `module_defaults` group, `afs`, sets the server address and token for every module; they can
  also come from `AFS_URL` and `AFS_TOKEN`.
