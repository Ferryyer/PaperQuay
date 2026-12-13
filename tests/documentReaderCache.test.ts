import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isMatchingSummaryCacheEnvelope,
  loadSavedMineruPages,
  loadSavedSummaryCache,
  resolveSavedPdfPath,
} from '../src/features/reader/documentReaderCache.ts';
import { parseMineruMarkdownPages } from '../src/services/mineru.ts';
import type { PaperSummary, PdfSource, WorkspaceItem } from '../src/types/reader.ts';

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

function summary(overrides: Partial<PaperSummary> = {}): PaperSummary {
  return {
    title: overrides.title ?? 'Paper Title',
    abstract: overrides.abstract ?? 'Abstract',
    overview: overrides.overview ?? 'Overview',
    background: overrides.background ?? 'Background',
    researchProblem: overrides.researchProblem ?? 'Problem',
    approach: overrides.approach ?? 'Approach',
    experimentSetup: overrides.experimentSetup ?? 'Experiment',
    keyFindings: overrides.keyFindings ?? ['Finding'],
    conclusions: overrides.conclusions ?? 'Conclusion',
    limitations: overrides.limitations ?? 'Limitation',
    takeaways: overrides.takeaways ?? ['Takeaway'],
    keywords: overrides.keywords ?? ['keyword'],
  };
}

const zh = (value: string) => value;
const parsePages = (payload: string | unknown) => JSON.parse(String(payload));

test('isMatchingSummaryCacheEnvelope requires matching source keys and a summary', () => {
  assert.equal(
    isMatchingSummaryCacheEnvelope({ sourceKey: 'source-1', summary: summary() }, 'source-1'),
    true,
  );
  assert.equal(
    isMatchingSummaryCacheEnvelope({ sourceKey: 'source-2', summary: summary() }, 'source-1'),
    false,
  );
  assert.equal(isMatchingSummaryCacheEnvelope({ sourceKey: 'source-1' }, 'source-1'), false);
});

test('loadSavedSummaryCache skips stale or malformed cache candidates', async () => {
  const saved = summary({ title: 'Cached Summary' });
  const reads: string[] = [];
  const loaded = await loadSavedSummaryCache({
    item: item(),
    mineruCacheDir: 'D:/cache',
    sourceKey: 'source-1',
    readText: async (path) => {
      reads.push(path);
      if (reads.length === 1) return JSON.stringify({ sourceKey: 'other', summary: summary() });
      if (reads.length === 2) return JSON.stringify({ sourceKey: 'source-1', summary: saved });
      return null;
    },
  });

  assert.deepEqual(loaded, saved);
  assert.equal(reads.length, 2);
});

test('loadSavedMineruPages restores the first readable MinerU JSON cache', async () => {
  const reads: string[] = [];
  const loaded = await loadSavedMineruPages({
    item: item({ title: 'Cached Paper' }),
    mineruCacheDir: 'D:/cache',
    l: zh,
    parsePages,
    readText: async (path) => {
      reads.push(path);
      return reads.length === 1
        ? JSON.stringify([[{ type: 'paragraph', content: 'cached text' }]])
        : null;
    },
  });

  assert.equal(loaded?.pages.length, 1);
  assert.equal(loaded?.pages[0]?.[0]?.type, 'paragraph');
  assert.match(loaded?.message ?? '', /本地缓存/);
  assert.equal(reads.length, 1);
});

test('loadSavedMineruPages checks content_list JSON inside document cache folders only', async () => {
  const reads: string[] = [];
  const loaded = await loadSavedMineruPages({
    item: item({ title: 'Cached Paper' }),
    mineruCacheDir: 'D:/cache',
    l: zh,
    parsePages,
    readText: async (path) => {
      reads.push(path);
      return path.endsWith('/content_list.json') && path.includes('/document-')
        ? JSON.stringify([[{ type: 'paragraph', content: 'content list text' }]])
        : null;
    },
  });

  assert.equal(loaded?.pages[0]?.[0]?.content, 'content list text');
  assert.equal(reads.includes('D:/cache/content_list_v2.json'), false);
  assert.equal(reads.includes('D:/cache/content_list.json'), false);
  assert.match(reads[0] ?? '', /D:\/cache\/document-/);
  assert.equal(reads.some((path) => path.endsWith('/content_list.json')), true);
});

test('loadSavedMineruPages can fall back to cached MinerU Markdown blocks', async () => {
  const reads: string[] = [];
  const loaded = await loadSavedMineruPages({
    item: item({ title: 'Markdown Paper' }),
    mineruCacheDir: 'D:/cache',
    l: zh,
    parsePages,
    parseMarkdownPages: parseMineruMarkdownPages,
    readText: async (path) => {
      reads.push(path);
      return path.endsWith('/full.md') && path.includes('/document-')
        ? '# Method\n\nThe method uses $x_i$.\n\n- Step one'
        : null;
    },
  });

  assert.equal(loaded?.pages.length, 1);
  assert.equal(loaded?.pages[0]?.[0]?.type, 'title');
  assert.equal(loaded?.pages[0]?.[1]?.type, 'paragraph');
  assert.equal(loaded?.pages[0]?.[2]?.type, 'list');
  assert.match(loaded?.message ?? '', /MinerU Markdown/);
  assert.equal(reads.includes('D:/cache/full.md'), false);
});

test('resolveSavedPdfPath returns the first manifest path that still loads as a PDF', async () => {
  const loadAttempts: string[] = [];
  const resolved = await resolveSavedPdfPath({
    item: item(),
    mineruCacheDir: 'D:/cache',
    readText: async () =>
      JSON.stringify({
        version: 1,
        documentKey: 'item-1',
        title: 'Paper Title',
        pdfPath: 'D:/papers/cached.pdf',
        savedAt: new Date(0).toISOString(),
        sourceKind: 'manual-json',
      }),
    loadPdf: async (source: PdfSource) => {
      if (source?.kind === 'local-path') {
        loadAttempts.push(source.path);
      }

      return new Uint8Array([1]);
    },
  });

  assert.equal(resolved, 'D:/papers/cached.pdf');
  assert.deepEqual(loadAttempts, ['D:/papers/cached.pdf']);
});

test('resolveSavedPdfPath ignores invalid manifests and unreadable PDFs', async () => {
  const resolved = await resolveSavedPdfPath({
    item: item(),
    mineruCacheDir: 'D:/cache',
    readText: async () =>
      JSON.stringify({
        version: 1,
        documentKey: 'item-1',
        title: 'Paper Title',
        pdfPath: 'D:/papers/missing.pdf',
        savedAt: new Date(0).toISOString(),
        sourceKind: 'manual-json',
      }),
    loadPdf: async () => {
      throw new Error('missing file');
    },
  });

  assert.equal(resolved, null);
});

test('empty JSON and old HTML error pages cannot hide a usable Markdown cache', async () => {
  const table = '<table><tr><td>Method</td></tr></table>';
  const loaded = await loadSavedMineruPages({
    item: item(),
    mineruCacheDir: 'cache',
    l: zh,
    parsePages,
    parseMarkdownPages: parseMineruMarkdownPages,
    readText: async (path) => {
      if (path.endsWith('.json')) return '[[], []]';
      if (path.includes('/document-')) return '\uFEFF <!doctype HTML><html>error</html>';
      return table;
    },
  });
  assert.equal(loaded?.format, 'markdown');
  assert.equal(loaded?.sibling, false);
  assert.equal(loaded?.text, table);
  assert.equal(loaded?.pages[0]?.length, 1);
});

test('an enabled sibling JSON can supply coordinates before the cached Markdown fallback', async () => {
  const reads: string[] = [];
  const text = JSON.stringify([[{ type: 'title', content: 'Example', bbox: [1, 2, 10, 20] }]]);
  const loaded = await loadSavedMineruPages({
    item: item(),
    mineruCacheDir: 'cache',
    siblingPdfPath: 'papers\\study.pdf',
    l: zh,
    parsePages,
    parseMarkdownPages: parseMineruMarkdownPages,
    readText: async (path) => {
      reads.push(path);
      if (path.endsWith('full.md')) return '# Text';
      return path === 'papers\\middle.json' ? text : null;
    },
  });
  assert.equal(loaded?.path, 'papers\\middle.json');
  assert.equal(loaded?.sibling, true);
  assert.equal(loaded?.format, 'json');
  assert.deepEqual(loaded?.pages[0][0].bbox, [1, 2, 10, 20]);
  assert.equal(reads.some((path) => path.endsWith('.md')), false);
});

test('a sibling-only folder requires opt-in even if the document has a PDF path', async () => {
  const args = {
    item: item({ localPdfPath: 'papers/study.pdf' }),
    mineruCacheDir: '',
    l: zh,
    parsePages,
    parseMarkdownPages: parseMineruMarkdownPages,
  };
  const ignored = await loadSavedMineruPages({
    ...args,
    readText: async () => assert.fail('sibling check disabled'),
  });
  assert.equal(ignored, null);
  const loaded = await loadSavedMineruPages({
    ...args,
    siblingPdfPath: 'papers/study.pdf',
    readText: async (path) => path === 'papers/full.md' ? '# Sibling' : null,
  });
  assert.equal(loaded?.sibling, true);
  assert.equal(loaded?.path, 'papers/full.md');
});

test('switching papers during a cache read stops restoration before parsing or more reads', async () => {
  let current = true;
  let calls = 0;
  let parses = 0;
  const loaded = await loadSavedMineruPages({
    item: item(),
    mineruCacheDir: 'cache',
    siblingPdfPath: 'next/paper.pdf',
    l: zh,
    isCurrent: () => current,
    readText: async () => {
      calls += 1;
      current = false;
      return '[[{}]]';
    },
    parsePages: (text) => { parses += 1; return parsePages(text); },
  });
  assert.equal(loaded, null);
  assert.equal(calls, 1);
  assert.equal(parses, 0);
});
