// TikTok Studio API publish — in-page fetch replay of the internal publish endpoints.
//
// Unlike the DOM path (calendar/timepicker/publish-button clicks), this drives the
// same internal JSON endpoints that tiktokstudio/upload's own frontend calls. Every
// request runs inside the logged-in page via page.evaluate, so the page SDK auto-signs
// it (X-Bogus / X-Gnarly / msToken) — we never compute a signature ourselves.
//
// Endpoint sequence (verified end-to-end 2026-07-03):
//   1. video bytes uploaded via CDP setFileInput (page SDK → TOS CDN)  — done by caller
//   2. capture vid from the TOS upload RESPONSE via CDP network capture — extractVidFromCapture()
//      (vid is NOT in the Redux store; the SDK clears it after upload — must sniff the wire)
//   3. POST /tiktok/web/project/post/v1/ {schedule_time,text,video_id} — projectPost()
//      (content/check/create is optional; publish succeeds without it and without cover_info)
//
// schedule_time is a Unix SECOND timestamp (0 / omitted => publish now), exactly like
// douyin's create_v2 `timing`. No wall-clock math, no picker.
//
// TOS upload response shape (from tos19-up-*.tiktokcdn-us.com/upload/v1/...):
//   {code:2000, data:{post_upload_resp:{results:[{vid:"v1202...", video_meta:{Width,Height,Duration,...}}]}}}

import { AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';

class ApiPublishRejectedError extends CommandExecutionError {}

const POST_API_PATH = '/tiktok/web/project/post/v1/';
const CONTENT_CHECK_PATH = '/tiktok/v1/creator/content/check/create';

// Common query params observed on the live requests. aid=1988 is the TikTok web app id.
const POST_QUERY = 'app_name=tiktok_web&channel=tiktok_web&device_platform=web&aid=1988';
const CHECK_QUERY = 'aid=1988';

// visibility mapping — matches douyin's public/friends/private → 0/1/2.
// NOTE: only visibility_type=0 (public) is captured/verified; 1/2 inferred, needs a live check.
const VISIBILITY_TYPE = { public: 0, friends: 1, private: 2 };

/**
 * Run a fetch() inside the logged-in page so the page SDK auto-signs it.
 * Returns the parsed JSON (page-context), or a sentinel object on transport error.
 * Mirrors douyin/_shared/browser-fetch.js but tuned for TikTok's status envelope.
 */
async function pageFetchJson(page, method, path, body, { write = false } = {}) {
    const js = `
    (async () => {
      try {
        const res = await fetch(${JSON.stringify(path)}, {
          method: ${JSON.stringify(method)},
          credentials: 'include',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          ${body !== undefined ? `body: JSON.stringify(${JSON.stringify(body)}),` : ''}
        });
        const text = await res.text();
        try { return { __http: res.status, __json: JSON.parse(text) }; }
        catch { return { __http: res.status, __text: text.slice(0, 500) }; }
      } catch (e) { return { __neterr: String(e && e.message || e) }; }
    })()
  `;
    let result;
    try {
        result = await page.evaluate(js);
    } catch (error) {
        throw new CommandExecutionError(`TikTok API request failed (${method} ${path}): ${error instanceof Error ? error.message : String(error)}`);
    }
    // unwrap Browser Bridge {session,data} envelope if present
    if (result && typeof result === 'object' && 'session' in result && 'data' in result) {
        result = result.data;
    }
    if (!result || typeof result !== 'object') {
        throw new CommandExecutionError(`TikTok API returned malformed payload (${method} ${path}): ${JSON.stringify(result)}`);
    }
    if (result.__neterr) {
        throw new CommandExecutionError(`TikTok API network error (${method} ${path}): ${result.__neterr}`);
    }
    if (result.__text !== undefined) {
        throw new CommandExecutionError(`TikTok API non-JSON response (${method} ${path}) HTTP ${result.__http}: ${result.__text}`);
    }
    const json = result.__json;
    const code = json?.status_code;
    if (code !== undefined && code !== 0) {
        const msg = json?.status_msg || 'unknown error';
        if (code === 401 || code === 403 || /login|cookie|auth|captcha|verify|forbidden|permission|登录|登陆|权限|验证/i.test(String(msg))) {
            throw new AuthRequiredError(DOMAIN_FOR_AUTH, `TikTok API auth/permission error ${code} (${method} ${path}): ${msg}`);
        }
        const ErrorType = write ? ApiPublishRejectedError : CommandExecutionError;
        throw new ErrorType(`TikTok API error ${code} (${method} ${path}): ${msg}`);
    }
    return json;
}

const DOMAIN_FOR_AUTH = 'www.tiktok.com';

// creation_id observed on live posts looks like a 21-char url-safe token (e.g.
// "wFdSoyO6UKyPz4wg8_Ndw"). Any unique url-safe string is accepted by the API.
const CREATION_ID_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
export function generateCreationId() {
    let s = '';
    for (let i = 0; i < 21; i += 1) s += CREATION_ID_CHARS[Math.floor(Math.random() * CREATION_ID_CHARS.length)];
    return s;
}

// URL substring identifying the TOS upload requests whose response carries the vid.
export const TOS_CAPTURE_PATTERN = 'tiktokcdn-us.com/upload/v1/';

// Page-side hook: wrap fetch + XMLHttpRequest so the TOS upload "finish" response (which
// carries post_upload_resp.results[0].vid) is stashed on window.__ttUploadVid the moment
// it returns. We do this in-page rather than via CDP Network capture because CDP's
// getResponseBody frequently fails on the TOS finish response ("No resource with given
// identifier") — the body is gone by the time loadingFinished fires. The page hook reads
// the body synchronously in the SDK's own response handler, so it never misses it.
// Idempotent; safe to install repeatedly.
function installVidHookScript() {
    return `
    (() => {
      try {
        if (window.__ttVidHookInstalled) return { already: true, installedAt: window.__ttVidHookInstalledAt || null };
        window.__ttUploadVid = window.__ttUploadVid || null;
        window.__ttUploadProgress = window.__ttUploadProgress || null;
        const newTelemetry = (attemptId) => ({
          attemptId,
          transport: null,
          installed: true,
          installedAt: window.__ttVidHookInstalledAt || Date.now(),
          loaded: 0,
          total: 0,
          firstProgressAt: null,
          lastProgressAt: null,
          maxProgressGapMs: 0,
          activeRequests: 0,
          completedRequests: 0,
          bytesPossiblyCompleteAt: null,
          xhr: { lastEvent: null, lastStatus: null, errorCount: 0, abortCount: 0, loadendCount: 0 },
          tos: { finishReceived: false, finishReceivedAt: null, videoIdReceived: false },
        });
        window.__ttCreateUploadTelemetry = newTelemetry;
        const telemetryFor = (attempt) => {
          if (window.__ttUploadAttempt !== attempt) return null;
          if (!window.__ttUploadTelemetry || window.__ttUploadTelemetry.attemptId !== attempt) {
            window.__ttUploadTelemetry = newTelemetry(attempt);
          }
          return window.__ttUploadTelemetry;
        };
        const beginRequest = (attempt, transport) => {
          const telemetry = telemetryFor(attempt);
          if (!telemetry) return;
          telemetry.transport = transport;
          telemetry.activeRequests += 1;
          telemetry.bytesPossiblyCompleteAt = null;
        };
        const markXhr = (attempt, event, status) => {
          const telemetry = telemetryFor(attempt);
          if (!telemetry) return;
          telemetry.xhr.lastEvent = event;
          const numericStatus = Number(status);
          telemetry.xhr.lastStatus = Number.isFinite(numericStatus) && numericStatus >= 0 && numericStatus <= 599 ? numericStatus : null;
          if (event === 'error') telemetry.xhr.errorCount += 1;
          if (event === 'abort') telemetry.xhr.abortCount += 1;
          if (event === 'loadend') telemetry.xhr.loadendCount += 1;
        };
        const completeRequest = (attempt, status) => {
          const telemetry = telemetryFor(attempt);
          if (!telemetry) return;
          telemetry.activeRequests = Math.max(0, telemetry.activeRequests - 1);
          telemetry.completedRequests += 1;
          markXhr(attempt, 'loadend', status);
          if (telemetry.activeRequests === 0 && telemetry.total > 0 && telemetry.loaded >= telemetry.total) {
            telemetry.bytesPossiblyCompleteAt = telemetry.bytesPossiblyCompleteAt || Date.now();
          }
        };
        const grab = (text, attempt) => {
          if (window.__ttUploadAttempt !== attempt) return;
          if (!text || text.indexOf('post_upload_resp') === -1) return;
          try {
            const j = JSON.parse(text);
            const finish = j && j.data && j.data.post_upload_resp;
            if (!finish) return;
            const telemetry = telemetryFor(attempt);
            if (telemetry) {
              telemetry.tos.finishReceived = true;
              telemetry.tos.finishReceivedAt = telemetry.tos.finishReceivedAt || Date.now();
            }
            const r = finish.results && finish.results[0];
            if (r && r.vid) {
              window.__ttUploadVid = { video_id: r.vid,
                width: (r.video_meta && r.video_meta.Width) || 0,
                height: (r.video_meta && r.video_meta.Height) || 0,
                duration: (r.video_meta && r.video_meta.Duration) || 0 };
              if (telemetry) {
                telemetry.tos.videoIdReceived = true;
              }
            }
          } catch (e) {}
        };
        const isTos = (u) => typeof u === 'string' && u.indexOf('/upload/v1/tos-') !== -1;
        // fetch
        const of = window.fetch;
          if (of) {
            window.fetch = function (...a) {
              const u = (a[0] && a[0].url) || String(a[0] || '');
              const attempt = window.__ttUploadAttempt;
              if (!isTos(u)) return of.apply(this, a);
              beginRequest(attempt, 'fetch');
              let status = null;
              return of.apply(this, a).then((res) => {
                status = res.status;
                try { res.clone().text().then((text) => grab(text, attempt)).catch(() => {}); } catch (e) {}
                return res;
              }).catch((error) => {
                markXhr(attempt, 'error', status);
                throw error;
              }).finally(() => completeRequest(attempt, status));
            };
        }
        // XMLHttpRequest (webmssdk uploader uses XHR)
        const OX = window.XMLHttpRequest;
        if (OX) {
          const oOpen = OX.prototype.open;
          const oSend = OX.prototype.send;
          OX.prototype.open = function (method, url) { this.__ttUrl = url; return oOpen.apply(this, arguments); };
          OX.prototype.send = function () {
            const attempt = window.__ttUploadAttempt;
            let requestLoaded = 0;
            let requestTotal = 0;
            let completed = false;
            const tos = isTos(this.__ttUrl);
            if (tos) beginRequest(attempt, 'xhr');
            if (tos && this.upload) {
              this.upload.addEventListener('progress', (event) => {
                if (window.__ttUploadAttempt !== attempt) return;
                const nextRequestLoaded = Math.max(0, Number(event.loaded) || 0);
                const delta = Math.max(0, nextRequestLoaded - requestLoaded);
                requestLoaded = Math.max(requestLoaded, nextRequestLoaded);
                if (delta === 0) return;
                const telemetry = telemetryFor(attempt);
                if (!telemetry) return;
                const now = Date.now();
                const nextRequestTotal = event.lengthComputable ? Math.max(0, Number(event.total) || 0) : requestTotal;
                const totalDelta = Math.max(0, nextRequestTotal - requestTotal);
                requestTotal = Math.max(requestTotal, nextRequestTotal);
                telemetry.loaded += delta;
                telemetry.total += totalDelta;
                if (telemetry.lastProgressAt !== null) {
                  telemetry.maxProgressGapMs = Math.max(telemetry.maxProgressGapMs, now - telemetry.lastProgressAt);
                }
                telemetry.firstProgressAt = telemetry.firstProgressAt || now;
                telemetry.lastProgressAt = now;
                telemetry.xhr.lastEvent = 'progress';
                window.__ttUploadProgress = {
                  loaded: telemetry.loaded,
                  total: telemetry.total,
                  updatedAt: now,
                };
              });
            }
            const finish = () => {
              if (completed || !tos) return;
              completed = true;
              completeRequest(attempt, this.status);
            };
            this.addEventListener('error', () => { if (tos) markXhr(attempt, 'error', this.status); });
            this.addEventListener('abort', () => { if (tos) markXhr(attempt, 'abort', this.status); });
            this.addEventListener('loadend', finish);
            this.addEventListener('load', function () {
              try { if (tos) grab(this.responseText, attempt); } catch (e) {}
            });
            try {
              return oSend.apply(this, arguments);
            } catch (error) {
              if (tos) {
                markXhr(attempt, 'error', this.status);
                finish();
              }
              throw error;
            }
          };
        }
        window.__ttVidHookInstalledAt = Date.now();
        window.__ttVidHookInstalled = true;
        return { installed: true, installedAt: window.__ttVidHookInstalledAt };
      } catch (e) { return { err: String(e && e.message || e) }; }
    })()
  `;
}

/** Install the page-side vid hook. Call BEFORE the upload is triggered. */
export async function installVidHook(page) {
    let r = await page.evaluate(installVidHookScript());
    if (r && typeof r === 'object' && 'session' in r && 'data' in r) r = r.data;
    return r;
}

function resetUploadCaptureScript(attemptId) {
    return `(() => {
      window.__ttUploadAttempt = ${JSON.stringify(attemptId)};
      window.__ttUploadVid = null;
      window.__ttUploadProgress = null;
      window.__ttUploadTelemetry = typeof window.__ttCreateUploadTelemetry === 'function'
        ? window.__ttCreateUploadTelemetry(window.__ttUploadAttempt)
        : {
          attemptId: window.__ttUploadAttempt,
          transport: null,
          installed: Boolean(window.__ttVidHookInstalled),
          installedAt: window.__ttVidHookInstalledAt || null,
          loaded: 0, total: 0, firstProgressAt: null, lastProgressAt: null, maxProgressGapMs: 0,
          activeRequests: 0, completedRequests: 0, bytesPossiblyCompleteAt: null,
          xhr: { lastEvent: null, lastStatus: null, errorCount: 0, abortCount: 0, loadendCount: 0 },
          tos: { finishReceived: false, finishReceivedAt: null, videoIdReceived: false },
        };
      return {
        attemptId: window.__ttUploadAttempt,
        hookInstalled: Boolean(window.__ttVidHookInstalled),
        installedAt: window.__ttVidHookInstalledAt || null,
      };
    })()`;
}

export async function resetUploadCapture(page, attemptId) {
    let result = await page.evaluate(resetUploadCaptureScript(attemptId));
    if (result && typeof result === 'object' && 'session' in result && 'data' in result) result = result.data;
    return result;
}

/** Read the vid captured by the page hook, or null. */
async function readCapturedVid(page) {
    const snapshot = await readUploadSnapshot(page);
    return snapshot.video;
}

export async function readUploadSnapshot(page) {
    let r = await page.evaluate(`({
      video: window.__ttUploadVid || null,
      progress: window.__ttUploadProgress || null,
      attemptId: window.__ttUploadAttempt || '',
      telemetry: window.__ttUploadTelemetry || null,
      hookInstalled: Boolean(window.__ttVidHookInstalled),
      targetHost: location.hostname || '',
      pageAlive: true,
    })`);
    if (r && typeof r === 'object' && 'session' in r && 'data' in r) r = r.data;
    if (r?.video_id) return { video: r, progress: null, attemptId: '', telemetry: null, hookInstalled: false, targetHost: '', pageAlive: true };
    return {
        video: r?.video?.video_id ? r.video : null,
        progress: r?.progress && Number.isFinite(Number(r.progress.loaded))
            ? { loaded: Number(r.progress.loaded), total: Number(r.progress.total) || 0, updatedAt: Number(r.progress.updatedAt) || 0 }
            : null,
        attemptId: typeof r?.attemptId === 'string' ? r.attemptId : '',
        telemetry: r?.telemetry && typeof r.telemetry === 'object' ? r.telemetry : null,
        hookInstalled: r?.hookInstalled === true,
        targetHost: typeof r?.targetHost === 'string' ? r.targetHost : '',
        pageAlive: r?.pageAlive === true,
    };
}

/** Build the TikTok-specific text_extra + markup_text from caption + hashtags.
 * TikTok shape differs from douyin: {tag_id,start,end,user_id,type,hashtag_name}
 * plus a markup_text where each tag is wrapped as <h id="N">#name</h>.
 */
function buildTextExtra(text) {
    const extra = [];
    let markup = '';
    let last = 0;
    let idx = 0;
    const re = /#([^\s#]+)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
        const start = m.index;
        const end = m.index + m[0].length;
        markup += text.slice(last, start);
        markup += `<h id="${idx}">${m[0]}</h>`;
        extra.push({
            tag_id: String(idx),
            start,
            end,
            user_id: '',
            type: 1,
            hashtag_name: m[1],
        });
        last = end;
        idx += 1;
    }
    markup += text.slice(last);
    return { text_extra: extra, markup_text: markup };
}

/**
 * Build the /tiktok/web/project/post/v1/ request body.
 * @param {object} p
 * @param {string} p.creationId
 * @param {string} p.videoId
 * @param {string} p.text        caption (with #hashtags inline)
 * @param {number} p.scheduleTime Unix seconds, or 0 for publish-now
 * @param {string} p.privacy     'public' | 'friends' | 'private'
 */
export function buildProjectPostBody({ creationId, videoId, text, scheduleTime = 0, privacy = 'public' }) {
    const { text_extra, markup_text } = buildTextExtra(text);
    const featureCommon = {
        geofencing_regions: [],
        playlist_name: '',
        playlist_id: '',
        tcm_params: '{"commerce_toggle_info":{}}',
        sound_exemption: 0,
        anchors: [],
        vedit_common_info: { draft: '', video_id: videoId },
        privacy_setting_info: {
            visibility_type: VISIBILITY_TYPE[privacy] ?? 0,
            allow_duet: 0,
            allow_stitch: 0,
            allow_comment: 1,
            allow_content_reuse: 0,
            allow_ai_remix: 2,
        },
        content_check_id: '',
    };
    if (scheduleTime && scheduleTime > 0) {
        featureCommon.schedule_time = scheduleTime;
    }
    return {
        post_common_info: {
            creation_id: creationId,
            enter_post_page_from: 2,
            post_type: 3,
        },
        feature_common_info_list: [featureCommon],
        single_post_req_list: [{
            batch_index: 0,
            video_id: videoId,
            is_long_video: 1,
            single_post_feature_info: {
                text,
                text_extra,
                markup_text,
                music_info: { origin_volume: '100' },
                // ⚠️ cover_info OMITTED: live sample carried a large coverProject JSON from
                // the cover-editor SDK. Whether the post succeeds without it is UNVERIFIED
                // and must be confirmed with one live publish. If required, populate a
                // minimal first-frame cover here.
            },
        }],
    };
}

/** Optional content safety pre-check. Returns check_id map (may be empty). */
export async function contentCheck(page, videoId) {
    const json = await pageFetchJson(page, 'POST', `${CONTENT_CHECK_PATH}?${CHECK_QUERY}`, { video_id: videoId, tasks: [0] });
    return json?.check_ids ?? {};
}

/**
 * POST the publish request. Returns { item_id, project_id }.
 */
export async function projectPost(page, body) {
    let json;
    try {
        json = await pageFetchJson(page, 'POST', `${POST_API_PATH}?${POST_QUERY}`, body, { write: true });
    } catch (error) {
        if (error instanceof ApiPublishRejectedError || error instanceof AuthRequiredError) {
            return { outcome: 'rejected', message: error.message };
        }
        return { outcome: 'unknown', message: error instanceof Error ? error.message : String(error) };
    }
    const resp = json?.single_post_resp_list?.[0];
    if (resp?.status_code !== undefined && resp.status_code !== 0) {
        return { outcome: 'rejected', message: `TikTok publish per-item error ${resp.status_code}: ${resp.status_msg || ''}` };
    }
    const itemId = resp?.item_id;
    if (!itemId) {
        return { outcome: 'unknown', message: `TikTok publish returned no item_id: ${JSON.stringify(json).slice(0, 400)}` };
    }
    return { outcome: 'succeeded', item_id: itemId, project_id: json?.project_id ?? '' };
}

/**
 * Poll the page-side vid hook until the TOS upload "finish" response is seen.
 * Requires installVidHook(page) to have been called BEFORE the upload was triggered.
 * Returns { video_id, width, height, duration }.
 */
export async function waitForVideoId(page, { timeoutMs = 180_000, deadlineAt = Date.now() + timeoutMs, pollMs = 1500 } = {}) {
    const deadline = deadlineAt;
    while (Date.now() < deadline) {
        const info = await readCapturedVid(page).catch(() => null);
        if (info && info.video_id) return info;
        await page.wait({ time: Math.min(pollMs, Math.max(0, deadline - Date.now())) / 1000 });
    }
    throw new CommandExecutionError('TikTok upload did not yield a video_id (no TOS finish response seen before timeout)');
}

export const __test__ = { buildTextExtra, VISIBILITY_TYPE, installVidHookScript, resetUploadCaptureScript };
