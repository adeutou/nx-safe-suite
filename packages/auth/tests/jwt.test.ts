import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, exportSPKI, generateKeyPair, SignJWT, UnsecuredJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AuthProviderError, createAuth } from "../src/index";
import { jwt } from "../src/jwt";
import type { JwtOptions } from "../src/jwt";

const issuer = "https://issuer.test/";
const audience = "https://api.test";
const claims = { sub: "1", iss: issuer, aud: audience };

let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwksUrl: string;
let status = 200;
const server = createServer(async (_req, res) => {
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  res
    .writeHead(status, { "content-type": "application/json" })
    .end(JSON.stringify({ keys: [jwk] }));
});

beforeAll(async () => {
  keys = await generateKeyPair("RS256", { extractable: true });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  jwksUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks`;
});
afterAll(() => server.close());

const sign = (payload: Record<string, unknown> = {}, expires: string | null = "5m") => {
  const token = new SignJWT({ ...claims, ...payload }).setProtectedHeader({
    alg: "RS256",
    kid: "k1",
  });
  return (expires ? token.setExpirationTime(expires) : token).sign(keys.privateKey);
};
const bearer = (token: string) => new Headers({ authorization: `Bearer ${token}` });

function setup(options: Partial<JwtOptions> = {}) {
  const onRejected = vi.fn();
  const provider = jwt({ issuer, audience, jwksUrl, onRejected, ...options } as JwtOptions);
  return { ...createAuth({ provider }), onRejected };
}

describe("jwt", () => {
  it("reads a valid token", async () => {
    const token = await sign({
      email: "a@b.c",
      email_verified: true,
      roles: ["admin"],
      permissions: ["posts:read"],
      org_id: "o1",
      sid: "s1",
      act: { sub: "staff" },
    });
    expect(await setup().getSession(bearer(token))).toMatchObject({
      provider: "jwt",
      sessionId: "s1",
      expiresAt: expect.any(Date),
      raw: { iss: issuer },
      user: {
        id: "1",
        email: "a@b.c",
        emailVerified: true,
        roles: ["admin"],
        permissions: ["posts:read"],
        organizationId: "o1",
        impersonatedBy: "staff",
      },
    });
  });

  it("refuses the other tokens, and tells the developer why", async () => {
    const other = await generateKeyPair("RS256");
    const header = { alg: "RS256", kid: "k1" };
    // The classic attack: the public key used as an HS256 secret.
    const pem = new TextEncoder().encode(await exportSPKI(keys.publicKey));
    const tokens = {
      expired: await sign({}, "-1m"),
      eternal: await sign({}, null),
      audience: await sign({ aud: "https://other.test" }),
      issuer: await sign({ iss: "https://other.test/" }),
      anonymous: await sign({ sub: undefined }),
      forged: await new SignJWT(claims)
        .setProtectedHeader(header)
        .setExpirationTime("5m")
        .sign(other.privateKey),
      unknownKey: await new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: "k2" })
        .setExpirationTime("5m")
        .sign(other.privateKey),
      confused: await new SignJWT(claims)
        .setProtectedHeader({ alg: "HS256", kid: "k1" })
        .setExpirationTime("5m")
        .sign(pem),
      unsigned: new UnsecuredJWT(claims).setExpirationTime("5m").encode(),
      opaque: "abc",
      garbage: "a.b.c",
    };
    for (const [name, token] of Object.entries(tokens)) {
      const { getUser, onRejected } = setup();
      expect(await getUser(bearer(token)), name).toBeNull();
      expect(onRejected, name).toHaveBeenCalledTimes(1);
    }
  });

  it("ignores requests without a token", async () => {
    const { getUser, onRejected } = setup();
    for (const value of ["", "Basic abc", "Bearer", "Bearer a b"]) {
      expect(await getUser(new Headers({ authorization: value }))).toBeNull();
    }
    expect(onRejected).not.toHaveBeenCalled();
    const lower = new Headers({ authorization: `bearer ${await sign()}` });
    expect(await getUser(lower)).toMatchObject({ id: "1", roles: [] });
  });

  it("does not take missing keys for a bad token", async () => {
    const token = await sign();
    status = 500;
    await expect(setup().getUser(bearer(token))).rejects.toThrow(AuthProviderError);
    status = 200;
    const down = setup({ jwksUrl: "http://127.0.0.1:1/jwks" });
    await expect(down.getUser(bearer(token))).rejects.toThrow(AuthProviderError);
  });

  it("accepts a shared secret, and other places for the token", async () => {
    const secret = "0123456789abcdef0123456789abcdef";
    const options = { jwksUrl: undefined, secret } as Partial<JwtOptions>;
    const token = await new SignJWT(claims)
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode(secret));
    expect(await setup(options).getUser(bearer(token))).toMatchObject({ id: "1" });
    expect(await setup(options).getUser(bearer(await sign()))).toBeNull();
    const custom = setup({ ...options, token: (headers) => headers.get("x-token") });
    expect(await custom.getUser(new Headers({ "x-token": token }))).toMatchObject({ id: "1" });
  });

  it("never skips a check because of an empty setting", async () => {
    const empty = [{ issuer: "" }, { audience: "" }, { audience: [] }, { issuer: undefined }];
    for (const options of empty) {
      expect(() => setup(options as Partial<JwtOptions>)).toThrow(/is empty/);
    }
    for (const secret of [undefined, "", "short"]) {
      const { getUser } = setup({ jwksUrl: undefined, secret } as Partial<JwtOptions>);
      await expect(getUser(bearer(await sign()))).rejects.toThrow(/32 characters/);
    }
  });
});
