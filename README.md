# Sift

A quiet, fast, minimalist email client with a formally verified mailbox core written in **Blood** (`wasm32-unknown-unknown`), local **SQLite WebAssembly** caching, and direct browser-to-Gmail OAuth 2.0 sync.

Runs 100% client-side as an installable static PWA (Desktop, iOS, Android) — zero backend mail server.

## Highlights

- **Cohabitating Stacks & Stack Rules:** Five preconfigured, editable Stack Rules (**Waiting on**, **One-time passwords**, **Unsubscribe**, **Same sender**, **New senders**) plus custom rules. Every Stack lives inline chronologically alongside single threads at the timestamp of its newest message across **Pinned**, **Today**, **Yesterday**, **This week**, and **Earlier**.
- **Button-free Swipe Triage & Reader Navigation:** Swipe right to Archive, swipe left to Snooze on individual threads, Stacks, and chronological Section headers. Inside an open email, swipe left/right to move smoothly to the next or previous email. Opening a new sender's email automatically accepts them; archiving unread keeps the email unread and the sender new.
- **Safe HTML Email Rendering & Full Gmail Archive in Done:** Renders HTML emails safely using the browser Sanitizer API (with vendored DOMPurify fallback) in Daylight and Dark Study modes, and gives **Done** full paginated + searchable access to emails archived outside of Sift.
- **Full-Page Zen Compose:** Distraction-free stationery writing canvas with live word-count whisper, `⌘↵` send, and a 5-second Undo-Send bar.
- **Formally Verified in Blood (`pkg/verify`):** Four algebraic state machines (`Email`, `Thread`, `Stack`, `Section`) in [`engine/src/state_machines.blood`](engine/src/state_machines.blood) with exhaustive BFS safety proofs, temporal liveness proofs, mutation tests, and step-by-step conformance proofs against the real Blood reducer in [`engine/src/state_machines_tests.blood`](engine/src/state_machines_tests.blood).
- **Local SQLite Cache:** Threads, messages, preferences, and Stack Rules are stored offline inside your browser using SQLite compiled to WebAssembly (`sql.js`) persisted to IndexedDB (`web/sqlite-cache.js`).
- **Customizable Typography & Accent Colors:** Defaults to **Crisp Sans** (`Inter`), with 4 font pairings (`Crisp Sans`, `Editorial`, `Warm Serif`, `Atelier Mono`), 6 light/dark-tuned accent colors, and Light/Dark appearance.

## Development & Verification

```bash
# Run unit tests + pkg/verify formal proofs, type-check, and lint
cd engine
blood test
blood check
blood lint

# Compile the Blood worker (bsqlite) and UI (blood-web) WebAssembly modules
blood build sift_worker --opt z --target wasm32-unknown-unknown --emit cdylib -o ../web/sift_worker.wasm
blood build sift_ui.root --opt z --target wasm32-unknown-unknown --emit cdylib -o ../web/sift_ui.wasm

# Preview locally
cd ..
node serve.mjs
```

## Connecting Gmail (100% Client-Side OAuth 2.0)

Sift has no backend server: your browser talks directly to Google's Gmail REST API v1 using Google Identity Services OAuth 2.0.

1. In [Google Cloud Console](https://console.cloud.google.com/), enable the **Gmail API**.
2. Open **Google Auth Platform → Clients → Create client → Web application**.
3. Under **Authorized JavaScript origins**, add `https://gerard.space` (and optionally `http://localhost:4173` for local dev).
4. Copy your public Web Client ID and either:
   - Paste it into Sift's onboarding / **Settings & Gmail** dialog, or
   - Set `DEFAULT_GMAIL_CLIENT_ID` in [`web/config.js`](web/config.js) so visitors at `https://gerard.space/sift/` get one-click **Continue with Google**.

## Launch Video (Bloodshot)

Sift's 8-second launch film is authored in Blood using [Bloodshot](https://github.com/anomalyco/bloodshot) ([`video/sift_promo.blood`](video/sift_promo.blood)) and published as a GitHub Release asset ([`video-v1`](https://github.com/casassg/sift/releases/tag/video-v1)) rather than committed as a binary to git:

```bash
# Verify all 480 frames, render 1080p60 MP4 + poster, and upload to a GitHub Release
./video/render-and-release.sh --tag video-v1

# Or render locally without uploading
./video/render-and-release.sh --no-release
```

## GitHub Pages Deployment

Pushing to `main` triggers [`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml), which installs Blood `v0.0.25` + `lld`, runs `blood test` (including all formal verification proofs), compiles `web/sift_worker.wasm` and `web/sift_ui.wasm`, and publishes `web/` to GitHub Pages.

---

*Note: Sift is loosely inspired by ideas from Google Inbox and Superhuman.*

