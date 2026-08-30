import { cli, Strategy } from '@jackwener/opencli/registry';
import { AuthRequiredError } from '@jackwener/opencli/errors';
import {
    buildDescriptionWithTags,
    PUBLISH_ERROR_CODES,
    classifyPlatformFailure,
    publishFailureDetails,
    throwPublishFailure,
    requireBrowserUploadSupport,
    setFileInput,
    successResult,
    unknownResult,
    unsupportedResult,
    validateVideoPublishInput,
    visibleElementScript,
} from '../_shared/video-publish.js';

const PLATFORM = 'youtube';
const DOMAIN = 'studio.youtube.com';
const STUDIO_URL = 'https://studio.youtube.com';
const FILE_SELECTORS = [
    'input[type="file"][accept*="video"]',
    'input[type="file"]',
];
const POLL_MS = 1500;
const DIALOG_TIMEOUT_MS = 60_000;
const PUBLISH_TIMEOUT_MS = 120_000;
const PUBLISH_PROGRESS_PREFIX = 'OPENCLI_PUBLISH_PROGRESS_V1 ';
const PUBLISH_PROGRESS_HEARTBEAT_MS = 30_000;
const PROCESSING_START_STALL_MS = 120_000;
const IDENTITY_VERIFICATION_WAIT_MS = 120_000;
const IDENTITY_VERIFICATION_POLL_MS = 1_000;
const UI_ACTION_SETTLE_SEC = 1;

function youtubeFailureDetails(phase, reasonCode, publicWriteStarted = false, observations) {
    return publishFailureDetails(phase, reasonCode, publicWriteStarted, observations);
}

function throwYouTubeFailure(code, phase, reasonCode, message, publicWriteStarted = false, observations) {
    throwPublishFailure(code, message, undefined, youtubeFailureDetails(phase, reasonCode, publicWriteStarted, observations));
}

function settingReasonKey(settingName) {
    return String(settingName || 'setting').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

function debugPublish(msg) {
    if (process.env.OPENCLI_DEBUG_PUBLISH) {
        process.stderr.write(`[youtube publish][debug] ${msg}\n`);
    }
}

function emitPublishProgress(probe, elapsedMs) {
    const workflowStep = /^[A-Z_]+$/.test(probe?.step || '') ? probe.step : 'UNKNOWN';
    const progressPct = Number.isFinite(probe?.progressPct)
        ? Math.max(0, Math.min(100, Math.round(probe.progressPct)))
        : null;
    process.stderr.write(`${PUBLISH_PROGRESS_PREFIX}${JSON.stringify({
        schemaVersion: 1,
        workflowStep,
        elapsedMs: Math.max(0, Math.round(elapsedMs)),
        progressPct,
    })}\n`);
}

function unsupportedForInput(input) {
    if (input.schedule) {
        return unsupportedResult(PLATFORM, 'schedule', 'YouTube publish adapter currently supports immediate publish only; scheduled publish is reported as unsupported.');
    }
    if (input.cover) {
        return unsupportedResult(PLATFORM, 'cover', 'YouTube thumbnail/cover upload is not automated yet; pass no --cover or handle thumbnail manually.');
    }
    if (input.account) {
        return unsupportedResult(PLATFORM, 'account', 'YouTube account/channel switching is not automated yet; use the active Studio channel.');
    }
    if (input.draft) {
        return unsupportedResult(PLATFORM, 'draft', 'YouTube explicit draft save is not automated yet; immediate publish is supported.');
    }
    return null;
}

async function assertYouTubeLoggedIn(page) {
    const state = await page.evaluate(`
        (() => {
            const text = ((document.body && document.body.innerText) || '').replace(/\s+/g, ' ');
            const url = location.href;
            if (/accounts\.google\.com|ServiceLogin/i.test(url) || /sign in|登录/i.test(text) && !/channel dashboard|studio|内容|信息中心/i.test(text)) {
                return { ok: false, message: 'YouTube Studio requires login' };
            }
            return { ok: true, url };
        })()
    `);
    if (!state?.ok) {
        throw new AuthRequiredError(DOMAIN, state?.message || 'YouTube Studio requires login');
    }
}

async function ensureUsableYouTubeViewport(page) {
    const readViewport = async () => page.evaluate(`(() => ({ width: window.innerWidth, height: window.innerHeight }))()`);
    let viewport = await readViewport();
    let width = Number(viewport?.width || 0);
    let height = Number(viewport?.height || 0);
    if (width >= 800 && height >= 600) return viewport;

    try {
        const targetId = page.getActivePage?.();
        const window = await page.cdp?.('Browser.getWindowForTarget', targetId ? { targetId } : {});
        const windowId = Number(window?.windowId);
        if (Number.isInteger(windowId)) {
            if (window?.bounds?.windowState && window.bounds.windowState !== 'normal') {
                await page.cdp('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
            }
            await page.cdp('Browser.setWindowBounds', { windowId, bounds: { width: 1280, height: 900 } });
            await page.wait({ time: 0.5 });
            viewport = await readViewport();
            width = Number(viewport?.width || 0);
            height = Number(viewport?.height || 0);
            if (width >= 800 && height >= 600) return viewport;
        }
    } catch {
        // Fall through to the existing pre-upload safety error.
    }

    throwYouTubeFailure(
        PUBLISH_ERROR_CODES.browserUnsupported,
        'preparing',
        'browser_viewport_too_small',
        `YouTube browser viewport is ${width}x${height}; expected at least 800x600`,
        false,
        { dialogPresent: false },
    );
}

async function openUploadDialog(page) {
    const directInput = await page.evaluate(`(() => !!document.querySelector('input[type="file"]'))()`);
    if (directInput) return;

    const clicked = await page.evaluate(`
        (() => {
            ${visibleElementScript()}
            const direct = clickByLabels(['Upload videos', '上传视频']);
            if (direct.ok) return direct;
            const create = clickByLabels(['Create', '创建']);
            return create;
        })()
    `);
    if (clicked?.ok) {
        await page.wait({ time: 1 + UI_ACTION_SETTLE_SEC });
        const uploadClicked = await page.evaluate(`
            (() => {
                ${visibleElementScript()}
                return clickByLabels(['Upload videos', '上传视频']);
            })()
        `);
        if (uploadClicked?.ok) {
            await page.wait({ time: UI_ACTION_SETTLE_SEC });
            return;
        }
    }
}

async function waitForDetailsDialog(page) {
    // The upload dialog (`<ytcp-uploads-dialog>`) uses Shady DOM, so its inner
    // text never reaches document.body.innerText — the old "body text mentions
    // 详情/标题 + a textbox exists" check could never pass on a zh-CN (or any
    // Shady-DOM) Studio and timed out. Detect readiness by the dialog's stable
    // `workflow-step` reaching DETAILS instead. Auth / upload-limit banners DO
    // render in the main body, so keep those text checks.
    const deadline = Date.now() + DIALOG_TIMEOUT_MS;
    while (Date.now() < deadline) {
        const result = await page.evaluate(`
            (() => {
                const text = ((document.body && document.body.innerText) || '').replace(/\s+/g, ' ');
                const dlg = document.querySelector('ytcp-uploads-dialog');
                const step = dlg ? (dlg.getAttribute('workflow-step') || '') : '';
                if (/accounts\.google\.com|sign in|登录/i.test(location.href + ' ' + text) && !dlg) {
                    return { error: 'auth', message: 'YouTube Studio requires login' };
                }
                if (/daily upload limit|copyright strike|not eligible|上传失败|处理失败/i.test(text)) {
                    return { error: 'upload', message: text.slice(0, 500) };
                }
                // DETAILS is the first editable step; earlier steps (SELECT_FILES)
                // mean the upload is still initializing. Do NOT require a laid-out
                // textbox: YouTube keeps the title/desc boxes at 0×0 for an
                // unpredictable window, but they exist in the DOM and are writable.
                // fillYouTubeDetails locates them by aria-label regardless of rect.
                const textboxes = Array.from(document.querySelectorAll('[contenteditable="true"], textarea, input[type="text"]'));
                if (dlg && (step === 'DETAILS' || (step === '' && textboxes.length >= 1))) {
                    return { ok: true };
                }
                return null;
            })()
        `);
        if (result?.ok) return;
        classifyPlatformFailure(PLATFORM, DOMAIN, result, 'YouTube upload failed', youtubeFailureDetails('uploading', 'upload_error'));
        await page.wait({ time: POLL_MS / 1000 });
    }
    throwYouTubeFailure(PUBLISH_ERROR_CODES.uploadFailed, 'uploading', 'upload_dialog_timeout', 'YouTube upload details dialog did not appear before timeout');
}

async function fillYouTubeDetails(page, title, description) {
    // The title/description boxes are `<div id="textbox" contenteditable>` and,
    // critically, YouTube lays them out at rect 0×0 for an unpredictable window
    // (sometimes the whole DETAILS step) — yet setNativeText writes to them fine
    // even at 0×0 (verified). So DO NOT gate on isVisible/rect here: locate the
    // title box by its aria-label ("标题"/"title") and the description box by its
    // own label, independent of layout. Poll only until the boxes exist in the DOM.
    const deadline = Date.now() + 30_000;
    let result = null;
    while (Date.now() < deadline) {
        result = await page.evaluateWithArgs(`
            (() => {
                ${visibleElementScript()}
                const boxes = Array.from(document.querySelectorAll('[contenteditable="true"], textarea, input[type="text"]'))
                    .filter((el) => {
                        const parent = el.closest('[aria-label]');
                        const label = (el.getAttribute('aria-label') || (parent && parent.getAttribute('aria-label')) || '').toLowerCase();
                        const text = (el.innerText || el.value || '').trim();
                        return !label.includes('search') && text.length < 5000;
                    });
                const labelOf = (el) => {
                    const parent = el.closest('[aria-label]');
                    return (el.getAttribute('aria-label') || (parent && parent.getAttribute('aria-label')) || '').toLowerCase();
                };
                const titleBox = boxes.find((el) => /标题|title/.test(labelOf(el)));
                const descBox = boxes.find((el) => el !== titleBox && /介绍|描述|说明|describe|description|tell viewers/.test(labelOf(el)));
                // Fallback to positional (title first, desc second) if labels ever change.
                const t = titleBox || boxes[0];
                const d = descBox || (boxes[1] && boxes[1] !== t ? boxes[1] : null);
                if (!t) return { pending: true, message: 'YouTube title field not present yet' };
                setNativeText(t, videoTitle);
                if (d && videoDescription) setNativeText(d, videoDescription);
                return { ok: true, matchedTitleByLabel: !!titleBox, matchedDescByLabel: !!descBox };
            })()
        `, { videoTitle: title, videoDescription: description });
        if (result?.ok) {
            debugPublish(`fillYouTubeDetails: ${JSON.stringify(result)}`);
            await page.wait({ time: UI_ACTION_SETTLE_SEC });
            return;
        }
        await page.wait({ time: 0.6 });
    }
    // Exhausted: surface as the platform error the caller expects.
    classifyPlatformFailure(PLATFORM, DOMAIN, { error: 'platform', message: 'YouTube title field was not found' }, 'YouTube details fill failed', youtubeFailureDetails('details', 'title_field_missing'));
}


function normalizeBodyText(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
}

function validYouTubeVideoId(value) {
    const id = String(value || '');
    return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : '';
}

function youtubeVideoId(url) {
    try {
        const parsed = new URL(String(url));
        const host = parsed.hostname.toLowerCase();
        if (host === 'youtu.be') return validYouTubeVideoId(parsed.pathname.split('/').filter(Boolean)[0]);
        if (host === 'studio.youtube.com') return validYouTubeVideoId(parsed.pathname.match(/^\/video\/([^/?#]+)/)?.[1]);
        if (host !== 'youtube.com' && !host.endsWith('.youtube.com')) return '';
        if (parsed.pathname === '/watch') return validYouTubeVideoId(parsed.searchParams.get('v'));
        return validYouTubeVideoId(parsed.pathname.match(/^\/(?:shorts|live)\/([^/?#]+)/)?.[1]);
    } catch {
        return '';
    }
}

function youtubeUrlsInText(text) {
    return String(text || '').match(/https?:\/\/(?:www\.)?(?:(?:youtube\.com\/(?:watch\?[^\s"'<>]*v=|(?:shorts|live)\/)|youtu\.be\/)[A-Za-z0-9_-]+|studio\.youtube\.com\/video\/[A-Za-z0-9_-]+)/gi) || [];
}

function youtubeUrlForVideoId(candidates, videoId) {
    return candidates.find((candidate) => youtubeVideoId(candidate) === videoId) || '';
}

export function classifyYouTubePublishState({ text = '', pageText = '', anchors = [], dialogPresent = true, expectedVideoId = '', privacy = 'public', publicationReceipt = false, selectedPrivacy = '' } = {}) {
    const bodyText = normalizeBodyText(text);
    if (/sign in|session expired|登录|会话/i.test(normalizeBodyText(pageText || bodyText))) {
        return { error: 'auth', message: 'YouTube login expired during publish' };
    }
    // The final share receipt is authoritative for the current video. YouTube
    // leaves an earlier "saved as Private" banner mounted behind that receipt,
    // so parsing the combined dialog text alone can report the stale privacy.
    const receiptUrl = expectedVideoId
        ? youtubeUrlForVideoId([...anchors, ...youtubeUrlsInText(`${bodyText} ${pageText}`)], expectedVideoId)
        : '';
    const hasPublicationReceipt = publicationReceipt
        || /video published|published on|video publication time|视频发布时间|发布于/i.test(`${bodyText} ${pageText}`);
    if (hasPublicationReceipt && receiptUrl && selectedPrivacy === privacy) {
        return { ok: true, url: `https://youtu.be/${expectedVideoId}`, message: 'YouTube publish completed' };
    }

    const uploadOnly = /upload complete|processing will begin|上传完成|处理将开始/i.test(bodyText);
    const finalText = dialogPresent ? bodyText : normalizeBodyText(pageText);
    const publishDone = /video published|published successfully|video is now public|video saved|saved as (?:public|unlisted|private)|视频已发布|视频已保存|已发布视频|已保存为(?:公开|不公开列出|私享|私密)视频/i.test(finalText);
    const completionPrivacy = (() => {
        const match = finalText.match(/(?:video\s+)?(?:published|saved)(?:\s+as)?\s+(public|unlisted|private)|已(?:发布|保存)为(公开|不公开列出|私享|私密)视频/i);
        const value = (match?.[1] || match?.[2] || '').toLowerCase();
        if (value === 'private' || value === '私享' || value === '私密') return 'private';
        if (value === 'unlisted' || value === '不公开列出') return 'unlisted';
        if (value === 'public' || value === '公开') return 'public';
        return '';
    })();
    if (!publishDone) {
        // Only scan for failure copy while no final receipt exists. The normal
        // visibility dialog contains generic copyright/policy guidance, which
        // must not turn a successful save into platform_error.
        if (/failed|error|try again|copyright|policy|restriction|发布失败|上传失败|版权|违规/i.test(bodyText)) {
            return { error: 'platform', message: bodyText.slice(0, 500) };
        }
        const exactUrl = expectedVideoId && !dialogPresent
            ? youtubeUrlForVideoId([...anchors, ...youtubeUrlsInText(pageText)], expectedVideoId)
            : '';
        if (exactUrl) return { ok: true, url: `https://youtu.be/${expectedVideoId}`, message: 'YouTube publish completed' };
        return uploadOnly ? { pending: true, message: 'YouTube upload complete is not a publish success signal' } : null;
    }

    if (completionPrivacy && completionPrivacy !== privacy) {
        return { error: 'platform', message: `YouTube publish completed with unexpected visibility; expected ${privacy}` };
    }
    if (!expectedVideoId) return { pending: true, message: 'YouTube reported publish completion without a current-attempt video ID' };
    return { ok: true, url: `https://youtu.be/${expectedVideoId}`, message: 'YouTube publish completed' };
}

async function waitForCurrentUploadVideo(page) {
    const deadline = Date.now() + DIALOG_TIMEOUT_MS;
    let lastObservation = {
        workflowStep: null,
        progressPct: null,
        dialogPresent: false,
        candidateLinkCount: 0,
        uploadComplete: false,
    };
    while (Date.now() < deadline) {
        const receipt = await page.evaluate(String.raw`
            (() => {
                const dlg = document.querySelector('ytcp-uploads-dialog');
                if (!dlg) return {
                    present: false,
                    workflowStep: null,
                    progressPct: null,
                    candidateLinkCount: 0,
                    uploadComplete: false,
                    candidates: [],
                };
                const nodes = Array.from(dlg.querySelectorAll(
                    '#share-url, a[href*="youtu.be/"], a[href*="youtube.com/watch"], input, textarea'
                ));
                const candidates = nodes.map((el) => el.href || el.value || el.textContent || '').filter(Boolean);
                const candidateLinks = candidates.filter((value) => /youtu\.be\/|youtube\.com\/(?:watch|shorts|studio)/i.test(value));
                const walker = document.createTreeWalker(dlg, NodeFilter.SHOW_TEXT);
                const dialogParts = [];
                let dialogNode;
                while ((dialogNode = walker.nextNode())) dialogParts.push(dialogNode.nodeValue || '');
                const dialogText = dialogParts.join(' ').replace(/\s+/g, ' ').trim();
                const progressEl = dlg.querySelector('[role="progressbar"], ytcp-video-upload-progress, paper-progress');
                const progressText = dialogText.match(/(\d{1,3})\s*%/);
                const progressValue = progressEl
                    ? (progressEl.getAttribute('aria-valuenow') || progressEl.getAttribute('value') || '')
                    : '';
                const progressPct = progressText
                    ? Number(progressText[1])
                    : progressValue !== '' && Number.isFinite(Number(progressValue))
                        ? Number(progressValue)
                        : null;
                const uploadComplete = progressPct >= 100
                    || /upload complete|upload finished|上传完毕|上传完成|已完成上传/i.test(dialogText);
                return {
                    present: true,
                    workflowStep: dlg.getAttribute('workflow-step') || null,
                    progressPct,
                    candidateLinkCount: candidateLinks.length,
                    uploadComplete,
                    candidates: [...candidates, dialogText].filter(Boolean),
                };
            })()
        `);
        lastObservation = {
            workflowStep: /^[A-Z_]+$/.test(receipt?.workflowStep || '') ? receipt.workflowStep : null,
            progressPct: typeof receipt?.progressPct === 'number' && Number.isFinite(receipt.progressPct)
                ? Math.max(0, Math.min(100, Math.round(receipt.progressPct)))
                : null,
            dialogPresent: receipt?.present === true,
            candidateLinkCount: Number.isInteger(receipt?.candidateLinkCount) && receipt.candidateLinkCount >= 0
                ? Math.min(receipt.candidateLinkCount, 100)
                : 0,
            uploadComplete: receipt?.uploadComplete === true,
        };
        if (!receipt?.present) {
            throwYouTubeFailure(
                PUBLISH_ERROR_CODES.uploadFailed,
                'uploading',
                'upload_dialog_closed',
                'YouTube upload dialog closed before the current video ID was captured',
                false,
                lastObservation,
            );
        }
        for (const candidate of receipt.candidates || []) {
            for (const url of [candidate, ...youtubeUrlsInText(candidate)]) {
                const videoId = youtubeVideoId(url);
                if (videoId) return { videoId, url: `https://youtu.be/${videoId}` };
            }
        }
        await page.wait({ time: POLL_MS / 1000 });
    }
    throwYouTubeFailure(
        PUBLISH_ERROR_CODES.uploadFailed,
        'uploading',
        'video_id_missing',
        'YouTube upload dialog did not expose the current video ID before timeout',
        false,
        lastObservation,
    );
}

/**
 * Single probe of the upload dialog's current state. YouTube Studio's
 * `<ytcp-uploads-dialog>` carries a stable `workflow-step` attribute
 * (DETAILS → VIDEO_ELEMENTS → CHECKS → REVIEW → VISIBILITY) that is
 * language-independent, so we drive paging off it instead of reading the
 * Shady-DOM body text (which reads empty). Also reports the Next/Done button
 * presence + disabled state so the pager can distinguish "still processing"
 * from "button missing" in one round-trip.
 */
async function readWorkflowStep(page) {
    const probe = await page.evaluate(String.raw`
        (() => {
            const dlg = document.querySelector('ytcp-uploads-dialog');
            if (!dlg) return { present: false };
            const state = (id) => {
                const el = dlg.querySelector(id);
                if (!el) return { found: false, disabled: false };
                return { found: true, disabled: el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true' };
            };
            const next = state('#next-button');
            const done = state('#done-button');
            // The visibility radios (PUBLIC/UNLISTED/PRIVATE) live on the final
            // step — which is the REVIEW step, NOT a separate VISIBILITY step.
            // Their presence, not workflow-step, is the reliable "we can pick
            // privacy now" signal.
            const box = (el) => {
                if (!el) return false;
                const r = el.getBoundingClientRect();
                const style = getComputedStyle(el);
                return r.width > 0 && r.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
            };
            const radioClickTarget = (el) => [
                el && el.querySelector ? el.querySelector('#radioContainer') : null,
                el && el.querySelector ? el.querySelector('#radioLabel') : null,
                el,
            ].filter(Boolean).find(box) || null;
            const privacyRadios = Array.from(dlg.querySelectorAll('[name="PUBLIC"], [name="UNLISTED"], [name="PRIVATE"]'));
            // privacyReady means "laid out"; the radio often sits in the DOM at
            // rect 0×0 long before that. Reporting presence separately is what
            // lets the pager tell "YouTube is still processing the final step"
            // apart from "the flow never got there at all".
            const privacyPresent = privacyRadios.length > 0;
            const privacyReady = privacyRadios.some((radio) => !!radioClickTarget(radio));
            const identityButton = document.querySelector('ytcp-auth-confirmation-dialog #confirm-button button');
            const identityVerificationPresent = box(identityButton);
            // The dialog is Shady DOM and mostly laid out at 0×0, so innerText
            // reads empty. Walk only its real descendant text nodes: the host's
            // textContent can leak background dashboard copy.
            const scopedText = (root) => {
                if (!root) return '';
                const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
                const parts = [];
                let node;
                while ((node = walker.nextNode())) parts.push(node.nodeValue || '');
                return parts.join(' ').replace(/\s+/g, ' ').trim();
            };
            const dialogText = scopedText(dlg);
            const visibleText = (el) => {
                const r = el.getBoundingClientRect();
                const style = getComputedStyle(el);
                return r.width > 0 && r.height > 0
                    && style.display !== 'none'
                    && style.visibility !== 'hidden'
                    ? (scopedText(el) || el.innerText || '').trim()
                    : '';
            };
            const uploadDialogError = [
                ...dlg.querySelectorAll('ytcp-error-section #error-message, ytcp-error-section [role="alert"]'),
            ].some((el) => visibleText(el).length > 0)
                || [...document.querySelectorAll('ytcp-permanent-operational-error-manager [role="dialog"]')]
                    .some((el) => /糟糕，出了点问题|something went wrong/i.test(visibleText(el)));
            const pct = dialogText.match(/(\d{1,3})\s*%/);
            const progressEl = dlg.querySelector('[role="progressbar"], ytcp-video-upload-progress, paper-progress');
            const radioSelected = (el) => [el, el && el.closest ? el.closest('[role="radio"]') : null, el && el.querySelector ? el.querySelector('[role="radio"]') : null, el && el.querySelector ? el.querySelector('input[type="radio"]') : null]
                .filter(Boolean)
                .some((node) => node.checked === true
                    || (node.getAttribute && node.getAttribute('aria-checked') === 'true')
                    || (node.getAttribute && node.getAttribute('checked') === '')
                    || (node.getAttribute && node.getAttribute('checked') === 'true')
                    || (node.classList && node.classList.contains('iron-selected'))
                    || (node.classList && node.classList.contains('checked')));
            const selected = ['PUBLIC', 'UNLISTED', 'PRIVATE']
                .map((name) => dlg.querySelector('[name="' + name + '"]'))
                .find(radioSelected);
            const selectedPrivacy = (selected ? selected.getAttribute('name') : '').toLowerCase();
            const checksEl = dlg.querySelector('ytcp-video-checks, ytcp-video-checks-status, [id*="checks"]');
            const checksText = scopedText(checksEl) || dialogText;
            // Avoid broad "checks ... complete" matching: the warning copy says
            // "before your checks are complete" / "检查完成前" while work is active.
            const checksComplete = /checks complete(?:[.!。！]|$)|checks? (?:have )?finished|no issues found|copyright check complete|检查完毕|检查已完成|检查完成[。！]|未发现(?:任何)?问题/i.test(checksText);
            const progressValue = progressEl
                ? (progressEl.getAttribute('aria-valuenow') || progressEl.getAttribute('value') || '')
                : '';
            const progressPercent = pct
                ? Number(pct[1])
                : progressValue !== '' && Number.isFinite(Number(progressValue))
                    ? Number(progressValue)
                    : null;
            const candidateLinkCount = Array.from(dlg.querySelectorAll(
                '#share-url, a[href*="youtu.be/"], a[href*="youtube.com/watch"], input, textarea'
            )).map((el) => el.href || el.value || el.textContent || '')
                .filter((value) => /youtu\.be\/|youtube\.com\/(?:watch|shorts|studio)/i.test(value)).length;
            const uploadComplete = checksComplete
                || progressPercent >= 100
                || /upload complete|upload finished|上传完毕|上传完成|已完成上传/i.test(dialogText);
            const processingEl = dlg.querySelector('ytcp-video-info') || dlg.querySelector('ytcp-video-upload-progress');
            const processingText = scopedText(processingEl) || dialogText;
            const processingPending = /processing (?:will|is about to) (?:begin|start)|creating (?:a )?link|即将开始处理|正在创建链接/i.test(processingText);
            const processingComplete = checksComplete
                || (!processingPending && /processing complete|processing finished|处理完毕|处理完成/i.test(processingText));
            const stillCheckingWarning = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], ytcp-dialog')).some((dialog) => {
                const text = (dialog.innerText || dialog.textContent || '').replace(/\s+/g, ' ').trim();
                return /still checking your content|checks? (?:is|are) still running|我们仍在检查你的内容|检查尚未完成/i.test(text);
            });
            return {
                present: true,
                step: dlg.getAttribute('workflow-step') || '',
                nextFound: next.found,
                nextDisabled: next.disabled,
                doneFound: done.found,
                doneDisabled: done.disabled,
                privacyReady,
                privacyPresent,
                selectedPrivacy,
                uploadComplete,
                processingComplete,
                processingPending,
                checksComplete,
                stillCheckingWarning,
                uploadDialogError,
                identityVerificationPresent,
                progressPct: progressPercent,
                progressValue,
                candidateLinkCount,
                progressText: dialogText.slice(0, 200),
            };
        })()
    `);
    if (probe?.uploadDialogError) {
        throwYouTubeFailure(
            PUBLISH_ERROR_CODES.platformError,
            'checks',
            'checks_platform_error',
            'YouTube upload dialog reported a platform processing error',
            false,
            {
                workflowStep: /^[A-Z_]+$/.test(probe.step || '') ? probe.step : null,
                progressPct: Number.isFinite(probe.progressPct) ? Math.max(0, Math.min(100, Math.round(probe.progressPct))) : null,
                dialogPresent: true,
                nextFound: Boolean(probe.nextFound),
                nextDisabled: Boolean(probe.nextDisabled),
                doneFound: Boolean(probe.doneFound),
                doneDisabled: Boolean(probe.doneDisabled),
                privacyPresent: Boolean(probe.privacyPresent),
                privacyReady: Boolean(probe.privacyReady),
                candidateLinkCount: Number.isInteger(probe.candidateLinkCount) ? Math.min(100, Math.max(0, probe.candidateLinkCount)) : 0,
                uploadComplete: Boolean(probe.uploadComplete),
                processingComplete: Boolean(probe.processingComplete),
                checksComplete: Boolean(probe.checksComplete),
            },
        );
    }
    return probe;
}

async function continueIdentityVerification(page, {
    waitMs = IDENTITY_VERIFICATION_WAIT_MS,
    pollMs = IDENTITY_VERIFICATION_POLL_MS,
} = {}) {
    const activeTargetId = page.getActivePage?.();
    const readTargets = async () => {
        if (typeof page.cdp !== 'function') return [];
        try {
            const result = await page.cdp('Target.getTargets', {});
            return Array.isArray(result?.targetInfos) ? result.targetInfos : [];
        } catch {
            return [];
        }
    };
    // Ignore an unrelated, already-open Google tab. A verification target is
    // relevant when it is new, navigated, or opened by the YouTube target.
    const beforeTargets = await readTargets();
    const beforeTargetUrls = new Map(
        beforeTargets
            .map((target) => [target?.targetId || target?.id, target?.url])
            .filter(([id]) => Boolean(id)),
    );

    try {
        await page.wait({ time: UI_ACTION_SETTLE_SEC });
        await page.click('ytcp-auth-confirmation-dialog #confirm-button button');
    } catch (error) {
        throwYouTubeFailure(
            PUBLISH_ERROR_CODES.platformError,
            'confirmation',
            'identity_verification_required',
            `YouTube identity verification could not be continued: ${error?.message || error}`,
            false,
            { workflowStep: 'REVIEW', dialogPresent: true },
        );
    }

    // Give the confirmation flow time to open the Google challenge target.
    await page.wait({ time: 2 + UI_ACTION_SETTLE_SEC });
    const verificationStartedAt = Date.now();
    let nextHeartbeatAt = verificationStartedAt;
    let lastState = { confirmationPresent: true, googleAccountsPage: false };
    let sawGoogleChallenge = false;

    while (true) {
        const targets = await readTargets();
        const googleChallengePresent = targets.some((target) => {
            if (!target || !['page', 'tab'].includes(target.type)) return false;
            let isGoogle = false;
            try {
                isGoogle = new URL(target.url).hostname.toLowerCase() === 'accounts.google.com';
            } catch {
                return false;
            }
            if (!isGoogle) return false;
            const targetId = target.targetId || target.id;
            return targetId === activeTargetId
                || !beforeTargetUrls.has(targetId)
                || beforeTargetUrls.get(targetId) !== target.url
                || target.openerId === activeTargetId;
        });

        try {
            lastState = await page.evaluate(`
                (() => {
                    const button = document.querySelector('ytcp-auth-confirmation-dialog #confirm-button button');
                    if (!button) return { confirmationPresent: false, googleAccountsPage: location.hostname === 'accounts.google.com' };
                    const rect = button.getBoundingClientRect();
                    const style = getComputedStyle(button);
                    return {
                        confirmationPresent: rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden',
                        googleAccountsPage: location.hostname === 'accounts.google.com',
                    };
                })()
            `);
        } catch {
            lastState = { confirmationPresent: true, googleAccountsPage: false };
        }

        const blocked = googleChallengePresent || lastState?.googleAccountsPage || lastState?.confirmationPresent;
        if (!blocked) return;
        sawGoogleChallenge = sawGoogleChallenge || googleChallengePresent || lastState?.googleAccountsPage === true;

        const elapsedMs = Date.now() - verificationStartedAt;
        if (elapsedMs >= waitMs) break;
        if (elapsedMs >= nextHeartbeatAt - verificationStartedAt) {
            emitPublishProgress({ step: 'REVIEW', progressPct: null }, elapsedMs);
            nextHeartbeatAt = Date.now() + PUBLISH_PROGRESS_HEARTBEAT_MS;
        }
        await page.wait({ time: Math.max(0.1, pollMs / 1000) });
    }

    throwYouTubeFailure(
        PUBLISH_ERROR_CODES.platformError,
        'confirmation',
        'identity_verification_required',
        sawGoogleChallenge
            ? 'YouTube identity verification was not completed within the manual verification window'
            : 'YouTube requires manual Google identity verification before publishing',
        false,
        { workflowStep: 'REVIEW', dialogPresent: true },
    );
}

/**
 * Select a radio by stable `name` attribute (e.g. VIDEO_MADE_FOR_KIDS_NOT_MFK,
 * PUBLIC/UNLISTED/PRIVATE) with the human label as a fallback, then read back
 * aria-checked to confirm the click landed. Radios are `tp-yt-paper-radio-button`,
 * which `clickByLabels` does not scan, so the name-anchored click lives here.
 */
async function clickAndVerifyYouTubeRadio(page, { nameSelectors = [], labels = [], settingName, required = true } = {}) {
    const result = await page.evaluateWithArgs(`
        (() => {
            ${visibleElementScript()}
            function isChecked(el) {
                const checkedAttr = el.getAttribute('checked');
                return el.checked === true
                    || el.getAttribute('aria-checked') === 'true'
                    || checkedAttr === ''
                    || checkedAttr === 'true'
                    || (el.classList && el.classList.contains('iron-selected'))
                    || (el.classList && el.classList.contains('checked'));
            }
            const dialog = document.querySelector('ytcp-uploads-dialog');
            const root = dialog || document;
            // Pass 0: stable name attribute — survives UI copy / i18n changes.
            // Prefer the rendered inner control. page.click() scrolls it into
            // view before dispatching a native click and keeps a JS fallback.
            for (const sel of nameSelectors) {
                const el = root.querySelector(sel);
                if (el) {
                    const baseSelector = dialog ? 'ytcp-uploads-dialog ' + sel : sel;
                    const candidates = [
                        { el: el.querySelector('#radioContainer'), suffix: ' #radioContainer' },
                        { el: el.querySelector('#radioLabel'), suffix: ' #radioLabel' },
                        { el, suffix: '' },
                    ];
                    for (const candidate of candidates) {
                        if (!candidate.el || !isVisible(candidate.el)) continue;
                        return {
                            ok: true,
                            via: 'attr',
                            sel,
                            targetSelector: baseSelector + candidate.suffix,
                        };
                    }
                    return { ok: true, via: 'attr', sel, targetSelector: baseSelector };
                }
            }
            // Pass 1: human-label substring fallback (legacy behavior).
            const wanted = labels.map((label) => String(label).toLowerCase());
            const candidates = Array.from(root.querySelectorAll('tp-yt-paper-radio-button, ytcp-radio-button, [role="radio"], label'));
            for (const el of candidates) {
                const text = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().toLowerCase();
                if (!text || text.length > 240 || !isVisible(el)) continue;
                if (wanted.some((label) => text.includes(label))) {
                    el.click();
                    return { ok: true, via: 'text', text, checked: isChecked(el) };
                }
            }
            return { ok: false, message: settingName + ' radio was not found' };
        })()
    `, { nameSelectors, labels, settingName });
    if (!result?.ok) {
        if (!required && /radio was not found/i.test(result?.message || '')) {
            return { ok: false, skipped: true, message: result?.message || `YouTube ${settingName} radio was not found` };
        }
        throwYouTubeFailure(PUBLISH_ERROR_CODES.platformError, 'details', `${settingReasonKey(settingName)}_radio_missing`, result?.message || `YouTube ${settingName} radio was not found`);
    }

    if (result.via === 'attr') {
        try {
            await page.click(result.targetSelector);
        } catch (error) {
            throwYouTubeFailure(PUBLISH_ERROR_CODES.platformError, 'details', `${settingReasonKey(settingName)}_radio_click_failed`, `YouTube ${settingName} radio click failed: ${error?.message || error}`);
        }
    }

    await page.wait({ time: 0.8 + UI_ACTION_SETTLE_SEC });
    const verified = await page.evaluateWithArgs(`
        (() => {
            function radioSelected(el) {
                const nodes = [
                    el,
                    el && el.closest ? el.closest('[role="radio"]') : null,
                    el && el.querySelector ? el.querySelector('[role="radio"]') : null,
                    el && el.querySelector ? el.querySelector('input[type="radio"]') : null,
                ].filter(Boolean);
                return nodes.some((node) => {
                    const checkedAttr = node.getAttribute ? node.getAttribute('checked') : null;
                    return node.checked === true
                        || (node.getAttribute && node.getAttribute('aria-checked') === 'true')
                        || checkedAttr === ''
                        || checkedAttr === 'true'
                        || (node.classList && node.classList.contains('iron-selected'))
                        || (node.classList && node.classList.contains('checked'));
                });
            }
            const root = document.querySelector('ytcp-uploads-dialog') || document;
            // Confirm by name attribute first — the reliable read-back.
            for (const sel of nameSelectors) {
                const el = root.querySelector(sel);
                if (el && radioSelected(el)) return { ok: true, via: 'attr', sel };
            }
            // Fall back to human-label match.
            const wanted = labels.map((label) => String(label).toLowerCase());
            const candidates = Array.from(root.querySelectorAll('tp-yt-paper-radio-button, ytcp-radio-button, [role="radio"], label'));
            for (const el of candidates) {
                const text = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().toLowerCase();
                if (!text || text.length > 240) continue;
                if (wanted.some((label) => text.includes(label)) && radioSelected(el)) {
                    return { ok: true, via: 'text', text };
                }
            }
            return { ok: false, message: settingName + ' radio selection could not be confirmed after click' };
        })()
    `, { nameSelectors, labels, settingName });
    if (!verified?.ok) {
        throwYouTubeFailure(PUBLISH_ERROR_CODES.platformError, 'details', `${settingReasonKey(settingName)}_radio_unconfirmed`, verified?.message || `YouTube ${settingName} radio selection could not be confirmed`);
    }
    return verified;
}

async function chooseNotMadeForKids(page, madeForKids = false) {
    // Anchor on the stable radio `name` (language-independent); keep human labels
    // as fallback. The made-for-kids answer is MANDATORY — an unselected radio
    // keeps #next-button disabled (0×0), so the whole flow stalls on DETAILS.
    // The radio mounts a beat after the DETAILS step loads and sits at rect 0×0,
    // so poll for it to exist in the DOM (clickAndVerifyYouTubeRadio no longer
    // gates the name hit on visibility).
    const nameSelectors = madeForKids
        ? ['[name="VIDEO_MADE_FOR_KIDS_MFK"]']
        : ['[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]'];
    const labels = madeForKids
        ? ['Yes, it\'s made for kids', '是，内容是面向儿童的', '是，为儿童打造']
        : ['No, it\'s not made for kids', 'No, it is not made for kids', '不，内容不是面向儿童的', '不是，不是为儿童打造'];

    const deadline = Date.now() + 15_000;
    let sawExpand = false;
    while (Date.now() < deadline) {
        const present = await page.evaluateWithArgs(
            `(() => nameSelectors.some((s) => !!document.querySelector(s)))()`,
            { nameSelectors },
        );
        debugPublish(`chooseNotMadeForKids: radio present=${present}`);
        if (present) {
            const selected = await clickAndVerifyYouTubeRadio(page, { nameSelectors, labels, settingName: 'made-for-kids', required: false });
            debugPublish(`chooseNotMadeForKids: select result=${JSON.stringify(selected)}`);
            if (selected?.ok) return selected;
        }
        // YouTube's Shorts flow can hide the audience radio behind "Show more".
        // Try expanding once, then keep polling for the radio to appear.
        if (!sawExpand) {
            await page.evaluate(`
                (() => {
                    ${visibleElementScript()}
                    return clickByLabels(['Show more', 'More options', '显示更多', '展开更多', '更多选项']);
                })()
            `);
            sawExpand = true;
        }
        await page.wait({ time: 0.6 });
    }
    // Radio never appeared (genuine Shorts flow without an audience step): let the
    // caller proceed; if it was actually required, the next-button will stay
    // disabled and advanceToPrivacyStep reports the stall.
    return { ok: false, skipped: true, message: 'made-for-kids radio did not appear' };
}

// Budget for advancing DETAILS → the privacy step. YouTube keeps the Continue
// button disabled while it processes the upload on the REVIEW step (observed
// 80s+ on a small clip), so the pager must wait, not fail.
const MIN_NEXT_BUDGET_MS = 60_000;
const DEFAULT_NEXT_BUDGET_MS = 240_000;
// Tail reserve carved out of --timeout for the steps that follow this one:
// clickPublish (30s) + PUBLISH_TIMEOUT_MS (120s), plus 10s of slack. Keep this
// in sync if either of those budgets changes.
const TAIL_RESERVE_MS = 160_000;
// Budget for merely REACHING the REVIEW step. Stalling before REVIEW means the
// flow is stuck upstream (e.g. an unanswered made-for-kids radio keeps
// #next-button permanently disabled) — waiting out a large --timeout there just
// delays the same failure, so fail fast and say where it stalled.
const REACH_REVIEW_BUDGET_MS = 90_000;

/**
 * Resolve the budget for advanceToPrivacyStep.
 *
 * Precedence: explicit env override > the slice of --timeout still unspent >
 * the 240s default. NEXT_BUDGET_MS used to be a module constant that only read
 * the env var, so `--timeout 840` had no effect on the inner wait and the pager
 * always gave up at 240s while the runtime ceiling still had minutes to spare.
 *
 * Deriving from --timeout keeps the inner budget strictly below the outer
 * runtime ceiling (timeout + RUNTIME_TIMEOUT_PADDING_SECONDS, see
 * src/execution.ts), so an exhausted budget surfaces this adapter's diagnostic
 * failure instead of the runtime's generic TimeoutError, which carries no DOM state.
 */
export function computeNextBudgetMs({ timeoutSec, elapsedMs = 0 } = {}) {
    const envRaw = Number(process.env.OPENCLI_YOUTUBE_NEXT_TIMEOUT_MS);
    if (Number.isFinite(envRaw) && envRaw > 0) return Math.max(MIN_NEXT_BUDGET_MS, envRaw);
    const timeoutMs = Number(timeoutSec) > 0 ? Number(timeoutSec) * 1000 : 0;
    if (!timeoutMs) return DEFAULT_NEXT_BUDGET_MS;
    return Math.max(MIN_NEXT_BUDGET_MS, timeoutMs - elapsedMs - TAIL_RESERVE_MS);
}

/**
 * Advance the upload dialog by clicking #next-button until the visibility radios
 * (PUBLIC/UNLISTED/PRIVATE) appear. IMPORTANT: those radios live on the REVIEW
 * step — there is NO separate "VISIBILITY" workflow-step in the normal video
 * flow — so we page on radio *presence*, not on the workflow-step value. The
 * REVIEW step also keeps Continue disabled while processing (checks show
 * "上传完毕 / 检查完毕" yet the button stays 0×0), which is expected: wait it out.
 *
 * Two budgets: REACH_REVIEW_BUDGET_MS to reach REVIEW at all (a stall before it
 * is an upstream bug, not processing, so fail fast), then the full budgetMs once
 * REVIEW is confirmed. reachReviewMs is injectable so tests need not burn 90s.
 */
async function advanceToPrivacyStep(page, {
    budgetMs = DEFAULT_NEXT_BUDGET_MS,
    reachReviewMs = REACH_REVIEW_BUDGET_MS,
    privacyRadio = null,
    heartbeatMs = PUBLISH_PROGRESS_HEARTBEAT_MS,
    processingStartStallMs = PROCESSING_START_STALL_MS,
} = {}) {
    const startedAt = Date.now();
    const reachReviewDeadline = startedAt + reachReviewMs;
    const processingDeadline = startedAt + budgetMs;
    // Two tiers, mirroring clickTikTokPublish's sawDisabled pattern: a tight
    // budget to reach REVIEW at all, then the full budget once the final step is
    // confirmed and the wait is genuinely YouTube-side processing.
    let sawReview = false;
    let privacySelected = false;
    let lastStep = '';
    let lastProbe = null;
    let lastHeartbeatStep = '';
    let nextHeartbeatAt = startedAt;
    let processingPendingSince = null;
    let ticks = 0;
    while (true) {
        // min() so a small --timeout is never inflated by the reach-REVIEW floor.
        const deadline = sawReview ? processingDeadline : Math.min(reachReviewDeadline, processingDeadline);
        if (Date.now() >= deadline) break;

        const probe = await readWorkflowStep(page);
        if (!probe?.present) {
            throwYouTubeFailure(PUBLISH_ERROR_CODES.platformError, 'checks', 'checks_dialog_closed', 'YouTube upload dialog closed before the visibility step was reached');
        }
        lastProbe = probe;
        lastStep = probe.step || lastStep;
        const now = Date.now();
        if (now >= nextHeartbeatAt || probe.step !== lastHeartbeatStep) {
            emitPublishProgress(probe, now - startedAt);
            lastHeartbeatStep = probe.step || '';
            nextHeartbeatAt = now + Math.max(1, heartbeatMs);
        }
        // REVIEW, or a privacy radio already mounted (even at 0×0), both mean
        // the final step is up and the remaining wait is server-side processing.
        if (probe.step === 'REVIEW' || probe.privacyPresent) sawReview = true;
        if (probe.identityVerificationPresent) {
            processingPendingSince = null;
            await continueIdentityVerification(page);
            continue;
        }
        if (probe.step === 'REVIEW'
            && probe.uploadComplete
            && probe.processingPending
            && Number(probe.candidateLinkCount || 0) === 0) {
            if (processingPendingSince === null) processingPendingSince = now;
            if (now - processingPendingSince >= processingStartStallMs) {
                throwYouTubeFailure(
                    PUBLISH_ERROR_CODES.platformError,
                    'checks',
                    'processing_not_started',
                    `YouTube upload finished, but processing and share-link creation did not start within ${Math.round(processingStartStallMs / 1000)}s`,
                    false,
                    {
                        workflowStep: 'REVIEW',
                        progressPct: Number.isFinite(probe.progressPct) ? Math.max(0, Math.min(100, Math.round(probe.progressPct))) : null,
                        dialogPresent: true,
                        candidateLinkCount: 0,
                        nextFound: Boolean(probe.nextFound),
                        nextDisabled: Boolean(probe.nextDisabled),
                        doneFound: Boolean(probe.doneFound),
                        doneDisabled: Boolean(probe.doneDisabled),
                        privacyPresent: Boolean(probe.privacyPresent),
                        privacyReady: Boolean(probe.privacyReady),
                        uploadComplete: true,
                        processingComplete: false,
                        checksComplete: Boolean(probe.checksComplete),
                        sawReview: true,
                    },
                );
            }
        } else {
            processingPendingSince = null;
        }
        // A mounted 0x0 Polymer radio accepts a synthetic el.click() and even
        // flips aria-checked, but YouTube may keep its internal visibility model
        // on Private. Wait for a real host/child box so nativeClick dispatches mouse
        // events; do not treat checked="false" as selected.
        if (privacyRadio && probe.privacyReady && !privacySelected) {
            const selected = await clickAndVerifyYouTubeRadio(page, { ...privacyRadio, required: false }).catch(() => null);
            if (selected?.ok) privacySelected = true;
        }
        // Keep the processing budget until Save/Publish is enabled. Returning
        // immediately after the radio click would hand a still-disabled button
        // to clickPublish's much shorter tail budget.
        if (privacySelected
            && probe.uploadComplete
            && probe.processingComplete
            && probe.checksComplete
            && !probe.stillCheckingWarning
            && probe.selectedPrivacy === privacyRadio.expectedPrivacy
            && probe.doneFound
            && !probe.doneDisabled) {
            return { ...probe, privacySelected: true };
        }
        // Reached the final step: the privacy radios are on screen.
        if (!privacyRadio && probe.privacyReady) return probe;

        // Log sparsely (every ~10 ticks) so the tail shows where it's stuck.
        if (ticks % 10 === 0) {
            debugPublish(`advanceToPrivacyStep: step=${probe.step} nextFound=${probe.nextFound} nextDisabled=${probe.nextDisabled} privacyPresent=${probe.privacyPresent} privacyReady=${probe.privacyReady} uploadComplete=${probe.uploadComplete} processingComplete=${probe.processingComplete} checksComplete=${probe.checksComplete} progress=${probe.progressPct ?? probe.progressValue ?? ''} t=${Math.round((Date.now() - startedAt) / 1000)}s`);
        }
        ticks += 1;

        // Advance by clicking #next-button DIRECTLY (not via clickByLabels): its
        // attrSelector path filters on isVisible, and YouTube lays #next-button
        // out at rect 0×0 on DETAILS even when it is enabled and fully clickable,
        // so clickByLabels reports "button not found" and the flow never leaves
        // DETAILS. A raw querySelector().click() works at 0×0 (verified). Only
        // click when it exists and is not disabled — a disabled Continue on the
        // final (REVIEW) processing screen is a "wait", not a click target.
        const clicked = await page.evaluate(`
            (() => {
                const n = document.querySelector('ytcp-uploads-dialog #next-button');
                if (!n) return { ok: false, reason: 'no-next' };
                if (n.hasAttribute('disabled') || n.getAttribute('aria-disabled') === 'true') return { ok: false, reason: 'disabled' };
                n.click();
                return { ok: true };
            })()
        `);
        if (ticks % 10 === 1) debugPublish(`advanceToPrivacyStep: click result=${JSON.stringify(clicked)}`);
        await page.wait({ time: clicked?.ok ? 1.2 + UI_ACTION_SETTLE_SEC : 1.2 });
    }
    const waitedS = Math.round((Date.now() - startedAt) / 1000);
    const state = JSON.stringify({
        step: lastStep || 'no upload step detected',
        nextFound: Boolean(lastProbe?.nextFound),
        nextDisabled: Boolean(lastProbe?.nextDisabled),
        doneFound: Boolean(lastProbe?.doneFound),
        privacyPresent: Boolean(lastProbe?.privacyPresent),
        privacyReady: Boolean(lastProbe?.privacyReady),
        candidateLinkCount: Number(lastProbe?.candidateLinkCount || 0),
        uploadComplete: Boolean(lastProbe?.uploadComplete),
        processingComplete: Boolean(lastProbe?.processingComplete),
        checksComplete: Boolean(lastProbe?.checksComplete),
        progress: lastProbe?.progressPct ?? lastProbe?.progressValue ?? '',
        sawReview,
    });
    // Point at the lever that actually applies: raising the timeout only helps
    // when the wait really is REVIEW-step processing.
    const hint = sawReview
        ? 'the video is likely still processing — raise --timeout (or OPENCLI_YOUTUBE_NEXT_TIMEOUT_MS) to wait longer'
        : 'the dialog never reached the REVIEW step — check the details / made-for-kids step rather than raising the timeout';
    throwYouTubeFailure(
        PUBLISH_ERROR_CODES.platformError,
        'checks',
        'checks_timeout',
        `YouTube visibility options did not appear after ${waitedS}s (last state: ${state}); ${hint}`,
        false,
        {
            workflowStep: /^[A-Z_]+$/.test(lastStep) ? lastStep : null,
            nextFound: Boolean(lastProbe?.nextFound),
            nextDisabled: Boolean(lastProbe?.nextDisabled),
            doneFound: Boolean(lastProbe?.doneFound),
            doneDisabled: Boolean(lastProbe?.doneDisabled),
            privacyPresent: Boolean(lastProbe?.privacyPresent),
            privacyReady: Boolean(lastProbe?.privacyReady),
            candidateLinkCount: Number.isInteger(lastProbe?.candidateLinkCount) ? Math.min(100, Math.max(0, lastProbe.candidateLinkCount)) : 0,
            uploadComplete: Boolean(lastProbe?.uploadComplete),
            processingComplete: Boolean(lastProbe?.processingComplete),
            checksComplete: Boolean(lastProbe?.checksComplete),
            sawReview,
        },
    );
}

async function goThroughChecks(page, privacy, { budgetMs = DEFAULT_NEXT_BUDGET_MS, reachReviewMs } = {}) {
    await chooseNotMadeForKids(page);

    const nameSelectors = privacy === 'private'
        ? ['[name="PRIVATE"]']
        : privacy === 'unlisted'
            ? ['[name="UNLISTED"]']
            : ['[name="PUBLIC"]'];
    const labels = privacy === 'private'
        ? ['Private', '私享', '私密']
        : privacy === 'unlisted'
            ? ['Unlisted', '不公开列出']
            : ['Public', '公开'];

    const privacyRadio = { nameSelectors, labels, settingName: 'privacy', expectedPrivacy: privacy };
    const reached = await advanceToPrivacyStep(page, { budgetMs, reachReviewMs, privacyRadio });
    if (reached?.privacySelected) return;
    await clickAndVerifyYouTubeRadio(page, { ...privacyRadio, required: true });
}

async function returnFromStillCheckingWarning(page) {
    return page.evaluate(`
        (() => {
            ${visibleElementScript()}
            const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], ytcp-dialog'));
            for (const dialog of dialogs) {
                const text = (dialog.innerText || dialog.textContent || '').replace(/\s+/g, ' ').trim();
                if (!/still checking your content|checks? (?:is|are) still running|我们仍在检查你的内容|检查尚未完成/i.test(text)) continue;
                const buttons = Array.from(dialog.querySelectorAll('button, [role="button"], ytcp-button, tp-yt-paper-button'));
                const back = buttons.find((button) => {
                    const label = (button.innerText || button.textContent || button.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
                    const disabled = button.disabled || button.getAttribute('aria-disabled') === 'true';
                    return !disabled && isVisible(button) && /^(?:back|return|返回)$/i.test(label);
                });
                if (!back) return { warning: true, returned: false };
                back.click();
                return { warning: true, returned: true };
            }
            return { warning: false, returned: false };
        })()
    `);
}

async function clickPublish(page, privacy, { budgetMs = 30_000, warningChecks = 20 } = {}) {
    // Click #done-button DIRECTLY (like #next-button): clickByLabels' visibility
    // filter can drop a rect-0 button. #done-button is disabled until the privacy
    // choice registers (and re-disables during any final processing), so poll
    // until it is present-and-enabled, then click regardless of layout.
    const deadline = Date.now() + budgetMs;
    let last = null;
    while (Date.now() < deadline) {
        const warning = await returnFromStillCheckingWarning(page);
        if (warning?.warning) {
            if (!warning.returned) {
                throwYouTubeFailure(PUBLISH_ERROR_CODES.platformError, 'checks', 'checks_warning_back_failed', 'YouTube is still checking the video and the safe Back button was not available');
            }
            await page.wait({ time: 0.8 + UI_ACTION_SETTLE_SEC });
            continue;
        }
        const readiness = await readWorkflowStep(page);
        if (!readiness?.present) {
            throwYouTubeFailure(PUBLISH_ERROR_CODES.platformError, 'publishing', 'publish_dialog_closed', 'YouTube upload dialog closed before publish readiness was confirmed');
        }
        const ready = readiness.uploadComplete
            && readiness.processingComplete
            && readiness.checksComplete
            && !readiness.stillCheckingWarning
            && readiness.selectedPrivacy === privacy
            && readiness.doneFound
            && !readiness.doneDisabled;
        if (!ready) {
            last = { ok: false, reason: 'not-ready', readiness };
            await page.wait({ time: 0.8 });
            continue;
        }
        const clicked = await page.evaluate(`
            (() => {
                const d = document.querySelector('ytcp-uploads-dialog #done-button');
                if (!d) return { ok: false, reason: 'no-done' };
                if (d.hasAttribute('disabled') || d.getAttribute('aria-disabled') === 'true') return { ok: false, reason: 'disabled' };
                d.click();
                return { ok: true };
            })()
        `);
        last = clicked;
        if (clicked?.ok) {
            debugPublish('clickPublish: clicked #done-button');
            let returned = false;
            for (let i = 0; i < warningChecks; i += 1) {
                await page.wait({ time: 0.5 + UI_ACTION_SETTLE_SEC });
                const afterClick = await returnFromStillCheckingWarning(page);
                if (!afterClick?.warning) continue;
                if (!afterClick.returned) {
                    throwYouTubeFailure(PUBLISH_ERROR_CODES.platformError, 'checks', 'checks_warning_back_failed', 'YouTube is still checking the video and the safe Back button was not available');
                }
                returned = true;
                break;
            }
            if (returned) continue;
            return;
        }
        await page.wait({ time: 0.8 });
    }
    debugPublish(`clickPublish: gave up, last=${JSON.stringify(last)}`);
    throwYouTubeFailure(PUBLISH_ERROR_CODES.platformError, 'publishing', 'publish_button_unavailable', `YouTube publish/save button (#done-button) was not clickable (${last?.reason || 'page reported no reason'})`);
}

async function waitForYouTubePublishResult(page, privacy, expectedVideoId) {
    const deadline = Date.now() + PUBLISH_TIMEOUT_MS;
    while (Date.now() < deadline) {
        const result = await page.evaluateWithArgs(`
            (() => {
                const pageText = ((document.body && document.body.innerText) || '').replace(/\\s+/g, ' ').trim();
                const dlg = document.querySelector('ytcp-uploads-dialog');
                const text = ((dlg && dlg.textContent) || '').replace(/\\s+/g, ' ').trim();
                const root = dlg || document;
                const anchors = [
                        ...Array.from(root.querySelectorAll('a[href]')).map((a) => a.href),
                    ...Array.from(root.querySelectorAll('input, textarea')).map((el) => el.value),
                ].filter(Boolean);
                const selected = root.querySelector('[name="PUBLIC"][aria-checked="true"], [name="UNLISTED"][aria-checked="true"], [name="PRIVATE"][aria-checked="true"]');
                const selectedPrivacy = (selected ? selected.getAttribute('name') : '').toLowerCase();
                const publicationReceipt = Array.from(document.querySelectorAll('ytcp-dialog, [role="dialog"], [aria-modal="true"]')).some((dialog) => {
                    const receiptText = (dialog.innerText || dialog.textContent || '').replace(/\s+/g, ' ').trim();
                    if (!/video published|published on|视频发布时间|发布于/i.test(receiptText)) return false;
                    return Array.from(dialog.querySelectorAll('a[href], input, textarea')).some((el) =>
                        String(el.href || el.value || '').includes(expectedVideoId)
                    );
                });
                return { text, pageText, anchors, dialogPresent: !!dlg, expectedVideoId, privacy, publicationReceipt, selectedPrivacy };
            })()
        `, { privacy, expectedVideoId });
        const state = classifyYouTubePublishState(result);
        if (state?.ok) return state;
        classifyPlatformFailure(PLATFORM, DOMAIN, state, 'YouTube publish failed', youtubeFailureDetails('confirmation', 'platform_error_after_publish', true));
        await page.wait({ time: POLL_MS / 1000 });
    }
    return {
        unknown: true,
        message: 'YouTube publish/save clicked but the current video ID was not confirmed before timeout; check YouTube Studio manually.',
        details: youtubeFailureDetails('confirmation', 'publish_receipt_missing', true),
    };
}

export const publishCommand = cli({
    site: 'youtube',
    name: 'publish',
    access: 'write',
    description: 'Upload and publish a local video to YouTube Studio and return a structured result',
    domain: DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    defaultWindowMode: 'foreground',
    navigateBefore: STUDIO_URL,
    args: [
        { name: 'video', required: true, positional: true, help: 'Local video file path (mp4/mov/m4v/webm)' },
        { name: 'title', required: true, help: 'Video title' },
        { name: 'description', default: '', help: 'Video description' },
        { name: 'tags', default: '', help: 'Comma-separated tags; written as hashtags in the description' },
        { name: 'cover', default: '', help: 'Thumbnail image path (currently returns unsupported_capability)' },
        { name: 'schedule', default: '', help: 'Scheduled publish time (currently returns unsupported_capability)' },
        { name: 'privacy', default: 'public', choices: ['public', 'unlisted', 'private'], help: 'YouTube visibility' },
        { name: 'account', default: '', help: 'Channel/account selector (currently returns unsupported_capability)' },
        { name: 'draft', type: 'bool', default: false, help: 'Save as draft (currently returns unsupported_capability)' },
        { name: 'timeout', type: 'int', default: 600, help: 'Max seconds for the overall command; the wait for YouTube-side processing (the REVIEW step, before the visibility options unlock) is budgeted from whatever is left of this, so raising it genuinely waits longer (default: 600)' },
    ],
    columns: ['ok', 'platform', 'status', 'code', 'capability', 'message', 'url', 'draft'],
    func: async (page, kwargs) => {
        const startedAt = Date.now();
        const input = validateVideoPublishInput(kwargs, PLATFORM, {
            maxTitleLength: 100,
            maxDescriptionLength: 5000,
            validateCover: false,
        });
        const unsupported = unsupportedForInput(input);
        if (unsupported) return unsupported;

        await requireBrowserUploadSupport(page, PLATFORM);
        await page.goto(STUDIO_URL, { waitUntil: 'load', settleMs: 4000 });
        await ensureUsableYouTubeViewport(page);
        await assertYouTubeLoggedIn(page);
        await openUploadDialog(page);
        await page.protectWindowFromClose?.();
        await setFileInput(page, [input.videoPath], FILE_SELECTORS, PLATFORM);
        await waitForDetailsDialog(page);

        const description = buildDescriptionWithTags(input.description, input.tags);
        await fillYouTubeDetails(page, input.title, description);
        // Charge the wait for YouTube-side processing against what is left of
        // --timeout, not a fixed constant, so raising --timeout actually waits longer.
        await goThroughChecks(page, input.privacy, {
            budgetMs: computeNextBudgetMs({ timeoutSec: kwargs.timeout, elapsedMs: Date.now() - startedAt }),
        });
        const currentUpload = await waitForCurrentUploadVideo(page);
        await clickPublish(page, input.privacy);
        const publishResult = await waitForYouTubePublishResult(page, input.privacy, currentUpload.videoId);
        if (publishResult.unknown) return unknownResult(PLATFORM, publishResult.message, publishResult.details);

        page.allowWindowClose?.();
        return successResult(PLATFORM, publishResult.message || 'YouTube publish completed', {
            url: publishResult.url || '',
            draft: false,
        });
    },
});

export const __test__ = {
    unsupportedForInput,
    computeNextBudgetMs,
    fillYouTubeDetails,
    readWorkflowStep,
    chooseNotMadeForKids,
    advanceToPrivacyStep,
    goThroughChecks,
    returnFromStillCheckingWarning,
    clickPublish,
    clickAndVerifyYouTubeRadio,
    continueIdentityVerification,
    ensureUsableYouTubeViewport,
    classifyYouTubePublishState,
    waitForCurrentUploadVideo,
    waitForYouTubePublishResult,
};
