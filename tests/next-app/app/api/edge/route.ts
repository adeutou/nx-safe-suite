import { headers } from "next/headers";
import { forRequest } from "@nx-safe-suite/api-response";
import { createAuth } from "@nx-safe-suite/auth";
import { jwt } from "@nx-safe-suite/auth/jwt";

export const runtime = "edge";

const { getUser } = createAuth({
  provider: jwt({
    issuer: "https://issuer.test/",
    audience: "compat",
    secret: process.env.JWT_SECRET!,
  }),
  headers,
});

export async function GET(req: Request) {
  const user = await getUser();
  const api = forRequest(req);
  return user ? api.ok({ id: user.id }) : api.unauthorized();
}
