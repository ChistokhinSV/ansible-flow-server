// What an execution environment looks like to the API and the pages (AFS-32). Types only, so the
// web application uses them without the server's code.

/** A collection an environment asks for: a version (`8.7.1`), a range (`>=8.0.0,<9`) or `latest`. */
export interface CollectionWant {
  name: string;
  version: string;
}

export interface EnvironmentSpec {
  /** The Python image the environment starts from. */
  baseImage: string;
  /** ansible-core as `2.19` (the newest 2.19.x) or `2.19.3`. */
  ansibleCore: string;
  collections: CollectionWant[];
  /** pip requirements, one per line as pip reads them. */
  python: string[];
  /** Debian packages. */
  system: string[];
  /** Extra certificate authorities (PEM) the image trusts: for a private Galaxy, pip index, hosts. */
  caCertificates?: string;
}

export type EnvironmentKind = 'spec' | 'image';
export type BuildState = 'queued' | 'building' | 'done' | 'failed';

/** What a built image holds, read from it after the build. */
export interface ImageCatalog {
  ansibleCore: string;
  /** Installed collections, name to version. */
  collections: Record<string, string>;
}

export interface EnvironmentBuild {
  id: string;
  environment: string;
  number: number;
  state: BuildState;
  /** The image's name: `afs-ee/<workspace>-<environment>:<hash>`. */
  image?: string;
  /** The versions the build resolved and installed. */
  lock?: { baseImage: string; ansibleCore: string; collections: Record<string, string> };
  catalog?: ImageCatalog;
  error?: string;
  /** The image was removed from the engine to make room (newer builds were kept). */
  pruned: boolean;
  /** AFS-71: the name the image was pushed as, `<registry>/<workspace>-<environment>:<hash>`. */
  pushedImage?: string;
  /** AFS-71: the pushed image's digest (`sha256:…`), as the registry gave it. */
  pushedDigest?: string;
  /** AFS-71: why the push failed, in the registry's words. The local image stays usable. */
  pushError?: string;
  by: string;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
}

export interface Environment {
  id: string;
  workspace: string;
  name: string;
  description?: string;
  kind: EnvironmentKind;
  /** For a registered image: its name, as the engine pulls it. */
  image?: string;
  spec?: EnvironmentSpec;
  /** How many built images are kept on the engine; older ones are removed. */
  keep: number;
  /** AFS-71: where good builds are pushed, as `registry.example.com/net`. */
  registry?: string;
  /** AFS-71: the workspace credential (kind registry) that signs in there. */
  registryCredential?: string;
  /**
   * The image a launch gets now: the newest good build's (its pushed name when it was pushed), or
   * the registered image.
   */
  current?: string;
  /**
   * AFS-396: the image as another machine pulls it (a registered image, or a build pushed to a
   * registry), or why it cannot: built here and not pushed, or no good build yet.
   */
  pull?: { image?: string; why?: string };
  /** The newest build, whatever its state. */
  latest?: EnvironmentBuild;
  /** What the image a launch gets holds (from its build, or read from a registered image). */
  catalog?: ImageCatalog;
  /** Launch configurations that run in it. */
  usedBy: number;
  /** AFS-305: read by its id: those configurations by name (the first USED_BY_NAMED). */
  usedByConfigs?: { id: string; name: string; projectKey: string }[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface EnvironmentInput {
  name: string;
  description?: string | null;
  kind: EnvironmentKind;
  image?: string;
  spec?: EnvironmentSpec;
  keep?: number;
  /** AFS-71: null or empty: not pushed. */
  registry?: string | null;
  registryCredential?: string | null;
}

/** AFS-33: one collection a flow needs, against what an image holds. */
export interface CheckLine {
  name: string;
  /** What is needed: a version spec. */
  wants: string;
  from: 'flow' | 'requirements' | 'both';
  /** The steps that use it. */
  nodes: string[];
  /** The version the image has; absent: not in it. */
  has?: string;
  ok: boolean;
  /** Why not, in words. */
  why?: string;
  /** A step was made against a version the requirements file does not allow. */
  conflict?: string;
}

/** AFS-33: a flow's needs against an environment. */
export interface FlowCheck {
  flow: { file: string; name: string };
  commit: string;
  /** The project has collections/requirements.yml at that commit. */
  requirementsFile: boolean;
  environment?: { id: string; name: string; image?: string; ansibleCore?: string };
  lines: CheckLine[];
  /** Every need is in the image at a fitting version. */
  ok: boolean;
}
