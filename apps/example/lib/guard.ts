import { headers } from "next/headers";
import {
  clientIpKey,
  createGuard,
  fromIoredis,
  LruRateLimiterStore,
  RedisRateLimiterStore,
} from "@nx-safe-suite/route-guard";
import { rolePermissions } from "./permissions";
import { redis } from "./redis";
import { getUser } from "./session";
import { singleton } from "./singleton";

declare module "@nx-safe-suite/route-guard" {
  interface GuardUser {
    name?: string;
    organizationId?: string;
  }
}

const store = singleton("rate-limits", () =>
  redis ? new RedisRateLimiterStore(fromIoredis(redis)) : new LruRateLimiterStore(),
);

/**
 * Assumes that one proxy, e.g. the one of your host, adds the address of the client to
 * X-Forwarded-For. Without a proxy, clients can write any address in it.
 */
const keyFrom = clientIpKey({ trustedProxies: 1 });

export const guard = createGuard({
  getUserFromRequest: getUser,
  actionHeaders: headers,
  rolePermissions,
  rateLimit: { max: 120, window: "1m", keyFrom, store },
  maxBodyBytes: 10_000,
});

/** Slows down those who guess passwords. */
export const signInRateLimit = { max: 10, window: "1m", name: "sign-in", keyFrom, store };
