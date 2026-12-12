const needle = require('needle');

const BROWSER_UA =
	'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// needle's own defaults have NO response/read timeout, so a stalled YouTube
// connection stays open (and keeps buffering) forever. These make needle abort
// the socket itself, which a caller-side Promise.race timeout can never do.
function defaultFetchOptions() {
	return {
		follow_max: 3,
		// Close the socket after every response so connections can never pile up.
		connection: 'close',
		open_timeout: 8000,
		response_timeout: 10000,
		read_timeout: 12000,
		headers: {
			'User-Agent': BROWSER_UA,
			'Accept-Language': 'en-US,en;q=0.9',
			// No compression: needle 3.5.0 instantiates its Gunzip/Brotli decoders without
			// `new`, which Node 26 flags as DEP0184 and plans to turn into an error.
			'Accept-Encoding': 'identity',
			// Best-effort: skips the EU-style consent interstitial some IPs get.
			Cookie: 'CONSENT=YES+1; SOCS=CAI',
		},
	};
}

async function fetchPage(url, overrides = {}) {
	const res = await needle('get', encodeURI(url), { ...defaultFetchOptions(), ...overrides });
	const body =
		typeof res.body === 'string'
			? res.body
			: Buffer.isBuffer(res.body)
				? res.body.toString('utf8')
				: '';
	return { status: res.statusCode, body };
}

// Pulls the JSON object that follows `marker` out of a page by matching braces (string-aware),
// so it does not depend on what comes after the object.
function extractJsonAfter(body, marker) {
	const start = body.indexOf(marker);
	if (start === -1) return null;
	const jsonStart = start + marker.length;
	let depth = 0,
		inString = false,
		escape = false;
	for (let i = jsonStart; i < body.length; i++) {
		const ch = body[i];
		if (escape) {
			escape = false;
			continue;
		}
		if (ch === '\\') {
			escape = true;
			continue;
		}
		if (ch === '"') {
			inString = !inString;
			continue;
		}
		if (inString) continue;
		if (ch === '{') depth++;
		else if (ch === '}') {
			depth--;
			if (depth === 0) return body.slice(jsonStart, i + 1);
		}
	}
	return null;
}

const INITIAL_DATA_MARKERS = [
	'var ytInitialData = ',
	'window["ytInitialData"] = ',
	"window['ytInitialData'] = ",
	'window.ytInitialData = ',
	'ytInitialData = ',
];

function extractInitialData(body, status) {
	// Fast path: the layout YouTube serves almost all the time.
	const match = body.match(/var ytInitialData = (.*?);<\/script>/s);
	if (match) {
		try {
			return JSON.parse(match[1]);
		} catch {
			// fall through to the tolerant path
		}
	}

	// Tolerant path: other assignment styles, or extra code after the object.
	for (const marker of INITIAL_DATA_MARKERS) {
		const json = extractJsonAfter(body, marker);
		if (!json) continue;
		try {
			return JSON.parse(json);
		} catch {
			// try the next marker
		}
	}

	let reason = `HTTP ${status}`;
	if (/consent\.(youtube|google)\.com/.test(body)) reason += ', consent wall';
	else if (/unusual traffic|\/sorry\//i.test(body)) reason += ', bot check';
	else if (!body) reason += ', empty body';
	else {
		reason += `, ${body.length} bytes`;
		const title = body.match(/<title>([^<]{0,60})/)?.[1];
		if (title) reason += `, title ${JSON.stringify(title)}`;
		const at = body.indexOf('ytInitialData');
		reason +=
			at === -1
				? ', no "ytInitialData" anywhere in page'
				: `, "ytInitialData" at ${at}: ${JSON.stringify(body.slice(Math.max(0, at - 15), at + 50))}`;
	}
	throw new Error(`Could not find ytInitialData. [${reason}]`);
}

// If the same check is already running, share its result instead of starting
// another full page download + parse. Entries are always released (settle or
// hard deadline) so a hung request can never wedge later calls.
const inflight = new Map();
function coalesce(key, fn, deadlineMs = 120000) {
	if (inflight.has(key)) return inflight.get(key).then((r) => ({ ...r }));

	let timer;
	const work = Promise.resolve().then(fn);
	const deadline = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error('check exceeded hard deadline')), deadlineMs);
		timer.unref?.();
	});
	const p = Promise.race([work, deadline]).finally(() => {
		clearTimeout(timer);
		inflight.delete(key);
	});
	inflight.set(key, p);
	return p.then((r) => ({ ...r }));
}

function buildYouTubeURL(channelID, type = 'videos') {
	channelID = channelID.trim();
	const base = 'https://www.youtube.com';

	if (channelID.startsWith('youtube.com') || channelID.startsWith('www.youtube.com')) {
		channelID = `https://${channelID}`;
	}

	if (channelID.startsWith('http')) {
		try {
			const url = new URL(channelID);
			let path = url.pathname.replace(/\/+$/, '');

			if (!path.startsWith('/')) path = `/${path}`;
			return `${base}${path}/${type}`;
		} catch (err) {
			console.warn('[buildYouTubeURL] Invalid URL:', err);
		}
	}

	if (channelID.startsWith('@')) {
		return `${base}/${channelID}/${type}`;
	}

	return `${base}/channel/${channelID}/${type}`;
}

function isMembersOnly(video) {
	if (!video) return false;
	const hasMembersBadge = (video.badges ?? []).some(
		(b) =>
			b.metadataBadgeRenderer?.style === 'BADGE_MEMBERS_ONLY' ||
			b.metadataBadgeRenderer?.style === 'BADGE_STYLE_TYPE_MEMBERS_ONLY' ||
			b.metadataBadgeRenderer?.label === 'Members only',
	);
	return hasMembersBadge;
}

function parseYouTubeDate(text) {
	if (!text || typeof text !== 'string') return null;

	// Absolute format (shorts watch page)
	const absMatch = text.match(/([A-Z][a-z]{2,8}\s+\d{1,2},\s+\d{4})/);
	if (absMatch) {
		const d = new Date(absMatch[1]);
		if (!isNaN(d.getTime())) return d;
	}

	const patterns = [
		{ unit: 'year', regex: /(\d+)\s*(?:years?|yrs?|y)\s*ago/i },
		{ unit: 'month', regex: /(\d+)\s*(?:months?|mos?)\s*ago/i },
		{ unit: 'week', regex: /(\d+)\s*(?:weeks?|wks?|w)\s*ago/i },
		{ unit: 'day', regex: /(\d+)\s*(?:days?|d)\s*ago/i },
		{ unit: 'hour', regex: /(\d+)\s*(?:hours?|hrs?|h)\s*ago/i },
		{ unit: 'minute', regex: /(\d+)\s*(?:minutes?|mins?|m)\s*ago/i },
		{ unit: 'second', regex: /(\d+)\s*(?:seconds?|secs?|s)\s*ago/i },
	];

	const msPerUnit = {
		second: 1000,
		minute: 60 * 1000,
		hour: 60 * 60 * 1000,
		day: 24 * 60 * 60 * 1000,
		week: 7 * 24 * 60 * 60 * 1000,
		month: 30 * 24 * 60 * 60 * 1000,
		year: 365 * 24 * 60 * 60 * 1000,
	};

	for (const { unit, regex } of patterns) {
		const match = text.match(regex);
		if (match) {
			return new Date(Date.now() - parseInt(match[1], 10) * msPerUnit[unit]);
		}
	}

	return null;
}

function pickMostRecent(items) {
	let best = null;
	for (const item of items) {
		if (!best) {
			best = item;
			continue;
		}
		if (
			item._parsedDate &&
			(!best._parsedDate || item._parsedDate.getTime() > best._parsedDate.getTime())
		) {
			best = item;
		}
	}
	return best;
}

module.exports = {
	fetchPage,
	extractInitialData,
	extractJsonAfter,
	coalesce,
	buildYouTubeURL,
	isMembersOnly,
	parseYouTubeDate,
	pickMostRecent,
};