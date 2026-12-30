# Execution environments

[The guide](README.md)

Every run executes inside an **execution environment** container image. Under **Administration ›
Environments** (in the menu for administrators and the workspace's managers; editors open
`/w/<workspace>/-/environments`), editors (`rw` on the workspace) manage two kinds of environments:

- **Built from a spec**: specify an `ansible-core` version (for example `2.19`), Galaxy collections
  (exact version, range like `>=8.0.0,<9`, or `latest`), Python packages (`pip`), Debian packages
  and extra CA certificates.
  - **Save and build** resolves versions against `AFS_GALAXY_URL` into a reproducible lock, builds
    the image on the container engine, indexes its installed collections, and keeps the newest
    builds (`3` by default). A build that fails says why in the build's own words where it can (pip's
    "No matching distribution found for ansible-core==2.99.*" for a version that does not exist);
    the rest is in its log. While the spec is edited, **Save the spec** and **Build** stay at the
    bottom of the window, and a field reached with `Tab` is scrolled clear of them.
  - Use **Add a collection** to search Galaxy (or your private hub), or **Add an empty row** when
    working offline with pinned versions. The results are counted in a box of their own, which
    scrolls and closes.
- **Existing image**: point at a container image tag (`registry.example.com/ee/network:2`). Each
  **Pull** fetches and indexes its collections; private registries authenticate with a workspace
  `registry` [credential](credentials.md) on the operation.

## A private collection server

With `AFS_GALAXY_URL` set to a private Galaxy or Automation Hub (the address `ansible-galaxy
--server` takes, such as `https://hub.example.com/api/galaxy/`), collections, their versions and the
collections they depend on all come from there, and nothing is asked of the public Galaxy. The
server has no sign-in for it: the hub must let collections be read without one, and an address with
a user or password in it is refused. A hub with a certificate of its own needs its authority in the
environment's extra CA certificates (for the build) and in `AFS_CA_FILE` (for the versions).

## Pushing built images to a registry

A spec environment can push each good build to a registry, so that remote workers and AWX pull the
same image the server runs. Open **Push to a registry** in its spec:

- **Registry**: where to push, as `host[:port][/path]` in lower case (a port is 1 to 65535), for
  example `registry.example.com/net`. Each good build is tagged
  `<registry>/<workspace>-<environment>:<hash>` and pushed. Leave it empty to keep images on the
  server only.
- **Sign in with**: a workspace `registry` [credential](credentials.md) for that host, or none for a
  registry that takes pushes without signing in. Its password goes to the container engine on its
  input, never in a command line, a log or a build's output.

The build then shows the name it was pushed as and the image's digest, and launches get the pushed
name. A push that fails (a refused sign-in, no right to push) leaves the build good: its row says
the registry's answer, and runs on the server keep using the local image. Fix the cause and build
again. A change to the registry or its credential applies from the next build.

Removing old builds beyond **Images kept** deletes only the server's local copies. The pushed images
stay in the registry. An image that a run still needs (it is queued, going or waits at an approval) is
kept until that run has ended, and one that is in use at that moment is tried again every ten
minutes. An environment built here is not deleted while such a run needs it: the message names the
runs. A credential an environment pushes with cannot be deleted until the
environment uses another one.

An environment's page names the operations that run in it under **Used by**, each a
link to its settings: an environment in use is deleted only after they run in another one.

## Matching what a flow needs

An operation checks the collections required by its flow's steps (and the repository's
`collections/requirements.yml`) against its environment's image:

- When every required collection is present at a compatible version, the table folds neatly under
  **Collections (N)**.
- When a collection is missing or mismatched, the table stays open and offers **Make an environment
  for this flow** (`rw`) to generate and build a matching spec in one click.

## Default image and AWX export

- **Server default image**: runs whose operation names no environment use `AFS_EE_IMAGE`
  until an administrator opens a built environment and clicks **Make it the server's default**
  (**Go back to AFS_EE_IMAGE** resets it).
- **`ansible-builder` export**: every spec environment offers an `execution-environment.yml`
  (version 3) download with its locked collection versions, Python packages and CAs for AWX or Red
  Hat Ansible Automation Platform.

- **Use from VS Code**: Ansible Flow Designer, connected to the server, lists the workspace's
  environments. Each says whether another machine can pull its image: a registered image by its
  name, a built one only when it is pushed to a registry. The designer can also fill its module
  pickers and checks from the plugin docs the server reads from the image, without pulling it;
  the first reading of a large image takes a few minutes.

Environments used by an operation (or set as the server default) cannot be deleted until
detached. The [API reference](/docs/api) lists every `/api/v2/environments`, `/default-environment`
and `/galaxy/search` call and who may make it.
