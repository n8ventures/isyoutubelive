/*
 * Diagnostics for @n8ventures/isyoutubelive
 *
 * Run from the package folder (needs `npm i` once for needle):
 *   node --expose-gc test.js
 *   node --expose-gc test.js --iterations 20 --delay 5000
 *   node --expose-gc test.js --channel @LinusTechTips --burst 10
 *
 * --expose-gc matters: without it the heap numbers include uncollected garbage
 * and the leak verdict is unreliable.
 */
const needlePath = require.resolve('needle');
const realNeedle = require('needle');

// Count real network calls by wrapping needle BEFORE the module loads it.
const net = { calls: 0, failed: 0, bytes: 0, slowest: 0 };
const countingNeedle = async (...args) => {
    net.calls++;
    const t = Date.now();
    try {
        const res = await realNeedle(...args);
        net.bytes += Buffer.byteLength(typeof res.body === 'string' ? res.body : '');
        return res;
    } catch (e) {
        net.failed++;
        throw e;
    } finally {
        net.slowest = Math.max(net.slowest, Date.now() - t);
    }
};
// needle's exported function calls module.exports.request/defaults internally,
// so the wrapper must carry all of needle's properties.
Object.assign(countingNeedle, realNeedle);
require.cache[needlePath].exports = countingNeedle;

const { checkLive, checkVideo, checkShort } = require('./index');
const { fetchPage, extractInitialData } = require('./utils');

const argv = process.argv.slice(2);
const arg = (name, def) => {
    const i = argv.indexOf(`--${name}`);
    return i === -1 ? def : argv[i + 1];
};
const CHANNEL = arg('channel', 'https://www.youtube.com/user/LinusTechTips');
const ITERATIONS = parseInt(arg('iterations', '6'), 10);
const DELAY = parseInt(arg('delay', '3000'), 10);
const BURST = parseInt(arg('burst', '5'), 10);

const ctx = { channelId: null, shortIds: [] };
const mb = (n) => (n / 1024 / 1024).toFixed(1).padStart(6) + ' MB';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hr = (t) => console.log(`\n=== ${t} ${'='.repeat(Math.max(0, 66 - t.length))}`);

function gcHeap() {
    if (global.gc) {
        global.gc();
        global.gc();
    }
    return process.memoryUsage();
}

function sockets() {
    if (!process.getActiveResourcesInfo) return 'n/a';
    return process
        .getActiveResourcesInfo()
        .filter((r) => /TCP|TLS|Socket|HTTP/i.test(r)).length;
}

async function timed(label, fn) {
    const t = Date.now();
    const out = await fn();
    console.log(`${label.padEnd(12)} ${String(Date.now() - t).padStart(6)} ms`);
    return out;
}

// Raw look at what YouTube actually served, independent of the module's picking logic.
async function rawGrid() {
    const { buildYouTubeURL } = require('./utils');
    const url = buildYouTubeURL(CHANNEL, 'videos');
    const { status, body } = await fetchPage(url);
    console.log(`GET ${url}\n  HTTP ${status}, ${(body.length / 1024).toFixed(0)} KB`);
    const data = extractInitialData(body, status);
    ctx.channelId = data.metadata?.channelMetadataRenderer?.externalId ?? null;
    const grid = data.contents?.twoColumnBrowseResultsRenderer?.tabs?.find(
        (t) => t?.tabRenderer?.title === 'Videos',
    )?.tabRenderer?.content?.richGridRenderer?.contents;
    if (!grid) {
        const tabs = (data.contents?.twoColumnBrowseResultsRenderer?.tabs ?? []).map(
            (t) => t?.tabRenderer?.title,
        );
        console.log('  !! no Videos grid. Tabs seen:', tabs.join(', ') || '(none)');
        return;
    }
    console.log(`  grid items: ${grid.length} (showing first 8, in the order YouTube sent them)`);
    grid.slice(0, 8).forEach((item, i) => {
        const lk = item?.richItemRenderer?.content?.lockupViewModel;
        if (!lk) return console.log(`  ${i}. (not a lockup: ${Object.keys(item)[0]})`);
        const rows = lk.metadata?.lockupMetadataViewModel?.metadata?.contentMetadataViewModel?.metadataRows ?? [];
        const parts = rows.flatMap((r) => (r.metadataParts ?? []).map((p) => p.text?.content)).filter(Boolean);
        const ago = parts.find((p) => /ago$/.test(p));
        console.log(
            `  ${i}. ${lk.contentId} | ${lk.contentType.replace('LOCKUP_CONTENT_TYPE_', '')} | ` +
            `${ago ?? '!! NO "ago" TEXT'} | ${(lk.metadata?.lockupMetadataViewModel?.title?.content ?? '').slice(0, 40)}`,
        );
    });
}


// Shorts have no date in the grid, so the module opens each candidate's watch page.
// This shows the grid order YouTube sent and what each date lookup really returned
// (and WHICH part of the page supplied the date), so a flipping "latest short"
// can be explained instead of guessed at.
async function shortsDump(pass) {
    const { buildYouTubeURL } = require('./utils');
    const { getShortPublishedTime } = require('./checkShort')._debug;
    const { status, body } = await fetchPage(buildYouTubeURL(CHANNEL, 'shorts'));
    const data = extractInitialData(body, status);
    const grid = data.contents?.twoColumnBrowseResultsRenderer?.tabs?.find(
        (t) => t?.tabRenderer?.title === 'Shorts',
    )?.tabRenderer?.content?.richGridRenderer?.contents;
    const ids = (grid ?? [])
        .map((i) => i?.richItemRenderer?.content?.shortsLockupViewModel?.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId)
        .filter(Boolean)
        .slice(0, 5);
    ctx.shortIds = ids;
    console.log(`  pass ${pass}: grid order = ${ids.join('  ') || '(no shorts found)'}`);
    for (const id of ids) {
        const d = await getShortPublishedTime(id, 1, false); // single attempt, no cache, so failures are visible
        console.log(
            `     ${id}  ` +
            (d.text ? `${d.iso ?? d.text}  [from: ${d.source}]` : `!! NULL (${d.reason})`),
        );
    }
}

// Backup date source: the channel's RSS feed (tiny XML, exact timestamps).
// Only a probe: it tells us whether the feed lists Shorts before we build on it.
async function rssProbe() {
    if (!ctx.channelId) return console.log('  (no channel id captured from the Videos page; skipping)');
    const url = `https://www.youtube.com/feeds/videos.xml?channel_id=${ctx.channelId}`;
    const t0 = Date.now();
    const { status, body } = await fetchPage(url);
    const ids = [...body.matchAll(/<yt:videoId>([^<]+)<\/yt:videoId>/g)].map((m) => m[1]);
    const pubs = [...body.matchAll(/<published>([^<]+)<\/published>/g)].map((m) => m[1]);
    console.log(`  GET feed: HTTP ${status}, ${(body.length / 1024).toFixed(1)} KB, ${Date.now() - t0} ms, ${ids.length} entries`);
    if (!ids.length) return console.log('  !! no entries (feed blocked, empty, or format changed)');
    console.log(`  newest entry: ${ids[0]} @ ${pubs[0]}`);
    for (const id of ctx.shortIds) {
        const i = ids.indexOf(id);
        console.log(`     short ${id}: ${i === -1 ? 'NOT in feed' : `in feed, published ${pubs[i]}`}`);
    }
}

(async () => {
    console.log(`Node ${process.version} | gc exposed: ${Boolean(global.gc)} | channel: ${CHANNEL}`);
    if (!global.gc) console.log('!! run with: node --expose-gc test.js  (leak verdict will be unreliable)');

    hr('1. Single calls');
    const live = await timed('checkLive', () => checkLive(CHANNEL));
    const video = await timed('checkVideo', () => checkVideo(CHANNEL));
    const short = await timed('checkShort', () => checkShort(CHANNEL));
    console.log('live :', live);
    console.log('video:', video);
    console.log('short:', short);
    if ([live, video, short].every((r) => r.title === 'API ERROR')) {
        console.log('\n!! Every call failed. Fix that first (see the [YT ... ERROR] lines above); nothing below would be meaningful.');
        console.log(`   network: ${net.calls} requests, ${net.failed} failed`);
        process.exit(2);
    }
    console.log(`network so far: ${net.calls} requests, ${(net.bytes / 1024 / 1024).toFixed(1)} MB, ${net.failed} failed`);

    hr('2. Raw Videos grid vs what checkVideo returned');
    try {
        await rawGrid();
        console.log(`  module picked: ${video.videoId} (${video.publishedTime})`);
        console.log('  -> picked item should be the newest public item above. If not, that is the "glitch".');
    } catch (e) {
        console.log('  raw dump failed:', e.message);
    }

    hr('2b. Shorts: grid order and date lookups (2 passes)');
    try {
        for (const pass of [1, 2]) await shortsDump(pass);
        console.log('  -> NULLs or differing grid order between passes would explain a flipping latest short. [from: ...] shows which page field gave the date.');
    } catch (e) {
        console.log('  shorts dump failed:', e.message);
    }

    hr('2c. RSS feed probe (backup date source)');
    try {
        await rssProbe();
    } catch (e) {
        console.log('  feed probe failed:', e.message);
    }

    hr(`3. Burst: ${BURST} simultaneous checkVideo calls (should share one request)`);
    const before = net.calls;
    const t0 = Date.now();
    const burst = await Promise.all(Array.from({ length: BURST }, () => checkVideo(CHANNEL)));
    const used = net.calls - before;
    console.log(`${BURST} callers -> ${used} network request(s) in ${Date.now() - t0} ms`);
    console.log(used === 1 ? 'PASS: calls were coalesced' : `NOTE: expected 1 request, saw ${used}`);
    if (burst.some((b) => b.title === 'API ERROR')) console.log('(burst calls errored, so this count is not a real pass)');
    console.log('all callers got same videoId:', new Set(burst.map((b) => b.videoId)).size === 1);

    hr(`4. Leak watch: ${ITERATIONS} rounds (live+video+short), ${DELAY} ms apart`);
    const base = gcHeap();
    console.log(`baseline heap ${mb(base.heapUsed)} | rss ${mb(base.rss)} | open sockets ${sockets()}`);
    const samples = [];
    const ids = { video: new Set(), short: new Set() };
    let errors = 0;
    for (let i = 1; i <= ITERATIONS; i++) {
        const t = Date.now();
        const [v, s, l] = [await checkVideo(CHANNEL), await checkShort(CHANNEL), await checkLive(CHANNEL)];
        if ([v, s, l].some((r) => r.title === 'API ERROR')) errors++;
        if (v.videoId) ids.video.add(v.videoId);
        if (s.videoId) ids.short.add(s.videoId);
        const m = gcHeap();
        samples.push(m.heapUsed);
        console.log(
            `#${String(i).padStart(2)} ${String(Date.now() - t).padStart(5)} ms | heap ${mb(m.heapUsed)} | ` +
            `rss ${mb(m.rss)} | sockets ${sockets()} | video ${v.videoId ?? '-'} short ${s.videoId ?? '-'}`,
        );
        if (i < ITERATIONS) await sleep(DELAY);
    }

    hr('Verdict');
    const growth = samples[samples.length - 1] - samples[0];
    const perRound = samples.length > 1 ? growth / (samples.length - 1) : 0;
    console.log(`heap: ${mb(samples[0])} -> ${mb(samples[samples.length - 1])} (${(perRound / 1024).toFixed(0)} KB/round)`);
    console.log(`network: ${net.calls} requests, ${net.failed} failed, slowest ${net.slowest} ms`);
    console.log(`errors (API ERROR results): ${errors}/${ITERATIONS}`);
    console.log(`distinct latest video ids across rounds: ${ids.video.size} ${[...ids.video].join(', ')}`);
    console.log(`distinct latest short ids across rounds: ${ids.short.size} ${[...ids.short].join(', ')}`);
    if (ids.video.size > 1 || ids.short.size > 1)
        console.log('!! latest id changed between rounds with no new upload: that is the glitch, reproduced.');
    if (errors > ITERATIONS / 2) {
        console.log('!! Most rounds returned API ERROR, so the heap numbers say nothing about leaks. Check the error lines above.');
    } else if (global.gc && samples.length >= 4) {
        console.log(
            perRound > 200 * 1024
                ? '!! heap keeps climbing after forced GC: leak. Check the per-round lines above.'
                : 'heap is flat after forced GC: the module itself is not leaking.',
        );
    }
    const endSockets = sockets();
    console.log(`open sockets at end: ${endSockets} (should be ~0-2)`);
    if (typeof endSockets === 'number' && endSockets > 8)
        console.log('!! sockets are accumulating. Paste the per-round "sockets" column.');
    process.exit(0);
})().catch((e) => {
    console.error('TEST SCRIPT CRASHED', e);
    process.exit(1);
});