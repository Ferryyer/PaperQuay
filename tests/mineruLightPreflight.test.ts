import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { checkLightweightPdf } from '../src/features/reader/mineruLightPreflight.ts';

// Build a page tree and cross-reference table entirely in memory.
function blankDocument(pages: number) {
  const children = Array.from({ length: pages }, (_, i) => `${i + 3} 0 R`);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages} /Kids [${children.join(' ')}] >>`,
    ...children.map(() => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>'),
  ];
  let content = '%PDF-1.4\n';
  const offsets = [];
  for (const [i, object] of objects.entries()) {
    offsets.push(content.length);
    content += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = content.length;
  content += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) content += `${String(offset).padStart(10, '0')} 00000 n \n`;
  return content + `trailer\n<< /Root 1 0 R /Size ${objects.length + 1} >>\nstartxref\n${xref}\n%%EOF`;
}

test('the 20-page boundary is accepted using only the local document protocol', async () => {
  const pdf = blankDocument(20);
  const input = 'papers/样本 #1 & 2.pdf';
  const requests: string[] = [];
  const hash = await checkLightweightPdf(input, async (url) => {
    requests.push(String(url));
    return new Response(pdf);
  });
  assert.deepEqual(requests, [`paperquay-pdf://local/?path=${encodeURIComponent(input)}`]);
  assert.equal(hash, createHash('sha256').update(pdf).digest('hex'));
});

test('a 21-page PDF and an unreadable document fail local preflight', async () => {
  await assert.rejects(
    checkLightweightPdf('long.pdf', async () => new Response(blankDocument(21))),
    /21 pages.*20 pages/,
  );
  await assert.rejects(checkLightweightPdf('broken.pdf', async () => new Response('')), /Nothing was uploaded/);
  await assert.rejects(
    checkLightweightPdf('missing.pdf', async () => new Response(null, { status: 404 })),
    /Could not read/,
  );
});

test('oversized files are rejected with or without a content-length header', async () => {
  const bytes = 10 * 1024 * 1024 + 1;
  const response = new Response('small', { headers: { 'content-length': String(bytes) } });
  await assert.rejects(checkLightweightPdf('large.pdf', async () => response), /10 MB/);
  assert.ok(response.bodyUsed);
  await assert.rejects(checkLightweightPdf('large.pdf', async () => new Response(new Uint8Array(bytes))), /10 MB/);
});
