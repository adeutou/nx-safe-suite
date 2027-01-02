import { NextResponse } from "next/server";
import { createGuard } from "@nx-safe-suite/route-guard";

// The JWT verification of route-guard itself.
export const runtime = "edge";

const guard = createGuard({
  jwt: { secret: process.env.JWT_SECRET!, issuer: "https://issuer.test/", audience: "compat" },
});

export const GET = guard.withGuard({ roles: ["admin"] }, async (_req, { user }) =>
  NextResponse.json({ id: user.id }),
);
