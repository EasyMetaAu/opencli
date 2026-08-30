import * as fs from 'node:fs';
import * as path from 'node:path';
import { ArgumentError, AuthRequiredError, CliError, getErrorMessage } from '@jackwener/opencli/errors';

export const SUPPORTED_VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.webm']);
export const SUPPORTED_COVER_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

export const PUBLISH_ERROR_CODES = {
    uploadFailed: 'upload_failed',
    uploadNetworkFailed: 'upload_network_failed',
    uploadHttpFailed: 'upload_http_failed',
    uploadDeadlineExceeded: 'upload_deadline_exceeded',
    uploadFinalizeTimeout: 'upload_finalize_timeout',
    uploadObservationLost: 'upload_observation_lost',
    platformError: 'platform_error',
    browserUnsupported: 'browser_unsupported',
    outcomeUnknown: 'publish_outcome_unknown',
};

// Stable, low-cardinality diagnostics for downstream automation. Keep this
// separate from the human message: adapter messages may contain page copy.
export function publishFailureDetails(phase, reasonCode, publicWriteStarted = false, observations) {
    return {
        publishFailureDiagnostics: {
            schemaVersion: 1,
            phase,
            reasonCode,
            publicWriteStarted,
            ...(observations ? { observations } : {}),
        },
    };
}

export function publishFailure(code, message, hint, details) {
    return new CliError(code, message, hint, undefined, details);
}

export function throwPublishFailure(code, message, hint, details) {
    throw publishFailure(code, message, hint, details);
}

function normalizeText(value) {
    return String(value ?? '').trim();
}

export function parseTags(raw) {
    if (!raw) return [];
    const parts = Array.isArray(raw) ? raw : String(raw).split(',');
    const tags = [];
    const seen = new Set();
    for (const part of parts) {
        const tag = normalizeText(part).replace(/^#+/, '').replace(/\s+/g, '');
        if (!tag) continue;
        if (tag.length > 100) {
            throw new ArgumentError(`tag is too long: ${tag.slice(0, 32)}...`);
        }
        const key = tag.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            tags.push(tag);
        }
    }
    if (tags.length > 30) {
        throw new ArgumentError('too many tags (max 30)');
    }
    return tags;
}

export function formatHashtags(tags) {
    return tags.map((tag) => `#${tag}`).join(' ');
}

export function validateVideoPublishInput(kwargs, platform, options = {}) {
    const rawVideo = normalizeText(kwargs.video);
    if (!rawVideo) {
        throw new ArgumentError(`${platform} publish requires a video file path`);
    }
    const videoPath = path.resolve(rawVideo);
    const videoStat = fs.statSync(videoPath, { throwIfNoEntry: false });
    if (!videoStat || !videoStat.isFile()) {
        throw new ArgumentError(`video file does not exist: ${videoPath}`);
    }
    const videoExt = path.extname(videoPath).toLowerCase();
    if (!SUPPORTED_VIDEO_EXTENSIONS.has(videoExt)) {
        throw new ArgumentError(`unsupported video format: ${videoExt || '(none)'} (supported: mp4, mov, m4v, webm)`);
    }

    const title = normalizeText(kwargs.title);
    if (!title) {
        throw new ArgumentError(`${platform} publish title cannot be empty`);
    }
    const maxTitleLength = options.maxTitleLength ?? 100;
    if (title.length > maxTitleLength) {
        throw new ArgumentError(`${platform} publish title exceeds ${maxTitleLength} characters`);
    }

    const description = normalizeText(kwargs.description ?? kwargs.caption);
    const maxDescriptionLength = options.maxDescriptionLength ?? 5000;
    if (description.length > maxDescriptionLength) {
        throw new ArgumentError(`${platform} publish description exceeds ${maxDescriptionLength} characters`);
    }

    const tags = parseTags(kwargs.tags);
    const cover = normalizeText(kwargs.cover);
    if (cover && options.validateCover !== false) {
        const coverPath = path.resolve(cover);
        const coverStat = fs.statSync(coverPath, { throwIfNoEntry: false });
        if (!coverStat || !coverStat.isFile()) {
            throw new ArgumentError(`cover file does not exist: ${coverPath}`);
        }
        const coverExt = path.extname(coverPath).toLowerCase();
        if (!SUPPORTED_COVER_EXTENSIONS.has(coverExt)) {
            throw new ArgumentError(`unsupported cover format: ${coverExt || '(none)'} (supported: jpg, png, webp)`);
        }
    }

    return {
        videoPath,
        title,
        description,
        tags,
        cover,
        schedule: normalizeText(kwargs.schedule),
        privacy: normalizeText(kwargs.privacy || 'public'),
        draft: Boolean(kwargs.draft),
        account: normalizeText(kwargs.account),
    };
}

export function buildDescriptionWithTags(description, tags) {
    const hashtagText = formatHashtags(tags);
    return [description, hashtagText].filter(Boolean).join(description && hashtagText ? '\n\n' : '');
}

export function unsupportedResult(platform, capability, message) {
    return [{
        ok: false,
        platform,
        status: 'unsupported',
        code: 'unsupported_capability',
        capability,
        message,
        url: '',
        draft: false,
    }];
}

export function successResult(platform, message, extra = {}) {
    return [{
        ok: true,
        platform,
        status: 'success',
        code: 'success',
        capability: '',
        message,
        url: extra.url || '',
        draft: Boolean(extra.draft),
        ...extra,
    }];
}

export function unknownResult(platform, message, extra = {}) {
    return [{
        ok: false,
        platform,
        status: 'unknown',
        code: PUBLISH_ERROR_CODES.outcomeUnknown,
        capability: '',
        message,
        url: '',
        draft: false,
        ...extra,
    }];
}

export function classifyPlatformFailure(platform, domain, result, fallbackMessage, details) {
    if (result?.error === 'auth') {
        throw new AuthRequiredError(domain, result.message || `${platform} publish requires login`);
    }
    if (result?.error === 'validation') {
        throw new ArgumentError(result.message || `${platform} publish validation failed`);
    }
    if (result?.error === 'upload') {
        throwPublishFailure(PUBLISH_ERROR_CODES.uploadFailed, result.message || `${platform} video upload failed`, undefined, details);
    }
    if (result?.error === 'browser') {
        throwPublishFailure(PUBLISH_ERROR_CODES.browserUnsupported, result.message || `${platform} publish requires browser capability that is not available`, undefined, details);
    }
    if (result?.error === 'platform') {
        throwPublishFailure(PUBLISH_ERROR_CODES.platformError, result.message || fallbackMessage || `${platform} publish failed`, undefined, details);
    }
    if (result?.error) {
        throwPublishFailure(PUBLISH_ERROR_CODES.platformError, result.message || fallbackMessage || `${platform} publish failed`, undefined, details);
    }
}

export async function requireBrowserUploadSupport(page, platform) {
    if (!page) {
        throwPublishFailure(PUBLISH_ERROR_CODES.browserUnsupported, `${platform} publish requires a browser session`);
    }
    if (!page.setFileInput) {
        throwPublishFailure(PUBLISH_ERROR_CODES.browserUnsupported, 'Browser extension does not support file upload. Please update OpenCLI browser support.');
    }
}

export async function waitForAnySelector(page, selectors, timeoutMs = 30_000, intervalMs = 500) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const found = await page.evaluateWithArgs?.(`
            (() => selectors.find((selector) => !!document.querySelector(selector)) || '')()
        `, { selectors }) ?? await page.evaluate(`
            (() => ${JSON.stringify(selectors)}.find((selector) => !!document.querySelector(selector)) || '')()
        `);
        if (found) return found;
        await page.wait({ time: intervalMs / 1000 });
    }
    return '';
}

export async function setFileInput(page, files, selectors, platform, timeoutMs = 45_000) {
    const selector = await waitForAnySelector(page, selectors, timeoutMs, 750);
    if (!selector) {
        throwPublishFailure(PUBLISH_ERROR_CODES.uploadFailed, `${platform} upload failed: file input was not found`);
    }
    try {
        await page.setFileInput(files, selector);
    } catch (error) {
        throwPublishFailure(PUBLISH_ERROR_CODES.uploadFailed, `${platform} upload failed while setting file input: ${getErrorMessage(error)}`);
    }
    return selector;
}

export function visibleElementScript() {
    return `
function isVisible(el) {
  if (!el) return false;
  const style = window.getComputedStyle(el);
  const rect = el.getBoundingClientRect();
  return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0;
}
function setNativeText(el, text) {
  el.focus();
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    const setter = descriptor && descriptor.set;
    if (setter) setter.call(el, text);
    else el.value = text;
  } else {
    el.textContent = text;
  }
  el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, inputType: 'insertText', data: text }));
  el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}
function clickByLabels(labels, opts) {
  // Skip nav/sidebar controls (plus any caller-supplied container such as 'a[href]')
  // so a submit label never lands on a navigation item — e.g. the TikTok Studio
  // left-nav "Posts" link, whose text contains the substring "post".
  // opts.attrSelector: platform-stable attribute selector (e.g. TikTok's
  //   [data-e2e="post_video_button"]) tried before any text matching — survives
  //   copy/i18n changes and bypasses the exclude filters (the caller asked for
  //   this exact element).
  // opts.excludeLabels: normalized exact texts a candidate must never equal — covers
  //   button-like nav items that sit OUTSIDE nav/aside/a[href] (TikTok Studio's
  //   left-nav "Posts" is one). Exclusion wins over a matching label.
  // opts.exactOnly: skip the pass-2 substring fallback entirely.
  // A visible-but-disabled match (any pass) reports { found, disabled } on failure
  // so callers can keep waiting for it to enable instead of concluding the button
  // is missing.
  const exclude = 'nav, [role="navigation"], aside' + (opts && opts.excludeWithin ? ', ' + opts.excludeWithin : '');
  const labelOf = (el) => (el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const excludedTexts = new Set(((opts && opts.excludeLabels) || []).map((s) => String(s).replace(/\\s+/g, ' ').trim().toLowerCase()));
  const candidates = Array.from(document.querySelectorAll('button, [role="button"], ytcp-button, tp-yt-paper-button'))
    .filter((el) => !el.closest(exclude))
    .filter((el) => !excludedTexts.has(labelOf(el)));
  const clickable = (el) => !(el.disabled || el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled')) && isVisible(el);
  const hit = (el, label) => { el.click(); return { ok: true, label, text: labelOf(el), tag: el.tagName, href: el.getAttribute('href') || '' }; };
  let sawDisabled = false;
  // Pass 0: attribute selector — the most stable hook when the platform exposes one.
  if (opts && opts.attrSelector) {
    const attrEl = Array.from(document.querySelectorAll(opts.attrSelector)).find(isVisible);
    if (attrEl) {
      if (clickable(attrEl)) return hit(attrEl, opts.attrSelector);
      sawDisabled = true;
    }
  }
  // Pass 1: exact text match. Stops a substring label like "Post" from clicking
  // "Posts" — exact match requires the whole label to equal the control's text.
  for (const label of labels) {
    const needle = String(label).replace(/\\s+/g, ' ').trim().toLowerCase();
    for (const el of candidates) {
      if (labelOf(el) !== needle) continue;
      if (clickable(el)) return hit(el, label);
      if (isVisible(el)) sawDisabled = true;
    }
  }
  // Pass 2: substring fallback (legacy behavior) when no exact match was found.
  if (!(opts && opts.exactOnly)) {
    for (const label of labels) {
      const needle = String(label).toLowerCase();
      for (const el of candidates) {
        if (!labelOf(el).includes(needle)) continue;
        if (clickable(el)) return hit(el, label);
        if (isVisible(el)) sawDisabled = true;
      }
    }
  }
  if (sawDisabled) return { ok: false, found: true, disabled: true, message: 'button found but disabled: ' + labels.join(', ') };
  return { ok: false, message: 'button not found: ' + labels.join(', ') };
}
`;
}
