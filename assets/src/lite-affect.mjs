import { tierOf, TIERS } from './liking.js';

const MINUTE_MS = 60000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const FAMILIAR = TIERS.findIndex(tier => tier.label === '熟人');
const BACKGROUND_WAKES = new Set(['proactiveCheck', 'presence', 'probability', 'timeout']);
const between = (n, min, max) => Math.min(max, Math.max(min, n));
const controlScore = n => Number.isFinite(n) ? between(n, 0, 1) : 1;
const roundScore = n => Math.round(n * 1e12) / 1e12;

export const endChatEnabled = cfg => cfg?.socialV2?.endChat !== false;
export const controlEnabled = cfg => cfg?.socialV2?.emotion?.control !== false;
export const isEndChatBackgroundWake = (key, reason) => String(key).startsWith('group:') && BACKGROUND_WAKES.has(reason);

export function endChatWakeDelayMs(key, reason, st, cfg, now = Date.now()) {
  if (!isEndChatBackgroundWake(key, reason) || !endChatEnabled(cfg) || cfg?.socialV2?.lite?.enabled !== true) return 0;
  return Number.isSafeInteger(st?.coolDownUntil) ? Math.max(0, st.coolDownUntil - now) : 0;
}

export function endChatDurationMs(disappointment, likingScore, random = Math.random()) {
  const score = Number.isFinite(disappointment) ? between(disappointment, 0, 1) : 0;
  const familiarity = Math.max(0, TIERS.indexOf(tierOf(likingScore)) - FAMILIAR + 1);
  const minutes = between(90 + Math.floor(score * 10 + 1e-9) * 15 - familiarity * 10, 20, 360);
  const jitter = Number.isFinite(random) ? between(random, 0, 1) : 0.5;
  return Math.round(minutes * MINUTE_MS * (0.8 + 0.4 * jitter));
}

const RECEIPT_MAX = 256;
const validSeq = n => Number.isSafeInteger(n) && n > 0;
const naturalDay = now => {
  const d = new Date(now);
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
};

export function isFreshAffectMessage(m) {
  return validSeq(m?.seq) && m.isSelf !== true && !m.poke && m.kind !== 'poke';
}

export function authorizeLiteAffect(st, key, actions, snapshot, cfg, now = Date.now()) {
  const allowed = {};
  if (!actions || actions.__degraded) return allowed;
  const fresh = [...new Set((Array.isArray(snapshot?.messages) ? snapshot.messages : [])
    .filter(isFreshAffectMessage).map(m => m.seq))];
  const seq = Object.hasOwn(actions, 'emotionSeq') ? actions.emotionSeq : (fresh.length === 1 ? fresh[0] : 0);
  const disappointed = cfg?.socialV2?.emotion?.disappoint === true
    && (['small','mid','big'].includes(actions.disappointLevel) || actions.repair === true);
  const control = controlEnabled(cfg) && (actions.pushed === true || actions.apologized === true);
  if ((disappointed || control) && validSeq(seq) && fresh.includes(seq) && seq > (st.emotionReceiptFloor || 0)) {
    const receipts = st.emotionReceipts ||= {};
    const seen = receipts[seq] || 0;
    let bits = seen;
    if (disappointed && !(seen & 1)) {
      if (['small','mid','big'].includes(actions.disappointLevel)) allowed.disappointLevel = actions.disappointLevel;
      if (actions.repair === true) allowed.repair = true;
      bits |= 1;
    }
    if (control && !(seen & 2)) {
      if (actions.pushed === true) allowed.pushed = true;
      if (actions.apologized === true) allowed.apologized = true;
      bits |= 2;
    }
    if (bits !== seen) {
      allowed.emotionSeq = seq;
      receipts[seq] = bits;
      const keys = Object.keys(receipts).map(Number).sort((a,b) => a - b);
      for (const old of keys.slice(0, Math.max(0, keys.length - RECEIPT_MAX))) {
        delete receipts[old];
        st.emotionReceiptFloor = old; // 记录裁剪边界，旧消息不会因淘汰而再次计分。
      }
    }
  }
  if (endChatEnabled(cfg) && key.startsWith('group:') && actions.endChat === true) {
    const today = naturalDay(now);
    const used = st.endChatDay === today ? (st.endChatCount || 0) : 0;
    if (used < 3) {
      st.endChatDay = today;
      st.endChatCount = used + 1;
      allowed.endChat = true;
    }
  }
  return allowed;
}

export function liteAffectStateFields(raw = {}, cfg, now = Date.now()) {
  const fields = {};
  if (validSeq(raw.emotionReceiptFloor)) fields.emotionReceiptFloor = raw.emotionReceiptFloor;
  if (raw.emotionReceipts && typeof raw.emotionReceipts === 'object') {
    const receipts = Object.entries(raw.emotionReceipts)
      .filter(([k,v]) => validSeq(Number(k)) && String(Number(k)) === k && Number(k) > (fields.emotionReceiptFloor || 0)
        && Number.isInteger(v) && v >= 1 && v <= 3)
      .sort(([a],[b]) => Number(a) - Number(b));
    if (receipts.length > RECEIPT_MAX) fields.emotionReceiptFloor = Number(receipts[receipts.length - RECEIPT_MAX - 1][0]);
    fields.emotionReceipts = Object.fromEntries(receipts.slice(-RECEIPT_MAX));
  }
  if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(raw.endChatDay ?? '') && Number.isInteger(raw.endChatCount)
    && raw.endChatCount > 0 && raw.endChatCount <= 3) {
    fields.endChatDay = raw.endChatDay;
    fields.endChatCount = raw.endChatCount;
  }
  if (Number.isSafeInteger(raw.coolDownUntil) && raw.coolDownUntil > 0) fields.coolDownUntil = raw.coolDownUntil;
  if (controlEnabled(cfg) || Object.hasOwn(raw, 'control') || Object.hasOwn(raw, 'controlUpdatedAt')) {
    const control = controlScore(raw.control);
    const at = raw.controlUpdatedAt;
    fields.control = control;
    fields.controlUpdatedAt = control === 1 ? 0 : (Number.isSafeInteger(at) && at > 0 && at <= now ? at : now);
  }
  return fields;
}

export function readLiteControl(st, now = Date.now()) {
  const at = st?.controlUpdatedAt;
  const days = Number.isSafeInteger(at) && at > 0 ? Math.max(0, Math.floor((now - at) / DAY_MS)) : 0;
  return roundScore(between(controlScore(st?.control) + days * 0.02, 0, 1));
}

export function updateLiteControl(st, actions, cfg, now = Date.now()) {
  if (!controlEnabled(cfg) || !actions || actions.__degraded) return;
  const delta = (actions.pushed === true ? -0.15 : 0) + (actions.apologized === true ? 0.08 : 0);
  if (!delta) return;
  st.control = roundScore(between(readLiteControl(st, now) + delta, 0, 1));
  st.controlUpdatedAt = st.control === 1 ? 0 : now;
}
