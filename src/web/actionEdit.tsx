// AFS-401 (ADR-0042): an operation's launch form, a section of its Settings: the title
// and sentence its runners see, what it asks, the links (the full link with values too), where a
// result goes back and who may run it. A configuration with one is an action. Changed by rw on
// its workspace; who may see its flow reads it. /operations/<id>/edit (AFS-201: the page these
// settings had) opens that section.
import { useEffect, useRef } from 'react';
import { ActionRefused, ConfigActionSection } from './actions';
import { ActionValues } from './actionValues';
import { ApiError, api } from './api';
import { navigate } from './router';
import { Loading, useLoad } from './ui';

const configAddress = (workspace: string, project: string, config: string) =>
  `/w/${encodeURIComponent(workspace)}/${encodeURIComponent(project)}/launch/${encodeURIComponent(config)}`;

/** Where a configuration's launch form is: its Settings, at the section. */
export const LAUNCH_FORM = 'launch-form';
export const launchFormAddress = (workspace: string, project: string, config: string) =>
  `${configAddress(workspace, project, config)}/settings#${LAUNCH_FORM}`;

/** The old address of an action's settings: goes on to its configuration's Settings. */
export function ActionEditPage({ id }: { id: string }) {
  const state = useLoad(() => api.configAction(id), [id]);
  const place = state.data?.place;
  const seen = !!state.data && (!!state.data.publication || !!state.data.mayManage);
  useEffect(() => {
    if (place && seen)
      navigate(launchFormAddress(place.workspaceKey, place.projectKey, id), { replace: true });
  }, [place, seen, id]);
  if (state.error) return <ActionRefused message={state.error} />;
  if (state.data && (!place || !seen))
    return <ActionRefused message="No such published operation, or it is not yours to see" />;
  return <Loading state={state} />;
}

/**
 * The launch form of a configuration, under its other settings: make it an action, change what
 * its runners see and are asked, its links and who may run it.
 */
export function LaunchFormSection({ config }: { config: string }) {
  const state = useLoad(() => api.configAction(config), [config]);
  // The flow's inputs, as the launch form reads them: what the action may ask. A flow that cannot
  // be read still says its fields when it can (the refusal carries the form).
  const form = useLoad(
    () =>
      api.launchForm(config).catch((e) => {
        const kept = e instanceof ApiError ? (e.details.form as { fields?: unknown }) : undefined;
        if (kept?.fields) return kept as Awaited<ReturnType<typeof api.launchForm>>;
        throw e;
      }),
    [config],
  );
  const data = state.data;
  const place = data?.place;
  const shown =
    !!place && (!!data?.publication || !!data?.mayManage) && !!(form.data || form.error);
  // A link to the section (the old settings address, "Change this action") lands on it once it
  // is there to land on.
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (shown && window.location.hash === `#${LAUNCH_FORM}`)
      top.current?.scrollIntoView?.({ block: 'start' });
  }, [shown]);
  if (!data || !place) return null;
  const action = data.publication;
  // Who may not make it an action is not told that it is none.
  if (!action && !data.mayManage) return null;
  return (
    <div id={LAUNCH_FORM} ref={top} data-launch-form>
      {!data.mayManage && (
        <p className="notice info" role="status">
          Changing the operation's form needs read and write on the workspace {place.workspaceName}.
        </p>
      )}
      {form.error && (
        <p className="notice warn" role="status">
          The flow's inputs cannot be read now: {form.error}
        </p>
      )}
      {(form.data || form.error) && (
        <ConfigActionSection
          config={config}
          name={place.operationName}
          heading="Operation's form"
          inputs={form.data?.fields ?? []}
          workspace={place.workspaceKey}
          onChange={() => {
            state.reload();
            // Which commit is published, for the values below.
            form.reload();
          }}
          values={(a) => (
            <ActionValues
              config={config}
              configName={place.operationName}
              configPage={configAddress(place.workspaceKey, place.projectKey, config)}
              action={a}
              inputs={form.data?.fields ?? []}
              unused={form.data?.unused}
              commit={form.data?.commit}
              published={form.data?.published?.commit}
              onSettled={form.reload}
            />
          )}
        />
      )}
      {!form.data && !form.error && <Loading state={form} />}
    </div>
  );
}
