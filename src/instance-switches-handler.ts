// Signed read endpoint for per-instance switches.
//
// An origin service runs the customer's bot and needs to know whether a
// switch is on for that one instance. The request is signed with the same
// HMAC secret the factory uses for its own calls to the origins
// (FACTORY_SERVICE_SECRET), so only a service holding the shared secret can
// read switches, and only for one instance at a time.
//
// The response carries switches and nothing else: no tokens, no owner ids.
// An instance with no switches returns an empty object, which every consumer
// must read as "off".

import { verifyServiceSignature } from "./security.js";
import { instanceExists, listInstanceSwitches } from "./instance-switches.js";

type Query = (strings: TemplateStringsArray, ...values: any[]) => Promise<any[]>;

export type SwitchRequest = {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
};

export type SwitchResponse = { statusCode: number; body: string };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const INSTANCE_SWITCHES_PATH = "/api/instance-switches";

function headerValue(headers: SwitchRequest["headers"], name: string): string {
  const raw = headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" ? value : "";
}

export async function handleInstanceSwitchesRequest(req: SwitchRequest, db: Query): Promise<SwitchResponse> {
  if (req.method !== "GET") return { statusCode: 405, body: JSON.stringify({ error: "method_not_allowed" }) };
  const parsed = new URL(req.url ?? INSTANCE_SWITCHES_PATH, "https://factory.invalid");
  const path = parsed.pathname || INSTANCE_SWITCHES_PATH;
  const timestamp = headerValue(req.headers, "x-factory-timestamp");
  const signature = headerValue(req.headers, "x-factory-signature");
  if (!verifyServiceSignature(timestamp, signature, "GET", path, "")) {
    return { statusCode: 401, body: JSON.stringify({ error: "unauthorized" }) };
  }
  const instanceId = (parsed.searchParams.get("instance_id") ?? "").trim();
  if (!UUID_PATTERN.test(instanceId)) return { statusCode: 400, body: JSON.stringify({ error: "invalid_instance_id" }) };
  if (!(await instanceExists(db, instanceId))) return { statusCode: 404, body: JSON.stringify({ error: "instance_not_found" }) };
  const switches = await listInstanceSwitches(db, instanceId);
  return { statusCode: 200, body: JSON.stringify({ instance_id: instanceId, switches }) };
}
