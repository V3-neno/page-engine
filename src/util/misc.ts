import { createHash } from "node:crypto";

export const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The first {...} block in a model answer, parsed. Null when there is none or it doesn't parse. */
export function extractJson(text: string): Record<string, unknown> | null {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed: unknown = JSON.parse(match[0]);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Lowercased host, no trailing slash, no fragment: for comparing URLs. */
export function canonicalUrl(url: URL): string {
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : "";
  return `${url.protocol}//${url.hostname.toLowerCase()}${path}${url.search}`;
}

export function normalizeDomain(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, "");
}
