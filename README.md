# Free YouTube Downloader for Chrome, Brave & Edge

A free, open-source browser extension that downloads YouTube videos, audio and subtitles in
every available quality, up to 4K/8K, HDR and 60 fps. It works through **your own signed-in
YouTube session**, so age-restricted and unlisted videos your account can watch download too.

No server, no account, no tracking: everything happens in your browser.

<p align="center"><img src="docs/screenshot.png" width="400" alt="Extension popup"></p>

## Features

- **Video in every quality**, merged with the matching audio into MP4, WebM or MKV without
  re-encoding. One row per resolution, with a switch to pick the codec (H.264, VP9, AV1).
- **One click "Best quality"** and **"Audio only"** buttons.
- **Audio only** (AAC to `.m4a`, Opus to `.webm`), including dubbed and multi-language tracks.
- **Subtitles** as SRT, WebVTT, plain-text transcript or JSON, manual or auto-generated, with
  optional auto-translation. "All tracks" saves every language.
- **Extras**: best-quality thumbnail, description, a metadata `.json`, and the raw stream URLs.
- **Live progress** right on the row you clicked, plus a downloads bar with speed, cancel,
  retry and "show in folder".
- Files are named from a template and saved into a folder in your Downloads directory.
- Light and dark theme.

## Install

The extension is not in a web store yet. Install it in Developer mode, either from a ready-made
release or by building it yourself.

### Option 1: download a release (easiest)

1. Download the latest `free-youtube-downloader-vX.Y.Z.zip` from the
   [Releases page](https://github.com/MoE1N/Free-Youtube-Downloader-for-Chrome-Brave-Edge/releases/latest).
2. Unzip it into a folder you will keep (the browser loads the extension from there, so don't
   delete or move it afterwards).
3. Open `chrome://extensions`, `brave://extensions` or `edge://extensions`.
4. Turn on **Developer mode** (top right in Chrome and Brave, left sidebar in Edge).
5. Click **Load unpacked** and choose the unzipped folder (the one containing `manifest.json`).
6. Open a YouTube video and click the extension icon. Pin it from the puzzle-piece menu for
   quick access.

To update, unzip the new release over the same folder and press the reload button on the
extension card.

### Option 2: build from source

```bash
git clone https://github.com/MoE1N/Free-Youtube-Downloader-for-Chrome-Brave-Edge.git
cd Free-Youtube-Downloader-for-Chrome-Brave-Edge
npm install
npm run build
```

Then follow steps 3 to 6 above, choosing the `dist` folder.

For the best results, be signed in to YouTube (see [Limitations](#limitations)).

## Development

- `npm run watch` rebuilds on every change. Press the reload button on the extension card after
  a rebuild.
- `npm run package` builds a zip of `dist/` locally.
- To open the UI in a full tab for debugging:
  `chrome-extension://<extension id>/popup.html?tab=<YouTube tab id>`.

## How it works

```
popup ──▶ content script (extractor.js, runs inside the youtube.com tab)
            │  youtubei.js asks InnerTube for the formats. Requests are same-origin, so the
            │  browser sends your cookies and youtubei.js signs them with SAPISIDHASH.
            │  It borrows the video-bound PO token that YouTube's own player sends with its
            │  caption requests (loading captions briefly if needed, without playing), and
            │  adds it to the stream URLs. Without it YouTube serves only ~1 minute.
            │  Video-only, audio-only and combined streams may come from different clients;
            │  each kind is accepted only if a read at 75% of the file succeeds.
            ▼
          service worker (background.js) ──▶ offscreen document (offscreen.js)
                                               ├─ sandbox.html: evaluates the signature / "n"
                                               │  decipher code taken from YouTube's player
                                               ├─ downloads streams in 8 MB ranged chunks,
                                               │  4 in parallel, into the private file system
                                               └─ merges with Mediabunny, hands back a blob URL
          service worker ──▶ chrome.downloads saves the file, then temp files are deleted
```

| File | Role |
| --- | --- |
| `src/extractor.js` | Session setup with your cookies, format extraction, subtitle fetching |
| `src/background.js` | Message routing, job state, offscreen lifecycle, saving files |
| `src/offscreen.js` | Chunked downloader and job runner |
| `src/mux.js` | Lossless merge/remux (Mediabunny) |
| `src/sandbox.js` | Isolated evaluator for YouTube's decipher snippet |
| `src/subtitles.js` | json3 to SRT / VTT / text conversion |
| `src/popup.js` | UI |

### Security notes

- Your cookies never leave the youtube.com tab: InnerTube calls are made from the page itself.
  Nothing is sent to any third-party server.
- The code taken from YouTube's player runs only in a sandboxed page with an opaque origin, no
  extension APIs and `connect-src 'none'`, so it cannot read cookies or make requests.

## Settings (gear icon)

- **Folder / file name template**: `{title}`, `{id}`, `{author}`, `{date}`.
- **Preferred codec**: "Most compatible" (H.264 first) or "Smallest files" (AV1, then VP9).
- **Merged container**: Auto picks MP4 when the audio is AAC and WebM for VP9/AV1 + Opus.
  Force MP4 if your player prefers it (VP9/AV1/Opus in MP4 plays in modern players).
- **Clients**: the InnerTube client order. If YouTube changes something, reordering often helps.
  Default: `WEB_CREATOR, IOS, MWEB, ANDROID_VR, TV, WEB_EMBEDDED`.

  | Client | Session | Notes (tested December 2026) |
  | --- | --- | --- |
  | `WEB_CREATOR` | signed in only | Every quality up to 4K, age-restricted works, full streams with the borrowed PO token. |
  | `IOS`, `ANDROID_VR`, `VISIONOS` | always guest | Reject account auth; streams stop after ~1 minute (the web PO token does not apply). |
  | `TV` | signed in | Currently returns "The page needs to be reloaded." |
  | `MWEB`, `WEB` | either | SABR-only, except the combined 360p stream, which downloads in full. |

  In short: **sign in to YouTube** for every quality. As a guest you get the 360p file.
- **Use my signed-in session**: turn off to fetch as a guest.

## Limitations

- YouTube changes its internals often. If downloads break, update `youtubei.js`
  (`npm install youtubei.js@latest && npm run build`) and try another client order.
- The PO token is borrowed from the player's caption request, so a video without any captions
  (not even auto-generated) falls back to the 360p file.
- Signed out, only the combined 360p stream downloads in full.
- Live streams are not supported while live (download once the broadcast has ended).
- Purchased movies and other DRM-protected content cannot be downloaded.
- Large files are written to the browser's private storage before being saved, so you need
  free disk space of roughly twice the video size while merging.

## Releasing

Releases are built by GitHub Actions ([`.github/workflows/release.yml`](.github/workflows/release.yml)).
Push a version tag and the workflow builds the extension, stamps the version into
`manifest.json`, and attaches the zip to a new GitHub release:

```bash
git tag v1.0.0
git push origin v1.0.0
```

You can also run the **Release** workflow by hand from the Actions tab and enter a version.
Every push and pull request is built too, with the result kept as a workflow artifact.

## Contributing

Issues and pull requests are welcome. YouTube changes often, so reports with the video ID,
browser, whether you were signed in, and the error shown in the popup are the most useful.

## Disclaimer

This project is not affiliated with, endorsed by or sponsored by YouTube or Google. Download
only content you have the right to save, and respect YouTube's Terms of Service and creators'
rights.

## License

[MIT](LICENSE). Built on [youtubei.js](https://github.com/LuanRT/YouTube.js) (MIT) and
[Mediabunny](https://github.com/Vanilagy/mediabunny) (MPL-2.0).
