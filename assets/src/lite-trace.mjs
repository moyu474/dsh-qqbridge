import { createHash, randomUUID } from 'node:crypto';

const REASONS = new Set(['private','atMention','nameMention','question','speaker','keyword','anyMessage','replyCheck','timeout','proactiveCheck','presence','probability','poke','bootstrap','admin']);
const FINISH_REASONS = new Set(['stop','length','content_filter','tool_calls','insufficient_system_resource']);
const STATUSES = new Set(['processed','cooldown','skipped','failed']);
const count = v => Number.isSafeInteger(v) && v >= 0 ? v : 0;
const seqs = items => [...new Set(items.map(m => count(m?.seq)).filter(Boolean))].slice(0, 100);
const actionsOf = a => ({
  replyCount: Array.isArray(a?.reply) ? a.reply.length : (typeof a?.reply === 'string' && a.reply ? 1 : 0),
  sticker: !!a?.sticker, poke: !!a?.poke, voice: !!a?.voice, research: !!a?.research, recall: !!a?.recall,
  endChat: a?.endChat === true, pushed: a?.pushed === true, apologized: a?.apologized === true,
  disappointLevel: ['small','mid','big'].includes(a?.disappointLevel) ? a.disappointLevel : null,
  repair: a?.repair === true, emotionSeq: count(a?.emotionSeq) || null,
});

export function liteTraceTag(agentToken) {
  return typeof agentToken === 'string' && agentToken.length >= 16
    ? createHash('sha256').update('qqbridge-lite-trace\0').update(agentToken).digest('hex').slice(0, 24)
    : null;
}

export function createLiteTrace(st, reason, { status, snapshot, actions, report, calls, outputTokens, finishReason, elapsedMs, now = Date.now() } = {}) {
  const all = Array.isArray(snapshot?.messages) ? snapshot.messages : [];
  const base = String(reason || '').split(':', 1)[0];
  const accepted = report?.affectAccepted;
  return {
    v: 1, id: randomUUID(), t: now, conversation: liteTraceTag(st?.agentToken),
    reason: REASONS.has(base) ? base : 'other', status: STATUSES.has(status) ? status : 'processed',
    freshSeqs: seqs(all.filter(m => !m?.isSelf)), freshSelfSeqs: seqs(all.filter(m => m?.isSelf)),
    partialSnapshot: snapshot?.partial === true,
    cooldownRemainingMs: count(st?.coolDownUntil) > now ? st.coolDownUntil - now : 0,
    modelCalls: count(calls), outputTokens: count(outputTokens), elapsedMs: count(elapsedMs),
    finishReason: FINISH_REASONS.has(finishReason) ? finishReason : null,
    actions: actions ? actionsOf(actions) : null,
    affectAccepted: accepted ? actionsOf(accepted) : null,
    textAttempted: count(report?.textAttempted), sent: count(report?.sent), errors: Array.isArray(report?.errors) ? report.errors.length : 0,
    voiceSent: report?.voice ? 1 : 0, stickersSent: report?.sticker ? 1 : 0,
  };
}
