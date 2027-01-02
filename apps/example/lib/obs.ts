import { headers } from "next/headers";
import { after } from "next/server";
import { createObservability } from "@nx-safe-suite/observability";

export const obs = createObservability({
  serviceName: "example",
  headers,
  waitUntil: after,
});
