# MeetBook Bot Runner Security Review

## Changes made on the feature branch

- Firestore Rules now fail closed unless `settings/overall.botsEnabled == true`, the runner registration is explicitly enabled, and its `botIds` allowlist is non-empty.
- Bot posts, comments, reactions, chat replies, audit writes, inbox reads, and chat-history reads are restricted to active bot IDs assigned to that runner.
- Runner reactions carry an explicit bot identity marker; Firestore Rules verify that exact bot remains active and assigned.
- Bot comment creation and parent counter increment are one atomic Firestore commit. Rules require a newly created AI comment from that same active assigned bot before allowing the counter to advance.
- Runner comments on another AI bot's post are denied unless the global `settings/overall.botToBotComments` switch is explicitly true; Admin manual moderation remains separate.
- Bot Inbox creation now requires a real private chat, an active/chat-enabled bot, a same-batch user-authored message reference, and a quota increment. Version-2 inbox documents contain routing metadata and a message ID only; they do not duplicate private message text. Runner list queries exclude legacy unversioned items, and senders may delete their own legacy requests.
- Runner inbox updates are limited to marking an assigned bot's request handled/skipped. Rules permit the sender to delete their own inbox item but not rewrite it. The chat UI lets a sender unsend their own message; if the Runner has not yet fetched the referenced message, it skips the now-unavailable request. There is no separate inbox-item cancel button.
- The Bot Runner filters its work to assigned bots, fails closed on missing configuration, caps each bot at 12 actions per day across all Runner accounts, caps each user's bot replies at 15 per day across all Runner accounts, and applies a shared 60-second per-user reply cooldown.
- Private chat reply text is no longer copied into bot audit logs. A missing or permission-denied optional memory document is treated as no saved memory; it must never abort an otherwise authorized chat reply.
- Optional long-term memory processes only the last six user-authored messages, redacts obvious email/phone patterns, and excludes messages or summaries matching common credential, financial, ID, precise-address/location, health, political/religious, or sexuality/identity terms. This conservative heuristic cannot guarantee detection of every sensitive detail; memory remains off by default and users can disable or delete it.
- The Runner can directly get only the minimal consent projection for a specific user when checking an eligible interaction; collection listing is denied. This is a per-document access boundary, not an anonymity guarantee for a UID already known to an authorized Runner.
- The post Runner stores normalized SHA-256 fingerprints (up to 4,000) and compares its last 100 normalized post texts for near-duplicates across all bots assigned to that dedicated Runner. Repeated generated output falls back to a fresh role template or is skipped; the fingerprint is saved before post creation, and the manual bot workflows share a serialized concurrency group. This history is per Runner account, not shared between multiple Runner accounts.

## Important limitations

- The runner uses Firestore transaction-backed quota reservations, and Rules validate fixed-path per-bot, per-user, global-activity and Gemini counters. CI/emulator coverage exists, but isolated live staging verification and review of concurrency behavior remain required before activation.
- Detailed profile metadata is served through `publicProfiles/{uid}` and is restricted by Firestore Rules to the owner, staff, bots, everyone when visibility is `everyone`, or friends when visibility is `friends`. Reads now fail closed unless each public projection has its exact allowlisted shape; `publicDirectory/{uid}` exposes only minimal discovery fields. Public posts continue to follow their own audience settings and can appear in feeds independently of profile metadata visibility. The admin backfill replaces exact minimal directory projections; human detailed profiles and bot-consent projections are replaced by the owner on sign-in/profile/settings writes. Existing-account migration must still be verified before release.
- Firestore Admin SDK / service-account operations bypass Firestore Rules. Any future service account must remain least-privilege and be reviewed separately.
- The Admin bot panel is limited to bot creation, enable/disable, deletion and activity review. Firestore Rules allow only the `active` Boolean to change on existing bot profiles; personality, topic, name and other identity fields are immutable after creation. Admins cannot publish or comment as bots. Only manual dry-run/live-gated workflows are present; no scheduled or unattended bot workflows are enabled. Blocked or suspended users are excluded from public engagement, private chat-history reads, bot replies, and bot-memory access. The assigned active bot may read only ID-only routing metadata for the user-initiated inbox item addressed to it. The Runner must pass the separate chat-eligibility check before reading the referenced message or chat history; blocked/suspended items are marked skipped. Staff cannot read inbox metadata or private chat bodies. No secrets, Firebase production rules, project settings, or live data were changed.

## Built-in bot role-profile integrity

- The Runner treats each of the 23 built-in bots' role emoji, personality, and interest list as canonical. Missing optional profile fields fall back to built-in metadata; explicit malformed or conflicting values cause that bot to be skipped with a warning. Owner-authored post ideas and language preferences remain supported.
- The Admin dashboard surfaces a read-only mismatch warning. This check never repairs or overwrites a live profile. The owner must review all 23 existing bot documents and resolve any warning before activation; preserve intentional custom values for separate review rather than silently replacing them.

## Image upload Worker security

- The signed Cloudinary Worker validates the Firebase ID token and reads only the caller's own users/{uid} document through Firestore REST with that same token, so existing Firestore Rules still authorize the read. The users rule permits an owner to read their own document; the Worker does not use Admin SDK or service-account credentials.
- Uploads require the banned field to be explicitly Boolean false. A profile with isBot=true is not eligible for human image uploads; a present but malformed isBot value fails closed, while legacy human profiles may omit the field. A future suspendedUntil timestamp blocks the upload. Missing/malformed account state and Firestore lookup errors fail closed. Existing accounts with a missing banned field must be migrated/verified by the owner before enabling uploads; do not weaken Rules or silently default an unknown account to eligible.
- A SQLite-backed Durable Object keyed by Firebase UID enforces at most 20 valid image uploads per rolling 24 hours plus a 5-second cooldown. It reserves quota atomically; missing/unavailable limiter storage blocks the upload. This is per-user protection, not a replacement for Cloudflare's outer abuse/rate controls.
- The Worker and its Durable Object migration are source-only until the owner deploys them. Cloudinary credentials remain Worker secrets; imageUploadEndpoint stays blank until the deployed URL is verified. The configured Pages origin must be confirmed against the actual site hostname.

## Generated-comment relevance and freshness — 2026-12-01

- Generated comments are accepted only when keyword/topic relevance is positive for the bot's canonical interests and the candidate is not an exact/near duplicate of that bot's recent comment history.
- An off-topic or repetitive candidate falls back to the role-selected template only when that fallback is also fresh; otherwise the Runner skips the comment rather than repeating it.
- Regression tests cover a relevant generated comment, an off-topic candidate, a near-duplicate candidate, and the case where the fallback is already used.
- This is a conservative keyword/template filter, not semantic moderation; it cannot guarantee that every generated comment is contextually appropriate.

## Required verification before release

- Feature implementation commit `b67ab1959358bb3532642785cd464ae8e7beef85` passed GitHub Actions run #528 on 2026-12-01: **457/457 unit tests**, 0 failures/skips; import check **0 problems**; **51 Browser/Admin checks**; and **4,148 Firestore Emulator cases with 0 mismatches**. All three jobs completed successfully and their logs were inspected.
- Runs #526 and #527 failed because a source-regression assertion still expected the old pre-filter comment assignment. Commit `b67ab19` corrected the assertion to match the sanitized `commentText` assignment; run #528 passed. Keep all checks green on any later feature-branch head.
- Run a dedicated integration test with a real isolated MeetBook staging project before any production enablement. Historical Bot Chat Run #30's full dispatch inputs and step-level logs remain unavailable, so its previously reported optional-memory 403 diagnosis is not independently verified here. Run #31 was a dry-run and is not a live reply test.
- Firestore transaction-backed rolling-window quotas and cooldowns are implemented and CI/emulator-tested. Isolated live staging verification and concurrency review remain required before exposing automated activity to users.
- CI mocks Gemini and Worker services and uses a demo Firestore Emulator; it is not evidence of a real Gemini request, production Firebase authorization, deployed Cloudflare Worker, or live upload.

## Identity override protection — 2026-11-25
- Built-in bot IDs have fixed fictional name, username and bio in addition to canonical role emoji, personality and interests. Explicit stored overrides are treated as mismatches; missing legacy fields fall back to built-in values.
- The Runner skips a mismatched profile and uses canonical identity fields for accepted profiles. Admin creation uses the next approved built-in identity; identity fields are read-only. Manual post/comment helpers also fail closed on an identity mismatch.
- Regression tests cover substituted human-style names and professional-credential bios. This does not replace the owner audit of live bot profiles or isolated staging verification.

## Public bot identity projection hardening — 2026-11-25
- Built-in bot IDs are excluded from publicDirectory so mutable bot names cannot appear in the human-like searchable directory. User lookup falls back to the canonical publicProfiles document for bot IDs.
- Bot publicProfiles use canonical BOTS name, name key, bio and role emoji; verified is always false. profileVisibility continues to match the source settings required by the existing Firestore Rules.
- The admin migration repairs stale or malformed built-in bot public profiles only. Human detailed profiles are never deleted or rewritten.
- This does not change users/{botId}. A mismatched source identity still causes the Runner to skip the bot and the Admin UI to warn the owner. Live account audit remains required.
## Bot avatar/cover safeguard — 2026-11-25
- Public bot profile artwork is generated from the canonical built-in character slot. The Admin form no longer accepts uploaded bot photos or covers, reducing real-person impersonation risk.
- Only built-in bot publicProfiles are rebuilt by the migration; source user documents and human profiles remain untouched until an owner-approved audit.
## Role relevance enforcement — 2026-11-25
- Custom post ideas are accepted only when topic detection matches the bot's canonical interests; duplicate ideas are removed. Generated posts that do not match the bot's topics fall back to the approved role template. Comment selection continues to require positive relevance.

## Monitor verification correction — 2026-12-09

- The latest exact-head automated run is #530 on `87f4bf5f65ad4e2674193bdb2d6715efec9ca482` (2026-12-03), not run #528. Run #530 completed all three jobs successfully: 457/457 unit tests, 0 import problems, Browser/Admin job success (51 checks recorded), and Firestore Rules Emulator job success (4,148 cases, 0 mismatches recorded). See https://github.com/mdmamunhossenlimoiii-creator/MeetBook/actions/runs/47028993224.
- No newer push run or branch commit was found through 2026-12-09. This docs-only update has not yet received its own CI run. Do not treat mocked/emulator CI as live staging verification.
- The feature branch currently has GitHub branch protection disabled (`protected: false`) and no required status checks. No protection settings were changed by this monitor; owner should decide whether to require checks before accepting future changes.
- PR #2 remains merged; run #204 on its head completed successfully for unit, browser, and rules-emulator jobs.
- Release still requires isolated staging with real Firebase Runner authorization, user-consent checks, Gemini requests, Cloudinary uploads through a deployed Worker/Durable Object, and verified Pages origin. Existing privacy, live-profile audit, public media, and owner configuration limitations remain as documented above.


## Monitor verification — 2026-12-18

- GitHub currently reports active PR #16 on `feature/character-bot-identities` at head `e404d9ca0e97838179dbefabc0b7525bb9b0bdd9`. PR #16 remains Open/Draft/non-mergeable: https://github.com/mdmamunhossenlimoiii-creator/MeetBook/pull/16.
- Exact-head push workflow run #532 completed successfully: https://github.com/mdmamunhossenlimoiii-creator/MeetBook/actions/runs/48220171572. Unit, Browser/Admin, and Firestore Rules Emulator jobs and all listed steps succeeded. Recorded totals: 457/457 unit tests, 0 import problems, 51 Browser/Admin checks, and 4,148 emulator cases with 0 mismatches.
- No newer workflow run for this exact head was returned by the GitHub commit workflow lookup. The combined commit-status endpoint returned no status contexts; this is not proof that required status checks are configured.
- Current comparison with `main`: 288 commits ahead, 1 behind; status is diverged. Do not rebase or merge without separate owner approval.
- PR #2 is Closed/Merged. Its exact head `8fa21b8e0ae9658683721629ebd8132b2707acf6` has run #204 completed successfully; Unit, Browser/Admin, and Firestore Rules Emulator jobs and their steps all succeeded: https://github.com/mdmamunhossenlimoiii-creator/MeetBook/actions/runs/43384231456.
- PR #18 is a separate Draft Bot Lab sandbox preview based on the feature branch; it is not the production implementation PR. PR #19 remains a superseded integration candidate and is not a substitute for PR #16.
- Source review reconfirmed that the 23 role-specific identities, role relevance filters, AI disclosure, consent/privacy gates, quotas/cooldowns, fail-closed Runner and manual-only workflow policy are documented. The Cloudflare image Worker remains source-only; its configured Pages origin and Firebase project ID must be owner-confirmed before deployment.
- Release blockers remain: live audit of all 23 bot profiles and user-consent/profile projections; owner decision on minimal public-directory name discoverability and public Cloudinary media; verification of Firebase Auth/domains/Super Admin/App Check/production Rules publication; Cloudflare Worker and SQLite Durable Object deployment/configuration; real Firebase Runner, Gemini, consent-gated chat and image-upload staging E2E; actual Pages deployment verification; and historical Bot Chat Run #30 dispatch inputs/step logs.
- CI uses a demo Firestore Emulator and mocked Gemini/Worker services. It does not prove live Firebase, real Gemini, deployed Cloudflare, Cloudinary upload or Pages behavior. Keep PR #16 Draft until owner-only setup and isolated staging checks are complete.
- No secrets, production settings, Firestore Rules, live workflows, deployments, publishing or merges were changed. MySocial remains separate and untouched.
