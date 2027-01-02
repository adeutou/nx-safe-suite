// Builds and runs tests/next-app with the packed packages and the given versions of
// Next.js, React and Zod. Run after `pnpm build`:
//   node scripts/check-next.mjs --next 16 --react 19 --zod 4
import assert from "node:assert/strict";
import { exec, spawn } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";

const { values } = parseArgs({
  options: {
    next: { type: "string", default: "latest" },
    react: { type: "string", default: "19" },
    zod: { type: "string", default: "4" },
    typescript: { type: "string", default: "5" },
  },
});
const label = `Next.js ${values.next}, React ${values.react}, Zod ${values.zod}, Node.js ${process.version}`;

const root = resolve(import.meta.dirname, "..");
const work = mkdtempSync(join(tmpdir(), "nx-safe-suite-next-"));
const JWT_SECRET = randomBytes(32).toString("hex");
const WEBHOOK_KEY = randomBytes(24);
const env = {
  ...process.env,
  JWT_SECRET,
  WEBHOOK_SECRET: `whsec_${WEBHOOK_KEY.toString("base64")}`,
  NEXT_TELEMETRY_DISABLED: "1",
};

async function run(command, cwd) {
  try {
    return (await promisify(exec)(command, { cwd, env, maxBuffer: 1 << 26 })).stdout;
  } catch (error) {
    throw new Error(`${command}\n${error.stdout}${error.stderr}`, { cause: error });
  }
}

async function install(app) {
  const packages = readdirSync(join(root, "packages"));
  for (const directory of packages) {
    await run(`pnpm pack --pack-destination "${work}"`, join(root, "packages", directory));
  }
  const tarballs = readdirSync(work).filter((file) => file.endsWith(".tgz"));
  const dependencies = Object.fromEntries(
    packages.map((directory) => {
      const file = tarballs.find((name) => name.startsWith(`nx-safe-suite-${directory}-`));
      return [`@nx-safe-suite/${directory}`, `file:${join(work, file).replaceAll("\\", "/")}`];
    }),
  );
  const manifest = {
    name: "compat",
    private: true,
    dependencies: {
      ...dependencies,
      "@opentelemetry/api": "^1.9.0",
      jose: "^6.0.0",
      next: values.next,
      react: values.react,
      "react-dom": values.react,
      zod: values.zod,
    },
    devDependencies: {
      "@types/node": "^20.0.0",
      "@types/react": values.react,
      "@types/react-dom": values.react,
      typescript: values.typescript,
    },
  };
  writeFileSync(join(app, "package.json"), JSON.stringify(manifest, null, 2));
  await run("npm install --no-audit --no-fund --loglevel=error", app);
}

async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

const base64url = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

function token(claims, secret = JWT_SECRET) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { iss: "https://issuer.test/", aud: "compat", iat: now, exp: now + 600 };
  const unsigned = `${base64url({ alg: "HS256", typ: "JWT" })}.${base64url({ ...payload, ...claims })}`;
  return `${unsigned}.${createHmac("sha256", secret).update(unsigned).digest("base64url")}`;
}

async function check(url) {
  const admin = { authorization: `Bearer ${token({ sub: "u1", roles: ["admin"] })}` };
  const reader = { authorization: `Bearer ${token({ sub: "u2", roles: ["reader"] })}` };
  const forged = {
    authorization: `Bearer ${token({ sub: "u1", roles: ["admin"] }, "x".repeat(32))}`,
  };
  const state = async () => (await fetch(`${url}/api/state`)).json();
  const call = (path, options) => fetch(url + path, options);
  const patch = (headers, body) =>
    call("/api/posts/1", {
      method: "PATCH",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  // Access control, errors, correlation and cache.
  for (const headers of [{}, forged]) {
    const refused = await call("/api/posts/1", { headers });
    assert.equal(refused.status, 401);
  }
  const correlationId = randomUUID();
  const first = await call("/api/posts/1", {
    headers: { ...reader, "x-correlation-id": correlationId },
  });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("x-correlation-id"), correlationId);
  assert.equal((await first.json()).data.title, "first");
  await call("/api/posts/1", { headers: reader });
  assert.equal((await state()).loads, 1, "the second read comes from the cache");
  const missing = await call("/api/posts/9", { headers: reader });
  assert.equal(missing.status, 404);
  assert.match(missing.headers.get("content-type"), /application\/problem\+json/);

  // Writes: permissions, validation, invalidation, audit trail and job.
  assert.equal((await patch(reader, { title: "no" })).status, 403);
  assert.equal((await patch(admin, { title: "" })).status, 422);
  assert.equal((await patch(admin, { title: "x".repeat(2 ** 20) })).status, 413);
  assert.equal((await patch(admin, { title: "second" })).status, 200);
  const updated = await call("/api/posts/1", { headers: reader });
  assert.equal((await updated.json()).data.title, "second");
  const after = await state();
  assert.deepEqual(after.mails, ["1"]);
  assert.equal(after.entries.length, 1);
  assert.equal(after.entries[0].actor.id, "u1");
  assert.ok(after.entries[0].correlationId);

  // Webhook: signature, then the same event again.
  const body = JSON.stringify({ type: "mail.sent", data: { to: "a" } });
  const id = randomUUID();
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", WEBHOOK_KEY)
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64");
  const send = (value, path = "/api/webhooks") =>
    call(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": id,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": `v1,${value}`,
      },
      body,
    });
  const wrong = randomBytes(32).toString("base64");
  assert.ok([400, 401].includes((await send(wrong)).status));
  for (let i = 0; i < 2; i++) assert.equal((await send(signature)).status, 200);
  assert.deepEqual((await state()).mails, ["1", "a"]);

  // Edge runtime.
  assert.equal((await call("/api/edge")).status, 401);
  assert.equal((await call("/api/edge", { headers: reader })).status, 403);
  assert.ok([400, 401].includes((await send(wrong, "/api/edge")).status));
  for (let i = 0; i < 2; i++) assert.equal((await send(signature, "/api/edge")).status, 200);
  const edge = await call("/api/edge", {
    headers: { ...admin, "x-correlation-id": correlationId },
  });
  assert.deepEqual((await edge.json()).data, {
    id: "u1",
    loads: 1,
    correlationId,
    intact: true,
    mails: ["a"],
  });

  // The JWT verification of route-guard, on both runtimes.
  for (const path of ["/api/jwt", "/api/edge/jwt"]) {
    assert.equal((await call(path, { headers: forged })).status, 401, path);
    assert.equal((await call(path, { headers: reader })).status, 403, path);
    assert.deepEqual(await (await call(path, { headers: admin })).json(), { id: "u1" }, path);
  }

  // Server Component and Server Action, as a browser without JavaScript.
  assert.match(await (await call("/")).text(), /user:none/);
  const page = await (
    await call("/", { headers: { cookie: `token=${token({ sub: "u3" })}` } })
  ).text();
  assert.match(page, /user:u3/);
  const action = /name="(\$ACTION_ID_[^"]+)"/.exec(page)?.[1];
  assert.ok(action, "the form has an action");
  const rename = (title, claims) => {
    const form = new FormData();
    form.set(action, "");
    form.set("id", "1");
    form.set("title", title);
    const cookie = `token=${token(claims)}`;
    return call("/", { method: "POST", headers: { cookie, origin: url }, body: form });
  };
  await rename("refused", { sub: "u2", roles: ["reader"] });
  assert.match(await (await call("/")).text(), /title:second/);
  await rename("third", { sub: "u1", roles: ["admin"] });
  assert.match(await (await call("/")).text(), /title:third/);
  const { entries } = await state();
  assert.equal(entries.at(-1).action, "post.rename");
  assert.equal(entries.at(-1).actor.id, "u1", "the actor comes from the context");
}

let server;
let output = "";
try {
  const app = join(work, "app");
  cpSync(join(root, "tests/next-app"), app, { recursive: true });
  await install(app);
  await run("npx --no-install next build", app);

  const port = await freePort();
  const bin = join(app, "node_modules/next/dist/bin/next");
  server = spawn(process.execPath, [bin, "start", "-p", String(port)], { cwd: app, env });
  server.stdout.on("data", (chunk) => (output += chunk));
  server.stderr.on("data", (chunk) => (output += chunk));
  const url = `http://localhost:${port}`;
  for (let i = 0; ; i++) {
    const ready = await fetch(`${url}/api/state`).then(
      (res) => res.ok,
      () => false,
    );
    if (ready) break;
    if (i === 60 || server.exitCode !== null) throw new Error("the app did not start");
    await new Promise((done) => setTimeout(done, 500));
  }
  await check(url);
  const { version } = JSON.parse(readFileSync(join(app, "node_modules/next/package.json"), "utf8"));
  console.log(`✓ ${label} (next@${version})`);
} catch (error) {
  process.exitCode = 1;
  console.error(`✗ ${label}\n${error.stack}\n${output.slice(-3000)}`);
} finally {
  if (server && server.exitCode === null) {
    server.kill();
    await new Promise((done) => server.once("exit", done));
  }
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
