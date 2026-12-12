![npm](https://img.shields.io/npm/dt/%40n8ventures%2Fisyoutubelive?style=flat-square)
![npm version](https://img.shields.io/npm/v/%40n8ventures%2Fisyoutubelive?style=flat-square)
![GitHub issues](https://img.shields.io/github/issues/n8ventures/isyoutubelive?style=flat-square)
![npm bundle size](https://img.shields.io/bundlephobia/min/%40n8ventures%2Fisyoutubelive?style=flat-square)
![NPM License](https://img.shields.io/npm/l/%40n8ventures%2Fisyoutubelive?style=flat-square)

<p align="center">
  <h2 align="center">@n8ventures/isyoutubelive</h2>

Originally created by [Amith VP](https://github.com/amith-vp), maintained and extended by [N8VENTURES](https://github.com/n8ventures).

[![NPM](https://nodei.co/npm/@n8ventures/isyoutubelive.png?compact=true)](https://npmjs.org/package/@n8ventures/isyoutubelive)

NPM Module to check whether YouTube channel is live or not. WITHOUT YOUTUBE API KEY <br>
Return object with live status, video title, video url.

Now also returns latest YouTube channel upload with `checkVideo(channel)` and latest YouTube short with `checkShort(channel)`

## Installation

```bash
npm i @n8ventures/isyoutubelive
```

## Usage

```js
const { checkLive, checkVideo, checkShort } = require('@n8ventures/isyoutubelive');

const channel = '@LinusTechTips'; // Can be Channel ID, @Handle, YT URLs

const liveData = await checkLive(channel);
console.log('Live Data:', liveData);

const videoData = await checkVideo(channel);
console.log('Latest Video:', videoData);

const shortData = await checkShort(channel);
console.log('Latest Short:', shortData);
```

Supported `channel` formats:

```js
'@LinusTechTips';
'UCXuqSBlHAE6Xw-yeJA0Tunw';
'https://www.youtube.com/@LinusTechTips';
'https://www.youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw';
```

`checkLive()` returns

```js
{
  is_live: boolean,
  is_upcoming: boolean,
  title: string,
  url: string | null,
  videoId: string | null,
  startTime: string | null,
}
```

`checkVideo()` returns

```js
{
  title: string,
  url: string,
  publishedTime: string,
  videoId: string,
  isMembersOnly: boolean,
  latestIsMembersOnly?: boolean,
  warning: string | null,
}
```

`checkShort()` returns the same structure as `checkVideo()`, plus an exact timestamp

```js
{
  title: string,
  url: string,
  publishedTime: string,       // e.g. 'Dec 8, 2026'
  publishedAt: string | null,  // exact ISO 8601, e.g. '2026-12-08T10:57:54-08:00'
  videoId: string,
  isMembersOnly: boolean,
  latestIsMembersOnly?: boolean,
  warning: string | null,
}
```

If you want the possibility of including Members Only videos/shorts, you can use `mode=false` meaning it should try to detect Members Only stuff. Due to how YouTube exposes channel data, detection of members-only uploads is not guaranteed in all cases.

```js
await checkVideo(channel, false);
await checkShort(channel, false);
```

`mode='membersOnly'` will only capture Members Only content. However this will not include the `latestIsMembersOnly` field.

```js
await checkVideo(channel, 'membersOnly');
await checkShort(channel, 'membersOnly');
```

More info below

### Members-only mode

When using:

```js
await checkVideo(channel, 'membersOnly');
```

or

```js
await checkShort(channel, 'membersOnly');
```

the returned object will not include:

```js
latestIsMembersOnly;
```

because all returned results are already members-only content.

# Additional information

`warning` contains additional information when the package encounters limitations while detecting content. Otherwise it will be `null`.

`startTime` is an ISO 8601 timestamp and is only available for upcoming streams.

Example:

```js
{
	startTime: '2026-06-17T14:00:00.000Z';
}
```

## Reliability notes

- When YouTube can't be read (timeout, consent wall, bot check, unreadable page) the check returns `title: 'API ERROR'` and logs why. Treat it as "no information" and try again later; it is never a sign that something new was uploaded.
- `checkShort` returns `API ERROR` rather than guess when it can't verify that the newest listed short really is the newest. It never falls back to an older short.
- Every request has connect/response/read timeouts and closes its connection afterwards, so a stalled YouTube response can't pile up in a long-running process.
- Identical checks that overlap in time (same channel and type) share one request.
- A short's publish date is remembered after it is first read, so an unchanged channel only costs one page fetch on later checks.

## Changelog

### 2.3.2
- Fix: `Could not find ytInitialData` on pages where YouTube no longer puts the data in the script itself. These pages store it in a DOM element and load it with `JSON.parse(ytDataEl.textContent)`. The data is now read from that element, including when its text is HTML-entity-encoded. As a last resort, a `<script>` whose content is a bare `{"responseContext"…}` object is also accepted.
- Fix: `ytInitialData = JSON.parse(…)` assignments are no longer mistaken for the data. The object has to start directly after the marker.
- Fix: `checkVideo` and `checkShort` retry once, after a short pause, when a page can't be parsed, since YouTube serves different page variants from one request to the next. Network errors and timeouts are not retried.
- Improved: when a page still can't be read, the error also shows the code around `ytDataEl`, which makes new layout changes easy to diagnose.

### 2.3.1

- Fix: pages where YouTube doesn't use the usual `var ytInitialData = ...;</script>` layout (other assignment style, or extra code after the data) are now parsed instead of failing with `Could not find ytInitialData`.
- When a page still can't be read, the error now includes the page title and what surrounds `ytInitialData`, so the cause is visible in logs.

### 2.3.0

- Fix: `checkShort` could report an older short when a date lookup failed. Dates now come from the watch page's player data (exact timestamp) with the visible date as a fallback, and the check fails closed.
- New: `publishedAt` (ISO 8601) on short results.
- Fix: stalled requests were never aborted (no response/read timeouts), which could accumulate in long-running bots. Added timeouts and `Connection: close`.
- Fix: overlapping identical checks are coalesced into one request.
- Fix: `checkVideo`/`checkShort` now send the same browser headers as `checkLive`; errors say why the page couldn't be read (consent wall, bot check, empty body).
- Fix: avoids Node's `DEP0184` deprecation warning by not requesting compressed responses.
