import { randomUUID } from "node:crypto";
import { constants, linkSync, lstatSync, renameSync, type BigIntStats } from "node:fs";
import { mkdir, open, readdir, realpath, unlink, type FileHandle } from "node:fs/promises";
import { extname, join, posix, resolve } from "node:path";
import { isMap, parseDocument } from "yaml";
import { fileStorageError, isPostId, saveImages } from "./assets.js";
import { NotionError } from "./client.js";

const excludedDirectories = new Set(["node_modules", "scripts", "tests", "assets", "dist", "coverage"]);
const excludedDocuments = new Set(["agents.md", "readme.md"]);
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export interface LocalPost {
  postId: string;
  relativePath: string;
  extension: ".md" | ".mdx";
  version: string;
  updated?: string;
}

interface ScanIssue {
  kind: "error" | "conflict";
  relativePath: string;
  message: string;
}

interface LocalIndex {
  total: number;
  manual: number;
  managed: number;
  posts: Map<string, LocalPost>;
  issues: ScanIssue[];
}

function readManagedFrontmatter(source: string): { postId: string; updated?: string } | undefined {
  const opening = /^\uFEFF?---[\t ]*(?:\r?\n|$)/.exec(source);
  if (!opening) return;
  const remainder = source.slice(opening[0].length);
  const closing = /^---[\t ]*\r?$/m.exec(remainder);
  if (!closing) throw new NotionError("Unclosed Frontmatter.");

  const yaml = remainder.slice(0, closing.index);
  const document = parseDocument(yaml);
  if (document.errors.length || document.warnings.length) throw new NotionError("Invalid YAML Frontmatter.");
  if (document.contents === null) return;
  if (!isMap(document.contents)) throw new NotionError("Frontmatter must be a YAML mapping.");

  let fields: Map<unknown, unknown>;
  try {
    fields = document.toJS({ mapAsMap: true, maxAliasCount: 100 });
  } catch {
    throw new NotionError("Invalid YAML Frontmatter.");
  }
  if (!fields.has("post_id")) return;
  const id = fields.get("post_id");
  if (!isPostId(id)) throw new NotionError("Invalid Frontmatter post_id.");
  const updated = fields.get("updated");
  return { postId: id, updated: typeof updated === "string" ? updated : undefined };
}

function descriptorPath(handle: FileHandle): string {
  return `/proc/self/fd/${handle.fd}`;
}

function fileVersion(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

export async function scanLocalPosts(repositoryRoot: string): Promise<LocalIndex> {
  const index: LocalIndex = { total: 0, manual: 0, managed: 0, posts: new Map(), issues: [] };
  const duplicates = new Set<string>();

  async function scan(directory: FileHandle, relativePath: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(descriptorPath(directory), { withFileTypes: true });
    } catch {
      index.issues.push({ kind: "error", relativePath, message: "Could not list a local directory." });
      return;
    }

    entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const path = posix.join(relativePath, entry.name);
      // Pin the parent directory and refuse symlinks on the final component at open time.
      const filePath = `${descriptorPath(directory)}/${entry.name}`;
      if (entry.isDirectory()) {
        if (excludedDirectories.has(entry.name)) continue;
        try {
          await using child = await open(filePath, directoryFlags);
          await scan(child, path);
        } catch {
          index.issues.push({ kind: "error", relativePath: path, message: "Could not open a local directory safely." });
        }
        continue;
      }

      const extension = extname(entry.name);
      if (!entry.isFile() || (extension !== ".md" && extension !== ".mdx") ||
          excludedDocuments.has(entry.name.toLowerCase())) continue;
      index.total++;
      try {
        const { frontmatter, version } = await (async () => {
          await using file = await open(filePath, fileFlags);
          const stat = await file.stat({ bigint: true });
          if (!stat.isFile()) throw new NotionError("Local post is no longer a regular file.");
          const content = await file.readFile("utf8");
          const version = fileVersion(stat);
          if (fileVersion(await file.stat({ bigint: true })) !== version) {
            throw new NotionError("Local post changed during discovery.");
          }
          return { frontmatter: readManagedFrontmatter(content), version };
        })();
        if (!frontmatter) {
          index.manual++;
          continue;
        }
        const { postId: id } = frontmatter;
        index.managed++;
        if (duplicates.has(id) || index.posts.has(id)) {
          duplicates.add(id);
          index.posts.delete(id);
          index.issues.push({ kind: "conflict", relativePath: path, message: "Duplicate local post_id." });
          continue;
        }
        index.posts.set(id, { ...frontmatter, relativePath: path, extension, version });
      } catch (error) {
        index.issues.push({
          kind: "error", relativePath: path,
          message: error instanceof NotionError ? error.message : "Could not read a local post safely.",
        });
      }
    }
  }

  try {
    await using root = await openRoot(resolve(repositoryRoot));
    await scan(root, ".");
  } catch {
    index.issues.push({ kind: "error", relativePath: ".", message: "Could not open the repository root safely." });
  }
  return index;
}

export function matchPosts(index: LocalIndex, notionIds: Iterable<string>, complete: boolean) {
  if (index.issues.length) throw new NotionError("Local post matching requires a valid index.");
  const seen = new Set<string>();
  const existing = new Map<string, LocalPost>();
  const newIds = new Set<string>();
  const conflicts = new Set<string>();
  for (const id of notionIds) {
    if (!isPostId(id)) throw new NotionError("Invalid Notion post hash.");
    if (seen.has(id)) {
      conflicts.add(id);
      existing.delete(id);
      newIds.delete(id);
      continue;
    }
    seen.add(id);
    const local = index.posts.get(id);
    if (local) existing.set(id, local);
    else newIds.add(id);
  }
  const localOnly = complete ? [...index.posts.values()].filter(({ postId }) => !seen.has(postId)) : undefined;
  return { existing, newIds, localOnly, conflicts };
}

const outputDirectory = "notion-post";

export function newPostPath(title: string): string {
  const normalized = title.normalize("NFKC").toLowerCase()
    .replace(/c\+\+/g, "cpp").replace(/c#/g, "csharp")
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, "-").replace(/^-+|-+$/g, "");
  let slug = "";
  let length = 0;
  for (const character of normalized) {
    length += Buffer.byteLength(character);
    if (length > 180) break;
    slug += character;
  }
  return `${outputDirectory}/${slug.replace(/-+$/, "") || "post"}.mdx`;
}

function collisionKey(file: string): string {
  return file.normalize("NFKC").toLowerCase().replace(/\.mdx?$/, "");
}

function pathExistsError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function openRoot(rootPath: string): Promise<FileHandle> {
  if (await realpath(rootPath) !== rootPath) throw new NotionError("Unsafe repository root.");
  const root = await open(rootPath, directoryFlags);
  try {
    if (await realpath(descriptorPath(root)) !== rootPath) throw new NotionError("Unsafe repository root.");
    return root;
  } catch (error) {
    await root.close();
    throw error;
  }
}

async function outputEntries(root: FileHandle): Promise<string[]> {
  let directory: FileHandle;
  try {
    directory = await open(`${descriptorPath(root)}/${outputDirectory}`, directoryFlags);
  } catch (error) {
    if (pathExistsError(error, "ENOENT")) return [];
    throw fileStorageError("Could not open the new post directory safely", error);
  }
  await using opened = directory;
  try {
    // The descriptor must outlive the asynchronous directory read.
    return await readdir(descriptorPath(opened));
  } catch (error) {
    throw fileStorageError("Could not list the new post directory safely", error);
  }
}

export async function findNewPostCollisions(repositoryRoot: string, paths: Iterable<string>): Promise<Set<string>> {
  const candidates = [...paths];
  if (!candidates.length) return new Set();
  await using root = await openRoot(resolve(repositoryRoot));
  const occupied = new Set((await outputEntries(root)).map(collisionKey));
  const byKey = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const path of candidates) {
    const key = collisionKey(posix.basename(path));
    const previous = byKey.get(key);
    if (occupied.has(key) || previous !== undefined) conflicts.add(path);
    if (previous !== undefined) conflicts.add(previous);
    byKey.set(key, path);
  }
  return conflicts;
}

async function openPostParent(root: FileHandle, parts: string[]): Promise<FileHandle> {
  let parent = await open(descriptorPath(root), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    for (const part of parts) {
      const child = await open(`${descriptorPath(parent)}/${part}`, directoryFlags);
      const previous = parent;
      parent = child;
      await previous.close();
    }
    return parent;
  } catch (error) {
    await parent.close();
    throw error;
  }
}

export async function savePost(
  repositoryRoot: string,
  relativePath: string,
  postId: string,
  content: string,
  images: Parameters<typeof saveImages>[2],
  existing?: LocalPost,
  onImagesSaved?: (counts: Awaited<ReturnType<typeof saveImages>>) => void,
) {
  const parts = relativePath.split("/");
  const name = parts.pop()!;
  const extension = extname(name);
  if (!isPostId(postId) || readManagedFrontmatter(content)?.postId !== postId || relativePath.includes("\\") ||
      [...parts, name].some((part) => !part || part.startsWith(".") || part.includes("\0")) ||
      (existing ? existing.postId !== postId || existing.relativePath !== relativePath ||
        existing.extension !== extension || (extension !== ".md" && extension !== ".mdx")
        : parts.length !== 1 || parts[0] !== outputDirectory || extension !== ".mdx")) {
    throw new NotionError("Invalid post storage path or identity.");
  }

  const rootPath = resolve(repositoryRoot);
  const output = Buffer.from(content, "utf8");
  let stage = "open repository root";
  try {
    await using root = await openRoot(rootPath);
    const checkNewCollision = (entries: string[]) => {
      if (entries.some((entry) => collisionKey(entry) === collisionKey(name))) {
        throw new NotionError("New post filename conflicts with an existing path.");
      }
    };
    if (!existing) checkNewCollision(await outputEntries(root));
    const parentPath = join(rootPath, ...parts);
    if (!existing) {
      stage = "save post images";
      const counts = await saveImages(rootPath, postId, images);
      onImagesSaved?.(counts);
      stage = "create new post directory";
      await mkdir(`${descriptorPath(root)}/${outputDirectory}`).catch((error: unknown) => {
        if (!pathExistsError(error, "EEXIST")) throw error;
      });
    }

    stage = "open post parent directory";
    await using parent = await openPostParent(root, parts);
    const targetPath = `${descriptorPath(parent)}/${name}`;
    const checkParent = async () => {
      if (await realpath(descriptorPath(parent)) !== parentPath) {
        throw new NotionError("Post directory moved during storage.");
      }
    };
    await checkParent();
    let mode = 0o666;
    if (existing) {
      stage = "verify existing post";
      await using file = await open(targetPath, fileFlags);
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile() || fileVersion(stat) !== existing.version) {
        throw new NotionError("Existing post changed after discovery.");
      }
      const current = await file.readFile();
      if (readManagedFrontmatter(current.toString("utf8"))?.postId !== postId ||
          fileVersion(await file.stat({ bigint: true })) !== existing.version) {
        throw new NotionError("Existing post changed after discovery.");
      }
      mode = Number(stat.mode & 0o777n);
      stage = "save post images";
      const counts = await saveImages(rootPath, postId, images);
      onImagesSaved?.(counts);
      if (current.equals(output)) {
        await checkParent();
        if (fileVersion(lstatSync(targetPath, { bigint: true })) !== existing.version) {
          throw new NotionError("Existing post changed before publication.");
        }
        return "UNCHANGED" as const;
      }
    }

    const temporary = `${descriptorPath(parent)}/.post-${randomUUID()}.tmp`;
    let createdTemporary = false;
    try {
      {
        stage = "write temporary post";
        await using file = await open(temporary, "wx", mode);
        createdTemporary = true;
        if (existing) await file.chmod(mode);
        await file.writeFile(output);
        await file.sync();
      }
      stage = "recheck post destination";
      await checkParent();
      if (existing) {
        const stat = lstatSync(targetPath, { bigint: true });
        if (!stat.isFile() || fileVersion(stat) !== existing.version) {
          throw new NotionError("Existing post changed before publication.");
        }
        stage = "replace existing post";
        renameSync(temporary, targetPath);
        createdTemporary = false;
        return "UPDATED" as const;
      }
      checkNewCollision(await readdir(descriptorPath(parent)));
      await checkParent();
      stage = "publish new post";
      linkSync(temporary, targetPath);
      return "CREATED" as const;
    } finally {
      if (createdTemporary) {
        await unlink(temporary).catch((error: unknown) => {
          throw fileStorageError("Could not clean up temporary post", error);
        });
      }
    }
  } catch (error) {
    if (error instanceof NotionError) throw error;
    if (stage === "publish new post" && pathExistsError(error, "EEXIST")) {
      throw fileStorageError("New post filename conflicts with an existing path", error);
    }
    throw fileStorageError("Post file could not be stored safely: " + stage, error);
  }
}
