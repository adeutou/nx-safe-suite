// Writes the version of each package in the documentation site. Runs with
// `pnpm version-packages`, so that the release pull request updates both.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";

const file = "docs/index.html";
let html = readFileSync(file, "utf8");

for (const directory of readdirSync("packages")) {
  const { name, version } = JSON.parse(readFileSync(`packages/${directory}/package.json`, "utf8"));
  const badge = new RegExp(`(</span>${name}\\s*</span>\\s*<span class="pkg-version">v)[^<]*`, "g");
  if (html.match(badge)?.length !== 1) throw new Error(`${file}: no version found for ${name}`);
  html = html.replace(badge, (_match, before) => before + version);
}

writeFileSync(file, html);
