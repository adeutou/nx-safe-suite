import { createHmac } from "node:crypto";
import { sign as octokitSign } from "@octokit/webhooks-methods";
import { Webhook } from "standardwebhooks";
import Stripe from "stripe";
import { describe, expect, it } from "vitest";
import {
  generateSecret,
  github,
  hmac,
  shopify,
  signWebhook,
  standard,
  stripe,
  WebhookVerificationError,
} from "../src/index";
import type { WebhookVerifier } from "../src/index";

const secret = generateSecret();
const body = JSON.stringify({ id: "evt_1", type: "order.paid", data: { text: "é ✓" } });
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);

const verify = (verifier: WebhookVerifier, headers: Record<string, string>, text = body) =>
  verifier.verify({ headers: new Headers(headers), body: text });

async function reasonOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(WebhookVerificationError);
  return (error as WebhookVerificationError).reason;
}

describe("standard", () => {
  it("accepts what the official library signs, and the reverse", async () => {
    const official = new Webhook(secret);
    const now = new Date();
    const headers = {
      "webhook-id": "msg_1",
      "webhook-timestamp": String(Math.floor(now.getTime() / 1000)),
      "webhook-signature": official.sign("msg_1", now, body),
    };
    expect(await verify(standard({ secret }), headers)).toMatchObject({
      id: "msg_1",
      key: "msg_1",
      type: "order.paid",
      payload: { data: { text: "é ✓" } },
    });
    expect(await signWebhook({ secret, id: "msg_1", timestamp: now, body })).toEqual(headers);
    expect(official.verify(body, headers)).toEqual(JSON.parse(body));
  });

  it("accepts the headers of Svix", async () => {
    const signed = await signWebhook({ secret, id: "msg_1", body });
    const headers = Object.fromEntries(
      Object.entries(signed).map(([name, value]) => [name.replace("webhook", "svix"), value]),
    );
    expect(await verify(standard({ secret }), headers)).toMatchObject({ id: "msg_1" });
  });

  it("refuses any change to what is signed", async () => {
    const headers = await signWebhook({ secret, id: "msg_1", body });
    const verifier = standard({ secret });
    const timestamp = String(Number(headers["webhook-timestamp"]) + 1);
    for (const [changed, text] of [
      [headers, body.replace("1", "2")],
      [headers, `${body} `],
      [{ ...headers, "webhook-id": "msg_2" }, body],
      [{ ...headers, "webhook-timestamp": timestamp }, body],
      [{ ...headers, "webhook-signature": "v1,AAAA" }, body],
      [{ ...headers, "webhook-signature": "v1," }, body],
      [{ ...headers, "webhook-signature": "nonsense" }, body],
      [{ ...headers, "webhook-signature": headers["webhook-signature"].replace("v1", "v2") }, body],
    ] as const) {
      expect(await reasonOf(verify(verifier, changed, text))).toBe("invalid_signature");
    }
    for (const name of Object.keys(headers)) {
      const { [name as "webhook-id"]: _, ...rest } = headers;
      expect(await reasonOf(verify(verifier, rest))).toBe("missing_signature");
    }
  });

  it("refuses old and future requests", async () => {
    const at = async (seconds: number, tolerance?: string) =>
      verify(
        standard({ secret, ...(tolerance ? { tolerance } : {}) }),
        await signWebhook({ secret, id: "1", body, timestamp: ago(seconds) }),
      );
    await expect(at(280)).resolves.toBeDefined();
    await expect(at(-280)).resolves.toBeDefined();
    expect(await reasonOf(at(310))).toBe("expired");
    expect(await reasonOf(at(-310))).toBe("expired");
    expect(await reasonOf(at(60, "30s"))).toBe("expired");
    expect(() => standard({ secret, tolerance: 0 })).toThrow(/tolerance/);
  });

  it("accepts several secrets on both sides during a rotation", async () => {
    const next = generateSecret();
    const both = await signWebhook({ secret: [next, secret], id: "1", body });
    const old = await signWebhook({ secret, id: "1", body });
    await expect(verify(standard({ secret }), both)).resolves.toBeDefined();
    await expect(verify(standard({ secret: next }), both)).resolves.toBeDefined();
    await expect(verify(standard({ secret: [next, secret] }), old)).resolves.toBeDefined();
    await expect(verify(standard({ secret: [secret, undefined] }), old)).resolves.toBeDefined();
    expect(await reasonOf(verify(standard({ secret: next }), old))).toBe("invalid_signature");
  });

  it("never works with an empty or weak secret", async () => {
    const headers = await signWebhook({ secret, id: "1", body });
    for (const bad of [undefined, "", " ", [], [undefined], ["", undefined]]) {
      await expect(verify(standard({ secret: bad }), headers)).rejects.toThrow(/secret is empty/);
    }
    for (const bad of ["whsec_", "whsec_c2hvcnQ=", "not base64!"]) {
      await expect(verify(standard({ secret: bad }), headers)).rejects.toThrow(/16 bytes/);
    }
    await expect(signWebhook({ secret: "", id: "1", body })).rejects.toThrow(/empty/);
  });

  it("refuses signed bodies it cannot use", async () => {
    for (const text of ["", "[]", "null", "{}", '{"type":1}', "a=b"]) {
      const headers = await signWebhook({ secret, id: "1", body: text });
      expect(await reasonOf(verify(standard({ secret }), headers, text))).toBe("invalid_body");
    }
  });

  it("refuses IDs that would make the signature ambiguous", async () => {
    for (const id of ["", "a.b", "a b", "é", "a\nb"]) {
      await expect(signWebhook({ secret, id, body })).rejects.toThrow(/id must/);
    }
  });
});

describe("stripe", () => {
  const key = "whsec_test";
  const header = (options: object = {}) => ({
    "stripe-signature": Stripe.webhooks.generateTestHeaderString({
      payload: body,
      secret: key,
      ...options,
    }),
  });

  it("accepts what the official library signs", async () => {
    expect(await verify(stripe({ secret: key }), header())).toMatchObject({
      id: "evt_1",
      key: "evt_1",
      type: "order.paid",
      timestamp: expect.any(Date),
    });
  });

  it("accepts one good signature among several", async () => {
    const [t, v1] = header()["stripe-signature"].split(",");
    const value = `${t},v1=${"0".repeat(64)},${v1},v0=abc`;
    await expect(
      verify(stripe({ secret: key }), { "stripe-signature": value }),
    ).resolves.toBeDefined();
  });

  it("refuses the rest", async () => {
    const verifier = stripe({ secret: key });
    const old = header({ timestamp: Math.floor(ago(400).getTime() / 1000) });
    const [t, v1] = header()["stripe-signature"].split(",");
    expect(await reasonOf(verify(verifier, old))).toBe("expired");
    expect(await reasonOf(verify(verifier, header(), `${body} `))).toBe("invalid_signature");
    expect(await reasonOf(verify(verifier, header({ secret: "x" })))).toBe("invalid_signature");
    expect(await reasonOf(verify(verifier, {}))).toBe("missing_signature");
    for (const value of [t!, v1!, `${t},${v1!.replace("v1", "v0")}`, "x", "t=1,t=2,v1=zz"]) {
      expect(await reasonOf(verify(verifier, { "stripe-signature": value }))).toBe(
        "invalid_signature",
      );
    }
  });
});

describe("github", () => {
  it("accepts what the official library signs, and does not trust the delivery ID", async () => {
    const verifier = github({ secret: "s" });
    const headers = {
      "x-hub-signature-256": await octokitSign("s", body),
      "x-github-event": "push",
    };
    const first = await verify(verifier, { ...headers, "x-github-delivery": "1" });
    const replay = await verify(verifier, { ...headers, "x-github-delivery": "2" });
    expect(first).toMatchObject({ id: "1", type: "push" });
    expect(replay.key).toBe(first.key);
    expect(await reasonOf(verify(verifier, headers, `${body} `))).toBe("invalid_signature");
    const sha1 = { ...headers, "x-hub-signature-256": `sha1=${"0".repeat(40)}` };
    expect(await reasonOf(verify(verifier, sha1))).toBe("invalid_signature");
  });

  it("matches the example of the GitHub documentation", async () => {
    // The body is not JSON: getting that far means that the signature is right.
    const headers = {
      "x-hub-signature-256":
        "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
    };
    const verifier = github({ secret: "It's a Secret to Everybody" });
    expect(await reasonOf(verify(verifier, headers, "Hello, World!"))).toBe("invalid_body");
  });
});

describe("shopify", () => {
  it("recognises events by topic and body", async () => {
    const signature = createHmac("sha256", "s").update(body).digest("base64");
    const headers = { "x-shopify-hmac-sha256": signature, "x-shopify-webhook-id": "w1" };
    const verifier = shopify({ secret: "s" });
    const created = await verify(verifier, { ...headers, "x-shopify-topic": "orders/create" });
    const paid = await verify(verifier, { ...headers, "x-shopify-topic": "orders/paid" });
    expect(created).toMatchObject({ id: "w1", type: "orders/create" });
    expect(created.key).not.toBe(paid.key);
    expect(await reasonOf(verify(verifier, headers))).toBe("invalid_body");
    expect(await reasonOf(verify(shopify({ secret: "x" }), headers))).toBe("invalid_signature");
  });
});

describe("hmac", () => {
  it("can verify Slack", async () => {
    // Example of the Slack documentation, whose body is a form: only the time is refused.
    const slack = (tolerance: string) =>
      hmac({
        secret: "8f742231b10e8888abcd99yyyzzz85a5",
        header: "x-slack-signature",
        prefix: "v0=",
        timestampHeader: "x-slack-request-timestamp",
        message: ({ timestamp, body: text }) => `v0:${timestamp}:${text}`,
        id: (payload) => payload.event_id,
        tolerance,
      });
    const form =
      "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c";
    const headers = {
      "x-slack-signature": "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503",
      "x-slack-request-timestamp": "1531420618",
    };
    expect(await reasonOf(verify(slack("5m"), headers, form))).toBe("expired");
    expect(await reasonOf(verify(slack("36500d"), headers, form))).toBe("invalid_body");
    expect(await reasonOf(verify(slack("36500d"), headers, `${form}&`))).toBe("invalid_signature");
  });

  it("supports other hashes, encodings and types", async () => {
    const verifier = hmac({
      secret: "s",
      header: "x-signature",
      encoding: "base64",
      hash: "SHA-512",
      type: (payload, headers) => `${headers.get("x-topic")}.${payload.data.text.length}`,
    });
    const headers = {
      "x-signature": createHmac("sha512", "s").update(body).digest("base64url"),
      "x-topic": "a",
    };
    const event = await verify(verifier, headers);
    expect(event).toMatchObject({ type: "a.3", key: expect.stringMatching(/^[\da-f]{64}$/) });
    expect(event).not.toHaveProperty("timestamp");
  });

  it("refuses events without the expected type or ID", async () => {
    const headers = { sig: createHmac("sha256", "s").update(body).digest("hex") };
    const options = { secret: "s", header: "sig" };
    for (const extra of [
      { id: (payload: any) => payload.missing.id },
      { id: (payload: any) => payload.data },
      { type: () => "" },
    ]) {
      expect(await reasonOf(verify(hmac({ ...options, ...extra }), headers))).toBe("invalid_body");
    }
    const byId = hmac({ ...options, id: () => 12 as never });
    expect((await verify(byId, headers)).id).toBe("12");
  });
});
