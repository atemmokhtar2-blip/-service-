// The customer-visible instance screen, kept pure so it can be compared
// against the exact text the bot produced before per-instance switches.
import { escapeHtml } from "./html.js";

// Requests are free, so the screen carries no balance and no purchase path:
// only what the copy is, what state it is in, and which changes are live on it.
export type ManagedInstanceView = {
  heading: string;
  botLabel: string;
  code: string;
  statusLabel: string;
  activeSwitches: string[];
};

// The switch block is appended only when a switch is on, so an instance with
// no switches renders exactly the text it rendered before switches existed.
export function buildManagedInstanceText(view: ManagedInstanceView): string {
  const switchLine = view.activeSwitches.length
    ? `\n\n<b>تعديلات مفعّلة على نسختك</b>\n${view.activeSwitches.map((key) => `<code>${escapeHtml(key)}</code>`).join(" · ")}`
    : "";
  return `<b>${view.heading}</b>\n\n<b>${escapeHtml(view.botLabel)}</b>\n<code>${view.code}</code>\n\nالحالة: <b>${view.statusLabel}</b>\n\n<b>إدارة نسختك</b>\nابعت رسالتك هنا وهترد عليك في نفس الشات.${switchLine}`;
}
