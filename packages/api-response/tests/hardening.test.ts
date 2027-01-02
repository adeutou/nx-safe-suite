import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { z as z3 } from "zod3";
import {
  ApiError,
  buildCursorPage,
  buildPaginationLinks,
  created,
  defineErrors,
  encodeCursor,
  error,
  forRequest,
  getCorrelationId,
  internalServerError,
  isApiError,
  isProblemDetails,
  methodNotAllowed,
  noContent,
  ok,
  parseCursorQuery,
  parseInput,
  parseJson,
  parseOffsetQuery,
  parseQuery,
  serviceUnavailable,
  toErrorResponse,
  unauthorized,
  withErrorHandling,
} from "../src/index";
import type {
  ApiErrorResponse,
  ApiSuccessResponse,
  CursorPaginatedResponse,
  OffsetPaginatedResponse,
} from "../src/index";

const problem = async (res: Response) => (await res.json()) as ApiErrorResponse;
const request = (path = "/api/users", init?: RequestInit) =>
  new Request(`http://localhost${path}`, init);
const post = (body: string, type = "application/json") =>
  request("/api/users", { method: "POST", body, headers: { "content-type": type } });
const caught = async (run: () => unknown): Promise<ApiError> => {
  try {
    await run();
  } catch (thrown) {
    return thrown as ApiError;
  }
  throw new Error("expected an error");
};

afterEach(() => vi.restoreAllMocks());

describe("RFC 9457", () => {
  it("uses the standard phrase of every status", async () => {
    expect((await problem(error(422))).title).toBe("Unprocessable Content");
    expect((await problem(error(503))).title).toBe("Service Unavailable");
    expect((await problem(error(499))).title).toBe("Error");
  });

  it("refuses statuses that are not errors", () => {
    for (const status of [200, 302, 399, 600, 404.5, NaN]) {
      expect(() => error(status)).toThrow(RangeError);
    }
  });

  it("puts extensions at the top level without replacing standard members", async () => {
    const body = await problem(
      error(403, {
        type: "https://example.com/out-of-credit",
        title: "Not enough credit",
        extensions: { balance: 30, status: 200, type: "x", correlationId: "x" },
      }),
    );
    expect(body).toEqual({
      type: "https://example.com/out-of-credit",
      title: "Not enough credit",
      status: 403,
      balance: 30,
    });
  });

  it("recognises problem bodies", async () => {
    expect(isProblemDetails(await error(404).json())).toBe(true);
    for (const value of [null, "x", {}, { type: "a", title: "b", status: "404" }]) {
      expect(isProblemDetails(value)).toBe(false);
    }
  });
});

describe("headers", () => {
  it("replaces defaults whatever the case", () => {
    const headers = { "content-type": "application/vnd.api+json" };
    expect(ok({}, { headers }).headers.get("content-type")).toBe("application/vnd.api+json");
    expect(
      unauthorized({ headers: { "www-authenticate": "Basic" } }).headers.get("www-authenticate"),
    ).toBe("Basic");
  });

  it("accepts Headers and tuples, and keeps every Set-Cookie", () => {
    const list: Array<[string, string]> = [
      ["Set-Cookie", "a=1"],
      ["Set-Cookie", "b=2"],
    ];
    for (const headers of [list, new Headers(list)]) {
      for (const res of [ok({}, { headers }), error(400, { headers }), noContent({ headers })]) {
        expect(res.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
      }
    }
  });

  it("formats Retry-After from seconds or a date", () => {
    const retryAfter = (value: number | Date) =>
      serviceUnavailable({ retryAfter: value }).headers.get("retry-after");
    expect(retryAfter(1.2)).toBe("2");
    expect(retryAfter(-5)).toBe("0");
    expect(retryAfter(new Date(0))).toBe("Thu, 01 Jan 1970 00:00:00 GMT");
    expect(retryAfter(NaN)).toBeNull();
    expect(retryAfter(new Date(NaN))).toBeNull();
  });

  it("sends the mandatory headers of 401 and 405", () => {
    expect(error(401).headers.get("www-authenticate")).toBe("Bearer");
    expect(methodNotAllowed(["GET", "POST"]).headers.get("allow")).toBe("GET, POST");
  });

  it("encodes URLs in Location and Link", () => {
    const res = created({}, { links: { self: "/u/日本 <x>\r\nA: b" }, linkHeader: true });
    const encoded = "/u/%E6%97%A5%E6%9C%AC%20%3Cx%3E%0D%0AA:%20b";
    expect(res.headers.get("location")).toBe(encoded);
    expect(res.headers.get("link")).toBe(`<${encoded}>; rel="self"`);
    expect(ok({}, { links: { self: "/" } }).headers.has("link")).toBe(false);
  });

  it("keeps `data` in the body when it is undefined", async () => {
    expect(await ok(undefined).json()).toHaveProperty("data", null);
  });

  it("keeps the default 500 detail when given undefined", async () => {
    expect((await problem(internalServerError({ detail: undefined }))).detail).toBeTruthy();
  });
});

describe("correlation ID", () => {
  it("is in the body and the header", async () => {
    const success = ok({}, { correlationId: "abc" });
    expect(success.headers.get("x-correlation-id")).toBe("abc");
    expect(((await success.json()) as ApiSuccessResponse<object>).meta.correlationId).toBe("abc");
    const failure = error(400, { correlationId: "abc" });
    expect(failure.headers.get("x-correlation-id")).toBe("abc");
    expect((await problem(failure)).correlationId).toBe("abc");
    expect(noContent({ correlationId: "abc" }).headers.get("x-correlation-id")).toBe("abc");
  });

  it("comes from the request, or is generated once per request", () => {
    const id = (headers: Record<string, string>) => getCorrelationId(request("/", { headers }));
    expect(id({ "x-correlation-id": "a", "x-request-id": "b" })).toBe("a");
    expect(id({ "x-request-id": "b" })).toBe("b");
    expect(id({ "x-correlation-id": "<script>", "x-request-id": "b" })).toBe("b");
    expect(id({ "x-correlation-id": "x".repeat(129) })).toMatch(/^[\da-f-]{36}$/);
    const req = request();
    expect(getCorrelationId(req)).toBe(getCorrelationId(req));
    expect(getCorrelationId(req)).not.toBe(getCorrelationId(request()));
  });

  it("forRequest fills in the ID and, for errors, the path without the query", async () => {
    const req = request("/api/users/1?token=secret");
    const api = forRequest(req);
    const body = await problem(api.notFound({ code: "USER_NOT_FOUND" }));
    expect(body).toMatchObject({
      instance: "/api/users/1",
      correlationId: getCorrelationId(req),
      code: "USER_NOT_FOUND",
    });
    expect(api.ok({}).headers.get("x-correlation-id")).toBe(getCorrelationId(req));
    expect((await problem(api.error(400, { instance: "/x" }))).instance).toBe("/x");
  });
});

describe("business errors", () => {
  const errors = defineErrors(
    {
      USER_NOT_FOUND: { status: 404, title: "User not found", detail: "No such user." },
      QUOTA_EXCEEDED: { status: 403, type: "https://other.example/quota" },
    },
    { typeBaseUri: "https://example.com/problems/" },
  );

  it("gives a code the same status, title and type everywhere", async () => {
    expect(await problem(errors.USER_NOT_FOUND().toResponse())).toEqual({
      type: "https://example.com/problems/user-not-found",
      title: "User not found",
      status: 404,
      detail: "No such user.",
      code: "USER_NOT_FOUND",
    });
    const quota = errors.QUOTA_EXCEEDED({ detail: "10 max.", extensions: { limit: 10 } });
    expect(await problem(quota.toResponse())).toMatchObject({
      type: "https://other.example/quota",
      detail: "10 max.",
      limit: 10,
    });
  });

  it("is recognised by code, never sends message or cause", async () => {
    const thrown = errors.USER_NOT_FOUND({ message: "row 42 of shard 3", cause: new Error("db") });
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown.message).toBe("row 42 of shard 3");
    expect(isApiError(thrown, "USER_NOT_FOUND")).toBe(true);
    expect(isApiError(thrown, "OTHER")).toBe(false);
    expect(isApiError(new Error("x"))).toBe(false);
    expect(await thrown.toResponse().text()).not.toMatch(/shard|db/);
  });

  it("rejects invalid statuses at definition", () => {
    expect(() => defineErrors({ A: { status: 200 } })).toThrow("A has the status 200");
    expect(() => new ApiError({ status: 0 })).toThrow(RangeError);
  });
});

describe.each([
  ["Zod 4", z as unknown as typeof z3],
  ["Zod 3", z3],
])("validation with %s", (_name, zod) => {
  const schema = zod.object({ email: zod.string().email(), age: zod.number().min(18) }).strict();

  it("lists every invalid field with a pointer", async () => {
    const thrown = await caught(() =>
      parseJson(post('{"email":"x","age":3,"a/b":1,"c~d":2}'), schema),
    );
    const res = thrown.toResponse();
    expect(res.status).toBe(422);
    const body = await problem(res);
    expect(body.code).toBe("VALIDATION_ERROR");
    expect(body.errors?.map((e) => e.pointer).sort()).toEqual([
      "/body/age",
      "/body/a~1b",
      "/body/c~0d",
      "/body/email",
    ]);
    expect(body.errors?.find((e) => e.pointer === "/body/age")?.code).toBe("too_small");
  });

  it("returns typed data", async () => {
    const data = await parseJson(post('{"email":"a@b.co","age":20}'), schema);
    expect(data.age + 1).toBe(21);
  });

  it("gives raw ZodErrors the same shape, unless disabled", async () => {
    const thrown = await caught(() => schema.parse({ email: "x", age: 20 }));
    const body = await problem(toErrorResponse(thrown));
    expect(body).toMatchObject({
      status: 422,
      code: "VALIDATION_ERROR",
      errors: [{ pointer: "/email" }],
    });
    expect(toErrorResponse(thrown, { zodErrors: { status: 400 } }).status).toBe(400);
    expect(toErrorResponse(thrown, { zodErrors: false }).status).toBe(500);
  });
});

describe("reading requests", () => {
  const schema = z.object({ a: z.number() });

  it("tells malformed JSON and wrong types apart from invalid data", async () => {
    expect(await caught(() => parseJson(post("{"), schema))).toMatchObject({
      status: 400,
      code: "MALFORMED_JSON",
    });
    expect((await caught(() => parseJson(post(""), schema))).status).toBe(400);
    expect((await caught(() => parseJson(post("{}", "text/plain"), schema))).status).toBe(415);
    expect((await caught(() => parseJson(post("{}", "application/jsonx"), schema))).status).toBe(
      415,
    );
    const type = "application/merge-patch+json; charset=utf-8";
    expect(await parseJson(post('{"a":1}', type), schema)).toEqual({ a: 1 });
  });

  it("does not blame the client when the body was already read", async () => {
    const req = post('{"a":1}');
    await req.text();
    expect(isApiError(await caught(() => parseJson(req, schema)))).toBe(false);
  });

  it("refuses large bodies, whether or not their size is announced", async () => {
    const text = JSON.stringify({ a: 1, pad: "é".repeat(1000) });
    const size = new TextEncoder().encode(text).length;
    const tooLarge = { status: 413, code: "CONTENT_TOO_LARGE" };
    const read = (req: Request, maxBodyBytes?: number) =>
      caught(() => parseJson(req, schema, { maxBodyBytes }));
    expect(await read(post(text), size - 1)).toMatchObject(tooLarge);
    expect(await parseJson(post(text), schema, { maxBodyBytes: size })).toEqual({ a: 1 });

    const announced = post('{"a":1}');
    announced.headers.set("content-length", "5000");
    expect(await read(announced, 1000)).toMatchObject(tooLarge);
    expect(await read(post(" ".repeat(1024 * 1024) + '{"a":1}'))).toMatchObject(tooLarge);
    expect(isApiError(await read(post(text), Number.NaN))).toBe(false);
  });

  it("caps the number of field errors", async () => {
    const thrown = await caught(() =>
      parseInput(
        z.array(z.number()),
        Array.from({ length: 5000 }, () => "x"),
      ),
    );
    expect(thrown.options.errors).toHaveLength(100);
  });

  it("reads repeated query parameters as arrays", async () => {
    const query = z.object({ tag: z.array(z.string()), n: z.coerce.number() });
    expect(await parseQuery(request("/?tag=a&tag=b&n=3"), query)).toEqual({
      tag: ["a", "b"],
      n: 3,
    });
    const thrown = await caught(() => parseQuery("/?tag=a&n=x", query));
    expect(thrown.options.errors?.map((e) => e.pointer)).toEqual(["/query/tag", "/query/n"]);
  });
});

describe("offset pagination", () => {
  it("reads and bounds the query", () => {
    expect(parseOffsetQuery("/x")).toEqual({ page: 1, limit: 20, skip: 0 });
    expect(parseOffsetQuery(request("/x?page=3&limit=1000"), { maxLimit: 50 })).toEqual({
      page: 3,
      limit: 50,
      skip: 100,
    });
    for (const query of [
      "page=0",
      "page=-1",
      "page=1.5",
      "limit=x",
      "limit=",
      "page=999999999999999",
    ]) {
      expect(() => parseOffsetQuery(`/x?${query}`)).toThrow(ApiError);
    }
  });

  it("builds relative links, keeping the other parameters", () => {
    const links = (page: number, total = 95) =>
      buildPaginationLinks(`http://evil.example/u?q=a%20b&page=${page}`, {
        kind: "offset",
        page,
        limit: 10,
        total,
      });
    expect(links(2)).toEqual({
      self: "/u?q=a%20b&page=2",
      first: "/u?q=a+b&page=1",
      prev: "/u?q=a+b&page=1",
      next: "/u?q=a+b&page=3",
      last: "/u?q=a+b&page=10",
    });
    expect(links(10)).not.toHaveProperty("next");
    expect(links(50).prev).toBe("/u?q=a+b&page=10");
    expect(Object.keys(links(1, 0))).toEqual(["self", "first"]);
  });
});

describe("cursor pagination", () => {
  const schema = z.object({ id: z.number() });
  const table = Array.from({ length: 7 }, (_, i) => ({ id: i + 1 }));

  async function fetchPage(cursor: string | null) {
    const params = new URLSearchParams({ limit: "3", ...(cursor ? { cursor } : {}) });
    const query = await parseCursorQuery(params, { schema });
    const forwards = query.direction === "next";
    const { key } = query;
    const rows = (forwards ? table : [...table].reverse())
      .filter((row) => !key || (forwards ? row.id > key.id : row.id < key.id))
      .slice(0, query.limit + 1);
    return buildCursorPage(rows, { query, getKey: ({ id }) => ({ id }) });
  }
  const ids = (page: { items: { id: number }[] }) => page.items.map((row) => row.id);

  it("walks forwards to the end, then back to the start", async () => {
    const one = await fetchPage(null);
    expect(ids(one)).toEqual([1, 2, 3]);
    expect(one.pagination).toMatchObject({
      prevCursor: null,
      hasNextPage: true,
      hasPrevPage: false,
    });
    const two = await fetchPage(one.pagination.nextCursor);
    const three = await fetchPage(two.pagination.nextCursor);
    expect([ids(two), ids(three)]).toEqual([[4, 5, 6], [7]]);
    expect(three.pagination).toMatchObject({ nextCursor: null, hasNextPage: false, limit: 3 });

    const back = await fetchPage(three.pagination.prevCursor);
    expect(ids(back)).toEqual([4, 5, 6]);
    expect(back.pagination).toMatchObject({ hasNextPage: true, hasPrevPage: true });
    const start = await fetchPage(back.pagination.prevCursor);
    expect(ids(start)).toEqual([1, 2, 3]);
    expect(start.pagination).toMatchObject({ prevCursor: null, hasNextPage: true });
  });

  it("round-trips any JSON key through a URL-safe cursor", async () => {
    const key = { name: "é日本😀??>>", at: "2026-01-01" };
    const cursor = encodeCursor(key);
    expect(cursor).toMatch(/^[\w-]+$/);
    const query = await parseCursorQuery(new URLSearchParams({ cursor }), {
      schema: z.object({ name: z.string(), at: z.coerce.date() }),
    });
    expect(query.key).toEqual({ name: key.name, at: new Date(key.at) });
  });

  it("rejects malformed and forged cursors", async () => {
    const forged = [
      "!!!",
      "abc",
      btoa("null"),
      btoa('["sideways",{"id":1}]'),
      encodeCursor({ id: { not: null } }),
      encodeCursor(null),
      encodeCursor({ id: 1 }) + "A".repeat(5000),
    ];
    for (const cursor of forged) {
      const thrown = await caught(() =>
        parseCursorQuery(new URLSearchParams({ cursor }), { schema }),
      );
      expect(thrown).toMatchObject({ status: 400, code: "INVALID_CURSOR" });
    }
  });

  it("types the metadata", async () => {
    const { items, pagination } = await fetchPage(null);
    const links = buildPaginationLinks("/posts?limit=3", pagination);
    const body = (await ok(items, { pagination, links }).json()) as CursorPaginatedResponse<{
      id: number;
    }>;
    const next: string | null = body.meta.pagination.nextCursor;
    expect(body.links?.next).toBe(`/posts?limit=3&cursor=${next}`);
    expect(body.meta.pagination.cursor).toBe(next);
    const offset = (await ok([], {
      pagination: { kind: "offset", page: 1, limit: 10, total: 5 },
    }).json()) as OffsetPaginatedResponse<never>;
    const pages: number = offset.meta.pagination.totalPages;
    expect(pages).toBe(1);
  });
});

describe("withErrorHandling", () => {
  it("hides unexpected errors from the client and reports them", async () => {
    const onError = vi.fn();
    const cause = new Error("postgres://user:pw@db");
    const req = request("/api/x?secret=1");
    const res = await withErrorHandling(
      () => {
        throw cause;
      },
      { onError },
    )(req);
    const text = await res.text();
    expect(res.status).toBe(500);
    expect(text).not.toMatch(/postgres|secret/);
    expect(JSON.parse(text)).toMatchObject({
      code: "INTERNAL_ERROR",
      instance: "/api/x",
      correlationId: getCorrelationId(req),
    });
    expect(onError.mock.calls).toEqual([
      [cause, { request: req, correlationId: getCorrelationId(req) }],
    ]);
  });

  it("logs by default, only for 5xx, and survives faulty callbacks", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fail = () => {
      throw new Error("callback");
    };
    const run = (thrown: unknown, options = {}) =>
      withErrorHandling(() => Promise.reject(thrown), options)(request());
    expect((await run(new ApiError({ status: 404 }))).status).toBe(404);
    expect(log).not.toHaveBeenCalled();
    expect((await run("text")).status).toBe(500);
    expect(log).toHaveBeenCalledOnce();
    expect((await run(new Error("x"), { mapError: fail, onError: fail })).status).toBe(500);
  });

  it("maps errors from other libraries", async () => {
    const mapError = (e: unknown) =>
      (e as { code?: string }).code === "P2002"
        ? new ApiError({ status: 409, code: "DUPLICATE" })
        : undefined;
    const run = withErrorHandling(
      () => {
        throw Object.assign(new Error("unique"), { code: "P2002" });
      },
      { mapError },
    );
    expect((await problem(await run(request()))).code).toBe("DUPLICATE");
  });

  it("lets Next.js control flow through", async () => {
    for (const digest of [
      "NEXT_REDIRECT;replace;/x;307;",
      "NEXT_HTTP_ERROR_FALLBACK;404",
      "DYNAMIC_SERVER_USAGE",
    ]) {
      const thrown = Object.assign(new Error("x"), { digest });
      const run = withErrorHandling(() => Promise.reject(thrown));
      await expect(run(request())).rejects.toBe(thrown);
    }
  });

  it("adds the correlation ID to any response, thrown or immutable ones included", async () => {
    const req = () => request("/", { headers: { "x-request-id": "r1" } });
    const redirect = await withErrorHandling(() => Response.redirect("http://localhost/x"))(req());
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("http://localhost/x");
    expect(redirect.headers.get("x-correlation-id")).toBe("r1");
    const thrown = await withErrorHandling(() => {
      throw new Response("no", { status: 418 });
    })(req());
    expect([thrown.status, thrown.headers.get("x-correlation-id")]).toEqual([418, "r1"]);
    const own = await withErrorHandling(() => ok({}, { correlationId: "own" }))(req());
    expect(own.headers.get("x-correlation-id")).toBe("own");
  });

  it("passes the other arguments", async () => {
    const run = withErrorHandling(
      async (_req: Request, { params }: { params: Promise<{ id: string }> }) =>
        ok(await parseInput(z.object({ id: z.coerce.number() }), await params, "params")),
    );
    const good = await run(request(), { params: Promise.resolve({ id: "4" }) });
    expect(((await good.json()) as ApiSuccessResponse<{ id: number }>).data.id).toBe(4);
    const bad = await run(request(), { params: Promise.resolve({ id: "x" }) });
    expect((await problem(bad)).errors?.[0]?.pointer).toBe("/params/id");
  });
});
