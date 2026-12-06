// Shared by bridge and the independent watchdog. Never include credentials or actual account IDs in diagnostics.
export const layer = (ok, reason) => ({ ok: !!ok, reason });
export const unknown = reason => layer(false, '未确认：' + reason);
export const isUnknown = item => item?.reason?.startsWith('未确认：') === true;
// 「按配置关掉审核」是我们的选择，不是故障。上游真的禁用（"内容审核模块不可用"）不算。
export const isAcceptedOff = (key, item) => key === 'contentGuard' && /已关闭内容审核/.test(item?.reason || '');
export const fixedEndpoint = cfg => cfg?.snowluma?.followDiscoveredEndpoint === false;

export function assessLogin(httpOK, body, expected) {
  const ok = httpOK && body?.retcode === 0 && body.status !== 'failed';
  const onebot = layer(ok, ok ? 'get_login_info 成功' : 'get_login_info 请求或返回值异常');
  const want = String(expected ?? '').trim();
  const actual = String(body?.data?.user_id ?? '');
  const account = !ok ? unknown('OneBot 未返回登录信息')
    : !want ? unknown('无法核对账号：未配置 snowluma.expectedUserId')
    : !/^[1-9][0-9]*$/.test(actual) ? layer(false, '接口可用，但未返回有效的登录账号')
    : actual !== want ? layer(false, '接口可用，但登录账号与配置不符')
    : layer(true, '登录账号与配置一致');
  return { onebot, account };
}

export async function probeLogin(cfg, fetcher = fetch) {
  const c = cfg?.snowluma ?? {};
  try {
    const base = String(c.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const r = await fetcher(base + '/get_login_info', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json', ...(c.accessToken ? { authorization: 'Bearer ' + c.accessToken } : {}) },
      body: '{}'
    });
    return assessLogin(r.ok, await r.json(), c.expectedUserId);
  } catch { return assessLogin(false, null, c.expectedUserId); }
}

export function assessWs(connected, fixed, good, silent) {
  if (!connected) return layer(false, 'WebSocket 未连接');
  if (!fixed && good === false) return layer(false, 'WebSocket 已连接，但上游报告接收链路异常');
  if (!fixed && silent) return layer(false, 'WebSocket 长时间未收到事件或心跳');
  return layer(true, fixed && good === false ? 'WebSocket 已连接；上游 good=false 仅作参考' : 'WebSocket 已连接');
}
export function assessPreset(ready, ids, wanted) {
  if (!ready) return layer(false, 'DSH 未就绪');
  if (!ids) return unknown('未取得 DSH 预设清单');
  return ids.includes(wanted) ? layer(true, '所需 DSH 预设可用') : layer(false, '所需 DSH 预设缺失');
}
// Only explicit backend evidence counts. Accepted sends alone cannot prove a filter is enabled.
export function observeGuard(previous, reply) {
  if (!reply || reply.retcode === 0 || reply.status !== 'failed') return previous;
  const msg = String(reply.wording || reply.message || '');
  if (/^(内容审核模块(不可用|缺失)|内容审核出错)/.test(msg)) return layer(false, '上游内容审核模块不可用');
  if (/^(色情|广告)内容被拦[：:]/.test(msg)) return layer(true, '上游已执行内容审核');
  return previous;
}
// Anchor exposes its configured mode but not the integrity check result. Never infer "working" from mode alone.
export async function configuredGuardOff(cfg, fetcher = fetch) {
  if (!fixedEndpoint(cfg)) return false;
  const c = cfg.snowluma;
  const root = String(c.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const headers = { ...(c.accessToken ? { authorization: 'Bearer ' + c.accessToken } : {}) };
  const get = async (route, method) => {
    const r = await fetcher(root + route, { method, headers, signal: AbortSignal.timeout(3500), redirect: 'error' });
    return r.ok ? r.json() : null;
  };
  try {
    const version = await get('/get_version_info', 'POST');
    if (version?.retcode !== 0 || version.data?.app_name !== 'anchor') return false;
    const panel = await get('/config', 'GET');
    return panel?.ok === true && panel.values?.['contentGuard.mode'] === 'off';
  } catch { return false; }
}
export const layerKeys = ['onebot','account','ws','dshPreset','contentGuard'];
export function freshSnapshot(snapshot, now = Date.now()) {
  const age = now - Number(snapshot?.updatedAt);
  return Number.isFinite(age) && age >= 0 && age < 600000 && layerKeys.every(k =>
    typeof snapshot?.layers?.[k]?.ok === 'boolean' && typeof snapshot.layers[k].reason === 'string');
}

export function snapshotProblems(snapshot, live, now = Date.now()) {
  const problems = [], notes = [];
  const fresh = freshSnapshot(snapshot, now);
  if (!fresh) problems.push('bridge 分层快照缺失、无效或过期');
  for (const key of layerKeys) {
    const item = live?.[key] ?? (fresh ? snapshot.layers[key] : null);
    if (item && !item.ok) {
      // 「按配置关掉审核」是我们自己的选择，不是故障：记 note 让它出现在日志里，
      // 但不触发告警邮件。上游真的禁用审核（"内容审核模块不可用"）仍走 problems。
      (isUnknown(item) || isAcceptedOff(key, item) ? notes : problems).push(key + '：' + item.reason);
    }
  }
  return { problems, notes };
}

export function makeGrayTipFilter(maxGroups = 4096) {
  const previous = new Map();
  return (kind, id, message, explicitlyAddressed = () => false, senderId = null) => {
    if (kind !== 'group') return false;
    const key = String(id);
    const lastSender = previous.get(key);
    previous.delete(key);
    const sender = String(senderId ?? '').trim();
    if (!/^\d+$/.test(sender) || !Array.isArray(message) || message.length !== 1 ||
        message[0]?.type !== 'text' || message[0].data?.text !== '[提示]' ||
        explicitlyAddressed()) return false;
    if (previous.size >= maxGroups) previous.delete(previous.keys().next().value);
    previous.set(key, sender);
    // 同群同来源的连续同形才做兜底；缺发送者时不猜。锚侧仍应输出 notice。
    return lastSender === sender;
  };
}
