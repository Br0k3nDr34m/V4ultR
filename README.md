# V4ultR

Saves a video stream (direct file, HLS or DASH) and its subtitles into one `.mkv`, then checks the result with ffprobe.

## Requirements

- Node.js 20+
- [yt-dlp](https://github.com/yt-dlp/yt-dlp), [ffmpeg and ffprobe](https://ffmpeg.org/) on your PATH
- For `--page` mode: `npm install` (Playwright). Uses Microsoft Edge on Windows; on other systems run `npx playwright install chromium` once.

## Usage

```
node V4ultR.mjs --media URL --subs FILE_OR_URL --out episode.mkv
node V4ultR.mjs --page URL --out episode.mkv
node V4ultR.mjs --check episode.mkv
```

- `--media` direct video URL, HLS playlist or DASH manifest
- `--subs` `.vtt`, `.srt`, `.ass` or `.ssa` file or URL (leave out to keep embedded subs)
- `--page` opens a browser; play the video and turn subtitles on, then pick the sources in the terminal
- `--check` verifies an existing `.mkv` (1 video, 1 audio, 1+ subtitle tracks)

## Disclaimer

Only use this for content you have the right to download, and follow the terms of the sites you use. DRM-protected streams are not supported.

## License

MIT
