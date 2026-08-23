import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { AuthRequiredError, ArgumentError } from '@jackwener/opencli/errors';
import {
    buildDescriptionWithTags,
    PUBLISH_ERROR_CODES,
    classifyPlatformFailure,
    throwPublishFailure,
    requireBrowserUploadSupport,
    setFileInput,
    successResult,
    unknownResult,
    unsupportedResult,
    validateVideoPublishInput,
    visibleElementScript,
} from '../_shared/video-publish.js';
import {
    installVidHook,
    buildProjectPostBody,
    projectPost,
    readUploadSnapshot,
    resetUploadCapture,
    generateCreationId,
} from './_shared/api-publish.js';

const PLATFORM = 'tiktok';
const DOMAIN = 'www.tiktok.com';
const UPLOAD_URL = 'https://www.tiktok.com/tiktokstudio/upload';
const FILE_SELECTORS = [
    'input[type="file"][accept*="video"]',
    'input[type="file"]',
];
const READY_TIMEOUT_MS = 180_000;
const READY_POLL_MS = 1500;
const CAPTION_READY_TIMEOUT_MS = 45_000;
const CAPTION_READY_POLL_MS = 500;
const SUBMIT_TIMEOUT_MS = 90_000;
const SUBMIT_POLL_MS = 1500;
const UPLOAD_STALL_MS = 90_000;
const UPLOAD_DIAGNOSTIC_PREFIX = 'OPENCLI_DIAGNOSTIC ';
const UPLOAD_DIAGNOSTIC_HEARTBEAT_MS = 10_000;
const UPLOAD_DIAGNOSTIC_MAX_FRAMES = 64;

function remainingMs(deadlineAt) {
    return Math.max(0, deadlineAt - Date.now());
}

function phaseDeadline(deadlineAt, maxMs) {
    return Math.min(deadlineAt, Date.now() + maxMs);
}

function publishDeadlines(totalBudgetMs, startedAt = Date.now()) {
    const deadlineAt = startedAt + totalBudgetMs;
    if (totalBudgetMs <= 180_000) {
        return { deadlineAt, uploadDeadlineAt: deadlineAt, writeStartBy: deadlineAt };
    }
    const receiptReserveMs = Math.min(90_000, Math.max(30_000, Math.floor(totalBudgetMs * 0.2)));
    return {
        deadlineAt,
        uploadDeadlineAt: startedAt + Math.floor(totalBudgetMs * 0.6),
        writeStartBy: deadlineAt - receiptReserveMs,
    };
}

const CAPTION_SELECTORS = [
    '[data-e2e="caption-input"] [contenteditable]:not([contenteditable="false"])',
    '[data-e2e="caption-input"] textarea',
    '[data-e2e="caption"] [contenteditable]:not([contenteditable="false"])',
    '[data-e2e="caption"] textarea',
    '.public-DraftEditor-content',
    '[contenteditable]:not([contenteditable="false"])[role="textbox"]',
    // TikTok has shipped both contenteditable="true" (DraftJS) and
    // contenteditable="plaintext-only" editors. Match the semantic attribute
    // instead of pinning the selector to one implementation value.
    '[contenteditable]:not([contenteditable="false"])',
    'textarea',
];

function unsupportedForInput(input) {
    if (input.cover) {
        return unsupportedResult(PLATFORM, 'cover', 'TikTok cover selection is not automated yet; pass no --cover or handle cover manually.');
    }
    if (input.account) {
        return unsupportedResult(PLATFORM, 'account', 'TikTok account switching is not automated yet; use the active logged-in browser account.');
    }
    if (input.privacy !== 'public') {
        return unsupportedResult(PLATFORM, 'privacy', 'TikTok publish adapter currently supports public immediate publish only.');
    }
    if (input.draft) {
        return unsupportedResult(PLATFORM, 'draft', 'TikTok draft save is not automated yet; immediate publish is supported.');
    }
    return null;
}

// Parse the --schedule value into an absolute instant (epoch ms). We deliberately
// do NOT derive wall-clock fields here: the TikTok Studio picker shows the
// BROWSER's local time, so the Y/M/D/H/M to select must be computed browser-side
// from this instant (see setTikTokSchedule), never from the Node process timezone.
// Accepts ISO8601 (with Z/offset), epoch seconds, or epoch ms. Out-of-window times
// are not rejected here — the picker snaps them to the nearest available slot.
function parseScheduleInstant(raw) {
    const s = String(raw ?? '').trim();
    if (!s) throw new ArgumentError('tiktok schedule time is empty');
    let epochMs;
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        epochMs = n < 1e12 ? n * 1000 : n; // seconds vs milliseconds heuristic
    } else {
        epochMs = new Date(s).getTime();
    }
    if (!Number.isFinite(epochMs)) {
        throw new ArgumentError(`tiktok could not parse schedule time: ${raw}`);
    }
    if (epochMs <= Date.now()) {
        throw new ArgumentError('tiktok schedule time must be in the future');
    }
    return { epochMs };
}

async function assertTikTokLoggedIn(page) {
    const state = await page.evaluate(`
        (() => {
            const text = (document.body?.innerText || '').replace(/\\s+/g, ' ');
            const url = location.href;
            const hasFileInput = !!document.querySelector('input[type="file"]');
            const loginLike = /log in|sign up|continue with google|继续|登录|注册/i.test(text);
            const uploadLike = /upload|select file|drag and drop|上传|选择文件/i.test(text) || hasFileInput;
            if (/\\/login/i.test(url) || (loginLike && !uploadLike)) {
                return { ok: false, message: 'TikTok Studio requires login' };
            }
            return { ok: true, url };
        })()
    `);
    if (!state?.ok) {
        throw new AuthRequiredError(DOMAIN, state?.message || 'TikTok Studio requires login');
    }
}

// A previous interrupted editing session (killed browser, the nav-misclick bug, a user
// closing mid-edit) makes TikTok Studio pop "A video you were editing wasn't saved.
// Continue editing?" (Discard / Continue) on the next /upload visit. While that dialog
// is up the file input is not rendered, so a fresh publish dies with "file input was
// not found". We are about to upload a new file, so discard the stale draft. Poll
// briefly — the dialog can render a beat after page load.
async function dismissTikTokDraftRestoreDialog(page, deadlineAt = Date.now() + 5_000) {
    const deadline = phaseDeadline(deadlineAt, 5_000);
    while (Date.now() < deadline) {
        const step = await page.evaluate(`
            (() => {
                ${visibleElementScript()}
                /* draftRestoreGuard */
                const hasFileInput = !!document.querySelector('input[type="file"]');
                const modal = document.querySelector('[role="dialog"], [aria-modal="true"], [class*="modal"], [class*="Modal"]');
                if (!modal) return { present: false, settled: hasFileInput };
                const text = (modal.innerText || '').replace(/\\s+/g, ' ');
                if (!/wasn'?t saved|continue editing|未保存|继续编辑/i.test(text)) return { present: false, settled: hasFileInput };
                const norm = (el) => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
                for (const el of Array.from(modal.querySelectorAll('button, [role="button"]')).filter(isVisible)) {
                    if (['discard', '放弃', '丢弃', '不保留'].includes(norm(el))) { el.click(); return { present: true, dismissed: true }; }
                }
                return { present: true, dismissed: false };
            })()
        `);
        if (step?.dismissed) {
            if (process.env.OPENCLI_DEBUG_PUBLISH) {
                process.stderr.write('[tiktok publish][debug] discarded a stale draft-restore dialog\n');
            }
            await page.wait({ time: 0.5 });
            return;
        }
        if (step?.settled && !step?.present) return;
        await page.wait({ time: Math.min(500, remainingMs(deadline)) / 1000 });
    }
    // Neither the dialog nor the file input showed up within the window — leave slow
    // page loads to setFileInput's own 45s selector wait.
}

function buildTikTokUploadReadyProbeScript() {
    return `
        (() => {
            ${visibleElementScript()}
            const text = (document.body?.innerText || document.body?.textContent || '').replace(/\\s+/g, ' ');
            if (/failed|error|try again|上传失败|处理失败/i.test(text)) {
                return { error: 'upload', message: text.slice(0, 300) };
            }
            // The editor renders before the video bytes finish uploading. Keep the
            // progress guard, but require the *caption editor* itself as the ready
            // signal. A loose /post/i button probe also matches TikTok Studio's
            // left-nav "Posts" control and used to advance this state too early.
            const uploading = /还剩\\s*\\d|取消\\s*\\d{1,3}\\s*%|\\d+(?:\\.\\d+)?\\s*MB\\s*\\/\\s*\\d|uploading|seconds?\\s*left|\\bremaining\\b/i.test(text);
            const captionSelectors = ${JSON.stringify(CAPTION_SELECTORS)};
            let captionSelector = '';
            for (const selector of captionSelectors) {
                if (Array.from(document.querySelectorAll(selector)).some(isVisible)) {
                    captionSelector = selector;
                    break;
                }
            }
            const submit = Array.from(document.querySelectorAll('[data-e2e="post_video_button"], button, [role="button"]')).find((el) => {
                if (!isVisible(el) || el.closest('nav, [role="navigation"], aside, a[href]')) return false;
                if (el.getAttribute('data-e2e') === 'post_video_button') return true;
                const label = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
                return ['post', 'post now', 'publish', 'schedule', 'schedule video', '立即发布', '发布', '预约发布', '定时发布'].includes(label);
            });
            return {
                ok: !uploading && Boolean(captionSelector),
                uploading,
                captionSelector,
                hasSubmit: Boolean(submit),
                url: location.href,
            };
        })()
    `;
}

function isoTime(value) {
    const time = Number(value);
    if (!Number.isFinite(time) || time <= 0) return null;
    const date = new Date(time);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function nonNegativeInt(value) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? Math.floor(number) : 0;
}

function safeIdentifier(value) {
    const text = String(value || '').trim();
    return /^[A-Za-z0-9_-]{1,160}$/.test(text) ? text : '';
}

function safeHost(value) {
    const text = String(value || '').trim().toLowerCase();
    return /^(?:[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?))*$/.test(text) ? text : '';
}

function cloneDiagnostic(value) {
    return JSON.parse(JSON.stringify(value));
}

const NETWORK_ERROR_CODES = new Set([
    'ERR_PROXY_CONNECTION_FAILED',
    'ERR_TUNNEL_CONNECTION_FAILED',
    'ERR_NAME_NOT_RESOLVED',
    'ERR_DNS_TIMED_OUT',
    'ERR_TIMED_OUT',
    'ERR_CONNECTION_TIMED_OUT',
    'ERR_CONNECTION_RESET',
    'ERR_CONNECTION_CLOSED',
    'ERR_CONNECTION_ABORTED',
    'ERR_CONNECTION_REFUSED',
    'ERR_CONNECTION_FAILED',
    'ERR_ADDRESS_UNREACHABLE',
    'ERR_NETWORK_CHANGED',
    'ERR_INTERNET_DISCONNECTED',
    'ERR_SOCKS_CONNECTION_FAILED',
    'ERR_SSL_PROTOCOL_ERROR',
    'ERR_HTTP2_PROTOCOL_ERROR',
    'ERR_FAILED',
    'ERR_ABORTED',
    'ERR_OTHER',
]);

function createUploadDiagnosticReporter({ attemptId, expectedFileBytes, deadlineAt, stallMs, hook }) {
    let frameCount = 0;
    let lastEmittedAt = 0;
    let lastPhase = '';
    const diagnostics = {
        schemaVersion: 2,
        phase: 'preparing',
        attemptId,
        publicWriteStarted: false,
        browser: {
            uuid: safeIdentifier(process.env.OPENCLI_CDP_BROWSER_UUID),
            targetId: safeIdentifier(process.env.OPENCLI_CDP_TARGET_ID),
            targetHost: safeHost(process.env.OPENCLI_CDP_TARGET_HOST),
            pageAlive: true,
        },
        hook: {
            installed: hook?.installed === true || hook?.already === true,
            attemptMatch: true,
            installedAt: isoTime(hook?.installedAt),
        },
        upload: {
            transport: null,
            expectedFileBytes: nonNegativeInt(expectedFileBytes),
            loaded: 0,
            total: 0,
            firstProgressAt: null,
            lastProgressAt: null,
            maxProgressGapMs: 0,
            activeRequests: 0,
            completedRequests: 0,
            bytesPossiblyCompleteAt: null,
        },
        xhr: {
            lastEvent: null,
            lastStatus: null,
            errorCount: 0,
            abortCount: 0,
            loadendCount: 0,
        },
        network: {
            lastEvent: null,
            lastHttpStatus: null,
            failureKind: null,
            errorCode: null,
        },
        tos: {
            finishReceived: false,
            finishReceivedAt: null,
            videoIdReceived: false,
        },
        softStallMs: nonNegativeInt(stallMs),
        uploadDeadlineAt: isoTime(deadlineAt),
        lastSnapshotAt: new Date().toISOString(),
    };

    const emit = (force = false) => {
        const now = Date.now();
        const phaseChanged = diagnostics.phase !== lastPhase;
        if (!force && !phaseChanged && now - lastEmittedAt < UPLOAD_DIAGNOSTIC_HEARTBEAT_MS) return;
        if (frameCount >= UPLOAD_DIAGNOSTIC_MAX_FRAMES) return;
        lastPhase = diagnostics.phase;
        lastEmittedAt = now;
        frameCount += 1;
        if (process.env.OPENCLI_DIAGNOSTICS_JSONL === '1') {
            process.stderr.write(`${UPLOAD_DIAGNOSTIC_PREFIX}${JSON.stringify(diagnostics)}\n`);
        }
    };

    const nestedFields = {
        browser: ['uuid', 'targetId', 'targetHost', 'pageAlive'],
        hook: ['installed', 'attemptMatch', 'installedAt'],
        upload: ['transport', 'expectedFileBytes', 'loaded', 'total', 'firstProgressAt', 'lastProgressAt', 'maxProgressGapMs', 'activeRequests', 'completedRequests', 'bytesPossiblyCompleteAt'],
        xhr: ['lastEvent', 'lastStatus', 'errorCount', 'abortCount', 'loadendCount'],
        network: ['lastEvent', 'lastHttpStatus', 'failureKind', 'errorCode'],
        tos: ['finishReceived', 'finishReceivedAt', 'videoIdReceived'],
    };

    const update = (patch, force = false) => {
        if (patch.phase) diagnostics.phase = patch.phase;
        if (patch.publicWriteStarted !== undefined) diagnostics.publicWriteStarted = patch.publicWriteStarted;
        for (const [section, fields] of Object.entries(nestedFields)) {
            if (!patch[section] || typeof patch[section] !== 'object') continue;
            for (const field of fields) {
                if (Object.hasOwn(patch[section], field)) diagnostics[section][field] = patch[section][field];
            }
        }
        diagnostics.lastSnapshotAt = new Date().toISOString();
        emit(force);
        return cloneDiagnostic(diagnostics);
    };

    return {
        update,
        current: () => cloneDiagnostic(diagnostics),
    };
}

function uploadDetails(reporter) {
    return { tiktokUploadDiagnostics: reporter.current() };
}

function throwUploadFailure(reporter, code, message) {
    const phase = code === PUBLISH_ERROR_CODES.uploadNetworkFailed
        ? 'network_failed'
        : code === PUBLISH_ERROR_CODES.uploadHttpFailed
            ? 'http_failed'
            : code === PUBLISH_ERROR_CODES.uploadObservationLost
                ? 'observation_recovering'
                : code === PUBLISH_ERROR_CODES.uploadFinalizeTimeout
                    ? 'awaiting_tos_finish'
                    : 'deadline_exceeded';
    reporter.update({ phase }, true);
    throwPublishFailure(code, message, undefined, uploadDetails(reporter));
}

function uploadTelemetryPatch(upload, localProgress) {
    const telemetry = upload?.telemetry && typeof upload.telemetry === 'object' ? upload.telemetry : {};
    const xhr = telemetry.xhr && typeof telemetry.xhr === 'object' ? telemetry.xhr : {};
    const tos = telemetry.tos && typeof telemetry.tos === 'object' ? telemetry.tos : {};
    const loaded = Math.max(nonNegativeInt(telemetry.loaded), nonNegativeInt(upload?.progress?.loaded));
    const total = Math.max(nonNegativeInt(telemetry.total), nonNegativeInt(upload?.progress?.total));
    return {
        upload: {
            transport: telemetry.transport === 'xhr' || telemetry.transport === 'fetch' ? telemetry.transport : null,
            loaded,
            total,
            firstProgressAt: isoTime(telemetry.firstProgressAt ?? localProgress.firstProgressAt),
            lastProgressAt: isoTime(telemetry.lastProgressAt ?? localProgress.lastProgressAt),
            maxProgressGapMs: Math.max(nonNegativeInt(telemetry.maxProgressGapMs), nonNegativeInt(localProgress.maxProgressGapMs)),
            activeRequests: nonNegativeInt(telemetry.activeRequests),
            completedRequests: nonNegativeInt(telemetry.completedRequests),
            bytesPossiblyCompleteAt: isoTime(telemetry.bytesPossiblyCompleteAt),
        },
        xhr: {
            lastEvent: ['progress', 'error', 'abort', 'loadend'].includes(xhr.lastEvent) ? xhr.lastEvent : null,
            lastStatus: Number.isInteger(Number(xhr.lastStatus)) && Number(xhr.lastStatus) >= 0 && Number(xhr.lastStatus) <= 599
                ? Number(xhr.lastStatus)
                : null,
            errorCount: nonNegativeInt(xhr.errorCount),
            abortCount: nonNegativeInt(xhr.abortCount),
            loadendCount: nonNegativeInt(xhr.loadendCount),
        },
        tos: {
            finishReceived: tos.finishReceived === true,
            finishReceivedAt: isoTime(tos.finishReceivedAt),
            videoIdReceived: tos.videoIdReceived === true,
        },
    };
}

async function updateNetworkDiagnostics(page, reporter) {
    if (!page.readNetworkCapture) return;
    const entries = await page.readNetworkCapture();
    if (!Array.isArray(entries)) return;
    for (const raw of entries) {
        if (!raw || typeof raw !== 'object') continue;
        const status = Number(raw.responseStatus);
        const failureKind = ['proxy', 'tunnel', 'dns', 'tls', 'timeout', 'reset', 'aborted', 'other'].includes(raw.failureKind)
            ? raw.failureKind
            : null;
        const lastEvent = ['request_started', 'response_received', 'loading_finished', 'loading_failed'].includes(raw.networkEvent)
            ? raw.networkEvent
            : null;
        const errorCode = typeof raw.errorCode === 'string' && NETWORK_ERROR_CODES.has(raw.errorCode)
            ? raw.errorCode
            : lastEvent === 'loading_failed' ? 'ERR_OTHER' : null;
        reporter.update({
            network: {
                ...(lastEvent ? { lastEvent } : {}),
                ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { lastHttpStatus: status } : {}),
                ...(failureKind ? { failureKind } : {}),
                ...(errorCode ? { errorCode } : {}),
            },
        });
    }
}

async function waitForPublishRoute(page, {
    mode = 'auto',
    deadlineAt,
    attemptId = '',
    pollMs = READY_POLL_MS,
    stallMs = UPLOAD_STALL_MS,
    reporter,
} = {}) {
    if (mode === 'dom') {
        while (Date.now() < deadlineAt) {
            const dom = await page.evaluate(buildTikTokUploadReadyProbeScript());
            if (dom?.ok) return { kind: 'dom', diagnostics: reporter?.current() };
            classifyPlatformFailure(PLATFORM, DOMAIN, dom, 'TikTok upload failed');
            await page.wait({ time: Math.min(pollMs, remainingMs(deadlineAt)) / 1000 });
        }
        if (reporter) throwUploadFailure(reporter, PUBLISH_ERROR_CODES.uploadDeadlineExceeded, 'TikTok DOM upload did not become publishable before the upload deadline');
        throwPublishFailure(PUBLISH_ERROR_CODES.uploadDeadlineExceeded, 'TikTok DOM upload did not become publishable before the upload deadline');
    }

    let lastLoaded = -1;
    let lastProgressUpdatedAt = -1;
    let lastAdvancedAt = Date.now();
    const localProgress = { firstProgressAt: null, lastProgressAt: null, maxProgressGapMs: 0 };
    let observationLost = false;

    while (Date.now() < deadlineAt) {
        let upload;
        try {
            upload = await readUploadSnapshot(page);
            observationLost = false;
        } catch {
            observationLost = true;
            reporter?.update({
                phase: 'observation_recovering',
                browser: { pageAlive: false },
                network: { lastEvent: 'cdp_disconnected', failureKind: 'cdp_disconnected' },
            }, true);
            const reconnected = await page.reconnectSameTarget?.().catch(() => false) ?? false;
            if (reconnected) {
                await page.startNetworkCapture?.('/upload/v1/tos-').catch(() => false);
            }
            await page.wait({ time: Math.min(pollMs, remainingMs(deadlineAt)) / 1000 });
            continue;
        }
        // Once this invocation has fenced an upload with an attempt id, a snapshot
        // without that same identity is unsafe: it may be a stale persistent-tab
        // video id from an earlier upload. Fail closed instead of writing it.
        if (attemptId && upload.attemptId !== attemptId) {
            observationLost = true;
            reporter?.update({
                phase: 'observation_recovering',
                browser: { pageAlive: true, targetHost: safeHost(upload.targetHost) },
                hook: { installed: upload.hookInstalled === true, attemptMatch: false },
                network: { lastEvent: 'target_lost', failureKind: 'page_lost' },
            }, true);
            await page.wait({ time: Math.min(pollMs, remainingMs(deadlineAt)) / 1000 });
            continue;
        }
        if (upload.hookInstalled !== true) observationLost = true;

        const loaded = upload.progress?.loaded;
        const validProgress = Number.isFinite(loaded) && Number.isFinite(upload.progress?.total) && upload.progress.total > 0 && loaded >= 0;
        if (validProgress) {
            const updatedAt = Number(upload.progress?.updatedAt);
            // XHR chunks commonly reset `loaded` to zero for each request. A
            // newer progress event is still proof that bytes are moving, even
            // when the numeric counter is lower than the previous chunk.
            if (Number.isFinite(updatedAt) && updatedAt > lastProgressUpdatedAt) {
                lastProgressUpdatedAt = updatedAt;
                if (localProgress.lastProgressAt !== null) {
                    localProgress.maxProgressGapMs = Math.max(localProgress.maxProgressGapMs, Date.now() - localProgress.lastProgressAt);
                }
                localProgress.firstProgressAt ??= Date.now();
                localProgress.lastProgressAt = Date.now();
                lastAdvancedAt = Date.now();
            } else if (loaded > lastLoaded) {
                if (localProgress.lastProgressAt !== null) {
                    localProgress.maxProgressGapMs = Math.max(localProgress.maxProgressGapMs, Date.now() - localProgress.lastProgressAt);
                }
                localProgress.firstProgressAt ??= Date.now();
                localProgress.lastProgressAt = Date.now();
                lastAdvancedAt = Date.now();
            }
            if (loaded > lastLoaded) lastLoaded = loaded;
        }

        const telemetryPatch = uploadTelemetryPatch(upload, localProgress);
        const bytesPossiblyComplete = Boolean(telemetryPatch.upload.bytesPossiblyCompleteAt)
            || (telemetryPatch.upload.activeRequests === 0
                && telemetryPatch.upload.completedRequests > 0
                && telemetryPatch.upload.total > 0
                && telemetryPatch.upload.loaded >= telemetryPatch.upload.total);
        const stalled = Date.now() - lastAdvancedAt >= stallMs;
        const phase = observationLost
            ? 'observation_recovering'
            : bytesPossiblyComplete
                ? 'awaiting_tos_finish'
                : stalled ? 'stalled_observing' : 'sending';
        reporter?.update({
            phase,
            browser: { pageAlive: upload.pageAlive === true, targetHost: safeHost(upload.targetHost) },
            hook: { installed: upload.hookInstalled === true, attemptMatch: true },
            ...telemetryPatch,
        });

        try {
            if (reporter) await updateNetworkDiagnostics(page, reporter);
        } catch {
            observationLost = true;
            reporter?.update({
                phase: 'observation_recovering',
                network: { lastEvent: 'cdp_disconnected', failureKind: 'cdp_disconnected' },
            }, true);
        }

        if (upload.video?.video_id && (!attemptId || upload.hookInstalled === true)) {
            reporter?.update({
                phase: 'succeeded',
                tos: {
                    finishReceived: true,
                    finishReceivedAt: telemetryPatch.tos.finishReceivedAt ?? new Date().toISOString(),
                    videoIdReceived: true,
                },
            }, true);
            return { kind: 'api', video: upload.video, diagnostics: reporter?.current() };
        }

        // `auto` keeps the historical contract: prefer the current-attempt API
        // receipt, but if TikTok's editor is already publishable and the TOS hook
        // did not yield a video id, continue through the DOM path. This probe is
        // read-only and happens before either public-write boundary.
        if (mode === 'auto') {
            const dom = await page.evaluate(buildTikTokUploadReadyProbeScript());
            if (dom?.ok) {
                reporter?.update({ phase: 'succeeded' }, true);
                return { kind: 'dom', diagnostics: reporter?.current() };
            }
            classifyPlatformFailure(PLATFORM, DOMAIN, dom, 'TikTok upload failed');
        }

        const current = reporter?.current();
        // XHR error/status=0 alone is not enough to attribute a transport failure:
        // navigation and target teardown emit the same browser events. Require the
        // correlated CDP Network.loadingFailed signal before ending the upload early.
        const networkFailure = current?.network?.lastEvent === 'loading_failed'
            && !['aborted', 'page_lost', 'cdp_disconnected'].includes(current.network.failureKind);
        if (networkFailure) {
            throwUploadFailure(reporter, PUBLISH_ERROR_CODES.uploadNetworkFailed, 'TikTok TOS upload request failed before the public write');
        }
        const httpStatus = current?.network?.lastHttpStatus ?? current?.xhr?.lastStatus;
        if (Number.isInteger(httpStatus) && httpStatus >= 400) {
            reporter?.update({ phase: 'http_failed' }, true);
            throwPublishFailure(
                PUBLISH_ERROR_CODES.uploadHttpFailed,
                `TikTok TOS upload returned HTTP ${httpStatus}`,
                undefined,
                uploadDetails(reporter),
            );
        }

        await page.wait({ time: Math.min(pollMs, remainingMs(deadlineAt)) / 1000 });
    }

    if (!reporter) {
        throwPublishFailure(PUBLISH_ERROR_CODES.uploadDeadlineExceeded, 'TikTok upload did not become publishable before the upload deadline');
    }
    const final = reporter.current();
    if (observationLost || final.phase === 'observation_recovering') {
        throwUploadFailure(reporter, PUBLISH_ERROR_CODES.uploadObservationLost, 'TikTok upload observation was lost until the upload deadline');
    }
    if (final.phase === 'awaiting_tos_finish' || final.upload.bytesPossiblyCompleteAt) {
        throwUploadFailure(reporter, PUBLISH_ERROR_CODES.uploadFinalizeTimeout, 'TikTok upload bytes completed but the TOS finish response did not arrive before the upload deadline');
    }
    throwUploadFailure(reporter, PUBLISH_ERROR_CODES.uploadDeadlineExceeded, 'TikTok upload did not complete before the upload deadline');
}

async function waitForUploadReady(page, deadlineAt = Date.now() + READY_TIMEOUT_MS) {
    const deadline = deadlineAt;
    let lastState = null;
    while (Date.now() < deadline) {
        const result = await page.evaluate(buildTikTokUploadReadyProbeScript());
        lastState = result;
        if (result?.ok) return;
        classifyPlatformFailure(PLATFORM, DOMAIN, result, 'TikTok upload failed');
        await page.wait({ time: Math.min(READY_POLL_MS, remainingMs(deadline)) / 1000 });
    }
    const screenshotPath = '/tmp/tiktok_upload_ready_debug.png';
    try { await page.screenshot({ path: screenshotPath }); } catch { /* screenshot is best-effort */ }
    const state = lastState && typeof lastState === 'object'
        ? JSON.stringify({
            uploading: Boolean(lastState.uploading),
            captionSelector: lastState.captionSelector || '',
            hasSubmit: Boolean(lastState.hasSubmit),
            url: lastState.url || '',
        })
        : 'unavailable';
    throwPublishFailure(PUBLISH_ERROR_CODES.uploadFailed, `TikTok upload did not become editable before timeout (last state: ${state}); screenshot: ${screenshotPath}`);
}

// TikTok's caption box is a DraftJS editor: its text lives in React EditorState, NOT the DOM.
// setNativeText only rewrites textContent, so the model keeps its default (the uploaded file
// name) and the post ships the wrong caption. The reliable path is a real CDP click to
// activate the editor, select-all to mark the default text, then CDP Input.insertText to
// replace it through DraftJS's beforeinput handler. We verify the new text actually landed
// and retry, because DraftJS init can lag the upload-ready signal. Newlines are collapsed to
// spaces (TikTok captions are one free-text block; multi-line programmatic input is mangled).
async function fillTikTokCaption(page, text, deadlineAt = Date.now() + CAPTION_READY_TIMEOUT_MS) {
    const caption = String(text).replace(/\s*\n+\s*/g, ' ').trim();
    const probe = caption.replace(/[#@]/g, '').slice(0, 12).trim();
    const findScript = `
        (() => {
            ${visibleElementScript()}
            const sels = ${JSON.stringify(CAPTION_SELECTORS)};
            let el = null;
            for (const s of sels) { el = Array.from(document.querySelectorAll(s)).find(isVisible); if (el) break; }
            return el;
        })`;

    const selectorScript = `
        (() => {
            ${visibleElementScript()}
            const sels = ${JSON.stringify(CAPTION_SELECTORS)};
            for (const s of sels) { if (Array.from(document.querySelectorAll(s)).find(isVisible)) return s; }
            return '';
        })()
    `;
    // The editor can be replaced during TikTok's upload-to-processing transition,
    // especially on a slower CDP/AdsPower browser, so poll instead of probing once.
    let sel = '';
    const captionDeadline = phaseDeadline(deadlineAt, CAPTION_READY_TIMEOUT_MS);
    for (;;) {
        sel = await page.evaluate(selectorScript);
        if (sel || Date.now() >= captionDeadline) break;
        await page.wait({ time: Math.min(CAPTION_READY_POLL_MS, remainingMs(captionDeadline)) / 1000 });
    }
    if (!sel) {
        const screenshotPath = '/tmp/tiktok_caption_debug.png';
        try { await page.screenshot({ path: screenshotPath }); } catch { /* screenshot is best-effort */ }
        throwPublishFailure(PUBLISH_ERROR_CODES.platformError, `TikTok caption editor was not found after upload; screenshot: ${screenshotPath}`);
    }

    let filled = false;
    for (let attempt = 0; attempt < 3 && !filled && Date.now() < deadlineAt; attempt += 1) {
        try { await page.click(sel); } catch { /* real click is best-effort */ }
        await page.evaluate(`
            (() => {
                const el = ${findScript}();
                if (!el) return { ok: false };
                el.focus();
                if (el.isContentEditable) {
                    const s = window.getSelection();
                    const r = document.createRange();
                    r.selectNodeContents(el);
                    s.removeAllRanges();
                    s.addRange(r);
                } else if (el.select) {
                    el.select();
                }
                return { ok: true };
            })()
        `);
        if (typeof page.insertText === 'function') {
            await page.insertText(caption);
        } else {
            await page.evaluateWithArgs(`
                (() => {
                    ${visibleElementScript()}
                    const el = document.activeElement;
                    if (el) setNativeText(el, captionText);
                    return { ok: true };
                })()
            `, { captionText: caption });
        }
        await page.wait({ time: 0.5 });
        const check = await page.evaluateWithArgs(`
            (() => {
                const el = ${findScript}();
                const txt = el ? (el.textContent || el.value || '') : '';
                return { has: probe.length > 0 && txt.indexOf(probe) !== -1 };
            })()
        `, { probe });
        filled = check?.has === true;
    }
    if (!filled) {
        throwPublishFailure(PUBLISH_ERROR_CODES.platformError, 'TikTok caption was not accepted by the editor (DraftJS state did not update with the title/description)');
    }
}

// Select "预约发布" (Schedule) and drive TikTok Studio's date+time pickers to the
// target instant. Everything runs in ONE async evaluate so the session lease does
// not idle out and reset the tab between sub-steps (same constraint as the WeChat
// Channels picker). Selectors are locked from live recon of tiktokstudio/upload:
//   • schedule radio:  input[name=postSchedule][value=schedule]   (post_now = immediate)
//   • date/time field: input.TUXTextInputCore-input (readonly; value is ISO date or HH:MM)
//   • calendar:        .calendar-wrapper → .month-title/.year-title, .month-header-wrapper .arrow
//                      ([0]=prev month, [1]=next month), day cells span.day (.valid = selectable)
//   • time dropdown:   .tiktok-timepicker-time-picker-container → option spans
//                      .tiktok-timepicker-left (hours 00-23) / .tiktok-timepicker-right (minutes,
//                      5-min grid 00,05,…,55); .tiktok-timepicker-is-active marks the current pick
// Wall-clock fields are derived browser-side from the absolute instant so they match
// what the picker shows (browser timezone), never the Node process timezone. Minutes
// snap to the nearest 5-min grid value and out-of-grid days snap to the nearest
// selectable day; the actually-selected date/time is read back so the caller can
// report it (no silent adjustment).
async function setTikTokSchedule(page, raw, deadlineAt = Number.POSITIVE_INFINITY) {
    if (Date.now() >= deadlineAt) {
        throwPublishFailure(PUBLISH_ERROR_CODES.platformError, 'TikTok schedule setup reached the command deadline before it started');
    }
    const { epochMs } = parseScheduleInstant(raw);
    const result = await page.evaluateWithArgs(`
        (async () => {
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
            const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
            const fire = (el, t) => el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
            const click = (el) => { fire(el, 'mousedown'); fire(el, 'mouseup'); el.click(); };
            const pad = (n) => String(n).padStart(2, '0');
            const fmt = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());

            const tz = (Intl.DateTimeFormat().resolvedOptions().timeZone) || 'local';
            const requested = fmt(new Date(epochMs));
            // Snap minutes to the 5-min grid; setMinutes carries hour/day correctly.
            const target = new Date(epochMs);
            let rounded = false;
            const m0 = target.getMinutes();
            const m5 = Math.round(m0 / 5) * 5;
            if (m5 !== m0) { target.setMinutes(m5, 0, 0); rounded = true; } else { target.setSeconds(0, 0); }
            const TY = target.getFullYear(), TM = target.getMonth() + 1, TD = target.getDate();
            const TH = target.getHours(), TMin = target.getMinutes();
            const wantDate = TY + '-' + pad(TM) + '-' + pad(TD);
            const wantTime = pad(TH) + ':' + pad(TMin);

            // 1) Enable scheduled publish.
            const sr = document.querySelector('input[name="postSchedule"][value="schedule"]');
            if (!sr) return { ok: false, reason: 'no-schedule-radio' };
            click(sr);
            await sleep(800);

            const findInputs = () => Array.from(document.querySelectorAll('input.TUXTextInputCore-input'));
            const reDate = /^\\d{4}-\\d{2}-\\d{2}$/;
            const reTime = /^\\d{1,2}:\\d{2}$/;

            // 2) Date — open the calendar, navigate to the target month, pick the day.
            let di = findInputs().find((i) => reDate.test(i.value));
            if (!di) return { ok: false, reason: 'no-date-input', vals: findInputs().map((i) => i.value) };
            click(di);
            await sleep(500);
            const cal = document.querySelector('.calendar-wrapper');
            if (!cal) return { ok: false, reason: 'no-calendar' };
            const cnMonth = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10, '十一': 11, '十二': 12 };
            const enMonth = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
            // Read the whole header text so this works whether the panel renders Chinese
            // ("六月 / 2026") or English ("June 2026"): month via CJK char / English abbrev /
            // numeric, year via the 4-digit run.
            const headerText = () => {
                const hdr = cal.querySelector('.month-header-wrapper');
                if (hdr) return norm(hdr.textContent);
                return norm(((cal.querySelector('.month-title') || {}).textContent || '') + ' ' + ((cal.querySelector('.year-title') || {}).textContent || ''));
            };
            const panelYM = () => {
                const t = headerText();
                const ym = t.match(/\\d{4}/);
                const yr = ym ? Number(ym[0]) : null;
                let mo = null;
                const cnKey = (t.match(/[一二三四五六七八九十]+(?=月)/) || [])[0];
                if (cnKey && cnMonth[cnKey]) mo = cnMonth[cnKey];
                if (!mo) { const i = enMonth.findIndex((x) => t.toLowerCase().includes(x)); if (i >= 0) mo = i + 1; }
                if (!mo) { const dm = t.match(/(\\d{1,2})\\s*月/); if (dm) mo = Number(dm[1]); }
                return (mo && yr) ? { yr, mo } : null;
            };
            const targetYM = TY * 12 + (TM - 1);
            let guard = 0;
            while (guard++ < 48) {
                const p = panelYM();
                if (!p) return { ok: false, reason: 'panel-parse', mt: headerText() };
                const cur = p.yr * 12 + (p.mo - 1);
                if (cur === targetYM) break;
                const arrows = cal.querySelectorAll('.month-header-wrapper .arrow');
                const arrow = cur < targetYM ? arrows[1] : arrows[0];
                if (!arrow) return { ok: false, reason: 'no-arrow' };
                click(arrow);
                await sleep(300);
            }
            const daySpans = () => Array.from(cal.querySelectorAll('.day-span-container span.day'));
            let cands = daySpans().filter((s) => norm(s.textContent) === String(TD) && /\\bvalid\\b/.test(s.className));
            let snapDay = false;
            if (!cands.length) {
                const valid = daySpans().filter((s) => /\\bvalid\\b/.test(s.className));
                if (!valid.length) return { ok: false, reason: 'no-valid-day', day: TD };
                cands = [valid[0]];
                snapDay = true;
            }
            click(cands[0]);
            await sleep(400);
            if (snapDay) rounded = true;
            di = findInputs().find((i) => reDate.test(i.value)) || di;
            const selectedDate = di.value;

            // 3) Time — the TUX timepicker is a SCROLL picker: a single click scroll-snaps and
            // can land on the wrong slot, so pick hour+minute, read back the settled value, and
            // retry until it equals the wanted time or converges (i.e. snapped to the nearest
            // available slot). Reading too eagerly catches a mid-scroll value, hence readTime().
            let ti = findInputs().find((i) => reTime.test(i.value));
            if (!ti) return { ok: false, reason: 'no-time-input' };
            const wantTimeStr = pad(TH) + ':' + pad(TMin);
            const pickClick = (col, val) => {
                const tc = document.querySelector('.tiktok-timepicker-time-picker-container');
                if (!tc) return { miss: 'no-dropdown' };
                const opts = Array.from(tc.querySelectorAll('span.tiktok-timepicker-option-text.' + col));
                if (!opts.length) return { miss: 'no-options' };
                let el = opts.find((o) => norm(o.textContent) === val);
                let snapped = false;
                if (!el) {
                    const tn = parseInt(val, 10);
                    const nums = opts.map((o) => ({ o, n: parseInt(norm(o.textContent), 10) }))
                        .filter((x) => !Number.isNaN(x.n))
                        .sort((a, b) => Math.abs(a.n - tn) - Math.abs(b.n - tn));
                    if (!nums.length) return { miss: 'no-options' };
                    el = nums[0].o;
                    snapped = norm(el.textContent) !== val;
                }
                el.scrollIntoView({ block: 'center' });
                click(el);
                return { snapped };
            };
            const readTime = async () => {
                let lastT = null;
                let stable = 0;
                for (let i = 0; i < 16; i += 1) {
                    await sleep(150);
                    const cur = (findInputs().find((x) => reTime.test(x.value)) || {}).value || '';
                    if (cur === lastT) { stable += 1; if (stable >= 3) break; } else { stable = 0; lastT = cur; }
                }
                return lastT || '';
            };
            let selectedTime = '';
            let prevSel = null;
            for (let attempt = 0; attempt < 5; attempt += 1) {
                if (!document.querySelector('.tiktok-timepicker-time-picker-container')) { click(ti); await sleep(450); }
                const H = pickClick('tiktok-timepicker-left', pad(TH));
                if (H.miss) return { ok: false, reason: 'hour-' + H.miss, hour: pad(TH) };
                await sleep(450);
                const M = pickClick('tiktok-timepicker-right', pad(TMin));
                if (M.miss) return { ok: false, reason: 'minute-' + M.miss, minute: pad(TMin) };
                await sleep(200);
                if (H.snapped || M.snapped) rounded = true;
                selectedTime = await readTime();
                if (selectedTime === wantTimeStr) break;
                if (selectedTime && selectedTime === prevSel) break; // converged → nearest slot
                prevSel = selectedTime;
                ti = findInputs().find((i) => reTime.test(i.value)) || ti;
                click(ti); // reopen the dropdown for another attempt
                await sleep(450);
            }
            if (selectedTime && selectedTime !== wantTimeStr) rounded = true;

            return { ok: true, tz, requested, wantDate, wantTime, selectedDate, selectedTime, rounded };
        })()
    `, { epochMs });

    if (Date.now() >= deadlineAt) {
        throwPublishFailure(PUBLISH_ERROR_CODES.platformError, 'TikTok schedule setup crossed the command deadline before publish');
    }

    if (!result?.ok) {
        try { await page.screenshot({ path: '/tmp/tiktok_schedule_debug.png' }); } catch { /* screenshot is best-effort */ }
        throwPublishFailure(
            PUBLISH_ERROR_CODES.platformError,
            `TikTok schedule picker failed (${result?.reason || 'empty result'}); screenshot: /tmp/tiktok_schedule_debug.png`,
        );
    }
    return result;
}

async function clickTikTokPublish(page, {
    scheduled = false,
    writeStartBy = Date.now() + SUBMIT_TIMEOUT_MS,
    deadlineAt = writeStartBy,
    state = { value: 'preparing' },
    reporter,
} = {}) {
    // Scheduled primary button is "预约发布" / "Schedule"; immediate is "Post now" / "Post".
    // Scheduled labels deliberately OMIT the bare "Post"/"Publish"/"发布" fallbacks: while
    // TikTok disables the submit button right after setTikTokSchedule, an exact match can't
    // land, and a "Post" substring fallback would otherwise click the left-nav "Posts" link
    // (a button-like node that stays enabled) and pop the "exit?" dialog. Immediate labels
    // must keep the bare "Post" (that IS the real button's exact text), so the same nav
    // hazard is closed below via excludeLabels + the exact-only polling window instead.
    const labels = scheduled
        ? ['预约发布', 'Schedule video', 'Schedule', '排程', '定时发布']
        : ['Post now', 'Post', 'Publish', '立即发布', '发布'];
    // Probe (2026-07-02, immediate mode): the real submit is
    // <button data-e2e="post_video_button">Post</button>. The attribute is the
    // stable hook (survives copy/i18n changes and can't hit the left-nav "Posts");
    // the text labels above stay as fallback. The same physical button submits in
    // scheduled mode (only its label flips to "Schedule"), so both modes pass it.
    const attrSelector = '[data-e2e="post_video_button"]';
    // Opt-in DOM probe (OPENCLI_DEBUG_PUBLISH=1): dump the real submit button vs the
    // left-nav "Posts" link (tag/role/href/data-e2e/class + ancestor chain) to stderr.
    if (process.env.OPENCLI_DEBUG_PUBLISH) {
        try {
            const probe = await page.evaluate(`
                (() => {
                    const norm = (el) => (el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
                    const desc = (el) => { const r = el.getBoundingClientRect(); return { tag: el.tagName, role: el.getAttribute('role') || '', href: (el.getAttribute('href') || '').slice(0, 60), e2e: el.getAttribute('data-e2e') || '', cls: (typeof el.className === 'string' ? el.className : '').slice(0, 80), text: norm(el).slice(0, 30), disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled')), zeroRect: !(r.width > 0 && r.height > 0) }; };
                    const chain = (el) => { const a = []; let p = el; for (let i = 0; i < 4 && p; i += 1) { a.push((p.tagName || '') + (p.getAttribute && p.getAttribute('role') ? '[' + p.getAttribute('role') + ']' : '')); p = p.parentElement; } return a.join('>'); };
                    const all = Array.from(document.querySelectorAll('button, [role="button"], a[href]'));
                    const posts = all.filter((el) => /^posts?$/i.test(norm(el))).map((el) => Object.assign(desc(el), { chain: chain(el) }));
                    const submit = all.filter((el) => /post|publish|schedule|预约|发布|立即/i.test(norm(el))).map((el) => Object.assign(desc(el), { chain: chain(el) }));
                    return { posts, submit };
                })()
            `);
            process.stderr.write(`[tiktok publish][debug] ${JSON.stringify(probe, null, 2)}\n`);
        } catch (err) {
            process.stderr.write(`[tiktok publish][debug] probe failed: ${err && err.message}\n`);
        }
    }
    // After setTikTokSchedule, TikTok briefly disables the submit button while it
    // validates the chosen time (immediate mode: while the upload is still finishing),
    // so poll until clickByLabels lands a click. Exclude 'a[href]' so a link-based nav
    // item can never become the click target, and exclude the left-nav "Posts" item by
    // exact text — it is a button-like node OUTSIDE nav/aside/a[href], so the bare
    // 'Post' substring fallback would otherwise click it while the real submit is
    // disabled ('帖子'/'作品' are unverified zh-UI insurance).
    const excludeLabels = ['posts', '帖子', '作品'];
    // The substring fallback is deferred to the tail of the window: a wrong substring
    // click returns ok and stops the poll instantly, defeating the wait-until-enabled
    // intent. Exact-only polling first gives the disabled real button time to enable;
    // the last ~5s restores the fallback (still with excludeLabels) for label variants.
    //
    // Two budgets: 30s to FIND the button at all (fast fail on a redesigned page),
    // but once a visible-yet-disabled submit is seen, switch to the larger budget —
    // waitForUploadReady only waits for the upload progress UI to clear, and TikTok
    // keeps the submit disabled during server-side processing afterwards (observed
    // 30s+ on a 75MB video, 2026-07-02). OPENCLI_TIKTOK_SUBMIT_TIMEOUT_MS overrides
    // the processing budget (floored at 30s so a misconfig can't shrink the wait).
    const submitBudgetMs = Math.max(30_000, Number(process.env.OPENCLI_TIKTOK_SUBMIT_TIMEOUT_MS) || 90_000);
    const startedAt = Date.now();
    const notFoundDeadline = Math.min(writeStartBy, startedAt + 30_000);
    const disabledDeadline = Math.min(writeStartBy, startedAt + submitBudgetMs);
    let sawDisabled = false;
    let result = null;
    while (true) {
        const deadline = sawDisabled ? disabledDeadline : notFoundDeadline;
        if (Date.now() >= deadline) break;
        const exactOnly = Date.now() < deadline - 5_000;
        try {
            result = await page.evaluateWithArgs(`
                (() => {
                    ${visibleElementScript()}
                    return clickByLabels(labels, { excludeWithin: 'a[href]', excludeLabels, exactOnly, attrSelector });
                })()
            `, { labels, excludeLabels, exactOnly, attrSelector });
        } catch (error) {
            // The click and the CDP response can race. Conservatively cross the write
            // redline so callers never retry another route after a lost response.
            state.value = 'dom_write_started';
            reporter?.update({ phase: 'public_write', publicWriteStarted: true }, true);
            throw error;
        }
        if (result?.disabled) sawDisabled = true;
        if (result?.ok) {
            state.value = 'dom_write_started';
            reporter?.update({ phase: 'public_write', publicWriteStarted: true }, true);
            // Self-heal guard: if the click still landed on a nav item, TikTok pops the
            // "Are you sure you want to exit?" modal a beat later — dismiss it via
            // Cancel/取消 and treat the click as failed so polling resumes. Keyed on
            // exit-specific evidence only: the copyright-confirm dialog also has a
            // Cancel button and must never match here.
            await page.wait({ time: 0.7 });
            const guard = await page.evaluate(`
                (() => {
                    ${visibleElementScript()}
                    /* exitDialogGuard */
                    const modal = document.querySelector('[role="dialog"], [aria-modal="true"], [class*="modal"], [class*="Modal"]');
                    if (!modal) {
                        // A legit submit may already have redirected to /content; only a page
                        // that is neither upload nor content means the click went astray.
                        if (!/tiktokstudio\\/(upload|content)/i.test(location.href)) return { navigatedAway: true, href: location.href.slice(0, 120) };
                        return { exitDialog: false };
                    }
                    const norm = (el) => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
                    const btns = Array.from(modal.querySelectorAll('button, [role="button"]')).filter(isVisible);
                    const exitButton = btns.some((el) => ['exit', 'leave', '退出', '离开'].includes(norm(el)));
                    const exitText = /are you sure you want to exit|确定(要)?退出|确认退出/i.test(modal.innerText || '');
                    if (!exitButton && !exitText) return { exitDialog: false };
                    for (const el of btns) {
                        if (['cancel', '取消', 'stay'].includes(norm(el))) { el.click(); return { exitDialog: true, dismissed: true }; }
                    }
                    return { exitDialog: true, dismissed: false };
                })()
            `);
            if (guard?.navigatedAway) {
                throwPublishFailure(PUBLISH_ERROR_CODES.platformError, `TikTok publish click navigated away from the upload page (${guard.href}); refusing to trust the result`);
            }
            if (guard?.exitDialog) {
                state.value = 'preparing';
                reporter?.update({ phase: 'preparing', publicWriteStarted: false }, true);
                if (process.env.OPENCLI_DEBUG_PUBLISH) {
                    process.stderr.write(`[tiktok publish][debug] click ${JSON.stringify(result)} popped the exit dialog (dismissed=${guard.dismissed}); re-polling\n`);
                }
                result = null;
                await page.wait({ time: 0.6 });
                continue;
            }
            break;
        }
        await page.wait({ time: Math.min(600, remainingMs(deadline)) / 1000 });
    }
    if (process.env.OPENCLI_DEBUG_PUBLISH) {
        process.stderr.write(`[tiktok publish][debug] click result: ${JSON.stringify(result)}\n`);
    }
    if (!result?.ok) {
        if (sawDisabled) {
            const waitedS = Math.round((Date.now() - startedAt) / 1000);
            throwPublishFailure(
                PUBLISH_ERROR_CODES.platformError,
                `TikTok publish button stayed disabled for ${waitedS}s (video likely still processing); raise OPENCLI_TIKTOK_SUBMIT_TIMEOUT_MS to wait longer`,
            );
        }
        throwPublishFailure(PUBLISH_ERROR_CODES.platformError, result?.message || 'TikTok publish button was not found');
    }
    // TikTok often interrupts with a "继续发布？" dialog when the copyright check has not
    // finished ("版权检查未完成…仍要发布？"). Its confirm button is "立即发布"; clicking it
    // submits with the schedule intact. The dialog appears a beat after the submit click and
    // may not appear at all (check already done → page redirects straight to /content).
    const confirmDeadline = phaseDeadline(deadlineAt, 12_000);
    while (Date.now() < confirmDeadline) {
        const step = await page.evaluate(`
            (() => {
                ${visibleElementScript()}
                if (/tiktokstudio\\/content/i.test(location.href)) return { done: true };
                // Only act inside an actual dialog so we never mis-click a page button when no
                // confirm prompt is showing (the submit click already went through in that case).
                const modal = document.querySelector('[role="dialog"], [aria-modal="true"], [class*="modal"], [class*="Modal"]');
                if (!modal) return { ok: false };
                const btns = Array.from(modal.querySelectorAll('button, [role="button"]'));
                for (const label of ['立即发布', '继续发布', 'Post now', 'Schedule now', 'Publish now', 'Post anyway', 'Publish anyway', 'Continue']) {
                    const needle = label.toLowerCase();
                    for (const el of btns) {
                        const t = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
                        const disabled = el.disabled || el.getAttribute('aria-disabled') === 'true';
                        if (!disabled && isVisible(el) && t.includes(needle)) { el.click(); return { confirmed: label }; }
                    }
                }
                return { ok: false };
            })()
        `);
        if (step?.done || step?.confirmed) return;
        await page.wait({ time: Math.min(500, remainingMs(confirmDeadline)) / 1000 });
    }
    // No confirm dialog and no redirect within the window — leave result detection to
    // waitForTikTokPublishResult, which polls longer for the success signal.
}

async function waitForTikTokPublishResult(page, { scheduled = false, deadlineAt = Date.now() + SUBMIT_TIMEOUT_MS } = {}) {
    const deadline = deadlineAt;
    while (Date.now() < deadline) {
        const result = await page.evaluateWithArgs(`
            (() => {
                const text = (document.body?.innerText || '').replace(/\\s+/g, ' ').trim();
                const url = location.href;
                if (scheduled) {
                    // A scheduled post has no public /video/ URL yet; success is the redirect to
                    // the content manager or a scheduling toast.
                    if (/tiktokstudio\\/content/i.test(url)) {
                        return { ok: true, url: '', message: 'TikTok scheduled publish completed' };
                    }
                    if (/your video will be (published|scheduled|posted)|scheduled for|video scheduled|预约成功|已预约|定时发布成功|已设置定时|将于.*发布|已排程/i.test(text)) {
                        return { ok: true, url: '', message: 'TikTok scheduled publish completed' };
                    }
                } else {
                    const anchors = Array.from(document.querySelectorAll('a[href*="/video/"]')).map((a) => a.href).filter(Boolean);
                    if (anchors.length) return { ok: true, url: anchors[0], message: 'TikTok publish completed' };
                    if (/successfully posted|published successfully|post has been published|发布成功|已发布/i.test(text)) {
                        return { ok: true, url: '', message: 'TikTok publish completed' };
                    }
                }
                if (/log in|session expired|please login|请登录|登录已过期/i.test(text)) {
                    return { error: 'auth', message: 'TikTok login expired during publish' };
                }
                if (/failed|try again|violat|not eligible|上传失败|发布失败|违规|稍后再试/i.test(text)) {
                    return { error: 'platform', message: text.slice(0, 500) };
                }
                return null;
            })()
        `, { scheduled });
        if (result?.ok) return result;
        classifyPlatformFailure(PLATFORM, DOMAIN, result, scheduled ? 'TikTok scheduled publish failed' : 'TikTok publish failed');
        await page.wait({ time: Math.min(SUBMIT_POLL_MS, remainingMs(deadline)) / 1000 });
    }
    throwPublishFailure(PUBLISH_ERROR_CODES.platformError, `TikTok ${scheduled ? 'scheduled ' : ''}publish button clicked but result was unclear before timeout; check TikTok Studio manually.`);
}

// ── API path (verified 2026-07-03) ─────────────────────────────────────────────
// Video bytes go up via CDP setFileInput (page SDK → TOS); we sniff the vid from the
// TOS upload response through CDP network capture, then POST the publish/schedule
// request directly — no calendar, no timepicker, no publish-button DOM. Requires the
// network capture to be armed BEFORE the upload is triggered.
async function publishViaApi(page, { caption, scheduleEpochSec, privacy, video, state, reporter }) {
    const body = buildProjectPostBody({
        creationId: generateCreationId(),
        videoId: video.video_id,
        text: caption,
        scheduleTime: scheduleEpochSec,
        privacy,
    });
    reporter?.update({ phase: 'public_write', publicWriteStarted: true }, true);
    state.value = 'api_write_started';
    const result = await projectPost(page, body);
    if (result.outcome !== 'succeeded') return result;
    reporter?.update({ phase: 'succeeded' }, true);
    return { ...result, url: `https://www.tiktok.com/@me/video/${result.item_id}` };
}

// ── DOM path (fallback) ────────────────────────────────────────────────────────
// The original browser-automation flow, unchanged: wait for the editor, type the
// caption into DraftJS, drive the schedule pickers, click publish, read the result.
async function publishViaDom(page, { caption, schedule, writeStartBy, deadlineAt, state, reporter }) {
    await fillTikTokCaption(page, caption, writeStartBy);
    const scheduled = Boolean(schedule);
    let scheduledInfo = null;
    if (scheduled) {
        scheduledInfo = await setTikTokSchedule(page, schedule, writeStartBy);
    }
    if (Date.now() >= writeStartBy) {
        throwPublishFailure(PUBLISH_ERROR_CODES.platformError, 'TikTok publish preparation exhausted the command deadline before clicking publish');
    }
    try {
        await clickTikTokPublish(page, { scheduled, writeStartBy, deadlineAt, state, reporter });
        const publishResult = await waitForTikTokPublishResult(page, { scheduled, deadlineAt });
        reporter?.update({ phase: 'succeeded' }, true);
        const message = scheduledInfo
            ? `TikTok scheduled for ${scheduledInfo.selectedDate} ${scheduledInfo.selectedTime} (${scheduledInfo.tz})`
                + (scheduledInfo.rounded ? `; requested ${scheduledInfo.requested}, snapped to nearest available slot` : '')
            : (publishResult.message || 'TikTok publish completed');
        return { outcome: 'succeeded', url: publishResult.url || '', message };
    } catch (error) {
        if (state.value !== 'dom_write_started') throw error;
        return { outcome: 'unknown', message: error instanceof Error ? error.message : String(error) };
    }
}

export const publishCommand = cli({
    site: 'tiktok',
    name: 'publish',
    access: 'write',
    description: 'Publish a local video to TikTok Studio and return a structured result',
    domain: DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    navigateBefore: UPLOAD_URL,
    args: [
        { name: 'video', required: true, positional: true, help: 'Local video file path (mp4/mov/m4v/webm)' },
        { name: 'title', required: true, help: 'Video title/caption prefix' },
        { name: 'description', default: '', help: 'Video description appended after title' },
        { name: 'tags', default: '', help: 'Comma-separated hashtags; written into the caption as #tags' },
        { name: 'cover', default: '', help: 'Cover image path (currently returns unsupported_capability)' },
        { name: 'schedule', default: '', help: 'Scheduled publish time as ISO8601 (with Z/offset) or epoch seconds/ms; resolved in the browser timezone, minutes snap to TikTok\'s 5-min grid' },
        { name: 'privacy', default: 'public', choices: ['public', 'friends', 'private'], help: 'Privacy setting; currently only public is automated' },
        { name: 'account', default: '', help: 'Account selector (currently returns unsupported_capability)' },
        { name: 'draft', type: 'bool', default: false, help: 'Save as draft (currently returns unsupported_capability)' },
        { name: 'timeout', type: 'int', default: 180, help: 'Max seconds for the overall command; scheduled publish needs headroom for upload + schedule + the copyright-check confirm dialog (default: 180)' },
        { name: 'mode', default: 'auto', choices: ['auto', 'api', 'dom'], help: 'Publish path: auto = try fast API then fall back to DOM; api = API only; dom = DOM automation only (default: auto)' },
    ],
    columns: ['ok', 'platform', 'status', 'code', 'capability', 'message', 'url', 'draft'],
    func: async (page, kwargs) => {
        const input = validateVideoPublishInput(kwargs, PLATFORM, {
            maxTitleLength: 300,
            maxDescriptionLength: 1900,
            validateCover: false,
        });
        const unsupported = unsupportedForInput(input);
        if (unsupported) return unsupported;

        const mode = kwargs.mode || 'auto';
        const totalBudgetMs = (Number(kwargs.timeout) || 180) * 1000;
        const { deadlineAt, uploadDeadlineAt, writeStartBy } = publishDeadlines(totalBudgetMs);
        const state = { value: 'preparing' };
        const caption = [input.title, buildDescriptionWithTags(input.description, input.tags)].filter(Boolean).join('\n\n');
        // schedule → epoch seconds for the API path (0 = publish now).
        const scheduleEpochSec = input.schedule ? Math.floor(parseScheduleInstant(input.schedule).epochMs / 1000) : 0;
        const canApi = mode !== 'dom';

        await requireBrowserUploadSupport(page, PLATFORM);
        await page.goto(UPLOAD_URL, { waitUntil: 'load', settleMs: 3000 });
        await assertTikTokLoggedIn(page);
        await dismissTikTokDraftRestoreDialog(page, writeStartBy);
        // Install the page-side vid hook AFTER navigation (fresh context) but BEFORE the
        // upload, so the API path can read the vid from the TOS finish response.
        const hook = canApi
            ? await installVidHook(page).catch(() => ({ installed: false }))
            : { installed: false };
        const attemptId = randomUUID();
        const reset = await resetUploadCapture(page, attemptId);
        const reporter = createUploadDiagnosticReporter({
            attemptId,
            expectedFileBytes: statSync(input.videoPath).size,
            deadlineAt: uploadDeadlineAt,
            stallMs: UPLOAD_STALL_MS,
            hook,
        });
        reporter.update({
            phase: 'preparing',
            hook: {
                installed: hook?.installed === true || hook?.already === true,
                attemptMatch: reset?.attemptId === attemptId,
                installedAt: isoTime(reset?.installedAt ?? hook?.installedAt),
            },
        }, true);

        let effectiveMode = mode;
        const hookReady = (hook?.installed === true || hook?.already === true)
            && reset?.attemptId === attemptId
            && reset?.hookInstalled === true;
        if (canApi && !hookReady) {
            if (mode === 'api') {
                throwUploadFailure(reporter, PUBLISH_ERROR_CODES.uploadObservationLost, 'TikTok upload hook could not be installed before file injection');
            }
            effectiveMode = 'dom';
        }
        if (effectiveMode !== 'dom') {
            await page.startNetworkCapture?.('/upload/v1/tos-').catch(() => false);
            await page.readNetworkCapture?.().catch(() => []);
        }
        await setFileInput(page, [input.videoPath], FILE_SELECTORS, PLATFORM, Math.min(45_000, remainingMs(writeStartBy)));
        reporter.update({ phase: 'sending' }, true);
        const route = await waitForPublishRoute(page, {
            mode: effectiveMode,
            deadlineAt: uploadDeadlineAt,
            attemptId,
            reporter,
        });

        if (route.kind === 'api') {
            const apiResult = await publishViaApi(page, {
                caption,
                scheduleEpochSec,
                privacy: input.privacy,
                video: route.video,
                state,
                reporter,
            });
            if (apiResult.outcome === 'unknown') {
                return unknownResult(PLATFORM, `TikTok API publish outcome is unknown: ${apiResult.message}`, { details: uploadDetails(reporter) });
            }
            if (apiResult.outcome === 'rejected') {
                throwPublishFailure(PUBLISH_ERROR_CODES.platformError, apiResult.message, undefined, uploadDetails(reporter));
            }
            const message = scheduleEpochSec
                ? `TikTok scheduled via API for ${new Date(scheduleEpochSec * 1000).toISOString()} (item ${apiResult.item_id})`
                : `TikTok published via API (item ${apiResult.item_id})`;
            return successResult(PLATFORM, message, { url: apiResult.url, draft: false, details: uploadDetails(reporter) });
        }

        const domResult = await publishViaDom(page, { caption, schedule: input.schedule, writeStartBy, deadlineAt, state, reporter });
        if (domResult.outcome === 'unknown') {
            return unknownResult(PLATFORM, `TikTok DOM publish outcome is unknown: ${domResult.message}`, { details: uploadDetails(reporter) });
        }
        return successResult(PLATFORM, domResult.message, { url: domResult.url, draft: false, details: uploadDetails(reporter) });
    },
});

export const __test__ = {
    unsupportedForInput,
    buildTikTokUploadReadyProbeScript,
    waitForUploadReady,
    fillTikTokCaption,
    waitForTikTokPublishResult,
    parseScheduleInstant,
    setTikTokSchedule,
    clickTikTokPublish,
    dismissTikTokDraftRestoreDialog,
    waitForPublishRoute,
    publishDeadlines,
    createUploadDiagnosticReporter,
};
