import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildLegacyReaderSummaryKey,
  buildPaperSummarySourceKey,
  resolveCachedOverview,
  loadMineruMarkdownDocument,
  resolveMineruMarkdownCandidatePaths,
} from '../src/features/reader/documentReaderSummarySource.ts';
import type { PaperSummary, PositionedMineruBlock, WorkspaceItem } from '../src/types/reader.ts';

function item(overrides: Partial<WorkspaceItem> = {}): WorkspaceItem {
  return {
    itemKey: overrides.itemKey ?? 'item-1',
    title: overrides.title ?? 'Paper Title',
    creators: overrides.creators ?? 'Author',
    year: overrides.year ?? '2026',
    itemType: overrides.itemType ?? 'journalArticle',
    source: overrides.source ?? 'native-library',
    workspaceId: overrides.workspaceId ?? 'workspace-1',
    groupKey: overrides.groupKey ?? 'group-1',
    ...overrides,
  };
}

function block(overrides: Partial<PositionedMineruBlock> = {}): PositionedMineruBlock {
  return {
    type: overrides.type ?? 'paragraph',
    content: overrides.content ?? 'text',
    blockId: overrides.blockId ?? 'page-1-block-1',
    pageIndex: overrides.pageIndex ?? 0,
    blockIndex: overrides.blockIndex ?? 0,
    ...overrides,
  };
}

const zh = (value: string) => value;

test('buildLegacyReaderSummaryKey distinguishes pdf text and MinerU markdown sources', () => {
  assert.equal(
    buildLegacyReaderSummaryKey({
      item: item({ itemKey: 'paper-1' }),
      promptVersion: 'prompt-v1',
      summaryLanguage: 'Chinese',
      summarySourceMode: 'pdf-text',
      pdfSource: { kind: 'local-path', path: 'D:/papers/paper.pdf' },
      pdfPath: '',
      currentPdfName: 'paper.pdf',
      mineruPath: '',
      currentJsonName: 'content_list_v2.json',
      blockCount: 0,
    }),
    'paper-1::prompt-v1::Chinese::pdf-text::local:D:/papers/paper.pdf',
  );

  assert.equal(
    buildLegacyReaderSummaryKey({
      item: item({ itemKey: 'paper-1' }),
      promptVersion: 'prompt-v1',
      summaryLanguage: 'English',
      summarySourceMode: 'mineru-markdown',
      pdfSource: null,
      pdfPath: '',
      currentPdfName: 'paper.pdf',
      mineruPath: 'D:/cache/content_list_v2.json',
      currentJsonName: 'content_list_v2.json',
      blockCount: 12,
    }),
    'paper-1::prompt-v1::English::mineru-markdown::D:/cache/content_list_v2.json::12',
  );
});

test('buildLegacyReaderSummaryKey returns empty when the selected source is unavailable', () => {
  assert.equal(
    buildLegacyReaderSummaryKey({
      item: item(),
      promptVersion: 'prompt-v1',
      summaryLanguage: 'Chinese',
      summarySourceMode: 'pdf-text',
      pdfSource: null,
      pdfPath: '',
      currentPdfName: '',
      mineruPath: '',
      currentJsonName: '',
      blockCount: 0,
    }),
    '',
  );
});

test('resolveMineruMarkdownCandidatePaths includes sibling markdown before cache paths', () => {
  const paths = resolveMineruMarkdownCandidatePaths({
    item: item(),
    mineruCacheDir: 'D:/cache',
    mineruPath: 'D:/papers/content_list_v2.json',
  });

  assert.equal(paths[0], 'D:/papers/full.md');
  assert.match(paths[1] ?? '', /D:\/cache[\\/]document-/);
});

test('loadMineruMarkdownDocument returns the first non-empty cached markdown', async () => {
  const reads: string[] = [];
  const markdown = await loadMineruMarkdownDocument({
    item: item(),
    flatBlocks: [block()],
    mineruPath: 'D:/papers/content_list_v2.json',
    mineruCacheDir: 'D:/cache',
    readText: async (path) => {
      reads.push(path);
      return reads.length === 1 ? '' : '# cached markdown';
    },
    buildFallbackMarkdown: () => '# fallback markdown',
    l: zh,
  });

  assert.equal(markdown, '# cached markdown');
  assert.equal(reads.length, 2);
});

test('loadMineruMarkdownDocument falls back to rendered blocks and reports empty sources', async () => {
  const fallback = await loadMineruMarkdownDocument({
    item: item(),
    flatBlocks: [block()],
    mineruPath: '',
    mineruCacheDir: '',
    readText: async () => null,
    buildFallbackMarkdown: () => '# fallback markdown',
    l: zh,
  });

  assert.equal(fallback, '# fallback markdown');

  await assert.rejects(
    () =>
      loadMineruMarkdownDocument({
        item: item(),
        flatBlocks: [],
        mineruPath: '',
        mineruCacheDir: '',
        readText: async () => null,
        buildFallbackMarkdown: () => '',
        l: zh,
      }),
    /MinerU/,
  );
});

const context = {
  item: item({ workspaceId: 'workspace private', title: 'Private title' }),
  promptVersion: 'v1',
  summaryLanguage: 'English',
  summarySourceMode: 'pdf-text' as const,
  documentText: 'Aa',
  blocks: [{ blockId: 'b1', blockType: 'text', pageIndex: 0, text: 'BB' }],
};

test('overview keys bind the effective model text, metadata and prompt, without embedding them', async () => {
  const key = await buildPaperSummarySourceKey(context);
  assert.match(key, /^overview-v2:[0-9a-f]{64}$/);
  for (const change of [
    { documentText: 'BB' },
    { summaryLanguage: 'Chinese' },
    { summarySourceMode: 'mineru-markdown' as const },
    { promptVersion: 'v2' },
    ...['title', 'creators', 'year', 'workspaceId', 'itemKey'].map(
      (field) => ({ item: { ...context.item, [field]: 'changed' } }),
    ),
  ]) {
    assert.notEqual(await buildPaperSummarySourceKey({ ...context, ...change }), key);
  }

  // documentContext in the desktop backend ignores blocks when text is available.
  assert.equal(await buildPaperSummarySourceKey({ ...context, blocks: [] }), key);
  assert.equal(await buildPaperSummarySourceKey({ ...context, documentText: '' }),
    await buildPaperSummarySourceKey({ ...context, documentText: 'BB', blocks: [] }));
  assert.equal(await buildPaperSummarySourceKey({ ...context, documentText: '', blocks: [] }), '');
});

test('stale history or a legacy disk hit can stop an automatic call but cannot supply an overview', async () => {
  const summary = { title: 'Earlier result' } as PaperSummary;
  const sourceKey = await buildPaperSummarySourceKey(context);
  const legacyKey = 'paper::markdown::1';
  const options = {
    sourceKey, legacyKey, automatic: true, history: null,
    read: async (key: string) => key === legacyKey ? summary : null,
  };
  assert.deepEqual(await resolveCachedOverview(options), { summary: null, needsReview: true });
  assert.deepEqual(await resolveCachedOverview({ ...options, automatic: false }),
    { summary: null, needsReview: false });
  const history = { paperSummary: summary, paperSummarySourceKey: legacyKey };
  const miss = async () => null;
  assert.deepEqual(await resolveCachedOverview({ ...options, history, read: miss }),
    { summary: null, needsReview: true });
  assert.deepEqual(await resolveCachedOverview({
    ...options, memory: { summary, sourceKey: legacyKey }, read: miss,
  }), { summary: null, needsReview: true });
  assert.deepEqual(await resolveCachedOverview({ ...options, read: miss }),
    { summary: null, needsReview: false });
  const unexpected = async () => assert.fail('matched in-memory result should avoid disk access');
  for (const match of [
    { history: { ...history, paperSummarySourceKey: sourceKey } },
    { memory: { summary, sourceKey } },
  ]) {
    assert.deepEqual(await resolveCachedOverview({ ...options, ...match, read: unexpected }),
      { summary, needsReview: false });
  }
});

test('reader skips HTML error pages while preserving inline tables in Markdown', async () => {
  const markdown = await loadMineruMarkdownDocument({
    item: item(), flatBlocks: [block()], mineruPath: 'papers/full.md', mineruCacheDir: 'cache',
    readText: async (path) => path.startsWith('papers') ? '<html>Error</html>' : '<table>Data</table>',
    buildFallbackMarkdown: () => 'fallback',
    l: zh,
  });
  assert.equal(markdown, '<table>Data</table>');
});
