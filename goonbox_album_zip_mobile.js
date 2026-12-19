// ==UserScript==
// @name         Goonbox Album ZIP Download - Mobile
// @namespace    http://tampermonkey.net/
// @version      1.0-mobile
// @description  Download a whole goonbox.cr album as one ZIP of full-size originals (Firefox for Android)
// @author       Kyuraa
// @match        https://goonbox.cr/*
// @match        https://www.goonbox.cr/*
// @grant        GM_xmlhttpRequest
// @connect      goonbox.cr
// @connect      cuckcapital.cr
// @connect      *
// @run-at       document-idle
// ==/UserScript==

// Mobile notes (Firefox for Android + Tampermonkey or Violentmonkey):
// - Open an album (https://goonbox.cr/a/<id>) and tap "ZIP album" at the
//   bottom right. Every file is fetched in the background and packed into a
//   single .zip, so Firefox asks to save only once.
// - Files are the full-size originals (the API's original_url), never the
//   thumbnails shown on the page.
// - Files are stored without compression: images and videos are already
//   compressed, and this keeps it fast and light on the phone.
// - Very large albums are split into parts of MAX_ZIP_BYTES each, because the
//   whole ZIP is built in the phone's memory before it is saved.
// - Files that fail after retries are listed in _failed.txt inside the ZIP.

(function() {
    'use strict';

    // ========== CONFIGURATION ==========
    const CONCURRENT = 3;                    // Files fetched at once
    const RETRIES = 2;                       // Extra tries per file
    const MAX_ZIP_BYTES = 1500 * 1024 * 1024; // Start a new part past this size
    const MAX_FILENAME = 150;
    const MAX_PAGES = 500;
    // ===================================

    const ORIGIN = location.origin;

    // ========== UI ==========

    const style = document.createElement('style');
    style.textContent = `
        #gbz-btn {
            position: fixed;
            right: 12px;
            bottom: calc(12px + env(safe-area-inset-bottom, 0px));
            z-index: 2147483647;
            min-height: 48px;
            max-width: calc(100vw - 24px);
            padding: 10px 16px;
            border: none;
            border-radius: 24px;
            background: #2e7d32;
            color: #fff;
            font: 600 15px/1.3 system-ui, sans-serif;
            box-shadow: 0 2px 10px rgba(0,0,0,.5);
            -webkit-tap-highlight-color: transparent;
        }
        #gbz-btn:active { background: #3c9a40; }
        #gbz-btn.gbz-busy { background: #333; }
        #gbz-btn.gbz-error { background: #a32; }
    `;
    document.head.appendChild(style);

    const btn = document.createElement('button');
    btn.id = 'gbz-btn';
    btn.type = 'button';
    btn.textContent = 'ZIP album';
    let busy = false;

    btn.addEventListener('click', () => {
        if (busy) return;
        const id = albumId();
        if (!id) return;
        busy = true;
        btn.className = 'gbz-busy';
        run(id).then(() => {
            btn.className = '';
        }, (err) => {
            console.error('[goonbox zip]', err);
            btn.className = 'gbz-error';
            setStatus('Failed: ' + (err && err.message || err) + ' (tap to retry)');
        }).finally(() => { busy = false; });
    });

    function setStatus(text) { btn.textContent = text; }

    function albumId() {
        const m = location.pathname.match(/^\/a\/([^/?#]+)/);
        return m ? m[1].split('.').pop() : null;
    }

    // The site is a single-page app, so watch for navigation.
    function syncButton() {
        const onAlbum = !!albumId();
        if (onAlbum && !btn.isConnected) {
            document.body.appendChild(btn);
        } else if (!onAlbum && btn.isConnected && !busy) {
            btn.remove();
        }
        if (onAlbum && !busy && btn.className !== 'gbz-error') setStatus('ZIP album');
    }
    let lastPath = '';
    setInterval(() => {
        if (location.pathname !== lastPath) {
            lastPath = location.pathname;
            if (!busy) btn.className = '';
            syncButton();
        }
    }, 500);

    // ========== ALBUM LISTING ==========

    async function getJson(url) {
        try {
            const res = await fetch(url, { headers: { Accept: 'application/json' }, credentials: 'include' });
            if (!res.ok) throw new Error('API ' + res.status);
            return await res.json();
        } catch (e) {
            // Fall back to GM_xmlhttpRequest if the sandbox's fetch is refused.
            return new Promise((resolve, reject) => {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url,
                    headers: { Accept: 'application/json', Referer: ORIGIN + '/' },
                    onload: (r) => {
                        if (r.status < 200 || r.status >= 300) return reject(new Error('API ' + r.status));
                        try { resolve(JSON.parse(r.responseText)); } catch (err) { reject(new Error('bad API reply')); }
                    },
                    onerror: () => reject(e),
                });
            });
        }
    }

    async function listAlbum(id) {
        let url = `${ORIGIN}/api/albums/${encodeURIComponent(id)}`;
        let data = await getJson(url);
        for (let i = 0; data && data.redirect && i < 3; i++) {
            url = new URL(data.redirect, ORIGIN).href;
            data = await getJson(url);
        }
        const album = data.album || {};
        const images = (data.images || []).slice();
        let page = data.pagination ? data.pagination.current_page || 1 : 1;
        let last = data.pagination ? data.pagination.last_page || 1 : 1;
        const imagesUrl = url.split('?')[0].replace(/\/$/, '') + '/images';

        while (page < last && page < MAX_PAGES) {
            page++;
            setStatus(`Listing page ${page}/${last}…`);
            const next = await getJson(`${imagesUrl}?page=${page}`);
            images.push(...(next.images || []));
            if (next.pagination && next.pagination.last_page) last = next.pagination.last_page;
        }

        // Drop duplicates the pager may repeat.
        const seen = new Set();
        const files = images.filter((img) => {
            if (!img || !img.original_url) return false;
            const key = img.encoded_id || img.original_url;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
        return { title: album.title || id, files };
    }

    // ========== FILE NAMES ==========

    function sanitize(name) {
        name = String(name).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
        if (!name) name = '_';
        if (name.length > MAX_FILENAME) {
            const dot = name.lastIndexOf('.');
            const ext = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : '';
            name = name.slice(0, MAX_FILENAME - ext.length) + ext;
        }
        return name;
    }

    function nameFor(img, index, total, used) {
        let base = img.original_filename && String(img.original_filename).trim();
        if (!base) {
            try { base = decodeURIComponent(new URL(img.original_url).pathname.split('/').pop()); } catch (e) { base = ''; }
        }
        base = sanitize(base || img.encoded_id || 'file');
        if (!/\.[a-z0-9]{2,5}$/i.test(base)) {
            const m = img.original_url.match(/\.([a-z0-9]{2,5})(?:[?#]|$)/i);
            if (m) base += '.' + m[1];
        }
        const pad = String(total).length;
        let name = String(index + 1).padStart(pad, '0') + '_' + base;
        let n = 1;
        while (used.has(name.toLowerCase())) {
            const dot = name.lastIndexOf('.');
            name = dot > 0 ? `${name.slice(0, dot)}-${n}${name.slice(dot)}` : `${name}-${n}`;
            n++;
        }
        used.add(name.toLowerCase());
        return name;
    }

    // ========== DOWNLOAD ==========

    function fetchFile(url) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url,
                responseType: 'arraybuffer',
                // The file host refuses requests without a goonbox Referer.
                headers: { Referer: ORIGIN + '/' },
                timeout: 120000,
                onload: (r) => {
                    if (r.status >= 200 && r.status < 300 && r.response) resolve(new Uint8Array(r.response));
                    else reject(new Error('HTTP ' + r.status));
                },
                onerror: () => reject(new Error('network error')),
                ontimeout: () => reject(new Error('timeout')),
            });
        });
    }

    async function fetchWithRetry(url) {
        let lastErr;
        for (let i = 0; i <= RETRIES; i++) {
            try { return await fetchFile(url); } catch (e) {
                lastErr = e;
                await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
            }
        }
        throw lastErr;
    }

    // ========== ZIP (store, no compression) ==========

    const CRC_TABLE = (() => {
        const t = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
            t[n] = c >>> 0;
        }
        return t;
    })();

    function crc32(bytes) {
        let c = 0xFFFFFFFF;
        for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
        return (c ^ 0xFFFFFFFF) >>> 0;
    }

    function dosDateTime(d) {
        const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
        const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
        return { time, date };
    }

    class ZipBuilder {
        constructor() {
            this.parts = [];
            this.central = [];
            this.offset = 0;
            this.count = 0;
            const { time, date } = dosDateTime(new Date());
            this.time = time;
            this.date = date;
        }

        add(name, bytes) {
            const nameBytes = new TextEncoder().encode(name);
            const crc = crc32(bytes);
            const size = bytes.length;

            const local = new DataView(new ArrayBuffer(30));
            local.setUint32(0, 0x04034b50, true);
            local.setUint16(4, 20, true);
            local.setUint16(6, 0x0800, true); // UTF-8 names
            local.setUint16(8, 0, true);      // stored
            local.setUint16(10, this.time, true);
            local.setUint16(12, this.date, true);
            local.setUint32(14, crc, true);
            local.setUint32(18, size, true);
            local.setUint32(22, size, true);
            local.setUint16(26, nameBytes.length, true);
            local.setUint16(28, 0, true);

            const cen = new DataView(new ArrayBuffer(46));
            cen.setUint32(0, 0x02014b50, true);
            cen.setUint16(4, 20, true);
            cen.setUint16(6, 20, true);
            cen.setUint16(8, 0x0800, true);
            cen.setUint16(10, 0, true);
            cen.setUint16(12, this.time, true);
            cen.setUint16(14, this.date, true);
            cen.setUint32(16, crc, true);
            cen.setUint32(20, size, true);
            cen.setUint32(24, size, true);
            cen.setUint16(28, nameBytes.length, true);
            cen.setUint32(42, this.offset, true);

            // Wrap the file in a Blob so Firefox can move it out of the JS heap.
            this.parts.push(local.buffer, nameBytes, new Blob([bytes]));
            this.central.push(cen.buffer, nameBytes);
            this.offset += 30 + nameBytes.length + size;
            this.count++;
        }

        get size() { return this.offset; }

        finish() {
            let cenSize = 0;
            for (const p of this.central) cenSize += p.byteLength;
            const end = new DataView(new ArrayBuffer(22));
            end.setUint32(0, 0x06054b50, true);
            end.setUint16(8, this.count, true);
            end.setUint16(10, this.count, true);
            end.setUint32(12, cenSize, true);
            end.setUint32(16, this.offset, true);
            return new Blob([...this.parts, ...this.central, end.buffer], { type: 'application/zip' });
        }
    }

    // ========== SAVE ==========

    function saveBlob(blob, filename) {
        // Use the script's own URL object: handing a script-side Blob to the
        // page's URL can be refused by Firefox's sandbox wrappers.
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
        }, 120000);
    }

    // ========== MAIN ==========

    async function run(id) {
        setStatus('Listing album…');
        const { title, files } = await listAlbum(id);
        if (!files.length) throw new Error('no files found');

        const used = new Set();
        const names = files.map((f, i) => nameFor(f, i, files.length, used));
        const zipBase = sanitize(`${title} (${id})`);

        // Fetch in parallel, but add to the ZIP in album order.
        const results = new Array(files.length);
        const waiters = new Array(files.length);
        let nextFetch = 0;
        let fetched = 0;
        const failed = [];

        const settle = (i, value) => {
            results[i] = value;
            if (waiters[i]) waiters[i]();
        };
        const waitFor = (i) => results[i] !== undefined
            ? Promise.resolve()
            : new Promise((r) => { waiters[i] = r; });

        async function worker() {
            while (nextFetch < files.length) {
                const i = nextFetch++;
                try {
                    settle(i, await fetchWithRetry(files[i].original_url));
                } catch (e) {
                    failed.push(`${names[i]}\t${files[i].original_url}\t${e.message}`);
                    settle(i, null);
                }
                fetched++;
                setStatus(`Downloading ${fetched}/${files.length}…`);
            }
        }

        let zip = new ZipBuilder();
        let part = 1;
        const zips = [];

        const workers = [];
        for (let w = 0; w < CONCURRENT; w++) workers.push(worker());

        for (let i = 0; i < files.length; i++) {
            await waitFor(i);
            const bytes = results[i];
            results[i] = null; // let the buffer go once it is in the ZIP
            if (!bytes) continue;
            if (zip.count > 0 && zip.size + bytes.length > MAX_ZIP_BYTES) {
                zips.push(zip);
                zip = new ZipBuilder();
                part++;
            }
            zip.add(names[i], bytes);
        }
        await Promise.all(workers);

        if (failed.length) {
            zip.add('_failed.txt', new TextEncoder().encode(failed.join('\n') + '\n'));
        }
        zips.push(zip);

        const ok = files.length - failed.length;
        if (!ok) throw new Error('every file failed');

        setStatus('Saving ZIP…');
        zips.forEach((z, n) => {
            const suffix = zips.length > 1 ? ` part ${n + 1} of ${zips.length}` : '';
            // Stagger saves so Firefox doesn't drop one.
            setTimeout(() => saveBlob(z.finish(), `${zipBase}${suffix}.zip`), n * 1500);
        });

        setStatus(failed.length
            ? `Saved ${ok}/${files.length} (${failed.length} failed)`
            : `Saved ${ok} files`);
    }
})();
