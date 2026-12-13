import type {
  PaperHistoryRecord,
  PaperSummary,
  PdfSource,
  PositionedMineruBlock,
  ReaderSettings,
  SummaryBlockInput,
  WorkspaceItem,
} from '../../types/reader.ts';
import {
  buildMineruCachePathCandidates,
  guessSiblingMarkdownPath,
} from '../../utils/mineruCache.ts';
import { getPdfSourceSignature } from '../pdf/pdfDocumentSource.ts';
import { isMineruHtmlDocument } from './documentReaderCache.ts';

type ReadLocalTextFileIfExists = (path: string) => Promise<string | null>;
type BuildMineruMarkdownDocument = (
  blocks: PositionedMineruBlock[],
  mineruPath?: string,
) => string;
type Localize = (zh: string, en: string) => string;

// Hash exactly the context selected by documentContext() in aiCommands.cjs.
// A path, a file length and a block count can all survive a document edit.
export async function buildPaperSummarySourceKey({
  item,
  promptVersion,
  summaryLanguage,
  summarySourceMode,
  documentText,
  blocks,
}: {
  item: WorkspaceItem;
  promptVersion: string;
  summaryLanguage: string;
  summarySourceMode: ReaderSettings['summarySourceMode'];
  documentText: string;
  blocks: SummaryBlockInput[];
}): Promise<string> {
  const text = documentText || blocks.map((block) => block.text).join('\n\n');
  if (!text.trim()) return '';

  const input = JSON.stringify([
    item.workspaceId, item.itemKey, promptVersion, summarySourceMode, summaryLanguage,
    item.title, item.creators || null, item.year || null, text,
  ]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return 'overview-v2:' + Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('');
}

export async function resolveCachedOverview({
  sourceKey,
  legacyKey,
  history,
  memory,
  read,
  automatic,
}: {
  sourceKey: string;
  legacyKey: string;
  history: Pick<PaperHistoryRecord, 'paperSummary' | 'paperSummarySourceKey'> | null;
  memory?: { summary: PaperSummary | null; sourceKey: string } | null;
  read: (key: string) => Promise<PaperSummary | null>;
  automatic: boolean;
}): Promise<{ summary: PaperSummary | null; needsReview: boolean }> {
  if (!sourceKey) return { summary: null, needsReview: true };

  const summary =
    (memory?.sourceKey === sourceKey && memory.summary) ||
    (history?.paperSummarySourceKey === sourceKey && history.paperSummary) ||
    await read(sourceKey);

  // Older caches can block an automatic resubmission. They can never supply
  // the overview because they do not prove which text the model saw.
  const needsReview = automatic && !summary && Boolean(
    memory?.summary || history?.paperSummary || (legacyKey && await read(legacyKey)),
  );
  return { summary, needsReview };
}

export function overviewReviewMessage(l: Localize) {
  return l(
    '无法确认已有概览与当前内容一致。请核对来源后手动生成概览。',
    'The saved overview could not be verified. Check the source and generate the overview manually.',
  );
}

// Used only to detect a pre-upgrade cache, never to restore or save content.
export function buildLegacyReaderSummaryKey({
  item,
  promptVersion,
  summaryLanguage,
  summarySourceMode,
  pdfSource,
  pdfPath,
  currentPdfName,
  mineruPath,
  currentJsonName,
  blockCount,
}: {
  item: WorkspaceItem | null | undefined;
  promptVersion: string;
  summaryLanguage: string;
  summarySourceMode: ReaderSettings['summarySourceMode'];
  pdfSource: PdfSource;
  pdfPath: string;
  currentPdfName: string;
  mineruPath: string;
  currentJsonName: string;
  blockCount: number;
}): string {
  if (!item) {
    return '';
  }

  if (summarySourceMode === 'pdf-text') {
    if (!pdfSource) {
      return '';
    }

    return `${item.itemKey}::${promptVersion}::${summaryLanguage}::pdf-text::${getPdfSourceSignature(pdfSource, pdfPath || currentPdfName)}`;
  }

  if (!mineruPath && blockCount === 0) {
    return '';
  }

  return `${item.itemKey}::${promptVersion}::${summaryLanguage}::mineru-markdown::${mineruPath || currentJsonName}::${blockCount}`;
}

export function resolveMineruMarkdownCandidatePaths({
  item,
  mineruCacheDir,
  mineruPath,
}: {
  item: WorkspaceItem;
  mineruCacheDir: string;
  mineruPath: string;
}): string[] {
  const candidatePaths = new Set<string>();

  if (mineruPath.trim() && !mineruPath.startsWith('cloud:')) {
    candidatePaths.add(guessSiblingMarkdownPath(mineruPath));
  }

  if (mineruCacheDir.trim()) {
    for (const cachePaths of buildMineruCachePathCandidates(mineruCacheDir.trim(), item)) {
      candidatePaths.add(cachePaths.markdownPath);
    }
  }

  return Array.from(candidatePaths);
}

export async function loadMineruMarkdownDocument({
  item,
  flatBlocks,
  mineruPath,
  mineruCacheDir,
  readText,
  buildFallbackMarkdown,
  l,
}: {
  item: WorkspaceItem;
  flatBlocks: PositionedMineruBlock[];
  mineruPath: string;
  mineruCacheDir: string;
  readText: ReadLocalTextFileIfExists;
  buildFallbackMarkdown: BuildMineruMarkdownDocument;
  l: Localize;
}): Promise<string> {
  const candidatePaths = resolveMineruMarkdownCandidatePaths({
    item,
    mineruCacheDir,
    mineruPath,
  });

  for (const candidatePath of candidatePaths) {
    try {
      const markdownText = await readText(candidatePath);
      if (!markdownText) continue;

      if (markdownText.trim() && !isMineruHtmlDocument(markdownText)) {
        return markdownText;
      }
    } catch {
      continue;
    }
  }

  const fallbackMarkdown = buildFallbackMarkdown(flatBlocks, mineruPath);

  if (fallbackMarkdown.trim()) {
    return fallbackMarkdown;
  }

  throw new Error(
    l(
      '请先加载 MinerU 的 full.md，再使用 MinerU Markdown 作为概览来源。',
      'Load MinerU full.md before using MinerU Markdown as the overview source.',
    ),
  );
}
