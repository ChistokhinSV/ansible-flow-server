// AFS-200 (ADR-0041 §4): what `GET /api/v1/admin/settings` answers. Kept apart, with no imports,
// so the pages' build reads the types without the server's code.

/**
 * How a setting changes: `now` from the next job or tick; `restart` saved as a pending value and
 * applied at the next start; `environment` only through the environment (read-only here);
 * `secret` replaced here and never shown.
 */
export type SettingKind = 'now' | 'restart' | 'environment' | 'secret';
/** What its field is: a number, a line of text, one of `choices`, or several of them. */
export type SettingType = 'number' | 'text' | 'choice' | 'choices' | 'list';
/** Where the value in use comes from. */
export type SettingSource = 'environment' | 'page' | 'default';

export const SETTING_GROUPS = [
  'Address and TLS',
  'Runs',
  'Workers and queue',
  'Retention',
  'Limits',
  'Environments',
  'Logs and metrics',
  'Storage and database',
] as const;
export type SettingGroup = (typeof SETTING_GROUPS)[number];

export interface SettingView {
  /** Its environment variable, which is also its name in the API. */
  name: string;
  /** Its name in words ("Run timeout"). */
  label: string;
  group: SettingGroup;
  help: string;
  kind: SettingKind;
  type: SettingType;
  unit?: string;
  min?: number;
  max?: number;
  choices?: string[];
  /** The default as its variable would say it; absent: unset by default. */
  default?: string;
  /** The default in words, when it is not one value ("8080 with TLS off"). */
  defaultWords?: string;
  /**
   * The value in use, as its variable would say it; absent: unset. A secret says only `set` or
   * `not set`; the database says where it is, never its password.
   */
  running?: string;
  /** A restart setting's value saved here and waiting for the next start; null: back to default. */
  pending?: string | null;
  source: SettingSource;
  /** The variable is set in the environment: it wins, and the page cannot change it. */
  fixed?: true;
  /** Why the pending value (or a value saved here) is not used. */
  refused?: string;
  /** Who set it here last, and when. */
  changed?: { by: string; at: string };
}

export interface SettingsView {
  settings: SettingView[];
  /** The settings whose saved value waits for a restart, by label. */
  restartNeeded: string[];
}

/** What `PATCH /api/v1/admin/settings` takes: a value, null (back to the default), or discard. */
export type SettingChange = string | null | { discard: true };
