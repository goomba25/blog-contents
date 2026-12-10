import { setTimeout as sleep } from "node:timers/promises";

const apiVersion = "2026-03-11";
const uuidPattern = /^(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i;

export class NotionError extends Error {}

export interface NotionConfig {
  token: string;
  dataSourceId: string;
}

export function readNotionConfig(env = process.env): NotionConfig {
  const token = env.NOTION_TOKEN?.trim();
  const dataSourceId = env.NOTION_DATA_SOURCE_ID?.trim();
  if (!token) throw new NotionError("NOTION_TOKEN is required.");
  if (!/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
    throw new NotionError("NOTION_TOKEN has an invalid format.");
  }
  if (!dataSourceId) throw new NotionError("NOTION_DATA_SOURCE_ID is required.");
  if (!isId(dataSourceId)) throw new NotionError("NOTION_DATA_SOURCE_ID must be a UUID.");
  return { token, dataSourceId };
}

type PageProperty =
  | { type: "title" | "rich_text"; text: string }
  | { type: "date"; start: string | null; end: string | null; timeZone: string | null }
  | { type: "select"; name: string | null }
  | { type: "multi_select"; names: string[] }
  | { type: "other" };

export interface NotionPage {
  id: string;
  properties: Record<string, PageProperty>;
  createdTime: string;
  lastEditedTime: string;
  title: string;
  category: string | null;
  tags: string[];
}

type PageResult = { page: NotionPage } | { error: NotionError; pageId?: string };

interface QueryResult {
  pages: PageResult[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface PageMarkdown {
  markdown: string;
  truncated: false;
  unknownBlockIds: [];
}

function isId(value: unknown): value is string {
  return typeof value === "string" && uuidPattern.test(value);
}

function sameId(actual: unknown, expected: string): boolean {
  const normalize = (id: string) => id.replaceAll("-", "").toLowerCase();
  return isId(actual) && normalize(actual) === normalize(expected);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalidResponse(resource: string): NotionError {
  return new NotionError(`Invalid Notion ${resource} response.`);
}

function readProperty(value: unknown): PageProperty {
  if (!isRecord(value) || typeof value.type !== "string") {
    throw invalidResponse("page property");
  }
  const data = value[value.type];
  switch (value.type) {
    case "title":
    case "rich_text":
      if (!Array.isArray(data)) throw invalidResponse("text property");
      return {
        type: value.type,
        text: data.map((fragment: unknown) => {
          if (!isRecord(fragment) || typeof fragment.plain_text !== "string") {
            throw invalidResponse("text property");
          }
          return fragment.plain_text;
        }).join(""),
      };
    case "date":
      if (data === null) return { type: "date", start: null, end: null, timeZone: null };
      if (!isRecord(data) || typeof data.start !== "string"
        || (data.end != null && typeof data.end !== "string")
        || (data.time_zone != null && typeof data.time_zone !== "string")) {
        throw invalidResponse("date property");
      }
      return { type: "date", start: data.start, end: data.end ?? null, timeZone: data.time_zone ?? null };
    case "select":
      if (data === null) return { type: "select", name: null };
      if (!isRecord(data) || typeof data.name !== "string") {
        throw invalidResponse("select property");
      }
      return { type: "select", name: data.name };
    case "multi_select":
      if (!Array.isArray(data)) throw invalidResponse("multi-select property");
      return {
        type: "multi_select",
        names: data.map((option: unknown) => {
          if (!isRecord(option) || typeof option.name !== "string") {
            throw invalidResponse("multi-select property");
          }
          return option.name;
        }),
      };
    default:
      return { type: "other" };
  }
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value)
    && Number.isFinite(Date.parse(value));
}

function readPage(value: unknown): NotionPage {
  if (!isRecord(value) || value.object !== "page" || !isId(value.id)
    || !isTimestamp(value.created_time) || !isTimestamp(value.last_edited_time)
    || !isRecord(value.properties)) {
    throw invalidResponse("page");
  }
  const properties = Object.fromEntries(Object.entries(value.properties)
    .map(([name, property]) => [name, readProperty(property)]));
  const title = Object.values(properties).find((property) => property.type === "title");
  if (title?.type !== "title") throw invalidResponse("page title");
  const { category, tags } = properties;
  if (category !== undefined && category.type !== "select") {
    throw invalidResponse("category property");
  }
  if (tags !== undefined && tags.type !== "multi_select") {
    throw invalidResponse("tags property");
  }
  return {
    id: value.id,
    createdTime: value.created_time,
    lastEditedTime: value.last_edited_time,
    properties,
    title: title.text,
    category: category?.name ?? null,
    tags: tags?.names ?? [],
  };
}

function readQueryResult(value: unknown): QueryResult {
  if (!isRecord(value) || value.object !== "list" || !Array.isArray(value.results)
    || typeof value.has_more !== "boolean"
    || (value.next_cursor !== null && typeof value.next_cursor !== "string")
    || (value.has_more ? !value.next_cursor : value.next_cursor !== null)) {
    throw invalidResponse("query");
  }
  if (value.request_status !== undefined) {
    if (!isRecord(value.request_status)) throw invalidResponse("query status");
    if (value.request_status.type === "incomplete") {
      throw new NotionError("Notion returned an incomplete page list.");
    }
    if (value.request_status.type !== "complete") throw invalidResponse("query status");
  }

  const pages = value.results
    .filter((result: unknown) => !(isRecord(result) && result.object === "data_source" && isId(result.id)))
    .map((result: unknown): PageResult => {
      try {
        return { page: readPage(result) };
      } catch (error) {
        if (!(error instanceof NotionError)) throw error;
        const pageId = isRecord(result) && result.object === "page" && isId(result.id) ? result.id : undefined;
        return { error, pageId };
      }
    });
  return { pages, hasMore: value.has_more, nextCursor: value.next_cursor };
}

function httpError(status: number): NotionError {
  switch (status) {
    case 400: return new NotionError("Notion rejected the request or identifier (HTTP 400).");
    case 401: return new NotionError("Notion authentication failed (HTTP 401).");
    case 403: return new NotionError("Notion read permission is missing (HTTP 403).");
    case 404: return new NotionError("Notion resource was not found or is not shared (HTTP 404).");
    case 429: return new NotionError("Notion request limit exceeded (HTTP 429).");
    default: return new NotionError(`Notion request failed (HTTP ${status}).`);
  }
}

function retryDelay(response: Response, attempt: number): number {
  const header = response.headers.get("Retry-After");
  if (response.status !== 429 || header === null) return 250 * 2 ** attempt;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 250 * 2 ** attempt;
}

interface ClientOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export class NotionClient {
  readonly #config: NotionConfig;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #timeoutMs: number;

  constructor(config: NotionConfig, options: ClientOptions = {}) {
    this.#config = readNotionConfig({
      NOTION_TOKEN: config.token,
      NOTION_DATA_SOURCE_ID: config.dataSourceId,
    });
    this.#fetch = options.fetch ?? fetch;
    this.#sleep = options.sleep ?? sleep;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
  }

  async #request(path: string, body?: Record<string, unknown>): Promise<unknown> {
    const options: RequestInit = {
      method: body ? "POST" : "GET",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${this.#config.token}`,
        "Notion-Version": apiVersion,
        ...(body && { "Content-Type": "application/json" }),
      },
      body: body && JSON.stringify(body),
    };

    for (let attempt = 0; ; attempt++) {
      const signal = AbortSignal.timeout(this.#timeoutMs);
      let failure: NotionError;
      let delay = 250 * 2 ** attempt;
      try {
        const response = await this.#fetch(`https://api.notion.com/v1${path}`, { ...options, signal });
        if (response.ok) return await response.json();
        failure = httpError(response.status);
        void response.body?.cancel().catch(() => {});
        if (![429, 500, 502, 503, 504, 529].includes(response.status)) throw failure;
        delay = retryDelay(response, attempt);
      } catch (error) {
        if (error instanceof NotionError) throw error;
        if (signal.aborted) failure = new NotionError("Notion request timed out.");
        else if (error instanceof SyntaxError) throw invalidResponse("JSON");
        else failure = new NotionError("Notion network request failed.");
      }

      if (attempt >= 2 || delay > 30_000) throw failure;
      await this.#sleep(delay);
    }
  }

  async retrieveDataSource(): Promise<{ id: string }> {
    const id = this.#config.dataSourceId;
    const result = await this.#request(`/data_sources/${id}`);
    if (!isRecord(result) || result.object !== "data_source" || !sameId(result.id, id)) {
      throw invalidResponse("data source");
    }
    return { id };
  }

  async listPages(): Promise<NotionPage[]> {
    return (await this.listPageResults()).map((result) => {
      if ("error" in result) throw result.error;
      return result.page;
    });
  }

  async listPageResults(): Promise<PageResult[]> {
    const pages: PageResult[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    for (;;) {
      const result = readQueryResult(await this.#request(
        `/data_sources/${this.#config.dataSourceId}/query`,
        { page_size: 100, ...(cursor && { start_cursor: cursor }) },
      ));
      pages.push(...result.pages);
      if (!result.hasMore) return pages;
      cursor = result.nextCursor;
      if (!cursor || seenCursors.has(cursor)) throw invalidResponse("pagination");
      seenCursors.add(cursor);
    }
  }

  async retrievePageMarkdown(pageId: string): Promise<PageMarkdown> {
    if (!isId(pageId)) throw new NotionError("Notion Page ID must be a UUID.");
    const result = await this.#request(`/pages/${pageId}/markdown`);
    if (!isRecord(result) || result.object !== "page_markdown" || !sameId(result.id, pageId)
      || typeof result.markdown !== "string" || typeof result.truncated !== "boolean"
      || !Array.isArray(result.unknown_block_ids) || !result.unknown_block_ids.every(isId)) {
      throw invalidResponse("Markdown");
    }
    if (result.truncated || result.unknown_block_ids.length > 0) {
      throw new NotionError("Notion returned incomplete Markdown (truncation or unknown blocks).");
    }
    return { markdown: result.markdown, truncated: false, unknownBlockIds: [] };
  }
}
