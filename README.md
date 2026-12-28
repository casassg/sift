# Sift

A quiet, fast, minimalist email client inspired by **Google Inbox** and **Superhuman**, with a formally verified mailbox core written in **Blood** (`wasm32-unknown-unknown`), local **SQLite WebAssembly** caching, and direct browser-to-Gmail OAuth 2.0 sync.

Runs 100% client-side as a static PWA (Desktop, iOS, Android) — zero backend mail server.

## Highlights

- **Cohabitating Stacks & Stack Rules:** Four preconfigured, editable Stack Rules (**Same sender**, **New senders**, **Waiting on**, **Unsubscribe**) plus custom rules. Every Stack lives inline chronologically alongside single threads at the timestamp of its newest message across **Pinned**, **Today**, **Yesterday**, **This week**, and **Earlier**.
- **Button-free Swipe Triage:** Swipe right to Archive, swipe left to Snooze — works on individual threads, Stacks, and chronological Section headers. Opening a new sender's email automatically accepts them; archiving unread keeps the email unread and the sender new.
- **Full-Page Zen Compose:** Distraction-free stationery writing canvas with live word-count whisper, `⌘↵` send, and a 5-second Undo-Send bar.
- **Formally Verified in Blood (`pkg/verify`):** Four algebraic state machines (`Email`, `Thread`, `Stack`, `Section`) in [`engine/src/state_machines.blood`](engine/src/state_machines.blood) with exhaustive BFS safety proofs, temporal liveness proofs, mutation tests, and step-by-step conformance proofs against the real Blood reducer in [`engine/src/state_machines_tests.blood`](engine/src/state_machines_tests.blood).
- **Local SQLite Cache:** Threads, messages, and Stack Rules are stored offline inside your browser using SQLite compiled to WebAssembly (`sql.js`) persisted to IndexedDB (`web/sqlite-cache.js`).
- **Customizable Typography & Accent Colors:** Choose from 4 font pairings (`Editorial`, `Crisp Sans`, `Warm Serif`, `Atelier Mono`), 6 light/dark-tuned accent colors, and Light/Dark appearance.

## Development & Verification

```bash
# Run unit tests + pkg/verify formal proofs, type-check, and lint
cd engine
blood test
blood check
blood lint

# Compile the release WebAssembly engine
blood build sift --release --target wasm32-unknown-unknown --emit cdylib -o ../web/sift_engine.wasm

# Preview locally
cd ..
node serve.mjs
```

## Connecting Gmail (100% Client-Side OAuth 2.0)

Sift has no backend server: your browser talks directly to Google's Gmail REST API v1 using Google Identity Services OAuth 2.0.

1. In [Google Cloud Console](https://console.cloud.google.com/), enable the **Gmail API**.
2. Open **Google Auth Platform → Clients → Create client → Web application**.
3. Under **Authorized JavaScript origins**, add your deployment origin (e.g. `https://casassg.github.io`, and optionally `http://localhost:4173` for local dev).
4. Copy your public Web Client ID and either:
   - Paste it into Sift's onboarding / **Settings & Gmail** dialog, or
   - Set `DEFAULT_GMAIL_CLIENT_ID` in [`web/config.js`](web/config.js) so visitors get one-click **Continue with Google**.

## GitHub Pages Deployment

Pushing to `main` triggers [`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml), which installs Blood `v0.0.25` + `lld`, runs `blood test` (including all formal verification proofs), compiles `web/sift_engine.wasm`, and publishes `web/` to GitHub Pages.
