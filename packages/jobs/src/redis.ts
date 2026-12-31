import type {
  JobFailure,
  JobRecord,
  JobState,
  JobStore,
  JobUpdate,
  ListOptions,
  NewJob,
} from "./store";

/**
 * The only Redis capability needed: running a Lua script, which Redis executes
 * atomically. `@upstash/redis` clients match this signature directly; wrap
 * other clients with `fromIoredis` or `fromNodeRedis`.
 */
export interface RedisScriptClient {
  eval(script: string, keys: string[], args: string[]): Promise<unknown>;
}

/** Adapts an `ioredis` client. */
export function fromIoredis(client: {
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}): RedisScriptClient {
  return { eval: (script, keys, args) => client.eval(script, keys.length, ...keys, ...args) };
}

/** Adapts a `redis` (node-redis v4+) client. */
export function fromNodeRedis(client: {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
}): RedisScriptClient {
  return { eval: (script, keys, args) => client.eval(script, { keys, arguments: args }) };
}

export interface RedisJobStoreOptions {
  client: RedisScriptClient;
  /**
   * Prefix of every key. Defaults to `"nss:jobs"`. It is wrapped in `{}` so that
   * a Redis Cluster keeps all the keys together.
   */
  prefix?: string;
}

const FIELDS = [
  "id",
  "name",
  "state",
  "payload",
  "metadata",
  "key",
  "attempts",
  "errors",
  "checkpoints",
  "createdAt",
  "updatedAt",
  "availableAt",
  "expiresAt",
] as const;

// Keys, all starting with the prefix:
//   job:<id>      hash, expires by itself once the job is finished
//   due:<name>    sorted set of queued and running jobs by `availableAt`
//   state:<state> sorted set of jobs by `updatedAt`, or by `expiresAt` once finished
//   key:<...>     idempotency key, holds a job ID
//
// Values are returned with a leading "=": Upstash clients would otherwise parse
// those that look like JSON.
const COMMON = `
local P = KEYS[1]
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local function str(n) return string.format('%.0f', n) end
local function jobKey(id) return P .. 'job:' .. id end
local function idemKey(name, key) return P .. 'key:' .. #name .. ':' .. name .. ':' .. key end
local function text(value) return type(value) == 'string' and value or '' end
local function field(id, name) return text(redis.call('HGET', jobKey(id), name)) end
local function read(id)
  local values = redis.call('HMGET', jobKey(id), ${FIELDS.map((name) => `'${name}'`).join(", ")})
  for i = 1, ${FIELDS.length} do values[i] = '=' .. text(values[i]) end
  return values
end
local function move(id, from, to, score)
  if from ~= '' then redis.call('ZREM', P .. 'state:' .. from, id) end
  redis.call('ZADD', P .. 'state:' .. to, str(score), id)
end
local function forget()
  redis.call('ZREMRANGEBYSCORE', P .. 'state:completed', '-inf', str(now))
  redis.call('ZREMRANGEBYSCORE', P .. 'state:dead', '-inf', str(now))
end
`;

const INSERT = `${COMMON}
local id, name, payload, metadata, key = ARGV[1], ARGV[2], ARGV[3], ARGV[4], ARGV[5]
local delay = tonumber(ARGV[6])
if key ~= '' then
  local existing = text(redis.call('GET', idemKey(name, key)))
  if existing ~= '' and redis.call('EXISTS', jobKey(existing)) == 1 then return {0, read(existing)} end
  redis.call('SET', idemKey(name, key), id)
end
redis.call('HSET', jobKey(id), 'id', id, 'name', name, 'state', 'queued', 'payload', payload,
  'metadata', metadata, 'key', key, 'attempts', '0', 'errors', '[]', 'checkpoints', '{}',
  'createdAt', str(now), 'updatedAt', str(now), 'availableAt', str(now + delay))
redis.call('ZADD', P .. 'due:' .. name, str(now + delay), id)
move(id, '', 'queued', now)
return {1, read(id)}
`;

const CLAIM = `${COMMON}
local token, lease, limit = ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3])
local due = {}
for i = 4, #ARGV do
  local found = redis.call('ZRANGEBYSCORE', P .. 'due:' .. ARGV[i], '-inf', str(now),
    'WITHSCORES', 'LIMIT', 0, limit)
  for j = 1, #found, 2 do
    due[#due + 1] = {id = found[j], at = tonumber(found[j + 1]), name = ARGV[i]}
  end
end
table.sort(due, function(a, b)
  if a.at == b.at then return a.id < b.id end
  return a.at < b.at
end)
local claimed = {}
for i = 1, math.min(#due, limit) do
  local id, name = due[i].id, due[i].name
  if redis.call('EXISTS', jobKey(id)) == 0 then
    redis.call('ZREM', P .. 'due:' .. name, id)
    redis.call('ZREM', P .. 'state:queued', id)
    redis.call('ZREM', P .. 'state:running', id)
  else
    move(id, field(id, 'state'), 'running', now)
    redis.call('HINCRBY', jobKey(id), 'attempts', 1)
    redis.call('HSET', jobKey(id), 'state', 'running', 'token', token,
      'updatedAt', str(now), 'availableAt', str(now + lease))
    redis.call('ZADD', P .. 'due:' .. name, str(now + lease), id)
    claimed[#claimed + 1] = read(id)
  end
end
return claimed
`;

const UPDATE = `${COMMON}
local id, token, state = ARGV[1], ARGV[2], ARGV[3]
local delay, retention = tonumber(ARGV[4]), tonumber(ARGV[5])
if field(id, 'state') ~= 'running' or field(id, 'token') ~= token then return 0 end
local name, key = field(id, 'name'), field(id, 'key')
redis.call('HSET', jobKey(id), 'state', state, 'updatedAt', str(now))
if ARGV[6] ~= '' then redis.call('HSET', jobKey(id), 'attempts', ARGV[6]) end
if ARGV[7] ~= '' then redis.call('HSET', jobKey(id), 'errors', ARGV[7]) end
if ARGV[8] ~= '' then redis.call('HSET', jobKey(id), 'checkpoints', ARGV[8]) end
if delay then redis.call('HSET', jobKey(id), 'availableAt', str(now + delay)) end
if state == 'running' or state == 'queued' then
  redis.call('ZADD', P .. 'due:' .. name, field(id, 'availableAt'), id)
else
  redis.call('ZREM', P .. 'due:' .. name, id)
end
if state ~= 'running' then redis.call('HDEL', jobKey(id), 'token') end
local score = now
if retention then
  score = now + retention
  redis.call('HSET', jobKey(id), 'expiresAt', str(score))
  local ttl = str(math.max(1, retention))
  redis.call('PEXPIRE', jobKey(id), ttl)
  if key ~= '' then redis.call('PEXPIRE', idemKey(name, key), ttl) end
end
move(id, 'running', state, score)
return 1
`;

const GET = `${COMMON}
if redis.call('EXISTS', jobKey(ARGV[1])) == 0 then return {} end
return {read(ARGV[1])}
`;

const LIST = `${COMMON}
forget()
local source, name = P .. 'state:' .. ARGV[1], ARGV[2]
local limit, skip = tonumber(ARGV[3]), tonumber(ARGV[4])
local jobs, start = {}, 0
while #jobs < limit do
  local ids = redis.call('ZREVRANGE', source, start, start + 99)
  if #ids == 0 then break end
  for i = 1, #ids do
    if #jobs < limit and redis.call('EXISTS', jobKey(ids[i])) == 1
      and (name == '' or field(ids[i], 'name') == name) then
      if skip > 0 then skip = skip - 1 else jobs[#jobs + 1] = read(ids[i]) end
    end
  end
  start = start + 100
end
return jobs
`;

const COUNT = `${COMMON}
forget()
return {redis.call('ZCARD', P .. 'state:queued'), redis.call('ZCARD', P .. 'state:running'),
  redis.call('ZCARD', P .. 'state:completed'), redis.call('ZCARD', P .. 'state:dead')}
`;

const RETRY = `${COMMON}
local id = ARGV[1]
if field(id, 'state') ~= 'dead' then return 0 end
local name, key = field(id, 'name'), field(id, 'key')
redis.call('PERSIST', jobKey(id))
if key ~= '' then redis.call('SET', idemKey(name, key), id) end
redis.call('HDEL', jobKey(id), 'expiresAt')
redis.call('HSET', jobKey(id), 'state', 'queued', 'attempts', '0',
  'updatedAt', str(now), 'availableAt', str(now))
redis.call('ZADD', P .. 'due:' .. name, str(now), id)
move(id, 'dead', 'queued', now)
return 1
`;

const REMOVE = `${COMMON}
local id = ARGV[1]
local state = field(id, 'state')
if state == '' then return 0 end
if state == 'running' and tonumber(field(id, 'availableAt')) > now then return 0 end
local name, key = field(id, 'name'), field(id, 'key')
if key ~= '' then redis.call('DEL', idemKey(name, key)) end
redis.call('ZREM', P .. 'due:' .. name, id)
redis.call('ZREM', P .. 'state:' .. state, id)
redis.call('DEL', jobKey(id))
return 1
`;

const PURGE = `${COMMON}
forget()
return 1
`;

function toRecord(reply: unknown): JobRecord {
  const values = (reply as unknown[]).map((value) => String(value).slice(1));
  const raw = Object.fromEntries(FIELDS.map((name, i) => [name, values[i] ?? ""])) as Record<
    (typeof FIELDS)[number],
    string
  >;
  return {
    id: raw.id,
    name: raw.name,
    state: raw.state as JobState,
    payload: JSON.parse(raw.payload),
    metadata: JSON.parse(raw.metadata) as Record<string, unknown>,
    ...(raw.key ? { idempotencyKey: raw.key } : {}),
    attempts: Number(raw.attempts),
    errors: JSON.parse(raw.errors) as JobFailure[],
    checkpoints: JSON.parse(raw.checkpoints) as Record<string, unknown>,
    createdAt: Number(raw.createdAt),
    updatedAt: Number(raw.updatedAt),
    availableAt: Number(raw.availableAt),
    ...(raw.expiresAt ? { expiresAt: Number(raw.expiresAt) } : {}),
  };
}

/** Redis expects whole milliseconds. */
const ms = (value: number | undefined) => (value === undefined ? "" : String(Math.ceil(value)));

/**
 * Keeps jobs in Redis 5 or later. Configure Redis with persistence and
 * `maxmemory-policy noeviction`, otherwise it can lose jobs.
 */
export class RedisJobStore implements JobStore {
  private readonly client: RedisScriptClient;
  private readonly prefix: string;

  constructor(options: RedisJobStoreOptions) {
    this.client = options.client;
    this.prefix = `{${options.prefix ?? "nss:jobs"}}:`;
  }

  private run(script: string, ...args: string[]): Promise<unknown> {
    return this.client.eval(script, [this.prefix], args);
  }

  async insert(job: NewJob): Promise<{ job: JobRecord; created: boolean }> {
    const [created, record] = (await this.run(
      INSERT,
      job.id,
      job.name,
      JSON.stringify(job.payload),
      JSON.stringify(job.metadata),
      job.idempotencyKey ?? "",
      ms(job.delayMs),
    )) as [unknown, unknown];
    return { job: toRecord(record), created: Number(created) === 1 };
  }

  async claim(
    names: string[],
    limit: number,
    leaseMs: number,
    token: string,
  ): Promise<JobRecord[]> {
    const reply = await this.run(CLAIM, token, ms(leaseMs), String(limit), ...names);
    return (reply as unknown[]).map(toRecord);
  }

  async update(id: string, token: string, update: JobUpdate): Promise<boolean> {
    const optional = (value: unknown) => (value === undefined ? "" : JSON.stringify(value));
    const reply = await this.run(
      UPDATE,
      id,
      token,
      update.state,
      ms(update.delayMs),
      ms(update.retentionMs),
      optional(update.attempts),
      optional(update.errors),
      optional(update.checkpoints),
    );
    return Number(reply) === 1;
  }

  async get(id: string): Promise<JobRecord | undefined> {
    const [reply] = (await this.run(GET, id)) as unknown[];
    return reply === undefined ? undefined : toRecord(reply);
  }

  async list({ state, name, limit = 50, offset = 0 }: ListOptions): Promise<JobRecord[]> {
    const reply = await this.run(LIST, state, name ?? "", String(limit), String(offset));
    return (reply as unknown[]).map(toRecord);
  }

  async count(): Promise<Record<JobState, number>> {
    const [queued, running, completed, dead] = ((await this.run(COUNT)) as unknown[]).map(Number);
    return { queued: queued!, running: running!, completed: completed!, dead: dead! };
  }

  async retry(id: string): Promise<boolean> {
    return Number(await this.run(RETRY, id)) === 1;
  }

  async remove(id: string): Promise<boolean> {
    return Number(await this.run(REMOVE, id)) === 1;
  }

  async purge(): Promise<void> {
    await this.run(PURGE);
  }
}
