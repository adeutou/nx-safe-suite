import assert from "node:assert/strict";
import { test } from "node:test";
import { compare, findProblem } from "./check-versions.mjs";

test("compares versions as numbers", () => {
  assert.ok(compare("0.10.0", "0.9.9") > 0);
  assert.ok(compare("1.0.0", "0.99.0") > 0);
  assert.equal(compare("0.2.0", "0.2.0"), 0);
});

test("rejects a version lower than the ones on npm", () => {
  const published = ["0.0.0-stage", "0.2.0"];
  assert.match(findProblem({ version: "0.0.0", published }), /lower than 0\.2\.0/);
  assert.equal(findProblem({ version: "0.2.0", published }), undefined);
  assert.equal(findProblem({ version: "0.3.0", published }), undefined);
});

test("makes new packages start at 0.0.0 with a changeset", () => {
  const published = ["0.0.0-stage"];
  assert.match(findProblem({ version: "0.0.0", published, hasChangeset: false }), /changeset/);
  assert.match(
    findProblem({ version: "0.1.0", published, hasChangeset: true }),
    /start at 0\.0\.0/,
  );
  assert.equal(findProblem({ version: "0.0.0", published, hasChangeset: true }), undefined);
  // Once "chore: version packages" has used the changeset up.
  assert.equal(findProblem({ version: "0.1.0", published, hasChangeset: false }), undefined);
});
