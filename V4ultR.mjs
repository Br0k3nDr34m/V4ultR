import { spawn } from 'node:child_process';
import { link, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';

const subtitleFormats = new Map([
  ['.vtt', 'webvtt'],
  ['.srt', 'srt'],
  ['.ass', 'ass'],
  ['.ssa', 'ass'],
]);
const maxSubtitleBytes = 16 * 1024 * 1024;

const help = `usage:
  node V4ultR.mjs --media URL --subs FILE_OR_URL --out EPISODE.mkv
  node V4ultR.mjs --page URL --out EPISODE.mkv
  node V4ultR.mjs --check EPISODE.mkv

needs yt-dlp, ffmpeg, ffprobe on PATH. --page also needs playwright
(npm install playwright) + Edge on windows, chromium elsewhere.

--media  direct video url, hls playlist or dash manifest
--subs   vtt/srt/ass/ssa file or url (leave out to keep embedded subs)
--page   opens a browser, play the episode + turn subs on, then come back
         here and pick the video and subs
--out    .mkv file to write
`;

function run(tool, args, { showErrors = true, failOnStderr = false } = {}) {
  return new Promise((res, rej) => {
    const child = spawn(tool, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    child.once('error', (error) => {
      rej(new Error(error.code === 'ENOENT' ? `${tool} not found` : `couldn't start ${tool}`));
    });
    child.once('close', (code) => {
      if (code === 0 && !(failOnStderr && stderr.trim())) res(stdout);
      else rej(new Error(`${tool} failed${code ? ` (${code})` : ''}${showErrors && stderr.trim() ? `: ${stderr.trim()}` : ''}`));
    });
  });
}

function webUrl(input) {
  const url = new URL(input);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('bad url');
  return url;
}

function vttTime(seconds) {
  const ms = Math.round(seconds * 1000);
  const pad = (number, width) => String(number).padStart(width, '0');
  return `${pad(Math.floor(ms / 3600000), 2)}:${pad(Math.floor(ms / 60000) % 60, 2)}:${pad(Math.floor(ms / 1000) % 60, 2)}.${pad(ms % 1000, 3)}`;
}

async function choose(terminal, prompt, choices) {
  if (!choices.length) throw new Error(`nothing found (${prompt})`);
  for (const [index, choice] of choices.entries()) {
    console.log(`  ${index + 1}. ${choice.label.replace(/[\p{Cc}\p{Cf}]/gu, ' ')}`);
  }
  const selected = Number(await terminal.question(`${prompt} [1-${choices.length}] `));
  if (!Number.isInteger(selected) || selected < 1 || selected > choices.length) {
    throw new Error('invalid choice');
  }
  return choices[selected - 1];
}

async function discover(pageUrl, explicitSubtitles) {
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    throw new Error('playwright not installed (npm install playwright)');
  }
  const browser = await chromium.launch({
    headless: false,
    ...(process.platform === 'win32' ? { channel: 'msedge' } : {}),
  });
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const context = await browser.newContext({ acceptDownloads: false });
    const video = new Map();
    const subtitles = new Map();
    const playlistChecks = new Set();
    context.on('response', (response) => {
      if (!response.ok()) return;
      const url = new URL(response.url());
      if (!['http:', 'https:'].includes(url.protocol)) return;
      const type = (response.headers()['content-type'] ?? '').toLowerCase().split(';')[0];
      const extension = extname(url.pathname).toLowerCase();
      const label = `${url.host}${url.pathname}`;
      if (['.m3u8', '.mpd', '.mp4', '.webm', '.mkv'].includes(extension) ||
          ['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'application/dash+xml', 'video/mp4', 'video/webm'].includes(type)) {
        const hls = extension === '.m3u8' || type.includes('mpegurl');
        const dash = extension === '.mpd' || type.includes('dash+xml');
        if (hls || dash || !['.m4s', '.ts', '.cmfv', '.cmfa'].includes(extension)) {
          const choice = {
            url: url.href, rank: dash ? 3 : hls ? 2 : 1,
            label: `${dash ? 'dash' : hls ? 'hls' : 'video'} - ${label}`,
          };
          video.set(url.href, choice);
          const length = Number(response.headers()['content-length']);
          if (hls && length > 0 && length <= 512 * 1024) {
            const check = response.text().then((playlist) => {
              const master = /^#EXT-X-STREAM-INF:/m.test(playlist);
              choice.rank = master ? 3 : 1;
              choice.label = `hls ${master ? 'master' : 'rendition'} - ${label}`;
            }).catch(() => {}).finally(() => playlistChecks.delete(check));
            playlistChecks.add(check);
          }
        }
      }
      const format = subtitleFormats.get(extension) ?? (type === 'text/vtt' ? 'webvtt' : undefined);
      if (format) {
        subtitles.set(url.href, { url: url.href, format, label: `subs - ${label}` });
      }
    });
    const page = await context.newPage();
    await page.goto(webUrl(pageUrl).href, { waitUntil: 'domcontentloaded' });
    await terminal.question('play the episode and turn subs on, then hit enter ');
    await Promise.race([Promise.all([...playlistChecks]), new Promise((ready) => setTimeout(ready, 1500).unref())]);
    const media = await choose(terminal, 'video', [...video.values()]
      .sort((first, second) => second.rank - first.rank));

    if (explicitSubtitles) return { media: media.url };
    const tracks = [];
    for (const frame of page.frames()) {
      const readable = await frame.locator('video').evaluateAll((elements) => elements.flatMap((element) =>
        Array.from(element.textTracks)
          .filter((track) => ['captions', 'subtitles'].includes(track.kind))
          .map((track) => ({
            label: track.label || track.language || 'unlabeled',
            cues: Array.from(track.cues ?? [], (cue) => ({ start: cue.startTime, end: cue.endTime, text: cue.text }))
              .filter((cue) => typeof cue.text === 'string' && Number.isFinite(cue.start) &&
                Number.isFinite(cue.end) && cue.start >= 0 && cue.end > cue.start),
          }))
          .filter((track) => track.cues.length > 0))).catch(() => []);
      tracks.push(...readable);
    }
    const options = tracks.map((track) => ({ ...track, label: `track - ${track.label} (${track.cues.length} cues)` }));
    options.push(...subtitles.values(), { label: 'use embedded subs' });
    const subtitle = await choose(terminal, 'subs', options);
    if (subtitle.cues) {
      const cues = subtitle.cues.sort((first, second) => first.start - second.start).map((cue) =>
        `${vttTime(cue.start)} --> ${vttTime(cue.end)}\n${cue.text.replace(/\r\n?/g, '\n').replace(/\n{2,}/g, '\n')}`);
      return { media: media.url, subtitle: { format: 'webvtt', body: `WEBVTT\n\n${cues.join('\n\n')}\n` } };
    }
    return { media: media.url, subtitle: subtitle.url ? subtitle : undefined };
  } finally {
    terminal.close();
    await browser.close();
  }
}

async function stageSubtitle(staging, requested, discovered) {
  if (!requested && !discovered) return undefined;
  let { body, format, url } = discovered ?? {};
  if (requested) {
    if (/^https?:\/\//i.test(requested)) url = webUrl(requested).href;
    const extension = extname(url ? new URL(url).pathname : requested).toLowerCase();
    format = subtitleFormats.get(extension);
    if (!format) throw new Error('unsupported sub format');
    if (!url) {
      const info = await stat(requested);
      if (!info.isFile() || info.size > maxSubtitleBytes) throw new Error('sub file too big (16 MiB max)');
      body = await readFile(requested);
    }
  }
  if (url) {
    const response = await fetch(webUrl(url), { signal: AbortSignal.timeout(45_000) });
    if (!response.ok || !response.body) throw new Error(`sub download failed (${response.status})`);
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > maxSubtitleBytes) throw new Error('sub download too big (16 MiB max)');
      chunks.push(chunk);
    }
    body = Buffer.concat(chunks);
  }
  const path = join(staging, 'subtitles');
  await writeFile(path, body, { flag: 'wx' });
  return { path, format };
}

async function inspectEpisode(path, expected = {}) {
  const report = JSON.parse(await run('ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file', '-f', 'matroska',
    '-show_streams', '-show_format', '-show_chapters', '-count_packets', '-of', 'json', path,
  ], { failOnStderr: true }));
  const streams = report.streams ?? [];
  const videos = streams.filter((track) => track.codec_type === 'video');
  const audio = streams.filter((track) => track.codec_type === 'audio');
  const subtitles = streams.filter((track) => track.codec_type === 'subtitle');
  if (videos.length !== 1 || videos[0].disposition?.attached_pic || audio.length !== 1 ||
      !subtitles.length || streams.length !== videos.length + audio.length + subtitles.length ||
      streams.some((track) => !(Number(track.nb_read_packets) > 0)) || report.chapters?.length) {
    throw new Error('check failed: wrong tracks');
  }
  const { width, height } = videos[0];
  const duration = Number(report.format?.duration);
  if (!(width > 0 && height > 0 && duration > 0)) throw new Error('check failed: bad size/duration');
  if ((expected.width && expected.width !== width) || (expected.height && expected.height !== height)) {
    throw new Error(`check failed: got ${width}x${height}`);
  }
  if (expected.duration && Math.abs(duration - expected.duration) > Math.max(2, expected.duration * 0.01)) {
    throw new Error('check failed: duration mismatch');
  }
  return `${width}x${height}, ${duration.toFixed(1)}s, ${subtitles.length} sub track(s)`;
}

async function download({ media, page, subs, out }) {
  if ((!media && !page) || (media && page) || !out || extname(out).toLowerCase() !== '.mkv') {
    throw new Error('need --media or --page, and --out file.mkv');
  }
  const destination = resolve(out);
  await mkdir(dirname(destination), { recursive: true });
  if (await stat(destination).then(() => true, (error) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  })) throw new Error('file already exists');

  const source = page ? await discover(page, subs) : { media: webUrl(media).href };
  const staging = await mkdtemp(join(dirname(destination), '.episode-'));
  let audit;
  try {
    const subtitle = await stageSubtitle(staging, subs, source.subtitle);
    console.log('downloading...');
    const metadata = await run('yt-dlp', [
      '--ignore-config', '--no-plugin-dirs', '--use-extractors', 'generic', '--no-playlist',
      '--playlist-items', '1', '--abort-on-unavailable-fragments',
      '--match-filters', '!is_live',
      '--format', 'bv*+ba/b', '--format-sort-force', '--format-sort', 'height,width,fps,vbr',
      '--merge-output-format', 'mkv', '--no-simulate',
      '--print', 'before_dl:%(width)s,%(height)s,%(duration)s',
      '--output', join(staging, 'source.%(ext)s'), '--', source.media,
    ], { showErrors: false });
    const files = (await readdir(staging)).filter((name) => /^source\.[a-z0-9]+$/i.test(name));
    if (files.length !== 1) throw new Error('download failed, check the url');
    const [width, height, duration] = metadata.trim().split(',').map(Number);
    const stagedOutput = join(staging, 'episode.mkv');
    await run('ffmpeg', [
      '-nostdin', '-v', 'error', '-xerror', '-n', '-protocol_whitelist', 'file', '-i', join(staging, files[0]),
      ...(subtitle ? ['-protocol_whitelist', 'file', '-f', subtitle.format, '-i', subtitle.path] : []),
      '-map', '0:V:0', '-map', '0:a:0', '-map', subtitle ? '1:s:0' : '0:s?',
      '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1', '-c', 'copy',
      ...(subtitle?.format === 'webvtt' ? ['-c:s', 'srt'] : []), '-f', 'matroska', stagedOutput,
    ]);
    console.log('checking...');
    audit = await inspectEpisode(stagedOutput, { width, height, duration });
    await link(stagedOutput, destination);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  console.log(`ok (${audit})\nsaved ${destination}`);
}

try {
  const { values } = parseArgs({ options: {
    media: { type: 'string' }, page: { type: 'string' }, subs: { type: 'string' },
    out: { type: 'string' }, check: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help || !Object.keys(values).length) console.log(help);
  else if (values.check) {
    if (Object.keys(values).length !== 1) throw new Error('--check takes no other options');
    console.log(`ok (${await inspectEpisode(resolve(values.check))})`);
  } else await download(values);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
