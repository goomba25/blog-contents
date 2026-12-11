import { loadEnvFile } from "node:process";
import { createPostId, processImages } from "./assets.js";
import { NotionClient, NotionError, readNotionConfig } from "./client.js";
import { assertPublishableText, convertMarkdown, validatePostBody } from "./converter.js";
import { createFrontmatter, extractMetadata, notionUpdatedDate } from "./metadata.js";
import { findNewPostCollisions, matchPosts, newPostPath, savePost, scanLocalPosts } from "./storage.js";

function loadConfig() {
  try {
    loadEnvFile();
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") {
      throw new NotionError("Could not load the local .env file.");
    }
  }
  return readNotionConfig();
}

function errorMessage(error: unknown): string {
  return error instanceof NotionError ? error.message : "Unexpected Notion CLI error.";
}

function safeLabel(value: string, ...secrets: string[]): string {
  for (const secret of secrets) value = value.replaceAll(secret, "[redacted]");
  return JSON.stringify(value
    .replace(/(?:https?:\/\/|notion:\/\/|www\.|\b(?:[a-z0-9-]+\.)*notion\.(?:site|so)\/)\S+/gi, "[redacted]")
    .replace(/\b(?:x-amz-(?:signature|credential|security-token)|x-goog-(?:signature|credential)|signature|sig|token)=[^\s&#]+/gi, "[redacted]")
    .replace(/(?<![a-f\d])(?:[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}|[a-f\d]{32})(?![a-f\d])/gi, "[redacted]")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, " "));
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const force = args[0] === "--force";
  if (args.length !== Number(force)) throw new NotionError("Usage: npm run notion -- [--force]");
  const config = loadConfig();
  const root = process.cwd();
  const local = await scanLocalPosts(root);
  console.log(`Local posts: ${local.total} | Manual: ${local.manual} | Managed: ${local.managed}`);
  if (local.issues.length) {
    for (const { message, relativePath } of local.issues) {
      console.error(`FAILED | Local index ${safeLabel(relativePath, config.token, config.dataSourceId)} | ${message}`);
    }
    console.error(`FAILED | Run | Local index has ${local.issues.length} issue(s). Storage was not started.`);
    return 1;
  }

  const client = new NotionClient(config);
  try {
    await client.retrieveDataSource();
  } catch (error) {
    console.log("Data source: FAILED");
    throw error;
  }
  console.log("Data source: OK");
  const pages = await client.listPageResults();
  console.log(`Notion posts: ${pages.length}`);
  const results = pages.map((result) => {
    const id = "error" in result ? result.pageId : result.page.id;
    if (!id) throw new NotionError("Notion returned an incomplete list of identifiable posts.");
    return { ...result, postId: createPostId(id) };
  });

  const matches = matchPosts(local, results.map(({ postId }) => postId), true);
  const newPaths = new Map<string, string>();
  for (const result of results) {
    if (!("error" in result) && matches.newIds.has(result.postId)) {
      newPaths.set(result.postId, newPostPath(result.page.title));
    }
  }
  const pathConflicts = await findNewPostCollisions(root, newPaths.values());

  const totals = { CREATED: 0, UPDATED: 0, UNCHANGED: 0, SKIPPED: 0, FAILED: 0 };
  let createdImages = 0;
  let reusedImages = 0;
  for (const [index, result] of results.entries()) {
    const label = "error" in result || !result.page.title.trim()
      ? `Post #${index + 1}` : safeLabel(result.page.title, config.token, config.dataSourceId, result.page.id);
    try {
      if ("error" in result) throw result.error;
      const { page, postId } = result;
      if (matches.conflicts.has(postId)) throw new NotionError("Duplicate Notion post_id.");
      const existing = matches.existing.get(postId);
      const path = existing?.relativePath ?? newPaths.get(postId);
      if (!path || pathConflicts.has(path)) throw new NotionError("Post storage path conflicts.");

      const updated = notionUpdatedDate(page.lastEditedTime);
      const secrets = [config.token, config.dataSourceId, page.id];
      if (!force && existing?.updated === updated) {
        totals.SKIPPED++;
        console.log(`SKIPPED | ${safeLabel(path, ...secrets)}`);
        continue;
      }

      const { markdown } = await client.retrievePageMarkdown(page.id);
      const metadata = extractMetadata(page);
      for (const value of [metadata.title, metadata.excerpt, metadata.category ?? "", ...metadata.tags]) {
        assertPublishableText(value, secrets);
      }
      const frontmatter = createFrontmatter(metadata, postId, updated);
      const images = await processImages(convertMarkdown(markdown), postId);
      validatePostBody(images.markdown, postId, secrets);
      const status = await savePost(root, path, postId, frontmatter + "\n" + images.markdown,
        images.files, existing, ({ created, reused }) => {
          createdImages += created;
          reusedImages += reused;
        });
      totals[status]++;
      console.log(`${status} | ${safeLabel(path, ...secrets)}`);
    } catch (error) {
      totals.FAILED++;
      console.error(`FAILED | ${label} | ${errorMessage(error)}`);
    }
  }
  console.log(`Created: ${totals.CREATED} | Updated: ${totals.UPDATED} | Unchanged: ${totals.UNCHANGED}`
    + ` | Skipped: ${totals.SKIPPED} | Failed: ${totals.FAILED} | Local only: ${matches.localOnly?.length ?? "unavailable"}`
    + ` | Images saved: ${createdImages} | Images reused: ${reusedImages}`);
  return totals.FAILED ? 1 : 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`FAILED | Run | ${errorMessage(error)}`);
  process.exitCode = 1;
}
