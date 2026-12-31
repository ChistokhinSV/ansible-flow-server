// AFS-601: Project > Settings > Inventory: the one runs use when their operation names none. It is
// kept in the repository's ansible.cfg, so a run in VS Code or a shell uses the same.
import { useState } from 'react';
import type { InventoryChoice } from '../server/inventory/inventory';
import { apiCall, type Project } from './api';
import { Link } from './router';
import { Form, Labelled, Loading, refuse, useLoad } from './ui';

interface Answer {
  commit: string;
  mayChange: boolean;
  inventories: InventoryChoice[];
  namedOutside?: string[];
}

export function DefaultInventory({
  project,
  inventoryTab,
  onSaved,
}: {
  project: Project;
  inventoryTab: string;
  onSaved(): void;
}) {
  const at = `/projects/${encodeURIComponent(project.id)}/inventory`;
  const found = useLoad(() => apiCall<Answer>('GET', at), [at, project.commit]);
  const [picked, setPicked] = useState<string>();
  const [saved, setSaved] = useState<string>();
  const data = found.data;
  // Several named together come first, as one choice; it is kept until another is picked.
  const now = data?.inventories.find((c) => c.named);
  const files = data?.inventories.filter((c) => !c.all) ?? [];
  const outside = data?.namedOutside?.join(' + ');
  const words = now?.all ? now.all.join(' + ') : (now?.path ?? outside);
  return (
    <section className="panel" aria-labelledby="default-inventory">
      <h2 id="default-inventory">Inventory</h2>
      <Loading state={found} />
      {data && !files.length && !now && (
        <p className="muted">
          The project has no inventory yet: <Link to={inventoryTab}>make one</Link>.
        </p>
      )}
      {data && (files.length > 0 || now) && !data.mayChange && (
        <p>
          {words
            ? `Runs use ${words} unless their operation names another.`
            : 'ansible.cfg names none: each operation names its own.'}
        </p>
      )}
      {data && (files.length > 0 || now) && data.mayChange && (
        <Form
          quiet
          submit="Save"
          onSubmit={async () => {
            setSaved(undefined);
            const path = picked ?? now?.path ?? '';
            if (!path) refuse('inventory', 'Pick an inventory.');
            if (path === now?.path) refuse('inventory', 'Nothing is changed.');
            await apiCall('POST', `${at}/changes`, {
              inventory: path,
              base: data.commit,
              ops: [],
              makeDefault: true,
            });
            setPicked(undefined);
            setSaved(path);
            found.reload();
            onSaved();
          }}
        >
          <Labelled
            label="Inventory of the project"
            name="inventory"
            hint="Runs use it unless their operation names another. Kept in ansible.cfg: Save makes a commit."
          >
            {(props) => (
              <select
                {...props}
                name="inventory"
                value={picked ?? now?.path ?? ''}
                onChange={(e) => {
                  setSaved(undefined);
                  setPicked(e.target.value);
                }}
              >
                {!now && (
                  <option value="">
                    {outside
                      ? `${outside}, outside the repository`
                      : 'None: each operation names its own'}
                  </option>
                )}
                {now?.all && <option value={now.path}>{now.all.join(' + ')}, together</option>}
                {files.map((c) => (
                  <option key={c.path} value={c.path}>
                    {c.path}
                  </option>
                ))}
              </select>
            )}
          </Labelled>
          {saved && (
            <p className="notice ok" role="status">
              Saved: runs use {saved}.
            </p>
          )}
        </Form>
      )}
    </section>
  );
}
