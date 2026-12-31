import RedisMock from "ioredis-mock";

const redis = new RedisMock();

/**
 * An empty `ioredis-mock`, corrected where it differs from Redis: its clock goes
 * backwards, its Lua has 32-bit integers, and only returns lists written as
 * `{...}`.
 */
export async function createRedisMock() {
  await redis.flushall();
  return {
    eval(script: string, numKeys: number, ...args: string[]): Promise<unknown> {
      const now = Date.now();
      const time = `{'${Math.floor(now / 1000)}', '${(now % 1000) * 1000}'}`;
      const corrected = script
        .replace("redis.call('TIME')", time)
        .replace("* 1000 +", "* 1000.0 +")
        .replace(/return (jobs|claimed)\s*$/, "return {table.unpack($1)}");
      return redis.eval(corrected, numKeys, ...args);
    },
  };
}
