// Compile-time check that the real clients fit the adapters.
import { Redis as Upstash } from "@upstash/redis";
import { Redis } from "ioredis";
import { createClient } from "redis";
import { RedisStore, fromNodeRedis, fromUpstash, ioredisPubSub, nodeRedisPubSub } from "../src";

export const check = async () => {
  const io = new Redis();
  const node = createClient();
  new RedisStore(io);
  new RedisStore(fromNodeRedis(node));
  new RedisStore(fromUpstash(Upstash.fromEnv()));
  ioredisPubSub(io, io.duplicate());
  nodeRedisPubSub(node, node.duplicate());
};
