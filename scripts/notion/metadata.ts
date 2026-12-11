import { Document, isSeq, Scalar } from "yaml";
import { isPostId } from "./assets.js";
import { NotionError, type NotionPage } from "./client.js";

export interface PostMetadata {
  title: string;
  excerpt: string;
  date: string;
  category: string | null;
  tags: string[];
}

const seoulDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Seoul", dateStyle: "short" });

export function notionUpdatedDate(timestamp: string): string {
  const isoDate = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
    .exec(timestamp)?.[1];
  const instant = new Date(timestamp);
  if (!isoDate || isoDate.startsWith("0000") || !Number.isFinite(instant.getTime())
    || new Date(isoDate).toISOString().slice(0, 10) !== isoDate) {
    throw new NotionError("Invalid Notion last_edited_time.");
  }
  const updated = seoulDate.format(instant);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(updated)) throw new NotionError("Invalid Notion last_edited_time.");
  return updated;
}

export function extractMetadata(page: NotionPage): PostMetadata {
  if (typeof page.title !== "string" || !page.title.trim()) {
    throw new NotionError("A non-empty title is required.");
  }

  const { excerpt, date } = page.properties;
  if (excerpt !== undefined && excerpt.type !== "rich_text") {
    throw new NotionError("The excerpt property must be rich_text.");
  }
  if (date?.type !== "date" || date.start === null) {
    throw new NotionError("A populated date property of type date is required.");
  }
  if (date.end !== null || date.timeZone !== null) {
    throw new NotionError("The date property must contain a single date without a time or time zone.");
  }
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date.start) || date.start.startsWith("0000")) {
    throw new NotionError("The date property must use YYYY-MM-DD without a time.");
  }
  const day = new Date(`${date.start}T00:00:00.000Z`);
  if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date.start) {
    throw new NotionError("The date property must be a valid calendar date.");
  }

  return {
    title: page.title,
    excerpt: excerpt?.text ?? "",
    date: date.start,
    category: page.category,
    tags: [...page.tags],
  };
}

function quoted(value: string): Scalar<string> {
  const scalar = new Scalar(value);
  scalar.type = Scalar.QUOTE_DOUBLE;
  return scalar;
}

export function createFrontmatter(
  { title, excerpt, date, category, tags }: PostMetadata,
  postId: string,
  updated?: string,
): string {
  if (!isPostId(postId)) throw new NotionError("Invalid Frontmatter post_id.");
  const document = new Document({
    title: quoted(title),
    excerpt: quoted(excerpt),
    date: quoted(date),
    category,
    tags,
    post_id: quoted(postId),
    ...(updated !== undefined && { updated: quoted(updated) }),
  }, { version: "1.1" });
  const tagSequence = document.get("tags", true);
  if (isSeq(tagSequence)) tagSequence.flow = true;
  return `---\n${document.toString({ directives: false, flowCollectionPadding: false, lineWidth: 0 })}---\n`;
}
