// AFS-201 (ADR-0040 §5): an action's Values on its own page: every flow input in one list. What
// the action asks is said as its runners see it (label, help, choices, group); what it does not ask
// runs with the operation's start values, changed here in place with the launch form's
// widgets and saved to the configuration (one set of values, two places to change it). A secret is
// never kept in an operation: it is said where it comes from instead.

import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { hostNames } from '../server/launch/hostNames';
import type { UnusedValue } from '../server/launch/unused';
import { valueText } from '../server/launch/values';
import { atLeast, useProjectAccess } from './access';
import { type Action, ApiError, api } from './api';
import { useChangedSince } from './changedSince';
import { OperationValues } from './publishedValues';
import { holdUnsaved, Link } from './router';
import { Labelled, Loading, messageOf, useFocusLanding, useLoad } from './ui';

/** A flow input as the launch form reads it. */
export interface ValueInput {
  name: string;
  type?: string | undefined;
  secret: boolean;
  description?: string | undefined;
  /** The flow's own default: what an emptied value runs with (AFS-305). */
  flowDefault?: string | undefined;
}

const takes = (max: number) => (max === 1 ? 'exactly one host' : `up to ${max} hosts`);

/** What an asked input is, in the badges its row carries. */
function askedBadges(a: Action['asked'][number], type: string | undefined): string[] {
  return [
    ...(type === 'host_list' ? [a.max ? takes(a.max) : 'any number of hosts'] : ['asked']),
    ...(a.group ? [`from group ${a.group}`] : []),
    ...(a.choices?.length ? [`one of ${a.choices.length} choices`] : []),
  ];
}

/**
 * AFS-309: an asked input's start value in the operation, which the form starts with.
 * One outside the choices is said, not hidden: the form starts with none picked. AFS-312: a host
 * list is the exception (AFS-207): its form starts with the action's own start hosts, else with
 * none, never with the configuration's value (often a whole group, run on with one press of Run).
 */
function startLine(
  a: Action['asked'][number],
  type: string | undefined,
  startValues: Record<string, unknown>,
) {
  if (type === 'host_list') {
    const own = hostNames(a.start ?? '').filter((n) => !a.choices?.length || a.choices.includes(n));
    return (
      <div className="muted" data-start-value={a.name}>
        {own.length
          ? `The form starts with ${own.join(', ')} picked (the form's own start hosts, set under Settings).`
          : `The form starts with no host picked: who runs it picks.${
              a.name in startValues && valueText(startValues[a.name]).trim()
                ? ` The operation's start value (${valueText(startValues[a.name]).trim()}) is not used for a host list.`
                : ''
            } To start with hosts picked, give them under Operation's form.`}
      </div>
    );
  }
  if (!(a.name in startValues)) return null;
  const text = valueText(startValues[a.name]);
  if (!text.trim()) return null;
  const outside = !!a.choices?.length && !a.choices.includes(text.trim());
  return (
    <div className={outside ? 'warn-text' : 'muted'} data-start-value={a.name}>
      {outside
        ? `The operation's start value ${text} is not one of the choices: the form starts with none picked.`
        : `The form starts with the operation's start value: ${text}.`}
    </div>
  );
}

export function ActionValues({
  config,
  configName,
  configPage,
  action,
  inputs,
  unused,
  commit,
  published,
  onSettled,
}: {
  config: string;
  configName: string;
  configPage: string;
  action: Action;
  inputs: ValueInput[];
  /** AFS-571: values it keeps that the flow has no input for. */
  unused?: UnusedValue[] | undefined;
  /** The commit the inputs were read at. */
  commit?: string | undefined;
  published?: string | undefined;
  onSettled?(): void;
}) {
  const id = useId();
  const stored = useLoad(() => api.launchConfig(config), [config]);
  const accessState = useProjectAccess(stored.data?.project);
  const access = accessState.data;
  const flowFile = stored.data?.flowFile ?? '';
  // Start values are the configuration's: changed with rw on its flow, as its Settings are.
  const mayChange =
    !!access &&
    (access.admin || atLeast(access.flows[flowFile] ?? access.workspace ?? undefined, 'rw'));
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState<string>();
  const [busy, setBusy] = useState(false);
  // AFS-312: Save values and Discard are disabled once saved: the focus goes to what Save said.
  const land = useFocusLanding();
  const said = useRef<HTMLParagraphElement>(null);
  // Typing not saved yet is asked about before the page is left, as on other forms.
  const [self] = useState(() => ({}));
  const dirty = Object.keys(typed).length > 0;
  useEffect(() => holdUnsaved(self, dirty), [self, dirty]);
  useEffect(() => () => holdUnsaved(self, false), [self]);

  const startValues = stored.data?.inputs ?? {};
  const changed = useChangedSince({
    // Every start value the configuration keeps, with the ones changed here; one emptied goes
    // back to the flow's default.
    body: () => {
      const next: Record<string, unknown> = { ...startValues };
      for (const [name, text] of Object.entries(typed)) {
        if (text.trim()) next[name] = text;
        else delete next[name];
      }
      return { inputs: next };
    },
    opened: { inputs: startValues },
    was: { inputs: startValues },
    send: (b) => api.changeLaunchConfig(config, b),
    done: () => {
      setError(undefined);
      setTyped({});
      holdUnsaved(self, false);
      setSaved('Saved: the operation and its form run with these values.');
      stored.reload();
      land(() => said.current);
    },
    drop: () => {
      setError(undefined);
      setTyped({});
      stored.reload();
    },
    labels: { inputs: 'Start values' },
  });

  if (!stored.data) return <Loading state={stored} />;
  // Whether the values are changed here or only read: known before the list is drawn.
  if (!access && !accessState.error) return <Loading state={accessState} />;
  const asked = inputs.flatMap((i) => {
    const a = action.asked.find((x) => x.name === i.name);
    return a ? [{ input: i, asked: a }] : [];
  });
  const fixed = inputs.filter((i) => !action.asked.some((a) => a.name === i.name));
  const textOf = (i: ValueInput) =>
    typed[i.name] ?? (i.name in startValues ? valueText(startValues[i.name]) : '');

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !dirty) return;
    setBusy(true);
    setError(undefined);
    setSaved(undefined);
    setProblems({});
    try {
      await changed.save();
    } catch (e) {
      const field = e instanceof ApiError ? e.details.field : undefined;
      if (field && fixed.some((i) => i.name === field)) setProblems({ [field]: messageOf(e) });
      else setError(messageOf(e));
      land(() => said.current);
    } finally {
      setBusy(false);
    }
  };

  const widget = (i: ValueInput) => {
    const value = textOf(i);
    const set = (text: string) => {
      setSaved(undefined);
      const was = i.name in startValues ? valueText(startValues[i.name]) : '';
      const next = { ...typed };
      if (text === was) delete next[i.name];
      else next[i.name] = text;
      setTyped(next);
      if (problems[i.name]) setProblems({ ...problems, [i.name]: '' });
    };
    // AFS-305: the flow's own default, not the configuration's start value (which this changes).
    const fallback = i.flowDefault ? `The flow's default when empty: ${i.flowDefault}.` : undefined;
    const hint = [i.description, fallback].filter(Boolean).join(' ') || undefined;
    const label = (
      <>
        {i.name}
        {i.type && <span className="muted"> · {i.type}</span>}
      </>
    );
    return (
      <Labelled key={i.name} label={label} hint={hint} problem={problems[i.name]} name={i.name}>
        {(props) =>
          i.type === 'boolean' ? (
            <select {...props} value={value} onChange={(e) => set(e.target.value)}>
              <option value="">(the flow's default)</option>
              <option value="true">true</option>
              <option value="false">false</option>
            </select>
          ) : i.type === 'dict' || i.type === 'list' ? (
            <textarea
              {...props}
              rows={3}
              spellCheck={false}
              value={value}
              onChange={(e) => set(e.target.value)}
            />
          ) : (
            <input
              {...props}
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={value}
              placeholder={i.flowDefault || undefined}
              onChange={(e) => set(e.target.value)}
            />
          )
        }
      </Labelled>
    );
  };

  return (
    <section className="panel action-values" aria-labelledby={`${id}-values`}>
      <h2 id={`${id}-values`}>Values</h2>
      <p className="muted small">
        These are the start values of the operation <Link to={configPage}>{configName}</Link>: a
        launch from its Launch tab starts with them too.
      </p>
      <OperationValues
        config={config}
        name={configName}
        inputs={startValues}
        form={{ ...(commit ? { commit } : {}), fields: inputs, unused }}
        published={published}
        settings={`${configPage}/settings`}
        mayChange={mayChange}
        onChanged={() => {
          stored.reload();
          onSettled?.();
        }}
      />
      {asked.length > 0 && (
        <>
          <h3 className="values-head">Asked when it runs</h3>
          <dl className="facts values-asked">
            {asked.map(({ input, asked: a }) => (
              <div key={a.name}>
                <dt>
                  {a.label} <span className="muted">({a.name})</span>
                </dt>
                <dd>
                  {askedBadges(a, input.type).map((b) => (
                    <span key={b} className="badge">
                      {b}
                    </span>
                  ))}
                  {/* AFS-309: the choices, the start value and the help each on a line of
                      their own (they ran together). */}
                  {a.choices?.length ? <div>Choices: {a.choices.join(', ')}</div> : null}
                  {startLine(a, input.type, startValues)}
                  {a.help && <div className="muted">{a.help}</div>}
                </dd>
              </div>
            ))}
          </dl>
          <p className="muted small">What it asks, and how, is changed under Settings.</p>
        </>
      )}
      <h3 className="values-head">Fixed by the form</h3>
      {fixed.length === 0 && <p className="muted">It asks every input the flow takes.</p>}
      {fixed.length > 0 && !mayChange && (
        <>
          <dl className="facts">
            {fixed.map((i) => (
              <div key={i.name}>
                <dt>{i.name}</dt>
                <dd>
                  {i.secret ? (
                    <span className="muted">secret: never kept in an operation</span>
                  ) : textOf(i) ? (
                    <code>{textOf(i)}</code>
                  ) : (
                    <span className="muted">
                      {i.flowDefault ? `the flow's default: ${i.flowDefault}` : '(empty)'}
                    </span>
                  )}
                </dd>
              </div>
            ))}
          </dl>
          {access && (
            <p className="muted small">
              Changing them needs read and write on the flow {flowFile}.
            </p>
          )}
        </>
      )}
      {fixed.length > 0 && mayChange && (
        <form className="form" onSubmit={save} noValidate>
          {fixed.map((i) =>
            i.secret ? (
              <div key={i.name} className="field" data-secret={i.name}>
                <span>
                  {i.name} <span className="badge">secret</span>
                </span>
                <small className="muted">
                  Never kept in an operation as a start value: store it on the launch form of{' '}
                  {configName}, or a credential of {configName} gives it, or the flow runs without
                  it.
                </small>
              </div>
            ) : (
              widget(i)
            ),
          )}
          {changed.notice}
          {error && (
            <p className="notice error" role="alert" ref={said} tabIndex={-1}>
              {error}
            </p>
          )}
          {saved && (
            <p className="notice ok" role="status" ref={said} tabIndex={-1}>
              {saved}
            </p>
          )}
          <div className="actions">
            <button type="submit" className="primary" disabled={!dirty || busy}>
              {busy ? 'Saving…' : 'Save values'}
            </button>
            <button
              type="button"
              disabled={!dirty || busy}
              onClick={() => {
                setTyped({});
                setProblems({});
              }}
            >
              Discard
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
