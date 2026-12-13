import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { build } from 'esbuild';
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
          export { useReaderLibraryBatchActions } from './useReaderLibraryBatchActions';
          export { BatchProgressCard } from './readerPreferencesPrimitives';
          export { AppLocaleProvider } from '../../i18n/uiLanguage';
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
        },
      }],
    });
    return await import(pathToFileURL(outfile).href);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

const { useReaderLibraryBatchActions, BatchProgressCard, AppLocaleProvider } = await loadBatch();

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
  const saved = [];
  const errors = [];
  const items = ['first', 'second'].map((title) => ({
    title, workspaceId: title, localPdfPath: title + '.pdf',
  }));
  const result = { markdownText: '# Example', markdownPath: 'sample.md' };
  let unlistened = 0;
  globalThis.window = {
    setTimeout,
    preflight: options.preflight ?? (async () => 'digest'),
    paperquay: {
      async listen() {
        if (options.listen) await options.listen();
        return () => { unlistened += 1; };
      },
      async invoke(command, { options: input }) {
        calls.push([command, input.pdfPath, input.isOcr]);
        if (options.invoke) return options.invoke(input);
        return result;
      },
    },
  };
  t.after(() => { delete globalThis.window; });
  let actions;
  function Harness() {
    actions = useReaderLibraryBatchActions({
      allKnownItems: items,
      configHydrated: true,
      findExistingMineruJson: options.find ?? (async () => null),
      mineruApiToken: options.precise ? 'fixture' : '',
      settings: { libraryBatchConcurrency: options.concurrency ?? 1, mineruCacheDir: '', mineruApiBaseUrl: '' },
      l: (_zh, en) => en,
      setStatusMessage: (text) => statuses.push(text),
      setError: (text) => errors.push(text),
      saveLibraryMineruParseCache: async ({ item }) => { saved.push(item.title); },
      syncLibraryParsedState: () => {},
    });
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  return { actions, items, calls, statuses, saved, errors, unlistened: () => unlistened };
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
  gate.release({ contentJsonText: '[]' });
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
    invoke: ({ isOcr }) => ({ contentJsonText: JSON.stringify(isOcr ? content : []) }),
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
