const {
	buildYouTubeURL,
	coalesce,
	extractInitialData,
	fetchPage,
	parseYouTubeDate,
	pickMostRecent,
} = require('./utils');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "2026-12-08T07:00:21-08:00" -> "Dec 8, 2026" (YouTube's own display format, in the
// publisher's timezone, so it matches what the watch page used to say).
function isoToLabel(iso) {
	const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
	return MONTHS[m - 1] ? `${MONTHS[m - 1]} ${d}, ${y}` : null;
}

// The player response embedded in every watch page carries an exact publish timestamp,
// even when the page lacks the visible-date block (which Shorts' watch pages often do).
// Plain regexes: no multi-MB JSON.parse, and no dependence on ytInitialData.
function extractPublishDate(body) {
	const patterns = [
		['publishDate', /"publishDate":"(\d{4}-\d{2}-\d{2}[^"]*)"/],
		['meta datePublished', /<meta[^>]+itemprop="datePublished"[^>]+content="(\d{4}-\d{2}-\d{2}[^"]*)"/],
		['uploadDate', /"uploadDate":"(\d{4}-\d{2}-\d{2}[^"]*)"/],
	];
	for (const [source, re] of patterns) {
		const m = body.match(re);
		if (m && !isNaN(new Date(m[1]).getTime())) return { source, iso: m[1] };
	}
	return null;
}

// A short's publish date never changes, so remember the ones we have read. After the
// first check, an unchanged channel costs one page fetch instead of up to five.
const dateCache = new Map(); // videoId -> { text, iso, source }
const DATE_CACHE_MAX = 500;
function rememberDate(videoId, d) {
	if (dateCache.size >= DATE_CACHE_MAX) dateCache.delete(dateCache.keys().next().value);
	dateCache.set(videoId, d);
}

// Always resolves to { text, iso, source, reason }; text is null if no date could be read.
// Retries once: YouTube serves different page variants from one request to the next.
async function getShortPublishedTime(videoId, attempts = 2, useCache = true) {
	if (useCache && dateCache.has(videoId)) return { ...dateCache.get(videoId), reason: null };
	let reason = 'unknown';
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			const url = `https://www.youtube.com/watch?v=${videoId}`;
			const { status, body } = await fetchPage(url);

			const found = extractPublishDate(body);
			if (found) {
				const text = isoToLabel(found.iso);
				if (text) {
					const d = { text, iso: found.iso, source: found.source };
					rememberDate(videoId, d);
					return { ...d, reason: null };
				}
			}

			// Fallback: the visible date block in ytInitialData.
			const data = extractInitialData(body, status);
			const contents =
				data.contents?.twoColumnWatchNextResults?.results?.results?.contents || [];
			const info = contents.find((c) => c?.videoPrimaryInfoRenderer)?.videoPrimaryInfoRenderer;
			const text = info?.dateText?.simpleText || info?.dateText?.runs?.[0]?.text || null;
			if (text) {
				const d = { text, iso: null, source: 'dateText' };
				rememberDate(videoId, d);
				return { ...d, reason: null };
			}
			reason = info
				? 'no publishDate in page and no dateText'
				: 'no publishDate in page and no videoPrimaryInfoRenderer';
		} catch (error) {
			reason = error.message;
		}
		if (attempt < attempts) await sleep(400);
	}
	console.warn(`[YT SHORT TIME] no date for ${videoId} after ${attempts} tries: ${reason}`);
	return { text: null, iso: null, source: null, reason };
}

function isShortMembersOnly(reel) {
	const secondaryText = reel?.overlayMetadata?.secondaryText?.content ?? '';
	return /members only/i.test(secondaryText);
}

function normalizeShort(item) {
	const vm = item?.richItemRenderer?.content?.shortsLockupViewModel;
	if (!vm) return null;
	const videoId = vm.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId;
	if (!videoId) return null;
	return {
		videoId,
		title: vm.overlayMetadata?.primaryText,
		overlayMetadata: vm.overlayMetadata,
		accessibilityText: vm.accessibilityText,
	};
}

// How many top-of-grid candidates to actually verify by fetching a real
// date. Higher = more accurate, but more requests per check.
const CANDIDATE_POOL_SIZE = 4;

async function resolveMostRecent(candidates) {
	const pool = candidates.slice(0, CANDIDATE_POOL_SIZE);

	// One watch page at a time: each is 1-2 MB of HTML plus a multi-MB JSON
	// parse, so running them in parallel multiplied peak memory by the pool size.
	const resolved = [];
	for (let i = 0; i < pool.length; i++) {
		const d = await getShortPublishedTime(pool[i].videoId);
		resolved.push({
			...pool[i],
			_index: i,
			_publishedTime: d.text,
			_publishedAt: d.iso,
			_parsedDate: d.iso ? new Date(d.iso) : parseYouTubeDate(d.text),
		});
	}

	const winner = pickMostRecent(resolved.filter((r) => r._parsedDate));
	if (!winner) throw new Error('could not read a publish date for any of the top shorts.');

	// A short listed ahead of the winner whose date we could not read might be the
	// real newest one. Reporting an older short instead is what made the latest id
	// flip between checks, so refuse to answer rather than guess.
	const unverifiedAhead = resolved.find((r) => !r._parsedDate && r._index < winner._index);
	if (unverifiedAhead) {
		throw new Error(
			`could not verify the date of newer-listed short ${unverifiedAhead.videoId}; ` +
			`not reporting older ${winner.videoId}.`,
		);
	}
	return winner;
}

async function checkShort(channelID, mode = true) {
	const yt_url = buildYouTubeURL(channelID, 'shorts');
	let response = {
		title: null,
		url: null,
		publishedTime: null,
		publishedAt: null,
		videoId: null,
		isMembersOnly: false,
		latestIsMembersOnly: false,
		warning: null,
	};

	try {
		const { status, body } = await fetchPage(yt_url);
		const data = extractInitialData(body, status);

		const grid = data.contents?.twoColumnBrowseResultsRenderer?.tabs?.find(
			(t) => t?.tabRenderer?.title === 'Shorts',
		)?.tabRenderer?.content?.richGridRenderer?.contents;

		const reels = (grid || []).map(normalizeShort).filter(Boolean);
		const resolvedMode = mode === true ? 'public' : mode === false ? 'all' : mode;

		let chosenReel = null;

		if (resolvedMode === 'public') {
			const publicReels = reels.filter((r) => !isShortMembersOnly(r));
			if (!publicReels.length) return response;
			chosenReel = await resolveMostRecent(publicReels);
		} else if (resolvedMode === 'membersOnly') {
			const membersReels = reels.filter((r) => isShortMembersOnly(r));
			const { latestIsMembersOnly, ...clean } = response;
			response = clean;
			if (!membersReels.length) {
				response.warning = 'No members-only short found in the recent uploads.';
				return response;
			}
			chosenReel = await resolveMostRecent(membersReels);
		} else {
			chosenReel = await resolveMostRecent(reels);
			const latestIsMembersOnly = isShortMembersOnly(reels[0]);
			response.latestIsMembersOnly = Boolean(latestIsMembersOnly);
			if (latestIsMembersOnly) {
				response.warning =
					'The latest short is marked members-only. When allowing members-only results, YouTube page data may still expose limited info; the returned item may be members-only.';
			}
		}

		if (!chosenReel) throw new Error('No short found.');

		const videoId = chosenReel.videoId;
		const title = chosenReel.title?.content || null;

		response.title = title;
		response.url = `https://www.youtube.com/watch?v=${videoId}`;
		response.videoId = videoId;
		response.isMembersOnly = isShortMembersOnly(chosenReel);
		if (chosenReel._publishedTime) {
			response.publishedTime = chosenReel._publishedTime;
			response.publishedAt = chosenReel._publishedAt ?? null;
		} else {
			const d = await getShortPublishedTime(videoId);
			response.publishedTime = d.text;
			response.publishedAt = d.iso;
		}

		return response;
	} catch (error) {
		console.error('[YT SHORTS CHECK ERROR]', error.message);
		return {
			title: 'API ERROR',
			url: null,
			publishedTime: null,
			publishedAt: null,
			videoId: null,
			isMembersOnly: false,
			latestIsMembersOnly: false,
			warning: null,
		};
	}
}

const API_ERROR = () => ({
	title: 'API ERROR',
	url: null,
	publishedTime: null,
	publishedAt: null,
	videoId: null,
	isMembersOnly: false,
	latestIsMembersOnly: false,
	warning: null,
});

const exported = (channelID, mode = true) =>
	coalesce(`short|${channelID}|${mode}`, () => checkShort(channelID, mode), 180000).catch((e) => {
		console.error('[YT SHORTS CHECK ERROR]', e.message);
		return API_ERROR();
	});
exported._debug = { getShortPublishedTime, extractPublishDate, dateCache }; // used by test.js
module.exports = exported;