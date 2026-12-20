# A2A bridge: how the assignable agent reaches the Forge app

Jira talks to remote agents over A2A 1.0 (JSON-RPC). Asked & Answered keeps every
piece of logic and state inside the Forge app, so the remote service (`relay/`) is a
stateless protocol bridge:

```
Jira ──A2A JSON-RPC──▶ relay (Vercel) ──signed POST──▶ Forge web trigger `a2a-bridge`
                         │                               │
                         └─reads bridge config from──────┘ Forge KVS (per installation)
```

1. Jira calls `POST {relay}/a2a/json-rpc` with a Forge Invocation Token (FIT) and the
   `x-forge-oauth-system` app token (manifest: `endpoint.auth.appSystemToken.enabled`).
2. The relay validates the FIT (issuer `forge/invocation-token`, audience = app id) and reads
   `app.storageApiBaseUrl` and `context.cloudId` from it.
3. The relay reads KVS key `a2a-bridge` for that installation:
   `POST {storageApiBaseUrl}/kvs/v1/get` with `{ "key": "a2a-bridge" }` and
   `Authorization: Bearer <x-forge-oauth-system>`. Value: `{ "url": "<web trigger URL>", "secret": "<hex>" }`.
   The app writes this key on install/upgrade and on first use.
4. The relay forwards the call to the web trigger and translates the reply into A2A.

## Request from relay to the web trigger

`POST <url>` with `content-type: application/json` and
`x-aa-signature: t=<unix ms>,v1=<hex hmac_sha256(secret, "<unix ms>." + rawBody)>`.
The web trigger rejects signatures older than 5 minutes.

```jsonc
{
  "op": "send",              // "send" | "get" | "cancel"
  "cloudId": "…",            // from the validated FIT
  "message": { … },          // op=send: the A2A Message exactly as Jira sent it (params.message)
  "taskId": "…"              // op=get | op=cancel
}
```

## Reply from the web trigger

HTTP 200 with `{ "task": <A2A 1.0 Task> }`, already in the wire shape Jira expects:

```jsonc
{
  "task": {
    "id": "…",
    "contextId": "…",
    "status": {
      "state": "TASK_STATE_WORKING",          // WORKING | COMPLETED | FAILED | CANCELED | REJECTED | INPUT_REQUIRED
      "message": {
        "role": "ROLE_AGENT",
        "parts": [{ "text": "Markdown shown in Jira" }],
        "messageId": "…", "taskId": "…", "contextId": "…"
      },
      "timestamp": "2026-12-20T12:00:00.000Z"
    },
    "artifacts": [ { "artifactId": "…", "name": "…", "parts": [{ "text": "…" }] } ]
  },
  "version": 7                               // increases whenever status or artifacts change
}
```

Errors: HTTP 4xx/5xx with `{ "error": { "code": "…", "message": "…" } }`; `404` with
code `TASK_NOT_FOUND` for an unknown task.

## Relay behaviour per JSON-RPC method

| Method | Relay does |
|---|---|
| `SendMessage` | `op=send`, returns `{ task }` as the JSON-RPC result. |
| `SendStreamingMessage` | `op=send`, emits the Task as the first SSE event, then polls `op=get` every ~1.5 s and emits a `statusUpdate` event (and `artifactUpdate` for new artifacts) each time `version` changes; closes after a terminal state or ~4.5 min (Jira then falls back to `GetTask`). |
| `GetTask` | `op=get`, returns `{ task }`. |
| `CancelTask` | `op=cancel`, returns `{ task }`. |
| anything else | JSON-RPC error `-32601`. |
