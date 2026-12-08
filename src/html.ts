// One HTML escaper for everything the bot sends to Telegram with parse_mode
// HTML. Kept in its own module so screens can be built and tested without
// pulling in the database or the network.
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}
