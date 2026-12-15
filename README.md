# SnapGrab

SnapGrab is a Manifest V3 browser extension for **Google Chrome** and **Mozilla Firefox**. It downloads images, videos and whole galleries from the page you're on. Right-click and choose **Download with SnapGrab**, or press **Alt+Shift+D**. It has dedicated support for **YouTube**, **Instagram**, **X (Twitter)** and **Facebook**, and it can save segmented **HLS / DASH** streams from other sites. With the optional **SnapGrab Helper**, it can also hand a page to **yt-dlp** on your computer, which covers about 1,800 more sites, and save **audio only** (M4A, or MP3 through the helper).

Files go straight into your Downloads folder with no "Save As" prompt. You choose whether everything shares one folder or images and videos are split, and you can also group files by site or username.

---

## Features

| | |
|---|---|
| **Triggers** | A right-click **SnapGrab** submenu and a keyboard shortcut (default `Alt+Shift+D`). In Firefox the main entry is named after what you right-clicked: **Download video**, **Download image**, **Download post (all photos & videos)** on Instagram/X/Facebook posts with several items, or **Download all media on this page**. Chrome can't rename menu entries as they open, so it shows **Download media**. On YouTube the submenu also has **Download audio** and **Download all videos on this page**. |
| **Queue** | Grabs never block each other. A grab on a tab that is still downloading joins the end of that tab's queue, and the progress shows *Video 37 of 40*. Other tabs run their own queues at the same time. |
| **No duplicates** | SnapGrab remembers what it saved (YouTube by video ID, other files by address). Anything already downloaded or already in a queue is skipped, and the toast says how many. If you delete a file from the browser's download list or from disk, it can be downloaded again. Turn this off, or clear the history, under *Skip files already downloaded* in the popup. |
| **Quiet downloads** | In Chrome, Edge, Brave, Vivaldi and other Chromium browsers, SnapGrab hides the browser's download bubble while it is downloading and shows it again when the queue ends (the *Don't pop up the browser's downloads panel* switch in the popup, on by default). Any other download in that time doesn't pop up either. Firefox doesn't let extensions do this: set `browser.download.alwaysOpenPanel` to `false` in `about:config` instead (it affects every download in that Firefox). |
| **YouTube pacing** | In a queue, SnapGrab waits 3–6 seconds between YouTube videos and takes a 30-second break every 15 videos, so long queues are less likely to trip YouTube's bot check (*Sign in to confirm you're not a bot*). That check is YouTube refusing requests from your network for a while (usually a few hours), not a real sign-in requirement. SnapGrab says so plainly, skips the refused video, takes a longer break, and stops the queue after three refusals in a row instead of asking again and again. Refused and untried videos aren't remembered, so grabbing the page again later fetches only what's missing. |
| **History** | The **History** button in the popup lists everything SnapGrab saved, grouped by day, with search and Videos / Audio / Images filters, plus the downloads running right now (with Stop). Each entry can be opened, shown in its folder, its path copied, its source page reopened, or removed from the list. Firefox shows it as a sidebar (View → Sidebar → SnapGrab), Chrome and Edge as a side panel, Firefox for Android as a page. Clearing the list never deletes files. |
| **Download list** | SnapGrab's downloads stay in the browser's download list by default, which is what lets History open them. Turn on *Keep SnapGrab downloads out of the browser's download list* to remove finished ones from it instead: the files stay in your Downloads folder, but History can then only copy their path, and SnapGrab can't tell when you delete one, so it still counts as downloaded (use *Forget download history* to get it again). |
| **Progress** | Each video shows its percentage, size and speed, for example *Video 1 of 9 · 68% · 17.0 of 25.0 MB · 3.2 MB/s*. HLS/DASH streams from other sites show the size received so far, because their total isn't known up front. |
| **Closing the tab** | While SnapGrab is scanning or downloading for a tab, closing or reloading it shows the browser's *Leave page?* warning. If you close it anyway, the queue keeps going: SnapGrab keeps itself awake without the page. It gets YouTube links through another open YouTube tab. If there isn't one, it opens a small YouTube page in a background tab and closes it when the queue ends; YouTube refuses these requests when they come from the extension itself. A system notification says when the queue is done. |
| **Cancel** | The progress toast has a **Cancel** button, and the popup shows **Stop downloads** while the tab has a queue. Stopping drops everything still waiting, aborts the video being downloaded (no partial file is saved), and reports what was saved, for example *Stopped. Saved 3 of 9; the rest were cancelled.* Cancelled items aren't remembered, so you can grab them again. Cancelling one of SnapGrab's downloads in the browser's Downloads panel cancels only that file. Streamed videos are assembled inside the extension and handed to the browser only when complete, so the panel only sees them for an instant: use SnapGrab's Cancel for those. |
| **High-res extraction** | For each image, SnapGrab picks the largest `srcset` / `<picture>` candidate and checks lazy-load attributes (`data-src`, `data-srcset`, `data-zoom-image` and similar). It prefers a link to the full-size file over the thumbnail and upgrades Twitter/X images to `name=orig`. It also collects `<video>` sources and OpenGraph / Twitter-card / JSON-LD media. |
| **Galleries & carousels** | If you right-click an item inside a carousel, slider, lightbox or gallery, SnapGrab downloads the whole gallery. It clicks the carousel's **Next** button to load slides that haven't appeared yet and stops at the last slide or when the carousel loops. Items found twice are only downloaded once. |
| **Instagram** | Posts, carousels, reels and stories are read through Instagram's own web API, using your logged-in session. That returns every slide at full resolution, and videos with audio. Right-click a post, or a thumbnail in a profile grid, to get the whole post. The shortcut grabs the post you're viewing or the one most visible in your feed. If the API is unavailable, SnapGrab steps through the carousel on the page instead. |
| **X (Twitter)** | SnapGrab reads the full-quality media from the data X has already loaded for the post. That gives photos at original size (`name=orig`) and videos as the highest-bitrate `.mp4` with audio, not the HLS stream. Right-click a post to get every photo or video in it. The shortcut grabs the post you're viewing or the one most visible in your timeline. If the post data isn't available (for example in a tab opened before SnapGrab was installed), it uses X's public embed data instead. |
| **Facebook** | Videos and reels download as Facebook's own HD (or SD) `.mp4` with audio, and photos at the largest size Facebook provides. SnapGrab reads these from the data Facebook embeds in the page and loads as you scroll. Right-click a post to get all of its photos and videos. If a video isn't in that data, SnapGrab falls back to stream capture. |
| **YouTube** | Videos download as a single `.mp4` with audio, named `Title [videoId].mp4`. SnapGrab uses the same approach as yt-dlp: it asks YouTube's player API for the video using the visionOS client, which returns plain stream URLs with no signature or PO-token challenge. It then downloads the best H.264 (or AV1) video stream and the best AAC audio stream in 10 MB ranged chunks and merges them into one MP4 inside the extension, with no ffmpeg needed. If that client refuses a video (YouTube's "made for kids" videos), SnapGrab retries with yt-dlp's iOS Producer client. YouTube never needs yt-dlp or the helper. Right-click a thumbnail to get that video. Anywhere else on a watch or Shorts page you get the video being watched; the page's thumbnails are never saved. On the home page, a channel, search results or a playlist, you get every video on the page, one after another, after a confirmation. The quality cap is set in the popup. |
| **HLS / DASH streams** | On sites whose player streams `.m3u8` (HLS) or `.mpd` (DASH) segments, SnapGrab reads the manifest the player loaded, picks the best rendition up to your quality cap, downloads every segment and assembles the file. Fragmented-MP4 video and audio are merged into one `.mp4`. Streams with video and audio muxed in MPEG-TS are saved as one `.ts` file. TS streams with separate audio are saved as two files. |
| **Audio only** | On YouTube, choose **SnapGrab → Download audio** from the right-click menu, or click **Audio** in the popup. SnapGrab saves the original audio stream as `.m4a` by itself. The option only appears on YouTube. |
| **SnapGrab Helper (optional)** | A small Python program that lets SnapGrab use your locally installed **yt-dlp**. In the default mode, SnapGrab only uses it when it can't download something itself. You can also send all streaming video through it, or turn it off. If yt-dlp doesn't recognise a page, SnapGrab gives it the HLS/DASH stream it captured from the player, so yt-dlp can still save it. It works in Chrome, Edge, Brave, Vivaldi, Chromium and Firefox. See *SnapGrab Helper* below. |
| **Streaming videos** | Some players load video from a `blob:` URL. To handle these, a `webRequest` listener records the real `.mp4`/`.webm` file each tab loads and uses it in place of the blob. Byte-range parameters are stripped so you get the whole file. |
| **Status toasts** | A small toast in the corner of the page shows the scan, the download progress (for example *"SnapGrab: Downloading 4 gallery items…"*, or the percentage and megabytes of a stream) and the result. |
| **Folder routing** | Downloads use `downloads.download` with `conflictAction: "uniquify"`, so existing files are never overwritten. |

### Where files are saved

| Mode | Example path |
|---|---|
| Single folder | `Downloads/SnapGrab/photo.jpg` |
| Separate folders | `Downloads/SnapGrab/Images/photo.jpg`, `Downloads/SnapGrab/Videos/clip.mp4` |
| + Group by site / username | `Downloads/SnapGrab/Images/instagram.com/natgeo/natgeo_C1a2B3c4D5e_01.jpg` |

You can rename the base folder (`SnapGrab`) in the popup, including nested paths such as `Media/SnapGrab`.

---

## Project structure

```
snapgrab/
├── manifest.json        MV3 manifest (Chrome service worker + Firefox event page, gecko settings)
├── background.js        Context menu, shortcut, stream capture, download routing, progress tracking
├── content.js           Media extraction, gallery/carousel walking, Instagram/X/Facebook support, toast UI
├── hook.js              Page-world script on X and Facebook that records media URLs from the site's own API responses (read-only)
├── engine/
│   ├── streams.js       YouTube / HLS / DASH: format choice, ranged and segment downloads
│   └── mp4.js           Merges fragmented-MP4 video + audio into one MP4 (replaces ffmpeg)
├── offscreen/           Chrome only: offscreen document that runs the engine (service workers can't create blob URLs)
├── helper/              Optional SnapGrab Helper (yt-dlp bridge)
│   ├── snapgrab_helper.py   Native-messaging host; runs yt-dlp and streams progress back
│   ├── install.ps1          Windows: registers the helper for Chrome/Edge/Brave/Vivaldi/Chromium/Firefox (current user)
│   └── install.sh           macOS / Linux equivalent
├── popup/
│   ├── popup.html       Settings & "Grab" button
│   ├── popup.css
│   └── popup.js
├── icons/               icon16.png, icon48.png, icon128.png
└── tools/make_icons.py  Regenerates the icons (pure Python, no dependencies)
```

There's no build step. The folder loads into either browser as it is.

---

## Install

Firefox: get SnapGrab from [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/aa77f6e38268434b8019/). Chrome, Edge and Brave: download it from the [Releases page](https://github.com/edgepixeltech/snapgrab/releases/latest).

### Mozilla Firefox (142 or newer): from Firefox Add-ons, updates itself

1. Open [SnapGrab on Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/aa77f6e38268434b8019/) and click **Add to Firefox**.
2. Firefox asks to add SnapGrab. Click **Add**.
3. Open the SnapGrab popup. If it shows *"SnapGrab needs access to all sites"*, click **Grant access**.

Firefox installs new versions automatically. If you installed SnapGrab from GitHub earlier, it moves to the store version by itself.

### Google Chrome, Edge, Brave and other Chromium browsers

1. On the Releases page, download **`snapgrab-<version>-chromium.zip`** and extract it to a folder you'll keep (don't delete it afterwards: the browser loads SnapGrab from there).
2. Open **`chrome://extensions`** (Edge: `edge://extensions`).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the extracted folder (the one that contains `manifest.json`).
5. Optional: pin SnapGrab from the puzzle-piece icon in the toolbar.

To update: extract the new zip over the same folder, then click the reload icon ⟳ on the SnapGrab card.

### For developers: load from source

#### Google Chrome (and Edge, Brave, other Chromium browsers)

1. Open **`chrome://extensions`**.
2. Turn on **Developer mode** (toggle in the top-right corner).
3. Click **Load unpacked**.
4. Select the `snapgrab` folder (the one that contains `manifest.json`).
5. Optional: click the puzzle-piece icon in the toolbar and **pin** SnapGrab.

To update after you change the code, click the reload icon ⟳ on the SnapGrab card in `chrome://extensions`, then reload any tabs that were already open.

#### Mozilla Firefox (142 or newer)

1. Open **`about:debugging#/runtime/this-firefox`**.
2. Click **Load Temporary Add-on…**.
3. Select the `manifest.json` file inside the `snapgrab` folder.
4. Open the SnapGrab popup. If it shows *"SnapGrab needs access to all sites"*, click **Grant access**. Firefox can treat MV3 host permissions as opt-in, and SnapGrab needs them to read pages and capture video streams. You can also allow it under `about:addons` → SnapGrab → **Permissions**.

A temporary add-on is removed when Firefox closes; install SnapGrab from Firefox Add-ons to keep it.

#### Making a release

1. Raise `version` in `manifest.json`.
2. Build and submit the Firefox version to addons.mozilla.org (API keys from Developer Hub → Manage API Keys):
   ```powershell
   $env:WEB_EXT_API_KEY='user:...'; $env:WEB_EXT_API_SECRET='...'
   powershell -ExecutionPolicy Bypass -File tools\release.ps1 -Listed
   ```
   Mozilla reviews it; Firefox users get it through the store's automatic updates once it's approved. The listing text is in `tools\amo-metadata.json`. The script also writes `snapgrab-<version>-chromium.zip` and `snapgrab-helper-<version>.zip` to `dist\`.
3. Create a GitHub release tagged `v<version>` with the Chromium and helper zips (and the store-signed `.xpi`, if you like).

`updates.json` only serves Firefox copies installed from GitHub before SnapGrab moved to the store (up to 1.9.0): their last update is 1.9.1 from the store, after which the store updates them.

---

## Using SnapGrab

| You do | SnapGrab downloads |
|---|---|
| Right-click an **image or video** | That item. If it's inside a gallery or carousel, the whole gallery. |
| Right-click an Instagram **post** or **profile-grid thumbnail** | Every image and video in that post |
| Right-click empty space on a page, or press **Alt+Shift+D** | All qualifying media on the page, including carousels currently on screen |
| Right-click a post on **X** or **Facebook** | Every photo and video in that post |
| Right-click a **YouTube** thumbnail, or anywhere on a watch page | That video as one `.mp4` with audio |
| **Download all videos on this page** on YouTube, or a grab on a YouTube list page | Every video on the page (a playlist's own list when there is one), after you confirm |
| Grab on a page whose video player streams HLS/DASH | The stream, assembled into one file (play it for a few seconds first) |
| **Download audio** on YouTube, or **Audio** in the popup | Only the audio, as the original `.m4a` stream. Offered on YouTube only |
| Grab on a page SnapGrab can't read itself, with the helper installed | yt-dlp downloads it (progress shows on the page) |
| Press **Alt+Shift+D** on Instagram, X or Facebook | The post you're viewing, or the one most visible in your feed |
| Click **Grab media from this tab** in the popup | Same as the shortcut |

If a page scan finds more items than the **Ask before more than** limit (default 40), SnapGrab asks you to confirm first. Set the limit to `0` to never ask. Images smaller than **Skip images under** (default 100 px on both sides) are ignored, which filters out icons and avatars. **Streamed video quality** (default 1080p) caps the resolution SnapGrab picks for YouTube, HLS and DASH.

Long streams take a while: keep the tab open until the toast says it's done. Streams are assembled in memory, so the limit is 3 GB per video.

---

## SnapGrab Helper (optional, yt-dlp)

SnapGrab works on its own, YouTube included. The helper adds other sites yt-dlp supports and sites that need you to be signed in. The browser starts it only when SnapGrab needs it.

**Windows setup:**

1. Install Python 3 from [python.org](https://www.python.org/) if you don't have it. Tick *Add python.exe to PATH*.
2. Install yt-dlp: `winget install yt-dlp.yt-dlp`. According to [Gigazine's walkthrough](https://www.gigazine.net/gsc_news/en/20260707-yt-dlp-python), winget also installs **ffmpeg** (for best quality and MP3) and **Deno** (the JavaScript runtime yt-dlp recommends for YouTube); I haven't checked winget's own package listing. If yt-dlp later reports ffmpeg or Deno as missing, install them with `winget install yt-dlp.FFmpeg` and `winget install --id=DenoLand.Deno`. `pip install -U yt-dlp` also works.
3. Right-click `helper\install.ps1` → **Run with PowerShell**, or run `powershell -ExecutionPolicy Bypass -File helper\install.ps1`. It registers the helper for your Windows user only, so no admin rights are needed. It also works out Chrome's ID for the unpacked extension from its folder path. If you loaded SnapGrab from a different folder, add `-ExtensionId <id>`; the popup shows the ID.
4. Restart the browser. The popup's **SnapGrab Helper** card should show *Connected · yt-dlp …*.

**macOS / Linux:** `sh helper/install.sh --extension-id <id from the popup>`. Firefox doesn't need the ID.

**Settings:**

- **Use the helper.** Options are *When SnapGrab can't download it itself* (default), *For all streaming video*, or *Never*.
- **Use this site's login.** This is off by default, and turning it on asks for the optional *cookies* permission. When it's on, SnapGrab hands yt-dlp the current site's cookies in a temporary file, which the helper deletes when yt-dlp finishes. Sites such as Vimeo, Instagram and Facebook need this. YouTube cookies are never sent, because with cookies yt-dlp has to use YouTube clients that need extra tokens. yt-dlp's own `--cookies-from-browser` can't read Chrome's cookies on Windows any more, which is why SnapGrab passes them itself.

**Where files go.** Helper downloads go into the same `SnapGrab/…` folders, but inside your system's Downloads folder (yt-dlp writes them directly), not the browser's download location if you changed it. To change this, create `helper/helper_config.json` with `{"downloads": "D:\\Media"}`. The same file can set `"ytdlp"` or `"ffmpeg"` to point at specific executables.

**Safety.** The browser can only ask the helper to download an `http(s)` page with a fixed set of options. It can't pass command-line arguments, and files can't be written outside the Downloads folder. Only SnapGrab's extension IDs may connect. To remove the helper, run `install.ps1 -Uninstall` or `install.sh --uninstall`.

---

## Customising the keyboard shortcut

**Chrome:** open **`chrome://extensions/shortcuts`**, find *SnapGrab*, click the pencil icon next to *"Download media / full gallery from the active tab"* and press a new key combination. You can also choose whether it works only in Chrome or globally.

**Firefox:** open **`about:addons`**, click the gear icon ⚙ → **Manage Extension Shortcuts**, find *SnapGrab* and type a new combination.

The popup's **Change** button opens the right page in either browser (Firefox 137+; older versions show these instructions instead). If `Alt+Shift+D` is already used by another extension, the browser leaves SnapGrab's shortcut blank. The popup then shows *Not set* until you assign one.

---

## Limitations

- **YouTube can change.** YouTube support depends on the visionOS player client that yt-dlp currently uses by default. If YouTube starts requiring signatures or PO tokens for that client, the client values in `engine/streams.js` and `content.js` must be updated to follow yt-dlp. Age-restricted, members-only and private videos aren't available without sign-in and are refused. Grabbing many videos quickly can make YouTube rate-limit you for a while; SnapGrab reports this instead of retrying. The Chrome Web Store doesn't allow YouTube downloaders, so this build is for loading unpacked.
- **No DRM or encrypted streams.** Netflix, Disney+, Spotify and other DRM-protected services can't be downloaded, and SnapGrab never tries. Encrypted HLS (`#EXT-X-KEY`) is refused as well.
- **No live streams.** Live and still-running HLS/DASH streams are refused; only finished videos are saved.
- **The helper needs a one-time install.** Browsers don't let extensions run programs, so yt-dlp can only be used through the helper. A file that yt-dlp has already downloaded is skipped, and the toast says *Already saved*.
- **Chrome may restart SnapGrab's background worker.** In testing, several downloads failing at once (for example broken image links) made Chrome restart the worker. Downloads that had already started still finish, and the page toast says the job was interrupted. Grab again for anything missing. If this happens during a helper download, yt-dlp is stopped too.
- **Facebook changes often.** Facebook support depends on how Facebook currently structures its page data. Some videos only exist as split video/audio streams; for those, SnapGrab can't produce a file with sound.
- **Blob videos must play first.** For players that use `blob:` URLs, play the video for a few seconds before grabbing, so SnapGrab can capture the real file. If it can't, the toast tells you to do this.
- **Browser pages are off-limits.** Browsers don't let extensions read their own pages: `chrome://`, `about:`, the Chrome Web Store and addons.mozilla.org.
- **Reload tabs after installing or updating.** X and Facebook tabs that were already open still work. Reloading them lets SnapGrab see all the post data they load.
- **Instagram can change.** The Instagram API path depends on Instagram's current web client. If Instagram changes it, SnapGrab falls back to stepping through the carousel on the page.
- **Respect copyright and site terms.** Only download media you have the right to save.

## Regenerating the icons

```
python tools/make_icons.py
```
