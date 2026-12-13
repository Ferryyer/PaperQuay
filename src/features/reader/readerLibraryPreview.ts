import {
  readLocalBinaryFile,
  readLocalTextFile,
  readLocalTextFileIfExists,
  writeLocalTextFile,
} from '../../services/desktop';
import {
  buildMineruMarkdownDocument,
  buildSummaryBlockInputs,
  extractPdfTextByPdfJs,
  SUMMARY_PROMPT_VERSION,
} from '../../services/summarySource';
import { resolveSummaryOutputLanguage } from '../../services/summaryLanguage';
import {
  flattenMineruPages,
  parseMineruMarkdownPages,
  parseMineruPages,
} from '../../services/mineru';
import type {
  PaperSummary,
  PositionedMineruBlock,
  ReaderSettings,
  TranslationMap,
  WorkspaceItem,
} from '../../types/reader';
import { getFileNameFromPath } from '../../utils/text';
import {
  buildMineruCachePaths,
  buildMineruSummaryCachePath,
} from '../../utils/mineruCache';
import {
  type LibraryPreviewLoadResult,
  type MineruCacheManifest,
  type SummaryCacheEnvelope,
} from './readerShared';
import {
  isMineruHtmlDocument,
  loadSavedSummaryCache,
  loadSavedMineruPages,
  mineruOutputCandidates,
  type MineruParseRequest,
  type SavedMineruPagesResult,
} from './documentReaderCache';
import { buildPaperSummarySourceKey } from './documentReaderSummarySource';
import { writeTranslationCache } from './readerTranslationCache';

type LocaleTextFn = (zh: string, en: string) => string;

export type FindExistingMineruOutput = (
  item: WorkspaceItem,
  request: MineruParseRequest,
) => Promise<Pick<SavedMineruPagesResult, 'path' | 'pages'> | null>;

type OutputSettings = Pick<ReaderSettings, 'autoLoadSiblingJson' | 'mineruCacheDir'>;

type PreviewSummaryRequest = {
  summaryInputs: ReturnType<typeof buildSummaryBlockInputs>;
  sourceKey: string;
  legacyKey: string;
  documentText: string;
  errorMessage: string;
};

function outputCandidates(item: WorkspaceItem, settings: OutputSettings) {
  return mineruOutputCandidates(
    item, settings.mineruCacheDir, settings.autoLoadSiblingJson ? item.localPdfPath : null,
  );
}

// This is a presence hint for the library list. Avoid parsing the whole library
// on startup. Actions and previews verify the actual blocks before using them.
export async function hasExistingMineruOutput(item: WorkspaceItem, options: OutputSettings): Promise<boolean> {
  for (const { path, format } of outputCandidates(item, options)) {
    try {
      const text = await readLocalTextFileIfExists(path);
      if (text?.trim() && (format !== 'markdown' || !isMineruHtmlDocument(text))) return true;
    } catch {
      continue;
    }
  }
  return false;
}

export function readExistingMineruOutput(
  item: WorkspaceItem,
  settings: OutputSettings,
  l: LocaleTextFn,
  parseRequest?: MineruParseRequest,
) {
  return loadSavedMineruPages({
    item,
    mineruCacheDir: settings.mineruCacheDir,
    siblingPdfPath: settings.autoLoadSiblingJson ? item.localPdfPath : null,
    l,
    readText: readLocalTextFileIfExists,
    parsePages: parseMineruPages,
    parseMarkdownPages: parseMineruMarkdownPages,
    parseRequest,
  });
}

export async function writeMineruParseCache({
  item,
  pdfPath,
  sourceKind,
  contentJsonText,
  middleJsonText,
  markdownText,
  batchId,
  dataId,
  fileName,
  zipEntries,
  mineruCacheDir,
}: {
  item: WorkspaceItem;
  pdfPath: string;
  sourceKind: MineruCacheManifest['sourceKind'];
  contentJsonText?: string | null;
  middleJsonText?: string | null;
  markdownText?: string | null;
  batchId?: string;
  dataId?: string;
  fileName?: string;
  zipEntries?: string[];
  mineruCacheDir: string;
}) {
  if (!mineruCacheDir.trim()) {
    return null;
  }

  const cachePaths = buildMineruCachePaths(mineruCacheDir.trim(), item);
  const writeTasks: Promise<void>[] = [];

  if (contentJsonText?.trim()) {
    writeTasks.push(writeLocalTextFile(cachePaths.contentJsonPath, contentJsonText));
  }

  if (middleJsonText?.trim()) {
    writeTasks.push(writeLocalTextFile(cachePaths.middleJsonPath, middleJsonText));
  }

  if (markdownText?.trim()) {
    writeTasks.push(writeLocalTextFile(cachePaths.markdownPath, markdownText));
  }

  const manifest: MineruCacheManifest = {
    version: 1,
    documentKey: item.itemKey,
    title: item.title,
    pdfPath,
    savedAt: new Date().toISOString(),
    sourceKind,
    batchId,
    dataId,
    fileName,
    zipEntries,
  };

  writeTasks.push(
    writeLocalTextFile(cachePaths.manifestPath, JSON.stringify(manifest, null, 2)),
  );

  await Promise.all(writeTasks);
  return cachePaths;
}

export async function loadReaderLibraryPreviewBlocks({
  item,
  settings,
  l,
  noJsonLoadedText,
  noPdfLoadedText,
  notLoadedText,
}: {
  item: WorkspaceItem;
  settings: OutputSettings;
  l: LocaleTextFn;
  noJsonLoadedText: string;
  noPdfLoadedText: string;
  notLoadedText: string;
}): Promise<LibraryPreviewLoadResult> {
  const pdfName = item.localPdfPath ? getFileNameFromPath(item.localPdfPath) : noPdfLoadedText;

  const output = await readExistingMineruOutput(item, settings, l);
  if (output) {
    const blocks = flattenMineruPages(output.pages);
    const markdownText = output.format === 'markdown' ? output.text : undefined;
    return {
      blocks,
      currentPdfName: pdfName,
      currentJsonName: getFileNameFromPath(output.path),
      statusMessage: markdownText
        ? l(
            `已从 MinerU Markdown 加载 ${blocks.length} 个结构块`,
            `Loaded ${blocks.length} structured blocks from MinerU Markdown`,
          )
        : output.sibling
          ? l(
              `已从同目录 JSON 加载 ${blocks.length} 个结构块`,
              `Loaded ${blocks.length} structured blocks from the sibling JSON`,
            )
          : l(
              `已从缓存加载 ${blocks.length} 个结构块`,
              `Loaded ${blocks.length} structured blocks from cache`,
            ),
      markdownText,
    };
  }

  return {
    blocks: [],
    currentPdfName: pdfName,
    currentJsonName: settings.autoLoadSiblingJson ? notLoadedText : noJsonLoadedText,
    statusMessage: item.localPdfPath
      ? l(
          '尚未检测到结构化结果，请手动选择 JSON 或执行 MinerU 解析。',
          'No structured result detected yet. Choose a JSON file or run MinerU parsing.',
        )
      : l(
          '当前文献没有可用 PDF，因此暂时无法匹配对应的 JSON。',
          'This document has no available PDF, so a matching JSON cannot be resolved yet.',
        ),
  };
}

export async function buildLibraryPreviewSummaryRequest({
  item,
  blocks,
  settings,
  l,
}: {
  item: WorkspaceItem;
  blocks: PositionedMineruBlock[];
  settings: Pick<
    ReaderSettings,
    'autoLoadSiblingJson' | 'mineruCacheDir' | 'summaryOutputLanguage' | 'summarySourceMode' | 'uiLanguage'
  >;
  l: LocaleTextFn;
}): Promise<PreviewSummaryRequest> {
  const summaryInputs = buildSummaryBlockInputs(blocks);
  const summaryLanguage = resolveSummaryOutputLanguage(settings);
  const summarySourceMode = settings.summarySourceMode;
  const prefix = [item.workspaceId, SUMMARY_PROMPT_VERSION, summaryLanguage, summarySourceMode].join('::');

  const unavailable = (errorMessage: string): PreviewSummaryRequest => ({
    summaryInputs, sourceKey: '', legacyKey: '', documentText: '', errorMessage,
  });
  const ready = async (documentText: string, legacyKey: string): Promise<PreviewSummaryRequest> => ({
    summaryInputs,
    sourceKey: await buildPaperSummarySourceKey({
      item, promptVersion: SUMMARY_PROMPT_VERSION, summaryLanguage, summarySourceMode,
      documentText, blocks: summaryInputs,
    }),
    legacyKey,
    documentText,
    errorMessage: '',
  });

  if (summarySourceMode === 'pdf-text') {
    const pdfPath = item.localPdfPath?.trim() ?? '';
    if (!pdfPath) {
      return unavailable(l(
        '概览模式要求读取 PDF 文本，但当前文献没有可用 PDF。',
        'Overview mode requires PDF text, but no PDF is available for the current document.',
      ));
    }

    const pdfData = await readLocalBinaryFile(pdfPath);
    const documentText = await extractPdfTextByPdfJs(pdfData);
    if (!documentText.trim()) {
      return unavailable(l('未能从 PDF 中提取可用文本。', 'Failed to extract usable text from the PDF.'));
    }
    return ready(documentText, [prefix, pdfPath, pdfData.byteLength].join('::'));
  }

  for (const { path: candidatePath, format } of outputCandidates(item, settings)) {
    if (format !== 'markdown') continue;
    const text = await readLocalTextFileIfExists(candidatePath).catch(() => null);
    if (text?.trim() && !isMineruHtmlDocument(text)) {
      return ready(text, [prefix, candidatePath, blocks.length].join('::'));
    }
  }

  const documentText = buildMineruMarkdownDocument(blocks);
  if (!documentText.trim()) {
    return unavailable(l(
      '未能生成可用的 MinerU Markdown 内容。',
      'Failed to generate usable MinerU Markdown content.',
    ));
  }
  return ready(documentText, [prefix, 'blocks', blocks.length].join('::'));
}

export async function readSavedPreviewSummary({
  item,
  mineruCacheDir,
  sourceKey,
}: {
  item: WorkspaceItem;
  mineruCacheDir: string;
  sourceKey: string;
}): Promise<PaperSummary | null> {
  return loadSavedSummaryCache({
    item, mineruCacheDir, sourceKey, readText: readLocalTextFileIfExists,
  });
}

export async function writePreviewSummaryCache({
  item,
  mineruCacheDir,
  sourceKey,
  summary,
}: {
  item: WorkspaceItem;
  mineruCacheDir: string;
  sourceKey: string;
  summary: PaperSummary;
}) {
  if (!mineruCacheDir.trim() || !sourceKey.trim()) {
    return;
  }

  const cachePath = buildMineruSummaryCachePath(mineruCacheDir.trim(), item, sourceKey);
  const payload: SummaryCacheEnvelope = {
    version: 1,
    sourceKey,
    summarizedAt: new Date().toISOString(),
    summary,
  };

  await writeLocalTextFile(cachePath, JSON.stringify(payload, null, 2));
}

export async function writeLibraryTranslationCache({
  item,
  mineruCacheDir,
  sourceLanguage,
  targetLanguage,
  translations,
}: {
  item: WorkspaceItem;
  mineruCacheDir: string;
  sourceLanguage: string;
  targetLanguage: string;
  translations: TranslationMap;
}) {
  return writeTranslationCache({
    item,
    mineruCacheDir,
    sourceLanguage,
    targetLanguage,
    translations,
  });
}
