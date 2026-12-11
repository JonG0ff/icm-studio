# Cloud compute runner

This reusable image gives one container recipe its own wake-driven worker. It
uses the same worker bearer for the control API and incoming `POST /wake`.
`GET /health` returns 200. A valid wake returns 202 and starts a single drain.
Further wakes during a drain share that drain. The worker claims jobs until the
queue has no eligible work for it, then sits idle without polling. It renews
each active lease every 30 seconds and stops work when it loses the lease.

## Package a recipe

The local Echo spike copied the Node 22 Linux binary into the existing Python
Echo image. Node started as `nobody`, launched the unmodified Echo entry point
and verified the envelope at `/out/result.json`. This approach keeps the
recipe's existing dependencies and avoids maintaining a standalone runner
binary. The template also copies the compiled runner and its runtime
dependencies from the build stage.

Use a trusted, same-architecture glibc Linux recipe image compatible with
Debian Bookworm or newer, with CA certificates and the `nobody` user. Leave
`/in`, `/out`, `/opt/icm-studio-runner` and `/var/lib/icm-studio-runner` available for
the wrapper. The wrapper runs as `nobody`. Use absolute paths for recipe
assets and use the temp working directory or `/out` for writes. The wrapper
downloads input files to `/in`, merges recipe defaults with the job's
`payload.input` in `/in/input.json`, validates `/out/result.json`, and uploads
the files named in `payload.outputs` directly to the bucket. Include
`payload.recipe` for jobs that the Mac can claim. The runner always uses
its configured command.

The recipe shares the runner's network and operating-system identity. Railway
provides no `--network none` sandbox for this process. Use only trusted,
deterministic recipes. The runner starts the recipe with an argument array
and a limited environment, but sharing an identity and network does not
isolate it from the runner.

**The recipe can read the worker token.** The runner passes the recipe a
limited environment, but both processes run as `nobody`. A process running as
the same user can read the runner's starting environment from
`/proc/<pid>/environ`, and that environment holds `WORKER_TOKEN`. A recipe
holding the token can claim, heartbeat and complete jobs, request presigned
URLs for jobs it has leased, and answer wakes as this runner. Treat the recipe image as
having the same trust as the runner itself. Never package a recipe that runs
third-party code you have not reviewed, and give each runner its own token
scoped to one kind, so a leaked token reaches only that kind's jobs. If a
recipe ever needs to be untrusted, it must run as a separate user or in a
separate service before it ships.

## Runtime variables

| Variable | Purpose |
| --- | --- |
| `CONTROL_URL` | Control-plane origin. HTTPS, Railway private HTTP, and local loopback HTTP are accepted. |
| `WORKER_TOKEN` | The same worker token configured on the control plane. Keep it in runtime variables. |
| `RECIPE_COMMAND` | JSON argv array, such as `["python","/app/entry.py"]`. No shell expansion. |
| `RECIPE_DEFAULTS_JSON` | Optional JSON object. Defaults to `{}`. Job input fields take precedence. |
| `RUNNER_LANE` | One container lane, `api_container` by default or `browser_container`. Match the control-plane worker entry. |
| `RECIPE_TIMEOUT_MS` | Optional process timeout in milliseconds. Defaults to 300000 and allows up to 3600000. |
| `PORT` | Optional HTTP port. Defaults to 8080. |

## Verify locally with Echo

Use Node 20.19+ or 22.12+ and Docker with working host networking. Start
the disposable PostgreSQL and SeaweedFS fixtures in the
[control-plane README](../../apps/local-compute-control/README.md#local-verification).
From the repository root:

```sh
npm --prefix apps/local-compute-control ci
npm --prefix runtimes/cloud-runner ci
docker build -t icm-studio-echo:fixture -f runtimes/echo/Dockerfile .
docker build -t icm-studio-echo-runner:fixture --build-arg RECIPE_IMAGE=icm-studio-echo:fixture runtimes/cloud-runner
export TEST_RUNNER_IMAGE=icm-studio-echo-runner:fixture
npm --prefix runtimes/cloud-runner run typecheck
npm --prefix runtimes/cloud-runner test
npm --prefix runtimes/cloud-runner run coverage
```

Set `TEST_DATABASE_URL` and `TEST_S3_ENDPOINT` to the two disposable
fixtures. Both endpoints must use `127.0.0.1`. On macOS use the OrbStack
context for Docker. The end-to-end test creates its own database schema,
bucket and runner container, then cleans them up. It sends the wake request
directly, so it can verify the runner against Phase B's control plane.

## Add a kind after owner approval

Build the runner image from that kind's recipe image. After the Phase G
STOP gate, create one private Railway runner service for the kind, enable
App Sleeping, and set its runtime variables. Match its lane and token in the
control-plane worker entry, set `tier: "cloud"`, list the kind in `kinds`,
and point `wakeUrl` to its private `/wake` endpoint. Configure the service
port to match `PORT`. The owner selects the placement mode and reviews the
policy change before it takes effect. The checked-in policy remains empty.
