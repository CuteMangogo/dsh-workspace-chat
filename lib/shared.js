// 工作区群聊 · 共享契约
//
// Host 半（lib/index.js）和 Client 半（lib/client.js）都要用同一套路径与形状。
// 这里**不能** import 任何 @deepseek-ai/*：client bundle 是手写的 CJS 包装，
// 不走 Node 解析。

/** 面板数据的读写入口。全部挂在 webServer 上，由 dsh-connection 统一鉴权。 */
export const ROUTES = {
  /** GET：整块快照（工作区、成员、群消息、私聊、公告栏）。 */
  STATE: '/workspace-chat/state',
  /** POST：发消息 { to, text }。 */
  SEND: '/workspace-chat/send',
  /** POST：写群公告 { text }。 */
  ANNOUNCE: '/workspace-chat/announce',
  /** POST：写主线准则 { targetId, text }。 */
  NOTES: '/workspace-chat/notes',
  /** POST：请某个会话读准则 { targetId }。 */
  NUDGE: '/workspace-chat/nudge',
  /** POST：开启/关闭本工作区的群聊 { enabled }。 */
  ENABLE: '/workspace-chat/enable',
  /** POST：置顶/取消置顶某个成员 { targetId, pinned }。 */
  PIN: '/workspace-chat/pin',
  /**
   * POST：群管理。
   *   { action: 'create', name, members: [编号] } → 建群
   *   { action: 'delete', id }                     → 解散
   */
  GROUP: '/workspace-chat/group',
  /** POST：前端异常上报 { message }，直接写进 Host 诊断日志。 */
  LOG: '/workspace-chat/log',
  /** POST：由 Host 调系统浏览器打开独立窗口 { url }。 */
  OPEN: '/workspace-chat/open',
  /**
   * POST：永久清屏 { conversation, restored? }
   *   conversation 形如 `group:main` / `thread:2-3`
   *   restored=true 表示撤销清屏，旧消息重新可见
   */
  CLEAR: '/workspace-chat/clear',
  /** GET：独立窗口应用页。 */
  APP: '/workspace-chat/app',
  /** GET：可选会话列表（独立窗口没带 sessionId 时用）。 */
  SESSIONS: '/workspace-chat/sessions',
};

/** 消息类别：决定在面板里长什么样、以及模型怎么理解它。 */
export const KIND = {
  /** 群聊：所有人可见。 */
  GROUP: 'group',
  /** 私聊：只有收发双方可见。 */
  DIRECT: 'direct',
};

export const MAX_MESSAGE_BYTES = 64 * 1024;

// ── 头像配色 ──────────────────────────────────────────────────────────────
//
// 编号决定颜色，编号不变颜色就不变，看起来才像「同一个人」。
// 用黄金角在色环上跳，相邻编号的颜色差得最远：
//   色相 = (编号 × 137.508°) mod 360°
// 再按每 3 个一轮微调明度/饱和，让 40 个以内都保持可区分。
// 40 之后继续按同一规律走，不会出现两个完全一样的颜色（周期 360）。

const GOLDEN_ANGLE = 137.508;

/**
 * 给一个编号算出稳定颜色。
 * @param {number} no 成员编号（从 1 开始）
 * @returns {string} hsl() 颜色
 */
export function colorFor(no) {
  const n = Number.isFinite(no) && no > 0 ? Math.floor(no) : 1;
  const hue = (n * GOLDEN_ANGLE) % 360;
  // 明暗与饱和各按 3 步轮回，让色相相近时也能靠明暗分开
  const light = [46, 54, 62][n % 3];
  const sat = [62, 70, 56][Math.floor(n / 3) % 3];
  return `hsl(${hue.toFixed(1)} ${sat}% ${light}%)`;
}

/** 名字首字，用作头像里的字。 */
export function initialOf(title) {
  const text = String(title ?? '').trim();
  if (text === '') return '?';
  const first = [...text][0];
  return first === undefined ? '?' : first;
}
