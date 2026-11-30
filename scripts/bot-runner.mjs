import { createHash } from 'node:crypto';

// Manual GitHub Actions job: the first three bots use server-side Gemini with safe template fallback; remaining bots retain template behavior.
//
// Security model
//  * No Admin SDK / service-account key. The job signs in as a normal Firebase Auth user (the
//    "bot runner") with email + password from GitHub Secrets and uses Firestore's REST API.
//  * Firestore rules decide what that user may do: only act AS an AI bot (public posts, never video,
//    comments, a reaction under a bot's own key, chat replies). It cannot touch real users' data.
//
// What it does each run (all limits are enforced here AND in Firestore Rules):
//  1. Global switch  settings/overall.botsEnabled (must be explicitly true). Missing/off = the job exits immediately.
//  2. Auto posts     bots with autoPost on, within their daily limit.
//  3. Auto engagement on REAL users' posts: ONLY when the author turned on
//                    Settings -> "Allow AI bots to react and comment" (Runner reads the minimal botEngagement projection; Firestore Rules verify users/{uid}.settings.allowBotEngagement).
//                    At most one bot per post, a relevant comment + a reaction, always shown as AI.
//  4. Bot-to-bot comments: only if settings/overall.botToBotComments is on (default OFF, to avoid
//                    staged conversations that look like real popularity).
//  5. Chat replies   answers messages users sent to a bot (botInbox).
//  Every action is written to botLogs.
//
// Env: BOT_RUNNER_EMAIL, BOT_RUNNER_PASSWORD (secrets), BOT_POSTS, BOT_COMMENTS (optional),
//      DRY_RUN=1 (print only), AUTH_URL / FS_URL (override endpoints, used by tests).
import { BOTS, isBotId, botProfileRoleIssues } from '../js/bots-data.js';
import { makeComment, pickReaction, chatReply, nextPostText, relevance, normalize, isDuplicatePostText, filterRelevantPostIdeas, selectSafeCommentText } from '../js/bots-brain.js';
import { firebaseConfig } from '../js/firebase-config.js';
import { createClient, eq, and, toFields } from './lib/firestore-rest.mjs';
import { generateSmartBotText, SMART_BOT_IDS, updateSmartBotMemory } from './lib/gemini.mjs';
import { hasBotEngagementConsent } from './lib/bot-consent.mjs';
import { hasBotMemoryConsent } from './lib/bot-memory-consent.mjs';
import { botMemoryDocId } from './lib/bot-memory.mjs';
import { assertExpectedProjectId } from './lib/project-guard.mjs';

const EMAIL = process.env.BOT_RUNNER_EMAIL;
const PASSWORD = process.env.BOT_RUNNER_PASSWORD;
const AUTH_URL = process.env.AUTH_URL || 'https://identitytoolkit.googleapis.com';
const FS_URL = process.env.FS_URL || 'https://firestore.googleapis.com';
const DRY = process.env.DRY_RUN === '1';
const MODE = process.env.BOT_RUNNER_MODE || 'all';
const RUNNER_BOT_ID = process.env.BOT_RUNNER_BOT_ID || '';
const CHAT_MAX_REPLIES = 1;
const BOT_TO_BOT_MAX_TURNS = 2;
const GLOBAL_DAILY_ACTION_LIMIT = 60;
const GEMINI_DAILY_REQUEST_LIMIT = 60;
const MAX_POST_HASHES = 4000;
const MAX_POST_TEXTS = 100;
const postTextHash = (text) => createHash('sha256').update(normalize(text)).digest('hex');
const RUN_ID = String(process.env.GITHUB_RUN_ID || process.env.BOT_RUNNER_RUN_ID || `local_${process.pid}_${Date.now()}`)
  .replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
const safeDocPart = (value) => String(value || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
const isPermissionDenied = (error) => /(?:->\s*403\b|PERMISSION_DENIED|Missing or insufficient permissions)/i.test(String(error?.message || error));

if (!['all', 'post', 'engage', 'chat'].includes(MODE)) {
  console.error('BOT_RUNNER_MODE must be all, post, engage, or chat.');
  process.exit(1);
}
if (MODE !== 'all' && !isBotId(RUNNER_BOT_ID)) {
  console.error('Isolated post/chat mode requires a valid MeetBook bot ID.');
  process.exit(1);
}
if (!EMAIL || !PASSWORD) {
  console.log('Bot runner is not configured (BOT_RUNNER_EMAIL / BOT_RUNNER_PASSWORD secrets are missing). Nothing to do.');
  process.exit(0);
}
if (!firebaseConfig.apiKey || !firebaseConfig.projectId) {
  console.error('js/firebase-config.js is missing apiKey or projectId.');
  process.exit(1);
}
try {
  assertExpectedProjectId({
    actualProjectId: firebaseConfig.projectId,
    expectedProjectId: process.env.BOT_RUNNER_EXPECTED_PROJECT_ID
  });
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const rand = (n) => Math.floor(Math.random() * n);
const shuffle = (a) => { const r = [...a]; for (let i = r.length - 1; i > 0; i--) { const j = rand(i + 1); [r[i], r[j]] = [r[j], r[i]]; } return r; };
const num = (v, d, max = 10) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : d; };
const today = () => new Date().toISOString().slice(0, 10);

let token = '';
let runnerUid = '';
const fs = createClient({ projectId: firebaseConfig.projectId, fsUrl: FS_URL, getToken: async () => token });

async function signIn() {
  const res = await fetch(`${AUTH_URL}/v1/accounts:signInWithPassword?key=${encodeURIComponent(firebaseConfig.apiKey)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD, returnSecureToken: true })
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.idToken) throw new Error(`Sign-in failed (${res.status}). Check the BOT_RUNNER_* secrets.`);
  if (typeof j.localId !== 'string' || !j.localId) throw new Error('Sign-in response did not include the runner UID.');
  token = j.idToken;
  runnerUid = j.localId;
  console.log('Signed in as the bot runner.');
}

// ------------------------------------------------------------ state (kept in one small doc)
async function loadState() {
  const d = (await fs.get(`botState/${runnerUid}`)) || {};
  const parse = (v, fb) => { try { return v ? JSON.parse(v) : fb; } catch { return fb; } };
  const st = {
    used: parse(d.used, {}), commented: parse(d.commented, []), engaged: parse(d.engaged, []),
    daily: parse(d.daily, {}), usedComments: parse(d.usedComments, {}),
    postHashes: (Array.isArray(parse(d.postHashes, [])) ? parse(d.postHashes, []) : [])
      .filter((value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)).slice(-MAX_POST_HASHES),
    postedTexts: (Array.isArray(parse(d.postedTexts, [])) ? parse(d.postedTexts, []) : [])
      .filter((value) => typeof value === 'string' && value.length > 0)
      .map((value) => value.slice(0, 400)).slice(-MAX_POST_TEXTS)
  };
  if (st.daily.date !== today()) st.daily = { date: today(), counts: {}, chat: {}, chatAt: {} };
  st.daily.counts ||= {}; st.daily.chat ||= {}; st.daily.chatAt ||= {};
  return st;
}
async function saveState(st) {
  await fs.patch(`botState/${runnerUid}`, {
    used: JSON.stringify(st.used),
    commented: JSON.stringify(st.commented.slice(-400)),
    engaged: JSON.stringify(st.engaged.slice(-400)),
    daily: JSON.stringify(st.daily),
    usedComments: JSON.stringify(st.usedComments),
    postHashes: JSON.stringify(st.postHashes.slice(-MAX_POST_HASHES)),
    postedTexts: JSON.stringify(st.postedTexts.slice(-MAX_POST_TEXTS)),
    updatedAt: new Date()
  });
}

// ------------------------------------------------------------ write helpers (all honour DRY_RUN)
async function log(bot, kind, targetId, text) {
  if (DRY) return;
  const id = `log_${RUN_ID}_${bot.id}_${kind}_${safeDocPart(targetId)}`;
  try {
    await fs.create('botLogs', { botId: bot.id, botName: bot.name, kind, targetId: targetId || '', text: String(text || '').slice(0, 200), source: 'runner', createdAt: new Date() }, id);
  } catch (e) {
    if (!(await fs.get(`botLogs/${id}`))) console.warn('log failed:', e.message);
  }
}

async function createPost(bot, text, id) {
  if (DRY) { console.log(`[dry] post as ${bot.name}: ${text}`); return 'dry'; }
  const docId = id || `post_${bot.id}_${RUN_ID}`;
  try {
    return await fs.create('posts', {
      uid: bot.id, authorName: bot.name, text, ai: true, image: '',
      videoUrl: '', // bots never post video (rules enforce this too)
      visibility: 'public', audience: [], groupId: null, sharedFrom: null,
      reactions: {}, commentCount: 0, shareCount: 0, createdAt: new Date()
    }, docId);
  } catch (error) {
    if (await fs.get(`posts/${docId}`)) {
      console.log(`Duplicate post prevented for ${bot.name} (workflow ${RUN_ID}).`);
      return null;
    }
    throw error;
  }
}

async function createComment(bot, postId, text) {
  if (DRY) { console.log(`[dry] comment as ${bot.name} on ${postId}: ${text}`); return true; }
  const commentPath = `posts/${postId}/comments/${bot.id}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await fs.get(commentPath)) {
      console.log(`Duplicate comment prevented for ${bot.name} on ${postId}.`);
      return false;
    }
    const post = await fs.get(`posts/${postId}`);
    if (!post || !post.updateTime) throw new Error('Cannot safely count a bot comment: post updateTime is missing.');
    // One atomic commit: create the deterministic bot comment and increment the parent counter.
    // Firestore Rules require both writes and validate the comment through getAfter().
    try {
      await fs.call(`${fs.base}:commit`, { method: 'POST', body: { writes: [
        {
          update: { name: `${fs.docs}/posts/${postId}/comments/${bot.id}`, fields: toFields({
            uid: bot.id, authorName: bot.name, text, ai: true, createdAt: new Date()
          }) },
          currentDocument: { exists: false }
        },
        {
          update: { name: `${fs.docs}/posts/${postId}`, fields: toFields({
            commentCount: (Number(post.commentCount) || 0) + 1, lastBotCommentBy: bot.id
          }) },
          updateMask: { fieldPaths: ['commentCount', 'lastBotCommentBy'] },
          currentDocument: { updateTime: post.updateTime }
        }
      ] } });
      return true;
    } catch (error) {
      if (await fs.get(commentPath)) return false;
      if (!/409|ABORTED|FAILED_PRECONDITION/i.test(String(error.message || error)) || attempt === 2) throw error;
    }
  }
  return false;
}

async function react(bot, postId, type) {
  if (DRY) { console.log(`[dry] ${type} reaction as ${bot.name} on ${postId}`); return; }
  await fs.patch(`posts/${postId}`, {
    reactions: { [bot.id]: type }, lastBotReactionBy: bot.id
  }, [`reactions.${bot.id}`, 'lastBotReactionBy']);
}

async function tell(bot, toUid, type, postId, extra) {
  if (DRY) return;
  const id = `notice_${RUN_ID}_${bot.id}_${type}_${safeDocPart(postId)}_${safeDocPart(toUid)}`;
  try {
    await fs.create('notifications', { to: toUid, type, from: bot.id, fromName: bot.name, postId, extra: extra || null, read: false, createdAt: new Date() }, id);
  } catch (e) {
    if (!(await fs.get(`notifications/${id}`))) console.warn('notification failed:', e.message);
  }
}

// ------------------------------------------------------------ bots + limits
async function loadBots() {
  // Built-in role metadata is canonical. Read live controls and post ideas, but never silently
  // accept a stored emoji/personality/topic mismatch or rewrite the owner's Firestore document.
  const docs = await fs.query({ from: [{ collectionId: 'users' }], where: eq('isBot', true), limit: 60 });
  const out = [];
  for (const d of docs) {
    const base = BOTS.find((b) => b.id === d.id);
    if (!base || !isBotId(d.id)) continue;
    const roleIssues = botProfileRoleIssues(d.id, d);
    if (roleIssues.length) {
      console.warn(`Skipping ${d.id}: stored role metadata mismatch (${roleIssues.join(', ')}). Owner review is required; the profile was not changed.`);
      continue;
    }
    const customPosts = filterRelevantPostIdeas(base, d.ideas);
    const customPostsBn = filterRelevantPostIdeas(base, d.ideasBn);
    out.push({
      ...base,
      ...d,
      // Keep the approved fictional identity and role canonical at runtime. The audit above
      // skips explicit overrides; missing legacy values fall back to these built-in values.
      name: base.name,
      username: base.username,
      bio: base.bio,
      roleEmoji: base.roleEmoji,
      personality: base.personality,
      interests: [...base.interests],
      // owner-authored post ideas may vary while staying within the built-in role
      posts: customPosts.length ? customPosts : base.posts,
      postsBn: customPostsBn.length ? customPostsBn : base.postsBn,
      lang: d.lang || base.lang
    });
  }
  return out;
}
const limitOf = (bot) => Math.min(12, Math.max(0, Number.isFinite(bot.dailyLimit) ? bot.dailyLimit : 6));
const usedToday = (st, bot) => st.daily.counts[bot.id] || 0;
const canAct = (st, bot) => bot.active === true && usedToday(st, bot) < limitOf(bot);
const spend = (st, bot) => { st.daily.counts[bot.id] = usedToday(st, bot) + 1; };

// Durable quota reservations are enforced by Firestore Rules and serialized by REST transactions.
// A reserved slot is intentionally not refunded after a failed action (fail-closed behavior).
async function reserveBotAction(bot, kind = 'botDaily') {
  if (DRY) return true;
  const botSlot = await fs.reserveQuota(`botRateLimits/${bot.id}`, {
    max: limitOf(bot),
    data: { botId: bot.id, kind }
  });
  if (!botSlot) return false;
  // A second transaction enforces a shared daily cap across every bot and runner.
  // If the global cap is exhausted, the per-bot slot is intentionally not refunded.
  return fs.reserveQuota('botGlobalRateLimits/global', {
    max: GLOBAL_DAILY_ACTION_LIMIT,
    data: { kind: 'globalDaily' }
  });
}
async function reserveGeminiRequest() {
  if (DRY || !process.env.GEMINI_API_KEY) return true;
  return fs.reserveQuota('botGeminiRateLimits/global', {
    max: GEMINI_DAILY_REQUEST_LIMIT,
    data: { kind: 'geminiDaily' }
  });
}
async function generateText(options) {
  if (DRY || !process.env.GEMINI_API_KEY || !SMART_BOT_IDS.has(options.bot?.id)) return options.fallback;
  if (!(await reserveGeminiRequest())) {
    console.warn('Gemini daily request budget reached; using safe template fallback.');
    return options.fallback;
  }
  return generateSmartBotText(options);
}
async function reserveChatReply(bot, uid) {
  if (DRY) return true;
  return fs.reserveQuota(`botRateLimits/${bot.id}/users/${uid}`, {
    max: 15,
    cooldownMs: 60_000,
    data: { botId: bot.id, actorUid: uid, kind: 'chatDaily' }
  });
}

// ------------------------------------------------------------ main
async function main() {
  const nPosts = num(process.env.BOT_POSTS, 1 + rand(2));
  const nEngage = num(process.env.BOT_COMMENTS, 1 + rand(3));
  console.log(`Plan: up to ${nPosts} post(s), ${nEngage} engagement(s)${DRY ? ' (dry run)' : ''}`);
  if (!process.env.GEMINI_API_KEY) console.log('GEMINI_API_KEY is missing; the first three bots will use their safe template fallback.');

  await signIn();
  console.log(`Activation check: DRY_RUN=${DRY ? '1 (no writes)' : '0 (live writes)'}, mode=${MODE}, project=${firebaseConfig.projectId}.`);
  const global = await fs.get('settings/overall');
  if (!global) { console.error('Activation blocked: settings/overall document is missing.'); return; }
  if (global.botsEnabled !== true) { console.error(`Activation blocked: settings/overall.botsEnabled is ${String(global.botsEnabled)}; expected boolean true.`); return; }
  const runner = await fs.get(`botRunners/${runnerUid}`);
  if (!runner) { console.error('Activation blocked: botRunners registration document is missing for the authenticated runner.'); return; }
  if (runner.enabled !== true) { console.error(`Activation blocked: botRunners/{runnerUid}.enabled is ${String(runner.enabled)}; expected boolean true.`); return; }
  if (!Array.isArray(runner.botIds) || runner.botIds.length === 0) { console.error('Activation blocked: runner botIds allowlist is missing, invalid, or empty.'); return; }

  const allowedBotIds = new Set(runner.botIds.filter((id) => isBotId(id)));
  if (allowedBotIds.size === 0) { console.error('Activation blocked: runner allowlist contains no valid MeetBook bot IDs.'); return; }
  console.log(`Activation gates passed: global switch ON; runner enabled; ${allowedBotIds.size} valid bot ID(s) allowlisted.`);
  const bots = (await loadBots()).filter((bot) => allowedBotIds.has(bot.id)
    && (!RUNNER_BOT_ID || bot.id === RUNNER_BOT_ID));
  if (!bots.length) { console.error(`Activation passed, but no bot profile matched the allowlist${RUNNER_BOT_ID ? ` and selected bot ${RUNNER_BOT_ID}` : ''}. Check users/{botId}.isBot and runner.botIds.`); return; }
  const eligible = bots.filter((bot) => bot.active === true);
  console.log(`Loaded ${bots.length} assigned bot profile(s); ${eligible.length} have active === true.`);
  if (!eligible.length) { console.error('No assigned bot is explicitly active. Set users/{botId}.active=true in the Admin panel.'); return; }
  const botMap = new Map(bots.map((b) => [b.id, b]));
  const st = await loadState();
  const stats = { posts: 0, comments: 0, reactions: 0, chats: 0 };

  // Mode isolation: post mode never processes engagement or private chats; chat mode never posts/comments/reacts.
  if (MODE !== 'chat') {
  if (MODE !== 'engage') {
  // 2. auto posts
  for (const bot of shuffle(bots.filter((b) => b.autoPost === true && canAct(st, b))).slice(0, nPosts)) {
    const pick = nextPostText(bot, st.used);
    const postId = `post_${bot.id}_${RUN_ID}`;
    if (!pick) continue;
    if (!(await reserveBotAction(bot))) continue;
    let postText = DRY ? pick.text : await generateText({ bot, kind: 'post', source: pick.text, fallback: pick.text });
    if (!DRY && relevance(bot, postText) <= 0) {
      console.log(`Off-topic generated content replaced with the approved role template for ${bot.name}.`);
      postText = pick.text;
    }
    let fingerprint = postTextHash(postText);
    if (st.postHashes.includes(fingerprint) || isDuplicatePostText(postText, st.postedTexts)) {
      // A generated response can repeat an earlier idea. Prefer a fresh role template;
      // if that is also repeated, stay silent rather than publish duplicate content.
      const fallback = pick.text;
      const fallbackHash = postTextHash(fallback);
      if (st.postHashes.includes(fallbackHash) || isDuplicatePostText(fallback, st.postedTexts)) {
        console.log(`Repeated or near-duplicate post skipped for ${bot.name}.`);
        continue;
      }
      console.log(`Repeated generated content replaced with a fresh role template for ${bot.name}.`);
      postText = fallback;
      fingerprint = fallbackHash;
    }
    // Reserve the fingerprint before publishing. If the job is interrupted after the
    // Firestore post succeeds, a later run still knows not to repeat this content.
    st.postHashes.push(fingerprint);
    st.postHashes = st.postHashes.slice(-MAX_POST_HASHES);
    st.postedTexts.push(normalize(postText).slice(0, 400));
    st.postedTexts = st.postedTexts.slice(-MAX_POST_TEXTS);
    if (!DRY) await saveState(st);
    const id = await createPost(bot, postText, postId);
    if (!id) continue;
    spend(st, bot); stats.posts++;
    await log(bot, 'post', id, pick.text);
    console.log(`Posted as ${bot.name} (${id}): ${pick.text.slice(0, 70)}`);
  }
  }

  // 3/4. engagement on recent public posts
  let engaged = 0;
  if ((MODE === 'all' || MODE === 'engage') && nEngage > 0) {
    const recent = await fs.query({
      from: [{ collectionId: 'posts' }],
      where: eq('visibility', 'public'),
      orderBy: [{ field: { fieldPath: 'createdAt' }, direction: 'DESCENDING' }],
      limit: 30
    });
    const cutoff = Date.now() - 48 * 3600 * 1000;
    const authorOk = new Map();
    const optedIn = async (uid) => {
      if (!authorOk.has(uid)) {
        const consent = await fs.get(`botEngagement/${uid}`);
        authorOk.set(uid, hasBotEngagementConsent(consent));
      }
      return authorOk.get(uid);
    };
    for (const post of shuffle(recent)) {
      if (engaged >= nEngage) break;
      if (post.groupId || post.hidden || post.commentsDisabled || post.sharedFrom) continue;
      if (post.createdAt && post.createdAt.getTime() < cutoff) continue;
      const fromBot = isBotId(post.uid);
      if (!fromBot && st.engaged.includes(post.id)) continue;
      if (fromBot ? global.botToBotComments !== true : !(await optedIn(post.uid))) continue; // consent / default-off rules
      if (fromBot) {
        const existingComments = await fs.query({ from: [{ collectionId: 'comments' }], limit: 100 }, `posts/${post.id}`);
        const botTurns = existingComments.filter((comment) => comment.ai === true && isBotId(comment.uid)).length;
        if (botTurns >= BOT_TO_BOT_MAX_TURNS) continue;
      }
      const ranked = shuffle(bots.filter((b) => b.id !== post.uid && b.autoComment === true && canAct(st, b) && !st.commented.includes(`${post.id}:${b.id}`)))
        .map((b) => ({ b, score: relevance(b, post.text) }))
        .filter((x) => x.score > 0)
        .sort((a, c) => c.score - a.score);
      if (!ranked.length) continue;
      const bot = ranked[0].b;
      const usedTexts = [...(st.usedComments[bot.id] || [])];
      const baseComment = makeComment({ bot, post: { text: post.text, image: post.image, authorName: post.authorName }, used: usedTexts });
      if (!baseComment) continue;
      if (!DRY && await fs.get(`posts/${post.id}/comments/${bot.id}`)) continue;
      if (!(await reserveBotAction(bot))) continue;
      const generatedComment = DRY ? baseComment.text : await generateText({ bot, kind: 'comment', source: post.text, fallback: baseComment.text });
      const commentText = selectSafeCommentText({ bot, candidate: generatedComment, fallback: baseComment.text, used: usedTexts });
      if (!commentText) {
        console.log(`Repeated or off-topic comment skipped for ${bot.name}.`);
        continue;
      }
      const c = { ...baseComment, text: commentText };
      const created = await createComment(bot, post.id, c.text);
      if (!created) continue;
      spend(st, bot); stats.comments++; engaged++;
      st.commented.push(`${post.id}:${bot.id}`); st.engaged.push(fromBot ? `${post.id}:${bot.id}` : post.id);
      st.usedComments[bot.id] = [...usedTexts, normalize(c.text)].slice(-60);
      await log(bot, 'comment', post.id, c.text);
      if (!fromBot) await tell(bot, post.uid, 'comment', post.id);
      console.log(`Commented as ${bot.name} on post ${post.id} (${c.topic}/${c.lang}): ${c.text.slice(0, 60)}`);
      if (bot.autoReaction === true && canAct(st, bot)) {
        const r = pickReaction({ bot, post });
        if (r && await reserveBotAction(bot)) {
          await react(bot, post.id, r);
          spend(st, bot); stats.reactions++;
          await log(bot, 'reaction', post.id, r);
          if (!fromBot) await tell(bot, post.uid, 'reaction', post.id, r);
        }
      }
    }
  }

  }
  if (MODE !== 'post' && MODE !== 'engage') {
  // 5. chat replies
  const inboxByBot = await Promise.all(bots.filter((b) => b.active === true && b.chatEnabled === true).map((bot) =>
    fs.query({
      from: [{ collectionId: 'botInbox' }],
      where: and(eq('handled', false), eq('botId', bot.id), eq('schemaVersion', 2)),
      orderBy: [{ field: { fieldPath: 'createdAt' }, direction: 'ASCENDING' }], limit: 25
    })
  ));
  const inbox = inboxByBot.flat()
    .sort((a, b) => (a.createdAt?.getTime?.() || 0) - (b.createdAt?.getTime?.() || 0))
    .slice(0, CHAT_MAX_REPLIES);
  for (const m of inbox) {
    const bot = botMap.get(m.botId);
    const mark = async (skipped) => {
      if (DRY) return;
      try {
        await fs.patch(`botInbox/${m.id}`, { handled: true, handledAt: new Date(), ...(skipped ? { skipped } : {}) });
      } catch {
        console.warn('Could not update a bot inbox status; the request remains pending.');
      }
    };
    if (!bot || bot.active !== true || bot.chatEnabled !== true) { await mark('chat-disabled'); continue; }

    // Inbox access alone is not permission to read a private chat or send a reply.
    // Firestore Rules re-check recipient eligibility on the chat and message reads/writes.
    let chat;
    try {
      chat = await fs.get(`chats/${m.chatId}`);
    } catch (error) {
      if (isPermissionDenied(error)) {
        await mark('not-eligible');
        console.log(`Skipped a private chat request for ${bot.name}; the recipient is not eligible for bot replies.`);
        continue;
      }
      throw error;
    }
    if (!chat || chat.type !== 'private' || !(chat.members || []).includes(m.fromUid) || !(chat.members || []).includes(bot.id)) {
      await mark('no-chat');
      continue;
    }

    // Inbox entries contain no message body. Only after Firestore Rules authorize this exact
    // private chat do we fetch the user-authored message referenced by the inbox item.
    const messageId = typeof m.messageId === 'string'
      && m.messageId.length > 0 && m.messageId.length <= 128 && !m.messageId.includes('/')
      ? m.messageId : '';
    if (!messageId) { await mark('message-not-found'); continue; }
    let userMessage;
    try {
      userMessage = await fs.get(`chats/${m.chatId}/messages/${messageId}`);
    } catch (error) {
      if (isPermissionDenied(error)) { await mark('not-eligible'); continue; }
      throw error;
    }
    if (!userMessage || userMessage.uid !== m.fromUid || userMessage.ai === true
      || typeof userMessage.text !== 'string' || !userMessage.text.trim()) {
      await mark('message-not-found');
      continue;
    }
    const userText = userMessage.text.slice(0, 4000);

    const replyMessageId = `reply_${safeDocPart(bot.id)}_${safeDocPart(m.id)}`;
    const replyPath = `chats/${m.chatId}/messages/${replyMessageId}`;
    let previousReply = null;
    if (!DRY) {
      try {
        previousReply = await fs.get(replyPath);
      } catch (error) {
        if (isPermissionDenied(error)) { await mark('not-eligible'); continue; }
        throw error;
      }
    }
    if (previousReply) {
      try {
        await fs.patch(`chats/${m.chatId}`, { lastMessage: { text: previousReply.text, uid: bot.id }, lastAt: new Date() });
      } catch (error) {
        if (isPermissionDenied(error)) { await mark('not-eligible'); continue; }
        throw error;
      }
      await mark();
      console.log(`Existing reply recovered for ${bot.name}; duplicate reply prevented.`);
      continue;
    }

    let hist;
    try {
      hist = (await fs.query({
        from: [{ collectionId: 'messages' }],
        orderBy: [{ field: { fieldPath: 'createdAt' }, direction: 'DESCENDING' }], limit: 6
      }, `chats/${m.chatId}`)).reverse();
    } catch (error) {
      if (isPermissionDenied(error)) {
        await mark('not-eligible');
        console.log(`Skipped a private chat request for ${bot.name}; chat history is not available to the Runner.`);
        continue;
      }
      throw error;
    }
    if (!(await reserveBotAction(bot)) || !(await reserveChatReply(bot, m.fromUid))) { await mark('rate-limited'); continue; }

    const reply = chatReply({ bot, text: userText, history: hist });
    // Memory is optional; a missing/denied consent projection never blocks a normal chat reply.
    let memoryConsent = null;
    try { memoryConsent = await fs.get(`botEngagement/${m.fromUid}`); }
    catch (error) { if (!isPermissionDenied(error)) throw error; }
    const memoryEnabled = hasBotMemoryConsent(memoryConsent) && SMART_BOT_IDS.has(bot.id);
    const memoryId = botMemoryDocId(bot.id, m.fromUid);
    let savedMemory = null;
    if (!DRY && memoryEnabled) {
      try { savedMemory = await fs.get(`botMemories/${memoryId}`); }
      catch (error) {
        if (!isPermissionDenied(error)) throw error;
        console.warn('Saved bot memory was unavailable; continuing without it.');
      }
    }
    const replyText = DRY ? reply.text : await generateText({
      bot, kind: 'chat', source: userText,
      history: hist.filter((item) => item.id !== messageId).map(({ uid, text }) => ({ uid, text })),
      memoryContext: savedMemory?.summary || '',
      fallback: reply.text
    });
    if (DRY) console.log(`[dry] chat reply prepared as ${bot.name} (${reply.intent}); private text and Gemini calls suppressed.`);
    else {
      let storedReplyText = replyText;
      try {
        await fs.create(`chats/${m.chatId}/messages`, { uid: bot.id, text: replyText, image: '', ai: true, createdAt: new Date() }, replyMessageId);
      } catch (error) {
        if (isPermissionDenied(error)) { await mark('not-eligible'); continue; }
        const existing = await fs.get(replyPath);
        if (!existing) throw error;
        storedReplyText = existing.text;
      }
      try {
        await fs.patch(`chats/${m.chatId}`, { lastMessage: { text: storedReplyText, uid: bot.id }, lastAt: new Date() });
      } catch (error) {
        if (isPermissionDenied(error)) { await mark('not-eligible'); continue; }
        throw error;
      }

      // Persist only a bounded, non-sensitive summary after an explicit user opt-in.
      // Other bots/users cannot read this document; the raw transcript is never copied here.
      if (memoryEnabled && process.env.GEMINI_API_KEY && ['bot_01', 'bot_02', 'bot_03'].includes(bot.id)) {
        try {
          if (await reserveGeminiRequest()) {
            const summary = await updateSmartBotMemory({
              bot, existingSummary: savedMemory?.summary || '',
              messages: [...hist.filter((item) => item.id !== messageId), userMessage, { uid: bot.id, text: storedReplyText }]
            });
            if (summary || savedMemory) {
              const memoryData = { ownerUid: m.fromUid, botId: bot.id, chatId: m.chatId, summary, updatedAt: new Date() };
              if (savedMemory) await fs.patch(`botMemories/${memoryId}`, memoryData);
              else await fs.create('botMemories', { ...memoryData, createdAt: new Date() }, memoryId).catch(async () => {
                // Another run may have created it concurrently; update the same isolated record.
                await fs.patch(`botMemories/${memoryId}`, memoryData);
              });
            }
          } else console.warn('Gemini daily request budget reached; memory update skipped.');
        } catch (error) {
          if (isPermissionDenied(error)) console.warn('Bot memory update skipped because access or consent is no longer available.');
          else console.warn('Bot memory update failed; the chat reply remains saved.');
        }
      }
      // Never put private conversation text in audit logs.
      await log(bot, 'chat', m.chatId, reply.intent);
    }
    spend(st, bot);
    st.daily.chat[m.fromUid] = (st.daily.chat[m.fromUid] || 0) + 1;
    st.daily.chatAt[m.fromUid] = Date.now();
    stats.chats++;
    await mark();
    console.log(`Chat reply as ${bot.name} (${reply.intent}/${reply.lang})`);
  }

  }
  if (!DRY) await saveState(st);
  console.log(`Done: ${stats.posts} post(s), ${stats.comments} comment(s), ${stats.reactions} reaction(s), ${stats.chats} chat repl${stats.chats === 1 ? 'y' : 'ies'}.`);
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
