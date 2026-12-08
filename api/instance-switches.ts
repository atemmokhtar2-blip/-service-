import type { IncomingMessage, ServerResponse } from "node:http";
import { sql } from "../src/db.js";
import { handleInstanceSwitchesRequest } from "../src/instance-switches-handler.js";

// Signed read of one instance's switches for the service that runs that
// instance. Unauthorized callers get 401 and learn nothing.
export default async function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    const result = await handleInstanceSwitchesRequest(
      { method: req.method, url: req.url, headers: req.headers },
      sql,
    );
    res.statusCode = result.statusCode;
    res.setHeader("content-type", "application/json");
    res.end(result.body);
  } catch (error) {
    console.error("factory_instance_switches_failed", { errorType: error instanceof Error ? error.name : "unknown" });
    res.statusCode = 500;
    res.end(JSON.stringify({ error: "temporary_failure" }));
  }
}
