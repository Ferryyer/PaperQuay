import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { build } from 'esbuild';
import { buildMineruCachePaths, buildMineruSummaryCachePath } from '../src/utils/mineruCache.ts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// Exercise the actual hook, fallback and IPC wrappers without Electron or a PDF.
async function loadBatch() {
  const directory = await mkdtemp(join(tmpdir(), 'paperquay-batch-'));
  const outfile = join(directory, 'batch.mjs');
  try {
    await build({
      stdin: {
        resolveDir: resolve('src/features/reader'),
        contents: `
          export { useReaderLibraryActions } from './useReaderLibraryActions';
          export { useReaderLibraryBatchActions } from './useReaderLibraryBatchActions';
          export { BatchProgressCard } from './readerPreferencesPrimitives';
          export { AppLocaleProvider } from '../../i18n/uiLanguage';
          export { useReaderLibraryPreview } from './useReaderLibraryPreview';
          export { DEFAULT_SETTINGS } from './readerShared';
          export { SUMMARY_PROMPT_VERSION } from '../../services/summarySource';
        `,
      },
      outfile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      jsx: 'automatic',
      plugins: [{
        name: 'isolated-renderer',
        setup(loader) {
          loader.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, ({ path }) => ({
            path: import.meta.resolve(path),
            external: true,
          }));
          loader.onLoad({ filter: /mineruLightPreflight\.ts$/ }, () => ({
            contents: 'export const checkLightweightPdf = path => window.preflight(path)',
          }));
          loader.onResolve({ filter: /^react-pdf$/ }, () => ({ path: 'pdf', namespace: 'fixture' }));
          loader.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
            contents: `export const pdfjs = {
              GlobalWorkerOptions: {},
              getDocument: ({ data }) => ({
                promise: Promise.resolve({
                  numPages: 1,
                  getPage: async () => ({
                    getTextContent: async () => ({ items: [{ str: new TextDecoder().decode(data) }] }),
                    cleanup() {},
                  }),
                  async destroy() {},
                }),
              }),
            }`,
          }));
          loader.onLoad({ filter: /services[/\\]summary\.ts$/ }, () => ({
            contents: 'export const summarizeDocumentOpenAICompatible = input => window.summarize(input)',
          }));
        },
      }],
    });
    return await import(pathToFileURL(outfile).href);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

const {
  useReaderLibraryActions, useReaderLibraryBatchActions, BatchProgressCard, AppLocaleProvider,
  useReaderLibraryPreview, DEFAULT_SETTINGS, SUMMARY_PROMPT_VERSION,
} = await loadBatch();

function hold() {
  const started = Promise.withResolvers();
  const done = Promise.withResolvers();
  return {
    started: started.promise,
    release: done.resolve,
    wait() {
      started.resolve();
      return done.promise;
    },
  };
}

function mount(t, options = {}) {
  const calls = [];
  const statuses = [];
  const synced = [];
  const events = [];
  const saved = [];
  const errors = [];
  const items = ['first', 'second'].map((title) => ({
    title, itemKey: title, workspaceId: title, localPdfPath: title + '.pdf',
  }));
  const result = { markdownText: '# Example', markdownPath: 'sample.md' };
  let unlistened = 0;
  globalThis.window = {
    setTimeout,
    dispatchEvent(event) { events.push(event.detail); },
    preflight: options.preflight ?? (async () => 'digest'),
    paperquay: {
      async listen() {
        if (options.listen) await options.listen();
        return () => { unlistened += 1; };
      },
      async invoke(command, { options: input, path, content }) {
        if (command === 'read_binary_file_base64') return btoa(options.pdf(path));
        if (command === 'read_text_file_if_exists') return options.read?.(path) ?? null;
        if (command === 'write_text_file') {
          saved.push(path);
          options.write?.(path, content);
          return;
        }
        calls.push([command, input.pdfPath, input.isOcr]);
        if (options.invoke) return options.invoke(input);
        return result;
      },
    },
    async summarize(input) {
      calls.push([input.title, input.documentText]);
      if (options.summarize) await options.summarize(input);
      return { title: input.title, overview: 'Synthetic overview' };
    },
  };
  t.after(() => { delete globalThis.window; });
  let actions;
  let preview;
  function Harness() {
    const settings = {
      ...DEFAULT_SETTINGS,
      libraryBatchConcurrency: options.concurrency ?? 1,
      mineruCacheDir: options.cache ?? '',
      mineruApiBaseUrl: '',
      summarySourceMode: options.source ?? 'mineru-markdown',
      autoLoadSiblingJson: options.siblings ?? false,
    };
    const l = (_zh, en) => en;
    preview = useReaderLibraryPreview({
      allKnownItems: items, settings, l,
      createPaperTaskState: () => ({}),
      summaryModelPreset: { apiKey: 'fixture', baseUrl: 'https://example.invalid', model: 'mock' },
    });
    const useActions = options.single ? useReaderLibraryActions : useReaderLibraryBatchActions;
    actions = useActions({
      allKnownItems: items,
      libraryPreviewStates: {},
      createPaperTaskState: () => ({}),
      setNativeLibraryItems: () => {},
      setLibraryPreviewStates: () => {},
      updateLibraryPreviewOperation: preview.updateLibraryPreviewOperation,
      configHydrated: true,
      findExistingMineruOutput: options.find ?? preview.findExistingMineruOutput,
      mineruApiToken: options.precise ? 'fixture' : '',
      settings, l, summaryConfigured: true,
      generateLibraryPreview: options.generate ?? preview.generateLibraryPreview,
      itemParseStatusMap: options.available ?? {},
      setStatusMessage: (text) => statuses.push(text),
      setError: (text) => errors.push(text),
      saveLibraryMineruParseCache: async ({ item }) => { saved.push(item.title); },
      syncLibraryParsedState(item, pages, path, message) {
        const state = preview.syncLibraryParsedState(item, pages, path, message);
        synced.push({ item, path, ...state });
        return state;
      },
    });
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  return { actions, preview, items, calls, synced, events, statuses, saved, errors, unlistened: () => unlistened };
}

for (const stage of ['find', 'preflight', 'listen']) {
  test('cancel during ' + stage + ' prevents dispatch and automatic replay', async (t) => {
    const gate = hold();
    const batch = mount(t, { [stage]: gate.wait });
    const run = batch.actions.handleBatchMineruParse({ auto: true });
    await gate.started;
    batch.actions.handleCancelBatchMineru();
    gate.release();
    await run;
    assert.deepEqual(batch.calls, []);
    assert.deepEqual(batch.saved, []);
    assert.deepEqual(batch.errors, []);
    if (stage === 'listen') assert.equal(batch.unlistened(), 1);
    assert.match(batch.statuses.at(-1), /batch cancelled: parsed 0, reused 0, skipped 0, failed 0/);
    await batch.actions.handleBatchMineruParse({ auto: true });
    assert.deepEqual(batch.calls, []);
    await batch.actions.handleBatchMineruParse();
    assert.deepEqual(batch.saved, ['first', 'second']);
  });
}

test('an active request can finish and a newly added document remains eligible', async (t) => {
  const gate = hold();
  const batch = mount(t, { invoke: gate.wait });
  const run = batch.actions.handleBatchMineruParse();
  await gate.started;
  batch.actions.handleCancelBatchMineru();
  gate.release({ markdownText: '# Good result' });
  await run;
  assert.deepEqual(batch.saved, ['first']);
  assert.match(batch.statuses.at(-1), /batch cancelled: parsed 1/);
  batch.items.push({ title: 'new', workspaceId: 'new', localPdfPath: 'new.pdf' });
  await batch.actions.handleBatchMineruParse({ auto: true });
  assert.deepEqual(batch.saved, ['first', 'new']);
});

test('cancel during a precision request prevents a new OCR submission', async (t) => {
  const gate = hold();
  const batch = mount(t, { precise: true, invoke: gate.wait });
  const run = batch.actions.handleBatchMineruParse();
  await gate.started;
  batch.actions.handleCancelBatchMineru();
  gate.release({ contentJsonText: '[]', pdfSha256: 'a'.repeat(64) });
  await run;
  assert.deepEqual(batch.calls, [['run_mineru_cloud_parse', 'first.pdf', false]]);
  assert.deepEqual(batch.saved, []);
});

test('pause at submission waits for resume and still releases listeners', async (t) => {
  const listening = hold();
  const paused = hold();
  const batch = mount(t, { listen: listening.wait });
  window.setTimeout = (callback) => paused.wait().then(callback);
  const run = batch.actions.handleBatchMineruParse();
  await listening.started;
  batch.actions.handleToggleBatchMineruPause();
  listening.release();
  await paused.started;
  assert.deepEqual(batch.calls, []);
  batch.actions.handleToggleBatchMineruPause();
  paused.release();
  await run;
  assert.deepEqual(batch.saved, ['first', 'second']);
  assert.equal(batch.unlistened(), 2);
});

test('one active worker may finish while the other is still checking a file', async (t) => {
  const active = hold();
  const pending = hold();
  const batch = mount(t, {
    concurrency: 2,
    preflight: (path) => path === 'first.pdf' ? 'digest' : pending.wait(),
    invoke: active.wait,
  });
  const run = batch.actions.handleBatchMineruParse();
  await Promise.all([active.started, pending.started]);
  batch.actions.handleCancelBatchMineru();
  batch.actions.handleToggleBatchMineruPause();
  pending.release('digest');
  active.release({ markdownText: '# Ready' });
  await run;
  assert.deepEqual(batch.saved, ['first']);
  assert.equal(batch.calls.length, 1);
  assert.match(batch.statuses.at(-1), /batch cancelled: parsed 1, reused 0, skipped 0, failed 0/);
});

test('precision mode still retries empty results once with OCR when allowed', async (t) => {
  const content = [{ page_idx: 0, type: 'text', text: 'Result', bbox: [1, 2, 30, 40] }];
  const batch = mount(t, {
    precise: true,
    invoke: ({ isOcr, pdfSha256 }) => {
      assert.equal(pdfSha256, isOcr ? 'a'.repeat(64) : undefined);
      return { contentJsonText: JSON.stringify(isOcr ? content : []), pdfSha256: 'a'.repeat(64) };
    },
  });
  batch.items.pop();
  await batch.actions.handleBatchMineruParse();
  assert.deepEqual(batch.calls, [
    ['run_mineru_cloud_parse', 'first.pdf', false],
    ['run_mineru_cloud_parse', 'first.pdf', true],
  ]);
  assert.deepEqual(batch.saved, ['first']);
  assert.deepEqual(batch.errors, []);
});

for (const [label, reply] of [
  ['ambiguous result', new Error('MinerU could not identify a unique result for this PDF.')],
  ['batch mismatch', new Error('MinerU precise batch mismatch.')],
  ['network error', new Error('Connection interrupted')],
  ['rate limit', new Error('MinerU status HTTP 429')],
  ['missing output', {}],
  ['malformed content', { contentJsonText: 'not JSON' }],
  ['invalid entries', { contentJsonText: '[null]' }],
  ['incomplete middle JSON', { middleJsonText: '{"pdf_info":[{}]}' }],
  ['invalid content and empty middle JSON', { contentJsonText: '{', middleJsonText: '{"pdf_info":[]}' }],
  ['missing digest', { contentJsonText: '[]', pdfSha256: undefined }],
]) {
  test('precise ' + label + ' does not upload a second time', async (t) => {
    const batch = mount(t, {
      precise: true,
      invoke() {
        if (reply instanceof Error) throw reply;
        return { pdfSha256: 'a'.repeat(64), ...reply };
      },
    });
    batch.items.pop();
    await batch.actions.handleBatchMineruParse();
    assert.equal(batch.calls.length, 1);
    assert.deepEqual(batch.saved, []);
    assert.match(batch.statuses.at(-1), /failed 1/);
  });
}

test('a usable middle JSON prevents an unnecessary OCR upload', async (t) => {
  const middle = { pdf_info: [{ page_idx: 0, para_blocks: [{ type: 'text', lines: [] }] }] };
  const batch = mount(t, {
    precise: true,
    invoke: () => ({
      contentJsonText: '[]', middleJsonText: JSON.stringify(middle),
      contentJsonPath: 'empty.json', middleJsonPath: 'middle.json',
      pdfSha256: 'a'.repeat(64),
    }),
  });
  batch.items.pop();
  await batch.actions.handleBatchMineruParse();
  assert.equal(batch.calls.length, 1);
  assert.equal(batch.synced[0].path, 'middle.json');
  assert.equal(batch.synced[0].blocks.length, 1);
});

test('two confirmed empty extractions stop after one OCR retry', async (t) => {
  const batch = mount(t, {
    precise: true,
    invoke: () => ({ middleJsonText: '{"pdf_info":[{"para_blocks":[]}]}', pdfSha256: 'd'.repeat(64) }),
  });
  batch.items.pop();
  await batch.actions.handleBatchMineruParse();
  assert.deepEqual(batch.calls.map(([, , isOcr]) => isOcr), [false, true]);
  assert.deepEqual(batch.saved, []);
  assert.match(batch.statuses.at(-1), /failed 1/);
});

test('the final progress card distinguishes cancellation from draining', () => {
  for (const [value, pending, finished] of [['en-US', 'Cancelling', 'Cancelled'], ['zh-CN', '取消中', '已取消']]) {
    const render = (running) => renderToStaticMarkup(createElement(AppLocaleProvider, { value },
      createElement(BatchProgressCard, {
        title: 'Demo',
        progress: { total: 2, completed: 1, succeeded: 1, skipped: 0, failed: 0, cancelRequested: true, running },
      })));
    assert.ok(render(true).includes(pending));
    assert.ok(render(false).includes(finished));
    assert.ok(!render(false).includes(pending));
  }
});

test('a second start cannot claim documents while the first batch is preparing', async (t) => {
  const tasks = [];
  const batch = mount(t, {
    source: 'pdf-text',
    generate: async (item) => { tasks.push(item.title); return 'generated'; },
  });
  await Promise.all([
    batch.actions.handleBatchGenerateSummaries({ auto: true }),
    batch.actions.handleBatchGenerateSummaries(),
  ]);
  assert.deepEqual(tasks, ['first', 'second']);
});

test('duplicate entries for the same workspace and source are claimed once per batch', async (t) => {
  const batch = mount(t, {
    cache: 'cache', concurrency: 2,
    read: (path) => path.endsWith('full.md') ? '# Example' : null,
  });
  batch.items.push({ ...batch.items[0] });
  await batch.actions.handleBatchGenerateSummaries();
  assert.deepEqual(batch.calls.map(([title]) => title).sort(), ['first', 'second']);
});

test('Markdown alone reaches the overview model and missing sources stay local', async (t) => {
  const batch = mount(t, {
    cache: 'cache',
    read: (path) => path.includes('first') && path.endsWith('full.md') ? '# Local source' : null,
  });
  await batch.actions.handleBatchGenerateSummaries();
  assert.deepEqual(batch.calls, [['first', '# Local source']]);
  assert.match(batch.statuses.at(-1), /succeeded 1, skipped 1, failed 0/);
});

for (const source of ['mineru-markdown', 'pdf-text']) {
  test(source + ' checks the text again for same-size replacements and reuses only exact matches', async (t) => {
    let text = 'Aa';
    const cache = new Map();
    const batch = mount(t, {
      cache: 'cache', source,
      read: (path) => path.endsWith('full.md') ? text : cache.get(path),
      write: (path, content) => cache.set(path, content),
      pdf: () => text,
    });
    const generate = (force = false, options) =>
      batch.preview.generateLibraryPreview(batch.items[0], force, options);
    assert.equal(await generate(), 'generated');
    assert.equal(await generate(), 'loaded');
    text = 'BB';
    assert.equal(await generate(false, { allowGenerate: false }), 'skipped');
    assert.equal(batch.calls.length, 1);
    assert.equal(await generate(), 'generated');
    assert.equal(await generate(), 'loaded');
    assert.equal(cache.size, 2);
    const keys = Array.from(cache.values(), (raw) => JSON.parse(raw).sourceKey);
    assert.ok(keys.every((key) => /^overview-v2:[0-9a-f]{64}$/.test(key)));
    assert.notEqual(keys[0], keys[1]);
    assert.equal(await generate(true), 'generated');
    assert.deepEqual(batch.calls.map(([, body]) => body.slice(-2)), ['Aa', 'BB', 'BB']);
  });
}

test('a library overview from before the upgrade waits for a manual request', async (t) => {
  const cache = new Map();
  const batch = mount(t, {
    cache: 'cache',
    read: (path) => cache.get(path),
    write: (path, content) => cache.set(path, content),
  });
  batch.items.pop();
  const item = batch.items[0];
  const { markdownPath } = buildMineruCachePaths('cache', item);
  const legacyKey = [item.workspaceId, SUMMARY_PROMPT_VERSION, 'Chinese',
    'mineru-markdown', markdownPath, 1].join('::');
  const legacyPath = buildMineruSummaryCachePath('cache', item, legacyKey);
  const legacy = JSON.stringify({ sourceKey: legacyKey, summary: { overview: 'Before' } });
  cache.set(markdownPath, '# After');
  cache.set(legacyPath, legacy);
  await batch.actions.handleBatchGenerateSummaries({ auto: true });
  assert.deepEqual(batch.calls, []);
  assert.deepEqual(batch.saved, []);
  await batch.actions.handleBatchGenerateSummaries();
  assert.deepEqual(batch.calls, [['first', '# After']]);
  assert.equal(cache.get(legacyPath), legacy);
  assert.equal(batch.saved.length, 1);
});

test('PDF mode with no extractable text does not submit available Markdown as a substitute', async (t) => {
  const batch = mount(t, {
    cache: 'cache', source: 'pdf-text', pdf: () => '   ',
    read: (path) => path.endsWith('full.md') ? '# Different source' : null,
  });
  await batch.actions.handleBatchGenerateSummaries();
  assert.deepEqual(batch.calls, []);
  assert.match(batch.statuses.at(-1), /succeeded 0, skipped 2, failed 0/);
});

test('a new parse during an overview cache miss invalidates the pending model call', async (t) => {
  const gate = hold();
  const batch = mount(t, {
    cache: 'cache',
    async read(path) {
      if (path.endsWith('full.md')) return 'Before';
      if (path.includes('summaries')) await gate.wait();
      return null;
    },
  });
  const item = batch.items[0];
  const pending = batch.preview.generateLibraryPreview(item);
  await gate.started;
  batch.preview.syncLibraryParsedState(item, [], 'updated.md', 'Changed');
  gate.release();
  assert.equal(await pending, 'skipped');
  assert.deepEqual(batch.calls, []);
});

test('cancelling during a source read prevents model calls and replay on refresh', async (t) => {
  const gate = hold();
  const availability = {};
  const batch = mount(t, {
    cache: 'cache', available: availability,
    read: async (path) => {
      await gate.wait();
      return path.endsWith('full.md') ? '# Test' : null;
    },
  });
  const run = batch.actions.handleBatchGenerateSummaries({ auto: true });
  await gate.started;
  batch.actions.handleCancelBatchSummary();
  gate.release();
  await run;
  assert.deepEqual(batch.calls, []);
  assert.match(batch.statuses.at(-1), /batch cancelled: succeeded 0, skipped 0, failed 0/);
  availability.first = true;
  await batch.actions.handleBatchGenerateSummaries({ auto: true });
  assert.deepEqual(batch.calls, []);
  await batch.actions.handleBatchGenerateSummaries();
  assert.equal(batch.calls.length, 2);
});

test('pausing during source preparation holds the model call until resume', async (t) => {
  const reading = hold();
  const paused = hold();
  const batch = mount(t, {
    cache: 'cache',
    read: async (path) => {
      await reading.wait();
      return path.endsWith('full.md') ? '# Source' : null;
    },
  });
  batch.items.pop();
  window.setTimeout = (callback) => paused.wait().then(callback);
  const run = batch.actions.handleBatchGenerateSummaries();
  await reading.started;
  batch.actions.handleToggleBatchSummaryPause();
  reading.release();
  await paused.started;
  assert.deepEqual(batch.calls, []);
  batch.actions.handleToggleBatchSummaryPause();
  paused.release();
  await run;
  assert.equal(batch.calls.length, 1);
});

test('one rejected preview does not abandon other workers or the next document', async (t) => {
  const batch = mount(t, {
    source: 'pdf-text',
    generate: async (item) => {
      if (item.title === 'first') throw new Error('test failure');
      return 'generated';
    },
  });
  await batch.actions.handleBatchGenerateSummaries();
  assert.match(batch.statuses.at(-1), /succeeded 1, skipped 0, failed 1/);
});

test('overview workers bound local preparation as well as generation', async (t) => {
  const gate = hold();
  let preparing = 0;
  let maximum = 0;
  const batch = mount(t, {
    cache: 'cache', concurrency: 2,
    read: async (path) => {
      preparing += 1;
      maximum = Math.max(maximum, preparing);
      await gate.wait();
      preparing -= 1;
      return path.endsWith('full.md') ? '# Source' : null;
    },
  });
  batch.items.push({ itemKey: 'third', workspaceId: 'third', title: 'third', localPdfPath: 'third.pdf' });
  const run = batch.actions.handleBatchGenerateSummaries();
  await gate.started;
  gate.release();
  await run;
  assert.equal(maximum, 2);
  assert.equal(batch.calls.length, 3);
});

test('a matching overview cache avoids a second model request', async (t) => {
  const cache = new Map();
  const batch = mount(t, {
    cache: 'cache',
    read: (path) => path.endsWith('full.md') ? '# Local source' : cache.get(path),
    write: (path, content) => cache.set(path, content),
  });
  batch.items.pop();
  await batch.actions.handleBatchGenerateSummaries();
  assert.equal(cache.size, 1);
  await batch.actions.handleBatchGenerateSummaries();
  assert.deepEqual(batch.calls, [['first', '# Local source']]);
  assert.match(batch.statuses.at(-1), /succeeded 1, skipped 0, failed 0/);
});

test('a missing source may become available, but a model failure needs a manual retry', async (t) => {
  const available = {};
  let ready = false;
  const batch = mount(t, {
    cache: 'cache', available,
    read: (path) => ready && path.endsWith('full.md') ? '# Ready' : null,
    summarize: async () => { throw new Error('mock failure'); },
  });
  batch.items.pop();
  await batch.actions.handleBatchGenerateSummaries({ auto: true });
  assert.deepEqual(batch.calls, []);
  available.first = true;
  ready = true;
  await batch.actions.handleBatchGenerateSummaries({ auto: true });
  assert.equal(batch.calls.length, 1);
  await batch.actions.handleBatchGenerateSummaries();
  assert.equal(batch.calls.length, 2);
  assert.match(batch.statuses.at(-1), /succeeded 0, skipped 0, failed 1/);
});

test('a late parse-status update cannot replay a model call that already failed', async (t) => {
  const available = {};
  const batch = mount(t, {
    cache: 'cache', available,
    read: (path) => path.endsWith('full.md') ? '# Ready' : null,
    summarize: async () => { throw new Error('mock failure'); },
  });
  batch.items.pop();
  await batch.actions.handleBatchGenerateSummaries({ auto: true });
  available.first = true;
  await batch.actions.handleBatchGenerateSummaries({ auto: true });
  assert.equal(batch.calls.length, 1);
});

for (const auto of [false, true]) {
  test('lightweight ' + (auto ? 'auto' : 'manual') + ' parsing reuses local Markdown before preflight', async (t) => {
    const batch = mount(t, {
      cache: 'cache', concurrency: 2,
      read: (path) => path.endsWith('full.md') ? '# Cached paper' : null,
      preflight: () => assert.fail('should reuse local Markdown before opening the PDF'),
    });
    await batch.actions.handleBatchMineruParse({ auto });
    assert.deepEqual(batch.calls, []);
    assert.deepEqual(batch.saved, []);
    assert.deepEqual(batch.errors, []);
    assert.equal(batch.synced.length, 2);
    for (const { path, blocks } of batch.synced) {
      assert.match(path, /full\.md$/);
      assert.equal(blocks.length, 1);
      assert.equal(blocks[0].bbox, undefined);
    }
    if (!auto) assert.match(batch.statuses.at(-1), /parsed 0, reused 2/);
  });
}

const preciseText = JSON.stringify([{ page_idx: 0, type: 'text', text: 'Figure', bbox: [1, 2, 30, 40] }]);

test('usable structured blocks in a legacy cache take precedence over Markdown', async (t) => {
  const batch = mount(t, {
    cache: 'cache',
    read(path) {
      if (path.endsWith('content_list_v2.json')) return '[]';
      if (path.includes('first-') && path.endsWith('content_list.json')) return preciseText;
      if (path.endsWith('full.md')) return '# Newer Markdown';
      return null;
    },
  });
  batch.items.pop();
  await batch.actions.handleBatchMineruParse();
  assert.deepEqual(batch.calls, []);
  assert.deepEqual(batch.saved, []);
  assert.match(batch.synced[0].path, /first-.*content_list\.json$/);
  assert.deepEqual(batch.synced[0].blocks[0].bbox, [1, 2, 30, 40]);
});

test('automatic runs reuse Markdown while a manual precision request can upgrade it', async (t) => {
  const batch = mount(t, {
    cache: 'cache', precise: true,
    read: (path) => path.endsWith('full.md') ? '# Local text' : null,
    invoke: () => ({ contentJsonText: preciseText, contentJsonPath: 'content_list_v2.json' }),
  });
  batch.items.pop();
  await batch.actions.handleBatchMineruParse({ auto: true });
  assert.deepEqual(batch.calls, []);
  assert.match(batch.synced[0].path, /full\.md$/);
  await batch.actions.handleBatchMineruParse();
  assert.deepEqual(batch.calls, [['run_mineru_cloud_parse', 'first.pdf', false]]);
  assert.deepEqual(batch.saved, ['first']);
  assert.deepEqual(batch.synced[1].blocks[0].bbox, [1, 2, 30, 40]);
});

test('unusable JSON falls through to sibling Markdown only when enabled', async (t) => {
  const batch = mount(t, {
    cache: 'cache', siblings: true,
    read(path) {
      if (path.endsWith('content_list_v2.json')) return '{broken';
      if (path.endsWith('middle.json')) return '{"pdf_info":[]}';
      return path === 'folder/full.md' ? '# Sibling' : null;
    },
  });
  batch.items.pop();
  batch.items[0].localPdfPath = 'folder/paper.pdf';
  await batch.actions.handleBatchMineruParse();
  assert.deepEqual(batch.calls, []);
  assert.equal(batch.synced[0].path, 'folder/full.md');
  assert.equal(batch.synced[0].blocks.length, 1);
});

test('invalid or unreadable local results do not silently trigger another upload', async (t) => {
  const batch = mount(t, {
    cache: 'cache',
    read(path) {
      if (path.includes('first-')) return path.endsWith('content_list.json') ? '{broken' : null;
      if (path.includes('second-')) throw new Error('local error');
      return null;
    },
  });
  await batch.actions.handleBatchMineruParse();
  assert.deepEqual(batch.calls, []);
  assert.deepEqual(batch.synced, []);
  assert.deepEqual(batch.saved, []);
  assert.match(batch.statuses.at(-1), /parsed 0, reused 0, skipped 0, failed 2/);
  assert.match(batch.errors[0], /Local MinerU results/);
});

test('cancel while reading Markdown stops both reuse and submission', async (t) => {
  const pending = hold();
  const batch = mount(t, {
    cache: 'cache',
    read: (path) => path.endsWith('full.md') ? pending.wait() : null,
  });
  const run = batch.actions.handleBatchMineruParse();
  await pending.started;
  batch.actions.handleCancelBatchMineru();
  pending.release('# Local');
  await run;
  assert.deepEqual(batch.synced, []);
  assert.deepEqual(batch.calls, []);
  assert.match(batch.statuses.at(-1), /batch cancelled: parsed 0, reused 0/);
});

test('a native library action reads Markdown and reports the reused paper once', async (t) => {
  const batch = mount(t, {
    cache: 'cache', single: true,
    read: (path) => path.endsWith('full.md') ? '# Cached paper' : null,
  });
  batch.actions.handleNativeLibraryMineruParse({
    id: 'doc', title: 'Synthetic paper', authors: [],
    attachments: [{ kind: 'pdf', storedPath: 'sample.pdf', fileName: 'sample.pdf' }],
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(batch.calls, []);
  assert.deepEqual(batch.saved, []);
  assert.deepEqual(batch.events, [{ paperId: 'doc', mineruParsed: true }]);
  assert.match(batch.statuses.at(-1), /Reused/);
  assert.match(batch.synced[0].path, /full\.md$/);
});

test('Markdown containing a cached HTML error page is never summarized or falsely reused', async (t) => {
  const batch = mount(t, {
    cache: 'cache',
    read: (path) => path.endsWith('full.md') ? '<html>temporarily unavailable</html>' : null,
  });
  await batch.actions.handleBatchGenerateSummaries();
  assert.match(batch.statuses.at(-1), /succeeded 0, skipped 2, failed 0/);
  await batch.actions.handleBatchMineruParse();
  assert.match(batch.statuses.at(-1), /parsed 0, reused 0, skipped 0, failed 2/);
  assert.deepEqual(batch.calls, []);
  assert.deepEqual(batch.synced, []);
  assert.deepEqual(batch.saved, []);
});

test('empty JSON cannot block a manual precision upgrade or trigger an automatic retry', async (t) => {
  const batch = mount(t, {
    cache: 'cache', precise: true,
    read(path) {
      if (path.endsWith('content_list.json')) return '[[]]';
      return path.includes('first-') && path.endsWith('full.md') ? '# Saved' : null;
    },
    invoke: () => ({ contentJsonText: preciseText, contentJsonPath: 'content_list_v2.json' }),
  });
  await batch.actions.handleBatchMineruParse({ auto: true });
  assert.deepEqual(batch.calls, []);
  assert.equal(batch.synced.length, 1);
  assert.match(batch.synced[0].path, /full\.md$/);
  await batch.actions.handleBatchMineruParse();
  assert.deepEqual(batch.calls.map(([, path]) => path), ['first.pdf', 'second.pdf']);
  assert.match(batch.statuses.at(-1), /parsed 2, reused 0, skipped 0, failed 0/);
});
