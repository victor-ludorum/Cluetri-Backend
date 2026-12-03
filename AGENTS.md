# AGENTS.md — Cluetri Backend (`cluetri-backend`) Operating Guidelines & Session Handoff

> **Purpose:** Keep this file synchronized alongside `/Users/suryapriy/Projects/fieldread-os/AGENTS.md` before finishing any backend task so every new agent session has complete context on what is happening and what has happened.

---

## 1. Repository & Project Scope
* **Service:** Cloud Functions v2 / Google Cloud Functions backend (`dist/src/index.js`, Node.js 22 ESM, TypeScript) for Firebase project `cluetri` (GitHub: `victor-ludorum/Cluetri-Backend`).
* **Legal Entity:** Operated by **Rakhi Enterprises** (`support@cluetri.com`). Never include any physical/postal street address in backend responses or email templates.

---

## 2. Core Invariants & Security Boundaries
* **Firestore Rules (`firestore.rules`):**
  * Zero anonymous access (`isSignedIn()` rejects `sign_in_provider == 'anonymous'`).
  * Coach Portal data (`coaches`, `sessions`, `photoReviews`, `coachApplications`) is locked down to `isApprovedCoach()` (`users/{uid}.isVerifiedCoach == true || isAdmin()`) or resource owners as defined in `firestore.rules`.
  * Keep `fieldread-backend/firestore.rules` aligned with `fieldread-os/firestore.rules`.
* **RevenueCat Webhook & SKU Parity (`src/functions/iapWebhook.ts` & `src/config/storeCatalog.ts`):**
  * Canonical SKUs must match `fieldread-os/src/services/storePurchaseService.ts`:
    * Wallet consumables: `cluetri_wallet_starter`, `cluetri_wallet_popular`, `cluetri_wallet_pro`
    * Single unlocks: `cluetri_single_scan`, `cluetri_photo_roast_async`, `deck_01_texting_icfu_a3`, `deck_02_irl_oae_date_mastery`
    * Subscriptions: `cluetri_pro_monthly`, `cluetri_pro_quarterly`, `cluetri_pro_yearly`
  * Subscriber attribution attributes read by `iapWebhook`: `activeSessionId` / `$activeSessionId`, `recommendedByCoachId` / `$recommendedByCoachId`, `referralCode` / `$referralCode`.

---

## 3. Verification & Git Rules
* Verify changes with:
  1. `npm run build` (`tsc`)
  2. `npm test` (`tsx --test test/*.test.ts`)
* **Strict User Rule:** **NEVER commit or push anything to GitHub unless explicitly requested in the user prompt.**
* **Mandatory Pre-Push Rule:** **Before committing or pushing any changes to GitHub**, a clear, complete description of all changes included in that push (what changed, why, affected functions/rules/files, and test/build status) **MUST be added to this `AGENTS.md` file (Section 4 — Session Handoff Log)** before running `git commit` / `git push`. Never push undocumented changes.

---

## 4. Session Handoff Log
* **Latest Commit (`d7a7146`):** Updated `firestore.rules` for coach verification, photo reviews, and sessions; deployed via `.github/workflows/deploy-functions.yml` to Firebase project `cluetri`.
* **Cross-Repo Alignment (2026-11-28):** Verified SKU & subscriber-attribute parity (`cluetri_photo_roast_async`, `recommendedByCoachId`) between `src/config/storeCatalog.ts` / `src/functions/iapWebhook.ts` and `fieldread-os/src/services/storePurchaseService.ts`.
* **GCS Q&A Proxy Function (`serveQa`, 2026-12-03):**
  * Added `src/functions/serveQaFromGcs.ts` (`serveQaHandler`) and exported `serveQa` (`us-central1`, public invoker) in `src/index.ts`.
  * Streams pre-built multilingual SEO/AEO Q&A HTML/JSON/XML pages (`1,504` pages across `8` languages + search hubs + `sitemap.xml`) from `gs://cluetri-qa` behind `https://cluetri.com/qa/*` with `Cache-Control: public, max-age=3600, s-maxage=86400` and `X-Robots-Tag: index, follow`, keeping Q&A assets out of the frontend repository.
  * Verified `npm run build` (`tsc`) and `npm test` pass cleanly.
