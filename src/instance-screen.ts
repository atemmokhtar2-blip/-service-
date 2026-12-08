// The customer-visible instance screen, kept pure so it can be compared
// against the exact text the bot produced before per-instance switches.
import { escapeHtml } from "./html.js";

export type ManagedInstanceView = {
  heading: string;
  botLabel: string;
  code: string;
  statusLabel: string;
  free: number;
  paid: number;
  resetLabel: string;
  activeSwitches: string[];
};

// The switch block is appended only when a switch is on, so an instance with
// no switches renders exactly the text it rendered before switches existed.
export function buildManagedInstanceText(view: ManagedInstanceView): string {
  const switchLine = view.activeSwitches.length
    ? `\n\n<b>تعديلات مفعّلة على نسختك</b>\n${view.activeSwitches.map((key) => `<code>${escapeHtml(key)}</code>`).join(" · ")}`
    : "";
  return `<b>${view.heading}</b>\n\n<b>${escapeHtml(view.botLabel)}</b>\n<code>${view.code}</code>\n\nالحالة: <b>${view.statusLabel}</b>\n\n<b>إدارة نسختك</b>\nرصيد التعديل المجاني اليومي: <b>${view.free}/2</b>\n${escapeHtml(view.resetLabel)}\nرصيد التعديلات المدفوعة: <b>${view.paid}</b>\n\nالرصيد المجاني موحّد لكل نسخك، ولا ينتقل المتبقي منه للدورة التالية.${switchLine}`;
}
