# Compatibility app

Uses all the packages together, on the Node.js runtime and on the Edge runtime. [`scripts/check-next.mjs`](../../scripts/check-next.mjs) installs the packed packages in a copy of it with given versions of Next.js, React and Zod, builds it and sends it requests:

```bash
pnpm build
node scripts/check-next.mjs --next 16 --react 19 --zod 4
```

It is made for tests, with a fixed secret and its data in memory. Do not start a project from it.
