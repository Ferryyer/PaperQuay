import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const AdmZip = require('adm-zip');
const { createMineruCommands } = require('../electron/backend/mineruCommands.cjs');

const uploadUrl = 'https://uploads.example/paper';
const zipUrl = 'https://downloads.example/result.zip';
const done = (dataId) => ({
  state: 'done', file_name: 'paper.pdf', data_id: dataId, full_zip_url: zipUrl,
});
const unrelated = { ...done('another'), full_zip_url: 'https://downloads.example/unrelated.zip' };

async function fixture(t, results, { batchId = 'batch', urls = [uploadUrl], onRequest } = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-precise-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const pdfPath = path.join(root, 'paper.pdf');
  const bytes = Buffer.from('%PDF-1.7\n%%EOF');
  await fsp.writeFile(pdfPath, bytes);
  const calls = [];
  const ids = [];
  const zip = new AdmZip();
  const blocks = [{ page_idx: 0, bbox: [10, 10, 50, 50], text: 'Selected paper' }];
  zip.addFile('paper_content_list.json', Buffer.from(JSON.stringify(blocks)));
  zip.addFile('full.md', Buffer.from('# Selected paper'));
  const mineruFetch = async (url, init = {}) => {
    calls.push(url);
    await onRequest?.(pdfPath, init.method ?? 'GET', url);
    if (init.method === 'POST') {
      assert.equal('pdfSha256' in JSON.parse(init.body), false);
      const { files } = JSON.parse(init.body);
      assert.equal(files.length, 1);
      assert.equal(files[0].name, 'paper.pdf');
      ids.push(files[0].data_id);
      return Response.json({ code: 0, data: { batch_id: 'batch', file_urls: urls } });
    }
    if (init.method === 'PUT') {
      assert.equal(url, uploadUrl);
      assert.deepEqual(init.body, bytes);
      assert.equal(init.headers?.Authorization, undefined);
      return new Response(null);
    }
    if (url.endsWith('/extract-results/batch/batch')) {
      const rows = results(ids.at(-1));
      return Response.json({ code: 0, data: { batch_id: batchId, extract_result: rows } });
    }
    assert.equal(init.headers?.Authorization, undefined);
    assert.equal(url, zipUrl, 'unrelated ZIP must never be requested');
    return new Response(zip.toBuffer());
  };
  const commands = createMineruCommands({ appPaths: { mineruCacheDir: root }, mineruFetch });
  const run = (overrides = {}) => commands.run_mineru_cloud_parse({
    options: {
      pdfPath, apiToken: 'fixture', apiBaseUrl: 'https://api.example/precise',
      pollIntervalSecs: 1, timeoutSecs: 6, ...overrides,
    },
  });
  return { run, calls, ids, root, blocks, pdfPath, sha: createHash('sha256').update(bytes).digest('hex') };
}

test('precise parsing only downloads the exact upload, independent of batch order', async (t) => {
  const jobs = await Promise.all([
    (id) => [unrelated, done(id)],
    (id) => [done(id), unrelated],
    (id) => [{ ...unrelated, state: 'failed' }, done(id)],
    (id) => done(id),
    () => [done(undefined)],
  ].map(results => fixture(t, results)));
  await Promise.all(jobs.map(async job => {
    const result = await job.run();
    assert.equal(result.dataId, job.ids[0]);
    assert.equal(result.pdfSha256, job.sha);
    assert.equal(job.calls.length, 4);
    assert.equal(result.markdownText, '# Selected paper');
    assert.deepEqual(JSON.parse(result.contentJsonText), job.blocks);
    assert.deepEqual(JSON.parse(await fsp.readFile(result.contentJsonPath, 'utf8')), job.blocks);
  }));
});

test('conflicting or ambiguous precise results stop before downloading or caching', async (t) => {
  const cases = [
    [() => [unrelated]],
    [(id) => [done(id), done(id)]],
    [(id) => [{ ...done(id), file_name: 'other.pdf' }]],
    [() => [done(undefined), done(undefined)]],
    [() => [{ ...done(undefined), file_name: 'different.pdf' }]],
    [() => [done({})]],
    [() => [{}]],
    [() => [null]],
    [(id) => [done(id)], { batchId: 'different' }],
  ];
  await Promise.all(cases.map(async ([results, options]) => {
    const job = await fixture(t, results, options);
    await assert.rejects(job.run(), /identify|batch mismatch/i);
    assert.equal(job.calls.length, 3);
    assert.deepEqual(await fsp.readdir(job.root), ['paper.pdf']);
  }));
});

test('same-millisecond uploads have distinct identifiers and separate default output folders', async t => {
  const job = await fixture(t, id => done(id));
  t.mock.method(Date, 'now', () => 1234567890);
  const first = await job.run();
  const second = await job.run();
  assert.equal(new Set(job.ids).size, 2);
  assert.ok(job.ids.every(id => /^[A-Za-z0-9_.-]{1,128}$/.test(id)));
  assert.notEqual(first.contentJsonPath, second.contentJsonPath);
});

test('one PDF requires one upload destination', async t => {
  for (const urls of [[], [uploadUrl, uploadUrl], uploadUrl, [' '], [false]]) {
    const job = await fixture(t, id => done(id), { urls });
    await assert.rejects(job.run(), /one upload URL/);
    assert.equal(job.calls.length, 1);
  }
});

test('a matched running result is polled again instead of using a different completed file', async t => {
  let reads = 0;
  const job = await fixture(t, id => {
    reads += 1;
    return reads === 1 ? [unrelated, { ...done(id), state: 'running' }] : [done(id)];
  });
  await job.run();
  assert.equal(reads, 2);
  assert.equal(job.calls.at(-1), zipUrl);
});

test('completion without a matching ZIP link differs from reaching the timeout', async t => {
  const job = await fixture(t, id => ({ ...done(id), full_zip_url: ' ' }));
  await assert.rejects(job.run(), /completed.*without a ZIP/);
  assert.equal(job.calls.length, 3);
});

test('OCR cannot resubmit a same-size replacement, even under the same filename', async (t) => {
  const job = await fixture(t, id => done(id));
  const first = await job.run();
  assert.equal(first.pdfSha256, job.sha);
  await fsp.writeFile(job.pdfPath, '%PDF-1.6\n%%EOF');
  await assert.rejects(job.run({ isOcr: true, pdfSha256: first.pdfSha256 }), /PDF.*changed/i);
  assert.equal(job.calls.length, 4);
  assert.equal(job.ids.length, 1);
});

test('precise uploads use a snapshot and stop before writing results for a changed PDF', async (t) => {
  await Promise.all(['POST', 'download'].map(async (stage) => {
    const job = await fixture(t, id => done(id), {
      onRequest(pdf, method, url) {
        if (method === stage || (stage === 'download' && url === zipUrl)) {
          return fsp.writeFile(pdf, '%PDF-1.6\n%%EOF');
        }
      },
    });
    const previous = path.join(job.root, 'full.md');
    await fsp.writeFile(previous, '# Previous');
    await assert.rejects(job.run({ extractDir: job.root }), /PDF.*changed/i);
    assert.equal(await fsp.readFile(previous, 'utf8'), '# Previous');
    assert.deepEqual((await fsp.readdir(job.root)).sort(), ['full.md', 'paper.pdf']);
    assert.equal(job.ids.length, 1);
  }));
});
