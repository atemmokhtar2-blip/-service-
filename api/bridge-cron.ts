import type { IncomingMessage, ServerResponse } from "node:http";
import { sql } from "../src/db.js";
import { processRequestBridgeSafely } from "../src/request-bridge.js";
import { processGitHubEditOutboxSafely } from "../src/github-edit-intake.js";
import { verifyGitHubActionsToken } from "../src/oidc.js";

// Scheduled drain for the reply bridge. The bridge used to run only inside the
// Telegram webhook pass, which meant a reply the agent wrote while the factory
// bot was quiet sat undelivered until someone messaged the bot. This route
// makes delivery depend on a clock instead of on traffic.
//
// It is idempotent by construction: every message is keyed by its source
// comment id or Telegram message id, so running it often can never send the
// same reply twice. It fails closed without CRON_SECRET.
export default async function handler(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== "GET" && req.method !== "POST") { res.statusCode = 405; res.end("Method Not Allowed"); return; }
  // Two ways in, and no shared secret has to be copied anywhere for the
  // scheduled one: the cron secret when a platform cron calls it, or a GitHub
  // Actions OIDC token whose signature and repository claim both check out.
  const secret = process.env.CRON_SECRET;
  const supplied = String(req.headers["authorization"] ?? "");
  const bearer = supplied.startsWith("Bearer ") ? supplied.slice(7) : "";
  const cronOk = Boolean(secret) && supplied === `Bearer ${secret}`;
  const actionsOk = !cronOk && await verifyGitHubActionsToken(bearer);
  if (!cronOk && !actionsOk) {
    res.statusCode = 401; res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }
  try {
    // The issue outbox first: a request whose issue was not created yet has
    // nowhere for a reply to be written.
    await processGitHubEditOutboxSafely(sql, 10_000);
    await processRequestBridgeSafely(sql);
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true }));
  } catch (error) {
    console.error("factory_bridge_cron_failed", { errorType: error instanceof Error ? error.name : "unknown" });
    res.statusCode = 500; res.end(JSON.stringify({ error: "temporary_failure" }));
  }
}
