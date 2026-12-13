import { useCallback, useEffect, useRef, useState } from 'react';
import { useBrowserLayoutEffect } from '../../hooks/useBrowserLayoutEffect';

import { mineruStateMessage, runMineruParse } from './mineruOcrFallback';
import { resolveSummaryOutputLanguage } from '../../services/summaryLanguage';
import { buildMineruCachePaths } from '../../utils/mineruCache';
import {
  clampBatchConcurrency,
  EMPTY_BATCH_PROGRESS,
  getAutoParseAttemptKey,
  getAutoSummaryAttemptKey,
  sleep,
  type BatchProgressState,
} from './readerShared';
import type { UseReaderLibraryActionsOptions } from './readerLibraryActionTypes';

interface UseReaderLibraryBatchActionsOptions
  extends Pick<
    UseReaderLibraryActionsOptions,
    | 'allKnownItems'
    | 'configHydrated'
    | 'findExistingMineruOutput'
    | 'generateLibraryPreview'
    | 'itemParseStatusMap'
    | 'l'
    | 'mineruApiToken'
    | 'saveLibraryMineruParseCache'
    | 'setError'
    | 'setPreferencesOpen'
    | 'setStatusMessage'
    | 'settings'
    | 'summaryConfigured'
    | 'syncLibraryParsedState'
  > {}

export interface UseReaderLibraryBatchActionsResult {
  batchMineruPaused: boolean;
  batchMineruProgress: BatchProgressState;
  batchMineruRunning: boolean;
  batchSummaryPaused: boolean;
  batchSummaryProgress: BatchProgressState;
  batchSummaryRunning: boolean;
  handleBatchGenerateSummaries: (options?: { auto?: boolean }) => Promise<void>;
  handleBatchMineruParse: (options?: { auto?: boolean }) => Promise<void>;
  handleCancelBatchMineru: () => void;
  handleCancelBatchSummary: () => void;
  handleToggleBatchMineruPause: () => void;
  handleToggleBatchSummaryPause: () => void;
}

export function useReaderLibraryBatchActions({
  allKnownItems,
  configHydrated,
  findExistingMineruOutput,
  generateLibraryPreview,
  itemParseStatusMap,
  l,
  mineruApiToken,
  saveLibraryMineruParseCache,
  setError,
  setPreferencesOpen,
  setStatusMessage,
  settings,
  summaryConfigured,
  syncLibraryParsedState,
}: UseReaderLibraryBatchActionsOptions): UseReaderLibraryBatchActionsResult {
  const autoMineruAttemptedRef = useRef<Set<string>>(new Set());
  const autoSummaryAttemptedRef = useRef<Set<string>>(new Set());
  const batchMineruRunningRef = useRef(false);
  const batchSummaryRunningRef = useRef(false);
  const batchSummaryAutomaticRef = useRef(false);
  const batchMineruPausedRef = useRef(false);
  const batchSummaryPausedRef = useRef(false);
  const batchMineruCancelRequestedRef = useRef(false);
  const batchSummaryCancelRequestedRef = useRef(false);

  const [batchMineruRunning, setBatchMineruRunning] = useState(false);
  const [batchSummaryRunning, setBatchSummaryRunning] = useState(false);
  const [batchMineruPaused, setBatchMineruPaused] = useState(false);
  const [batchSummaryPaused, setBatchSummaryPaused] = useState(false);
  const [batchMineruProgress, setBatchMineruProgress] = useState<BatchProgressState>(
    EMPTY_BATCH_PROGRESS,
  );
  const [batchSummaryProgress, setBatchSummaryProgress] = useState<BatchProgressState>(
    EMPTY_BATCH_PROGRESS,
  );

  const handleBatchMineruParse = useCallback(
    async (options?: { auto?: boolean }) => {
      const auto = options?.auto ?? false;

      if (batchMineruRunningRef.current) {
        return;
      }

      if (allKnownItems.length === 0) {
        if (!auto) {
          setStatusMessage(
            l('当前没有可解析的文献', 'No documents are available for parsing'),
          );
        }
        return;
      }

      const candidates = allKnownItems.filter((item) => {
        const attemptKey = getAutoParseAttemptKey(item);
        return !(auto && autoMineruAttemptedRef.current.has(attemptKey));
      });

      if (candidates.length === 0) {
        if (!auto) {
          setStatusMessage(
            l(
              '当前没有需要执行解析的文献',
              'No documents require parsing right now',
            ),
          );
        }
        return;
      }

      const concurrency = clampBatchConcurrency(settings.libraryBatchConcurrency);

      batchMineruRunningRef.current = true;
      batchMineruPausedRef.current = false;
      batchMineruCancelRequestedRef.current = false;
      setBatchMineruRunning(true);
      setBatchMineruPaused(false);
      setBatchMineruProgress({
        running: true,
        paused: false,
        cancelRequested: false,
        total: candidates.length,
        completed: 0,
        succeeded: 0,
        skipped: 0,
        failed: 0,
        currentLabel: candidates[0]?.title ?? '',
      });

      let parsedCount = 0;
      let existingCount = 0;
      let skippedCount = 0;
      let failedCount = 0;
      let completedCount = 0;
      let successCount = 0;
      let lastErrorMessage = '';
      let cursor = 0;

      const waitForResumeOrCancel = async () => {
        while (batchMineruPausedRef.current && !batchMineruCancelRequestedRef.current) {
          await sleep(120);
        }

        return batchMineruCancelRequestedRef.current;
      };

      const cancelled = new Error('MinerU batch cancelled before submission');
      const beforeSubmit = async () => {
        if (await waitForResumeOrCancel()) throw cancelled;
      };

      const updateProgress = (currentLabel: string) => {
        setBatchMineruProgress({
          running: true,
          paused: batchMineruPausedRef.current,
          cancelRequested: batchMineruCancelRequestedRef.current,
          total: candidates.length,
          completed: completedCount,
          succeeded: successCount,
          skipped: skippedCount,
          failed: failedCount,
          currentLabel,
        });
      };

      try {
        const runWorker = async () => {
          while (true) {
            if (await waitForResumeOrCancel()) {
              return;
            }

            const currentIndex = cursor;
            cursor += 1;

            if (currentIndex >= candidates.length || batchMineruCancelRequestedRef.current) {
              return;
            }

            const item = candidates[currentIndex];
            const attemptKey = getAutoParseAttemptKey(item);
            const currentLabel = `${currentIndex + 1}/${candidates.length} ${item.title}`;

            if (!auto) {
              setStatusMessage(
                l(
                  `批量 MinerU 解析中：${currentLabel}`,
                  `Running MinerU batch parsing: ${currentLabel}`,
                ),
              );
            }

            updateProgress(currentLabel);

            let stoppedBeforeSubmit = false;
            try {
              const existingParse = await findExistingMineruOutput(
                item,
                auto ? 'auto' : mineruApiToken.trim() ? 'precise' : 'lightweight',
              );
              await beforeSubmit();

              if (existingParse) {
                syncLibraryParsedState(
                  item,
                  existingParse.pages,
                  existingParse.path,
                  l('已复用已有的 MinerU 结果', 'Reused the existing MinerU result'),
                );
                existingCount += 1;
                successCount += 1;
                continue;
              }

              const pdfPath = item.localPdfPath?.trim() ?? '';

              if (!pdfPath) {
                skippedCount += 1;
                continue;
              }

              const cachePaths = settings.mineruCacheDir.trim()
                ? buildMineruCachePaths(settings.mineruCacheDir.trim(), item)
                : null;
              const parseResult = await runMineruParse({
                apiToken: mineruApiToken.trim(),
                apiBaseUrl: settings.mineruApiBaseUrl,
                pdfPath,
                extractDir: cachePaths?.directory,
                language: 'ch',
                modelVersion: 'vlm',
                enableFormula: true,
                enableTable: true,
                isOcr: false,
                timeoutSecs: 900,
                pollIntervalSecs: 5,
              }, undefined, (status) => {
                const message = mineruStateMessage(status.state, l);
                if (!auto && !batchMineruCancelRequestedRef.current && !batchMineruPausedRef.current) {
                  setStatusMessage(l(
                    `批量 MinerU 解析中：${currentLabel} · ${message}`,
                    `Running MinerU batch parsing: ${currentLabel} · ${message}`,
                  ));
                }
              }, beforeSubmit);
              const { result, text } = parseResult;

              if (!text?.trim()) {
                throw new Error(
                  parseResult.mode === 'lightweight'
                    ? l(
                        'MinerU 轻量解析未返回可用的 Markdown 结果',
                        'MinerU lightweight parsing returned no usable Markdown result',
                      )
                    : l(
                        'MinerU 未返回可用的 JSON 结果',
                        'MinerU did not return a usable JSON result',
                      ),
                );
              }

              const savedPaths = await saveLibraryMineruParseCache({
                item,
                pdfPath,
                sourceKind: 'cloud',
                contentJsonText: result.contentJsonText,
                middleJsonText: result.middleJsonText,
                markdownText: result.markdownText,
                batchId: result.batchId,
                dataId: result.dataId,
                fileName: result.fileName,
                zipEntries: result.zipEntries,
              }).catch(() => null);

              const resolvedJsonPath =
                result.contentJsonPath ||
                result.middleJsonPath ||
                result.markdownPath ||
                (savedPaths
                  ? result.contentJsonText?.trim()
                    ? savedPaths.contentJsonPath
                    : result.middleJsonText?.trim()
                      ? savedPaths.middleJsonPath
                      : savedPaths.markdownPath
                  : 'full.md');
              const status = savedPaths
                ? l(
                    `已完成 MinerU 解析并写入缓存：${savedPaths.directory}`,
                    `MinerU parsing finished and was cached in: ${savedPaths.directory}`,
                  )
                : parseResult.mode === 'lightweight'
                  ? l('已完成 MinerU 轻量解析', 'MinerU lightweight parsing finished')
                  : l('已完成 MinerU 解析', 'MinerU parsing finished');

              syncLibraryParsedState(item, parseResult.pages, resolvedJsonPath, status);
              parsedCount += 1;
              successCount += 1;
            } catch (nextError) {
              if (nextError === cancelled) {
                stoppedBeforeSubmit = true;
                return;
              }
              failedCount += 1;
              lastErrorMessage =
                nextError instanceof Error
                  ? nextError.message
                  : l('MinerU 解析失败', 'MinerU parsing failed');
            } finally {
              if (!stoppedBeforeSubmit) {
                completedCount += 1;
                autoMineruAttemptedRef.current.add(attemptKey);
                updateProgress(currentLabel);
              }
            }
          }
        };

        await Promise.all(
          Array.from({ length: Math.min(concurrency, candidates.length) }, () => runWorker()),
        );
      } finally {
        const wasCancelled = batchMineruCancelRequestedRef.current;
        if (wasCancelled) {
          // Library refreshes must not restart the same queue. A manual run bypasses this set.
          for (const item of candidates) autoMineruAttemptedRef.current.add(getAutoParseAttemptKey(item));
        }
        batchMineruRunningRef.current = false;
        batchMineruPausedRef.current = false;
        setBatchMineruRunning(false);
        setBatchMineruPaused(false);
        setBatchMineruProgress({
          running: false,
          paused: false,
          cancelRequested: wasCancelled,
          total: candidates.length,
          completed: completedCount,
          succeeded: successCount,
          skipped: skippedCount,
          failed: failedCount,
          currentLabel:
            wasCancelled
              ? l(
                  `MinerU 批处理已取消，已完成 ${completedCount}/${candidates.length}`,
                  `MinerU batch cancelled after ${completedCount}/${candidates.length}`,
                )
              : candidates.length > 0
                ? l(
                    `批量解析进度 ${completedCount}/${candidates.length}`,
                    `Batch parse progress ${completedCount}/${candidates.length}`,
                  )
                : '',
        });
      }

      if (!auto || batchMineruCancelRequestedRef.current) {
        if (lastErrorMessage && !batchMineruCancelRequestedRef.current) {
          setError(lastErrorMessage);
        }

        setStatusMessage(
          batchMineruCancelRequestedRef.current
            ? l(
                `MinerU 批处理已取消：新增 ${parsedCount}，复用 ${existingCount}，跳过 ${skippedCount}，失败 ${failedCount}`,
                `MinerU batch cancelled: parsed ${parsedCount}, reused ${existingCount}, skipped ${skippedCount}, failed ${failedCount}`,
              )
            : l(
                `MinerU 批处理完成：新增 ${parsedCount}，复用 ${existingCount}，跳过 ${skippedCount}，失败 ${failedCount}`,
                `MinerU batch finished: parsed ${parsedCount}, reused ${existingCount}, skipped ${skippedCount}, failed ${failedCount}`,
              ),
        );
      }
    },
    [
      allKnownItems,
      findExistingMineruOutput,
      l,
      mineruApiToken,
      saveLibraryMineruParseCache,
      setError,
      setPreferencesOpen,
      setStatusMessage,
      settings.libraryBatchConcurrency,
      settings.mineruCacheDir,
      settings.mineruApiBaseUrl,
      syncLibraryParsedState,
    ],
  );

  const handleBatchGenerateSummaries = useCallback(
    async (options?: { auto?: boolean }) => {
      const auto = options?.auto ?? false;

      if (batchSummaryRunningRef.current) {
        return;
      }

      if (!summaryConfigured) {
        if (!auto) {
          setPreferencesOpen(true);
          setError(l('缺少概览模型配置', 'Overview model configuration is missing'));
          setStatusMessage(
            l('缺少概览模型配置', 'Overview model configuration is missing'),
          );
        }
        return;
      }

      if (allKnownItems.length === 0) {
        if (!auto) {
          setStatusMessage(
            l(
              '当前没有可生成概览的文献',
              'No documents are available for overview generation',
            ),
          );
        }
        return;
      }

      const concurrency = clampBatchConcurrency(settings.libraryBatchConcurrency);
      // Claim the batch synchronously. Let the bounded preview workers read
      // Markdown, structured JSON or PDF text using the same path as a single overview.
      const mode = settings.summarySourceMode;
      const language = resolveSummaryOutputLanguage(settings);
      const queued = new Set<string>();
      const candidates = allKnownItems.map((item) => {
        const pendingKey = getAutoSummaryAttemptKey(item, mode, language, false);
        const readyKey = mode === 'mineru-markdown'
          ? getAutoSummaryAttemptKey(item, mode, language, true)
          : pendingKey;
        const attemptKey = itemParseStatusMap[item.workspaceId] ? readyKey : pendingKey;
        return { item, attemptKey, pendingKey, readyKey };
      }).filter(({ attemptKey }) => {
        if (queued.has(attemptKey) || (auto && autoSummaryAttemptedRef.current.has(attemptKey))) {
          return false;
        }
        queued.add(attemptKey);
        return true;
      });

      // The index can catch up after a model call has already started. A status
      // change alone must not send that document again, even after an error.
      const remember = (candidate: (typeof candidates)[number]) => {
        autoSummaryAttemptedRef.current.add(candidate.readyKey);
        autoSummaryAttemptedRef.current.add(candidate.pendingKey);
      };

      if (candidates.length === 0) {
        if (!auto) {
          setStatusMessage(
            l(
              '当前没有需要生成概览的文献',
              'No documents require overview generation right now',
            ),
          );
        }
        return;
      }

      batchSummaryRunningRef.current = true;
      batchSummaryAutomaticRef.current = auto;
      batchSummaryPausedRef.current = false;
      batchSummaryCancelRequestedRef.current = false;
      setBatchSummaryRunning(true);
      setBatchSummaryPaused(false);
      setBatchSummaryProgress({
        running: true,
        paused: false,
        cancelRequested: false,
        total: candidates.length,
        completed: 0,
        succeeded: 0,
        skipped: 0,
        failed: 0,
        currentLabel: candidates[0]?.item.title ?? '',
      });

      let succeededCount = 0;
      let skippedCount = 0;
      let failedCount = 0;
      let completedCount = 0;
      let cursor = 0;

      const waitForResumeOrCancel = async () => {
        while (batchSummaryPausedRef.current && !batchSummaryCancelRequestedRef.current) {
          await sleep(120);
        }

        return batchSummaryCancelRequestedRef.current;
      };

      const updateProgress = (currentLabel: string) => {
        setBatchSummaryProgress({
          running: true,
          paused: batchSummaryPausedRef.current,
          cancelRequested: batchSummaryCancelRequestedRef.current,
          total: candidates.length,
          completed: completedCount,
          succeeded: succeededCount,
          skipped: skippedCount,
          failed: failedCount,
          currentLabel,
        });
      };

      try {
        const runWorker = async () => {
          while (true) {
            if (await waitForResumeOrCancel()) {
              return;
            }

            const currentIndex = cursor;
            cursor += 1;

            if (currentIndex >= candidates.length || batchSummaryCancelRequestedRef.current) {
              return;
            }

            const candidate = candidates[currentIndex];
            const currentLabel = `${currentIndex + 1}/${candidates.length} ${candidate.item.title}`;

            if (!auto) {
              setStatusMessage(
                l(
                  `正在批量生成概览：${currentLabel}`,
                  `Generating overviews in batch: ${currentLabel}`,
                ),
              );
            }

            updateProgress(currentLabel);

            let cancelled = false;
            try {
              if (
                settings.summarySourceMode === 'pdf-text' &&
                !candidate.item.localPdfPath?.trim()
              ) {
                skippedCount += 1;
                continue;
              }

              const outcome = await generateLibraryPreview(candidate.item, false, {
                allowGenerate: true,
                automatic: auto,
                canSubmit: async () => {
                  if (await waitForResumeOrCancel()) return false;
                  remember(candidate);
                  return true;
                },
              });

              if (outcome === 'cancelled') {
                cancelled = true;
                return;
              } else if (outcome === 'failed') {
                failedCount += 1;
              } else if (outcome === 'skipped') {
                skippedCount += 1;
              } else {
                succeededCount += 1;
                remember(candidate);
              }
            } catch {
              failedCount += 1;
            } finally {
              if (!cancelled) {
                completedCount += 1;
                autoSummaryAttemptedRef.current.add(candidate.attemptKey);
                updateProgress(currentLabel);
              }
            }
          }
        };

        await Promise.all(
          Array.from({ length: Math.min(concurrency, candidates.length) }, () => runWorker()),
        );
      } finally {
        const wasCancelled = batchSummaryCancelRequestedRef.current;
        if (wasCancelled) candidates.forEach(remember);
        batchSummaryRunningRef.current = false;
        batchSummaryAutomaticRef.current = false;
        batchSummaryPausedRef.current = false;
        setBatchSummaryRunning(false);
        setBatchSummaryPaused(false);
        setBatchSummaryProgress({
          running: false,
          paused: false,
          cancelRequested: wasCancelled,
          total: candidates.length,
          completed: completedCount,
          succeeded: succeededCount,
          skipped: skippedCount,
          failed: failedCount,
          currentLabel:
            wasCancelled
              ? l(
                  `批量概览已取消，已完成 ${completedCount}/${candidates.length}`,
                  `Batch overview cancelled after ${completedCount}/${candidates.length}`,
                )
              : candidates.length > 0
                ? l(
                    `批量概览进度 ${completedCount}/${candidates.length}`,
                    `Batch overview progress ${completedCount}/${candidates.length}`,
                  )
                : '',
        });
      }

      if (!auto || batchSummaryCancelRequestedRef.current) {
        setStatusMessage(
          batchSummaryCancelRequestedRef.current
            ? l(
                `概览批处理已取消：成功 ${succeededCount}，跳过 ${skippedCount}，失败 ${failedCount}`,
                `Overview batch cancelled: succeeded ${succeededCount}, skipped ${skippedCount}, failed ${failedCount}`,
              )
            : l(
                `概览批处理完成：成功 ${succeededCount}，跳过 ${skippedCount}，失败 ${failedCount}`,
                `Overview batch finished: succeeded ${succeededCount}, skipped ${skippedCount}, failed ${failedCount}`,
              ),
        );
      }
    },
    [
      allKnownItems,
      generateLibraryPreview,
      itemParseStatusMap,
      l,
      setError,
      setPreferencesOpen,
      setStatusMessage,
      settings,
      summaryConfigured,
    ],
  );

  const handleToggleBatchMineruPause = useCallback(() => {
    if (!batchMineruRunningRef.current || batchMineruCancelRequestedRef.current) {
      return;
    }

    const nextPaused = !batchMineruPausedRef.current;
    batchMineruPausedRef.current = nextPaused;
    setBatchMineruPaused(nextPaused);
    setBatchMineruProgress((current) =>
      current.running
        ? {
            ...current,
            paused: nextPaused,
            cancelRequested: batchMineruCancelRequestedRef.current,
          }
        : current,
    );
    setStatusMessage(
      nextPaused
        ? l('已暂停 MinerU 批量解析', 'Paused the MinerU batch parsing')
        : l('已继续 MinerU 批量解析', 'Resumed the MinerU batch parsing'),
    );
  }, [l, setStatusMessage]);

  const handleCancelBatchMineru = useCallback(() => {
    if (!batchMineruRunningRef.current || batchMineruCancelRequestedRef.current) {
      return;
    }

    batchMineruCancelRequestedRef.current = true;
    batchMineruPausedRef.current = false;
    setBatchMineruPaused(false);
    setBatchMineruProgress((current) =>
      current.running
        ? {
            ...current,
            paused: false,
            cancelRequested: true,
            currentLabel:
              current.currentLabel ||
              l(
                '正在等待当前任务结束后取消…',
                'Waiting for the current task to finish before cancelling...',
              ),
          }
        : current,
    );
    setStatusMessage(
      l(
        '不再提交新的解析任务，正在等待已提交的任务结束。',
        'Stopping new submissions. Waiting for submitted MinerU tasks to finish.',
      ),
    );
  }, [l, setStatusMessage]);

  const handleToggleBatchSummaryPause = useCallback(() => {
    if (!batchSummaryRunningRef.current || batchSummaryCancelRequestedRef.current) {
      return;
    }

    const nextPaused = !batchSummaryPausedRef.current;
    batchSummaryPausedRef.current = nextPaused;
    setBatchSummaryPaused(nextPaused);
    setBatchSummaryProgress((current) =>
      current.running
        ? {
            ...current,
            paused: nextPaused,
            cancelRequested: batchSummaryCancelRequestedRef.current,
          }
        : current,
    );
    setStatusMessage(
      nextPaused
        ? l('已暂停批量概览生成', 'Paused the batch overview generation')
        : l('已继续批量概览生成', 'Resumed the batch overview generation'),
    );
  }, [l, setStatusMessage]);

  const handleCancelBatchSummary = useCallback(() => {
    if (!batchSummaryRunningRef.current || batchSummaryCancelRequestedRef.current) {
      return;
    }

    batchSummaryCancelRequestedRef.current = true;
    batchSummaryPausedRef.current = false;
    setBatchSummaryPaused(false);
    setBatchSummaryProgress((current) =>
      current.running
        ? {
            ...current,
            paused: false,
            cancelRequested: true,
            currentLabel:
              current.currentLabel ||
              l(
                '正在等待当前任务结束后取消…',
                'Waiting for the current task to finish before cancelling...',
              ),
          }
        : current,
    );
    setStatusMessage(
      l(
        '不再发起新的概览请求，正在等待已提交的任务结束。',
        'Stopping new overviews. Waiting for submitted requests to finish.',
      ),
    );
  }, [l, setStatusMessage]);

  useEffect(() => {
    autoMineruAttemptedRef.current.clear();
  }, [
    mineruApiToken,
    settings.mineruApiBaseUrl,
    settings.autoLoadSiblingJson,
    settings.autoMineruParse,
    settings.mineruCacheDir,
  ]);

  useBrowserLayoutEffect(() => {
    // canSubmit checks this flag after local reads and before handing text
    // to the model. Turning off automation does not cancel a manual batch.
    if (batchSummaryAutomaticRef.current && (!settings.autoGenerateSummary || !summaryConfigured)) {
      handleCancelBatchSummary();
    }
  }, [handleCancelBatchSummary, settings.autoGenerateSummary, summaryConfigured]);

  useEffect(() => {
    autoSummaryAttemptedRef.current.clear();
  }, [
    settings.autoGenerateSummary,
    settings.autoLoadSiblingJson,
    settings.mineruCacheDir,
    settings.summaryOutputLanguage,
    settings.summarySourceMode,
    settings.uiLanguage,
    summaryConfigured,
  ]);

  useEffect(() => {
    if (!configHydrated || !settings.autoMineruParse) {
      return;
    }

    if (batchMineruRunningRef.current) {
      return;
    }

    void handleBatchMineruParse({ auto: true });
  }, [
    allKnownItems,
    configHydrated,
    handleBatchMineruParse,
    settings.autoMineruParse,
  ]);

  useEffect(() => {
    if (!configHydrated || !settings.autoGenerateSummary || !summaryConfigured) {
      return;
    }

    if (batchSummaryRunningRef.current) {
      return;
    }

    void handleBatchGenerateSummaries({ auto: true });
  }, [
    allKnownItems,
    batchSummaryRunning,
    configHydrated,
    handleBatchGenerateSummaries,
    itemParseStatusMap,
    settings.autoGenerateSummary,
    settings.summaryOutputLanguage,
    settings.uiLanguage,
    summaryConfigured,
  ]);

  return {
    batchMineruPaused,
    batchMineruProgress,
    batchMineruRunning,
    batchSummaryPaused,
    batchSummaryProgress,
    batchSummaryRunning,
    handleBatchGenerateSummaries,
    handleBatchMineruParse,
    handleCancelBatchMineru,
    handleCancelBatchSummary,
    handleToggleBatchMineruPause,
    handleToggleBatchSummaryPause,
  };
}
