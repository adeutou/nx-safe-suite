import RedisMock from "ioredis-mock";

const redis = new RedisMock();

/** An empty `ioredis-mock`. */
export async function createRedisMock() {
  await redis.flushall();
  return redis as unknown as {
    eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
  };
}
