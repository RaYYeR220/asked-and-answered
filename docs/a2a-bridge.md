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

| Method | Relay does | JSON-RPC result |
|---|---|---|
| `SendMessage` | `op=send` | `{ "task": Task }` |
| `SendStreamingMessage` | `op=send`, then `op=get` every ~1.5 s | SSE: `{task}` first, then `{artifactUpdate}` (before the status of the same poll) and `{statusUpdate}` whenever state, message or artifacts change; closes on a terminal or input-required state, or after ~270 s (Jira then resumes with `GetTask`/`SubscribeToTask`) |
| `GetTask` | `op=get` | bare `Task` |
| `CancelTask` | `op=cancel` | bare `Task` |
| `SubscribeToTask` | `op=get`, then polling as above | SSE from the current task; `-32004` if it already ended |
| anything else | — | `-32601` |

Web-trigger errors map to A2A errors: `TASK_NOT_FOUND`/404 → `-32001`, `TASK_NOT_CANCELABLE`/409 → `-32002`,
`UNSUPPORTED_OPERATION` → `-32004`, `INVALID_PARAMS`/400/422 → `-32602`, anything else → `-32603` (no upstream detail).

## Notes for the Forge side

- The HMAC key is the secret string's UTF-8 bytes. The web trigger verifies the raw body before parsing it.
- A bad signature is answered with HTTP 401; the relay then re-reads the KVS key once, so rotating the secret needs no relay change.
- The relay does not forward the user token. The app enforces the invoking user's permissions itself, from `userAccountId` in the
  message's data part, with app-side permission checks (Jira bulk permission check, Confluence content permission check).
