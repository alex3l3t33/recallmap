import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const tag = process.env.RELEASE_TAG;
const manifest = readJson("manifest.json");
const pkg = readJson("package.json");
const lock = readJson("package-lock.json");
const versions = readJson("versions.json");

assert.match(tag || "", /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, "Set RELEASE_TAG to the exact x.y.z tag.");
assert.equal(manifest.id, "recallmap", "Unexpected plugin ID");
for (const entry of [pkg, lock, lock.packages[""]]) {
  assert.equal(entry.name, manifest.id, "Package name must match the plugin ID");
  assert.equal(entry.version, tag, "Package and lockfile versions must match the tag");
}
assert.equal(manifest.version, tag, "Manifest version must match the tag");
assert.ok(manifest.minAppVersion, "Missing minimum Obsidian version");
assert.equal(versions[tag], manifest.minAppVersion, "Missing or inconsistent compatibility entry");

const digests = new Map();
for (const name of ["main.js", "manifest.json", "styles.css"]) {
  const bytes = readFileSync(name);
  assert.ok(bytes.length, `Empty release asset: ${name}`);
  digests.set(name, `sha256:${createHash("sha256").update(bytes).digest("hex")}`);
}

function gh(...args) {
  return execFileSync("gh", ["release", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function readRelease() {
  return JSON.parse(gh("view", tag, "--json", "isDraft,assets"));
}

function checkAssetNames(release) {
  for (const asset of release.assets) {
    assert.ok(digests.has(asset.name), `Unexpected asset on release ${tag}: ${asset.name}`);
  }
}

function publish() {
  const notesPath = `docs/releases/${tag}.md`;
  const notes = existsSync(notesPath) ? ["--notes-file", notesPath] : [];
  let release;
  try {
    release = readRelease();
  } catch (error) {
    if (error.stderr?.trim() !== "release not found") throw error;
    gh("create", tag, "--draft", "--verify-tag", "--title", `RecallMap ${tag}`, ...(notes.length ? notes : ["--generate-notes"]));
    release = readRelease();
  }
  checkAssetNames(release);

  if (release.isDraft) {
    // Reuse completed uploads when a previous run stopped partway through.
    for (const [name, digest] of digests) {
      const current = release.assets.find((asset) => asset.name === name);
      if (current?.digest === digest) continue;
      gh("upload", tag, name, ...(current ? ["--clobber"] : []));
    }
  }

  release = readRelease();
  checkAssetNames(release);
  for (const [name, digest] of digests) {
    assert.equal(release.assets.find((asset) => asset.name === name)?.digest, digest, `Release asset mismatch: ${name}`);
  }
  if (release.isDraft) gh("edit", tag, "--draft=false", ...notes);
  console.log(`Verified GitHub release ${tag} with exactly three plugin assets.`);
}

if (process.argv[2] === "--publish") publish();
else {
  assert.equal(process.argv.length, 2, "Unrecognized release argument");
  console.log(`Verified RecallMap ${tag}, compatibility entry, and ${digests.size} nonempty release assets.`);
}
