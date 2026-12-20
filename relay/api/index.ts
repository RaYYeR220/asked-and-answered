// Vercel Node.js function. vercel.json rewrites every path here; the relay itself routes
// POST (A2A JSON-RPC on /a2a/json-rpc, /a2a or /) and GET /healthz.

import { createRelayFromEnv } from "../src/relay.ts";

export default createRelayFromEnv(process.env);
