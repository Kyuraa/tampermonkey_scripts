// ==UserScript==
// @name         Danbooru Direct Download (Queue) - Mobile
// @namespace    http://tampermonkey.net/
// @version      1.0-mobile
// @description  Async queue download for Danbooru on Firefox for Android - tap Download under posts to save images/videos in the background
// @author       Kyuraa
// @match        https://*.donmai.us/*
// @grant        GM_download
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      cdn.donmai.us
// @connect      donmai.us
// @run-at       document-idle
// ==/UserScript==

// Mobile notes (Firefox for Android + Tampermonkey or Violentmonkey):
// - Firefox for Android does not expose the browser "downloads" extension API
//   (Mozilla bug 1538348), so GM_download is unreliable there. By default this
//   script fetches the file with GM_xmlhttpRequest and saves it through an
//   <a download> link on a blob: URL, which Firefox for Android handles as a
//   normal download into the Downloads folder.
// - No hover effects: all feedback is on tap. Buttons are finger-sized.
// - The status panel is a full-width bar at the bottom of the screen that
//   respects the phone's safe area (gesture bar / notch).
// - The queue, including files that were mid-download, is saved, so if Android
//   kills the tab in the background the queue is still there on the next page.
// - Nothing downloads until you tap Start in the panel. Tap Pause to stop
//   after the current file. The queue waits again once it is empty.

(function() {
    'use strict';

    // ========== CONFIGURATION ==========
    const MAX_CONCURRENT = 1;     // One at a time: gentler on mobile data, memory and Danbooru
    const SAVE_GAP_MS = 800;      // Pause between saved files so Firefox doesn't drop any
    const DOWNLOAD_MODE = 'blob'; // 'blob' (works on Firefox Android) or 'gm' (try GM_download first)
    const MAX_FILENAME = 180;     // Android file systems cap names at 255 bytes
    const STORAGE_KEY = 'danbooru_mobile_download_queue';
    const COLLAPSED_KEY = 'danbooru_mobile_download_collapsed';
    // ===================================

    const pageWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

    // Queue state
    const queue = [];          // waiting tasks
    const activeTaskMap = {};  // id -> task, for tasks currently downloading
    let activeDownloads = 0;
    let totalQueued = 0;
    let totalCompleted = 0;
    let running = false;       // the queue only downloads after you tap Start

    // ========== STATUS UI ==========

    const statusDiv = document.createElement('div');
    statusDiv.id = 'dbm-download-status';
    statusDiv.innerHTML = `
        <div class="dbm-header">
            <span class="dbm-title">Downloads</span>
            <span class="dbm-counts">0/0</span>
            <span class="dbm-spacer"></span>
            <button type="button" class="dbm-start">Start</button>
            <button type="button" class="dbm-btn dbm-minimize" aria-label="Minimize">−</button>
            <button type="button" class="dbm-btn dbm-close" aria-label="Close (only when idle)">×</button>
        </div>
        <div class="dbm-list"></div>
    `;

    const style = document.createElement('style');
    style.textContent = `
        #dbm-download-status {
            position: fixed;
            left: 0;
            right: 0;
            bottom: 0;
            max-height: 45vh;
            background: #1a1a2e;
            border-top: 1px solid #4a4a6a;
            border-radius: 12px 12px 0 0;
            font-family: system-ui, -apple-system, Roboto, Arial, sans-serif;
            font-size: 14px;
            z-index: 999999;
            display: none;
            box-shadow: 0 -4px 20px rgba(0,0,0,0.5);
            overflow: hidden;
            padding-bottom: env(safe-area-inset-bottom, 0px);
            -webkit-tap-highlight-color: transparent;
        }
        #dbm-download-status .dbm-header {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 6px 8px 6px 14px;
            background: #2a2a4e;
            color: #fff;
            font-weight: bold;
            min-height: 44px;
            box-sizing: border-box;
        }
        #dbm-download-status .dbm-counts {
            background: #4a4a6a;
            padding: 2px 10px;
            border-radius: 10px;
            font-size: 13px;
        }
        #dbm-download-status .dbm-spacer { flex: 1; }
        #dbm-download-status .dbm-btn {
            background: none;
            border: none;
            color: #bbb;
            font-size: 24px;
            line-height: 1;
            width: 44px;
            height: 44px;
            padding: 0;
            border-radius: 8px;
            touch-action: manipulation;
        }
        #dbm-download-status .dbm-btn:active {
            background: #4a4a6a;
            color: #fff;
        }
        #dbm-download-status .dbm-start {
            background: #2f7d32;
            color: #fff;
            border: none;
            border-radius: 8px;
            min-height: 36px;
            padding: 0 16px;
            font-size: 14px;
            font-weight: bold;
            font-family: inherit;
            touch-action: manipulation;
        }
        #dbm-download-status .dbm-start:active { background: #3c9a40; }
        #dbm-download-status .dbm-start.dbm-running { background: #a65f00; }
        #dbm-download-status .dbm-start[disabled] { opacity: 0.4; }
        #dbm-download-status.dbm-busy .dbm-close {
            opacity: 0.35;
        }
        #dbm-download-status.collapsed .dbm-list {
            display: none;
        }
        #dbm-download-status .dbm-list {
            max-height: calc(45vh - 44px);
            overflow-y: auto;
            overscroll-behavior: contain;
            -webkit-overflow-scrolling: touch;
        }
        #dbm-download-status .dbm-item {
            display: flex;
            align-items: center;
            padding: 10px 14px;
            border-bottom: 1px solid #2a2a4e;
            color: #ccc;
            gap: 8px;
        }
        #dbm-download-status .dbm-item:last-child { border-bottom: none; }
        #dbm-download-status .dbm-icon,
        #dbm-download-status .dbm-type { font-size: 16px; flex: none; }
        #dbm-download-status .dbm-name {
            flex: 1;
            min-width: 0;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            font-size: 13px;
        }
        #dbm-download-status .dbm-pct {
            flex: none;
            font-size: 12px;
            min-width: 3em;
            text-align: right;
        }
        #dbm-download-status .dbm-item.pending .dbm-icon::after { content: '⏳'; }
        #dbm-download-status .dbm-item.downloading .dbm-icon::after { content: '⬇️'; }
        #dbm-download-status .dbm-item.done .dbm-icon::after { content: '✅'; }
        #dbm-download-status .dbm-item.error .dbm-icon::after { content: '❌'; }
        #dbm-download-status .dbm-item.downloading { color: #6cf; }
        #dbm-download-status .dbm-item.done { color: #6c6; }
        #dbm-download-status .dbm-item.error { color: #f66; }

        /* Download button under each thumbnail */
        .dbm-download-btn {
            display: flex;
            align-items: center;
            justify-content: center;
            box-sizing: border-box;
            width: 100%;
            min-height: 36px;
            margin-top: 4px;
            padding: 6px 8px;
            background: #2a2a4e;
            color: #fff !important;
            border: none;
            border-radius: 6px;
            font-size: 13px;
            font-family: inherit;
            text-decoration: none;
            touch-action: manipulation;
            -webkit-tap-highlight-color: transparent;
            user-select: none;
        }
        .dbm-download-btn:active { background: #3a3a5e; }
        .dbm-download-btn.dbm-busy { background: #555; }
        .dbm-download-btn.dbm-queued { background: #0a0; }
        .dbm-download-btn.dbm-failed { background: #c44; }
        .dbm-download-btn.dbm-downloaded {
            background: #2a5a2a;
            color: #aaffaa !important;
        }
    `;
    document.head.appendChild(style);
    document.body.appendChild(statusDiv);

    // Pad the page by the panel's height so it never hides the last row of posts.
    const basePadding = document.body.style.paddingBottom;
    new ResizeObserver(() => {
        document.body.style.paddingBottom = statusDiv.offsetHeight
            ? `${statusDiv.offsetHeight}px` : basePadding;
    }).observe(statusDiv);

    const listEl = statusDiv.querySelector('.dbm-list');
    const countsEl = statusDiv.querySelector('.dbm-counts');
    const minimizeBtn = statusDiv.querySelector('.dbm-minimize');
    const startBtn = statusDiv.querySelector('.dbm-start');

    // ========== LOCALSTORAGE PERSISTENCE ==========

    function saveState() {
        // Active tasks are saved too, so a tab Android kills mid-download
        // picks them up again instead of losing them.
        const pending = Object.values(activeTaskMap).concat(queue);
        const state = {
            queue: pending.map(task => ({ ...task })),
            totalQueued,
            totalCompleted
        };
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        } catch (err) {
            console.error('Failed to save queue:', err);
        }
    }

    function loadState() {
        const saved = localStorage.getItem(STORAGE_KEY);
        if (!saved) return;

        try {
            const state = JSON.parse(saved);
            queue.push(...(state.queue || []));
            totalQueued = state.totalQueued || 0;
            totalCompleted = state.totalCompleted || 0;

            updateCounts();
            if (queue.length > 0) {
                showStatus();
                queue.forEach(task => addToStatusList(task.id, task.filename, task.type));
                processQueue();
            } else {
                clearState();
            }
        } catch (err) {
            console.error('Failed to load state:', err);
            clearState();
        }
    }

    function clearState() {
        localStorage.removeItem(STORAGE_KEY);
    }

    // ========== UTILITY FUNCTIONS ==========

    function getMediaType(url) {
        const ext = url.split('?')[0].split('.').pop().toLowerCase();
        return ['mp4', 'webm', 'mov'].includes(ext) ? 'video' : 'image';
    }

    function escapeHtml(s) {
        return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    // Tags like "re:zero" or "fate/stay_night" contain characters Android
    // can't put in a file name, and long artist lists can pass the length cap.
    function sanitizeFilename(name, ext) {
        let base = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
        const suffix = `.${ext}`;
        if (base.length + suffix.length > MAX_FILENAME) {
            base = base.slice(0, MAX_FILENAME - suffix.length);
        }
        return base + suffix;
    }

    // ========== DANBOORU API ==========

    function buildFilename(post) {
        const md5 = post.md5;
        const ext = post.file_ext;
        const chars = (post.tag_string_character || '').split(' ').filter(Boolean).slice(0, 3).join(' ');
        const copyrights = (post.tag_string_copyright || '').split(' ').filter(Boolean).slice(0, 3).join(' ');
        const artists = (post.tag_string_artist || '').split(' ').filter(Boolean).join(' ');

        const parts = [];
        if (chars) parts.push(chars);
        if (copyrights) parts.push(copyrights);
        if (artists) parts.push(`drawn by ${artists}`);

        if (parts.length === 0) return `${md5}.${ext}`;
        // Keep the md5 even when the tag part is trimmed, so names stay unique.
        const tagPart = `__${parts.join(' ').replace(/ /g, '_')}__`;
        const maxTag = MAX_FILENAME - md5.length - ext.length - 1;
        return sanitizeFilename(tagPart.slice(0, maxTag) + md5, ext);
    }

    async function fetchPostData(postId) {
        try {
            // Page-context fetch (same as the desktop script) so Danbooru's own
            // cookies and origin are used. The search endpoint avoids the
            // redirect to backend servers that /posts/X.json can do.
            const url = `${location.origin}/posts.json?tags=id%3A${postId}&limit=1`;
            const resp = await pageWindow.fetch(url, { credentials: 'same-origin' });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const posts = await resp.json();
            if (posts.length > 0) {
                const post = posts[0];
                const fileUrl = post.file_url || post.large_file_url || null;
                if (!fileUrl) return null;
                return { url: fileUrl, filename: buildFilename(post) };
            }
            return null;
        } catch (err) {
            console.error('Failed to fetch post data:', err);
            return null;
        }
    }

    // ========== UI FUNCTIONS ==========

    minimizeBtn.addEventListener('click', () => {
        const isCollapsed = statusDiv.classList.toggle('collapsed');
        minimizeBtn.textContent = isCollapsed ? '+' : '−';
        minimizeBtn.setAttribute('aria-label', isCollapsed ? 'Expand' : 'Minimize');
        localStorage.setItem(COLLAPSED_KEY, isCollapsed);
    });

    statusDiv.querySelector('.dbm-close').addEventListener('click', () => {
        // Closing while paused also clears files that are waiting to start.
        if (activeDownloads === 0) {
            running = false;
            queue.splice(0).forEach(task => resetPostButton(task.postId));
            statusDiv.style.display = 'none';
            listEl.innerHTML = '';
            updateStartButton();
            totalQueued = 0;
            totalCompleted = 0;
            updateCounts();
            clearState();
        }
    });

    function updateCounts() {
        countsEl.textContent = `${totalCompleted}/${totalQueued}`;
        statusDiv.classList.toggle('dbm-busy', activeDownloads > 0);
    }

    function showStatus() {
        if (statusDiv.style.display === 'block') return;
        statusDiv.style.display = 'block';
        const wasCollapsed = localStorage.getItem(COLLAPSED_KEY) === 'true';
        statusDiv.classList.toggle('collapsed', wasCollapsed);
        minimizeBtn.textContent = wasCollapsed ? '+' : '−';
        minimizeBtn.setAttribute('aria-label', wasCollapsed ? 'Expand' : 'Minimize');
    }

    function addToStatusList(id, filename, type) {
        if (document.getElementById(`dbm-dl-${id}`)) return;

        const item = document.createElement('div');
        item.className = 'dbm-item pending';
        item.id = `dbm-dl-${id}`;
        item.innerHTML = `
            <span class="dbm-icon"></span>
            <span class="dbm-type">${type === 'video' ? '🎥' : '🖼️'}</span>
            <span class="dbm-name">${escapeHtml(filename)}</span>
            <span class="dbm-pct"></span>
        `;
        listEl.insertBefore(item, listEl.firstChild);
    }

    function updateStatus(id, status) {
        const item = document.getElementById(`dbm-dl-${id}`);
        if (item) item.className = `dbm-item ${status}`;
        if (status !== 'downloading') setProgress(id, '');
    }

    function setProgress(id, text) {
        const pct = document.querySelector(`#dbm-dl-${id} .dbm-pct`);
        if (pct) pct.textContent = text;
    }

    function getFilename(url) {
        return url.split('/').pop().split('?')[0];
    }

    // ========== DOWNLOAD QUEUE ==========

    function updateStartButton() {
        startBtn.textContent = running ? 'Pause' : (queue.length ? `Start (${queue.length})` : 'Start');
        startBtn.classList.toggle('dbm-running', running);
        startBtn.disabled = !running && queue.length === 0;
    }

    startBtn.addEventListener('click', () => {
        running = !running && queue.length > 0;
        processQueue();
    });

    function processQueue() {
        while (running && activeDownloads < MAX_CONCURRENT && queue.length > 0) {
            const task = queue.shift();
            activeDownloads++;
            activeTaskMap[task.id] = task;
            saveState();
            downloadFile(task);
        }
        // Once everything is done, wait for the next Start.
        if (queue.length === 0 && activeDownloads === 0) running = false;
        updateCounts();
        updateStartButton();
    }

    function queueDownload(url, type, filename, postId) {
        const id = Date.now() + Math.random().toString(36).slice(2, 11);
        if (!filename) filename = getFilename(url);

        totalQueued++;
        showStatus();
        addToStatusList(id, filename, type);

        queue.push({ id, url, filename, type, postId });
        saveState();
        processQueue();

        return id;
    }

    function downloadFile(task) {
        const { id, url, filename } = task;
        updateStatus(id, 'downloading');

        if (DOWNLOAD_MODE === 'gm' && typeof GM_download !== 'undefined') {
            GM_download({
                url,
                name: filename,
                onload: () => onDownloadComplete(id, true),
                onerror: (err) => {
                    console.error('GM_download failed, using blob save:', err);
                    blobDownload(id, url, filename);
                }
            });
        } else {
            blobDownload(id, url, filename);
        }
    }

    // Fetch the file with GM_xmlhttpRequest (not limited by CORS, and the
    // @connect line allows the CDN), then save it from a blob: URL.
    function blobDownload(id, url, filename) {
        GM_xmlhttpRequest({
            method: 'GET',
            url,
            responseType: 'blob',
            headers: { Referer: location.origin + '/' },
            onprogress: (e) => {
                if (e.lengthComputable && e.total > 0) {
                    setProgress(id, `${Math.floor(e.loaded / e.total * 100)}%`);
                }
            },
            onload: (response) => {
                if (response.status >= 400 || !response.response) {
                    console.error('Download failed, HTTP', response.status);
                    onDownloadComplete(id, false);
                    return;
                }
                saveBlob(response.response, filename)
                    .then(() => onDownloadComplete(id, true))
                    .catch(err => {
                        console.error('Saving file failed:', err);
                        onDownloadComplete(id, false);
                    });
            },
            onerror: (err) => {
                console.error('Download failed:', err);
                onDownloadComplete(id, false);
            },
            ontimeout: () => onDownloadComplete(id, false)
        });
    }

    // Firefox for Android shows a download notice for each file and can skip
    // files saved in a quick burst, so saves go one at a time with a gap.
    let saveChain = Promise.resolve();
    function saveBlob(blob, filename) {
        const run = () => new Promise((resolve) => {
            // Use the script's own URL object: handing a script-side Blob to
            // the page's URL can be refused by Firefox's sandbox wrappers.
            const blobUrl = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = blobUrl;
            a.download = filename;
            a.rel = 'noopener';
            a.style.display = 'none';
            document.body.appendChild(a);
            a.click();
            // Revoking right away can cancel the download on mobile, so wait.
            setTimeout(() => {
                a.remove();
                URL.revokeObjectURL(blobUrl);
            }, 60000);
            setTimeout(resolve, SAVE_GAP_MS);
        });
        const p = saveChain.then(run);
        saveChain = p.catch(() => {});
        return p;
    }

    function markButtonFailed(postId) {
        resetPostButton(postId);
    }

    function markButtonDownloaded(postId) {
        const article = document.querySelector(`article[data-id="${postId}"]`);
        if (!article) return;
        const btn = article.querySelector('.dbm-download-btn');
        if (!btn) return;
        btn.textContent = 'Downloaded';
        btn.className = 'dbm-download-btn dbm-downloaded';
        btn.dataset.done = 'true';
    }

    function onDownloadComplete(id, success) {
        activeDownloads--;
        totalCompleted++;
        updateStatus(id, success ? 'done' : 'error');

        const task = activeTaskMap[id];
        if (task) {
            if (task.postId) {
                if (success) markButtonDownloaded(task.postId);
                else markButtonFailed(task.postId);
            }
            delete activeTaskMap[id];
        }

        saveState();
        processQueue();
        if (activeDownloads === 0 && queue.length === 0) clearState();
    }

    // ========== DANBOORU TAP HANDLERS ==========

    // A queued post keeps showing "In queue" so it isn't added twice.
    function markButtonQueued(btn) {
        btn.textContent = '✓ In queue';
        btn.className = 'dbm-download-btn dbm-queued';
        btn.dataset.queued = 'true';
        btn.dataset.busy = '';
    }

    function resetPostButton(postId) {
        const btn = document.querySelector(`article[data-id="${postId}"] .dbm-download-btn`);
        if (!btn || btn.dataset.done) return;
        btn.textContent = 'Download';
        btn.className = 'dbm-download-btn';
        btn.dataset.queued = '';
        btn.dataset.busy = '';
    }

    function flash(btn, text, cls, ms) {
        btn.textContent = text;
        btn.className = `dbm-download-btn ${cls}`;
        setTimeout(() => {
            if (btn.dataset.done) return;
            btn.textContent = 'Download';
            btn.className = 'dbm-download-btn';
            btn.dataset.busy = '';
        }, ms);
    }

    function attachDownloadHandlers() {
        const posts = document.querySelectorAll('article[data-id]');

        posts.forEach(post => {
            if (post.dataset.dbmButtonAdded) return;
            const postId = post.dataset.id;
            if (!postId) return;
            post.dataset.dbmButtonAdded = 'true';

            const downloadBtn = document.createElement('button');
            downloadBtn.type = 'button';
            downloadBtn.className = 'dbm-download-btn';
            downloadBtn.textContent = 'Download';

            downloadBtn.addEventListener('click', async (e) => {
                e.preventDefault();
                e.stopPropagation();
                // Ignore double taps while fetching, and taps after it's done.
                if (downloadBtn.dataset.busy || downloadBtn.dataset.done || downloadBtn.dataset.queued) return;
                downloadBtn.dataset.busy = 'true';

                downloadBtn.textContent = '⏳ Fetching…';
                downloadBtn.className = 'dbm-download-btn dbm-busy';

                const postData = await fetchPostData(postId);
                if (!postData) {
                    flash(downloadBtn, '❌ Error', 'dbm-failed', 2000);
                    return;
                }

                queueDownload(postData.url, getMediaType(postData.url), postData.filename, postId);
                markButtonQueued(downloadBtn);
            });

            post.appendChild(downloadBtn);
            if (queue.some(t => String(t.postId) === postId) ||
                Object.values(activeTaskMap).some(t => String(t.postId) === postId)) {
                markButtonQueued(downloadBtn);
            }
        });
    }

    // ========== INITIALIZATION ==========

    loadState();
    attachDownloadHandlers();

    // Danbooru adds posts as you scroll or change pages; debounce so a burst
    // of DOM changes doesn't rescan the page many times on a slow phone.
    let scanTimer = null;
    const observer = new MutationObserver(() => {
        if (scanTimer) return;
        scanTimer = setTimeout(() => {
            scanTimer = null;
            attachDownloadHandlers();
        }, 150);
    });
    observer.observe(document.body, { childList: true, subtree: true });

    console.log('Danbooru Direct Download (Queue) mobile loaded - mode:', DOWNLOAD_MODE);
})();
