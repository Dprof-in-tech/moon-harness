/**
 * Knowledge wiki: markdown pages under `knowledge/` that the assistant can
 * read. The router picks pages by description; selected pages are injected
 * into the answering prompt. SQL sources can pin pages via `knowledgePages`.
 *
 * A page is any `.md` file with frontmatter containing `description:`.
 * Its key is the file name without the extension.
 */

import fs from "node:fs";
import path from "node:path";
import { domainPack } from "@/domain";

export interface KnowledgePage {
  /** Repo-relative path. */
  path: string;
  description: string;
}

const MAX_PAGE_CHARS = 3500;
const MAX_TOTAL_CHARS = 10_000;

function parseFrontmatter(markdown: string): {
  attrs: Record<string, string>;
  body: string;
} {
  const match = markdown.match(/^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/);
  if (!match) return { attrs: {}, body: markdown };
  const attrs: Record<string, string> = {};
  for (const line of (match[1] ?? "").split("\n")) {
    const idx = line.indexOf(":");
    if (idx > 0) attrs[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return { attrs, body: match[2] ?? "" };
}

/** Scan a directory tree for pages that declare a description. */
export function scanKnowledgeDir(
  rootDir: string,
  relativeTo = process.cwd(),
): Record<string, KnowledgePage> {
  const catalog: Record<string, KnowledgePage> = {};
  if (!fs.existsSync(rootDir)) return catalog;

  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".md")) continue;
      if (entry.name.toLowerCase() === "readme.md") continue;
      const { attrs } = parseFrontmatter(fs.readFileSync(full, "utf8"));
      const description = attrs.description?.replace(/^["']|["']$/g, "");
      if (!description) continue;
      let key = entry.name.slice(0, -3).toLowerCase();
      if (catalog[key]) {
        key = `${path.basename(dir).toLowerCase()}-${key}`;
      }
      catalog[key] = { path: path.relative(relativeTo, full), description };
    }
  };
  walk(rootDir);
  return catalog;
}

let cachedCatalog: Record<string, KnowledgePage> | null = null;

export function getKnowledgeCatalog(): Record<string, KnowledgePage> {
  if (!cachedCatalog) {
    const dir = path.join(
      process.cwd(),
      domainPack.knowledge?.dir ?? "knowledge",
    );
    cachedCatalog = scanKnowledgeDir(dir);
  }
  return cachedCatalog;
}

/** Test hook: drop the cached catalog. */
export function resetKnowledgeCatalog(): void {
  cachedCatalog = null;
}

function readPage(relPath: string, maxChars: number): string | null {
  const full = path.join(process.cwd(), relPath);
  if (!fs.existsSync(full)) return null;
  const body = parseFrontmatter(fs.readFileSync(full, "utf8")).body.trim();
  if (body.length <= maxChars) return body;
  return `${body.slice(0, maxChars).trim()}\n\n[... truncated; full page: ${relPath}]`;
}

/**
 * Content of the given pages as one prompt block. Returns "" when no page
 * resolves, so callers can drop the block entirely.
 */
export function buildKnowledgeBlock(
  pageKeys: string[],
  catalog: Record<string, KnowledgePage> = getKnowledgeCatalog(),
): string {
  const sections: string[] = [];
  let total = 0;

  for (const key of pageKeys) {
    const entry = catalog[key];
    if (!entry || total >= MAX_TOTAL_CHARS) continue;
    const content = readPage(
      entry.path,
      Math.min(MAX_PAGE_CHARS, MAX_TOTAL_CHARS - total),
    );
    if (!content) continue;
    sections.push(`### ${key}\n${content}`);
    total += content.length;
  }

  if (sections.length === 0) return "";

  const guidance = domainPack.knowledge?.guidance?.trim();
  return [
    "KNOWLEDGE BASE PAGES (authoritative for how things work; read before answering):",
    ...(guidance ? [guidance] : []),
    "",
    sections.join("\n\n"),
  ].join("\n");
}

/** Numbered "key: description" list for the router prompt. "" when empty. */
export function describeKnowledgeCatalog(
  catalog: Record<string, KnowledgePage> = getKnowledgeCatalog(),
): string {
  return Object.entries(catalog)
    .map(([key, entry], i) => `${i + 1}. ${key}: ${entry.description}`)
    .join("\n");
}
