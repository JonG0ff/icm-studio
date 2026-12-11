# ICM Studio Local Worker

Run queued container and media recipes on a Mac you control. The [control plane](../../apps/local-compute-control/README.md) owns the PostgreSQL queue and issues temporary S3 URLs. The worker claims jobs over HTTPS, checks the host's capacity, and runs recipes defined by the operator. Existing Studio workspaces can still run interactively. To use the worker, submit jobs through the control plane API.

## Try a job

1. Set up the [control plane](../../apps/local-compute-control/README.md#runtime-variables) with Node 22, PostgreSQL, an HTTPS endpoint, a submitter token, and a different worker token. Grant the worker the `api_container` lane. The service requires S3 configuration at startup. This example transfers zero files, so bucket writes can stay disabled.
2. On an AC-powered Mac with Node 20.19 or later, start OrbStack and build the example image from the repo root.

   ```sh
   docker --context orbstack build -t icm-studio-echo -f runtimes/echo/Dockerfile .
   docker --context orbstack image ls --no-trunc --quiet icm-studio-echo
   ```

3. Create `~/.icm-studio/worker/config.json`. Replace the example origin and image ID. Set `dockerPath` to the absolute OrbStack Docker binary if it differs. Run `chmod 600 ~/.icm-studio/worker/config.json`. You can set `ICM_WORKER_CONFIG` to use another absolute path.

   ```json
   {
     "controlUrl": "https://compute.example.com",
     "dockerPath": "/usr/local/bin/docker",
     "recipes": {
       "echo": {
         "lane": "api_container",
         "image": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
         "input": { "hello": "icm-studio" },
         "timeoutMs": 30000
       }
     }
   }
   ```

4. Save the worker token as a generic password in your macOS login Keychain. Use service `com.icmstudio.local-worker` and account `local-worker`. A trusted foreground operator can also supply `ICM_WORKER_TOKEN` through the environment.

   ```sh
   cd runtimes/local-worker
   npm ci
   npm run doctor
   npm start
   ```

   Doctor builds the worker and checks all lanes. It can report a missing archive drive even when an `api_container` job can run. Claims still require AC power, at least 100 GB of internal SSD free space, and sufficient thermal and memory headroom.

5. With `CONTROL_URL` and `SUBMITTER_TOKEN` set in your shell, submit the example. Then look up the returned job `id` until `job.status` is `completed`.

   ```sh
   curl --fail-with-body "$CONTROL_URL/api/jobs" \
     -H "Authorization: Bearer $SUBMITTER_TOKEN" \
     -H 'Content-Type: application/json' \
     -d '{"kind":"echo","lane":"api_container","payload":{"recipe":"echo"}}'

   curl --fail-with-body "$CONTROL_URL/api/jobs/<job-id>" \
     -H "Authorization: Bearer $SUBMITTER_TOKEN"
   ```

## Add recipes and artifacts

- `api_container` and `browser_container` recipes use locally installed images pinned by ID or digest. They read `/in/input.json` and write `/out/result.json`. The [Echo recipe](../echo/entry.py) shows the result envelope. Containers run without network access by default. Enable `network` only for trusted recipes that need it. `mounts` can provide read-only assets under `/assets/`.
- `native_media` recipes run absolute paths to `ffmpeg`, `remotion`, or `whisper` with fixed arguments. Use scratch-relative outputs such as `out/frame.png`. Set `archiveMount` to an external volume and add a regular `.icm-studio-vault` sentinel at its root. The worker verifies the mount's device before use and stores files under `icm-vault/raw/` and `icm-vault/outputs/` by SHA-256.
- For file transfers, set `bucketOrigin` to the exact HTTPS origin in the control plane's presigned URLs. Use a separate origin from the control API. Reserve and upload inputs through the [storage API](../../apps/local-compute-control/README.md#api). Declare output files in `payload.outputs`, for example `[{"filename":"frame.png","retention":"ephemeral"}]`. The worker verifies input sizes and checksums and uploads only declared files.
- Set `idleOnly` on a recipe or queued job to defer it until the Mac is idle. By default, idle mode starts after 15 minutes of inactivity. `overnight` can add a local-time window. The scheduler also pauses when the host is under load and stops an attempt when it loses its lease.
- Keep jobs on the Mac with the default `local` placement. To let specific container jobs fall back to a server when the Mac is unavailable, configure the optional [cloud runner](../cloud-runner/README.md) and a `local_first` placement policy.

## Run at login

Stop the foreground process before starting the login service. Fill in the absolute Node and `dist/main.js` paths in the [LaunchAgent template](templates/com.icmstudio.local-worker.plist), save it under `~/Library/LaunchAgents/`, and load it with `launchctl bootstrap`. Keep the worker token in Keychain. Logs live at `~/.icm-studio/worker/logs/worker.log`.

## Optional provider CLI adapter

After building, `npm run subscription-shim` starts a separate adapter bound to `127.0.0.1:8765` by default. From an OrbStack container with network enabled, use `host.docker.internal:8765`. Supply `ICM_SUBSCRIPTION_TOKEN` through the environment. Set `ICM_SUBSCRIPTION_AGY`, `ICM_SUBSCRIPTION_CLAUDE`, and `ICM_SUBSCRIPTION_CODEX` to the absolute paths of the provider CLIs you use. Authenticate those CLIs on the host and use provider accounts that permit your workflow.

Send `POST /v1/complete` with a bearer token and JSON containing `model`, `prompt`, `system`, and `max_tokens`. See [model routing](src/subscription/invoke.ts) for supported IDs. The adapter validates `max_tokens` and invokes the provider CLI without forwarding it. To schedule provider-tagged jobs, add the provider ID to the worker's `subscriptionProviders` and define its limits in the [control plane](../../apps/local-compute-control/README.md#provider-batch-policy).
