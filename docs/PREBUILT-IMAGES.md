# Signed bitovp release images

Use the local build by default. When an operator has published signed images
for your release, you can skip the local web and worker builds. Migration
uses the worker image. Database setup, backups and upgrade checks in
[Installation](user-guide/INSTALLATION.md) and [Operations](OPERATIONS.md)
still apply.

## Use an image pair

Start with the corresponding official source archive or clean checkout of
the release tag. Use Docker Compose 2.30 or later, Docker Buildx, Node.js 24
or later and a signed-in GitHub CLI with read access to the images, attestations
and workflow runs. Authenticate Docker to ghcr.io. Select the Docker context
for the deployment host before verification. Get the two **manifest digests**
from the same successful
[Signed release images run](https://github.com/kazuhide/bitovp/actions/workflows/prebuilt-images.yml)
for your host architecture, either Linux amd64 or arm64. Set `WEB_DIGEST` and
`WORKER_DIGEST` to their full `sha256:…` values.

For a customer installation, follow [Customer context](#customer-context)
below and skip the standard commands in this section.

For a standard installation, run these commands after database setup.
Preserve the installation's ordered Compose file list, including any
[site overrides](OPERATIONS.md#public-ingress) that allow the management
hostname. Explicit file arguments replace Compose's automatic selection.
The example includes the standard optional `docker-compose.override.yml`.
For a different layout, replace the file selection in the subshell with
your normal ordered list. Append the verified images last for every command.

```sh
set -eu
mkdir -p output
node scripts/verified-images.mjs "$WEB_DIGEST" "$WORKER_DIGEST" >output/verified-images.yml.tmp
mv output/verified-images.yml.tmp output/verified-images.yml
(
  set -- -f docker-compose.yml
  if [ -f docker-compose.override.yml ]; then
    set -- "$@" -f docker-compose.override.yml
  fi
  set -- "$@" -f output/verified-images.yml
  docker compose "$@" config --quiet
  docker compose "$@" up -d --no-build
)
```

After startup, sign in at the configured management hostname and check a
read-only console page. The health endpoint alone cannot confirm hostname
access.

The helper verifies both [signed build attestations](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations)
using [GitHub CLI](https://cli.github.com/manual/gh_attestation_verify).
It requires the expected repository, workflow, hosted runner, tag, source commit,
image name and digest for each role. The two signed statements must identify
the same [workflow run attempt](https://docs.github.com/en/rest/actions/workflow-runs#get-a-workflow-run-attempt)
and GitHub must report that attempt as complete and successful. If a partial
rerun signed just one image, rerun all publication jobs together.

The helper uses [Docker Buildx](https://docs.docker.com/reference/cli/docker/buildx/imagetools/inspect/)
to inspect each manifest by digest. Both image configurations must match the
active Docker daemon's Linux architecture. The override pins this platform for
web, worker and migrations. Repeat verification after switching Docker contexts.
A verification failure produces no override. Treat any partial publication as
unavailable.

## Customer context

The customer wrapper clears the inherited environment. Use the same login,
`HOME`, `PATH` and persisted Docker context for verification and deployment.
The wrapper ignores shell overrides such as `DOCKER_CONTEXT`, `DOCKER_HOST`
and `DOCKER_CONFIG`. Keep Docker routing variables out of customer settings.
Select the intended context using the normal Docker configuration under
`HOME`. Check its daemon identity against the site inventory before any
migration. Use this isolated environment for both checks and verification.

```sh
set -eu
customer_host() { env -i PATH="$PATH" HOME="$HOME" "$@"; }
customer_host docker context show
customer_host docker info --format '{{.ID}} {{.Name}} {{.Architecture}}'
```

If the target matches, verify the images in the same shell. The CLI tools
must be signed in under this home directory.

```sh
customer_host node scripts/verified-images.mjs "$WEB_DIGEST" "$WORKER_DIGEST"
```

Copy the verified `web` and `worker` references into `CUSTOMER_WEB_IMAGE` and
`CUSTOMER_WORKER_IMAGE` in the private configuration. Repeat the identity
checks immediately before running `scripts/customer-compose.sh` without an
override. Stop on any change of login, context, daemon or architecture and
repeat verification for the intended site.

## Publish after release approval

Complete the usual [release checks](VERIFY-ENVIRONMENT.md#verify-a-releases-provider-workflows)
and publish the release first. Before redistributing the native tools, review
the [source and license inventory](FFMPEG-BUILD.md) and provide the appropriate
corresponding sources alongside the distribution. The workflow is manual.
It does not create releases or update installed systems.

Dispatch **Signed release images** against the published `vMAJOR.MINOR.PATCH`
tag in the canonical repository. The tag, package version and release target
commit must agree, and the commit must be on main. GitHub-hosted runners build
each image on native hardware and publish to ghcr.io. The workflow signs
provenance for each pushed digest. Wait for the full run to succeed and confirm
package visibility and all four signatures from the same attempt before
announcing the digests. A registry tag can change during a rebuild. Always
use the verified digest pair.
