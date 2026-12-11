import type { IncomingMessage, ServerResponse } from "node:http";
import { sql } from "../src/db.js";
import { processRequestBridgeSafely } from "../src/request-bridge.js";
import { processGitHubEditOutboxSafely } from "../src/github-edit-intake.js";
import { verifyGitHubActionsToken } from "../src/oidc.js";
import { matchesDrainToken } from "../src/drain-auth.js";
import { reconcileProvisioning } from "../src/factory.js";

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
  // Three ways in, and none of them needs a secret copied between systems for
  // the scheduled one: the cron secret when a platform cron calls it, a GitHub
  // Actions OIDC token whose signature and repository claim both check out, or
  // the drain token an agent holds in its vault so it can drain the bridge the
  // moment it writes a reply instead of waiting on a runner queue.
  const secret = process.env.CRON_SECRET;
  const supplied = String(req.headers["authorization"] ?? "");
  const bearer = supplied.startsWith("Bearer ") ? supplied.slice(7) : "";
  const cronOk = Boolean(secret) && supplied === `Bearer ${secret}`;
  // An agent holds the read token in its vault and can drain with one call, so
  // the clock does not depend on GitHub's scheduler, which does not fire
  // reliably. Same constant-time comparison, same fail-closed default.
  const agentOk = !cronOk && (matchesDrainToken(bearer, process.env.BRIDGE_DRAIN_TOKEN)
    || matchesDrainToken(bearer, process.env.ADMIN_READ_TOKEN));
  const actionsOk = !cronOk && !agentOk && await verifyGitHubActionsToken(bearer);
  if (!cronOk && !agentOk && !actionsOk) {
    res.statusCode = 401; res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }
  try {
    // The issue outbox first: a request whose issue was not created yet has
    // nowhere for a reply to be written.
    await processGitHubEditOutboxSafely(sql, 10_000);
    // A copy that never finished provisioning is the factory's failure to
    // notice, not a state to sit in: the clock refreshes what it can and closes
    // what cannot finish, with a reason.
    const provisioning = await reconcileProvisioning();
    const drain = await processRequestBridgeSafely(sql);
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, ...drain, provisioning }));
  } catch (error) {
    console.error("factory_bridge_cron_failed", { errorType: error instanceof Error ? error.name : "unknown" });
    res.statusCode = 500; res.end(JSON.stringify({ error: "temporary_failure" }));
  }
}
