import { setDefaultResultOrder } from "node:dns";

// Build containers have no IPv6 route: resolving api.telegram.org to its IPv6
// address fails the whole deployment with ENETUNREACH. Prefer IPv4 for this
// call, and give the single network step one retry before failing the build.
setDefaultResultOrder("ipv4first");

const token = process.env.FACTORY_BOT_TOKEN ?? "";
const baseUrl = (process.env.PUBLIC_BASE_URL ?? "").replace(/\/$/, "");
const secret = process.env.TELEGRAM_WEBHOOK_SECRET ?? "";

if (!token || !baseUrl || !secret) {
  throw new Error("FACTORY_BOT_TOKEN, PUBLIC_BASE_URL, and TELEGRAM_WEBHOOK_SECRET are required");
}
if (!/^[A-Za-z0-9_-]{1,256}$/.test(secret)) {
  throw new Error("TELEGRAM_WEBHOOK_SECRET must contain only Telegram-supported characters");
}

async function registerOnce() {
  const response = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      url: `${baseUrl}/api/webhook`,
      secret_token: secret,
      allowed_updates: ["message", "callback_query"],
      drop_pending_updates: false,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(`Telegram setWebhook failed: ${response.status}`);
}

let lastError = null;
for (let attempt = 1; attempt <= 2; attempt++) {
  try {
    await registerOnce();
    process.stdout.write("Factory Telegram webhook registered.\n");
    process.exit(0);
  } catch (error) {
    lastError = error;
    process.stderr.write(`Telegram setWebhook attempt ${attempt} failed: ${error instanceof Error ? (error.code ?? error.message) : String(error)}\n`);
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}
// Telegram being unreachable must never block a deploy: the app is already
// built and the webhook can be repaired afterwards through the admin bot
// action endpoint. One line, so it is visible which deploys skipped it.
const reason = lastError instanceof Error ? (lastError.code ?? lastError.message) : String(lastError);
process.stderr.write(`webhook_skipped: factory Telegram webhook was not registered (${reason}); repair with the admin bot action endpoint, action setWebhook.\n`);
process.exit(0);
