import { Redis } from "ioredis";
import { env } from "./env";
import { singleton } from "./singleton";

/** Undefined without REDIS_URL. Needed as soon as the application has several servers. */
export const redis = singleton("redis", () =>
  env.REDIS_URL ? new Redis(env.REDIS_URL, { lazyConnect: true }) : undefined,
);
