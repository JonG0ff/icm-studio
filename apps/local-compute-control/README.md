# Local Compute Control Plane

This service owns the PostgreSQL queue, worker leases, artifact metadata, and S3 presigns. Job submission accepts a serialized JSON payload up to 256 KiB within a 384 KiB request. Other API requests accept up to 128 KiB of JSON metadata. Clients transfer artifact bytes directly to the private bucket.

## API

Send `Authorization: Bearer <token>` on every request. Each credential belongs to one configured identity. Owner, teammate, and service credentials can read and submit jobs across this trusted workspace. Worker credentials are scoped to one worker ID and its configured lanes.

| Route | Credential | Request and response |
| --- | --- | --- |
| `POST /api/jobs` | Submitter | Send `kind`, `lane`, and optional `payload`, `inputs`, `priority`, `requiresArchiveDrive`, `offpeakOnly`, `idleOnly`, `offpeakProvider`, `providerCalls`, `maxAttempts`, and `placement`. Returns the queued row. Inputs must already exist in the bucket with the reserved size and SHA-256. Only owner and service submitters may send `placement`. |
| `GET /api/jobs/:id` | Submitter | Returns `{ job, artifacts }` with task status, metrics, and input/output metadata. `job` includes `placement_mode`, `fallback_after_seconds`, and the claiming `worker_id`. |
| `POST /api/workers/claim` | Worker | Send `mode`, `openLanes`, `archiveDriveMounted`, and `offpeakProviders`. Returns `{ job }` with `attempts`, `lease_expires_at`, and `input_artifacts`, or `{ job: null }`. |
| `POST /api/workers/heartbeat` | Worker | Send `mode` and `leases: [{ jobId, attempt }]`. Returns `{ renewedJobIds }`. Stop work for any lease that was omitted from the response. |
| `POST /api/jobs/:id/complete` | Worker | Send `attempt`, `status` (`completed`, `needs_review`, or `failed`), and optional `outputs`, `metrics`, and `errorSummary`. Each output must match a reservation for this attempt and its stored checksum and length. |
| `POST /api/storage/presign` | Submitter or worker | For a PUT, send `method: "PUT"`, `filename`, `bytes`, `sha256`, and optional `retention`. Workers must also send `jobId` and `attempt`. For a GET, send `method: "GET"`, `jobId`, and `objectKey`; workers must also send `attempt`. Submitters can download recorded outputs. Workers can download the inputs of their current lease. |

Lanes are `api_container`, `browser_container`, and `native_media`. Native media always requires the archive drive. `archiveDriveMounted` defaults to false. The control plane evaluates configured provider policies at claim time. The legacy `offpeakProviders` request field is accepted during rollout. Worker modes are `active`, `idle`, and `paused`. A paused worker can renew its in-flight leases. A job with `idleOnly` stays queued while the worker mode is `active` or `paused`. The Mac worker reports `idle` both after 900 seconds without input and during its overnight window.

An artifact descriptor contains `objectKey`, `bytes`, a lowercase hex `sha256`, and `retention` (`ephemeral` by default or `retained`). The presign response contains `url`, `objectKey`, `expiresIn` (900 seconds), `headers`, and `warning`. Send the returned PUT headers verbatim. The bucket validates the signed content length and SHA-256 and accepts only the first write to that key. An identical presign request reuses its reservation. For a retry after an ambiguous PUT, a `412` may mean the first upload succeeded. The enqueue or completion check verifies the stored metadata before accepting it.

Claims are ordered by priority, then creation time. Send a heartbeat every 30 seconds for the returned `attempts` value. Each claim or successful renewal grants 90 seconds. The sweeper runs on startup and every 30 seconds thereafter. It requeues expired jobs with attempts remaining and marks exhausted jobs `failed` with `lease_expired_max_attempts`. If a completion response is lost, inspect the status with a submitter credential. Reposting an enqueue creates a new job.

## Runtime variables

Configure these in the Railway control-plane service when provisioning is approved. Keep credential values in Railway variables. Use macOS Keychain or injected runtime variables for worker credentials.

| Name | Purpose |
| --- | --- |
| `DATABASE_URL`, `PORT` | PostgreSQL connection and HTTP port. The local port defaults to `8080`. |
| `LOCAL_COMPUTE_SUBMITTERS_JSON` | JSON array of `{ id, role, token }`. `role` is `owner`, `teammate`, or `service`. |
| `LOCAL_COMPUTE_WORKERS_JSON` | JSON array of `{ id, name, lanes, token }`, plus the placement fields below. IDs and tokens must be unique. Generate a distinct high-entropy token for each identity. |
| `BUCKET`, `ENDPOINT`, `REGION`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY` | Railway bucket variable references. Use the base HTTPS S3 endpoint and actual bucket name. |
| `LOCAL_COMPUTE_BUCKET_PATH_STYLE` | Set `true` only for a bucket that requires path-style addressing. Defaults to `false`. |
| `LOCAL_COMPUTE_ENABLE_BUCKET_WRITES` | Defaults to `false`. Enable only after the owner confirms the Railway Workspace Hard Usage Limit and approves the isolated bucket check. |
| `SOFT_BUCKET_BYTES`, `MAX_BUCKET_BYTES` | Decimal byte limits. Default to 50 GB and 100 GB. Lowering the hard cap below 50 GB lowers the default soft limit with it. |

Set the Railway root directory to `apps/local-compute-control`, build with `npm run build`, and start with `npm start`. Startup applies the checked-in migrations under a PostgreSQL advisory lock before serving traffic. The service expects HTTPS at Railway's edge.

Use one dedicated, private, non-versioned bucket per deployment and make this API the sole upload path. The gate serializes PUT issuance across service replicas and counts both stored objects and outstanding reservations. It fails closed if it cannot establish usage. Phase 1 keeps reservations after lease expiry or failed uploads so an issued URL or in-flight transfer stays covered. The cleanup workflow must verify the URL and transfers can no longer write before releasing any reservation. Treat presigned URLs as temporary bearer credentials. An issued URL can remain usable for its full 15 minutes after a lease or credential is revoked.

### Worker tiers

Each worker entry has a `tier`.

| Field | Local worker (the Mac) | Cloud worker (a Railway runner) |
| --- | --- | --- |
| `tier` | `local`. The default, so older entries keep working. | `cloud` |
| `kinds` | Not allowed. | Required. The job kinds this runner may claim. |
| `wakeUrl` | Not allowed. | Required. The runner's `POST /wake` URL. |

- `wakeUrl` has no credentials, query, or fragment.
- `wakeUrl` must use `https`, unless the host is `*.railway.internal` or loopback. The wake request carries the worker's own token.
- Cloud workers claim only their listed kinds, and never jobs that need the archive drive.

## Placement policy

`config/placement-policy.json` sets a placement mode for each job kind. It is checked in, not a secret, and ships as `{}`. Unlisted kinds run as `local`. The build and the Railway root directory ship it with the service.

```json
{ "<job-kind>": { "mode": "local_first", "fallbackAfterSeconds": 300 }, "<other-kind>": { "mode": "railway" } }
```

- Modes are `local`, `local_first`, and `railway`.
- `fallbackAfterSeconds` is only for `local_first`. It is a whole number from 30 to 86400 and defaults to 300.
- The file loads once at startup. A bad file, or a non-`local` kind with no cloud worker that lists it, stops startup.
- A per-job `placement` override uses the same shape. Teammates get `403 placement_override_forbidden`.
- Enqueue returns `422 placement_lane_conflict` for `native_media`, or for `railway` with `requiresArchiveDrive`. It returns `422 no_cloud_runner` when no cloud worker can take the kind.
- Each job stores the mode it was queued with.

After each lease sweep, the service sends `POST <wakeUrl>` with a 5-second timeout to each cloud worker that can claim a queued job right now. It skips a runner that already holds a live lease. Failures are logged with the worker ID and HTTP status only, and never fail the sweep.

Only the owner picks modes for real kinds. See [Choose where jobs run](../../runtimes/cloud-runner/README.md#add-a-kind-after-owner-approval) in the runbook.

## Local verification

Use Node 22 (production is pinned to 22 by `.node-version` and `engines`), disposable PostgreSQL 16, and a disposable loopback S3 server that verifies SigV4 checksums and conditional PUTs. The tests create separate PostgreSQL schemas and S3 buckets. The test S3 client uses `phase1-fixture` and `phase1-fixture-only` as fake credentials. A local SeaweedFS `4.47` `weed mini` fixture with those credentials was used for verification.

```sh
npm ci
export TEST_DATABASE_URL=postgresql://postgres:phase1-test-password@127.0.0.1:5432/postgres
export TEST_S3_ENDPOINT=http://127.0.0.1:8333
npm run typecheck
npm run build
npm test
npm run coverage
```

Use the local fixture's mapped ports. Tear down the disposable fixtures after the run. After STOP approval, verify signed length, checksum, conditional writes, and checksum metadata on an isolated Railway bucket before any production writes.

## Provider batch policy

Set `LOCAL_COMPUTE_OFFPEAK_POLICY_FILE` to an absolute JSON file path or set
`LOCAL_COMPUTE_OFFPEAK_POLICY_JSON` to the same JSON in Railway's service
variables. Keep the policy identical across replicas. With no policy,
provider-tagged jobs remain queued. Jobs without a provider still run.

```json
{
  "fixture-metered": {
    "billing_mode": "metered_offpeak",
    "timezone": "Asia/Shanghai",
    "windows": [{ "start": "22:00", "end": "04:00" }]
  },
  "fixture-quota": {
    "billing_mode": "subscription_quota",
    "max_concurrent": 1,
    "max_calls": 10,
    "rolling_window_seconds": 3600
  }
}
```

Copy [policies/google-ai-pro.example.json](policies/google-ai-pro.example.json) into `LOCAL_COMPUTE_OFFPEAK_POLICY_JSON` for the Google AI Pro CLI subscription. It uses `subscription_quota`, `max_concurrent` 1, and a 18000-second rolling window. `max_calls` is only the control-plane ceiling.

These providers and limits are examples. A job identifies its provider with
`offpeakProvider` and can set `offpeakOnly` to require the provider's metered
discount window. Windows recur daily at provider-local time from the inclusive
start to the exclusive end. Use an IANA identifier. An end before the start
crosses midnight. An end of `24:00` is midnight at the end of the day. The
control plane checks the window using the same instant on every worker, including
during daylight saving transitions. For `subscription_quota`, the provider has no
clock window and all its tagged jobs are subject to both limits, even if the
job's `offpeakOnly` flag is false.

Set `providerCalls` to the maximum number of provider calls the job recipe may
make per attempt. The default is one. Every claimed attempt charges its full
allotment until one rolling window after it completes or the sweeper recovers
its lease. Failed attempts count. Live leases occupy concurrency slots. Provider recipes must stay within the declared
allotment.

## Ephemeral cleanup

- Record a completed job's disposition with the owner token via `POST /api/jobs/:id/disposition` and `{"disposition":"approved"}` or `{"disposition":"published"}`.
- `npm run prune-ephemeral` is a database-only dry run. It reports up to 100 eligible keys per invocation. The default eligibility requires completed, approved or published jobs and archive verification for every live reference to the ephemeral object.
- An explicit `--ttl-days <days>` also allows old ephemeral objects whose live references are all terminal, excluding jobs awaiting review. Use the TTL override only when the retention decision allows expiry without archive evidence.
- Apply only after owner approval. Disable bucket writes on every control-plane instance, drain transfers, and wait at least 75 minutes from the most recent signed PUT for a candidate. Then use `npm run prune-ephemeral -- --apply`, optionally with the agreed TTL. The command checks the reserved bytes and SHA-256, performs a conditional delete, and releases the reservation after confirmation.
