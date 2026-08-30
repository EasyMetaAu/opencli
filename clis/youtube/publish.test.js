import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError } from '@jackwener/opencli/errors';
import { publishCommand, __test__ } from './publish.js';

function tempVideo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-youtube-publish-'));
    const file = path.join(dir, 'video.mp4');
    fs.writeFileSync(file, 'fake video');
    return file;
}

function pageReturning(result) {
    return {
        async evaluate() { return result; },
        async evaluateWithArgs() { return result; },
        async wait() {},
    };
}

describe('youtube publish adapter', () => {
    it('registers a write publish command with structured columns', () => {
        const cmd = [...getRegistry().values()].find((c) => c.site === 'youtube' && c.name === 'publish');
        expect(cmd).toBeDefined();
        expect(cmd?.access).toBe('write');
        expect(cmd?.strategy).toBe('cookie');
        expect(cmd?.defaultWindowMode).toBe('foreground');
        expect(cmd?.columns).toContain('code');
        expect(cmd?.args.map((a) => a.name)).toEqual(expect.arrayContaining(['video', 'title', 'description', 'tags', 'cover', 'schedule', 'privacy']));
    });

    it('rejects invalid parameters before browser interaction', async () => {
        await expect(publishCommand.func({}, { video: '/no/such.mp4', title: 'x' })).rejects.toBeInstanceOf(ArgumentError);
        await expect(publishCommand.func({}, { video: tempVideo(), title: '' })).rejects.toBeInstanceOf(ArgumentError);
    });

    it('returns structured unsupported capability rows', async () => {
        const video = tempVideo();
        await expect(publishCommand.func({}, { video, title: 'x', schedule: '2026-01-01T00:00:00Z' })).resolves.toMatchObject([{ code: 'unsupported_capability', capability: 'schedule' }]);
        await expect(publishCommand.func({}, { video, title: 'x', cover: '/tmp/cover.png' })).resolves.toMatchObject([{ code: 'unsupported_capability', capability: 'cover' }]);
        await expect(publishCommand.func({}, { video, title: 'x', account: 'brand' })).resolves.toMatchObject([{ code: 'unsupported_capability', capability: 'account' }]);
    });

    it('restores a collapsed AdsPower window before upload', async () => {
        const page = {
            evaluate: vi.fn()
                .mockResolvedValueOnce({ width: 932, height: 50 })
                .mockResolvedValueOnce({ width: 1200, height: 780 }),
            getActivePage: () => 'youtube-target',
            cdp: vi.fn()
                .mockResolvedValueOnce({ windowId: 7, bounds: { windowState: 'minimized' } })
                .mockResolvedValue({}),
            wait: vi.fn(),
        };

        await expect(__test__.ensureUsableYouTubeViewport(page)).resolves.toEqual({ width: 1200, height: 780 });
        expect(page.cdp.mock.calls).toEqual([
            ['Browser.getWindowForTarget', { targetId: 'youtube-target' }],
            ['Browser.setWindowBounds', { windowId: 7, bounds: { windowState: 'normal' } }],
            ['Browser.setWindowBounds', { windowId: 7, bounds: { width: 1280, height: 900 } }],
        ]);
    });

    it('rejects a viewport that cannot be restored before any upload can start', async () => {
        await expect(__test__.ensureUsableYouTubeViewport(pageReturning({ width: 1, height: 1 })))
            .rejects.toMatchObject({
                code: 'browser_unsupported',
                details: {
                    publishFailureDiagnostics: {
                        phase: 'preparing',
                        reasonCode: 'browser_viewport_too_small',
                        publicWriteStarted: false,
                    },
                },
            });

        const source = publishCommand.func.toString();
        expect(source.indexOf('await ensureUsableYouTubeViewport')).toBeGreaterThanOrEqual(0);
        expect(source.indexOf('await ensureUsableYouTubeViewport')).toBeLessThan(source.indexOf('protectWindowFromClose'));
    });

    it('defaults to selecting the not-made-for-kids radio once it mounts (even at rect 0×0)', async () => {
        // Flow: presence-probe → (present) → click pass → verify pass. The radio
        // mounts on the first probe; the name-anchored click no longer needs the
        // element to be laid out.
        const evaluateWithArgsResults = [
            true, // presence probe: nameSelector found in DOM
            { ok: true, via: 'attr', sel: '[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]', targetSelector: 'ytcp-uploads-dialog [name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]' }, // locate pass
            { ok: true, via: 'attr', sel: '[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]' }, // verify pass
        ];
        const args = [];
        const page = {
            async evaluate() { return { ok: false }; },
            async evaluateWithArgs(_script, values) { args.push(values); return evaluateWithArgsResults.shift(); },
            async click() {},
            async wait() {},
        };
        await expect(__test__.chooseNotMadeForKids(page)).resolves.toMatchObject({ ok: true, via: 'attr' });
        expect(args[0]).toEqual({ nameSelectors: ['[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]'] });
        expect(args[1]).toMatchObject({ nameSelectors: ['[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]'] });
    });

    it('still requires privacy radio selection after optional audience skip', async () => {
        await expect(__test__.clickAndVerifyYouTubeRadio(
            pageReturning({ ok: false, message: 'privacy radio was not found' }),
            { nameSelectors: ['[name="PUBLIC"]'], labels: ['Public'], settingName: 'privacy', required: true },
        )).rejects.toMatchObject({ code: 'platform_error' });
    });

    it('routes a named radio through page.click so offscreen controls are scrolled before native click', async () => {
        // First evaluateWithArgs = locate pass; second = verify pass.
        const results = [
            { ok: true, via: 'attr', sel: '[name="PUBLIC"]', targetSelector: 'ytcp-uploads-dialog [name="PUBLIC"] #radioContainer' },
            { ok: true, via: 'attr', sel: '[name="PUBLIC"]' },
        ];
        const clicks = [];
        const page = {
            async evaluate() { return { ok: false }; },
            async evaluateWithArgs() { return results.shift(); },
            async click(selector) { clicks.push(selector); },
            async nativeClick() { throw new Error('radio helper must not bypass page.click'); },
            async wait() {},
        };
        await expect(__test__.clickAndVerifyYouTubeRadio(
            page,
            { nameSelectors: ['[name="PUBLIC"]'], labels: ['Public'], settingName: 'privacy', required: true },
        )).resolves.toMatchObject({ ok: true, via: 'attr' });
        expect(clicks).toEqual(['ytcp-uploads-dialog [name="PUBLIC"] #radioContainer']);
    });

    it('does not treat checked="false" attribute presence as a confirmed radio selection', async () => {
        const scripts = [];
        const results = [
            { ok: true, via: 'attr', sel: '[name="UNLISTED"]', targetSelector: 'ytcp-uploads-dialog [name="UNLISTED"] #radioContainer', clickX: 50, clickY: 60 },
            { ok: false, message: 'privacy radio selection could not be confirmed after click' },
        ];
        const page = {
            async evaluateWithArgs(script) { scripts.push(script); return results.shift(); },
            async click() {},
            async nativeClick() {},
            async wait() {},
        };

        await expect(__test__.clickAndVerifyYouTubeRadio(
            page,
            { nameSelectors: ['[name="UNLISTED"]'], labels: ['Unlisted'], settingName: 'privacy', required: true },
        )).rejects.toMatchObject({ code: 'platform_error' });
        expect(scripts.join('\n')).not.toContain("hasAttribute?.('checked')");
        expect(scripts.join('\n')).not.toContain("hasAttribute('checked')");
        expect(scripts.join('\n')).toContain("checkedAttr === 'true'");
    });

    it('continues the YouTube identity confirmation through the existing page click path', async () => {
        const clicks = [];
        const waits = [];
        const page = {
            async click(selector) { clicks.push(selector); },
            async wait(values) { waits.push(values); },
            async cdp() { return { targetInfos: [] }; },
            async evaluate() { return { confirmationPresent: false, googleAccountsPage: false }; },
        };

        await expect(__test__.continueIdentityVerification(page)).resolves.toBeUndefined();
        expect(clicks).toEqual(['ytcp-auth-confirmation-dialog #confirm-button button']);
        expect(waits).toEqual([{ time: 1 }, { time: 3 }]);
    });

    it('reports a manual identity-verification gate instead of a processing timeout', async () => {
        const page = {
            async click() {},
            async wait() {},
            async cdp() {
                return { targetInfos: [{ type: 'page', url: 'https://accounts.google.com/v3/signin/challenge/pwd' }] };
            },
            async evaluate() { return { confirmationPresent: false, googleAccountsPage: false }; },
        };

        await expect(__test__.continueIdentityVerification(page, { waitMs: 0 })).rejects.toMatchObject({
            code: 'platform_error',
            details: {
                publishFailureDiagnostics: {
                    phase: 'confirmation',
                    reasonCode: 'identity_verification_required',
                    publicWriteStarted: false,
                },
            },
        });
    });

    it('waits for the Google verification target to clear before continuing', async () => {
        let cdpCalls = 0;
        let evaluateCalls = 0;
        const waits = [];
        const page = {
            async click() {},
            async wait(values) { waits.push(values); },
            async cdp() {
                cdpCalls += 1;
                if (cdpCalls === 2) {
                    return { targetInfos: [{ targetId: 'google-verification', type: 'page', url: 'https://accounts.google.com/v3/signin/challenge/pwd' }] };
                }
                return { targetInfos: [] };
            },
            async evaluate() {
                evaluateCalls += 1;
                return evaluateCalls === 1
                    ? { confirmationPresent: true, googleAccountsPage: false }
                    : { confirmationPresent: false, googleAccountsPage: false };
            },
        };

        await expect(__test__.continueIdentityVerification(page, { waitMs: 10_000, pollMs: 1 })).resolves.toBeUndefined();
        expect(cdpCalls).toBe(3);
        expect(evaluateCalls).toBe(2);
        expect(waits).toEqual([{ time: 1 }, { time: 3 }, { time: 0.1 }]);
    });

    it('handles the identity confirmation before applying the processing stall timer', async () => {
        const steps = [
            { present: true, step: 'REVIEW', identityVerificationPresent: true, privacyReady: false, privacyPresent: true },
            { present: true, step: 'REVIEW', identityVerificationPresent: false, privacyReady: true, privacyPresent: true },
        ];
        const clicks = [];
        let index = 0;
        const page = {
            async evaluate(script) {
                if (/workflow-step/.test(script)) return steps[Math.min(index++, steps.length - 1)];
                return { confirmationPresent: false, googleAccountsPage: false };
            },
            async click(selector) { clicks.push(selector); },
            async cdp() { return { targetInfos: [] }; },
            async wait() {},
        };

        await expect(__test__.advanceToPrivacyStep(page, { budgetMs: 1_000 }))
            .resolves.toMatchObject({ privacyReady: true });
        expect(clicks).toEqual(['ytcp-auth-confirmation-dialog #confirm-button button']);
    });

    it('waits for a real privacy-radio box before selecting, then waits for Done to enable', async () => {
        const steps = [
            { present: true, step: 'REVIEW', privacyPresent: true, privacyReady: false, doneFound: true, doneDisabled: true, uploadComplete: false, processingComplete: false, checksComplete: false },
            { present: true, step: 'REVIEW', privacyPresent: true, privacyReady: true, doneFound: true, doneDisabled: true, uploadComplete: true, processingComplete: true, checksComplete: true },
            { present: true, step: 'REVIEW', privacyPresent: true, privacyReady: true, doneFound: true, doneDisabled: false, uploadComplete: true, processingComplete: true, checksComplete: true, selectedPrivacy: 'unlisted' },
        ];
        const radioResults = [
            { ok: true, via: 'attr', sel: '[name="UNLISTED"]', targetSelector: 'ytcp-uploads-dialog [name="UNLISTED"] #radioContainer', clickX: 50, clickY: 60 },
            { ok: true, via: 'attr', sel: '[name="UNLISTED"]' },
        ];
        let probes = 0;
        const page = {
            async evaluate(script) {
                if (/workflow-step/.test(script)) return steps[Math.min(probes++, steps.length - 1)];
                return { ok: false, reason: 'disabled' };
            },
            async evaluateWithArgs() { return radioResults.shift(); },
            async click() {},
            async nativeClick() {},
            async wait() {},
        };
        const privacyRadio = { nameSelectors: ['[name="UNLISTED"]'], labels: ['Unlisted'], settingName: 'privacy', expectedPrivacy: 'unlisted' };

        await expect(__test__.advanceToPrivacyStep(page, { budgetMs: 1_000, privacyRadio }))
            .resolves.toMatchObject({ privacySelected: true, doneDisabled: false });
        expect(probes).toBe(3);
        expect(radioResults).toHaveLength(0);
    });

    it('pages until the privacy radios appear (on the REVIEW step), waiting out processing', async () => {
        // The privacy radios live on the REVIEW step — there is no separate
        // VISIBILITY step. Page on privacyReady, tolerating the disabled-Continue
        // processing window on REVIEW. Sequence readWorkflowStep() will observe:
        const steps = [
            { present: true, step: 'DETAILS', privacyReady: false },
            { present: true, step: 'VIDEO_ELEMENTS', privacyReady: false },
            { present: true, step: 'CHECKS', privacyReady: false },
            { present: true, step: 'REVIEW', privacyReady: false }, // still processing
            { present: true, step: 'REVIEW', privacyReady: false }, // still processing
            { present: true, step: 'REVIEW', privacyReady: true },  // radios now on screen
        ];
        let i = 0;
        const clickCalls = [];
        const page = {
            // Both readWorkflowStep and the next-button click go through evaluate();
            // distinguish by script content. The probe reads workflow-step and
            // advances the sequence; the click just reports success.
            async evaluate(script) {
                if (/workflow-step/.test(script)) { const s = steps[Math.min(i, steps.length - 1)]; i += 1; return s; }
                clickCalls.push(script);
                return { ok: true };
            },
            async wait() {},
        };
        const result = await __test__.advanceToPrivacyStep(page);
        expect(result).toMatchObject({ privacyReady: true });
        expect(clickCalls.length).toBeGreaterThanOrEqual(3);
    });

    it('derives the privacy-step budget from --timeout, with an env override and a floor', () => {
        const saved = process.env.OPENCLI_YOUTUBE_NEXT_TIMEOUT_MS;
        delete process.env.OPENCLI_YOUTUBE_NEXT_TIMEOUT_MS;
        try {
            // No --timeout to work from: fall back to the historical default.
            expect(__test__.computeNextBudgetMs({})).toBe(240_000);
            // The regression this fixes: --timeout 840 must actually extend the
            // inner wait instead of being ignored in favor of a 240s constant.
            expect(__test__.computeNextBudgetMs({ timeoutSec: 840, elapsedMs: 60_000 })).toBe(620_000);
            // Tiny --timeout cannot shrink the wait below one processing cycle.
            expect(__test__.computeNextBudgetMs({ timeoutSec: 10 })).toBe(60_000);
            // Explicit env override wins over the --timeout-derived value...
            process.env.OPENCLI_YOUTUBE_NEXT_TIMEOUT_MS = '500000';
            expect(__test__.computeNextBudgetMs({ timeoutSec: 840 })).toBe(500_000);
            // ...but is still floored.
            process.env.OPENCLI_YOUTUBE_NEXT_TIMEOUT_MS = '1000';
            expect(__test__.computeNextBudgetMs({ timeoutSec: 840 })).toBe(60_000);
        } finally {
            if (saved === undefined) delete process.env.OPENCLI_YOUTUBE_NEXT_TIMEOUT_MS;
            else process.env.OPENCLI_YOUTUBE_NEXT_TIMEOUT_MS = saved;
        }
    });

    it('fails fast when the dialog never reaches REVIEW, without burning the full budget', async () => {
        // Stuck on DETAILS (e.g. an unanswered made-for-kids radio keeps
        // #next-button disabled). Waiting out a large budget just delays the
        // same failure, so the reach-REVIEW gate must fire first.
        const page = {
            async evaluate(script) {
                if (/workflow-step/.test(script)) return { present: true, step: 'DETAILS', privacyReady: false, privacyPresent: false, nextFound: true, nextDisabled: true };
                return { ok: false, reason: 'disabled' };
            },
            async wait() {},
            async screenshot() {},
        };
        const startedAt = Date.now();
        await expect(__test__.advanceToPrivacyStep(page, { budgetMs: 600_000, reachReviewMs: 40 }))
            .rejects.toMatchObject({ code: 'platform_error', message: expect.stringContaining('never reached the REVIEW step') });
        // Bounded by reachReviewMs, nowhere near budgetMs.
        expect(Date.now() - startedAt).toBeLessThan(10_000);
    });

    it('fails immediately when YouTube reports an upload-dialog platform error', async () => {
        let waits = 0;
        let clicks = 0;
        const page = {
            async evaluate(script) {
                if (/workflow-step/.test(script)) return {
                    present: true,
                    step: 'REVIEW',
                    uploadDialogError: true,
                    progressPct: 0,
                    uploadComplete: true,
                    processingComplete: true,
                    checksComplete: false,
                };
                clicks += 1;
                return { ok: true };
            },
            async wait() { waits += 1; },
        };

        await expect(__test__.advanceToPrivacyStep(page, { budgetMs: 600_000 })).rejects.toMatchObject({
            code: 'platform_error',
            message: 'YouTube upload dialog reported a platform processing error',
            details: {
                publishFailureDiagnostics: {
                    schemaVersion: 1,
                    phase: 'checks',
                    reasonCode: 'checks_platform_error',
                    publicWriteStarted: false,
                    observations: {
                        workflowStep: 'REVIEW',
                        progressPct: 0,
                        dialogPresent: true,
                        uploadComplete: true,
                        processingComplete: true,
                        checksComplete: false,
                    },
                },
            },
        });
        expect(waits).toBe(0);
        expect(clicks).toBe(0);
    });

    it('ignores dashboard error copy leaked by Shady DOM but detects a visible upload-scoped error', async () => {
        let injected = '';
        await __test__.readWorkflowStep({
            async evaluate(script) { injected = String(script); return { present: false }; },
        });

        const dom = new JSDOM(`<!doctype html><body>
            <ytcp-uploads-dialog workflow-step="DETAILS">
                <button id="next-button"></button>
                <button id="done-button" disabled></button>
                <div role="progressbar" aria-valuenow="0"></div>
            </ytcp-uploads-dialog>
            <ytcp-error-section><p id="error-message">糟糕，出了点问题。</p></ytcp-error-section>
        </body>`, { runScripts: 'outside-only' });
        const dlg = dom.window.document.querySelector('ytcp-uploads-dialog');
        Object.defineProperty(dlg, 'textContent', {
            configurable: true,
            get: () => '糟糕，出了点问题。 处理完成',
        });

        try {
            const dashboardOnly = dom.window.eval(injected);
            expect(dashboardOnly).toMatchObject({
                uploadDialogError: false,
                progressPct: 0,
                uploadComplete: false,
                processingComplete: false,
            });

            const scoped = dom.window.document.createElement('ytcp-error-section');
            const message = dom.window.document.createElement('p');
            message.id = 'error-message';
            message.textContent = 'Processing failed. Try again later.';
            message.getBoundingClientRect = () => ({ width: 320, height: 40 });
            scoped.append(message);
            dlg.append(scoped);
            expect(dom.window.eval(injected)).toMatchObject({ uploadDialogError: true });
        } finally {
            dom.window.close();
        }

        expect(injected).toContain('document.createTreeWalker');
        expect(injected).not.toContain('dlg.textContent');
    });

    it('uses a rendered privacy-radio child and does not treat future processing copy as complete', async () => {
        let injected = '';
        await __test__.readWorkflowStep({
            async evaluate(script) { injected = String(script); return { present: false }; },
        });

        const dom = new JSDOM(`<!doctype html><body>
            <ytcp-uploads-dialog workflow-step="REVIEW">
                <button id="next-button" disabled></button>
                <button id="done-button" disabled></button>
                <tp-yt-paper-radio-button name="PUBLIC" role="radio" aria-checked="false">
                    <div id="radioContainer"></div><div id="radioLabel">公开</div>
                </tp-yt-paper-radio-button>
                <ytcp-video-info>上传完毕 即将开始处理 正在创建链接…</ytcp-video-info>
                <ytcp-video-checks>将在标清版本处理完毕后开始多项检查</ytcp-video-checks>
            </ytcp-uploads-dialog>
        </body>`, { runScripts: 'outside-only' });
        const radio = dom.window.document.querySelector('[name="PUBLIC"]');
        const container = radio.querySelector('#radioContainer');
        radio.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 });
        container.getBoundingClientRect = () => ({ left: 100, top: 60, width: 20, height: 20 });

        try {
            expect(dom.window.eval(injected)).toMatchObject({
                privacyPresent: true,
                privacyReady: true,
                candidateLinkCount: 0,
                uploadComplete: true,
                processingPending: true,
                processingComplete: false,
                checksComplete: false,
            });
        } finally {
            dom.window.close();
        }
    });

    it('fails before the full timeout when upload finished but processing never starts', async () => {
        const page = {
            async evaluate(script) {
                if (/workflow-step/.test(script)) return {
                    present: true,
                    step: 'REVIEW',
                    progressPct: 0,
                    candidateLinkCount: 0,
                    privacyPresent: true,
                    privacyReady: false,
                    uploadComplete: true,
                    processingPending: true,
                    processingComplete: false,
                    checksComplete: false,
                    doneFound: true,
                    doneDisabled: true,
                };
                return { ok: false, reason: 'disabled' };
            },
            async wait() {},
        };

        await expect(__test__.advanceToPrivacyStep(page, {
            budgetMs: 600_000,
            processingStartStallMs: 0,
        })).rejects.toMatchObject({
            code: 'platform_error',
            details: {
                publishFailureDiagnostics: {
                    phase: 'checks',
                    reasonCode: 'processing_not_started',
                    publicWriteStarted: false,
                    observations: {
                        candidateLinkCount: 0,
                        uploadComplete: true,
                        processingComplete: false,
                        checksComplete: false,
                    },
                },
            },
        });
    });

    it('emits versioned workflow progress heartbeats without page text', async () => {
        const writes = [];
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
            writes.push(String(chunk));
            return true;
        });
        const steps = [
            { present: true, step: 'DETAILS', privacyReady: false, privacyPresent: false, progressPct: 0 },
            { present: true, step: 'REVIEW', privacyReady: true, privacyPresent: true, progressPct: 42 },
        ];
        let index = 0;
        const page = {
            async evaluate(script) {
                if (/workflow-step/.test(script)) return steps[Math.min(index++, steps.length - 1)];
                return { ok: true };
            },
            async wait() {},
        };

        try {
            await __test__.advanceToPrivacyStep(page, { budgetMs: 1_000 });
        } finally {
            stderr.mockRestore();
        }

        const frames = writes
            .filter((line) => line.startsWith('OPENCLI_PUBLISH_PROGRESS_V1 '))
            .map((line) => JSON.parse(line.slice('OPENCLI_PUBLISH_PROGRESS_V1 '.length)));
        expect(frames).toEqual([
            { schemaVersion: 1, workflowStep: 'DETAILS', elapsedMs: expect.any(Number), progressPct: 0 },
            { schemaVersion: 1, workflowStep: 'REVIEW', elapsedMs: expect.any(Number), progressPct: 42 },
        ]);
        expect(writes.join('')).not.toContain('progressText');
    });

    it('switches to the full budget once REVIEW is reached and waits out processing', async () => {
        // Reaching REVIEW means the remaining wait is YouTube-side processing,
        // so the tight reach-REVIEW gate must no longer apply.
        const steps = [
            { present: true, step: 'DETAILS', privacyReady: false, privacyPresent: false },
            { present: true, step: 'REVIEW', privacyReady: false, privacyPresent: false },
            { present: true, step: 'REVIEW', privacyReady: false, privacyPresent: true },
            { present: true, step: 'REVIEW', privacyReady: false, privacyPresent: true },
            { present: true, step: 'REVIEW', privacyReady: false, privacyPresent: true },
            { present: true, step: 'REVIEW', privacyReady: true, privacyPresent: true },
        ];
        let i = 0;
        const page = {
            async evaluate(script) {
                if (/workflow-step/.test(script)) { const s = steps[Math.min(i, steps.length - 1)]; i += 1; return s; }
                return { ok: true };
            },
            // Burn real time per tick so the reach-REVIEW gate would actually
            // expire mid-sequence; without the budget switch this run dies.
            async wait() { await new Promise((r) => setTimeout(r, 12)); },
            async screenshot() {},
        };
        // reachReviewMs expires around the 3rd tick: only the post-REVIEW budget
        // switch keeps this alive to the end of the sequence.
        await expect(__test__.advanceToPrivacyStep(page, { budgetMs: 600_000, reachReviewMs: 30 }))
            .resolves.toMatchObject({ privacyReady: true });
    });

    it('reports the full probe state on timeout for the trace failure screenshot', async () => {
        const page = {
            async evaluate(script) {
                if (/workflow-step/.test(script)) return { present: true, step: 'REVIEW', privacyReady: false, privacyPresent: true, nextFound: true, nextDisabled: true, progressPct: 42 };
                return { ok: false, reason: 'disabled' };
            },
            async wait() {},
        };
        await expect(__test__.advanceToPrivacyStep(page, { budgetMs: 40 })).rejects.toMatchObject({
            code: 'platform_error',
            message: expect.stringContaining('last state:'),
            details: {
                publishFailureDiagnostics: {
                    schemaVersion: 1,
                    phase: 'checks',
                    reasonCode: 'checks_timeout',
                    publicWriteStarted: false,
                },
            },
        });
    });

    it('still reports the timeout when the debug screenshot itself fails', async () => {
        const page = {
            async evaluate(script) {
                if (/workflow-step/.test(script)) return { present: true, step: 'REVIEW', privacyReady: false, privacyPresent: false };
                return { ok: false, reason: 'disabled' };
            },
            async wait() {},
            async screenshot() { throw new Error('CDP screenshot failed'); },
        };
        // Having reached REVIEW, the hint must name the lever that actually
        // works — raising --timeout, which the old code ignored entirely.
        await expect(__test__.advanceToPrivacyStep(page, { budgetMs: 40 }))
            .rejects.toMatchObject({ code: 'platform_error', message: expect.stringContaining('raise --timeout') });
    });

    it('never accepts a rect-0 privacy radio even when a synthetic read-back would confirm it', async () => {
        let radioCalls = 0;
        const page = {
            async evaluate(script) {
                if (/workflow-step/.test(script)) return { present: true, step: 'REVIEW', privacyReady: false, privacyPresent: true };
                return { ok: false, reason: 'disabled' };
            },
            async evaluateWithArgs() { radioCalls += 1; return { ok: true, via: 'attr', sel: '[name="PUBLIC"]' }; },
            async click() {},
            async wait() {},
            async screenshot() {},
        };
        const privacyRadio = { nameSelectors: ['[name="PUBLIC"]'], labels: ['Public'], settingName: 'privacy' };

        await expect(__test__.advanceToPrivacyStep(page, { budgetMs: 40, privacyRadio }))
            .rejects.toMatchObject({ code: 'platform_error', message: expect.stringContaining('did not appear') });
        expect(radioCalls).toBe(0);
    });

    it('returns from the YouTube still-checking warning without choosing Publish anyway', async () => {
        let calls = 0;
        const page = {
            async evaluate(script) {
                calls += 1;
                expect(script).toContain('still checking your content');
                expect(script).toContain('返回');
                expect(script).not.toContain('仍然发布');
                return { warning: true, returned: true };
            },
            async wait() {},
        };

        await expect(__test__.returnFromStillCheckingWarning(page)).resolves.toEqual({ warning: true, returned: true });
        expect(calls).toBe(1);
    });

    it('does not publish while upload is only 67% complete', async () => {
        let doneClicks = 0;
        const page = {
            async evaluate(script) {
                if (/const dialogs =/.test(script)) return { warning: false, returned: false };
                if (/workflow-step/.test(script)) return {
                    present: true,
                    step: 'REVIEW',
                    privacyReady: true,
                    selectedPrivacy: 'public',
                    uploadComplete: false,
                    processingComplete: false,
                    checksComplete: false,
                    doneFound: true,
                    doneDisabled: false,
                    progressPct: 67,
                };
                if (/#done-button/.test(script)) doneClicks += 1;
                return { ok: true };
            },
            async wait() {},
        };

        await expect(__test__.clickPublish(page, 'public', { budgetMs: 20, warningChecks: 0 }))
            .rejects.toMatchObject({ code: 'platform_error', message: expect.stringContaining('not clickable') });
        expect(doneClicks).toBe(0);
    });

    it('does not publish while checks are still running', async () => {
        let doneClicks = 0;
        const page = {
            async evaluate(script) {
                if (/const dialogs =/.test(script)) return { warning: false, returned: false };
                if (/workflow-step/.test(script)) return {
                    present: true,
                    step: 'REVIEW',
                    privacyReady: true,
                    selectedPrivacy: 'public',
                    uploadComplete: true,
                    processingComplete: true,
                    checksComplete: false,
                    doneFound: true,
                    doneDisabled: false,
                };
                if (/#done-button/.test(script)) doneClicks += 1;
                return { ok: true };
            },
            async wait() {},
        };

        await expect(__test__.clickPublish(page, 'public', { budgetMs: 20, warningChecks: 0 }))
            .rejects.toMatchObject({ code: 'platform_error' });
        expect(doneClicks).toBe(0);
    });

    it('clicks publish once only after upload, processing, checks, and privacy are ready', async () => {
        let doneClicks = 0;
        const page = {
            async evaluate(script) {
                if (/const dialogs =/.test(script)) return { warning: false, returned: false };
                if (/workflow-step/.test(script)) return {
                    present: true,
                    step: 'REVIEW',
                    privacyReady: true,
                    selectedPrivacy: 'public',
                    uploadComplete: true,
                    processingComplete: true,
                    checksComplete: true,
                    doneFound: true,
                    doneDisabled: false,
                };
                if (/#done-button/.test(script)) doneClicks += 1;
                return { ok: true };
            },
            async wait() {},
        };

        await expect(__test__.clickPublish(page, 'public', { budgetMs: 100, warningChecks: 0 })).resolves.toBeUndefined();
        expect(doneClicks).toBe(1);
    });

    it('clicks Back on an unexpected warning, waits, then retries the final click', async () => {
        const warnings = [
            { warning: false, returned: false }, // pre-click
            { warning: true, returned: true },   // warning after first click
            { warning: false, returned: false }, // next loop
            { warning: false, returned: false }, // after second click
        ];
        let doneClicks = 0;
        const page = {
            async evaluate(script) {
                if (/const dialogs =/.test(script)) return warnings.shift() || { warning: false, returned: false };
                if (/workflow-step/.test(script)) return {
                    present: true,
                    selectedPrivacy: 'public',
                    uploadComplete: true,
                    processingComplete: true,
                    checksComplete: true,
                    doneFound: true,
                    doneDisabled: false,
                };
                if (/#done-button/.test(script)) doneClicks += 1;
                return { ok: true };
            },
            async wait() {},
        };

        await expect(__test__.clickPublish(page, 'public', { budgetMs: 100, warningChecks: 1 })).resolves.toBeUndefined();
        expect(doneClicks).toBe(2);
    });

    it('maps auth and platform failures from publish polling to stable codes', async () => {
        await expect(__test__.waitForYouTubePublishResult(pageReturning({ text: 'session expired', anchors: [] }), 'public')).rejects.toBeInstanceOf(AuthRequiredError);
        await expect(__test__.waitForYouTubePublishResult(pageReturning({ text: 'publish failed', anchors: [] }), 'public')).rejects.toMatchObject({ code: 'platform_error' });
    });

    it('requires a current-attempt URL instead of a generic save message or historical video', () => {
        const historicalId = 'T_VjY0g0jKs';
        const historicalUrl = `https://www.youtube.com/watch?v=${historicalId}`;
        const currentId = 'abcdefghijk';

        expect(__test__.classifyYouTubePublishState({ text: 'Upload complete. Processing will begin shortly.', privacy: 'public' })).toMatchObject({ pending: true });
        expect(__test__.classifyYouTubePublishState({ text: 'Changes saved', pageText: 'Changes saved', anchors: [historicalUrl], dialogPresent: false, expectedVideoId: currentId, privacy: 'unlisted' })).toBeNull();
        expect(__test__.classifyYouTubePublishState({ text: 'Video published Private', privacy: 'public' })).toMatchObject({ error: 'platform' });
        expect(__test__.classifyYouTubePublishState({ text: 'Video published Unlisted', expectedVideoId: currentId, privacy: 'unlisted' })).toMatchObject({ ok: true, url: 'https://youtu.be/abcdefghijk' });
        expect(__test__.classifyYouTubePublishState({ text: '已保存为私享视频 公开范围 不公开列出 公开 版权', expectedVideoId: currentId, privacy: 'unlisted' })).toMatchObject({ error: 'platform', message: expect.stringContaining('unexpected visibility') });
        expect(__test__.classifyYouTubePublishState({ text: '已保存为不公开列出视频 公开范围 私享 公开 版权', expectedVideoId: currentId, privacy: 'unlisted' })).toMatchObject({ ok: true, url: 'https://youtu.be/abcdefghijk' });
        expect(__test__.classifyYouTubePublishState({ text: '已保存为私享视频 视频发布时间 发布于 2026年8月12日', anchors: [`https://youtube.com/shorts/${currentId}?feature=share`], expectedVideoId: currentId, privacy: 'public', selectedPrivacy: 'public' })).toMatchObject({ ok: true, url: 'https://youtu.be/abcdefghijk' });
        expect(__test__.classifyYouTubePublishState({ text: '已保存为私享视频 视频发布时间 发布于 2026年8月12日', anchors: [`https://youtube.com/shorts/${currentId}?feature=share`], expectedVideoId: currentId, privacy: 'public', selectedPrivacy: 'private' })).toMatchObject({ error: 'platform' });
        expect(__test__.classifyYouTubePublishState({ text: '已保存为私享视频 视频发布时间 发布于 2026年8月12日', anchors: [historicalUrl], expectedVideoId: currentId, privacy: 'public', selectedPrivacy: 'public' })).toMatchObject({ error: 'platform' });
        expect(__test__.classifyYouTubePublishState({ pageText: 'Changes saved', anchors: [historicalUrl, 'https://youtu.be/abcdefghijk'], dialogPresent: false, expectedVideoId: currentId, privacy: 'unlisted' })).toMatchObject({ ok: true, url: 'https://youtu.be/abcdefghijk' });
        expect(__test__.classifyYouTubePublishState({ pageText: 'Channel content', anchors: ['https://studio.youtube.com/video/abcdefghijk/edit'], dialogPresent: false, expectedVideoId: currentId, privacy: 'unlisted' })).toMatchObject({ ok: true, url: 'https://youtu.be/abcdefghijk' });
    });

    it('binds the publish receipt to the current upload dialog video ID', async () => {
        let evaluated = '';
        const page = {
            async evaluateWithArgs(script, args) {
                evaluated = script;
                return {
                    text: 'Video published Unlisted',
                    pageText: 'Changes saved',
                    anchors: [
                        'https://www.youtube.com/watch?v=T_VjY0g0jKs',
                        'https://youtu.be/abcdefghijk',
                    ],
                    dialogPresent: false,
                    expectedVideoId: args.expectedVideoId,
                    privacy: args.privacy,
                };
            },
            async wait() {},
        };

        await expect(__test__.waitForYouTubePublishResult(page, 'unlisted', 'abcdefghijk'))
            .resolves.toMatchObject({ ok: true, url: 'https://youtu.be/abcdefghijk' });
        expect(evaluated).toContain("document.querySelector('ytcp-uploads-dialog')");
        expect(evaluated).toContain('const root = dlg || document');
        expect(evaluated).toContain('publicationReceipt');
        expect(evaluated).toContain('selectedPrivacy');
    });

    it('captures the current upload ID after reaching review and before the public click', () => {
        const source = publishCommand.func.toString();
        const checks = source.indexOf('await goThroughChecks');
        const currentUpload = source.indexOf('await waitForCurrentUploadVideo');
        const publicClick = source.indexOf('await clickPublish');

        expect(checks).toBeGreaterThanOrEqual(0);
        expect(currentUpload).toBeGreaterThan(checks);
        expect(publicClick).toBeGreaterThan(currentUpload);
    });

    it('captures the current upload ID from the scoped share URL before publish', async () => {
        let evaluated = '';
        const page = {
            async evaluate(script) {
                evaluated = script;
                return { present: true, candidates: ['https://youtu.be/abcdefghijk'] };
            },
            async wait() {},
        };

        await expect(__test__.waitForCurrentUploadVideo(page))
            .resolves.toEqual({ videoId: 'abcdefghijk', url: 'https://youtu.be/abcdefghijk' });
        expect(evaluated).toContain("document.querySelector('ytcp-uploads-dialog')");
        expect(evaluated).toContain("'#share-url");
        expect(evaluated).toContain('candidateLinkCount');
        expect(evaluated).toContain('uploadComplete');
        expect(evaluated).not.toContain('progressPct === null &&');
        expect(evaluated).not.toContain('?.');
        expect(() => new Function(evaluated)).not.toThrow();
    });

    it('keeps every CDP-injected YouTube script parseable by the legacy evaluator', async () => {
        const scripts = [];
        const page = {
            async evaluate(script) {
                scripts.push(String(script));
                if (/still checking/.test(script)) return { warning: false, returned: false };
                return { present: false };
            },
            async evaluateWithArgs(script) {
                scripts.push(String(script));
                return { ok: true, via: 'attr', sel: '[name="PUBLIC"]', targetSelector: 'ytcp-uploads-dialog [name="PUBLIC"] #radioContainer', clickX: 50, clickY: 60 };
            },
            async click() {},
            async nativeClick() {},
            async wait() {},
        };

        await __test__.readWorkflowStep(page);
        await __test__.fillYouTubeDetails(page, 'title', '');
        await __test__.clickAndVerifyYouTubeRadio(page, {
            nameSelectors: ['[name="PUBLIC"]'],
            labels: ['Public'],
            settingName: 'privacy',
        });
        await __test__.returnFromStillCheckingWarning(page);

        expect(scripts.length).toBeGreaterThan(3);
        expect(scripts.every((script) => !script.includes('?.') && !script.includes('??'))).toBe(true);
        expect(scripts.join('\n')).not.toContain('progressPercent === null &&');
        expect(() => scripts.forEach((script) => new Function(script))).not.toThrow();
    });
});
