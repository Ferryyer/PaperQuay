const { randomUUID } = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {
  MINERU_API_BASE,
  MINERU_STREAM_EVENT,
  cleanString,
  ensureFile,
  fileNameFromPath,
  hashBytes,
  hashFile,
  readRequestJson,
  readZipWithAdm,
  writeTextFileAtomically,
} = require('./utils.cjs');

function changedPdfError() {
  return new Error('PDF 已更改或无法读取，请重新打开并核对。The PDF changed or is unavailable. Reopen it before retrying.');
}

// Do not replace a previous extraction when the source changed during a job.
async function checkCurrentPdf(pdfPath, expected) {
  const current = await hashFile(pdfPath).catch(() => null);
  if (current !== expected) throw changedPdfError();
}

function validateMarkdownDownload(response, text) {
  const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  // A signed URL can return an error document with HTTP 200. Inline HTML tables
  // are valid MinerU Markdown, so do not reject arbitrary tags or require a heading.
  if (
    !text.trim() ||
    ['text/html', 'application/xhtml+xml', 'application/json', 'application/problem+json'].includes(type) ||
    /^\s*(?:<!doctype\s+html\b|<html\b)/i.test(text)
  ) {
    throw new Error('MinerU lightweight download returned no usable Markdown.');
  }
}

function selectPreciseResult(data, batchId, dataId, fileName) {
  if (data?.batch_id != null && data.batch_id !== batchId) {
    throw new Error('MinerU precise batch mismatch. Check the selected document before retrying.');
  }
  const raw = data?.extract_result;
  if (raw == null) return null;
  const rows = Array.isArray(raw) ? raw : [raw];
  if (!rows.length) return null;

  // Each request submits one PDF. The name alone is unsafe for a shared batch.
  const matches = rows.filter((row) => row?.data_id === dataId);
  if (matches.length === 1) {
    const match = matches[0];
    if (match.file_name == null || match.file_name === fileName) return match;
  } else if (!matches.length && rows.length === 1) {
    const only = rows[0];
    if ((only?.data_id == null || only.data_id === '') && only?.file_name === fileName) {
      return only;
    }
  }
  throw new Error('MinerU could not identify a unique result for this PDF.');
}

function createMineruCommands(context) {
  const { appPaths } = context;
  let directSessionReady;
  const mineruFetch = context.mineruFetch || (async (url, init) => {
    if (!directSessionReady) {
      const directSession = context.mineruSession || require('electron').session.fromPartition('mineru-direct');
      directSessionReady = directSession.setProxy({ mode: 'direct' })
        .then(() => directSession.fetch.bind(directSession))
        .catch((error) => {
          directSessionReady = null;
          throw error;
        });
    }
    return (await directSessionReady)(url, init);
  });

  return {
    async run_mineru_cloud_parse({ options }) {
      const token = cleanString(options.apiToken);
      if (!token) throw new Error('MinerU API Token cannot be empty');
      const apiBaseUrl = cleanString(options.apiBaseUrl).replace(/\/+$/, '') || MINERU_API_BASE;

      const pdfPath = options.pdfPath;
      await ensureFile(pdfPath);

      // Keep the snapshot stable while requesting a presigned upload URL.
      // A fallback OCR attempt must use the exact bytes of the first attempt.
      const pdfBytes = await fsp.readFile(pdfPath);
      const pdfSha256 = hashBytes(pdfBytes);
      if (options.pdfSha256 !== undefined && pdfSha256 !== options.pdfSha256) {
        throw changedPdfError();
      }
      const fileName = fileNameFromPath(pdfPath);
      const dataId = `paper_reader_${randomUUID()}`;
      const uploadUrlEndpoint = `${apiBaseUrl}/file-urls/batch?enable_formula=${options.enableFormula !== false}&enable_table=${options.enableTable !== false}&language=${encodeURIComponent(options.language || 'ch')}`;
      const uploadEnvelope = await readRequestJson(await mineruFetch(uploadUrlEndpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          files: [{ name: fileName, data_id: dataId }],
          model_version: options.modelVersion || 'vlm',
          is_ocr: options.isOcr === true,
        }),
      }), 'MinerU upload URL');

      if (uploadEnvelope.code !== 0) {
        throw new Error(uploadEnvelope.msg || uploadEnvelope.message || 'MinerU upload URL failed');
      }

      const batchId = cleanString(uploadEnvelope.data?.batch_id);
      const urls = uploadEnvelope.data?.file_urls;
      if (!batchId || !Array.isArray(urls) || urls.length !== 1 || !cleanString(urls[0])) {
        throw new Error('MinerU did not return one upload URL for this PDF.');
      }
      const uploadUrl = urls[0];

      const putResponse = await mineruFetch(uploadUrl, { method: 'PUT', body: pdfBytes });
      if (!putResponse.ok) throw new Error(`MinerU PDF upload failed: HTTP ${putResponse.status}`);

      const timeoutAt = Date.now() + (options.timeoutSecs ?? 900) * 1000;
      const intervalMs = Math.max(1, options.pollIntervalSecs ?? 5) * 1000;
      let finalResult = null;

      while (Date.now() < timeoutAt) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
        const statusEnvelope = await readRequestJson(await mineruFetch(`${apiBaseUrl}/extract-results/batch/${encodeURIComponent(batchId)}`, {
          headers: { Authorization: `Bearer ${token}`, Accept: '*/*' },
        }), 'MinerU status');

        if (statusEnvelope.code !== 0) {
          throw new Error(statusEnvelope.msg || statusEnvelope.message || 'MinerU status failed');
        }

        const current = selectPreciseResult(statusEnvelope.data, batchId, dataId, fileName);
        if (!current) continue;

        if (current.state === 'done') {
          if (!cleanString(current.full_zip_url)) {
            throw new Error('MinerU completed this PDF without a ZIP download URL.');
          }
          finalResult = current;
          break;
        }

        if (current.state === 'failed') {
          throw new Error(current.err_msg || 'MinerU parse failed');
        }
      }

      if (!finalResult) throw new Error('MinerU precise parse timed out.');

      const zipResponse = await mineruFetch(finalResult.full_zip_url);
      if (!zipResponse.ok) throw new Error(`MinerU zip download failed: HTTP ${zipResponse.status}`);

      const extractDir = options.extractDir || path.join(
        appPaths.mineruCacheDir,
        `${path.basename(fileName, '.pdf')}-${hashBytes(Buffer.from(dataId)).slice(0, 8)}`,
      );
      const zipBytes = Buffer.from(await zipResponse.arrayBuffer());
      await checkCurrentPdf(pdfPath, pdfSha256);
      const extracted = await readZipWithAdm(zipBytes, extractDir);

      return {
        batchId,
        dataId,
        pdfSha256,
        fileName,
        state: finalResult.state,
        fullZipUrl: finalResult.full_zip_url,
        ...extracted,
      };
    },

    // MinerU "Agent 轻量解析" API: no token required (IP rate-limited).
    // Flow: POST /parse/file -> task_id + presigned file_url; PUT the PDF;
    // poll GET /parse/{task_id} until state=done; download markdown_url.
    async run_mineru_light_parse({ options, requestId }, event) {
      const pdfPath = options.pdfPath;
      await ensureFile(pdfPath);

      const sender = event?.sender;
      const sendStatus = (state, message) => {
        if (!sender || sender.isDestroyed()) return;
        sender.send('paperquay:event', MINERU_STREAM_EVENT, {
          requestId,
          kind: 'status',
          state,
          message,
        });
      };

      const limit = 10 * 1024 * 1024;
      const stat = await fsp.stat(pdfPath);
      const pdfBytes = stat.size <= limit ? await fsp.readFile(pdfPath) : null;
      if (!pdfBytes || pdfBytes.length > limit) {
        throw new Error(
          'MinerU 轻量解析限制单文件 ≤ 10MB，当前文件过大，请改用精准 API（需 Token）。',
        );
      }
      if (hashBytes(pdfBytes) !== options.pdfSha256) {
        throw new Error('MinerU PDF preflight does not match this file. Reopen the PDF and try again.');
      }

      const fileName = fileNameFromPath(pdfPath);
      const apiBaseUrl =
        cleanString(options.apiBaseUrl).replace(/\/+$/, '') || 'https://mineru.net/api/v1/agent';
      const timeoutMs = Math.max(1, (options.timeoutSecs ?? 300) * 1000);
      const timeoutAt = Date.now() + timeoutMs;
      const abortController = new AbortController();
      const timeoutId = setTimeout(() => abortController.abort(), timeoutMs);
      const signal = abortController.signal;
      const request = (url, init = {}) => mineruFetch(url, { ...init, signal });

      try {
        sendStatus('submitting', '正在提交解析任务…');

        const submitEnvelope = await readRequestJson(
          await request(`${apiBaseUrl}/parse/file`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              file_name: fileName,
              language: options.language || 'ch',
              enable_table: options.enableTable !== false,
              is_ocr: options.isOcr === true,
              enable_formula: options.enableFormula !== false,
            }),
          }),
          'MinerU lightweight upload URL',
        );

        if (submitEnvelope.code !== 0) {
          throw new Error(
            submitEnvelope.msg || submitEnvelope.message || 'MinerU lightweight upload URL failed',
          );
        }

        const taskId = submitEnvelope.data?.task_id;
        const fileUrl = submitEnvelope.data?.file_url;
        if (!taskId || !fileUrl) {
          throw new Error('MinerU lightweight API did not return a task id or upload URL');
        }

        sendStatus('uploading', '正在上传 PDF…');

        const putResponse = await request(fileUrl, {
          method: 'PUT',
          body: pdfBytes,
        });
        if (!putResponse.ok) {
          throw new Error(`MinerU lightweight PDF upload failed: HTTP ${putResponse.status}`);
        }

        const intervalMs = Math.max(1, options.pollIntervalSecs ?? 2) * 1000;
        let markdownUrl = null;
        let lastState = '';

        while (Date.now() < timeoutAt) {
          await new Promise((resolve) => setTimeout(
            resolve,
            Math.min(intervalMs, Math.max(0, timeoutAt - Date.now())),
          ));
          if (signal.aborted || Date.now() >= timeoutAt) break;
          const statusEnvelope = await readRequestJson(
            await request(`${apiBaseUrl}/parse/${taskId}`, {
              headers: { Accept: '*/*' },
            }),
            'MinerU lightweight status',
          );

          if (statusEnvelope.code !== 0) {
            throw new Error(
              statusEnvelope.msg || statusEnvelope.message || 'MinerU lightweight status failed',
            );
          }

          const data = statusEnvelope.data ?? {};
          lastState = cleanString(data.state);

          if (lastState !== 'done' && lastState !== 'failed') {
            sendStatus(lastState, '');
          }

          if (lastState === 'done') {
            markdownUrl = cleanString(data.markdown_url);
            if (!markdownUrl) {
              throw new Error('MinerU lightweight task completed without a Markdown URL.');
            }
            break;
          }

          if (lastState === 'failed') {
            throw new Error(data.err_msg || 'MinerU lightweight parse failed');
          }
        }

        if (!markdownUrl) {
          throw new Error(`MinerU lightweight parse timed out (state: ${lastState || 'unknown'})`);
        }

        sendStatus('downloading', '正在下载解析结果…');
        const mdResponse = await request(markdownUrl);
        if (!mdResponse.ok) {
          throw new Error(`MinerU lightweight markdown download failed: HTTP ${mdResponse.status}`);
        }
        const markdownText = await mdResponse.text();
        validateMarkdownDownload(mdResponse, markdownText);

        const extractDir =
          options.extractDir ||
          path.join(
            appPaths.mineruCacheDir,
            `${path.basename(fileName, '.pdf')}-${hashBytes(Buffer.from(taskId)).slice(0, 8)}`,
          );
        const markdownPath = path.join(extractDir, 'full.md');
        await checkCurrentPdf(pdfPath, options.pdfSha256);
        await writeTextFileAtomically(markdownPath, markdownText, signal);
        sendStatus('done', '');

        return {
          batchId: taskId,
          dataId: taskId,
          pdfSha256: options.pdfSha256,
          fileName,
          state: 'done',
          fullZipUrl: markdownUrl,
          contentJsonText: null,
          middleJsonText: null,
          markdownText,
          assetRootDir: extractDir,
          contentJsonPath: null,
          middleJsonPath: null,
          markdownPath,
          zipEntries: ['full.md'],
        };
      } catch (error) {
        if (signal.aborted) {
          throw new Error('MinerU lightweight parse timed out. Please retry or use the precise API.');
        }
        throw error;
      } finally {
        clearTimeout(timeoutId);
      }
    },
  };
}

module.exports = { createMineruCommands };
