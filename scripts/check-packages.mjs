// Packs every package as npm would publish it, then installs and uses the result.
// Run after `pnpm build`. With `--sbom <directory>`, also writes one CycloneDX SBOM
// per package, listing what installing it brings in.
import { exec } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { publint } from "publint";
import { formatMessage } from "publint/utils";

const root = resolve(import.meta.dirname, "..");
const sbomIndex = process.argv.indexOf("--sbom");
const sbomDirectory = sbomIndex === -1 ? undefined : resolve(process.argv[sbomIndex + 1]);
const work = mkdtempSync(join(tmpdir(), "nx-safe-suite-"));
const INSTALL = "npm install --ignore-scripts --no-audit --no-fund --loglevel=error";

async function run(command, cwd) {
  try {
    return (await promisify(exec)(command, { cwd, maxBuffer: 1 << 26 })).stdout;
  } catch (error) {
    throw new Error(`${command}\n${error.stdout}${error.stderr}`, { cause: error });
  }
}

function project(name, manifest = { name, private: true }) {
  const directory = join(work, name);
  mkdirSync(directory);
  writeFileSync(join(directory, "package.json"), JSON.stringify(manifest));
  return directory;
}

/** Imports an entry point both ways, and compares what each gives. */
async function load(directory, id, version) {
  const file = `load-${id.replace(/\W+/g, "-")}.mjs`;
  writeFileSync(
    join(directory, file),
    `import assert from "node:assert/strict";
import { createRequire } from "node:module";
const esm = await import("${id}");
const cjs = createRequire(import.meta.url)("${id}");
const names = (module) =>
  Object.keys(module).filter((key) => key !== "default" && key !== "module.exports").sort();
assert.ok(names(esm).length > 0, "nothing is exported");
assert.deepEqual(names(cjs), names(esm));
if ("VERSION" in esm) assert.equal(esm.VERSION, "${version}");
`,
  );
  await run(`node ${file}`, directory);
}

async function checkPackage(directory) {
  const source = join(root, "packages", directory);
  const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
  const { name, version } = manifest;

  const packed = join(work, `tarball-${directory}`);
  mkdirSync(packed);
  await run(`pnpm pack --pack-destination "${packed}"`, source);
  const tarball = join(packed, readdirSync(packed)[0]);

  const archive = new Uint8Array(readFileSync(tarball)).buffer;
  const { messages } = await publint({ pack: { tarball: archive } });
  if (messages.length > 0) {
    throw new Error(messages.map((message) => formatMessage(message, manifest)).join("\n"));
  }
  const attw = join(root, "node_modules/@arethetypeswrong/cli/dist/index.js");
  await run(`node "${attw}" "${tarball}" --format ascii --no-emoji`, work);

  // Alone, so without its optional peers: they must really be optional.
  const alone = project(`alone-${directory}`);
  await run(`${INSTALL} "${tarball}"`, alone);
  await load(alone, name, version);

  const installed = join(alone, "node_modules", name);
  const files = readdirSync(installed).sort();
  const allowed = ["CHANGELOG.md", "LICENSE", "README.md", "dist", "package.json"];
  const unexpected = files.filter((file) => !allowed.includes(file));
  if (unexpected.length > 0) throw new Error(`unexpected files: ${unexpected.join(", ")}`);
  for (const required of ["LICENSE", "README.md", "dist"]) {
    if (!files.includes(required)) throw new Error(`${required} is missing`);
  }

  if (sbomDirectory) {
    // The package is the root of the project, so that the SBOM is about it.
    const { license, dependencies, peerDependencies, peerDependenciesMeta } = manifest;
    const described = {
      name,
      version,
      license,
      dependencies,
      peerDependencies,
      peerDependenciesMeta,
    };
    const subject = project(`sbom-${directory}`, described);
    await run(INSTALL, subject);
    const sbom = await run("npm sbom --sbom-format cyclonedx --sbom-type library", subject);
    mkdirSync(sbomDirectory, { recursive: true });
    writeFileSync(join(sbomDirectory, `${directory}-${version}.cdx.json`), sbom);
  }

  const entries = Object.keys(manifest.exports)
    .filter((path) => path !== "./package.json")
    .map((path) => name + path.slice(1));
  return { name, version, tarball, entries, peers: manifest.peerDependencies ?? {} };
}

/** All packages in one project, with their peers, as TypeScript code sees them. */
async function checkTogether(packages) {
  const directory = project("together");
  const { devDependencies } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const peers = Object.assign({}, ...packages.map((entry) => entry.peers));
  const specs = [
    ...packages.map((entry) => entry.tarball),
    ...Object.entries(peers).map(([peer, range]) => `${peer}@${range}`),
    `typescript@${devDependencies.typescript}`,
  ];
  await run(`${INSTALL} ${specs.map((spec) => `"${spec}"`).join(" ")}`, directory);
  for (const { entries, version } of packages) {
    for (const entry of entries) await load(directory, entry, version);
  }

  const code = packages
    .flatMap((entry) => entry.entries)
    .map(
      (entry, index) =>
        `import * as m${index} from "${entry}";\nexport const _${index} = m${index};`,
    )
    .join("\n");
  writeFileSync(join(directory, "esm.mts"), code);
  writeFileSync(join(directory, "cjs.cts"), code);
  writeFileSync(join(directory, "index.ts"), code);
  // `skipLibCheck` stays off: users may have it off, and then see errors in our types.
  const flags = "--noEmit --strict --target es2022 --lib es2022,dom,dom.iterable";
  await Promise.all([
    run(`npx --no-install tsc ${flags} --module nodenext esm.mts cjs.cts`, directory),
    run(
      `npx --no-install tsc ${flags} --module esnext --moduleResolution bundler index.ts`,
      directory,
    ),
  ]);
}

try {
  const queue = readdirSync(join(root, "packages"));
  const packages = [];
  const failures = [];
  // A few at a time: each one starts several processes.
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        try {
          packages.push(await checkPackage(next));
          console.log(`✓ ${next}`);
        } catch (error) {
          failures.push(next);
          console.error(`✗ ${next}\n${error.message}`);
        }
      }
    }),
  );
  if (failures.length > 0) {
    process.exitCode = 1;
  } else {
    await checkTogether(packages);
    console.log("✓ all packages together, with their types");
  }
} catch (error) {
  process.exitCode = 1;
  console.error(`✗ all packages together\n${error.message}`);
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
