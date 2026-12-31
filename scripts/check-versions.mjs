// Fails when merging would publish a wrong version: `changeset publish` sends any
// version that npm does not have yet and makes it the default one to install.
import { readdirSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const parse = (version) => /^(\d+)\.(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number);

export function compare(a, b) {
  const [left, right] = [parse(a), parse(b)];
  const index = left.findIndex((part, i) => part !== right[i]);
  return index === -1 ? 0 : left[index] - right[index];
}

/** Returns the problem, or undefined. `published` lists the versions on npm. */
export function findProblem({ version, published, hasChangeset }) {
  if (!parse(version)) return `${version} is not a plain x.y.z version.`;
  const stable = published.filter(parse).sort(compare);
  const highest = stable.at(-1);
  if (highest && compare(version, highest) < 0) {
    return `${version} is lower than ${highest}, which is already on npm.`;
  }
  if (!highest && version === "0.0.0" && !hasChangeset) {
    return "a new package needs a changeset, or 0.0.0 itself would be published.";
  }
  if (!highest && version !== "0.0.0" && hasChangeset) {
    return `a new package with a changeset must start at 0.0.0, not ${version}.`;
  }
  return undefined;
}

async function publishedVersions(name) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2f")}`, {
        headers: { accept: "application/vnd.npm.install-v1+json" },
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 404) return [];
      if (!response.ok) throw new Error(`npm answered ${response.status} for ${name}`);
      return Object.keys((await response.json()).versions);
    } catch (error) {
      if (attempt === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    }
  }
}

async function main() {
  const changesets = readdirSync(".changeset")
    .filter((file) => file.endsWith(".md") && file !== "README.md")
    .map((file) => readFileSync(`.changeset/${file}`, "utf8").split(/^---\s*$/m)[1] ?? "");

  const results = await Promise.all(
    readdirSync("packages").map(async (directory) => {
      const manifest = JSON.parse(readFileSync(`packages/${directory}/package.json`, "utf8"));
      const { name, version } = manifest;
      const hasChangeset = changesets.some((header) => new RegExp(`["']${name}["']`).test(header));
      const problem = findProblem({
        version,
        published: await publishedVersions(name),
        hasChangeset,
      });
      return { name, version, problem };
    }),
  );
  for (const { name, version, problem } of results) {
    console.log(problem ? `✗ ${name}: ${problem}` : `✓ ${name} ${version}`);
  }
  if (results.some((result) => result.problem)) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
