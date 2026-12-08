import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { addAbortListener } from "node:events";
import { constants } from "node:fs";
import { link, mkdir, open, realpath, unlink, type FileHandle } from "node:fs/promises";
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { crc32 } from "node:zlib";
import { NotionError } from "./client.js";
import { planImageRewrites } from "./converter.js";

const maxBytes = 20 * 1024 * 1024;
const timeoutMs = 15_000;
const maxRedirects = 4;
const privateNetworks = new BlockList();
const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["168.63.129.16", 32], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24],
  ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) privateNetworks.addSubnet(address, prefix);
for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) privateNetworks.addSubnet(address, prefix, "ipv6");

function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function isPostId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export function createPostId(pageId: string): string {
  if (!/^(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.test(pageId)) {
    throw new NotionError("Invalid Notion page identifier.");
  }
  return digest(pageId.replaceAll("-", "").toLowerCase());
}

function approvedUrl(value: string, base?: URL): URL {
  try {
    const url = new URL(value, base);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (!["http:", "https:"].includes(url.protocol) || !host || url.username || url.password ||
      /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/.test(host)) {
      throw new Error();
    }
    url.hash = "";
    return url;
  } catch {
    throw new NotionError("Unsafe image URL.");
  }
}

interface Address {
  address: string;
  family: number;
}

function publicAddress({ address, family }: Address): boolean {
  if (isIP(address) !== family || address.includes("%")) return false;
  if (family === 4) return !privateNetworks.check(address);
  return family === 6 && globalIPv6.check(address, "ipv6") && !privateNetworks.check(address, "ipv6");
}

interface ImageResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: AsyncIterable<Uint8Array>;
  close(): void;
}

async function connect(url: URL, address: Address, signal: AbortSignal): Promise<ImageResponse> {
  return new Promise((resolveResponse, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      agent: false,
      rejectUnauthorized: true,
      family: address.family,
      signal,
      lookup: (_host, _options, callback) => callback(null, address.address, address.family),
      headers: { Accept: "image/png,image/jpeg,image/gif,image/webp", "Accept-Encoding": "identity" },
    }, (response: IncomingMessage) => {
      // Keep TLS hostname verification and the Host header tied to the original URL.
      const actual = response.socket.remoteAddress;
      const family = address.family === 4 ? "ipv4" : "ipv6";
      const expected = new BlockList();
      expected.addAddress(address.address, family);
      if (!actual || !publicAddress({ address: actual, family: address.family }) || !expected.check(actual, family)) {
        response.destroy();
        reject(new NotionError("Unsafe image connection address."));
        return;
      }
      resolveResponse({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: response,
        close: () => response.destroy(),
      });
    });
    request.on("error", reject);
    request.end();
  });
}

interface ImageOptions {
  lookup?: (host: string) => Promise<Address[]>;
  connect?: typeof connect;
  timeoutMs?: number;
  maxBytes?: number;
  sleep?: (ms: number) => Promise<void>;
}

async function resolvePublicAddress(host: string, options: ImageOptions, signal: AbortSignal): Promise<Address> {
  const family = isIP(host);
  const addresses = family ? [{ address: host, family }] : await new Promise<Address[]>((resolveAddresses, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const listener = addAbortListener(signal, () => reject(signal.reason));
    const resolveHost = options.lookup ?? ((name) => lookup(name, { all: true }));
    Promise.resolve().then(() => resolveHost(host)).then(resolveAddresses, reject)
      .finally(() => listener[Symbol.dispose]());
  });
  if (!addresses.length || addresses.some((address) => !publicAddress(address))) {
    throw new NotionError("Unsafe image DNS or IP address.");
  }
  return addresses.find((address) => address.family === 4) ?? addresses[0];
}

type Extension = "png" | "jpg" | "gif" | "webp";
const mime: Record<Extension, string> = {
  png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp",
};

function validPng(data: Buffer): boolean {
  if (!data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return false;
  let imageData = false;
  for (let offset = 8; offset + 12 <= data.length;) {
    const length = data.readUInt32BE(offset);
    const end = offset + length + 12;
    if (end > data.length) return false;
    const kind = data.toString("ascii", offset + 4, offset + 8);
    if (offset === 8 && (kind !== "IHDR" || length !== 13 ||
      !data.readUInt32BE(offset + 8) || !data.readUInt32BE(offset + 12))) return false;
    if (crc32(data.subarray(offset + 4, end - 4)) !== data.readUInt32BE(end - 4)) return false;
    if (kind === "IDAT" && length) imageData = true;
    if (kind === "IEND") return length === 0 && end === data.length && imageData;
    offset = end;
  }
  return false;
}

function validJpeg(data: Buffer): boolean {
  if (data[0] !== 0xff || data[1] !== 0xd8 || data.at(-2) !== 0xff || data.at(-1) !== 0xd9) return false;
  let frame = false;
  for (let offset = 2; offset + 4 < data.length;) {
    if (data[offset++] !== 0xff) return false;
    while (data[offset] === 0xff) offset++;
    const marker = data[offset++];
    if (offset + 2 > data.length) return false;
    const length = data.readUInt16BE(offset);
    if (length < 2 || offset + length > data.length - 2) return false;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      if (length < 11 || !data.readUInt16BE(offset + 3) || !data.readUInt16BE(offset + 5)) return false;
      frame = true;
    }
    if (marker === 0xda) return frame && length >= 6 && offset + length < data.length - 2;
    offset += length;
  }
  return false;
}

function validGif(data: Buffer): boolean {
  if (data.length < 14 || !/^GIF8[79]a$/.test(data.toString("ascii", 0, 6)) ||
    !data.readUInt16LE(6) || !data.readUInt16LE(8)) return false;
  const tableSize = (flag: number) => flag & 128 ? 3 * 2 ** ((flag & 7) + 1) : 0;
  let offset = 13 + tableSize(data[10]);
  let frame = false;
  while (offset < data.length) {
    const block = data[offset++];
    if (block === 0x3b) return frame && offset === data.length;
    if (block === 0x2c) {
      if (offset + 9 >= data.length || !data.readUInt16LE(offset + 4) || !data.readUInt16LE(offset + 6)) return false;
      offset += 9 + tableSize(data[offset + 8]);
      if (offset + 1 >= data.length || data[offset] < 2 || data[offset++] > 8 || !data[offset]) return false;
      frame = true;
    } else if (block === 0x21) {
      offset++;
    } else {
      return false;
    }
    while (offset < data.length && data[offset]) offset += 1 + data[offset];
    if (offset >= data.length) return false;
    offset++;
  }
  return false;
}

function validWebp(data: Buffer): boolean {
  if (data.length < 20 || data.toString("ascii", 0, 4) !== "RIFF" ||
    data.toString("ascii", 8, 12) !== "WEBP" || data.readUInt32LE(4) + 8 !== data.length) return false;
  let image = false;
  for (let offset = 12; offset < data.length;) {
    if (offset + 8 > data.length) return false;
    const kind = data.toString("ascii", offset, offset + 4);
    const size = data.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + size + (size % 2);
    if (offset > data.length) return false;
    if (kind === "VP8 ") {
      if (size < 10 || data[start] & 1 || data.readUIntBE(start + 3, 3) !== 0x9d012a) return false;
      image = true;
    } else if (kind === "VP8L") {
      if (size < 5 || data[start] !== 0x2f || data[start + 4] & 0xe0) return false;
      image = true;
    } else if (kind === "ANMF") {
      if (size < 29 || !["VP8 ", "VP8L", "ALPH"].includes(data.toString("ascii", start + 16, start + 20))) return false;
      image = true;
    }
  }
  return image;
}

function imageExtension(data: Buffer, contentType: string | undefined): Extension {
  const extension = (Object.keys(mime) as Extension[]).find((key) =>
    mime[key] === contentType?.split(";", 1)[0].trim().toLowerCase());
  if (!extension) throw new NotionError("Unsupported or missing image Content-Type.");
  const validators = { png: validPng, jpg: validJpeg, gif: validGif, webp: validWebp };
  if (!validators[extension](data)) throw new NotionError("Image data is invalid or does not match Content-Type.");
  return extension;
}

class RetryableImageError extends NotionError {
  constructor(message: string, readonly waitMs?: number) {
    super(message);
  }
}

const redirectStatuses = [301, 302, 303, 307, 308];
const retryStatuses = [408, 429, 500, 502, 503, 504];

async function downloadAttempt(source: URL, options: ImageOptions, signal: AbortSignal) {
  let url = source;
  const limit = options.maxBytes ?? maxBytes;
  for (let redirects = 0; ; redirects++) {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const address = await resolvePublicAddress(host, options, signal);
    signal.throwIfAborted();
    const response = await (options.connect ?? connect)(url, address, signal);
    try {
      if (redirectStatuses.includes(response.status)) {
        if (redirects >= maxRedirects || !response.headers.location) {
          throw new NotionError("Invalid image redirect or redirect limit exceeded.");
        }
        url = approvedUrl(response.headers.location, url);
        continue;
      }
      if (response.status !== 200) {
        const message = `Image download failed (HTTP ${response.status}).`;
        if (!retryStatuses.includes(response.status)) throw new NotionError(message);
        const retryAfter = response.headers["retry-after"];
        const wait = retryAfter && (/^\d+$/.test(retryAfter)
          ? Number(retryAfter) * 1000 : Math.max(0, Date.parse(retryAfter) - Date.now()));
        throw new RetryableImageError(message, typeof wait === "number" && !Number.isNaN(wait) ? wait : undefined);
      }
      if (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity") {
        throw new NotionError("Unsupported image Content-Encoding.");
      }
      const declared = response.headers["content-length"];
      if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
        throw new NotionError("Image download exceeds the size limit or has an invalid length.");
      }
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of response.body) {
        signal.throwIfAborted();
        length += chunk.byteLength;
        if (length > limit) throw new NotionError("Image download exceeds the size limit.");
        chunks.push(Buffer.from(chunk));
      }
      signal.throwIfAborted();
      if (declared !== undefined && Number(declared) !== length) {
        throw new RetryableImageError("Image download length did not match Content-Length.");
      }
      const data = Buffer.concat(chunks, length);
      return { data, extension: imageExtension(data, response.headers["content-type"]) };
    } finally {
      response.close();
    }
  }
}

async function downloadImage(value: string, options: ImageOptions) {
  const url = approvedUrl(value);
  for (let attempt = 0; ; attempt++) {
    const signal = AbortSignal.timeout(options.timeoutMs ?? timeoutMs);
    try {
      return await downloadAttempt(url, options, signal);
    } catch (error) {
      if (error instanceof NotionError && !(error instanceof RetryableImageError)) throw error;
      const failure = error instanceof RetryableImageError ? error : new RetryableImageError(
        signal.aborted ? "Image download timed out." : "Image network request failed.",
      );
      const delay = failure.waitMs ?? 250 * 2 ** attempt;
      if (attempt >= 2 || delay > 30_000) throw failure;
      await (options.sleep ?? sleep)(delay);
    }
  }
}

interface ImageFile {
  hash: string;
  extension: Extension;
  data: Buffer;
}

export async function processImages(markdown: string, postId: string, options: ImageOptions = {}) {
  if (!isPostId(postId)) throw new NotionError("Invalid post hash for image storage.");
  const plan = planImageRewrites(markdown);
  const files = new Map<string, ImageFile>();
  const seenUrls = new Map<string, string>();
  const localPaths: string[] = [];
  try {
    for (const url of plan.urls) {
      let filename = seenUrls.get(url);
      if (!filename) {
        const { data, extension } = await downloadImage(url, options);
        const hash = digest(data);
        filename = hash + "." + extension;
        if (!files.has(filename)) files.set(filename, { hash, data, extension });
        seenUrls.set(url, filename);
      }
      localPaths.push("/assets/" + postId + "/" + filename);
    }
    return {
      markdown: plan.rewrite(localPaths),
      files: [...files.values()],
      references: localPaths.length,
      duplicates: localPaths.length - files.size,
    };
  } catch (error) {
    if (error instanceof NotionError) throw error;
    throw new NotionError("Image processing failed.");
  }
}

function fdPath(directory: FileHandle, name: string): string {
  return `/proc/self/fd/${directory.fd}/${name}`;
}

export function fileStorageError(stage: string, error: unknown): NotionError {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  const suffix = typeof code === "string" && /^[A-Z][A-Z0-9_]{1,31}$/.test(code) ? " (" + code + ")" : "";
  return new NotionError(stage + suffix + ".");
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function openChildDirectory(parent: FileHandle, name: string): Promise<FileHandle> {
  const path = fdPath(parent, name);
  await mkdir(path).catch((error: unknown) => {
    if (!hasCode(error, "EEXIST")) throw error;
  });
  return open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
}

async function existingMatches(directory: FileHandle, name: string, image: ImageFile): Promise<boolean> {
  let file: FileHandle;
  try {
    file = await open(fdPath(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== image.data.length) {
      throw new NotionError("Existing image does not match its expected content.");
    }
    const contents = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < contents.length) {
      const { bytesRead } = await file.read(contents, length, contents.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== image.data.length || !contents.subarray(0, length).equals(image.data)) {
      throw new NotionError("Existing image does not match its expected content.");
    }
    return true;
  } finally {
    await file.close();
  }
}

export async function saveImages(repositoryRoot: string, postId: string, files: readonly ImageFile[]): Promise<{ created: number; reused: number }> {
  if (!isPostId(postId) || files.some((file) =>
    !isPostId(file.hash) || file.data.length > maxBytes || digest(file.data) !== file.hash ||
    !Object.hasOwn(mime, file.extension) || imageExtension(file.data, mime[file.extension]) !== file.extension)) {
    throw new NotionError("Invalid image asset for storage.");
  }
  if (files.length === 0) return { created: 0, reused: 0 };

  const directories: FileHandle[] = [];
  const temporary: string[] = [];
  let stage = "open repository root";
  try {
    const rootPath = resolve(repositoryRoot);
    if (await realpath(rootPath) !== rootPath) throw new NotionError("Unsafe image storage root.");
    const root = await open(rootPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    directories.push(root);
    if (await realpath(`/proc/self/fd/${root.fd}`) !== rootPath) throw new NotionError("Unsafe image storage root.");
    stage = "open assets directory";
    const assets = await openChildDirectory(root, "assets");
    directories.push(assets);
    stage = "open post image directory";
    const post = await openChildDirectory(assets, postId);
    directories.push(post);

    const pending: { path: string; name: string; image: ImageFile }[] = [];
    for (const image of files) {
      const name = `${image.hash}.${image.extension}`;
      stage = "verify existing image";
      if (await existingMatches(post, name, image)) continue;
      const path = fdPath(post, `.image-${randomUUID()}.tmp`);
      stage = "write temporary image";
      const handle = await open(path, "wx");
      temporary.push(path);
      try {
        await handle.writeFile(image.data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      pending.push({ path, name, image });
    }
    let created = 0;
    for (const { path, name, image } of pending) {
      try {
        stage = "publish image";
        await link(path, fdPath(post, name));
        created++;
      } catch (error) {
        if (!hasCode(error, "EEXIST") || !await existingMatches(post, name, image)) throw error;
      }
    }
    return { created, reused: files.length - created };
  } catch (error) {
    if (error instanceof NotionError) throw error;
    throw fileStorageError("Image files could not be stored safely: " + stage, error);
  } finally {
    try {
      const cleanup = await Promise.allSettled(temporary.map((path) => unlink(path)));
      const failure = cleanup.find((result) => result.status === "rejected" && !hasCode(result.reason, "ENOENT"));
      if (failure?.status === "rejected") throw fileStorageError("Could not clean up temporary image", failure.reason);
    } finally {
      while (directories.length) await directories.pop()!.close();
    }
  }
}
