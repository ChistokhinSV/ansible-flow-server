// What a launch would touch, as its inventory has it (AFS-67). Types only, so the web
// application uses them without the server.
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import type { LaunchFacts } from '@ansible-flow/core/run/launch';

/** What the launch dialog needs to know of a launch's inventory. */
export interface InventoryAnswer {
  /** `empty`: AFS-569: the targets that are groups of the inventory without a host. */
  facts?: LaunchFacts & { empty?: string[] };
  /** Why there are no facts: the targets are empty, nothing matches, the image did not answer. */
  factsError?: string;
  /** The inventory's groups and what each holds (only when asked). */
  groups?: string[];
  groupHosts?: Record<string, { count: number; hosts: string[] }>;
  /** AFS-261: why the groups could not be read (a credential the inventory needs did not read). */
  groupsError?: string;
  /** AFS-130: the hosts the launch's limit leaves of the targets' (none: nothing would run). */
  limited?: { pattern: string; hosts: string[]; count: number };
  /** The image the inventory was read in, as the run's log names it. */
  environment: string;
  /** AFS-333: the remote worker that read it (none: this server). */
  worker?: string;
}

/** The facts route's answer: the inventory's, with the launch's inventory file and commit. */
export interface FactsReply extends InventoryAnswer {
  inventory?: string;
  /** AFS-424: the workspace inventory read, at the version a launch would get. */
  workspaceInventory?: { id: string; name: string; version: number };
  /**
   * AFS-425: how the hosts the launch runs on connect, when its workspace inventory names
   * credentials: by the credentials named (none: the operation's own), the first hosts of each.
   */
  connections?: { via: string[]; count: number; hosts: string[] }[];
  commit: string;
  /** The input that does not read yet, when that is why there are no facts. */
  field?: string;
  /** AFS-402: when the inventory said this, when the answer is one kept from an earlier ask. */
  readAt?: string;
}

/** What a launch's inventory is read with. */
export interface InventoryQuestion {
  project: string;
  commit: string;
  doc: FlowDocument;
  inputs: Record<string, unknown>;
  inventory?: string;
  /**
   * AFS-424: a workspace inventory's text: written into the probe's checkout as `inventory`
   * (PROBE_INVENTORY) before the probe starts.
   */
  inventoryText?: string;
  image: string;
  credentials: string[];
  /** Ansible's --limit of the launch. */
  limit?: string;
  /** Also the inventory's groups (the dialog opening), not only the facts. */
  groups?: boolean;
  /** AFS-333: the operation, whose targets say where the inventory is read. */
  config?: string;
  /** AFS-333: on a remote worker, the server's request it answers (its files and credentials). */
  via?: string;
  /** AFS-333: the secret-looking inputs: never sent to a remote worker to read an inventory. */
  secretInputs?: string[];
}
