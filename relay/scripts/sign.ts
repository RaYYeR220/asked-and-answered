// The relay ↔ web trigger signature helpers, re-exported for the Forge app.
// The implementation in ../src/sign.ts depends only on node:crypto: copy it as-is.
//
// CLI, handy for calling the web trigger by hand:
//   node scripts/sign.ts <secret> '<raw json body>'
// prints the x-aa-signature header value for that body, signed now.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { signRequest } from "../src/sign.ts";

export {
  computeSignature,
  SIGNATURE_HEADER,
  SIGNATURE_TOLERANCE_MS,
  signRequest,
  verifySignature,
} from "../src/sign.ts";
export type { SignatureCheck, VerifySignatureOptions } from "../src/sign.ts";

const invokedDirectly =
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const [secret, body] = process.argv.slice(2);
  if (!secret || body === undefined) {
    console.error("usage: node scripts/sign.ts <secret> '<raw json body>'");
    process.exitCode = 1;
  } else {
    console.log(signRequest(secret, body));
  }
}
