import type { IncomingMessage, ServerResponse } from "node:http";
import { sql } from "../src/db.js";
import { appendUserMessage } from "../src/request-bridge.js";
import { githubEditConfigFromEnv } from "../src/github-edit-intake.js";
import { verifyServiceSignature } from "../src/security.js";

export const config = { api: { bodyParser: false } };

export const REQUEST_REPLY_PATH = "/api/request-reply";

// The customer's own bot forwards their answer here, signed with the shared
// FACTORY_SERVICE_SECRET. Unsigned callers learn nothing and post nothing.
export default async function handler(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== "POST") { res.statusCode = 405; res.end(JSON.stringify({ error: "method_not_allowed" })); return; }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += part.length;
    if (size > 64 * 1024) { res.statusCode = 413; res.end(JSON.stringify({ error: "too_large" })); return; }
    chunks.push(part);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  const header = (name: string) => {
    const value = req.headers[name];
    return Array.isArray(value) ? String(value[0] ?? "") : String(value ?? "");
  };
  if (!verifyServiceSignature(header("x-factory-timestamp"), header("x-factory-signature"), "POST", REQUEST_REPLY_PATH, raw)) {
    res.statusCode = 401; res.end(JSON.stringify({ error: "unauthorized" })); return;
  }
  let payload: any = null;
  try { payload = JSON.parse(raw || "{}"); } catch { payload = null; }
  if (!payload || typeof payload !== "object") { res.statusCode = 400; res.end(JSON.stringify({ error: "invalid_body" })); return; }
  try {
    const result = await appendUserMessage(sql, githubEditConfigFromEnv(), {
      instanceId: String(payload.instance_id ?? ""),
      provisioningRequestId: String(payload.request_id ?? ""),
      text: typeof payload.text === "string" ? payload.text : "",
      sourceMessageId: String(payload.message_id ?? ""),
    });
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(result));
  } catch (error) {
    console.error("factory_request_reply_failed", { errorType: error instanceof Error ? error.name : "unknown" });
    res.statusCode = 500;
    res.end(JSON.stringify({ error: "temporary_failure" }));
  }
}
