// AFS-571: values an operation keeps for inputs its flow no longer has: said where its values are,
// with a press to take each away or to move it to an input that has none. Nothing runs meanwhile:
// the flow's own default would go to the devices in their place.
import { useState } from 'react';
import type { UnusedValue } from '../server/launch/unused';
import { valueText } from '../server/launch/values';
import { api } from './api';
import { messageOf } from './ui';

/** More inputs than this are chosen from a list. */
const BUTTONS = 3;

/** Takes a leftover value away, or gives it to an input that has none. */
export function SettleValue({
  name,
  to,
  busy,
  settle,
}: {
  name: string;
  to: readonly string[];
  busy?: boolean;
  /** Without an input: removed. */
  settle(to?: string): void;
}) {
  const [picked, setPicked] = useState<string>();
  const chosen = picked && to.includes(picked) ? picked : (to[0] ?? '');
  return (
    <div className="actions">
      <button type="button" disabled={busy} onClick={() => settle()}>
        Remove {name}
      </button>
      {to.length <= BUTTONS ? (
        to.map((t) => (
          <button key={t} type="button" disabled={busy} onClick={() => settle(t)}>
            Move it to {t}
          </button>
        ))
      ) : (
        <>
          <select
            aria-label={`The input that takes the value of ${name}`}
            value={chosen}
            onChange={(e) => setPicked(e.target.value)}
          >
            {to.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
          <button type="button" disabled={busy} onClick={() => settle(chosen)}>
            Move it there
          </button>
        </>
      )}
    </div>
  );
}

export function UnusedValues({
  config,
  name,
  inputs,
  unused,
  fields,
  published,
  mayChange,
  at,
  waiting,
  before,
  onChanged,
}: {
  config: string;
  name: string;
  /** The operation's start values. */
  inputs: Record<string, unknown>;
  unused?: UnusedValue[] | undefined;
  /** The flow's inputs. */
  fields: readonly { name: string; secret?: boolean }[];
  /** The commit its form is pinned to, when it is. */
  published?: string | undefined;
  mayChange: boolean;
  /** AFS-575: the commit these fields are of, in words, when it is not the only one that counts. */
  at?: string;
  /** What a press would do is not known yet: none is offered. */
  waiting?: boolean;
  /** Asked before a press changes anything; false: it does not. */
  before?(value: UnusedValue, to?: string): Promise<boolean>;
  onChanged(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (!unused?.length) return null;
  const free = fields.filter((f) => !f.secret && !(f.name in inputs)).map((f) => f.name);
  const change = async (value: UnusedValue, to?: string) => {
    if (busy) return;
    setError(undefined);
    if (before && !(await before(value, to))) return;
    setBusy(true);
    try {
      if (value.stored)
        await api.changeLaunchConfig(config, { storedInputs: { [value.name]: null } });
      else {
        const { [value.name]: kept, ...rest } = inputs;
        await api.changeLaunchConfig(config, {
          inputs: to ? { ...rest, [to]: kept } : rest,
          was: { inputs },
        });
      }
      onChanged();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="notice warn" role="status" data-unused-values>
      {unused.map((u) => {
        const text = u.stored ? undefined : valueText(inputs[u.name]);
        return (
          <div key={`${u.stored ? 'stored' : 'start'} ${u.name}`} data-unused={u.name}>
            <p>
              {name} keeps a {u.stored ? 'stored value' : 'start value'} for <code>{u.name}</code>
              {text ? (
                <>
                  {' '}
                  (<code>{text}</code>)
                </>
              ) : null}
              {u.why === 'gone'
                ? ', and its flow has no such input'
                : u.why === 'secret'
                  ? ', which is a secret input now and takes none'
                  : ', which is not a secret input any more'}
              {at ? `, at ${at}` : ''}. {at ? 'A run of it' : 'It'} does not start until this is
              settled, so the flow's own default is not used in its place.
            </p>
            {mayChange && !waiting && (
              <SettleValue
                name={u.name}
                to={u.why === 'gone' && !u.stored ? free : []}
                busy={busy}
                settle={(to) => void change(u, to)}
              />
            )}
          </div>
        );
      })}
      {mayChange && published && (
        <p>
          Its published form runs commit <code>{published.slice(0, 12)}</code> with these values
          too: use Update to latest on Settings after this.
        </p>
      )}
      {!mayChange && <p>Someone who may change the flow settles it here.</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
