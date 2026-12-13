import type { MineruPage, PaperSummary, PdfSource, WorkspaceItem } from '../../types/reader.ts';
import {
  buildMineruCachePathCandidates,
  buildMineruSummaryCachePathCandidates,
  getMineruJsonPathCandidates,
  guessSiblingJsonPaths,
  guessSiblingMarkdownPath,
} from '../../utils/mineruCache.ts';
import { isMineruCacheManifest } from './documentReaderManifest.ts';
type Localize = (zh: string, en: string) => string;

type ReadLocalTextFileIfExists = (path: string) => Promise<string | null>;
type LoadPdfBinary = (source: PdfSource) => Promise<Uint8Array | null>;
type ParseMineruPages = (payload: string | unknown) => MineruPage[];
type ParseMineruMarkdownPages = (markdownText: string) => MineruPage[];
type SummaryCacheEnvelope = {
  sourceKey: string;
  summary: PaperSummary;
};

export type MineruParseRequest = 'auto' | 'lightweight' | 'precise';

interface MineruCandidate {
  path: string;
  format: 'json' | 'markdown';
  sibling: boolean;
}

export interface SavedMineruPagesResult extends MineruCandidate {
  pages: MineruPage[];
  text: string;
  message: string;
}

export function isMatchingSummaryCacheEnvelope(
  value: unknown,
  sourceKey: string,
): value is SummaryCacheEnvelope {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value as Partial<SummaryCacheEnvelope>).sourceKey === sourceKey &&
      (value as Partial<SummaryCacheEnvelope>).summary,
  );
}

export async function loadSavedSummaryCache({
  item,
  mineruCacheDir,
  sourceKey,
  readText,
}: {
  item: WorkspaceItem;
  mineruCacheDir: string;
  sourceKey: string;
  readText: ReadLocalTextFileIfExists;
}): Promise<PaperSummary | null> {
  if (!mineruCacheDir.trim() || !sourceKey.trim()) {
    return null;
  }

  const candidatePaths = buildMineruSummaryCachePathCandidates(
    mineruCacheDir.trim(),
    item,
    sourceKey,
  );

  for (const candidatePath of candidatePaths) {
    try {
      const raw = await readText(candidatePath);
      if (!raw) continue;

      const parsed = JSON.parse(raw);

      if (!isMatchingSummaryCacheEnvelope(parsed, sourceKey)) {
        continue;
      }

      return parsed.summary;
    } catch {
      continue;
    }
  }

  return null;
}

export function mineruOutputCandidates(
  item: WorkspaceItem,
  mineruCacheDir: string,
  siblingPdfPath?: string | null,
): MineruCandidate[] {
  const root = mineruCacheDir.trim();
  const caches = root ? buildMineruCachePathCandidates(root, item) : [];
  const seen = new Set<string>();
  const results: MineruCandidate[] = [];
  const add = (path: string, format: MineruCandidate['format'], sibling = false) => {
    if (seen.has(path)) return;
    seen.add(path);
    results.push({ path, format, sibling });
  };

  // Check every enabled JSON source before falling back to coordinate-free text.
  for (const cache of caches) {
    for (const path of getMineruJsonPathCandidates(cache)) add(path, 'json');
  }
  if (siblingPdfPath) {
    for (const path of guessSiblingJsonPaths(siblingPdfPath)) add(path, 'json', true);
  }
  for (const cache of caches) add(cache.markdownPath, 'markdown');
  if (siblingPdfPath) add(guessSiblingMarkdownPath(siblingPdfPath), 'markdown', true);
  return results;
}

// Older downloads can contain a complete server error page. Inline HTML tables
// are legitimate Markdown and should still be available to the reader.
export function isMineruHtmlDocument(text: string): boolean {
  return /^\s*(?:<!doctype\s+html\b|<html\b)/i.test(text);
}

function restoredMessage(item: WorkspaceItem, candidate: MineruCandidate, l: Localize) {
  if (candidate.sibling) {
    const format = candidate.format === 'markdown' ? 'Markdown' : 'JSON';
    return l(
      `已自动加载《${item.title}》同目录的 MinerU ${format}`,
      `Automatically loaded the MinerU ${format} next to "${item.title}"`,
    );
  }
  return candidate.format === 'markdown'
    ? l(
        `已从本地 MinerU Markdown 恢复《${item.title}》的结构块`,
        `Restored structured blocks for "${item.title}" from local MinerU Markdown`,
      )
    : l(
        `已从本地缓存恢复《${item.title}》的解析结果`,
        `Restored the parsing result for "${item.title}" from the local cache`,
      );
}

export async function loadSavedMineruPages({
  item,
  mineruCacheDir,
  siblingPdfPath,
  l,
  readText,
  parsePages,
  parseMarkdownPages,
  parseRequest,
  isCurrent,
}: {
  item: WorkspaceItem;
  mineruCacheDir: string;
  siblingPdfPath?: string | null;
  l: Localize;
  readText: ReadLocalTextFileIfExists;
  parsePages: ParseMineruPages;
  parseMarkdownPages?: ParseMineruMarkdownPages;
  // Omit for a read-only restore. Only an explicit precision request bypasses Markdown.
  parseRequest?: MineruParseRequest;
  isCurrent?: () => boolean;
}): Promise<SavedMineruPagesResult | null> {
  let unusable = false;
  for (const candidate of mineruOutputCandidates(item, mineruCacheDir, siblingPdfPath)) {
    if (isCurrent && !isCurrent()) return null;
    const markdown = candidate.format === 'markdown';
    if (markdown && parseRequest === 'precise') continue;
    const parse = markdown ? parseMarkdownPages : parsePages;
    if (!parse) continue;
    try {
      const text = await readText(candidate.path);
      if (isCurrent && !isCurrent()) return null;
      if (!text?.trim()) continue;

      if (markdown && isMineruHtmlDocument(text)) {
        unusable = true;
        continue;
      }
      const pages = parse(markdown ? text : text.trim());
      if (pages.some((page) => page.length > 0)) {
        return { ...candidate, text, pages, message: restoredMessage(item, candidate, l) };
      }
      // A user can retry an empty parse. Do not repeat it in the background.
      if (parseRequest === 'auto') unusable = true;
    } catch {
      // A later candidate may still contain usable blocks.
      unusable = true;
    }
  }

  if (parseRequest && unusable) {
    // Do not turn a local read failure into a new upload.
    throw new Error(l(
      '本地 MinerU 结果无法读取或没有可用内容。请检查本地文件后重试。',
      'Local MinerU results could not be read or had no usable blocks. Check the files and retry.',
    ));
  }
  return null;
}

export async function resolveSavedPdfPath({
  item,
  mineruCacheDir,
  readText,
  loadPdf,
}: {
  item: WorkspaceItem;
  mineruCacheDir: string;
  readText: ReadLocalTextFileIfExists;
  loadPdf: LoadPdfBinary;
}): Promise<string | null> {
  if (!mineruCacheDir.trim()) {
    return null;
  }

  const candidateCaches = buildMineruCachePathCandidates(mineruCacheDir.trim(), item);

  for (const cachePaths of candidateCaches) {
    try {
      const manifestText = await readText(cachePaths.manifestPath);
      if (!manifestText) continue;

      const parsed = JSON.parse(manifestText);

      if (!isMineruCacheManifest(parsed) || !parsed.pdfPath.trim()) {
        continue;
      }

      try {
        await loadPdf({ kind: 'local-path', path: parsed.pdfPath } satisfies PdfSource);
        return parsed.pdfPath;
      } catch {
        continue;
      }
    } catch {
      continue;
    }
  }

  return null;
}
