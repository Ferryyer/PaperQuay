import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import { buildLocalPdfProtocolUrl } from '../pdf/pdfDocumentSource.ts';

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_PAGES = 20;
const sizeError = 'MinerU 轻量解析文件上限为 10 MB。Lightweight parsing is limited to 10 MB.';

if (typeof window !== 'undefined' && !GlobalWorkerOptions.workerSrc) {
  GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString();
}

/** Check the local PDF before the first remote request and bind the upload to those bytes. */
export async function checkLightweightPdf(pdfPath: string, read = fetch): Promise<string> {
  const response = await read(buildLocalPdfProtocolUrl(pdfPath));
  if (!response.ok) {
    throw new Error('本地 PDF 读取失败。Could not read the local PDF.');
  }
  if (Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel();
    throw new Error(sizeError);
  }

  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > MAX_BYTES) throw new Error(sizeError);

  // PDF.js can transfer the buffer to its worker, so hash it first.
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const task = getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, verbosity: 0 });
  let pageCount: number;
  try {
    pageCount = (await task.promise).numPages;
    if (!Number.isSafeInteger(pageCount) || pageCount < 1) {
      throw new Error('Invalid PDF page count');
    }
  } catch {
    throw new Error('无法确认 PDF 页数，未上传。Could not verify the PDF page count. Nothing was uploaded.');
  } finally {
    await task.destroy();
  }
  if (pageCount > MAX_PAGES) {
    throw new Error(
      `当前 PDF 共 ${pageCount} 页，轻量解析上限为 ${MAX_PAGES} 页。This PDF has ${pageCount} pages. ` +
      `Use the precise API for documents over ${MAX_PAGES} pages.`,
    );
  }
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
