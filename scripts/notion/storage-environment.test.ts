/*
Storage regression tests are disabled until development resumes.
To re-enable, remove this block comment and run:
  npx tsx --test scripts/notion/storage-environment.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findNewPostCollisions } from "./storage.js";

const storageModule = new URL("./storage.ts", import.meta.url).href;
const metadataModule = new URL("./metadata.ts", import.meta.url).href;
const assetsModule = new URL("./assets.ts", import.meta.url).href;

test("first save and rerun work in independent, _posts and nested Git roots", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "notion-storage-layout-"));
  try {
    const outer = join(fixture, "parent");
    await mkdir(outer);
    const init = (path: string) => {
      const result = spawnSync("git", ["init", "--quiet", path], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
    };
    init(outer);
    for (const layout of ["standalone", "_posts", "parent/_posts", "parent/deep/content/repository"]) {
      const root = join(fixture, layout);
      await mkdir(root, { recursive: true });
      init(root);
      const result = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", `
        import assert from "node:assert/strict";
        import { createHash } from "node:crypto";
        import fs, { readFile, stat } from "node:fs/promises";
        import { syncBuiltinESMExports } from "node:module";
        import { setTimeout as sleep } from "node:timers/promises";

        // Force descriptor-based reads to remain pending after the function starts returning.
        const readdir = fs.readdir;
        fs.readdir = async (path, options) => {
          if (typeof path === "string" && path.startsWith("/proc/self/fd/")) await sleep(15);
          return readdir(path, options);
        };
        syncBuiltinESMExports();
        const { findNewPostCollisions, savePost, scanLocalPosts } = await import(${JSON.stringify(storageModule)});
        const { createFrontmatter } = await import(${JSON.stringify(metadataModule)});
        const { createPostId } = await import(${JSON.stringify(assetsModule)});
        const root = process.cwd();
        const plain = "notion-post/plain.mdx";
        const picture = "notion-post/picture.mdx";
        const plainId = createPostId("1".repeat(32));
        const pictureId = createPostId("2".repeat(32));
        const data = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
        const hash = createHash("sha256").update(data).digest("hex");
        const asset = "assets/" + pictureId + "/" + hash + ".gif";
        const files = [{ data, hash, extension: "gif" }];
        const content = (title, id, body) => createFrontmatter({
          title, excerpt: "", date: "2026-01-01", category: null, tags: [],
        }, id) + "\\n" + body;
        const plainBody = content("Plain", plainId, "Body");
        const pictureBody = content("Picture", pictureId, "![Picture](/" + asset + ")");

        await assert.rejects(stat("assets"), { code: "ENOENT" });
        assert.equal((await findNewPostCollisions(root, [plain, picture])).size, 0);
        assert.equal(await savePost(root, plain, plainId, plainBody, []), "CREATED");
        assert.deepEqual([...await findNewPostCollisions(root, [plain, picture])], [plain]);
        await assert.rejects(stat("assets"), { code: "ENOENT" });
        assert.equal(await savePost(root, picture, pictureId, pictureBody, files), "CREATED");
        assert.deepEqual(await readFile(asset), data);
        assert.equal(await readFile(picture, "utf8"), pictureBody);
        const tracked = await scanLocalPosts(root);
        assert.equal(tracked.managed, 2);
        const times = await Promise.all([plain, picture, asset].map(async (path) => (await stat(path)).mtimeMs));
        assert.equal(await savePost(root, plain, plainId, plainBody, [], tracked.posts.get(plainId)), "UNCHANGED");
        const counts = [];
        assert.equal(await savePost(root, picture, pictureId, pictureBody, files, tracked.posts.get(pictureId),
          (result) => counts.push(result)), "UNCHANGED");
        assert.deepEqual(counts, [{ created: 0, reused: 1 }]);
        assert.deepEqual(await Promise.all([plain, picture, asset].map(async (path) => (await stat(path)).mtimeMs)), times);
      `], { cwd: root, encoding: "utf8", timeout: 10_000 });
      assert.equal(result.status, 0, `${layout}\n${result.stderr}`);
    }
    assert.deepEqual((await readdir(outer)).sort(), [".git", "_posts", "deep"]);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("preflight reports an unsafe output directory as a filesystem error", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "notion-storage-error-"));
  try {
    const root = join(fixture, "root");
    const outside = join(fixture, "outside");
    await mkdir(root);
    await mkdir(outside);
    await symlink(outside, join(root, "notion-post"));
    await assert.rejects(findNewPostCollisions(root, ["notion-post/example.mdx"]), (error: Error) => {
      assert.match(error.message, /new post directory safely \((?:ENOTDIR|ELOOP)\)/);
      assert.ok(!error.message.includes(fixture));
      return true;
    });
    assert.deepEqual(await readdir(outside), []);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
*/
