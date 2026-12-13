import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createMineruCommands } = require('../electron/backend/mineruCommands.cjs');
const { hashBytes, writeTextFileAtomically } = require('../electron/backend/utils.cjs');

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { 'content-type': 'application/json' },
});
const task = { code: 0, data: { task_id: 'task-1', file_url: 'https://uploads.example/paper' } };
const done = { code: 0, data: { state: 'done', markdown_url: 'https://downloads.example/full.md' } };

async function withParse(t, fetcher, options = {}, mineruSession) {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-mineru-test-'));
  t.after(() => fsp.rm(directory, { recursive: true, force: true }));
  const pdfPath = path.join(directory, 'paper.pdf');
  const pdfBytes = Buffer.from('%PDF-1.7\n%%EOF');
  await fsp.writeFile(pdfPath, pdfBytes);
  const events = [];
  const commands = createMineruCommands({
    appPaths: { mineruCacheDir: directory },
    mineruFetch: fetcher,
    mineruSession,
  });
  const run = (overrides = {}) => commands.run_mineru_light_parse({
    options: { pdfPath, pdfSha256: hashBytes(pdfBytes), pollIntervalSecs: 1, timeoutSecs: 5, ...options, ...overrides },
    requestId: 'request-1',
  }, { sender: { isDestroyed: () => false, send: (...args) => events.push(args) } });
  return { run, events, directory, pdfPath };
}

test('light parse refuses unchecked or changed files before contacting MinerU', async (t) => {
  let requests = 0;
  const { run, events, pdfPath } = await withParse(t, async () => { requests += 1; });
  await assert.rejects(run({ pdfSha256: undefined }), /PDF preflight/);
  await fsp.writeFile(pdfPath, 'different contents');
  await assert.rejects(run(), /PDF preflight/);
  await fsp.truncate(pdfPath, 10 * 1024 * 1024 + 1);
  await assert.rejects(run(), /10MB/);
  assert.equal(requests, 0);
  assert.deepEqual(events, []);
});

test('upload uses the checked bytes even if the file changes during submission', async (t) => {
  const { run, pdfPath } = await withParse(t, async (_url, init) => {
    if (init.method === 'POST') {
      await fsp.writeFile(pdfPath, 'later version');
      return json(task);
    }
    assert.equal(init.method, 'PUT');
    assert.equal(init.body.toString(), '%PDF-1.7\n%%EOF');
    return new Response(null, { status: 503 });
  });
  await assert.rejects(run(), /PDF upload failed: HTTP 503/);
});

test('MinerU requests use a dedicated direct session, not the default session', async (t) => {
  const proxySettings = [];
  const urls = [];
  const mineruSession = {
    async setProxy(settings) { proxySettings.push(settings); },
    async fetch(url) { urls.push(url); return json({ message: 'unavailable' }, 503); },
  };
  const { run } = await withParse(t, null, {}, mineruSession);
  await assert.rejects(run(), /HTTP 503/);
  assert.deepEqual(proxySettings, [{ mode: 'direct' }]);
  assert.deepEqual(urls, ['https://mineru.net/api/v1/agent/parse/file']);
});

test('light parse uploads, polls, downloads, and caches the real Markdown without a token', async (t) => {
  const calls = [];
  const responses = [json(task), new Response(null, { status: 200 }), json(done), new Response('# Paper\nText')];
  const { run, events } = await withParse(t, async (url, init) => {
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body });
    return responses.shift();
  });
  const result = await run();

  assert.deepEqual(calls.map(({ url, method }) => [url, method]), [
    ['https://mineru.net/api/v1/agent/parse/file', 'POST'],
    ['https://uploads.example/paper', 'PUT'],
    ['https://mineru.net/api/v1/agent/parse/task-1', 'GET'],
    ['https://downloads.example/full.md', 'GET'],
  ]);
  assert.match(String(calls[1].body), /%PDF-1.7/);
  assert.equal(result.markdownText, '# Paper\nText');
  assert.equal(await fsp.readFile(result.markdownPath, 'utf8'), '# Paper\nText');
  assert.deepEqual(events.map((event) => event[2].state), ['submitting', 'uploading', 'downloading', 'done']);
});

test('light parse surfaces external service failure without uploading', async (t) => {
  let calls = 0;
  const { run } = await withParse(t, async () => {
    calls += 1;
    return json({ message: 'service unavailable' }, 503);
  });
  await assert.rejects(run(), /MinerU lightweight upload URL HTTP 503/);
  assert.equal(calls, 1);
});

test('light parse surfaces rate limits when submitting', async (t) => {
  const { run } = await withParse(t, async () => json({ message: 'too many requests' }, 429));
  await assert.rejects(run(), /MinerU lightweight upload URL HTTP 429/);
});

test('light parse surfaces rate limits from the status endpoint', async (t) => {
  const responses = [json(task), new Response(null, { status: 200 }), json({ message: 'rate limited' }, 429)];
  const { run } = await withParse(t, async () => responses.shift());
  await assert.rejects(run(), /MinerU lightweight status HTTP 429/);
});

test('light parse surfaces an unsuccessful parse task', async (t) => {
  const responses = [json(task), new Response(null, { status: 200 }), json({ code: 0, data: { state: 'failed', err_msg: 'parse failed upstream' } })];
  const { run } = await withParse(t, async () => responses.shift());
  await assert.rejects(run(), /parse failed upstream/);
});

test('light parse does not cache a failed Markdown download', async (t) => {
  const responses = [json(task), new Response(null, { status: 200 }), json(done), new Response('bad gateway', { status: 502 })];
  const { run, directory, events } = await withParse(t, async () => responses.shift());
  await assert.rejects(run(), /markdown download failed: HTTP 502/);
  assert.deepEqual(await fsp.readdir(directory), ['paper.pdf']);
  assert.ok(!events.some((event) => event[2].state === 'done'));
});

test('a completed task without a Markdown URL is a missing result, not a timeout', async (t) => {
  const responses = [json(task), new Response(null), json({ code: 0, data: { state: 'done' } })];
  const { run, events } = await withParse(t, async () => responses.shift());
  await assert.rejects(run(), /without a Markdown URL/);
  assert.deepEqual(events.map((event) => event[2].state), ['submitting', 'uploading']);
});

for (const [name, response] of [
  ['empty file', new Response('  \n\t')],
  ['HTML response', new Response('Unavailable', { headers: { 'Content-Type': 'text/html; charset=utf-8' } })],
  ['HTML error page with generic headers', new Response('  <!DOCTYPE html><html>Unavailable</html>')],
  ['JSON error', json({ message: 'expired' })],
]) {
  test(`light parse preserves the previous cache for HTTP 200: ${name}`, async (t) => {
    const responses = [json(task), new Response(null), json(done), response];
    const { run, directory, events } = await withParse(t, async () => responses.shift());
    const file = path.join(directory, 'full.md');
    await fsp.writeFile(file, '# Previous result');
    await assert.rejects(run({ extractDir: directory }), /no usable Markdown/);
    assert.equal(await fsp.readFile(file, 'utf8'), '# Previous result');
    assert.ok(!events.some((event) => event[2].state === 'done'));
  });
}

test('changed PDFs cannot replace a previous lightweight result during download', async (t) => {
  const responses = [json(task), new Response(null), json(done)];
  const { run, directory, pdfPath, events } = await withParse(t, async () => {
    if (responses.length) return responses.shift();
    await fsp.writeFile(pdfPath, '%PDF-1.6\n%%EOF');
    return new Response('# Earlier file');
  });
  const file = path.join(directory, 'full.md');
  await fsp.writeFile(file, '# Previous result');
  await assert.rejects(run({ extractDir: directory }), /PDF.*changed/i);
  assert.equal(await fsp.readFile(file, 'utf8'), '# Previous result');
  assert.ok(!events.some((event) => event[2].state === 'done'));
});

test('a failed cache replacement keeps the previous result and removes temporary files', async (t) => {
  const responses = [json(task), new Response(null), json(done), new Response('# New text')];
  const { run, directory, events } = await withParse(t, async () => responses.shift());
  const file = path.join(directory, 'full.md');
  await fsp.writeFile(file, '# Previous result');
  const rename = fsp.rename;
  t.mock.method(fsp, 'rename', async (from, to) => {
    if (to === file) throw new Error('cache busy');
    return rename(from, to);
  });
  await assert.rejects(run({ extractDir: directory }), /cache busy/);
  assert.equal(await fsp.readFile(file, 'utf8'), '# Previous result');
  assert.deepEqual((await fsp.readdir(directory)).sort(), ['full.md', 'paper.pdf']);
  assert.ok(!events.some((event) => event[2].state === 'done'));
});

test('valid Markdown can contain HTML tables and replace an earlier result', async (t) => {
  const text = '<table><tr><td>Sample</td></tr></table>\n\n# Results';
  const responses = [json(task), new Response(null), json(done), new Response(text, {
    headers: { 'Content-Type': 'application/octet-stream' },
  })];
  const { run, directory, events } = await withParse(t, async () => responses.shift());
  await fsp.writeFile(path.join(directory, 'full.md'), '# Previous result');
  const result = await run({ extractDir: directory });
  assert.equal(await fsp.readFile(result.markdownPath, 'utf8'), text);
  assert.equal(events.at(-1)[2].state, 'done');
});

test('cancelled writes preserve the last complete file and remove staging files', async (t) => {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-cache-test-'));
  t.after(() => fsp.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'full.md');
  await writeTextFileAtomically(file, 'Previous result');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(writeTextFileAtomically(file, 'Cancelled', controller.signal), { name: 'AbortError' });
  assert.equal(await fsp.readFile(file, 'utf8'), 'Previous result');
  assert.deepEqual(await fsp.readdir(directory), ['full.md']);
});

test('light parse times out while an external request is stalled', async (t) => {
  const { run } = await withParse(t, (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
  }), { timeoutSecs: 0.02 });
  await assert.rejects(run(), /MinerU lightweight parse timed out/);
});

test('light parse times out when the service never finishes parsing', async (t) => {
  const responses = [json(task), new Response(null, { status: 200 })];
  const { run } = await withParse(t, async () => responses.shift() ?? json({ code: 0, data: { state: 'running' } }), {
    timeoutSecs: 0.02,
  });
  await assert.rejects(run(), /MinerU lightweight parse timed out/);
});
