import * as cheerio from "cheerio";
import TurndownService from "turndown";

// HTML page → title + clean markdown of its main content. Strips site chrome, media,
// share/print widgets and empty sections, makes links absolute and promotes headings so
// the shallowest level is ##.

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });

export const DEFAULT_CONTENT_SELECTOR = "main, #content, article";

const CHROME = "script, style, nav, footer, header, noscript, template";
const MEDIA = "img, picture, figure, svg, video, audio, iframe, canvas, object, embed";
const INTERACTIVE = "button, form, dialog, [role=dialog], [hidden], [aria-hidden=true]";
// Share/print widgets often live inside the content region, with their own headings
const WIDGET_CLASS = /(^|[-_])(share|sharing|social|print|printsidebar|breadcrumbs?|cookie|newsletter)([-_]|$)/i;
const IMAGE_HREF = /\.(jpe?g|png|gif|webp|svg|avif|bmp|tiff?)$/i;

// Things that end up in <h1>/<title> but are never a page's title
const JUNK_TITLES = new Set([
  "print", "menu", "search", "contents", "start", "home", "log in", "sign in", "read more", "share", "close",
  "skriv ut", "meny", "sök", "innehåll", "startsida", "hem", "logga in", "läs mer", "dela", "stäng",
]);

export function isUsableTitle(title: string, siteNames: string[] = []): boolean {
  const t = title.replace(/\s+/g, " ").trim();
  if (t.length < 3 || t.length > 160) return false;
  const lower = t.toLowerCase();
  if (JUNK_TITLES.has(lower)) return false;
  return !siteNames.some((name) => lower === name.toLowerCase());
}

function siteNamesFor($: cheerio.CheerioAPI, pageUrl?: string): string[] {
  const names: string[] = [];
  const og = $('meta[property="og:site_name"]').attr("content")?.trim();
  if (og) names.push(og);
  if (pageUrl) {
    try {
      const host = new URL(pageUrl).hostname.replace(/^www\./, "");
      names.push(host, host.split(".")[0]);
    } catch {
      // not a URL
    }
  }
  return names;
}

/** "How it works - Example Site" → "How it works" */
function stripSiteSuffix(title: string, siteNames: string[]): string {
  const parts = title.split(/\s+[-–—|]\s+/);
  if (parts.length < 2) return title;
  const last = parts[parts.length - 1].trim().toLowerCase();
  const isSiteName = siteNames.some((n) => n.toLowerCase() === last) || last.length <= 40;
  return isSiteName ? parts.slice(0, -1).join(" - ") : title;
}

export function extractMarkdown(
  html: string,
  options: { contentSelector?: string; pageUrl?: string } = {},
): { title: string; markdown: string } {
  const contentSelector = options.contentSelector ?? DEFAULT_CONTENT_SELECTOR;
  const pageUrl = options.pageUrl;
  const $ = cheerio.load(html);
  const siteNames = siteNamesFor($, pageUrl);

  // Widgets first: a print sidebar's <h1> inside <main> would otherwise win the title
  $("[class]").each((_, el) => {
    const $el = $(el);
    const classes = ($el.attr("class") ?? "").split(/\s+/);
    if (!classes.some((c) => WIDGET_CLASS.test(c))) return;
    if ($el.is(`html, body, ${contentSelector}`) || $el.find(contentSelector).length > 0) return;
    $el.remove();
  });

  // The content region's own <h1>, read before <header> is stripped (some sites wrap it in one)
  const $scope = $(contentSelector).first();
  const contentH1 = $scope.length ? $scope.find("h1").first().text().trim() : "";

  $(`${CHROME}, ${MEDIA}, ${INTERACTIVE}`).remove();
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href") ?? "";
    try {
      const url = new URL(href, pageUrl ?? "https://x.invalid");
      if (IMAGE_HREF.test(url.pathname)) {
        $(el).remove();
        return;
      }
      if (pageUrl && (url.protocol === "https:" || url.protocol === "http:")) $(el).attr("href", url.href);
    } catch {
      // unparseable href
    }
  });

  const candidates = [
    contentH1,
    $('meta[property="og:title"]').attr("content") ?? "",
    stripSiteSuffix($("title").first().text().trim(), siteNames),
    $("h1").first().text(),
  ].map((c) => c.replace(/\s+/g, " ").trim());
  const title = candidates.find((c) => isUsableTitle(c, siteNames)) ?? "";

  const $content = $(contentSelector).first();
  const inner = $content.length ? ($content.html() ?? "") : ($("body").html() ?? "");
  return { title, markdown: cleanMarkdown(turndown.turndown(inner)) };
}

const headingLevel = (line: string) => line.match(/^(#{2,6})\s/)?.[1].length ?? 0;

function cleanMarkdown(markdown: string): string {
  const lines = markdown
    .split("\n")
    // client-side widgets some CMSes render as a literal placeholder
    .filter((line) => line.trim().replace(/\\/g, "") !== "[object Object]")
    // the title is shown separately
    .filter((line) => !/^#\s/.test(line));
  return promoteHeadings(dropEmptySections(lines)).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Shift headings up so the shallowest level present becomes ## (some pages start at ###). */
function promoteHeadings(lines: string[]): string[] {
  const levels = lines.map(headingLevel).filter(Boolean);
  if (levels.length === 0) return lines;
  const shift = Math.min(...levels) - 2;
  if (shift <= 0) return lines;
  return lines.map((line) => {
    const level = headingLevel(line);
    return level ? `${"#".repeat(level - shift)}${line.slice(level)}` : line;
  });
}

/** A heading with nothing under it (its media was stripped) would be an empty section. */
function dropEmptySections(lines: string[]): string[] {
  return lines.filter((line, i) => {
    const level = headingLevel(line);
    if (!level) return true;
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].trim()) continue;
      const next = headingLevel(lines[j]);
      if (!next) return true;
      return next > level;
    }
    return false;
  });
}
