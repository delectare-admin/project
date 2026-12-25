'use strict';

const { createHash } = require('node:crypto');
const { normalizeVisibility } = require('./video-metadata.cjs');

const CONTROL_DOC_PATH = 'anonymousCommentControl/config';
const RATE_LIMIT_COLLECTION = 'anonymousCommentRateLimits';

const MAX_BODY_BYTES = 8192;
const MAX_TEXT_LENGTH = 300;
const MAX_NEWLINES = 5;

const INTERVAL_MS = 30000;          // 1 post per 30 seconds
const WINDOW_MS = 600000;           // 3 posts per 10 minutes
const MAX_PER_WINDOW = 3;
const MAX_PER_DAY = 20;             // 20 posts per JST day
const DUPLICATE_WINDOW_MS = 600000; // reject duplicate text within 10 minutes

const DAY_MS = 86400000;
const JST_OFFSET_MS = 32400000;

// Preserve \n (\u000a); strip other control chars and bidirectional/line-separator control chars.
const CONTROL_CHARS_RE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const URL_SCHEME_RE = /(?:https?|ftp|javascript|data|mailto)\s*:/i;
const URL_WWW_RE = /(?:^|[\s(「『【（<])www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+/i;
const URL_DOMAIN_RE = /(?:^|[\s(「『【（<])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.(?:com|net|org|jp|co\.jp|ne\.jp|or\.jp|go\.jp|ac\.jp|io|co|me|tv|gg|ly|be|to|cc|xyz|info|biz|app|dev|site|online|shop|link|click|page|live|stream|ru|cn|kr|uk|de|fr|us|au|ca|ai|pro|top|icu|vip|club|work|fun)(?:[/:?#\s)）」』】>]|$)/i;
const URL_PATH_DOMAIN_RE = /(?:^|[\s(「『【（<])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z]{2,}\/[^\s]*/i;

function nowDay(now) {
  return new Date(now + JST_OFFSET_MS).toISOString().slice(0, 10);
}

function dayEnd(now) {
  return (Math.floor((now + JST_OFFSET_MS) / DAY_MS) + 1) * DAY_MS - JST_OFFSET_MS;
}

function validRequestId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function validVideoId(value) {
  return (
    typeof value === 'string' &&
    value.startsWith('videos/') &&
    value.length > 7 &&
    Buffer.byteLength(value, 'utf8') <= 1024 &&
    !/[\u0000-\u001f\u007f]/.test(value) &&
    !value.split('/').some(part => part === '.' || part === '..')
  );
}

function containsUrl(text) {
  const normalized = text.normalize('NFKC');
  return (
    URL_SCHEME_RE.test(normalized) ||
    URL_WWW_RE.test(normalized) ||
    URL_DOMAIN_RE.test(normalized) ||
    URL_PATH_DOMAIN_RE.test(normalized)
  );
}

function sanitizeCommentText(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, message: 'コメントの本文を確認してください。', code: 'invalid-text' };
  }

  const cleaned = raw
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\n(?:[ \t\u3000]*\n){2,}/g, '\n\n')
    .trim();

  if (!cleaned) {
    return { ok: false, message: 'コメントを入力してください。', code: 'empty-text' };
  }

  const newlineCount = (cleaned.match(/\n/g) || []).length;
  if (newlineCount > MAX_NEWLINES) {
    return {
      ok: false,
      message: `未ログインのコメントの改行は${MAX_NEWLINES}回までにしてください。`,
      code: 'too-many-newlines'
    };
  }

  if (cleaned.length > MAX_TEXT_LENGTH) {
    return {
      ok: false,
      message: `未ログインのコメントは${MAX_TEXT_LENGTH}文字以内で入力してください。`,
      code: 'text-too-long'
    };
  }

  if (containsUrl(cleaned)) {
    return {
      ok: false,
      message: '未ログインのコメントにはURLを含められません。',
      code: 'url-not-allowed'
    };
  }

  return { ok: true, text: cleaned };
}

function hashNormalizedText(text) {
  const normalized = String(text ?? '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function normalizeIp(raw) {
  if (typeof raw !== 'string') return '';
  let ip = raw.trim().toLowerCase();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (!ip || ip.length > 64 || !/^[0-9a-f:.]+$/.test(ip)) return '';
  return ip;
}

// On Cloud Run / Cloud Functions Gen 2 behind Google Front End, the rightmost
// X-Forwarded-For entry is appended by Google's load balancer and cannot be spoofed
// by the client prepending fake headers.
function extractClientIp(request) {
  const xff = typeof request.get === 'function'
    ? request.get('x-forwarded-for')
    : request.headers?.['x-forwarded-for'];

  if (typeof xff === 'string' && xff.trim()) {
    const parts = xff.split(',').map(part => normalizeIp(part)).filter(Boolean);
    if (parts.length > 0) {
      return parts[parts.length - 1];
    }
  }

  const fallback = normalizeIp(request.ip || request.socket?.remoteAddress || '');
  return fallback;
}

function hashClientIp(ip, salt) {
  if (typeof ip !== 'string' || !ip || typeof salt !== 'string' || !salt) {
    throw new Error('missing-ip-or-salt');
  }
  return createHash('sha256').update(`${salt}:${ip}`, 'utf8').digest('hex');
}

function isKillSwitchDisabled(data) {
  if (!data || typeof data !== 'object') return false;
  return data.enabled === false || data.disabled === true;
}

function rateLimitMessage(reason, retryAfter) {
  if (reason === 'daily') {
    return `本日の未ログインコメントの投稿上限（1日${MAX_PER_DAY}回）に達しました。ログインして投稿するか、明日またお試しください。`;
  }
  if (reason === 'window') {
    return `短時間に投稿が集中しています。あと${retryAfter}秒待ってから送信してください。`;
  }
  return `連続投稿はできません。あと${retryAfter}秒待ってから送信してください。`;
}

async function checkVideoPolicy(bucket, videoId, text) {
  let metadata;
  try {
    [metadata] = await bucket.file(videoId).getMetadata();
  } catch (error) {
    if (Number(error?.code) === 404) {
      return { ok: false, status: 404, message: '動画が見つかりません。', code: 'video-not-found' };
    }
    return {
      ok: false,
      status: 503,
      message: '動画の設定を取得できませんでした。少し待ってから再試行してください。',
      code: 'video-policy-unavailable'
    };
  }

  const cm = metadata?.metadata || {};
  const rawVisibility = cm.visibility;
  if (
    rawVisibility !== undefined &&
    rawVisibility !== '' &&
    !['public', 'unlisted', 'private'].includes(rawVisibility)
  ) {
    return {
      ok: false,
      status: 403,
      message: 'この動画では未ログインでコメントを投稿できません。',
      code: 'invalid-visibility'
    };
  }

  const visibility = normalizeVisibility(rawVisibility);
  if (visibility === 'private') {
    return {
      ok: false,
      status: 403,
      message: 'この動画は非公開です。',
      code: 'video-private'
    };
  }

  if (cm.commentsEnabled === 'false') {
    return {
      ok: false,
      status: 403,
      message: '投稿者がコメント欄をオフにしています。',
      code: 'comments-disabled'
    };
  }

  let words;
  try {
    words = JSON.parse(cm.mutedCommentWords || '[]');
  } catch {
    return {
      ok: false,
      status: 500,
      message: '動画のミュートワード設定を確認してください。',
      code: 'invalid-muted-words'
    };
  }

  if (
    !Array.isArray(words) ||
    words.length > 30 ||
    words.some(w => typeof w !== 'string' || w.length > 30)
  ) {
    return {
      ok: false,
      status: 500,
      message: '動画のミュートワード設定を確認してください。',
      code: 'invalid-muted-words'
    };
  }

  const normalized = text.normalize('NFKC').toLowerCase();
  if (
    words.some(w =>
      w.trim() &&
      normalized.includes(w.normalize('NFKC').toLowerCase().trim())
    )
  ) {
    return {
      ok: false,
      status: 400,
      message: '投稿者のミュートワードが含まれています。',
      code: 'muted-word'
    };
  }

  return { ok: true };
}

function createAnonymousCommentHandler({
  db,
  bucket,
  FieldValue,
  checkApp,
  getIpSalt,
  now = Date.now,
  log = (tag, detail) => console.warn(tag, detail)
}) {
  return async (request, response) => {
    response.set('Cache-Control', 'no-store');

    const fail = (status, message, extra = {}) =>
      response.status(status).json({ ok: false, error: message, ...extra });

    try {
      if (request.method !== 'POST') {
        response.set('Allow', 'POST');
        return fail(405, 'POSTで送信してください。', { code: 'method-not-allowed' });
      }

      if (Buffer.isBuffer(request.rawBody) && request.rawBody.length > MAX_BODY_BYTES) {
        return fail(413, '送信データが大きすぎます。', { code: 'payload-too-large' });
      }

      if (typeof checkApp !== 'function' || !(await checkApp(request))) {
        return fail(401, '安全性を確認できませんでした。ページを再読み込みしてください。', {
          code: 'app-check-failed'
        });
      }

      const body = request.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return fail(400, '送信内容を確認してください。', { code: 'invalid-body' });
      }

      if (body.parentId !== undefined && body.parentId !== null && body.parentId !== '') {
        return fail(400, '未ログインでは返信できません。ログインして返信してください。', {
          code: 'reply-not-allowed'
        });
      }

      if (!validVideoId(body.videoId)) {
        return fail(400, '動画IDを確認してください。', { code: 'invalid-video-id' });
      }

      if (body.requestId !== undefined && !validRequestId(body.requestId)) {
        return fail(400, '投稿リクエストを確認してください。', { code: 'invalid-request-id' });
      }

      const textResult = sanitizeCommentText(body.text);
      if (!textResult.ok) {
        return fail(400, textResult.message, { code: textResult.code });
      }

      const ipSalt = typeof getIpSalt === 'function' ? String(getIpSalt() || '').trim() : '';
      if (!ipSalt) {
        log('anonymous_comment_missing_salt', { reason: 'secret-unconfigured' });
        return fail(503, '現在、未ログインコメントの設定を確認しています。しばらくしてからお試しください。', {
          code: 'service-misconfigured'
        });
      }

      const clientIp = extractClientIp(request);
      if (!clientIp) {
        return fail(400, '送信元を確認できませんでした。少し待ってから再試行してください。', {
          code: 'client-ip-unavailable'
        });
      }

      const ipHash = hashClientIp(clientIp, ipSalt);

      // Fast emergency kill-switch check before querying GCS metadata.
      const controlRef = db.doc(CONTROL_DOC_PATH);
      const preControlSnap = await controlRef.get();
      if (preControlSnap.exists && isKillSwitchDisabled(preControlSnap.data())) {
        return fail(
          403,
          '現在、未ログインでのコメント投稿は一時停止しています。ログインして投稿してください。',
          { code: 'anonymous-comment-disabled' }
        );
      }

      const videoPolicy = await checkVideoPolicy(bucket, body.videoId, textResult.text);
      if (!videoPolicy.ok) {
        return fail(videoPolicy.status, videoPolicy.message, { code: videoPolicy.code });
      }

      const textHash = hashNormalizedText(textResult.text);
      const rateRef = db.doc(`${RATE_LIMIT_COLLECTION}/${ipHash}`);
      const postRef = body.requestId
        ? db.doc(
            'comments/ac_' +
              createHash('sha256')
                .update(`${ipHash}:${body.requestId}`, 'utf8')
                .digest('hex')
          )
        : db.collection('comments').doc();

      const txResult = await db.runTransaction(async tx => {
        const [controlSnap, rateSnap, existingSnap] = await Promise.all([
          tx.get(controlRef),
          tx.get(rateRef),
          body.requestId ? tx.get(postRef) : Promise.resolve(null)
        ]);

        if (controlSnap.exists && isKillSwitchDisabled(controlSnap.data())) {
          return {
            ok: false,
            status: 403,
            code: 'anonymous-comment-disabled',
            message: '現在、未ログインでのコメント投稿は一時停止しています。ログインして投稿してください。'
          };
        }

        if (existingSnap?.exists) {
          const old = existingSnap.data() || {};
          if (
            old.isAnonymous !== true ||
            old.type !== 'normal' ||
            (old.parentId ?? null) !== null ||
            old.videoId !== body.videoId ||
            old.text !== textResult.text
          ) {
            return {
              ok: false,
              status: 400,
              code: 'request-mismatch',
              message: '投稿リクエストが一致しません。'
            };
          }
          return { ok: true, commentId: postRef.id, replayed: true };
        }

        const currentNow = now();
        const day = nowDay(currentNow);
        const old = rateSnap.data() || {};
        const recent = (Array.isArray(old.recent) ? old.recent : [])
          .filter(t => Number.isSafeInteger(t) && t > currentNow - WINDOW_MS && t <= currentNow + 5000)
          .sort((a, b) => a - b);

        const dayCount =
          old.day === day && Number.isSafeInteger(old.dayCount) && old.dayCount >= 0
            ? old.dayCount
            : 0;

        const waitInterval = recent.length > 0
          ? recent[recent.length - 1] + INTERVAL_MS - currentNow
          : 0;
        const waitWindow = recent.length >= MAX_PER_WINDOW
          ? recent[0] + WINDOW_MS - currentNow
          : 0;
        const waitDay = dayCount >= MAX_PER_DAY
          ? dayEnd(currentNow) - currentNow
          : 0;

        const waitMs = Math.max(0, waitInterval, waitWindow, waitDay);
        if (waitMs > 0) {
          const retryAfter = Math.max(1, Math.ceil(waitMs / 1000));
          const reason = waitDay >= waitMs && waitDay > 0
            ? 'daily'
            : waitWindow >= waitMs && waitWindow > 0
              ? 'window'
              : 'interval';
          return {
            ok: false,
            status: 429,
            code: 'rate-limited',
            reason,
            retryAfter,
            message: rateLimitMessage(reason, retryAfter)
          };
        }

        const recentTexts = (Array.isArray(old.recentTexts) ? old.recentTexts : [])
          .filter(
            item =>
              item &&
              typeof item.hash === 'string' &&
              Number.isSafeInteger(item.at) &&
              item.at > currentNow - DUPLICATE_WINDOW_MS &&
              item.at <= currentNow + 5000
          )
          .sort((a, b) => a.at - b.at);

        const duplicateHit = recentTexts.find(item => item.hash === textHash);
        if (duplicateHit) {
          const dupWaitMs = Math.max(1000, duplicateHit.at + DUPLICATE_WINDOW_MS - currentNow);
          const retryAfter = Math.max(1, Math.ceil(dupWaitMs / 1000));
          return {
            ok: false,
            status: 429,
            code: 'duplicate-text',
            reason: 'duplicate',
            retryAfter,
            message: '直近に同じ内容のコメントが投稿されています。内容を変えて少し待ってから送信してください。'
          };
        }

        recent.push(currentNow);
        recentTexts.push({ hash: textHash, at: currentNow });

        tx.set(rateRef, {
          recent,
          recentTexts: recentTexts.slice(-20),
          day,
          dayCount: dayCount + 1,
          updatedAtMs: currentNow
        });

        // Public comment document: strictly NO ipHash, raw IP, or personal identifiers.
        tx.create(postRef, {
          videoId: body.videoId,
          text: textResult.text,
          author: '匿名',
          authorUid: null,
          isAnonymous: true,
          type: 'normal',
          parentId: null,
          editCount: 0,
          likes: 0,
          dislikes: 0,
          ratingSchemaVersion: 2,
          ratingRevision: 0,
          createdAt: FieldValue.serverTimestamp()
        });

        return { ok: true, commentId: postRef.id, createdAtMs: currentNow };
      });

      if (!txResult.ok) {
        if (txResult.status === 429 && txResult.retryAfter) {
          response.set('Retry-After', String(txResult.retryAfter));
          return fail(429, txResult.message, {
            code: txResult.code,
            reason: txResult.reason,
            retryAfter: txResult.retryAfter
          });
        }
        return fail(txResult.status, txResult.message, { code: txResult.code });
      }

      return response.status(200).json({
        ok: true,
        commentId: txResult.commentId,
        ...(Number.isSafeInteger(txResult.createdAtMs) ? { createdAtMs: txResult.createdAtMs } : {}),
        ...(txResult.replayed ? { replayed: true } : {})
      });
    } catch (error) {
      const errCode = String(error?.code || error?.name || 'anonymous-comment-error')
        .replace(/[^A-Za-z0-9_.:-]/g, '')
        .slice(0, 64);
      log('anonymous_comment_exception', { code: errCode });
      return fail(503, 'コメントを送信できませんでした。少し待ってから再試行してください。', {
        code: 'internal-error'
      });
    }
  };
}

module.exports = {
  CONTROL_DOC_PATH,
  RATE_LIMIT_COLLECTION,
  MAX_BODY_BYTES,
  MAX_TEXT_LENGTH,
  MAX_NEWLINES,
  INTERVAL_MS,
  WINDOW_MS,
  MAX_PER_WINDOW,
  MAX_PER_DAY,
  DUPLICATE_WINDOW_MS,
  nowDay,
  dayEnd,
  validVideoId,
  validRequestId,
  containsUrl,
  sanitizeCommentText,
  hashNormalizedText,
  extractClientIp,
  hashClientIp,
  isKillSwitchDisabled,
  createAnonymousCommentHandler
};
