import {
  runMineruCloudParse,
  runMineruLightParse,
  type MineruCloudParseOptions,
  type MineruCloudParseResult,
  type MineruStreamStatus,
} from '../../services/desktop';
import {
  parseMineruMarkdownPages,
  parseMineruPages,
} from '../../services/mineru';
import type { MineruPage } from '../../types/reader';

export interface MineruParseWithFallbackResult {
  result: MineruCloudParseResult;
  jsonText: string;
  blockCount: number;
  usedOcr: boolean;
}

export interface MineruParseRunResult {
  result: MineruCloudParseResult;
  text: string;
  pages: MineruPage[];
  blockCount: number;
  usedOcr: boolean;
  mode: 'precise' | 'lightweight';
}

function getMineruJsonText(result: MineruCloudParseResult): string {
  return result.contentJsonText ?? result.middleJsonText ?? '';
}

// A parser may discard malformed entries. Zero parsed blocks alone is not
// evidence that the service returned a well-formed, empty extraction.
function isEmptyExtraction(payload: unknown): boolean {
  if (Array.isArray(payload)) {
    return payload.every((page) => Array.isArray(page) && page.length === 0);
  }
  if (!payload || typeof payload !== 'object' || !('pdf_info' in payload)) return false;
  const pages = payload.pdf_info;
  return Array.isArray(pages) && pages.every((page) =>
    Array.isArray(page?.para_blocks) && page.para_blocks.length === 0,
  );
}

function selectStructuredResult(
  result: MineruCloudParseResult,
  usedOcr: boolean,
): MineruParseWithFallbackResult | null {
  let hasEmpty = false;
  let invalid = false;
  for (const kind of ['content', 'middle'] as const) {
    const jsonText = kind === 'content' ? result.contentJsonText : result.middleJsonText;
    if (!jsonText?.trim()) continue;

    try {
      const payload = JSON.parse(jsonText);
      const blockCount = parseMineruPages(payload).reduce((count, page) => count + page.length, 0);
      if (blockCount > 0) {
        return {
          result: kind === 'content' ? result : { ...result, contentJsonText: null, contentJsonPath: null },
          jsonText,
          blockCount,
          usedOcr,
        };
      }
      if (isEmptyExtraction(payload)) hasEmpty = true;
      else invalid = true;
    } catch {
      invalid = true;
    }
  }

  if (hasEmpty && !invalid) return null;
  throw new Error('MinerU 未返回有效的结构化结果。MinerU returned missing or invalid structured output.');
}

export async function runMineruCloudParseWithOcrFallback(
  options: MineruCloudParseOptions,
  onRetry?: () => void,
  beforeSubmit?: () => Promise<void>,
): Promise<MineruParseWithFallbackResult> {
  if (beforeSubmit) await beforeSubmit();
  const usedOcr = options.isOcr === true;
  const first = await runMineruCloudParse({ ...options, isOcr: usedOcr });
  const parsed = selectStructuredResult(first, usedOcr);
  if (parsed) return parsed;
  if (usedOcr || !/^[a-f0-9]{64}$/.test(first.pdfSha256)) {
    throw new Error('MinerU 解析为空，未自动重新提交。Empty MinerU extraction. No automatic retry.');
  }

  // Only confirmed empty extractions reach this point. Network, identity,
  // download and parsing errors propagate without another upload.
  if (beforeSubmit) await beforeSubmit();
  onRetry?.();
  const retry = await runMineruCloudParse({ ...options, isOcr: true, pdfSha256: first.pdfSha256 });
  const retried = selectStructuredResult(retry, true);
  if (!retried) throw new Error('MinerU OCR 结果仍为空。MinerU OCR returned an empty structured result.');
  return retried;
}

function normalizeMineruResult(result: MineruCloudParseResult): {
  text: string;
  pages: MineruPage[];
} {
  const jsonText = getMineruJsonText(result);

  if (jsonText.trim()) {
    try {
      const pages = parseMineruPages(jsonText);

      if (pages.some((page) => page.length > 0)) {
        return { text: jsonText, pages };
      }
    } catch {
      // Not a usable JSON payload; fall through to Markdown.
    }
  }

  const markdownText = result.markdownText ?? '';

  return {
    text: markdownText,
    pages: parseMineruMarkdownPages(markdownText),
  };
}

export function mineruStateMessage(
  state: string,
  l: (zh: string, en: string) => string,
): string {
  switch (state) {
    case 'checking-pdf':
      return l('正在本地检查 PDF 页数和大小…', 'Checking PDF page count and size locally...');
    case 'submitting':
      return l('正在提交解析任务…', 'Submitting parse task...');
    case 'uploading':
      return l('正在上传 PDF…', 'Uploading PDF...');
    case 'waiting-file':
      return l('等待文件上传…', 'Waiting for file upload...');
    case 'pending':
      return l('排队中，等待解析…', 'Queued, waiting to parse...');
    case 'running':
      return l('正在解析…', 'Parsing...');
    case 'converting':
      return l('正在转换格式…', 'Converting format...');
    case 'downloading':
      return l('正在下载解析结果…', 'Downloading the parsed Markdown...');
    case 'done':
      return l('解析完成', 'Parsing finished');
    default:
      return l('处理中…', 'Processing...');
  }
}

export async function runMineruParse(
  options: MineruCloudParseOptions,
  onRetry?: () => void,
  onStatus?: (status: MineruStreamStatus) => void,
  beforeSubmit?: () => Promise<void>,
): Promise<MineruParseRunResult> {
  const hasToken = Boolean(options.apiToken?.trim());

  if (!hasToken) {
    onStatus?.({ state: 'checking-pdf', message: '' });
    const { checkLightweightPdf } = await import('./mineruLightPreflight.ts');
    const pdfSha256 = await checkLightweightPdf(options.pdfPath);
    const result = await runMineruLightParse({ ...options, pdfSha256 }, onStatus, beforeSubmit);
    const { text, pages } = normalizeMineruResult(result);

    return {
      result,
      text,
      pages,
      blockCount: pages.reduce((count, page) => count + page.length, 0),
      usedOcr: false,
      mode: 'lightweight',
    };
  }

  const precise = await runMineruCloudParseWithOcrFallback(options, onRetry, beforeSubmit);

  return {
    result: precise.result,
    text: precise.jsonText,
    pages: parseMineruPages(precise.jsonText),
    blockCount: precise.blockCount,
    usedOcr: precise.usedOcr,
    mode: 'precise',
  };
}
