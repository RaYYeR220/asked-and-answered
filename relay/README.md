# Asked & Answered relay

Jira reaches a remote agent over A2A 1.0 (JSON-RPC, with SSE streaming). Asked & Answered
keeps every decision, every task and every answer inside its Forge app, so this service is
only a protocol bridge: it checks who is calling, finds the site's Forge web trigger, signs
the request, and turns the reply back into A2A. It stores nothing.

```
Jira ──A2A JSON-RPC──▶ relay (Vercel) ──signed POST──▶ Forge web trigger `a2a-bridge`
                         │                               │
                         └─reads { url, secret } from────┘ the app's own Forge KVS
```

The wire contract with the Forge app is in [`../docs/a2a-bridge.md`](../docs/a2a-bridge.md).

## What it answers

| Route | Purpose |
|---|---|
| `POST /a2a/json-rpc` (also `/a2a`, `/`) | A2A JSON-RPC, protected by the Forge Invocation Token |
| `GET /healthz` | Liveness, no auth: `{"status":"ok"}` |

| JSON-RPC method | Web trigger call | Result |
|---|---|---|
| `SendMessage` | `op=send` | `{ "task": Task }` |
| `SendStreamingMessage` | `op=send`, then `op=get` every 1.5 s | SSE: `{task}`, then `{artifactUpdate}` / `{statusUpdate}` when `version` changes; closes on a terminal or input-required state, or after 270 s |
| `GetTask` | `op=get` | `Task` |
| `CancelTask` | `op=cancel` | `Task` |
| `SubscribeToTask` | `op=get`, then polling as above | SSE from the current task; `-32004` if the task already ended |
| anything else | none | `-32601` |

Web trigger errors map to A2A errors: `TASK_NOT_FOUND` (or 404) → `-32001`,
`TASK_NOT_CANCELABLE` (or 409) → `-32002`, `UNSUPPORTED_OPERATION` → `-32004`,
`INVALID_PARAMS` (or 400/422) → `-32602`, anything else → `-32603` without upstream detail.
If a site has not stored its bridge config yet, `SendMessage` answers with a short A2A
`Message` asking the user to retry instead of failing.

## Security model

1. **Forge Invocation Token.** Every JSON-RPC call must carry a FIT in `Authorization: Bearer`.
   It is verified against Forge's JWKS
   (`https://forge.cdn.prod.atlassian-dev.net/.well-known/jwks.json`): RS256 with a `kid`,
   issuer `forge/invocation-token`, audience equal to a configured app id, `exp`/`iat`/`nbf`/`jti`
   present, at most 25 s old, and an `app.id` claim naming the same app as the audience.
   Anything else gets `401` before the body is read. Isolated Cloud tokens are refused.
2. **Installation-scoped config read.** The web trigger URL and its secret are read from the
   app's own KVS (`POST {app.storageApiBaseUrl}/kvs/v1/get`, key `a2a-bridge`) with the app
   system token Forge forwards in `x-forge-oauth-system`. That token only opens this app's
   storage for this installation, so one site can never reach another site's trigger. Reads are
   cached for at most 60 s per app, installation and site; a `401`/`403` from the trigger drops
   the cache entry and re-reads once, so rotating the secret needs no relay change. The trigger
   URL must be https on an Atlassian host.
3. **Signed forwarding.** Each call to the web trigger carries
   `x-aa-signature: t=<unix ms>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. The Forge app
   verifies it on the raw body and rejects anything more than 5 minutes off.
   [`scripts/sign.ts`](scripts/sign.ts) exports `signRequest` and `verifySignature`; the
   implementation in `src/sign.ts` depends only on `node:crypto` and can be copied as-is.

Logs are one JSON line per call with the method, site id, task id, outcome and latency. Tokens,
secrets, message parts and task text are never logged.

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `FORGE_APP_ID` | yes | The Forge app id from `manifest.yml`, as the UUID or `ari:cloud:ecosystem::app/<uuid>`. Comma-separate several to trust more than one app (for example a separate development app). One app id already covers its development, staging and production environments. |
| `POLL_INTERVAL_MS` | no | Stream polling interval, default `1500`. |
| `STREAM_BUDGET_MS` | no | How long a stream stays open, default `270000` (the function limit is 300 s). |
| `FORWARD_TIMEOUT_MS` | no | Timeout per web trigger call, default `30000`. |
| `BRIDGE_ALLOWED_HOST_SUFFIXES` | no | Allowed web trigger hosts, default `.atlassian-dev.net,.atlassian.net,.atlassian.com,.atlassian.app` (web trigger URLs v2 live on `*.webtrigger.atlassian.app`). |

The Forge manifest side needs the endpoint to forward the system token and the scopes for the
storage read:

```yaml
modules:
  rovo:agentConnector:
    - key: asked-and-answered
      # name, description, icon, productContexts …
      protocols:
        agent2Agent:
          version: "1.0"
          jsonRpcTransport:
            endpoint: a2a-json-rpc
            streaming: true
  endpoint:
    - key: a2a-json-rpc
      remote: relay
      route:
        path: /a2a/json-rpc
      auth:
        appSystemToken:
          enabled: true
remotes:
  - key: relay
    baseUrl: https://<your-relay>.vercel.app
    operations:
      - compute
permissions:
  scopes:
    - storage:app
    - read:app-system-token
```

## Develop

Node 24 runs the TypeScript sources directly.

```sh
npm install
npm test          # node --test over test/**/*.test.ts
npm run typecheck
```

The tests sign tokens with a locally generated RSA key, run a fake Forge storage API and a fake
web trigger on local ports, and cover token validation, signing against an independent HMAC
vector, JSON-RPC routing and errors, config caching and rotation, and the SSE stream (first
event, updates only on version change, close on terminal state, budget, client disconnect).

## Deploy

```sh
vercel link
vercel env add FORGE_APP_ID production
vercel deploy --prod
```

`vercel.json` routes every path to `api/index.ts`, gives the function `maxDuration: 300` and
runs it on Fluid compute, which streams SSE responses as they are written. Point the Forge
`remotes[].baseUrl` at the deployment and check `GET /healthz`.

## Attribution

The Forge Invocation Token checks and the A2A JSON-RPC/SSE conventions are adapted from
[atlassian-labs/explore-forge-remote-agent](https://github.com/atlassian-labs/explore-forge-remote-agent)
and its Forge Remote helpers, Copyright (c) 2025 Atlassian US., Inc., licensed under the
Apache License 2.0.
