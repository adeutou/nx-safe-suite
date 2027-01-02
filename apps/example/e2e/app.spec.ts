import { randomUUID } from "node:crypto";
import { expect, type Page, test as base } from "@playwright/test";
import { signWebhook } from "@nx-safe-suite/webhooks";

/** Each test has its own address, and so its own rate limits. */
const newAddress = () => ({ "x-forwarded-for": `test-${randomUUID()}` });
const test = base.extend({
  // eslint-disable-next-line no-empty-pattern -- Playwright reads the pattern
  extraHTTPHeaders: async ({}, use) => use(newAddress()),
});

async function signIn(page: Page, name: string, password = "demo-password") {
  await page.goto("/login");
  await page.getByLabel("Email").fill(`${name}@example.com`);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

async function signedIn(page: Page, name: string) {
  await signIn(page, name);
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
}

const projects = (page: Page) => page.getByRole("list", { name: "Projects" });

async function create(page: Page, name: string) {
  await page.getByLabel("Name of the project").fill(name);
  await page.getByRole("button", { name: "Create" }).click();
}

async function idOf(page: Page, name: string): Promise<string> {
  const { data } = await (await page.request.get("/api/projects")).json();
  return data.find((project: { name: string }) => project.name === name).id;
}

test("visitors only see the sign-in page", async ({ page, request }) => {
  await page.goto("/");
  await expect(page).toHaveURL("/login");

  const response = await request.get("/api/projects");
  expect(response.status()).toBe(401);
  expect(response.headers()["content-type"]).toContain("application/problem+json");
});

test("passwords are checked, and cannot be guessed quickly", async ({ page }) => {
  for (let attempt = 1; attempt <= 10; attempt++) {
    await signIn(page, "alice", "wrong");
    await expect(page.getByText("Wrong email address or password.")).toBeVisible();
  }
  await signIn(page, "alice");
  await expect(page.getByText("Too many requests.")).toBeVisible();
});

test("a member creates a project, which the job announces and the audit log records", async ({
  page,
  browser,
}) => {
  await signedIn(page, "bob");
  await create(page, "Website");
  await expect(projects(page).getByText("Website")).toBeVisible();
  await expect(async () => {
    await page.reload();
    await expect(page.getByText("Bob created Website")).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: 10_000 });

  // Members have no access to the audit log.
  await expect(page.getByRole("link", { name: "Audit log" })).toHaveCount(0);
  expect((await page.goto("/audit"))?.status()).toBe(404);

  const admin = await browser.newPage({ extraHTTPHeaders: newAddress() });
  await signedIn(admin, "alice");
  await admin.getByRole("link", { name: "Audit log" }).click();
  await expect(admin.getByRole("row", { name: /bob.*project\.create/ })).toContainText("Website");
  await admin.close();
});

test("members only change their own projects, and cannot delete any", async ({ page }) => {
  await signedIn(page, "alice");
  await create(page, "Roadmap");
  await expect(projects(page).getByText("Roadmap")).toBeVisible();
  const roadmap = await idOf(page, "Roadmap");
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL("/login");

  await signedIn(page, "bob");
  await page.goto(`/projects/${roadmap}`);
  await expect(page.getByRole("heading", { name: "Roadmap" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Rename|Delete/ })).toHaveCount(0);
  const url = `/api/projects/${roadmap}`;
  expect((await page.request.patch(url, { data: { name: "Mine" } })).status()).toBe(403);
  expect((await page.request.delete(url)).status()).toBe(403);

  await page.goto("/");
  await projects(page).getByText("Website").click();
  await page.getByLabel("New name").fill("New website");
  await page.getByRole("button", { name: "Rename" }).click();
  await expect(page.getByRole("heading", { name: "New website" })).toBeVisible();
  await page.getByRole("link", { name: "Projects" }).click();
  await expect(projects(page).getByText("New website")).toBeVisible();
});

test("organizations do not see each other's projects", async ({ page }) => {
  await signedIn(page, "alice");
  const roadmap = await idOf(page, "Roadmap");

  // Alice belongs to both, with another role in the second.
  await page.getByLabel("Organization").selectOption("Globex");
  await page.getByRole("button", { name: "Switch" }).click();
  await expect(page.getByText("Alice (member)")).toBeVisible();
  await expect(page.getByText("No project yet.")).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL("/login");

  await signedIn(page, "carol");
  await expect(page.getByText("No project yet.")).toBeVisible();
  expect((await page.goto(`/projects/${roadmap}`))?.status()).toBe(404);
  const url = `/api/projects/${roadmap}`;
  expect((await page.request.get(url)).status()).toBe(404);
  expect((await page.request.patch(url, { data: { name: "Mine" } })).status()).toBe(404);
  expect((await page.request.delete(url)).status()).toBe(404);
});

test("the billing webhook raises the limit of the plan", async ({ page, request }) => {
  await signedIn(page, "carol");
  // At the same time, so that they compete for the three places.
  const responses = await Promise.all(
    [1, 2, 3, 4, 5].map((n) => page.request.post("/api/projects", { data: { name: `P${n}` } })),
  );
  expect(responses.map((response) => response.status()).sort()).toEqual([201, 201, 201, 403, 403]);

  await page.goto("/");
  await expect(page.getByText("Plan: free, 3 of 3 projects")).toBeVisible();
  await create(page, "Fourth");
  await expect(page.getByText("Your plan allows 3 projects.")).toBeVisible();

  const body = JSON.stringify({
    type: "subscription.updated",
    data: { organizationId: "globex", plan: "pro" },
  });
  const secret = process.env.BILLING_WEBHOOK_SECRET!;
  const headers = await signWebhook({ secret, id: randomUUID(), body });
  const send = (data: string) =>
    request.post("/api/webhooks/billing", {
      data: Buffer.from(data),
      headers: { ...headers, "content-type": "application/json" },
    });
  expect((await send(body.replace("globex", "acme"))).status()).toBe(401);
  expect((await send(body)).status()).toBe(200);
  expect((await send(body)).status()).toBe(200); // a repetition, ignored

  await page.reload();
  await expect(page.getByText("Plan: pro, 3 of 100 projects")).toBeVisible();
  await create(page, "Fourth");
  await expect(projects(page).getByText("Fourth")).toBeVisible();
  await page.goto("/audit");
  await expect(page.getByRole("row", { name: /billing.*free → pro/ })).toHaveCount(1);
});

test("an owner deletes a project", async ({ page }) => {
  await signedIn(page, "alice");
  await projects(page).getByText("Roadmap").click();
  await page.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
  await expect(projects(page).getByText("Roadmap")).toHaveCount(0);
});

test("the API refuses wrong data, and the scheduled route needs its secret", async ({
  page,
  request,
}) => {
  await signedIn(page, "alice");
  const post = (name: string) => page.request.post("/api/projects", { data: { name } });
  const invalid = await post(" ");
  expect(invalid.status()).toBe(422);
  expect((await invalid.json()).errors).toEqual([
    { pointer: "/body/name", message: "Enter a name." },
  ]);
  expect((await post("x".repeat(20_000))).status()).toBe(413);

  expect((await request.get("/api/jobs")).status()).toBe(401);
  const authorization = `Bearer ${process.env.CRON_SECRET}`;
  const drained = await request.get("/api/jobs", { headers: { authorization } });
  expect(await drained.json()).toEqual({ completed: 0, retried: 0, dead: 0 });
});
