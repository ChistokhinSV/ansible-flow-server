// Schedules on an operation's page (AFS-34): when it runs by itself, with the next times
// and how the last fire went; rw on the flow adds, changes, pauses and deletes them; an
// administrator hands one to a service account. The cron's next times are shown as it is typed.
// AFS-139: a schedule's rule is in its own time zone (a cron, a one-time At); every time the page
// shows is in this browser's zone, named. The list follows fires and their runs while it is open.

import { useEffect, useId, useRef, useState } from 'react';
import { errorsLead } from '../server/flowErrors';
import {
  ApiError,
  answerLost,
  api,
  type LaunchForm,
  type Schedule,
  type ScheduleInput,
  type User,
} from './api';
import { useChangedSince, wasOf } from './changedSince';
import { ask } from './confirm';
import { FlowErrorsNote } from './launch';
import { closeForm, Link } from './router';
import { ACTIVE, RunWords } from './runs';
import {
  browserZone,
  COMMIT_PATTERN,
  COMMIT_TITLE,
  Field,
  Form,
  Labelled,
  Loading,
  messageOf,
  ServerSentence,
  Time,
  useFocusLanding,
  useLoad,
  useRefresh,
} from './ui';
import { SettleValue } from './unusedValues';

/** What a configuration launches: its pinned commit, else the newest of its branch. */
interface Takes {
  pinned?: string;
  branch: string;
  /** AFS-570: the commit its publication is pinned to, which a schedule does not follow. */
  published?: { title: string; commit: string };
}

const RESULT_TONE: Record<string, string> = {
  ok: 'ok',
  failed: 'bad',
  refused: 'bad',
  skipped: '',
};
const RESULT_LABEL: Record<string, string> = {
  ok: 'launched',
  skipped: 'skipped',
  refused: 'refused',
  failed: 'failed',
};

/** How far (ms) a time zone's clocks are ahead of UTC at a moment; 0 for a zone Intl lacks. */
function zoneOffset(zone: string, at: number): number {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(at));
  } catch {
    return 0;
  }
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const wall = Date.UTC(
    n('year'),
    n('month') - 1,
    n('day'),
    n('hour') % 24,
    n('minute'),
    n('second'),
  );
  return wall - Math.floor(at / 1000) * 1000;
}

/**
 * AFS-139: the moment a `datetime-local` value ("2026-11-19T04:00") names on the clocks of
 * `zone`, as an ISO time; '' when it is no time. Summer time is followed: the offset is the one
 * the zone has then, worked out twice for a time near a change.
 */
export function zonedToIso(local: string, zone: string): string {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)/.exec(local);
  if (!m) return '';
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  const first = wall - zoneOffset(zone, wall);
  return new Date(wall - zoneOffset(zone, first)).toISOString();
}

/** AFS-139: a `datetime-local` value for a time, on the clocks of `zone`. */
export function zonedInput(iso: string | undefined, zone: string): string {
  const at = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(at)) return '';
  return new Date(at + zoneOffset(zone, at)).toISOString().slice(0, 16);
}

/**
 * The next times a cron fires, looked up as it is typed (a moment after the last key). AFS-140:
 * what is wrong is given back with the field it is about (the cron or the time zone), for that
 * field to show.
 */
function useCronTimes(cron: string, timezone: string) {
  const [state, setState] = useState<{
    times?: string[];
    /** AFS-150: each problem at its field: a wrong zone and a wrong cron are both said. */
    problems?: { field: string; message: string }[];
  }>({});
  useEffect(() => {
    if (!cron.trim()) return setState({});
    const timer = setTimeout(() => {
      api.scheduleTimes(cron.trim(), timezone.trim() || 'UTC').then(
        (r) =>
          setState(
            r.problems?.length
              ? {
                  problems: r.problems.map((p) => ({
                    field: p.field === 'timezone' ? 'timezone' : 'cron',
                    message: p.message,
                  })),
                }
              : { times: r.times },
          ),
        (e) =>
          setState({
            problems: [
              {
                field:
                  e instanceof ApiError && e.details.field === 'timezone' ? 'timezone' : 'cron',
                message: messageOf(e),
              },
            ],
          }),
      );
    }, 400);
    return () => clearTimeout(timer);
  }, [cron, timezone]);
  return state;
}

/** AFS-150: true when the browser knows the time zone (a one-time At is shown in your time). */
function knownZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function CronPreview({ times }: { times?: string[] }) {
  if (!times) return null;
  return (
    <p className="muted" role="status">
      Next, in your time:{' '}
      {times.slice(0, 3).map((t, i) => (
        <span key={t}>
          {i > 0 && ', '}
          <Time at={t} />
        </span>
      ))}
    </p>
  );
}

/** Whether a one-time schedule's time is behind: there is nothing to resume. */
const passed = (s: Schedule): boolean =>
  s.kind === 'once' && !!s.onceAt && Date.parse(s.onceAt) <= Date.now();

/** What a schedule that is not on is: done (it fired), off (its time went by without a run, or its flow did). */
const offWord = (s: Schedule): 'done' | 'off' | 'paused' => {
  if (s.kind !== 'once') return 'paused';
  if (s.offWhy) return 'off';
  // Fired for the time it has: one fired before and given a new time since waits for that.
  if (
    s.last &&
    s.last.result !== 'skipped' &&
    s.onceAt &&
    Date.parse(s.last.at) >= Date.parse(s.onceAt)
  )
    return 'done';
  return passed(s) ? 'off' : 'paused';
};

const SCHEDULE_LABELS: Record<string, string> = {
  name: 'Name',
  kind: 'Runs',
  cron: 'Cron',
  timezone: 'Time zone',
  onceAt: 'At',
  mode: 'Mode',
  commit: 'Pinned commit',
  missed: 'When the server was down at its time',
  overlap: 'When its last run has not ended',
  inputs: 'Inputs',
};

function ScheduleForm({
  config,
  form,
  takes,
  editing,
  onDone,
  onUnknown,
  onCancel,
}: {
  config: string;
  form?: LaunchForm;
  /** AFS-150: what the configuration launches: its pinned commit, else its branch. */
  takes: Takes;
  editing?: Schedule;
  onDone(): void;
  /** Whether it was added is not known: its answer was lost. */
  onUnknown?: () => void;
  onCancel(): void;
}) {
  const [input, setInput] = useState({
    name: editing?.name ?? '',
    kind: editing?.kind ?? ('cron' as 'cron' | 'once'),
    // AFS-169: a new schedule starts with no cron: an example in the box would look like a choice.
    cron: editing?.cron ?? '',
    timezone: editing?.timezone ?? browserZone(),
    onceAt: zonedInput(editing?.onceAt, editing?.timezone ?? browserZone()),
    mode: editing?.mode ?? '',
    commit: editing?.commit ?? '',
    missed: editing?.missed ?? 'once',
    overlap: editing?.overlap ?? 'skip',
  });
  const [inputs, setInputs] = useState<Record<string, string>>(editing?.inputs ?? {});
  // One the schedule gives empty stays so until it is typed in: an empty box is the start value
  // otherwise, and saving another name put that value back.
  const [typedIn, setTypedIn] = useState<ReadonlySet<string>>(new Set());
  const givenEmpty = (name: string) => editing?.inputs[name] === '' && !typedIn.has(name);
  // AFS-572: what it keeps for inputs the flow lost, until it is removed or moved here and saved.
  const left = (editing?.unused ?? []).filter((u) => u.name in inputs);
  const land = useFocusLanding();
  const settle = (name: string, to?: string) => {
    const { [name]: kept = '', ...rest } = inputs;
    setInputs(to ? { ...rest, [to]: kept } : rest);
    // The button pressed is gone.
    const form = document.activeElement?.closest('form');
    land(() =>
      form?.querySelector<HTMLElement>(to ? `[name="inputs.${to}"]` : 'button[type="submit"]'),
    );
  };
  const ids = { kind: useId(), mode: useId(), missed: useId(), overlap: useId() };
  const set = (key: keyof typeof input) => (e: { target: { value: string } }) =>
    setInput((before) => ({ ...before, [key]: e.target.value }));
  // A schedule runs with nobody to type a secret: those inputs are not offered.
  const fields = (form?.fields ?? []).filter((f) => !f.secret);
  const preview = useCronTimes(input.kind === 'cron' ? input.cron : '', input.timezone);
  const live = (field: string) => preview.problems?.find((p) => p.field === field)?.message;
  const zone = input.timezone.trim() || 'UTC';
  // AFS-150: the hints name the zone only when it is one: a wrong one is said at its own field.
  const zoneWords = live('timezone') || !knownZone(zone) ? 'the time zone above' : zone;
  const body = (): ScheduleInput => ({
    name: input.name.trim(),
    kind: input.kind,
    timezone: input.timezone.trim(),
    ...(input.kind === 'cron'
      ? { cron: input.cron.trim() }
      : // AFS-139: At is on the clocks of the schedule's time zone, as its hint says.
        { onceAt: zonedToIso(input.onceAt, input.timezone.trim() || 'UTC') }),
    mode: input.mode ? (input.mode as 'check' | 'real') : null,
    commit: input.commit.trim() || null,
    missed: input.missed as 'once' | 'skip',
    overlap: input.overlap as 'skip' | 'queue',
    inputs: Object.fromEntries(
      Object.entries(inputs).filter(([n, v]) => v.trim() !== '' || givenEmpty(n)),
    ),
  });
  const [base] = useState(() =>
    editing
      ? { opened: { ...body() }, was: wasOf(editing, Object.keys(SCHEDULE_LABELS)) }
      : { opened: {}, was: {} },
  );
  const changed = useChangedSince({
    body: () => ({ ...body() }),
    ...base,
    // One that is over is given a new time to run then; one a person paused stays paused.
    send: (b) =>
      api.changeSchedule(config, editing?.id ?? '', {
        ...b,
        ...(editing && !editing.enabled && offWord(editing) !== 'paused' && input.kind === 'once'
          ? { enabled: true }
          : {}),
      }),
    done: onDone,
    drop: onDone,
    labels: SCHEDULE_LABELS,
    words: (field, value) =>
      field === 'mode' && !value
        ? 'as the operation says'
        : field === 'onceAt' && typeof value === 'string'
          ? `${zonedInput(value, zone).replace('T', ' ')} (${zone})`
          : undefined,
  });
  const onceIso = input.kind === 'once' && knownZone(zone) ? zonedToIso(input.onceAt, zone) : '';
  return (
    <Form
      open
      submit={editing ? 'Save' : 'Add schedule'}
      onCancel={onCancel}
      onSubmit={async () => {
        if (editing) return changed.save();
        await api.addSchedule(config, body()).catch((e: unknown) => {
          // AFS-575: it may be there: the list below says so once it is read again.
          if (answerLost(e)) onUnknown?.();
          throw e;
        });
        onDone();
      }}
    >
      <Field
        label="Name"
        name="name"
        value={input.name}
        onChange={set('name')}
        required
        maxLength={100}
      />
      <div className="field">
        <label htmlFor={ids.kind}>Runs</label>
        <select id={ids.kind} value={input.kind} onChange={set('kind')}>
          <option value="cron">on a cron</option>
          <option value="once">once, at a set time</option>
        </select>
      </div>
      {/* AFS-139: the zone first: the cron and the At below are read on its clocks. */}
      <Field
        label="Time zone"
        name="timezone"
        value={input.timezone}
        onChange={set('timezone')}
        required
        problem={live('timezone')}
        hint={`Like Europe/Berlin or UTC: summer time is followed. Yours is ${browserZone()}.`}
      />
      {input.kind === 'cron' ? (
        <>
          <Field
            label="Cron"
            name="cron"
            value={input.cron}
            onChange={set('cron')}
            required
            spellCheck={false}
            placeholder="like 0 3 * * 1-5"
            problem={live('cron')}
            hint={`minute hour day month weekday, in ${zoneWords}.`}
          />
          <CronPreview times={preview.times} />
        </>
      ) : (
        <>
          <Field
            label="At"
            name="onceAt"
            type="datetime-local"
            value={input.onceAt}
            onChange={set('onceAt')}
            required
            hint={`In ${zoneWords}.`}
          />
          {/* AFS-150: as a cron's next times are: the moment in this browser's time. */}
          {onceIso && (
            <p className="muted" role="status">
              In your time: <Time at={onceIso} />
            </p>
          )}
        </>
      )}
      <div className="field">
        <label htmlFor={ids.mode}>Mode</label>
        <select id={ids.mode} value={input.mode} onChange={set('mode')}>
          <option value="">as the operation says</option>
          <option value="check">check (shows what would change)</option>
          <option value="real">real</option>
        </select>
      </div>
      <Field
        label="Pinned commit"
        name="commit"
        value={input.commit}
        onChange={set('commit')}
        pattern={COMMIT_PATTERN}
        title={COMMIT_TITLE}
        spellCheck={false}
        hint={`As shown here (12 digits) or in full. Empty: ${takes.pinned ? `the operation's pinned commit (${takes.pinned.slice(0, 12)})` : `the newest commit of ${takes.branch} when it fires`}.${takes.published ? ` “${takes.published.title}” is published at ${takes.published.commit.slice(0, 12)}: give that commit to run only what is published.` : ''}`}
      />
      {left.length > 0 && (
        <div className="notice warn" role="status" data-unused-values>
          {left.map((u) => (
            <div key={u.name} data-unused={u.name}>
              <p>
                It keeps a value for <code>{u.name}</code> (<code>{inputs[u.name] || 'empty'}</code>
                ){lostWords(u)}. Remove it, or move it to another input, and save.
              </p>
              <SettleValue
                name={u.name}
                to={
                  u.why === 'gone'
                    ? fields.filter((f) => !inputs[f.name]?.trim()).map((f) => f.name)
                    : []
                }
                settle={(to) => settle(u.name, to)}
              />
            </div>
          ))}
        </div>
      )}
      {fields.length > 0 && (
        <fieldset>
          <legend>Inputs</legend>
          {fields.map((f) => {
            const hint = [
              f.description,
              givenEmpty(f.name)
                ? 'This schedule gives it empty. Type and clear it for the start value.'
                : f.text
                  ? "Empty: the operation's start value."
                  : f.required
                    ? 'Needed: there is no start value.'
                    : '',
            ]
              .filter(Boolean)
              .join(' ');
            const onChange = (e: { target: { value: string } }) => {
              setTypedIn((names) => new Set([...names, f.name]));
              setInputs({ ...inputs, [f.name]: e.target.value });
            };
            // AFS-153: true or false is picked, as on the launch form, not typed.
            return f.type === 'boolean' ? (
              <Labelled
                key={f.name}
                label={f.name}
                name={`inputs.${f.name}`}
                hint={hint || undefined}
              >
                {(props) => (
                  <select {...props} value={inputs[f.name] ?? ''} onChange={onChange}>
                    <option value="">{f.text ? `the start value (${f.text})` : '(not set)'}</option>
                    <option value="true">true</option>
                    <option value="false">false</option>
                  </select>
                )}
              </Labelled>
            ) : (
              <Field
                key={f.name}
                label={f.name}
                // AFS-150: a refusal about this input is shown at it.
                name={`inputs.${f.name}`}
                value={inputs[f.name] ?? ''}
                placeholder={givenEmpty(f.name) ? '(empty)' : f.text}
                onChange={onChange}
                hint={hint}
              />
            );
          })}
        </fieldset>
      )}
      <div className="field">
        <label htmlFor={ids.missed}>When the server was down at its time</label>
        <select id={ids.missed} value={input.missed} onChange={set('missed')}>
          <option value="once">run once when it is back</option>
          <option value="skip">skip it</option>
        </select>
      </div>
      <div className="field">
        <label htmlFor={ids.overlap}>When its last run has not ended</label>
        <select id={ids.overlap} value={input.overlap} onChange={set('overlap')}>
          <option value="skip">skip this time</option>
          <option value="queue">queue another behind it</option>
        </select>
      </div>
      {changed.notice}
    </Form>
  );
}

const lostWords = (u: { why: string }) =>
  u.why === 'secret'
    ? ', which is a secret input now and takes none'
    : u.why === 'plain'
      ? ', which is not a secret input now'
      : ', and its flow has no such input';

/** AFS-572: said before its next time, which would fail. */
function KeepsUnused({ schedule: s, mayManage }: { schedule: Schedule; mayManage: boolean }) {
  const own = s.unused ?? [];
  const operation = s.operationUnused ?? [];
  if (!own.length && !operation.length) return null;
  return (
    <div className="notice warn" role="status" data-schedule-unused>
      {own.map((u) => (
        <p key={u.name}>
          It keeps a value for <code>{u.name}</code>
          {lostWords(u)}.
        </p>
      ))}
      {operation.map((u) => (
        <p key={`${u.stored ? 'stored' : 'start'} ${u.name}`} data-operation-unused={u.name}>
          Its operation keeps a {u.stored ? 'stored value' : 'start value'} for{' '}
          <code>{u.name}</code>
          {lostWords(u)}.
        </p>
      ))}
      <p>
        {s.enabled ? 'It launches nothing at its next time' : 'It cannot be resumed'} until this is
        settled:{' '}
        {own.length > 0 &&
          `${mayManage ? 'Change' : 'someone who may change the flow'} removes the value or moves it to another input${operation.length ? '; ' : '.'}`}
        {operation.length > 0 &&
          `${mayManage ? "the operation's Launch tab" : 'someone who may change the flow'} removes ${operation.length === 1 ? 'its value' : 'its values'} or moves ${operation.length === 1 ? 'it' : 'them'} to another input.`}
      </p>
    </div>
  );
}

/** AFS-572: why one whose owner cannot sign in does not run, and what makes it run again. */
function OwnerGone({ schedule: s, me }: { schedule: Schedule; me: User }) {
  const who = s.owner.name || s.owner.login;
  return (
    <p className="notice warn" role="status" data-owner-gone>
      It does not run: its owner {who}{' '}
      {s.owner.gone === 'deleted' ? 'no longer exists' : 'is disabled'}.{' '}
      {me.admin
        ? 'Hand it to a service account or yourself below'
        : 'An administrator can hand it to a service account'}
      {s.owner.gone === 'deleted' ? '.' : ', or enable them again.'}
    </p>
  );
}

/** Hands a schedule to a service account (administrators). */
function HandOver({
  config,
  schedule,
  me,
  onDone,
}: {
  config: string;
  schedule: Schedule;
  me: User;
  onDone(): void;
}) {
  const people = useLoad(api.users, []);
  const [to, setTo] = useState('');
  const [error, setError] = useState<string>();
  const id = useId();
  const services = (people.data ?? []).filter((u) => u.service && !u.disabled);
  // AFS-572: one that has no owner is yours to take, so there is a way on without a service account.
  const takers = schedule.owner.gone ? [...services, me] : services;
  if (!takers.length) return null;
  return (
    <div className="field hand-over">
      <label htmlFor={id}>
        {schedule.owner.gone
          ? 'Hand to a service account or yourself'
          : 'Hand to a service account'}
      </label>
      <div className="field-with">
        <select id={id} value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="">(choose)</option>
          {takers.map((u) => (
            <option key={u.id} value={u.id}>
              {u.name || u.login} ({u.login})
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={!to}
          onClick={async () => {
            setError(undefined);
            try {
              await api.changeSchedule(config, schedule.id, { owner: to });
              onDone();
            } catch (e) {
              setError(messageOf(e));
            }
          }}
        >
          Hand over
        </button>
      </div>
      {error && (
        <p className="bad-text">
          <ServerSentence text={error} />
        </p>
      )}
    </div>
  );
}

export function SchedulesSection({
  config,
  form,
  takes,
  mayManage,
  me,
  flowTo,
}: {
  config: string;
  form?: LaunchForm;
  takes: Takes;
  mayManage: boolean;
  me: User;
  /** AFS-170: the flow's page, for a fire's flow errors to link to their steps. */
  flowTo?: string;
}) {
  const list = useLoad(() => api.schedules(config), [config]);
  // AFS-139: live while open: read again when the next fire is due (Next moves on, Last says
  // what it did), every few seconds while a fired run goes, and on coming back to the page.
  useRefresh(list.poll);
  const soonest = Math.min(
    ...(list.data ?? []).flatMap((s) =>
      s.enabled && s.upcoming[0] ? [Date.parse(s.upcoming[0])] : [],
    ),
  );
  const runGoing = !!list.data?.some((s) => s.last?.runState && ACTIVE.includes(s.last.runState));
  useEffect(() => {
    if (!Number.isFinite(soonest)) return;
    // A moment after the fire, for the server to have taken it; at most a day ahead.
    const wait = Math.min(Math.max(soonest - Date.now() + 2000, 1000), 86_400_000);
    const timer = setTimeout(list.poll, wait);
    return () => clearTimeout(timer);
  }, [soonest, list.poll]);
  useEffect(() => {
    if (!runGoing) return;
    const timer = setInterval(list.poll, 5000);
    return () => clearInterval(timer);
  }, [runGoing, list.poll]);
  const [open, setOpen] = useState<'new' | string>();
  const [error, setError] = useState<string>();
  // AFS-309: after Delete its button is gone: the focus goes to the heading and the change is said.
  const head = useRef<HTMLHeadingElement>(null);
  const [said, setSaid] = useState('');
  // AFS-312: the form closes on Add schedule, Save or Cancel: the focus goes to the button that
  // opened it (Add schedule, or the schedule's Change), not to the page's body.
  const land = useFocusLanding();
  const section = useRef<HTMLElement>(null);
  const opener = (which: string) => () =>
    section.current?.querySelector<HTMLButtonElement>(`[data-opens="${which}"]`);
  const close = () => {
    if (open) land(opener(open));
    setOpen(undefined);
  };
  const done = () => {
    close();
    // AFS-210: a refusal before is over once a change is saved.
    setError(undefined);
    list.reload();
  };
  const act = async (work: () => Promise<unknown>) => {
    setError(undefined);
    try {
      await work();
      list.reload();
    } catch (e) {
      setError(messageOf(e));
      // AFS-575: done or not, the list says it once it is read.
      if (answerLost(e)) list.reload();
    }
  };
  return (
    <section className="panel" aria-labelledby="schedules" ref={section}>
      <div className="panel-head">
        <h2 id="schedules" ref={head} tabIndex={-1}>
          Schedules
        </h2>
        {mayManage && open !== 'new' && (
          <button
            type="button"
            className="primary"
            data-opens="new"
            onClick={() => closeForm(open, () => setOpen('new'))}
          >
            Add schedule
          </button>
        )}
      </div>
      <p className="sr-only" role="status">
        {said}
      </p>
      {open === 'new' && (
        <ScheduleForm
          config={config}
          form={form}
          takes={takes}
          onDone={done}
          onUnknown={list.poll}
          onCancel={close}
        />
      )}
      {error && (
        <p className="notice error" role="alert">
          <ServerSentence text={error} />
        </p>
      )}
      <Loading state={list} />
      {list.data?.length === 0 && (
        <p className="empty">
          No schedule.
          {mayManage ? '' : ' Schedules are added by people with read and write on the flow.'}
        </p>
      )}
      {list.data?.map((s) => (
        <article key={s.id} className="schedule" aria-label={s.name}>
          <div className="section-head">
            <h3>
              {s.name} {!s.enabled && <span className="badge">{offWord(s)}</span>}
            </h3>
            {mayManage && open !== s.id && (
              <div className="actions">
                <button
                  type="button"
                  aria-label={`Change ${s.name}`}
                  data-opens={s.id}
                  onClick={() =>
                    closeForm(open, () => {
                      setError(undefined);
                      setOpen(s.id);
                    })
                  }
                >
                  Change
                </button>
                {(s.enabled || !passed(s)) && (
                  <button
                    type="button"
                    aria-label={`${s.enabled ? 'Pause' : 'Resume'} ${s.name}`}
                    onClick={() =>
                      act(() => api.changeSchedule(config, s.id, { enabled: !s.enabled }))
                    }
                  >
                    {s.enabled ? 'Pause' : 'Resume'}
                  </button>
                )}
                <button
                  type="button"
                  className="danger"
                  aria-label={`Delete ${s.name}`}
                  onClick={async () => {
                    if (
                      await ask(`Delete the schedule "${s.name}"?`, { yes: 'Delete', danger: true })
                    )
                      void act(async () => {
                        await api.deleteSchedule(config, s.id);
                        setSaid(`Deleted the schedule "${s.name}"`);
                        head.current?.focus({ preventScroll: true });
                      });
                  }}
                >
                  Delete
                </button>
              </div>
            )}
          </div>
          {/* AFS-210: turned off by the server (its flow moved or deleted): why, and the way on. */}
          {!s.enabled && s.offWhy && (
            <p className="notice warn" data-off-why>
              Turned off by the server: {s.offWhy.charAt(0).toLowerCase() + s.offWhy.slice(1)}.
              {passed(s)
                ? 'Change gives it a new time.'
                : 'Resume it once this operation runs a flow that is there (its Settings name the flow file).'}
            </p>
          )}
          {s.enabled && s.owner.gone && <OwnerGone schedule={s} me={me} />}
          {open !== s.id && <KeepsUnused schedule={s} mayManage={mayManage} />}
          <dl className="facts">
            <dt>When</dt>
            <dd>
              {s.kind === 'cron' ? (
                <>
                  <code>{s.cron}</code> in {s.timezone}
                </>
              ) : (
                <>
                  once, <Time at={s.onceAt} />
                  {s.timezone !== browserZone() && (
                    <span className="muted"> (set in {s.timezone})</span>
                  )}
                  {!s.enabled && offWord(s) === 'off' && !s.offWhy && (
                    <span className="muted">
                      {' '}
                      · this time has passed: Change gives it a new one
                    </span>
                  )}
                </>
              )}
            </dd>
            <dt>Next</dt>
            <dd>
              {s.owner.gone && s.enabled ? (
                <span className="warn-text">does not run</span>
              ) : s.upcoming.length ? (
                s.upcoming.map((t, i) => (
                  <span key={t}>
                    {i > 0 && ', '}
                    <Time at={t} />
                  </span>
                ))
              ) : (
                <span className="muted">not planned</span>
              )}
            </dd>
            <dt>Runs</dt>
            <dd>
              {s.mode ?? 'as configured'}
              {s.commit ? (
                <>
                  , pinned to <code>{s.commit.slice(0, 12)}</code>
                </>
              ) : takes.pinned ? (
                // AFS-150: the schedule follows the configuration's pin.
                <>
                  , the operation's pinned commit <code>{takes.pinned.slice(0, 12)}</code>
                </>
              ) : (
                <>
                  , newest commit of <code>{takes.branch}</code>
                </>
              )}
              {takes.published && (s.commit ?? takes.pinned) !== takes.published.commit && (
                <span className="muted" data-schedule-unpublished>
                  {' '}
                  · not held to the published commit{' '}
                  <code>{takes.published.commit.slice(0, 12)}</code> “{takes.published.title}” runs
                  {s.commit ? '' : ': to run that one, name it as this schedule’s pinned commit'}
                </span>
              )}
              {Object.keys(s.inputs).length > 0 && (
                <div data-schedule-inputs>
                  with{' '}
                  {Object.entries(s.inputs)
                    .map(
                      ([name, v]) =>
                        `${name}: ${v.length > 120 ? `${v.slice(0, 120)}…` : v || '(empty)'}`,
                    )
                    .join('; ')}
                </div>
              )}
              <div className="muted">
                downtime: {s.missed === 'once' ? 'run once' : 'skip'}; still running:{' '}
                {s.overlap === 'skip' ? 'skip' : 'queue'}
              </div>
            </dd>
            <dt>Owner</dt>
            <dd title={s.owner.login}>{s.owner.name || s.owner.login}</dd>
            <dt>Last</dt>
            <dd>
              {s.last ? (
                <>
                  <span className={`badge ${RESULT_TONE[s.last.result] ?? ''}`}>
                    {RESULT_LABEL[s.last.result] ?? s.last.result}
                  </span>{' '}
                  <Time at={s.last.at} />
                  {/* AFS-139: the run as it stands now; the fire's words were of that moment. */}
                  {s.last.run && s.last.runState ? (
                    <div>
                      <Link to={`/runs/${s.last.run}`}>#{s.last.runNumber}</Link>{' '}
                      <RunWords state={s.last.runState} />
                    </div>
                  ) : (
                    <>
                      {/* AFS-170: a flow that could not run: each error a link to its step. */}
                      {s.last.errors?.length && flowTo ? (
                        <>
                          <div className="muted">{errorsLead(s.last.errors.length)}:</div>
                          <FlowErrorsNote
                            errors={s.last.errors}
                            to={flowTo}
                            edit={mayManage}
                            quiet
                          />
                        </>
                      ) : (
                        s.last.detail && <div className="muted">{s.last.detail}</div>
                      )}
                      {s.last.run && <Link to={`/runs/${s.last.run}`}>Open the run</Link>}
                    </>
                  )}
                </>
              ) : (
                <span className="muted">not fired yet</span>
              )}
            </dd>
          </dl>
          {mayManage && open === s.id && (
            <ScheduleForm
              config={config}
              form={form}
              takes={takes}
              editing={s}
              onDone={done}
              onCancel={close}
            />
          )}
          {me.admin && open !== s.id && (
            <HandOver config={config} schedule={s} me={me} onDone={list.reload} />
          )}
        </article>
      ))}
    </section>
  );
}
