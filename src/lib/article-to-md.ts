/**
 * Convert an X (Twitter) Article response from twitterapi.io into Markdown.
 *
 * X uses draft.js-style content blocks, each with a `type` and `text`.
 * Standard block types observed: unstyled, header-one/two/three,
 * unordered-list-item, ordered-list-item, blockquote, code-block, atomic.
 *
 * Unknown types fall back to plain text so we never silently drop content.
 */

interface ArticleContentBlock {
  type?: string;
  text?: string;
  // X sometimes attaches media metadata on atomic blocks
  data?: Record<string, unknown>;
  entityMap?: Record<string, unknown>;
}

interface ArticleAuthor {
  userName?: string;
  name?: string;
}

export interface ArticlePayload {
  id?: string;
  title?: string;
  preview_text?: string;
  cover_media_img_url?: string | null;
  createdAt?: string;
  author?: ArticleAuthor;
  contents?: ArticleContentBlock[];
}

export interface ArticleApiResponse {
  article?: ArticlePayload | null;
  status?: string;
  msg?: string;
}

/**
 * Render a single content block into Markdown.
 */
function renderBlock(block: ArticleContentBlock): string {
  const text = (block.text ?? "").trim();
  const type = block.type ?? "unstyled";

  if (!text && type !== "atomic" && type !== "divider") return "";

  switch (type) {
    case "header-one":
      return `## ${text}`;
    case "header-two":
      return `### ${text}`;
    case "header-three":
      return `#### ${text}`;
    case "unordered-list-item":
      return `- ${text}`;
    case "ordered-list-item":
      return `1. ${text}`;
    case "blockquote":
      return `> ${text}`;
    case "code-block":
      return "```\n" + text + "\n```";
    case "atomic": {
      // Atomic blocks typically wrap media — try to extract a URL from data.
      const url =
        (block.data?.["src"] as string | undefined) ??
        (block.data?.["url"] as string | undefined) ??
        (block.data?.["mediaUrl"] as string | undefined);
      if (url) return `![](${url})`;
      return text ? text : "";
    }
    case "divider":
      return "---";
    case "unstyled":
    default:
      // Preserve internal newlines as soft line breaks.
      return text;
  }
}

/**
 * Convert an X Article API response into a Markdown string with front-matter-style
 * header (title, author, date, source URL).
 */
export function articleToMarkdown(
  resp: ArticleApiResponse,
  opts: { tweetId?: string } = {},
): string {
  const article = resp.article;
  if (!article) {
    const why = resp.msg ?? resp.status ?? "no article in response";
    throw new Error(`No article available: ${why}`);
  }

  const lines: string[] = [];

  // Header
  if (article.title) lines.push(`# ${article.title}`, "");

  const meta: string[] = [];
  const handle = article.author?.userName;
  if (handle) meta.push(`Author: [@${handle}](https://x.com/${handle})`);
  else if (article.author?.name) meta.push(`Author: ${article.author.name}`);
  if (article.createdAt) meta.push(`Date: ${article.createdAt}`);
  if (opts.tweetId && handle) {
    meta.push(`Source: https://x.com/${handle}/status/${opts.tweetId}`);
  } else if (opts.tweetId) {
    meta.push(`Source: https://x.com/i/web/status/${opts.tweetId}`);
  }
  if (meta.length > 0) {
    lines.push(`> ${meta.join(" · ")}`, "");
  }

  if (article.cover_media_img_url) {
    lines.push(`![cover](${article.cover_media_img_url})`, "");
  }

  // Body — render each block with a blank line between paragraphs.
  // Adjacent list items are joined without blanks for tighter lists.
  const blocks = article.contents ?? [];
  let prevType: string | null = null;
  for (const block of blocks) {
    const rendered = renderBlock(block);
    if (!rendered) continue;
    const isListItem =
      block.type === "unordered-list-item" || block.type === "ordered-list-item";
    const prevIsListItem =
      prevType === "unordered-list-item" || prevType === "ordered-list-item";
    if (lines.length > 0 && !(isListItem && prevIsListItem)) {
      lines.push("");
    }
    lines.push(rendered);
    prevType = block.type ?? null;
  }

  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}
