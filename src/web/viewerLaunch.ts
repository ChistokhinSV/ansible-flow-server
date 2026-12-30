// AFS-67: the canvas's Run buttons open the designer's own launch dialog, backed by a launch
// configuration of the flow: its inputs start as the configuration's, the hosts are read from the
// inventory in the configuration's image, and Run launches it. With several configurations the
// person picks one first; the picker also offers a new one (AFS-97), as it does when there is none.
// Save as Operation in the dialog keeps its inputs as a new configuration like the one
// chosen (AFS-97, designer AFD-300).

import type { HostMessage } from '@ansible-flow/core/protocol';
import type { LaunchField, LaunchPlan } from '@ansible-flow/core/run/launch';
import { type FailureFilters, type PointSpec, pointNode } from '@ansible-flow/core/run/step';
import type { FactsReply } from '../server/launch/facts';
import { hostNames } from '../server/launch/hostNames';
import { emptyValue, valueText } from '../server/launch/values';
import type { LaunchCheck, LaunchForm } from './api';
import { noHostWhy } from './noHost';
import { personFetch } from './person';
import { movedWords, planChangedWords, screenFacts } from './planWords';
import { START_LEFT, START_UNKNOWN, startOnce } from './startOnce';

export interface ConfigChoice {
  id: string;
  name: string;
  description?: string;
  mode: 'check' | 'real';
}

type Form = Omit<LaunchForm, 'fields'> & { fields: LaunchField[] };

export interface LauncherDeps {
  project: string;
  /** The flow's file in the repository. */
  path: string;
  send(message: HostMessage): void;
  /** A run was launched: show it on the canvas, and the run list again. */
  launched(runId: string): void;
  /** Picks one of several configurations, or a new one; undefined: none (cancelled). */
  /** AFS-304: `purpose` names what the run is (a debug run), in the picker's title. */
  choose(
    configs: ConfigChoice[],
    purpose?: 'debug' | 'step',
  ): Promise<ConfigChoice | 'new' | undefined>;
  /** The name for a configuration saved from the dialog; undefined: cancelled. */
  askName(suggested: string): Promise<string | undefined>;
  /** Goes to a page of the server (the whole window, not the canvas's frame). */
  go(to: string): void;
  /** AFS-191: asks a yes-or-no question (tests answer it); default the designer-styled dialog. */
  askYes?: (question: string, yes: string) => Promise<boolean>;
  /** AFS-135: the person may add operations (rw on the flow); default true. */
  mayAddConfig?: boolean;
  /**
   * AFS-177: the dialog offers Step by step (designer AFD-346); its runs pause at these points
   * (the person's pause points on the flow) after Continue.
   */
  stepPoints?: () => PointSpec[];
  /**
   * AFS-179: Run > Debug is offered (designer config.debugRuns): a debug run takes the pause
   * points with their settings and these failure filters (none: a failed host pauses it).
   */
  debugFailures?: () => FailureFilters | undefined;
}

type Reply = { ok: boolean; status: number; data: unknown };
const call = (
  url: string,
  body?: unknown,
  extra?: Record<string, string>,
  signal?: AbortSignal,
): Promise<Reply & { replayed?: boolean }> =>
  personFetch(url, {
    credentials: 'same-origin',
    ...(signal ? { signal } : {}),
    ...(body === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...extra },
          body: JSON.stringify(body),
        }),
  }).then(async (reply) => ({
    ok: reply.ok,
    status: reply.status,
    replayed: reply.headers?.get('idempotent-replayed') === 'true',
    data: await reply.json().catch(() => undefined),
  }));

/**
 * What the dialog gives a run. It leaves a field that is empty out: one that had a text was emptied,
 * and goes as that, so the operation's start value does not come back.
 */
const givenOf = (fields: readonly LaunchField[], inputs: Record<string, unknown>) => ({
  ...Object.fromEntries(
    fields
      .filter((f) => !f.secret && f.text.trim() && !(f.name in inputs))
      .map((f) => [f.name, '']),
  ),
  ...texts(inputs),
});
/** The host lists among these inputs: what the hosts on show were read for. */
const hostsAsked = (fields: readonly LaunchField[], given: Record<string, string>) =>
  JSON.stringify(
    fields.filter((f) => f.type === 'host_list').map((f) => hostNames(given[f.name] ?? '')),
  );
/** The dialog's values as the server reads typed inputs: text per input. */
const texts = (inputs: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(inputs).map(([name, value]) => [name, valueText(value)]));

const why = (reply: Reply, fallback: string): string =>
  reply.status === 403
    ? 'You may not launch this flow: that needs operator on it'
    : ((reply.data as { message?: string } | undefined)?.message ?? fallback);

export function launcher(deps: LauncherDeps) {
  /** The dialogs open now, by token: their configuration and plan. */
  const open = new Map<
    string,
    {
      config: string;
      choice: ConfigChoice;
      plan: LaunchPlan;
      form: Form;
      facts?: FactsReply;
      /** The host lists those facts are of (hostsAsked); of the newest question, once answered. */
      readFor?: string;
      question?: object;
      /** AFS-575: Cancel while a run asked for in it waits for its answer ends the sending. */
      closed: AbortController;
    }
  >();
  /** AFS-177: launched step by step: every step, with the person's pause points. */
  // AFS-179: a debug run pauses at the pause points (before each step when there are none), and
  // where a host fails as the failure filters say. AFS-264: "Pause before the first step" (the
  // dialog's tick) pauses before step 1 too when there are pause points.
  const stepBody = (step: boolean | undefined, debug?: boolean) => {
    if (debug && deps.debugFailures && deps.stepPoints) {
      const points = deps.stepPoints();
      const failures = deps.debugFailures();
      return {
        step: {
          every: step === true || points.length === 0,
          points,
          debug: true,
          pauseOnFailure: failures?.failed !== false,
          ...(failures ? { failures } : {}),
        },
      };
    }
    return step && deps.stepPoints
      ? { step: { every: true, points: deps.stepPoints().map(pointNode) } }
      : {};
  };
  let next = 0;
  const notify = (level: 'info' | 'error', text: string) =>
    deps.send({ type: 'notify', level, text });
  const facts = (config: string, body: Record<string, unknown>) =>
    call(`/api/v2/operations/${encodeURIComponent(config)}/facts`, body);

  /** Run on the canvas: the configuration, then the dialog with its fields and the hosts. */
  async function run(mode: 'check' | 'real', step?: boolean, debug?: boolean): Promise<void> {
    const list = await call(
      `/api/v2/projects/${encodeURIComponent(deps.project)}/operations`,
    ).catch(() => undefined);
    if (!list?.ok) return notify('error', 'The operations could not be read');
    const mine = (list.data as (ConfigChoice & { flowFile: string })[]).filter(
      (c) => c.flowFile === deps.path,
    );
    const config =
      mine.length === 1
        ? mine[0]
        : debug || step
          ? await deps.choose(mine, debug ? 'debug' : 'step')
          : await deps.choose(mine);
    if (!config) return;
    if (config === 'new') return newConfig();
    const id = encodeURIComponent(config.id);
    const form = await call(`/api/v2/operations/${id}/form?mode=${mode}`).catch(() => undefined);
    if (!form?.ok)
      return notify('error', form ? why(form, 'The launch form could not be read') : 'No answer');
    const { flow, fields, inventory, eeImage, origins } = form.data as Form;
    // AFS-149: said only when the read takes a while: a toast said every time stayed over the
    // dialog after the hosts were listed.
    const slow = setTimeout(() => notify('info', 'Reading the hosts from the inventory…'), 1500);
    const start = Object.fromEntries(fields.filter((f) => !f.secret).map((f) => [f.name, f.text]));
    const read = await facts(config.id, { mode, groups: true, inputs: start }).catch(
      () => undefined,
    );
    clearTimeout(slow);
    if (!read?.ok)
      return notify('error', read ? why(read, 'The inventory could not be read') : 'No answer');
    const answer = read.data as FactsReply;
    const token = `afs-${Date.now().toString(36)}-${next++}`;
    // AFS-191: `origins` is shown by a designer from AFD-355 on; an older one leaves it out.
    const plan: LaunchPlan & { origins?: Record<string, string> } = {
      token,
      mode,
      flow: `${flow.name} · ${config.name}`,
      fields,
      groups: answer.groups ?? [],
      ...(answer.groupHosts ? { groupHosts: answer.groupHosts } : {}),
      ...(answer.facts ? { facts: answer.facts } : {}),
      ...(answer.factsError ? { factsError: answer.factsError } : {}),
      // A vault password comes from the configuration's credentials, never typed here.
      vault: false,
      environment: answer.environment || eeImage || 'the server’s image',
      ...((answer.inventory ?? inventory) ? { inventory: answer.inventory ?? inventory } : {}),
      // AFS-97: Save as Operation (a designer without it leaves it out).
      canSave: deps.mayAddConfig !== false,
      ...(origins ? { origins } : {}),
      // AFS-177: the tick, ticked when Run Step by Step opened the dialog.
      // AFS-179: Run > Debug: the dialog's Run says Debug.
      ...(deps.stepPoints
        ? { steps: { on: step === true || debug === true, ...(debug ? { debug: true } : {}) } }
        : {}),
    };
    open.set(token, {
      config: config.id,
      choice: config,
      plan,
      form: form.data as Form,
      facts: answer,
      readFor: hostsAsked(fields, start),
      closed: new AbortController(),
    });
    deps.send({ type: 'launch', plan });
  }

  /** The dialog's inputs changed: the hosts for them. */
  async function check(token: string, inputs: Record<string, unknown>): Promise<void> {
    const dialog = open.get(token);
    if (!dialog) return;
    const question = {};
    dialog.question = question;
    dialog.readFor = undefined;
    const read = await facts(dialog.config, {
      mode: dialog.plan.mode,
      inputs: texts(inputs),
    }).catch(() => undefined);
    // Asked again meanwhile: the answer to come is the one of what the dialog holds.
    if (dialog.question !== question) return;
    dialog.readFor = hostsAsked(dialog.form.fields, texts(inputs));
    const answer = read?.ok ? (read.data as FactsReply) : undefined;
    dialog.facts = answer;
    deps.send({
      type: 'launchFacts',
      token,
      ...(answer?.facts ? { facts: answer.facts } : {}),
      ...(answer
        ? answer.factsError
          ? { error: answer.factsError }
          : {}
        : { error: read ? why(read, 'The inventory could not be read') : 'No answer' }),
    });
  }

  /** Run in the dialog: the configuration is launched with these inputs. */
  async function launch(
    token: string,
    inputs: Record<string, unknown>,
    step?: boolean,
    debug?: boolean,
  ): Promise<void> {
    const dialog = open.get(token);
    if (!dialog) return;
    const typed = givenOf(dialog.form.fields, inputs);
    // The dialog again, with what was typed (secrets typed again), and why when it did not start.
    const again = (notice?: string) => {
      const plan: LaunchPlan = {
        ...dialog.plan,
        fields: dialog.plan.fields.map((f) =>
          f.secret || typed[f.name] === undefined ? f : { ...f, text: typed[f.name] ?? '' },
        ),
      };
      dialog.plan = plan;
      deps.send({ type: 'launch', plan, ...(notice ? { notice } : {}) });
    };
    // AFS-191: a launch whose limit (the configuration's) leaves no host is asked about first, as
    // on the launch page; targets not in the inventory at all already keep Run off.
    const none = noHostWhy(dialog.facts);
    if (
      none &&
      !(await (deps.askYes ?? askYes)(
        `Launch anyway? No host would run: ${none}.`,
        'Launch anyway',
      ))
    )
      return again();
    // AFS-482: what the server would run now is held to what the dialog shows, and the launch to
    // that plan. Moved since: nothing runs, the dialog is read again and asks once more.
    const at = `/api/v2/operations/${encodeURIComponent(dialog.config)}`;
    const body = { mode: dialog.plan.mode, inputs: typed };
    const checked = await call(`${at}/check`, body).catch(() => undefined);
    if (!checked?.ok)
      return again(checked ? why(checked, 'The run did not start') : 'The server does not answer');
    const { plan: now, expect } = checked.data as LaunchCheck;
    const renew = async (words: string) => {
      const read = await call(`${at}/form?mode=${dialog.plan.mode}`).catch(() => undefined);
      const form = read?.ok ? (read.data as Form) : undefined;
      const hostsRead = await facts(dialog.config, body).catch(() => undefined);
      const hosts = hostsRead?.ok ? (hostsRead.data as FactsReply) : undefined;
      if (form && hosts) {
        dialog.form = form;
        dialog.facts = hosts;
        dialog.readFor = hostsAsked(form.fields, typed);
        const { facts: _old, factsError: _why, inventory: _file, ...rest } = dialog.plan;
        dialog.plan = {
          ...rest,
          flow: `${form.flow.name} · ${dialog.choice.name}`,
          fields: form.fields,
          environment: hosts.environment || form.eeImage || 'the server’s image',
          ...(hosts.facts ? { facts: hosts.facts } : {}),
          ...(hosts.factsError ? { factsError: hosts.factsError } : {}),
          ...((hosts.inventory ?? form.inventory)
            ? { inventory: hosts.inventory ?? form.inventory }
            : {}),
        };
      }
      again(words);
    };
    // The dialog shows no credentials and no worker targets: the plan just read says them.
    const {
      credentials: _c,
      workers: _w,
      ...shown
    } = screenFacts(dialog.form as LaunchForm, { credentials: [] }, { mode: dialog.plan.mode });
    const moved = movedWords(shown, now);
    if (moved) return renew(moved);
    // The question names the hosts of what it was read for: other names since, and it asks again.
    if (dialog.plan.mode === 'real' && dialog.readFor !== hostsAsked(dialog.form.fields, typed))
      return renew(
        'Nothing ran: the hosts of what you typed were not read yet. Look at the hosts it names now, then run it.',
      );
    // AFS-575: once, though its answer be lost.
    const reply = await startOnce(
      `/operations/${encodeURIComponent(dialog.config)}/launch`,
      { ...body, expect, ...stepBody(step, debug) },
      (given, key, end) =>
        call(`${at}/launch`, given, { 'idempotency-key': key }, end).catch(() => undefined),
      {
        signal: dialog.closed.signal,
        // The dialog's own no is Cancel: the question says what it does.
        ask: (question, { yes, no }) =>
          (deps.askYes ?? askYes)(
            no === 'Cancel' ? question : `${question} Cancel opens that run.`,
            yes ?? 'Start another',
          ),
      },
    );
    const refused = reply?.data as { error?: string; plan?: Record<string, unknown> } | undefined;
    if (dialog.closed.signal.aborted) {
      if (refused?.error === 'start_left') notify('error', START_LEFT);
      return;
    }
    if (refused?.error === 'plan_changed') return renew(planChangedWords(now, refused.plan));
    if (reply?.ok) {
      open.delete(token);
      deps.send({ type: 'launch', plan: null });
      deps.launched((reply.data as { id: string }).id);
      return;
    }
    again(reply ? why(reply, 'The run did not start') : START_UNKNOWN);
  }

  /** The page that adds a configuration of this flow, in its workspace and project. */
  async function newConfig(): Promise<void> {
    const project = await call(`/api/v2/projects/${encodeURIComponent(deps.project)}`).catch(
      () => undefined,
    );
    const p = project?.ok ? (project.data as { key: string; workspace: string }) : undefined;
    const space = p
      ? await call(`/api/v2/workspaces/${encodeURIComponent(p.workspace)}`).catch(() => undefined)
      : undefined;
    const w = space?.ok ? (space.data as { key: string }) : undefined;
    if (!p || !w) return notify('error', 'The project could not be read');
    deps.go(
      `/w/${encodeURIComponent(w.key)}/${encodeURIComponent(p.key)}/launch/new?flow=${encodeURIComponent(deps.path)}&back=flow`,
    );
  }

  /**
   * Save as Operation in the dialog: a new configuration like the one the dialog was
   * opened with (inventory, image, credentials, branch, whom it tells), with the dialog's mode and
   * its inputs as typed (the designer leaves secrets out). The dialog stays open.
   */
  async function save(token: string, inputs: Record<string, unknown>): Promise<void> {
    const dialog = open.get(token);
    if (!dialog) return;
    const read = await call(`/api/v2/operations/${encodeURIComponent(dialog.config)}`).catch(
      () => undefined,
    );
    if (!read?.ok) return notify('error', 'The operation could not be read');
    const from = read.data as {
      name: string;
      project: string;
      flowFile: string;
      description?: string;
      gitRef?: string;
      commit?: string;
      inventory?: string;
      eeImage?: string;
      environment?: string;
      limit?: string;
      credentials: string[];
      notify?: { when: string; to: string[] };
      untold?: { name: string; why: string }[];
    };
    // AFS-572: one that is gone cannot be told by a new operation: left out, and said.
    const gone = (from.untold ?? []).filter((u) => /^(no longer|has no access)/.test(u.why));
    const to = from.notify?.to.filter((n) => !gone.some((u) => u.name === n)) ?? [];
    const name = await deps.askName(`${from.name} (copy)`);
    if (!name) return;
    const reply = await call(`/api/v2/projects/${encodeURIComponent(from.project)}/operations`, {
      name,
      ...(from.description ? { description: from.description } : {}),
      flowFile: from.flowFile,
      gitRef: from.gitRef ?? null,
      commit: from.commit ?? null,
      inventory: from.inventory ?? null,
      eeImage: from.eeImage ?? null,
      environment: from.environment ?? null,
      limit: from.limit ?? null,
      credentials: from.credentials,
      notify: from.notify && to.length ? { when: from.notify.when, to } : null,
      mode: dialog.plan.mode,
      inputs: {
        ...Object.fromEntries(
          dialog.form.fields
            .filter((f) => !f.secret && !f.required && f.text.trim() && !(f.name in inputs))
            .flatMap((f) => {
              const empty = emptyValue(f.type);
              return empty === undefined ? [] : [[f.name, empty]];
            }),
        ),
        ...inputs,
      },
    }).catch(() => undefined);
    if (reply?.ok)
      return notify(
        'info',
        `Saved as the operation "${name}".${gone.length ? ` It does not tell ${gone.map((u) => `${u.name} (${u.why})`).join(', ')}.` : ''}`,
      );
    notify(
      'error',
      reply?.status === 403
        ? 'You may not add operations: that needs rw on this flow'
        : reply
          ? why(reply, 'The operation was not saved')
          : 'The server does not answer',
    );
  }

  return {
    run,
    check,
    launch,
    save,
    cancel: (token: string) => {
      open.get(token)?.closed.abort();
      open.delete(token);
    },
  };
}

/**
 * Asks which configuration to launch, in a dialog styled as the designer's own; resolves with the
 * one picked, or undefined on Cancel or Escape.
 */
export function chooseConfig(
  configs: ConfigChoice[],
  purpose?: 'debug' | 'step',
): Promise<ConfigChoice | 'new' | undefined> {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'afd-modal-backdrop';
    const box = document.createElement('div');
    box.className = 'afd-modal';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'afs-choose-title');
    const title = document.createElement('h2');
    title.id = 'afs-choose-title';
    // AFS-304: Run > Debug… asks which configuration to debug with, not which to launch.
    title.textContent =
      purpose === 'debug'
        ? 'Debug with which operation?'
        : purpose === 'step'
          ? 'Run step by step with which operation?'
          : 'Which operation?';
    const list = document.createElement('div');
    list.className = 'afs-choose';
    const done = (picked: ConfigChoice | 'new' | undefined) => {
      backdrop.remove();
      resolve(picked);
    };
    for (const c of configs) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'secondary';
      button.textContent = `${c.name} (${c.mode})`;
      if (c.description) button.title = c.description;
      button.addEventListener('click', () => done(c));
      list.append(button);
    }
    // AFS-97: a configuration of its own for this flow, on the page that adds one.
    if (configs.length === 0) {
      const none = document.createElement('p');
      none.className = 'muted';
      none.textContent = 'This flow has no operation yet.';
      list.append(none);
    }
    const fresh = document.createElement('button');
    fresh.type = 'button';
    fresh.className = 'secondary afs-choose-new';
    fresh.textContent = 'New configuration…';
    fresh.title = 'Add an operation for this flow';
    fresh.addEventListener('click', () => done('new'));
    list.append(fresh);
    const actions = document.createElement('div');
    actions.className = 'afd-modal-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'secondary';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => done(undefined));
    actions.append(cancel);
    box.append(title, list, actions);
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        done(undefined);
      }
    });
    backdrop.append(box);
    document.body.append(backdrop);
    (list.querySelector('button') as HTMLButtonElement | null)?.focus();
  });
}

/** Asks for a name, in a dialog styled as the designer's own; undefined on Cancel or Escape. */
export function askName(suggested: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'afd-modal-backdrop afs-ask';
    const box = document.createElement('form');
    box.className = 'afd-modal';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'afs-ask-title');
    const title = document.createElement('h2');
    title.id = 'afs-ask-title';
    title.textContent = 'Save as operation';
    const label = document.createElement('label');
    label.htmlFor = 'afs-ask-name';
    label.textContent = 'Name';
    const input = document.createElement('input');
    input.id = 'afs-ask-name';
    input.className = 'afd-input';
    input.value = suggested;
    input.required = true;
    input.maxLength = 100;
    const help = document.createElement('p');
    help.className = 'muted';
    help.textContent =
      'Like the operation this dialog runs, with this mode and these inputs. Secret inputs are never kept.';
    const actions = document.createElement('div');
    actions.className = 'afd-modal-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'secondary';
    cancel.textContent = 'Cancel';
    const ok = document.createElement('button');
    ok.type = 'submit';
    ok.textContent = 'Save';
    actions.append(cancel, ok);
    const done = (name: string | undefined) => {
      backdrop.remove();
      resolve(name);
    };
    cancel.addEventListener('click', () => done(undefined));
    box.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = input.value.trim();
      if (name) done(name);
    });
    box.addEventListener('keydown', (e) => {
      // The launch dialog under this one must not take the keys.
      e.stopPropagation();
      if (e.key === 'Escape') done(undefined);
    });
    box.append(title, label, input, help, actions);
    backdrop.append(box);
    document.body.append(backdrop);
    input.focus();
    input.select();
  });
}

/**
 * AFS-185: a yes-or-no question in a dialog styled as the designer's own (Stop of a real run);
 * resolves true on `yes`, false on Cancel or Escape.
 */
export function askYes(question: string, yes: string): Promise<boolean> {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'afd-modal-backdrop afs-ask';
    const box = document.createElement('div');
    box.className = 'afd-modal';
    box.setAttribute('role', 'alertdialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'afs-yes-question');
    const text = document.createElement('p');
    text.id = 'afs-yes-question';
    text.textContent = question;
    const actions = document.createElement('div');
    actions.className = 'afd-modal-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'secondary';
    cancel.textContent = 'Cancel';
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.textContent = yes;
    actions.append(cancel, ok);
    const done = (said: boolean) => {
      backdrop.remove();
      resolve(said);
    };
    cancel.addEventListener('click', () => done(false));
    ok.addEventListener('click', () => done(true));
    box.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') done(false);
    });
    box.append(text, actions);
    backdrop.append(box);
    document.body.append(backdrop);
    // Stopping loses work: Cancel has the focus.
    cancel.focus();
  });
}
