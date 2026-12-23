import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { VERSION } from "./server.js";

const read = async (path: string) => JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));

/* The MCP registry rejects a publish when any of these disagree, and only says so after npm is already out. */
test("server.json, package.json and the server agree, and fit the MCP registry's rules", async () => {
  const pkg = await read("../package.json");
  const sdk = await read("../../sdk/package.json");
  const server = await read("../server.json");
  assert.equal(server.name, pkg.mcpName);
  assert.match(server.name, /^io\.github\.LMXCloud\//, "the namespace is case-sensitive");
  assert.ok(server.description.length <= 100, `description is ${server.description.length} characters`);
  assert.equal(server.packages[0].identifier, pkg.name);
  assert.equal(server.packages[0].version, pkg.version);
  assert.equal(server.version, pkg.version);
  assert.equal(VERSION, pkg.version);
  assert.equal(sdk.version, pkg.version, "both packages release together");
  // npm trusted publishing needs an exact match with the repository that publishes.
  assert.equal(pkg.repository.url, `git+${server.repository.url}.git`);
  assert.equal(sdk.repository.url, pkg.repository.url);
});
