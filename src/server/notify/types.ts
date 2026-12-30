// What notifications look like from outside the server (AFS-29): the pages import these, so this
// file imports nothing of the server.

export const EVENTS = [
  'approval.waiting',
  'approval.decided',
  'run.ended',
  'certificate.expiring',
  // AFS-53: an event streaming destination has sent nothing for 15 minutes.
  'stream.failing',
  // AFS-328: a worker has sent no heartbeat for 10 minutes.
  'worker.offline',
  // AFS-332: a run's remote worker fell silent (who launched it and the flow's operators, once).
  'run.out-of-contact',
  // A schedule launched nothing at its time; a signed link's caller was refused.
  'schedule.refused',
  'link.refused',
  // AFS-568: a project's source no longer has commits it had (its managers, who saved them here).
  'project.commits-lost',
  'test',
] as const;
export type EventKind = (typeof EVENTS)[number];

export const CHANNELS = ['email', 'webhook'] as const;
/** AFS-176: the systems a run started from their link tells how it ended (not for tests). */
export const REPLY_CHANNELS = ['netbox', 'zabbix'] as const;
export type ChannelKind = (typeof CHANNELS)[number] | (typeof REPLY_CHANNELS)[number];

/** AFS-572: a login or a group nobody is told through now, and why: "ed2", "is disabled". */
export interface Untold {
  name: string;
  why: string;
}

export type DeliveryStatus = 'pending' | 'sent' | 'failed';

/** One message to one place, as the delivery log shows it. */
export interface Delivery {
  id: string;
  event: EventKind;
  channel: ChannelKind;
  /** Who it is for: a login, a group's name, or the address itself. */
  recipient: string;
  /** Where to: the email address, or the webhook's address without its path (it can hold a secret). */
  target: string;
  subject: string;
  /** AFS-572: why this one is told, when those it was for cannot be. */
  why?: string;
  run?: string;
  status: DeliveryStatus;
  attempts: number;
  /** When it is tried again, while it is pending. */
  nextAt?: string;
  lastError?: string;
  createdAt: string;
  sentAt?: string;
}

/** When an operation's runs tell, and whom. */
export interface RunNotify {
  /** failed: when a run did not succeed (failed, lost); ended: every run that ends. */
  when: 'failed' | 'ended';
  /** Logins and group names. */
  to: string[];
}

/**
 * What `before` takes to ask for the messages after this one in the delivery log: `createdAt,id`.
 */
export const deliveryCursor = (d: Pick<Delivery, 'createdAt' | 'id'>): string =>
  `${d.createdAt},${d.id}`;

export type SmtpSecurity = 'tls' | 'starttls' | 'none';

/** How the server sends email; the password is never shown, only whether there is one. */
export interface SmtpSettings {
  host: string;
  port: number;
  /** tls: TLS from the start (465); starttls: must upgrade (587); none: as the relay allows. */
  security: SmtpSecurity;
  user?: string;
  /** The sender: `Flow Server <flows@example.net>`. */
  from: string;
  hasPassword: boolean;
}

export interface NotifySettings {
  /** Absent: the server sends no email. */
  smtp?: SmtpSettings;
  /** Webhooks are signed with a key the receivers check; whether there is one yet. */
  webhookKey: boolean;
  /** Where links point; absent: messages carry no links (AFS_PUBLIC_URL is not set). */
  publicUrl?: string;
}

/**
 * AFS-574: the mail server a password is sent to, as an address to compare with another; the
 * security counts as its scheme, and an unset port is the one it means.
 */
export const smtpAddress = (s: { host: string; port?: number; security: SmtpSecurity }): string =>
  `${s.security}://${s.host.trim()}:${s.port ?? (s.security === 'tls' ? 465 : 587)}`;
