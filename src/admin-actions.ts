// The narrow set of Telegram calls an admin may make through the factory. The
// instance token is decrypted inside the factory and never leaves it, and a
// webhook can only ever be pointed at the factory's own endpoint.

export const TELEGRAM_ADMIN_ACTIONS = ["getMe", "getWebhookInfo", "setWebhook", "deleteWebhook"] as const;
export type TelegramAdminAction = (typeof TELEGRAM_ADMIN_ACTIONS)[number];

export function isTelegramAdminAction(value: unknown): value is TelegramAdminAction {
  return typeof value === "string" && (TELEGRAM_ADMIN_ACTIONS as readonly string[]).includes(value);
}

// The one URL a webhook may be set to. Anything a caller passes is ignored, so
// a bot can never be pointed somewhere else through this door.
export function factoryWebhookUrl(publicBaseUrl: string | undefined): string | null {
  const base = String(publicBaseUrl ?? "").trim().replace(/\/+$/, "");
  if (!/^https:\/\/[^\s]+$/.test(base)) return null;
  return `${base}/api/webhook`;
}

// A copy's real webhook is not always the factory's: a managed instance points
// at its own app, which forwards to the factory. Re-pointing it at the factory
// would take that copy's messages away from its own app, so setWebhook only
// ever re-sets the URL that is already there, or registers one when the bot has
// none. It can repair a missing webhook; it cannot silently move a working one.
export function webhookChangeAllowed(currentUrl: string | null | undefined, targetUrl: string): { allowed: boolean; reason?: string } {
  const current = String(currentUrl ?? "").trim();
  if (!current) return { allowed: true };
  if (current === targetUrl) return { allowed: true };
  return { allowed: false, reason: "webhook_points_elsewhere" };
}

export type TelegramCall = { method: "GET" | "POST"; url: string; body?: Record<string, unknown> };

export function buildTelegramCall(
  action: TelegramAdminAction,
  token: string,
  options: { publicBaseUrl?: string; webhookSecret?: string },
): TelegramCall {
  const base = `https://api.telegram.org/bot${token}`;
  if (action === "setWebhook") {
    const url = factoryWebhookUrl(options.publicBaseUrl);
    if (!url) throw new Error("public_base_url_not_configured");
    const secret = String(options.webhookSecret ?? "").trim();
    if (!secret) throw new Error("webhook_secret_not_configured");
    return { method: "POST", url: `${base}/setWebhook`, body: { url, secret_token: secret, drop_pending_updates: false } };
  }
  if (action === "deleteWebhook") {
    return { method: "POST", url: `${base}/deleteWebhook`, body: { drop_pending_updates: false } };
  }
  return { method: "GET", url: `${base}/${action}` };
}
