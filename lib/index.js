// 工作区群聊 · Host 半
//
// 职责：
//   1. 身份注册表 —— 每个会话在工作区里有一个**永不变、永不复用**的编号。
//      这是「身份证」：改名不影响它，别人靠它认人。
//   2. 昵称解析 —— 只认用户在会话列表里**手动改的名字**（session/title 事件
//      的 source.kind === 'user'）。没有手动改名时，退回自动生成的名字，
//      并在面板里标灰表示「未确认」。
//   3. 群聊 / 私聊投递 —— 复用 DSH 自己的 user 消息通道。
//   4. 公告栏 —— 群公告（全员，新会话第一步必读）+ 主线准则（不强制）。
//   5. 面板数据路由 —— 给浏览器半提供快照与写操作。
//
// 仍然**不 import 任何 @deepseek-ai/***：插件以 link: 装进 profile，
// 解析到的是 profile 的 node_modules，和内核那份不是同一实例；解析失败会拖垮启动。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ROUTES, KIND, MAX_MESSAGE_BYTES } from './shared.js';
const DIAG = process.env.WORKSPACE_CHAT_DIAG ?? path.join(os.tmpdir(), 'dsh-workspace-chat.log');

function diag(msg) {
  if (!DIAG) return;
  try {
    fs.mkdirSync(path.dirname(DIAG), { recursive: true });
    fs.appendFileSync(DIAG, `[${new Date().toISOString()}] ${msg}\n`);
  } catch { /* 诊断失败不影响主流程 */ }
}

export const name = 'dsh-workspace-chat';
export const inject = ['sessions', 'agents', 'tools', 'systemPrompt', 'webServer'];

const MAX_ROSTER = 50;
const MAX_TIMELINE = 200;

/**
 * 构建标记。面板启动时会把它上报到诊断日志，
 * 以后排查「到底加载的是不是新代码」不用再靠猜。
 */
const BUILD = '2026-11-07T19:00+08:00';

/**
 * 操控者（你自己）的固定身份。
 *
 * 操控者不是会话，所以没有 sessionId，用这个保留 id 当发件人。
 * 编号固定为 0，永远排在成员列表最前，不参与工作区编号分配 ——
 * 这样「你」在所有工作区里都是同一个人，不会出现两个操控者。
 */
const OPERATOR = Object.freeze({
  id: '@operator',
  no: 0,
  title: '操控者',
});

/**
 * 隐式的「全体」群：成员永远是这个工作区的全部会话。
 * 以前只有它一个群，现在群可以自建，但「全体」保留为默认目的地，
 * 这样没指定群的发送行为跟以前完全一致。
 */
const MAIN_GROUP_ID = 'main';
const MAIN_GROUP_NAME = '全体';

/** 群 id：短、能进消息前缀、不会和 `main` 撞。 */
function groupId() {
  return `g${randomUUID().replace(/-/g, '').slice(0, 8)}`;
}

/**
 * 按 id 或群名找到群；"全体"/"*"/"main" 都指向隐式全体群。
 * @param groups - 自建的群列表（不含「全体」）
 * @param members - 当前工作区成员（用来展开「全体」）
 * @returns { id, name, memberNos } 或 undefined
 */
function resolveGroup(groups, members, raw) {
  const wanted = String(raw ?? '').trim();
  if (wanted === '' || wanted === '*' || wanted === MAIN_GROUP_ID || wanted === MAIN_GROUP_NAME) {
    return { id: MAIN_GROUP_ID, name: MAIN_GROUP_NAME, memberNos: members.map((m) => m.no) };
  }
  const found = (groups ?? []).find((g) => g.id === wanted || g.name === wanted);
  return found === undefined
    ? undefined
    : { id: found.id, name: found.name, memberNos: found.members };
}

// ── 编号注册表：一个工作区一个文件，编号只增不减 ────────────────────────────

/**
 * 编号注册表。
 *
 * 存成 JSON 落在 $DSH_HOME/storages/workspace-chat/<hash>.json。
 * 结构：{ next: number, bySession: { [sessionId]: number } }
 * 已经发出去的编号**永远不回收**——会话删了也不把号让给别人，
 * 否则「身份证」就失去意义了。
 */
class Registry {
  constructor(dir) {
    this.dir = dir;
    this.files = new Map(); // workspaceKey -> { data, dirty }
  }

  fileFor(workspaceKey) {
    const safe = workspaceKey.replace(/[^a-zA-Z0-9]+/g, '_').slice(0, 80);
    const digest = Buffer.from(workspaceKey).toString('base64url').slice(0, 12);
    return path.join(this.dir, `${safe}-${digest}.json`);
  }

  load(workspaceKey) {
    if (this.files.has(workspaceKey)) return this.files.get(workspaceKey);
    const file = this.fileFor(workspaceKey);
    let data = { workspace: workspaceKey, next: 1, bySession: {} };
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof data.next !== 'number' || data.next < 1) data.next = 1;
      if (typeof data.bySession !== 'object' || data.bySession === null) data.bySession = {};
    } catch { /* 首次运行或文件损坏：从 1 开始，不阻塞 */ }
    const entry = { data, dirty: false };
    this.files.set(workspaceKey, entry);
    return entry;
  }

  /** 取某会话的编号；没有就分配一个并立刻落盘（编号宁可早分配也不重号）。 */
  idOf(workspaceKey, sessionId) {
    const entry = this.load(workspaceKey);
    const existing = entry.data.bySession[sessionId];
    if (typeof existing === 'number') return existing;
    const assigned = entry.data.next;
    entry.data.next += 1;
    entry.data.bySession[sessionId] = assigned;
    this.flush(workspaceKey);
    return assigned;
  }

  flush(workspaceKey) {
    const entry = this.files.get(workspaceKey);
    if (entry === undefined) return;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const file = this.fileFor(workspaceKey);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(entry.data, null, 2), 'utf8');
      fs.renameSync(tmp, file);
      entry.dirty = false;
    } catch (error) {
      diag(`registry flush failed: ${error?.message ?? error}`);
    }
  }
}

// ── 会话与工作区 ──────────────────────────────────────────────────────────

function normalizeCwd(dir) {
  if (typeof dir !== 'string' || dir === '') return undefined;
  const trimmed = dir.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

/**
 * 用系统默认浏览器打开一个 URL。
 *
 * DSH 界面跑在 Electron 里，iframe 发起的 window.open 会被外壳拦掉，
 * 所以「独立窗口」只能交给操作系统去开。进程完全脱离，不等它结束。
 *
 * ⚠️ Windows 上**不能**用 `cmd /c start <url>`：cmd 会把 URL 里的 `&`
 * 当成命令分隔符，`...?a=1&wsc=TOKEN` 到浏览器那边只剩 `...?a=1`，
 * 令牌直接丢掉。用 rundll32 走 URL 协议处理器，不经 shell，参数不会被拆。
 */
function openInShell(url) {
  const options = { detached: true, stdio: 'ignore', windowsHide: true };
  if (process.platform === 'win32') {
    spawn('rundll32', ['url.dll,FileProtocolHandler', url], options).unref();
    return;
  }
  if (process.platform === 'darwin') {
    spawn('open', [url], options).unref();
    return;
  }
  spawn('xdg-open', [url], options).unref();
}

/**
 * 被归档的会话 id 集合。
 *
 * 归档是 DSH Workspace 注册表的全局概念：归档的会话从所有分组界面上隐藏。
 * 群聊也必须跟着隐藏 —— 否则「已经收起来的对话」还会出现在成员列表里。
 * 拿不到注册表时返回空集合（宁可多显示，也不要整个功能崩掉）。
 */
function archivedSessionIdsOf(ctx) {
  try {
    const ids = ctx.get('workspaceRegistry')?.archivedSessionIds;
    return Array.isArray(ids) ? new Set(ids) : new Set();
  } catch (error) {
    diag(`workspaceRegistry unavailable: ${error?.message ?? error}`);
    return new Set();
  }
}

/**
 * 这个工作区**登记在册**的会话 id 集合。
 *
 * 只按 cwd 过滤是不对的：会话被「从工作区移除」(detach) 之后，它的日志和目录
 * 都还在，cwd 也还是这个路径，于是会一直出现在群聊成员里 —— 用户看到的
 * 「我只有 20 个对话，这里却有 50 个」就是这么来的。
 *
 * workspaceRegistry 的 `sessionIds` 才是权威成员表（已排除 detach 和归档）。
 * 拿不到注册表时返回 undefined，调用方退回按 cwd 过滤。
 */
function workspaceMemberIdsOf(ctx, key) {
  try {
    const registry = ctx.get('workspaceRegistry');
    if (registry === undefined || typeof registry.list !== 'function') return undefined;
    const archived = new Set(registry.archivedSessionIds ?? []);
    for (const workspace of registry.list()) {
      if (normalizeCwd(workspace.path) !== key) continue;
      const ids = new Set(workspace.sessionIds ?? []);
      for (const id of archived) ids.delete(id);
      return ids;
    }
    return undefined;
  } catch (error) {
    diag(`workspaceRegistry membership failed: ${error?.message ?? error}`);
    return undefined;
  }
}

async function collectSessions(ctx, signal) {
  const byId = new Map();
  for (const session of ctx.sessions.list()) {
    byId.set(session.id, {
      id: session.id,
      cwd: session.header?.cwd,
      header: session.header,
      session,
      live: true,
      running: ctx.agents.get(session.id)?.status === 'running',
    });
  }
  const query = ctx.get('sessionQuery');
  if (query?.listSessions) {
    try {
      for (const record of await query.listSessions(signal)) {
        const id = record?.header?.id;
        if (typeof id !== 'string' || byId.has(id)) continue;
        if (record.header.cwd === undefined) continue;
        byId.set(id, {
          id,
          cwd: record.header.cwd,
          header: record.header,
          live: false,
          running: false,
        });
      }
    } catch (error) {
      diag(`listSessions failed: ${error?.message ?? error}`);
    }
  }
  // 归档的会话一律不算成员。
  const archived = archivedSessionIdsOf(ctx);
  if (archived.size > 0) {
    for (const id of archived) byId.delete(id);
  }
  return [...byId.values()];
}

/**
 * 取一个会话的显示名，**不需要打开它**。
 *
 * 事件日志只有活会话在内存里；冷会话想拿标题就得读日志文件，几十个一起读
 * 会把面板拖死。DSH 自己用「投影」解决这个问题：
 *   · 活会话 → sessionProjections.snapshot(session, ['title'])
 *   · 冷会话 → sessionProjectionCache.cachedSnapshot(header, ['title'])
 * 两者都不命中时才返回 undefined（调用方退回默认名）。
 */
function projectedTitleOf(ctx, entry) {
  try {
    const snapshot = entry.live === true
      ? ctx.get('sessionProjections')?.snapshot?.(entry.session, ['title'])
      : ctx.get('sessionProjectionCache')?.cachedSnapshot?.(entry.header, ['title']);
    const title = snapshot?.values?.title;
    return typeof title === 'string' && title.trim() !== '' ? title.trim() : undefined;
  } catch (error) {
    diag(`projection title failed for ${entry.id}: ${error?.message ?? error}`);
    return undefined;
  }
}

/**
 * 读会话的最新标题，并区分「用户手动改名」和「自动生成」。
 *
 * DSH 的 session/title 事件带 source.kind：
 *   user     —— 用户在界面上改的名字（只有这个算数）
 *   provider —— LLM 自动命名
 *   fallback —— 按首句截断的兜底命名
 * 我们要的是 user；没有就退回自动名，但标记 confirmed: false。
 */
function resolveTitle(events) {
  let latest;
  let userTitle;
  for (const event of events ?? []) {
    if (event?.type !== 'session/title') continue;
    const data = event.data;
    if (typeof data?.title !== 'string' || data.title === '') continue;
    latest = data.title;
    if (data.source?.kind === 'user') userTitle = data.title;
  }
  // 手动改过名 → 用它，并标记为「已确认」；否则退回自动名，标记未确认。
  return userTitle !== undefined
    ? { title: userTitle, named: true }
    : { title: latest, named: false };
}

function eventsOfSession(ctx, sessionId) {
  const live = ctx.sessions.get(sessionId);
  if (live !== undefined) return live.snapshotEvents();
  return undefined;
}

async function eventsOfAny(ctx, sessionId, signal) {
  const live = eventsOfSession(ctx, sessionId);
  if (live !== undefined) return live;
  const query = ctx.get('sessionQuery');
  if (query?.observeSession === undefined) return [];
  const observation = await query.observeSession(sessionId, { signal });
  try {
    return observation.events ?? [];
  } finally {
    observation?.[Symbol.dispose]?.();
  }
}

/** 一条日志里最后一次「有内容」的时间，用来排列表顺序。 */
function lastActivityOf(events) {
  let last = 0;
  for (const event of events ?? []) {
    if (event?.time === undefined) continue;
    const type = event.type;
    if (
      type === 'user/message' ||
      type === 'assistant/message' ||
      type === 'session/title' ||
      type === 'turn/start'
    ) {
      if (event.time > last) last = event.time;
    }
  }
  return last;
}

/**
 * 成员排序：置顶的永远在最前（按置顶时间新→旧），
 * 其余按最近活动时间新→旧 —— 「新信息往上叠」。
 * 活动时间相同时退回编号，保证顺序稳定不跳。
 */
function compareMembers(a, b) {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  if (a.pinned && b.pinned) return a.pinnedAt - b.pinnedAt;
  if (a.lastAt !== b.lastAt) return b.lastAt - a.lastAt;
  return a.no - b.no;
}

// ── 公告栏存储 ────────────────────────────────────────────────────────────

/**
 * 公告栏：群公告 + 每条主线的准则。
 *
 * 存 JSON 在同目录。群公告的 `revision` 用来判断某个会话是否已经读过——
 * 新会话第一次进入时如果 revision 没记过，就注入一次。
 */
class Noticeboard {
  constructor(dir) {
    this.dir = dir;
    this.cache = new Map();
  }

  fileFor(workspaceKey) {
    const safe = workspaceKey.replace(/[^a-zA-Z0-9]+/g, '_').slice(0, 80);
    const digest = Buffer.from(workspaceKey).toString('base64url').slice(0, 12);
    return path.join(this.dir, `board-${safe}-${digest}.json`);
  }

  load(workspaceKey) {
    if (this.cache.has(workspaceKey)) return this.cache.get(workspaceKey);
    const empty = {
      workspace: workspaceKey,
      /**
       * 这个工作区有没有开启群聊。默认 false —— 用户明确要求
       * 「只有我需要开的那个工作区才开」，所以新工作区一律不自动开。
       */
      enabled: false,
      /** 群公告正文。全员可见，新会话第一步必读。 */
      announcement: '',
      /** 群公告版本，每次改动 +1。 */
      announcementRevision: 0,
      /** 哪些会话读过哪个版本：{ [sessionId]: revision } */
      announcementSeen: {},
      /** 每条主线的准则：{ [sessionId]: { text, updatedAt } } */
      notes: {},
      /** 置顶的成员（按置顶时间新→旧）：[sessionId] */
      pinned: [],
      /**
       * 工作区里自建的群。默认没有记录 —— 「全体」是隐式群（id `main`，
       * 成员永远是全部会话），不需要存。
       * 每条：{ id, name, members: [编号], createdBy, createdAt }
       */
      groups: [],
      /**
       * 各会话「清屏」到什么时候：{ [会话key]: 毫秒时间戳 }。
       * 会话key 形如 `group:main` / `thread:2-3`。
       * 存盘是为了**永久生效** —— 用户清屏之后刷新、重启都不该再看到旧消息。
       * 只影响面板显示，各会话日志里的原始记录一条不少。
       */
      cleared: {},
      updatedAt: 0,
    };
    let data = empty;
    try {
      data = { ...empty, ...JSON.parse(fs.readFileSync(this.fileFor(workspaceKey), 'utf8')) };
      if (!Array.isArray(data.pinned)) data.pinned = [];
      if (!Array.isArray(data.groups)) data.groups = [];
      if (data.cleared === null || typeof data.cleared !== 'object') data.cleared = {};
    } catch { /* 首次运行 */ }
    this.cache.set(workspaceKey, data);
    return data;
  }

  save(workspaceKey) {
    const data = this.load(workspaceKey);
    data.updatedAt = Date.now();
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const file = this.fileFor(workspaceKey);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
      fs.renameSync(tmp, file);
    } catch (error) {
      diag(`noticeboard save failed: ${error?.message ?? error}`);
    }
  }

  setAnnouncement(workspaceKey, text) {
    const data = this.load(workspaceKey);
    data.announcement = text;
    data.announcementRevision += 1;
    this.save(workspaceKey);
    return data.announcementRevision;
  }

  markSeen(workspaceKey, sessionId, revision) {
    const data = this.load(workspaceKey);
    data.announcementSeen[sessionId] = revision;
    this.save(workspaceKey);
  }

  /** 这个会话是否还没读过当前版本的群公告。 */
  unseenFor(workspaceKey, sessionId) {
    const data = this.load(workspaceKey);
    if (data.announcement === '' || data.announcementRevision === 0) return undefined;
    if (data.announcementSeen[sessionId] === data.announcementRevision) return undefined;
    return data.announcement;
  }

  setNote(workspaceKey, sessionId, text) {
    const data = this.load(workspaceKey);
    data.notes[sessionId] = { text, updatedAt: Date.now() };
    this.save(workspaceKey);
  }

  noteOf(workspaceKey, sessionId) {
    return this.load(workspaceKey).notes[sessionId]?.text;
  }

  /** 这个工作区是否开启了群聊。 */
  isEnabled(workspaceKey) {
    return this.load(workspaceKey).enabled === true;
  }

  setEnabled(workspaceKey, enabled) {
    const data = this.load(workspaceKey);
    data.enabled = enabled === true;
    this.save(workspaceKey);
    return data.enabled;
  }

  /** 置顶/取消置顶一个成员；置顶的排在最前，按置顶时间新→旧。 */
  setPinned(workspaceKey, sessionId, pinned) {
    const data = this.load(workspaceKey);
    const without = data.pinned.filter((id) => id !== sessionId);
    data.pinned = pinned ? [sessionId, ...without] : without;
    this.save(workspaceKey);
    return data.pinned;
  }

  /** 自建的群（不含隐式的「全体」）。 */
  groups(workspaceKey) {
    return this.load(workspaceKey).groups;
  }

  /**
   * 建一个群。成员用**编号**存 —— 编号在一个工作区里永不改变，
   * 所以会话改名或重启都不影响成员关系。
   * @returns 新建的群；名字非法或已存在时返回 { error }。
   */
  createGroup(workspaceKey, { id, name, members, createdBy }) {
    const data = this.load(workspaceKey);
    const clean = name.trim().slice(0, 40);
    if (clean === '') return { error: '群名不能为空' };
    if (clean === MAIN_GROUP_NAME) return { error: `「${MAIN_GROUP_NAME}」是保留名` };
    if (data.groups.some((g) => g.name === clean)) return { error: `已经有一个叫「${clean}」的群了` };
    const group = {
      id,
      name: clean,
      members: [...new Set(members)].filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b),
      createdBy,
      createdAt: Date.now(),
    };
    data.groups.push(group);
    this.save(workspaceKey);
    return group;
  }

  deleteGroup(workspaceKey, id) {
    const data = this.load(workspaceKey);
    const before = data.groups.length;
    data.groups = data.groups.filter((g) => g.id !== id);
    if (data.groups.length !== before) this.save(workspaceKey);
    return data.groups.length !== before;
  }

  /** 按 id 找群；`main` 返回 undefined（隐式群由调用方合成）。 */
  groupOf(workspaceKey, id) {
    return this.load(workspaceKey).groups.find((g) => g.id === id);
  }

  /**
   * 记录/撤销某个会话的「清屏」时间点。
   * @param at - 毫秒时间戳；传 null 表示撤销（消息重新可见）。
   */
  setCleared(workspaceKey, conversation, at) {
    const data = this.load(workspaceKey);
    if (at === null) delete data.cleared[conversation];
    else data.cleared[conversation] = at;
    this.save(workspaceKey);
    return data.cleared;
  }
}

// ── 消息 ──────────────────────────────────────────────────────────────────

/**
 * 构造一条「来自另一个会话」的 user 消息。
 *
 * source.kind = 'agent-message' 是内核已认识、UI 也会渲染的合法来源。
 * 群聊/私聊靠正文前缀区分；私聊的收件人编号也写进前缀，
 * 这样发件方自己的日志里也能还原出「我发给了谁」（日志只记在收件人那儿，
 * 发件方要看到自己的私聊就得靠这份副本）。
 */
function createRelayMessage({ senderId, senderNo, senderTitle, targetNo, thread, group, mentions, text, mode, sharedId }) {
  // 操控者的编号是 0，没有 #；会话用 #编号。
  // 末尾带上会话 id 的前 8 位：工作区里常常有一堆同名对话（同一个模板派出去的
  // 子任务标题一模一样），只靠「编号 + 名字」模型很容易认错人。这个短 id
  // 是唯一且稳定不变的，写进消息里就能精确指认。
  const short = typeof senderId === 'string' && senderId.startsWith('session-')
    ? ` ~${senderId.slice(8, 16)}`
    : (typeof senderId === 'string' && senderId !== OPERATOR.id ? ` ~${senderId.slice(0, 8)}` : '');
  const who = senderNo === 0
    ? OPERATOR.title
    : (senderTitle === undefined ? `#${senderNo}${short}` : `#${senderNo} ${senderTitle}${short}`);

  // 被 @ 的人写在标签里，收件人一眼能看出「这条是点我名的」。
  const at = Array.isArray(mentions) && mentions.length > 0
    ? ` · @${mentions.map((n) => `#${n}`).join(' ')}`
    : '';

  let tag;
  if (mode === KIND.DIRECT) {
    if (thread !== undefined) {
      // 带上「哪一对」，操控者插话和会话互发都靠它归到同一条会话串。
      const lo = Math.min(thread.aNo, thread.bNo);
      const hi = Math.max(thread.aNo, thread.bNo);
      tag = `私聊 · #${lo}⇄#${hi}`;
    } else {
      tag = `私聊 → #${targetNo}`;
    }
  } else if (group !== undefined && group.id !== MAIN_GROUP_ID) {
    // 自建群：`群聊 轮毂小组#g1a2b3c4`。id 在后、名字在前，解析时按 id 认。
    tag = `群聊 ${group.name}#${group.id}${at}`;
  } else {
    tag = `群聊${at}`;
  }

  return {
    // 群发时所有收件人共用同一个 id，面板据此去重。
    id: sharedId ?? randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: `[工作区${tag} · 来自 ${who}]\n${text}` }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: senderId },
  };
}

/**
 * 把一条消息投进目标会话。
 *
 * 目标没有活 Agent 时先 `resolveAgent` 冷唤醒。
 *
 * 送达方式（options.queue）：
 *   'auto' 默认。运行中用 steer（插到下一步边界），空闲用 followup（开新回合）。
 *   'turn' 强制 followup —— 排进下一轮并唤醒。操控者插话必须用这个：
 *          对正在跑的对话用 steer，如果它那一轮很快收尾，消息会留在待处理队列，
 *          **不会**开启新的一轮，表现就是「一方回了、另一方没回」。
 */
async function deliver(ctx, targetSessionId, message, options = {}) {
  const controller = ctx.get('sessionController');
  if (controller === undefined) throw new Error('sessionController 不可用：这个组合没有挂载 Host 会话控制器');

  let agent = ctx.agents.get(targetSessionId);
  const wasLive = agent !== undefined;
  if (agent === undefined) {
    const resolved = await controller.resolveAgent(targetSessionId);
    if (resolved !== undefined && 'error' in resolved) throw resolved.error;
    agent = resolved?.agent ?? ctx.agents.get(targetSessionId);
  }
  if (agent === undefined) throw new Error(`会话 ${targetSessionId} 无法唤醒`);

  const statusBefore = agent.status;
  const useSteer = options.queue !== 'turn' && statusBefore === 'running';
  if (useSteer) agent.steer(message);
  else agent.followup(message);

  const flushed = await ctx.sessions.flush(agent.session);
  diag(
    `delivered ${String(message.id).slice(0, 8)} -> ${targetSessionId} ` +
      `queue=${useSteer ? 'steer' : 'followup'} before=${statusBefore} ` +
      `live=${wasLive} flushed=${flushed}`,
  );
  return { messageId: message.id, queue: useSteer ? 'steer' : 'followup', wokeCold: !wasLive, flushed };
}

/**
 * 从日志里取这个会话**当前**的任务清单。
 *
 * DSH 的 todo 工具每次写 `todo/write` 都带完整列表（整值替换、last-wins），
 * 所以只要找最后一条就够，不需要自己合并。
 */
function lastTodosOf(events) {
  let latest;
  for (const event of events ?? []) {
    if (event?.type === 'todo/write' && Array.isArray(event.data?.todos)) {
      latest = event.data.todos;
    }
  }
  if (latest === undefined) return undefined;
  return latest
    .map((item) => ({
      text: String(item?.text ?? item?.content ?? '').trim(),
      status: String(item?.status ?? 'pending'),
    }))
    .filter((item) => item.text !== '');
}

/**
 * 拆掉发件人名字尾部的短 id。
 *
 * 前缀里写成 `#65 1.2 车身外形 ~dcb6cfd3`，短 id 是给人/模型认人用的，
 * 显示时不该混在名字里，所以单独取出来。
 */
function splitSenderSuffix(text) {
  const trimmed = String(text ?? '').trim();
  const match = / ~([0-9a-zA-Z]{6,16})$/.exec(trimmed);
  if (match === null) return { title: trimmed, shortId: undefined };
  return { title: trimmed.slice(0, match.index).trim(), shortId: match[1] };
}

/** 从日志里解析出一条群聊/私聊消息（读回来给面板用）。 */
function parseRelayEvent(event) {
  if (event?.type !== 'user/message') return undefined;
  const message = event.data;
  const source = message?.source;
  if (source?.kind !== 'agent-message' || typeof source.senderSessionId !== 'string') return undefined;

  const raw = (message.content ?? [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');

  // 发件人片段：2 个捕获组（编号、名字尾巴）。`?:` 不计组号，所以
  // 每种前缀自己的组 + 这里的 2 组，就是最终索引 —— 下面严格按此取值。
  const SENDER = '(?:#(\\d+)([^\\]]*)|操控者)';

  // 群聊：组 1=群名 2=群 id 3=@名单 4=发件人编号 5=名字尾巴
  // 群名不允许含 `#`，群 id 一律以 `g` 开头 —— 否则 `· @#2` 会被 `.*?` 贪成
  // 「群名 · @、id 2」，@ 名单就永远解析不出来。
  // 「全体」是老格式 `[工作区群聊 · 来自 ...]`，群名和 id 都是 undefined。
  const asGroup = new RegExp(
    '^\\[工作区群聊(?: ([^#]*)#(g[0-9a-z]+))?(?: · (@[^\\]]*))? · 来自 ' + SENDER + '\\]\\n',
  ).exec(raw);
  if (asGroup !== null) {
    const op = asGroup[4] === undefined;
    return {
      id: typeof message.id === 'string' ? message.id : undefined,
      at: event.time ?? 0,
      from: source.senderSessionId,
      fromNo: op ? 0 : Number(asGroup[4]),
      fromTitle: splitSenderSuffix(op ? OPERATOR.title : (asGroup[5] ?? '')).title,
      fromShortId: splitSenderSuffix(op ? OPERATOR.title : (asGroup[5] ?? '')).shortId,
      groupId: asGroup[2] ?? MAIN_GROUP_ID,
      groupName: asGroup[2] === undefined ? MAIN_GROUP_NAME : (asGroup[1] ?? '').trim(),
      mentions: (asGroup[3] ?? '').replace(/^@/, '').trim(),
      threadA: undefined,
      threadB: undefined,
      mode: KIND.GROUP,
      text: raw.slice(asGroup[0].length),
    };
  }

  // 私聊（新格式）：组 1=小号 2=大号 3=发件人编号 4=名字尾巴
  const asThread = new RegExp('^\\[工作区私聊 · #(\\d+)⇄#(\\d+) · 来自 ' + SENDER + '\\]\\n').exec(raw);
  if (asThread !== null) {
    const op = asThread[3] === undefined;
    return {
      id: typeof message.id === 'string' ? message.id : undefined,
      at: event.time ?? 0,
      from: source.senderSessionId,
      fromNo: op ? 0 : Number(asThread[3]),
      fromTitle: splitSenderSuffix(op ? OPERATOR.title : (asThread[4] ?? '')).title,
      fromShortId: splitSenderSuffix(op ? OPERATOR.title : (asThread[4] ?? '')).shortId,
      threadA: Number(asThread[1]),
      threadB: Number(asThread[2]),
      mode: KIND.DIRECT,
      text: raw.slice(asThread[0].length),
    };
  }

  // 私聊（旧格式 `私聊 → #3`）：组 1=收件编号 2=发件人编号 3=名字尾巴
  const asLegacy = new RegExp('^\\[工作区私聊 → #(\\d+) · 来自 ' + SENDER + '\\]\\n').exec(raw);
  if (asLegacy !== null) {
    const op = asLegacy[2] === undefined;
    const fromNo = op ? 0 : Number(asLegacy[2]);
    const toNo = Number(asLegacy[1]);
    return {
      id: typeof message.id === 'string' ? message.id : undefined,
      at: event.time ?? 0,
      from: source.senderSessionId,
      fromNo,
      fromTitle: splitSenderSuffix(op ? OPERATOR.title : (asLegacy[3] ?? '')).title,
      fromShortId: splitSenderSuffix(op ? OPERATOR.title : (asLegacy[3] ?? '')).shortId,
      threadA: Math.min(fromNo, toNo),
      threadB: Math.max(fromNo, toNo),
      mode: KIND.DIRECT,
      text: raw.slice(asLegacy[0].length),
    };
  }

  return undefined;
}

// ── 工具定义（原始 JSON Schema）────────────────────────────────────────────

const ROSTER_TOOL = {
  name: 'workspace_chat_roster',
  description:
    '列出同一个工作区里的其他 DSH 会话。每个会话有一个永不改变的编号（#1、#2…）。' +
    '**名字经常重复**（同一个模板派出的子任务标题往往一模一样），所以认人请看编号或 sessionId，' +
    '不要靠名字区分。workspace_chat_send 的 to 参数两者都接受。',
  parameters: { type: 'object', additionalProperties: false, properties: {} },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspace: { type: 'string' },
        members: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              no: { type: 'number' },
              sessionId: { type: 'string' },
              title: { type: 'string' },
              named: { type: 'boolean' },
              running: { type: 'boolean' },
            },
            required: ['no', 'sessionId', 'title', 'named', 'running'],
          },
        },
      },
      required: ['workspace', 'members'],
    },
    render: (_args, value) => [
      {
        type: 'text',
        text:
          value.members.length === 0
            ? `工作区 ${value.workspace} 里目前只有你一个会话。`
            : [
                `工作区 ${value.workspace} 里的其他会话：`,
                ...value.members.map((m) => {
                  const short = m.sessionId.startsWith('session-')
                    ? m.sessionId.slice(8, 16)
                    : m.sessionId.slice(0, 8);
                  return `- #${m.no}（~${short}）${m.title}${m.named ? '' : '（未确认命名）'}${m.running ? ' [运行中]' : ' [空闲]'}`;
                }),
                '',
                '要精确指定某人：to 填编号（"65"）或 sessionId 都行；名字重名时不要靠名字。',
              ].join('\n'),
      },
    ],
  },
};

const SEND_TOOL = {
  name: 'workspace_chat_send',
  description:
    '给同一工作区的其他 DSH 会话发消息。两种目的地：\n' +
    '· 私聊：to 填编号（如 "3"）或会话 id，只发给一个人。\n' +
    '· 群聊：to 填 "*" 发给全体；或填 group 指定某个群（先用 workspace_chat_group_list 查群）。\n' +
    '对方正在运行就在下一步收到，空闲会被唤醒。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      to: { type: 'string', description: '目标编号（如 "3"）、会话 id，或 "*" 表示群聊。' },
      message: { type: 'string', description: '要发送的内容。' },
      group: {
        type: 'string',
        description: '群 id 或群名。给了就发到这个群，to 会被忽略。不给 group 且 to 是 "*" 就是「全体」。',
      },
    },
    required: ['message'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        delivered: { type: 'array', items: { type: 'string' } },
        failed: { type: 'array', items: { type: 'string' } },
        mode: { type: 'string' },
        group: { type: 'string' },
      },
      required: ['delivered', 'failed', 'mode'],
    },
    render: (_args, value) => [
      {
        type: 'text',
        text:
          `已送达 ${value.delivered.length} 个会话${value.delivered.length > 0 ? `：${value.delivered.join(', ')}` : ''}` +
          `（${value.mode === 'group' ? (value.group ? `群聊「${value.group}」` : '群聊') : '私聊'}）` +
          (value.failed.length > 0 ? `；失败 ${value.failed.length} 个：${value.failed.join('; ')}` : ''),
      },
    ],
  },
};

const GROUP_LIST_TOOL = {
  name: 'workspace_chat_group_list',
  description:
    '列出这个工作区的群（含「全体」）和每个群的成员编号。' +
    '发消息到某个群、或者建群之前先用它看一眼现有群名和编号。',
  parameters: { type: 'object', additionalProperties: false, properties: {} },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        groups: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              members: { type: 'array', items: { type: 'string' } },
            },
            required: ['id', 'name', 'members'],
          },
        },
      },
      required: ['groups'],
    },
    render: (_args, value) => [
      {
        type: 'text',
        text: value.groups.length === 0
          ? '这个工作区还没有群。'
          : value.groups
            .map((g) => `· ${g.name}（id ${g.id}）：${g.members.join(', ') || '空'}`)
            .join('\n'),
      },
    ],
  },
};

const GROUP_CREATE_TOOL = {
  name: 'workspace_chat_group_create',
  description:
    '在这个工作区新建一个群，把几个会话拉进去单独讨论。' +
    '例如主控会话要派一个任务，就给相关会话建一个群，不打扰其他人。' +
    '建群不会改变「全体」群，也不会自动发消息 —— 建完再用 workspace_chat_send 指定 group 发言。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      name: { type: 'string', description: '群名，最多 40 字，不能和已有群重名也不能叫「全体」。' },
      members: {
        type: 'array',
        items: { type: 'string' },
        description: '成员编号列表（如 ["2","3"]），可以用 workspace_chat_roster 查编号。自己也会被加进去。',
      },
    },
    required: ['name', 'members'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean' },
        id: { type: 'string' },
        name: { type: 'string' },
        members: { type: 'array', items: { type: 'string' } },
        error: { type: 'string' },
      },
      required: ['ok'],
    },
    render: (_args, value) => [
      {
        type: 'text',
        text: value.ok
          ? `已建群「${value.name}」（id ${value.id}），成员：${value.members.join(', ')}`
          : `建群失败：${value.error}`,
      },
    ],
  },
};

const READ_TOOL = {
  name: 'workspace_chat_read',
  description:
    '读工作区群聊的最近消息（只含群聊，不含别人的私聊）。时间线从各成员日志合并而来，重启后仍在。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      limit: { type: 'number', description: `返回多少条，默认 40。` },
    },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        messages: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              at: { type: 'number' },
              from: { type: 'string' },
              fromNo: { type: 'number' },
              text: { type: 'string' },
            },
            required: ['at', 'from', 'fromNo', 'text'],
          },
        },
      },
      required: ['messages'],
    },
    render: (_args, value) => [
      {
        type: 'text',
        text:
          value.messages.length === 0
            ? '(这个工作区还没有群聊消息)'
            : value.messages
                .map((m) => `[${new Date(m.at).toLocaleTimeString()}] #${m.fromNo} → 群: ${m.text}`)
                .join('\n'),
      },
    ],
  },
};

const NOTES_TOOL = {
  name: 'workspace_chat_notes',
  description:
    '读行事准则。不传 targetId 读群公告（全员准则）；传编号或会话 id 读那条主线的准则。' +
    '群公告是必读的，主线准则都要按调度要求才读。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      target: { type: 'string', description: '要读哪条主线的准则：编号或会话 id。省略则读群公告。' },
    },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string' },
        text: { type: 'string' },
        revision: { type: 'number' },
      },
      required: ['kind', 'text', 'revision'],
    },
    render: (_args, value) => [
      {
        type: 'text',
        text: value.text === '' ? `(${value.kind === 'announcement' ? '群公告' : '这条主线准则'}还是空的)` : value.text,
      },
    ],
  },
};

// ── 插件主体 ──────────────────────────────────────────────────────────────

export function apply(ctx) {
  diag('apply called');

  const home = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
  const stateDir = path.join(home, 'storages', 'workspace-chat');
  const registry = new Registry(stateDir);
  const board = new Noticeboard(stateDir);

  // ── 快照缓存 ────────────────────────────────────────────────────────────
  //
  // 一个老工作区可能有几十个会话。每次 /state 都把每个会话的日志读一遍，
  // 面板每 3 秒轮询一次，等于每秒几十次文件读取 —— 表现的「点了没反应、
  // 重开白屏」就是这么来的。所以：
  //   · 整块快照缓存 2 秒，轮询不会叠加
  //   · 非活跃会话的日志再单独缓存 30 秒，且一次最多新读 20 个
  //   · 写操作会主动失效缓存，避免「点了开启但界面还是未开启」
  const snapshotCache = new Map();
  const nonLiveScanCache = new Map();
  const SNAPSHOT_TTL = 2000;
  const NONLIVE_TTL = 30000;
  const MAX_NONLIVE_SCAN = 20;

  const invalidateSnapshot = (key) => {
    if (key !== undefined) snapshotCache.delete(key);
    else snapshotCache.clear();
    // 冷会话的事件缓存也一起丢，否则刚发出去的消息要等 30 秒才出现。
    nonLiveScanCache.clear();
  };

  /** 当前执行上下文 → 它的工作区键与编号。 */
  function identityOf(exec) {
    const agent = exec?.agent;
    if (agent === undefined) throw new Error('这个工具只能在会话里调用（拿不到当前 agent）');
    const cwd = agent.session?.header?.cwd;
    const key = normalizeCwd(cwd);
    if (key === undefined) throw new Error('这个会话没有工作目录，无法加入工作区群聊');
    return { sessionId: agent.id, cwd, key, no: registry.idOf(key, agent.id) };
  }

  /**
   * 和 identityOf 一样，但要求这个工作区已经开启群聊。
   *
   * 用户明确要求「不是所有工作区都要开这个聊天」，所以没开的工作区里
   * 所有工具都给出明确提示，而不是静默什么都不做。
   */
  function enabledIdentityOf(exec) {
    const self = identityOf(exec);
    if (!board.isEnabled(self.key)) {
      throw new Error(
        `工作区 ${self.cwd} 还没有开启群聊。在侧边栏的工作区群聊面板里点「开启本工作区」，` +
          '或调用 workspace_chat_open 开启。',
      );
    }
    return self;
  }

  /** 同工作区成员（含编号、命名确认状态、最近活动时间、置顶）。 */
  async function rosterOf(key, selfId, signal) {
    const all = await collectSessions(ctx, signal);
    const memberIds = workspaceMemberIdsOf(ctx, key);
    const mine = all.filter((entry) => {
      // 自己永远在列表里：刚建的会话可能还没被注册表登记。
      if (entry.id === selfId) return normalizeCwd(entry.cwd) === key;
      if (memberIds !== undefined) return memberIds.has(entry.id);
      return normalizeCwd(entry.cwd) === key;
    });
    const data = board.load(key);
    const pinnedOrder = new Map(data.pinned.map((id, index) => [id, index]));

    return mine
      .map((entry) => {
        const events = eventsOfSession(ctx, entry.id);
        const fromEvents = resolveTitle(events);
        const lastAt = lastActivityOf(events);
        // 事件日志只有活会话有。冷会话退回投影标题 —— 这样不用逐个点开
        // 对话也能看到名字，跟 DSH 侧边栏显示的一致。
        const projected = fromEvents.title === undefined ? projectedTitleOf(ctx, entry) : undefined;
        const title = fromEvents.title ?? projected;
        return {
          no: registry.idOf(key, entry.id),
          sessionId: entry.id,
          title: title ?? `会话 ${entry.id.slice(0, 8)}`,
          // named===true 才是你手动改过的名字；false 是自动生成；
          // 投影标题拿不到来源，留 undefined（界面不标「自动名」）。
          named: fromEvents.title !== undefined ? fromEvents.named : (projected === undefined ? false : undefined),
          running: entry.running,
          lastAt,
          pinned: pinnedOrder.has(entry.id),
          pinnedAt: pinnedOrder.get(entry.id) ?? Number.MAX_SAFE_INTEGER,
          self: entry.id === selfId,
        };
      })
      .sort(compareMembers)
      // 名字重复的必须让出唯一标识，否则模型只看到两个一模一样的名字。
      .map((member, _index, list) => {
        const duplicated = list.filter((other) => other.title === member.title).length > 1;
        return duplicated
          ? { ...member, title: `${member.title} ⟪#${member.no}⟫`, ambiguous: true }
          : member;
      });
  }

  /** 按编号或 id 找目标。 */
  async function resolveTarget(key, selfId, raw, signal) {
    const members = await rosterOf(key, selfId, signal);
    const text = String(raw ?? '').trim();
    if (text === '*') return members.filter((m) => !m.self);
    if (/^\d+$/.test(text)) {
      const no = Number(text);
      const hit = members.find((m) => m.no === no);
      return hit === undefined ? [] : [hit];
    }
    const hit = members.find((m) => m.sessionId === text);
    return hit === undefined ? [] : [hit];
  }

  // ── 工具 1：成员列表 ────────────────────────────────────────────────────
  ctx.tools.register({
    ...ROSTER_TOOL,
    async execute(_args, exec) {
      const self = enabledIdentityOf(exec);
      const members = (await rosterOf(self.key, self.sessionId, exec.signal)).filter((m) => !m.self);
      return {
        workspace: self.cwd,
        members: members.slice(0, MAX_ROSTER).map((m) => ({
          no: m.no,
          sessionId: m.sessionId,
          title: m.title,
          named: m.named,
          running: m.running,
        })),
      };
    },
  });

  // ── 工具 2：发消息（群聊 / 私聊）─────────────────────────────────────────
  ctx.tools.register({
    ...SEND_TOOL,
    async execute(args, exec) {
      const self = enabledIdentityOf(exec);
      // 工具发消息也要失效快照缓存，否则面板要等 TTL 才看到新消息。
      invalidateSnapshot();
      const text = String(args.message ?? '').trim();
      if (text === '') throw new Error('消息内容不能为空');
      if (Buffer.byteLength(text, 'utf8') > MAX_MESSAGE_BYTES) throw new Error('消息太长了');

      const mine = await rosterOf(self.key, self.sessionId, exec.signal);
      const selfMember = mine.find((m) => m.self);

      // ── 指定群：发到这个群的成员（不含自己）──────────────────────────────
      const groupArg = String(args.group ?? '').trim();
      if (groupArg !== '') {
        const group = resolveGroup(board.groups(self.key), mine, groupArg);
        if (group === undefined) throw new Error(`找不到群「${groupArg}」（先用 workspace_chat_group_list 看有哪些群）`);
        const targets = group.memberNos
          .filter((no) => no !== selfMember?.no)
          .map((no) => mine.find((m) => m.no === no))
          .filter((m) => m !== undefined);
        if (targets.length === 0) throw new Error(`群「${group.name}」里没有其他成员`);

        const sharedId = randomUUID();
        const delivered = [];
        const failed = [];
        for (const target of targets) {
          try {
            const message = createRelayMessage({
              senderId: self.sessionId,
              senderNo: selfMember?.no ?? self.no,
              senderTitle: selfMember?.named === true ? selfMember.title : undefined,
              group,
              text,
              mode: KIND.GROUP,
              sharedId,
            });
            await deliver(ctx, target.sessionId, message);
            delivered.push(`#${target.no}`);
          } catch (error) {
            diag(`deliver to ${target.sessionId} failed: ${error?.message ?? error}`);
            failed.push(`#${target.no}: ${error?.message ?? 'unknown'}`);
          }
        }
        return { delivered, failed, mode: KIND.GROUP, group: group.name };
      }

      const targets = await resolveTarget(self.key, self.sessionId, args.to ?? '*', exec.signal);
      if (targets.length === 0) {
        throw new Error(
          (args.to ?? '*') === '*'
            ? `工作区 ${self.cwd} 里没有其他会话`
            : `找不到编号 ${args.to}（先用 workspace_chat_roster 看有谁）`,
        );
      }

      const mode = (args.to ?? '*') === '*' ? KIND.GROUP : KIND.DIRECT;
      // 群发时所有收件人共用同一个消息 id，面板据此去重。
      const plan = mode === KIND.GROUP ? { groupId: randomUUID() } : {};
      const delivered = [];
      const failed = [];
      for (const target of targets) {
        try {
          const message = createRelayMessage({
            senderId: self.sessionId,
            senderNo: selfMember?.no ?? self.no,
            senderTitle: selfMember?.named === true ? selfMember.title : undefined,
            targetNo: mode === KIND.DIRECT ? target.no : undefined,
            thread: mode === KIND.DIRECT
              ? { aNo: selfMember?.no ?? self.no, bNo: target.no }
              : undefined,
            text,
            mode,
            // 群发时所有收件人共用同一个消息 id，面板据此去重。
            sharedId: mode === KIND.GROUP ? plan.groupId : undefined,
          });
          await deliver(ctx, target.sessionId, message);
          delivered.push(`#${target.no}`);
        } catch (error) {
          diag(`deliver to ${target.sessionId} failed: ${error?.message ?? error}`);
          failed.push(`#${target.no}: ${error?.message ?? 'unknown'}`);
        }
      }
      return { delivered, failed, mode };
    },
  });

  // ── 工具 2.5：看群列表 ───────────────────────────────────────────────────
  ctx.tools.register({
    ...GROUP_LIST_TOOL,
    async execute(_args, exec) {
      const self = enabledIdentityOf(exec);
      const mine = await rosterOf(self.key, self.sessionId, exec.signal);
      const groups = [
        { id: MAIN_GROUP_ID, name: MAIN_GROUP_NAME, members: mine.map((m) => `#${m.no} ${m.title}`) },
        ...board.groups(self.key).map((g) => ({
          id: g.id,
          name: g.name,
          members: g.members.map((no) => {
            const m = mine.find((x) => x.no === no);
            return `#${no} ${m?.title ?? ''}`.trim();
          }),
        })),
      ];
      return { groups };
    },
  });

  // ── 工具 2.6：建群 ───────────────────────────────────────────────────────
  ctx.tools.register({
    ...GROUP_CREATE_TOOL,
    async execute(args, exec) {
      const self = enabledIdentityOf(exec);
      const mine = await rosterOf(self.key, self.sessionId, exec.signal);
      const selfMember = mine.find((m) => m.self);
      const name = String(args.name ?? '').trim();
      const rawMembers = Array.isArray(args.members) ? args.members : [];

      const nos = [];
      const unknown = [];
      for (const raw of rawMembers) {
        const cleaned = String(raw).replace(/^#/, '').trim();
        const found = mine.find((m) => String(m.no) === cleaned || m.sessionId === cleaned);
        if (found === undefined) unknown.push(String(raw));
        else nos.push(found.no);
      }
      // 建群的人自己一定在群里，否则他没法在自己建的群里说话。
      if (selfMember !== undefined) nos.push(selfMember.no);
      if (unknown.length > 0) {
        return { ok: false, error: `找不到这些成员：${unknown.join(', ')}（先用 workspace_chat_roster 查编号）` };
      }
      if (nos.length === 0) return { ok: false, error: '至少要有一个成员' };

      const created = board.createGroup(self.key, {
        id: groupId(),
        name,
        members: nos,
        createdBy: self.sessionId,
      });
      if (created.error !== undefined) return { ok: false, error: created.error };
      invalidateSnapshot();
      return {
        ok: true,
        id: created.id,
        name: created.name,
        members: created.members.map((no) => `#${no}`),
      };
    },
  });

  // ── 工具 3：读时间线（只读群聊）───────────────────────────────────────────
  ctx.tools.register({
    ...READ_TOOL,
    async execute(args, exec) {
      const self = enabledIdentityOf(exec);
      const members = await rosterOf(self.key, self.sessionId, exec.signal);
      const entries = [];
      const seen = new Set();
      for (const member of members) {
        if (exec.signal?.aborted) break;
        let events;
        try {
          events = await eventsOfAny(ctx, member.sessionId, exec.signal);
        } catch { continue; }
        for (const event of events ?? []) {
          const parsed = parseRelayEvent(event);
          if (parsed === undefined || parsed.mode !== KIND.GROUP) continue;
          // 群发是同一条消息落进每个收件人日志，按 id 去重，否则一条广播读成 N 条。
          const dedupeKey = parsed.id ?? `${parsed.from}\u0000${parsed.at}\u0000${parsed.text}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
          entries.push(parsed);
        }
      }
      entries.sort((a, b) => a.at - b.at);
      const limit = Math.max(1, Math.min(Number(args.limit ?? 40) || 40, MAX_TIMELINE));
      return {
        messages: entries.slice(-limit).map((m) => ({
          at: m.at,
          from: m.from,
          fromNo: m.fromNo ?? registry.idOf(self.key, m.from),
          text: m.text,
        })),
      };
    },
  });

  // ── 工具 4：读行事准则 ──────────────────────────────────────────────────
  ctx.tools.register({
    ...NOTES_TOOL,
    async execute(args, exec) {
      const self = enabledIdentityOf(exec);
      const raw = String(args.target ?? '').trim();
      if (raw === '') {
        const data = board.load(self.key);
        return { kind: 'announcement', text: data.announcement, revision: data.announcementRevision };
      }
      const [target] = await resolveTarget(self.key, self.sessionId, raw, exec.signal);
      if (target === undefined) throw new Error(`找不到编号 ${raw}`);
      return {
        kind: 'note',
        text: board.noteOf(self.key, target.sessionId) ?? '',
        revision: 0,
      };
    },
  });

  // ── 工具 5：开启/关闭本工作区的群聊 ─────────────────────────────────────
  ctx.tools.register({
    name: 'workspace_chat_open',
    description:
      '开启或关闭当前工作区的群聊。默认是关闭的——只有开启之后，这个工作区里的会话才能互相发消息。' +
      'enabled 传 false 就是关闭。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        enabled: { type: 'boolean', description: 'true 开启，false 关闭。省略等于开启。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          workspace: { type: 'string' },
          enabled: { type: 'boolean' },
          members: { type: 'number' },
        },
        required: ['workspace', 'enabled', 'members'],
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: value.enabled
            ? `已开启工作区 ${value.workspace} 的群聊，目前 ${value.members} 个会话在群里。`
            : `已关闭工作区 ${value.workspace} 的群聊。`,
        },
      ],
    },
    async execute(args, exec) {
      const self = identityOf(exec);
      const enabled = board.setEnabled(self.key, args.enabled !== false);
      let members = 0;
      if (enabled) {
        members = (await rosterOf(self.key, self.sessionId, exec.signal)).length;
      }
      return { workspace: self.cwd, enabled, members };
    },
  });

  // ── 群公告必读：新会话的第一步注入一次 ────────────────────────────────────
  //
  // 刻意不在系统提示词里放公告：那会让每次请求都携带、并且一改公告就让
  // 整个前缀缓存失效。这里只在 agent 的第一步、且该会话还没读过当前版本时
  // 注入一条 user 消息，读过就再也不出现。
  ctx.effect(() => {
    const dispose = ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
      const decision = await next();
      if (decision.kind === 'reject') return decision;
      try {
        const key = normalizeCwd(agent.session?.header?.cwd);
        if (key === undefined) return decision;
        if (step !== 1) return decision;
        // 没开启群聊的工作区，不注入任何东西
        if (!board.isEnabled(key)) return decision;
        const text = board.unseenFor(key, agent.id);
        if (text === undefined) return decision;

        // 先标记已读，避免并发重复注入
        const revision = board.load(key).announcementRevision;
        board.markSeen(key, agent.id, revision);

        const note = {
          id: randomUUID(),
          role: 'user',
          content: [
            {
              type: 'text',
              text:
                `[工作区群公告 · 第 ${revision} 版 · 本工作区全体会话的行事准则]\n` +
                `${text}\n\n` +
                '（这条公告由调度方维护，已经读过就不用再回应它。要读其他主线的准则，用 workspace_chat_notes。）',
            },
          ],
          source: { kind: 'workspace-chat-announcement', revision },
        };
        signal?.throwIfAborted();
        return { ...decision, messages: [...decision.messages, note] };
      } catch (error) {
        diag(`announcement injection failed: ${error?.message ?? error}`);
        return decision;
      }
    });
    return () => { Promise.resolve(dispose).then((d) => d?.(), () => {}); };
  }, 'workspace-chat: announcement pre-step');

  // ── 面板数据路由 ────────────────────────────────────────────────────────
  const sendJson = (res, status, payload) => {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(JSON.stringify(payload));
  };

  // 用 ctx.get() 而不是 Reflect.get(ctx, ...)：后者会去碰一个没在 inject 里
  // 声明的服务，cordis 的反应是抛错 —— 而 webserver 一旦看到 handler 抛错就回 400。
  // 这个坑让「面板空白、接口 400」查了很久，别改回去。
  const connectionOf = () => ctx.get('connection');

  /**
   * DSH 的进程启动令牌。
   *
   * 系统浏览器里没有 dsh-auth cookie，直接打开面板会被 401 挡住。这个令牌是
   * DSH 自己打印在控制台 URL 上的那个，只在本机有效、每次进程启动重新生成。
   * 拿它给「独立窗口」做一次授权，不碰 DSH 的 cookie 机制。
   */
  const launchTokenOf = () => {
    try {
      const token = connectionOf()?.browserAuth?.launchToken;
      return typeof token === 'string' && token !== '' ? token : undefined;
    } catch (error) {
      diag(`launchToken unavailable: ${error?.message ?? error}`);
      return undefined;
    }
  };

  const rejected = (req, res) => {
    let rejection;
    try {
      rejection = connectionOf()?.requestRejection?.(req);
    } catch (error) {
      // 鉴权服务自己出错时不能放行，也不能让整个 handler 崩掉。
      diag(`connection fence failed: ${error?.message ?? error}`);
      res.statusCode = 503;
      res.end();
      return true;
    }
    if (rejection === undefined || rejection === 0 || rejection === false) return false;

    // 没有登录态，但带着本插件的令牌 → 放行（独立窗口走这条路）。
    // 两种携带方式都要认：
    //   · 请求头 —— 页面里的 fetch 用这个
    //   · 查询串 ?wsc= —— 浏览器直接导航打开页面时带不了自定义头
    const expected = launchTokenOf();
    if (expected !== undefined) {
      const fromHeader = String(req.headers['x-workspace-chat-token'] ?? '');
      let fromQuery = '';
      try {
        fromQuery = new URL(String(req.url ?? '/'), 'http://x').searchParams.get('wsc') ?? '';
      } catch { fromQuery = ''; }
      if (fromHeader === expected || fromQuery === expected) return false;
    }

    diag(`rejected ${req.method} ${req.url} -> ${rejection} (token expected=${expected === undefined ? 'none' : 'set'})`);
    res.statusCode = typeof rejection === 'number' ? rejection : 403;
    res.end();
    return true;
  };

  const readBody = async (req) => {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.byteLength;
      if (size > MAX_MESSAGE_BYTES) return undefined;
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return undefined;
    }
  };

  /** 给浏览器用的整块快照。 */
  /**
   * 面板快照 —— 这是**操控者视角**，不是某个会话的自视角。
   *
   * 所以：
   *   · group  ：工作区里所有会话说的话 + 操控者说的话，一条流
   *   · threads：**任意两个成员之间**的私聊，按「谁和谁」成对聚合，
   *              操控者能看见全部，不需要冒充其中任何一方
   *   · 操控者自己也是一个身份（编号 0），可以直接在群里发言或私聊某个会话
   */
  const snapshot = async (sessionId) => {
    const live = ctx.sessions.get(sessionId);
    const cwd = live?.header?.cwd;
    const key = normalizeCwd(cwd);
    if (key === undefined) {
      return { workspace: null, enabled: false, self: null, members: [], group: [], threads: [], board: null };
    }

    const members = await rosterOf(key, sessionId, undefined);
    const data0 = board.load(key);

    // 没开启的工作区只回开关状态，不读任何消息
    if (data0.enabled !== true) {
      return {
        workspace: cwd,
        enabled: false,
        self: { no: OPERATOR.no, sessionId: OPERATOR.id, title: OPERATOR.title, named: true },
        members: [],
        group: [],
        threads: [],
        board: null,
      };
    }

    const nameOf = new Map();
    nameOf.set(OPERATOR.no, OPERATOR.title);
    for (const m of members) nameOf.set(m.no, m.title);

    const group = [];
    const direct = [];
    // 群发同一条消息会落进每个收件人日志，按 id 去重，否则一条广播变 N 条。
    const seenGroup = new Set();
    const seenDirect = new Set();

    let scannedNonLive = 0;
    // 每个会话当前的任务清单（来自最后一条 todo/write）
    const todosOf = new Map();
    for (const member of members) {
      const isLive = ctx.sessions.get(member.sessionId) !== undefined;
      let events;
      if (isLive) {
        // 活着的会话事件在内存里，直接读，很便宜。
        events = eventsOfSession(ctx, member.sessionId);
      } else {
        // 冷会话要读日志文件。一次最多新读 MAX_NONLIVE_SCAN 个，
        // 读过的缓存 NONLIVE_TTL 秒，避免每 3 秒把几十个日志重读一遍。
        const cached = nonLiveScanCache.get(member.sessionId);
        if (cached !== undefined && Date.now() - cached.at < NONLIVE_TTL) {
          events = cached.events;
        } else {
          if (scannedNonLive >= MAX_NONLIVE_SCAN) continue;
          scannedNonLive += 1;
          try {
            events = await eventsOfAny(ctx, member.sessionId, undefined);
          } catch { continue; }
          nonLiveScanCache.set(member.sessionId, { at: Date.now(), events });
        }
      }

      const memberTodos = lastTodosOf(events);
      if (memberTodos !== undefined) todosOf.set(member.sessionId, memberTodos);

      for (const event of events ?? []) {
        const parsed = parseRelayEvent(event);
        if (parsed === undefined) continue;

        if (parsed.mode === KIND.GROUP) {
          const k = parsed.id ?? `${parsed.fromNo}\u0000${parsed.at}\u0000${parsed.text}`;
          if (seenGroup.has(k)) continue;
          seenGroup.add(k);
          group.push({
            id: parsed.id,
            at: parsed.at,
            fromNo: parsed.fromNo,
            fromTitle: parsed.fromTitle || nameOf.get(parsed.fromNo) || `#${parsed.fromNo}`,
            groupId: parsed.groupId,
            groupName: parsed.groupName,
            mentions: parsed.mentions,
            text: parsed.text,
          });
          continue;
        }

        // 私聊：这里**不按「我」过滤** —— 操控者要看全部。
        if (parsed.threadA === undefined || parsed.threadB === undefined) continue;
        const k = parsed.id
          ?? `${parsed.threadA}\u0000${parsed.threadB}\u0000${parsed.fromNo}\u0000${parsed.at}\u0000${parsed.text}`;
        if (seenDirect.has(k)) continue;
        seenDirect.add(k);
        direct.push({
          at: parsed.at,
          fromNo: parsed.fromNo,
          fromTitle: parsed.fromTitle,
          threadA: parsed.threadA,
          threadB: parsed.threadB,
          text: parsed.text,
        });
      }
    }

    group.sort((a, b) => a.at - b.at);
    direct.sort((a, b) => a.at - b.at);

    // 按「哪一对」聚合。操控者插话也落进同一对，所以给 fromNo=0 时不会另起一条。
    const byPair = new Map();
    for (const msg of direct) {
      const pairKey = `${msg.threadA}-${msg.threadB}`;
      if (!byPair.has(pairKey)) {
        byPair.set(pairKey, { aNo: msg.threadA, bNo: msg.threadB, messages: [], lastAt: 0 });
      }
      const thread = byPair.get(pairKey);
      thread.messages.push(msg);
      if (msg.at > thread.lastAt) thread.lastAt = msg.at;
    }

    const threads = [...byPair.values()]
      .map((t) => ({
        aNo: t.aNo,
        aTitle: nameOf.get(t.aNo) ?? `#${t.aNo}`,
        bNo: t.bNo,
        bTitle: nameOf.get(t.bNo) ?? `#${t.bNo}`,
        lastAt: t.lastAt,
        count: t.messages.length,
        preview: t.messages[t.messages.length - 1].text,
        messages: t.messages,
      }))
      // 私聊串两头都必须是当前还在的成员：会话被归档后，它在别人日志里留下的
      // 消息还在，但这段对话不该继续出现在面板上。
      .filter((t) => t.aNo === OPERATOR.no || nameOf.has(t.aNo))
      .filter((t) => t.bNo === OPERATOR.no || nameOf.has(t.bNo))
      .sort((a, b) => b.lastAt - a.lastAt);

    const data = board.load(key);

    // 群列表：「全体」隐式放在最前，后面是自建的群，各自带消息数和最后活动。
    const groupStats = new Map();
    for (const msg of group) {
      const gid = msg.groupId ?? MAIN_GROUP_ID;
      const s = groupStats.get(gid) ?? { count: 0, lastAt: 0, preview: '' };
      s.count += 1;
      if (msg.at >= s.lastAt) { s.lastAt = msg.at; s.preview = msg.text; }
      groupStats.set(gid, s);
    }

    const groups = [
      {
        id: MAIN_GROUP_ID,
        name: MAIN_GROUP_NAME,
        members: members.map((m) => ({ no: m.no, title: m.title })),
        main: true,
        createdBy: 'system',
        ...(groupStats.get(MAIN_GROUP_ID) ?? { count: 0, lastAt: 0, preview: '' }),
      },
      ...data.groups.map((g) => {
        const stat = groupStats.get(g.id) ?? { count: 0, lastAt: 0, preview: '' };
        return {
          id: g.id,
          name: g.name,
          members: g.members.map((no) => ({
            no,
            title: nameOf.get(no) ?? `#${no}`,
          })),
          main: false,
          createdBy: g.createdBy,
          createdAt: g.createdAt,
          ...stat,
        };
      }),
    ];

    return {
      workspace: cwd,
      enabled: true,
      build: BUILD,
      // 操控者是固定的「我」，与会话无关。
      self: { no: OPERATOR.no, sessionId: OPERATOR.id, title: OPERATOR.title, named: true },
      operator: { no: OPERATOR.no, title: OPERATOR.title },
      members: members.map((m) => ({
        no: m.no,
        sessionId: m.sessionId,
        title: m.title,
        named: m.named,
        running: m.running,
        lastAt: m.lastAt,
        pinned: m.pinned,
        self: m.sessionId === sessionId,
        // 这个会话没做完的任务；undefined = 它压根没写过任务清单
        todos: todosOf.get(m.sessionId),
      })),
      group: group.slice(-MAX_TIMELINE),
      groups,
      threads,
      // 各会话被清屏到哪个时间点（面板据此永久隐藏旧消息）
      cleared: data.cleared,
      board: {
        announcement: data.announcement,
        revision: data.announcementRevision,
        notes: Object.fromEntries(
          members
            .filter((m) => data.notes[m.sessionId] !== undefined)
            .map((m) => [
              String(m.no),
              {
                text: data.notes[m.sessionId].text,
                updatedAt: data.notes[m.sessionId].updatedAt,
                title: m.title,
              },
            ]),
        ),
      },
    };
  };

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.STATE,
    handler: async (req, res) => {
      if (rejected(req, res)) return;
      if (req.method !== 'GET') { res.statusCode = 405; res.setHeader('allow', 'GET'); res.end(); return; }
      const url = new URL(String(req.url), 'http://localhost');
      const sessionId = url.searchParams.get('sessionId') ?? '';
      if (sessionId === '') { sendJson(res, 400, { code: 'bad-request', message: 'sessionId is required' }); return; }
      try {
        const live = ctx.sessions.get(sessionId);
        const workspaceKey = normalizeCwd(live?.header?.cwd);
        // 归档集合和成员集合都进缓存键：在 DSH 里归档 / 移除一个对话，
        // 面板立刻反映，不用等 TTL 过期。
        const archivedSig = [...archivedSessionIdsOf(ctx)].sort().join(',');
        const memberSig = workspaceKey === undefined
          ? '-'
          : String(workspaceMemberIdsOf(ctx, workspaceKey)?.size ?? '-');
        const cacheKey = `${sessionId}\u0000${workspaceKey ?? ''}\u0000${archivedSig}\u0000${memberSig}`;
        const cached = snapshotCache.get(cacheKey);
        if (cached !== undefined && Date.now() - cached.at < SNAPSHOT_TTL) {
          sendJson(res, 200, cached.value);
          return;
        }
        const value = await snapshot(sessionId);
        snapshotCache.set(cacheKey, { at: Date.now(), value });
        sendJson(res, 200, value);
      } catch (error) {
        diag(`state route failed: ${error?.message ?? error}`);
        sendJson(res, 500, { code: 'internal', message: String(error?.message ?? error) });
      }
    },
  }), `workspace-chat: GET ${ROUTES.STATE}`);

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.SEND,
    handler: async (req, res) => {
      if (rejected(req, res)) return;
      if (req.method !== 'POST') { res.statusCode = 405; res.setHeader('allow', 'POST'); res.end(); return; }
      const body = await readBody(req);
      if (body === undefined) { sendJson(res, 400, { code: 'bad-request', message: 'body unreadable' }); return; }
      const selfId = String(body.sessionId ?? '');
      const text = String(body.text ?? '').trim();
      if (selfId === '' || text === '') { sendJson(res, 400, { code: 'bad-request', message: 'sessionId and text are required' }); return; }
      const live = ctx.sessions.get(selfId);
      const key = normalizeCwd(live?.header?.cwd);
      if (key === undefined) { sendJson(res, 404, { code: 'not-found', message: 'session has no workspace' }); return; }
      invalidateSnapshot();
      try {
        // group 指定群：操纵者发到某个群，不必是成员。
        const groupArg = String(body.group ?? '').trim();
        if (groupArg !== '') {
          const members = await rosterOf(key, selfId, undefined);
          const group = resolveGroup(board.groups(key), members, groupArg);
          if (group === undefined) { sendJson(res, 404, { code: 'not-found', message: `no group ${groupArg}` }); return; }

          // @ 定向：only 里的编号会把收件人收窄到这几个，其余群成员收不到。
          const onlyNos = Array.isArray(body.only)
            ? body.only.map((n) => Number(String(n).replace(/^#/, ''))).filter((n) => Number.isInteger(n) && n > 0)
            : [];
          const allowed = onlyNos.length > 0 ? new Set(onlyNos) : null;

          const targets = members.filter((m) => group.memberNos.includes(m.no) && (allowed === null || allowed.has(m.no)));
          if (targets.length === 0) { sendJson(res, 404, { code: 'not-found', message: `group ${group.name} has no members` }); return; }
          const sharedId = randomUUID();
          const delivered = [];
          const failed = [];
          for (const target of targets) {
            try {
              const message = createRelayMessage({
                senderId: OPERATOR.id,
                senderNo: OPERATOR.no,
                senderTitle: OPERATOR.title,
                group,
                mentions: allowed === null ? undefined : targets.map((t) => t.no),
                text,
                mode: KIND.GROUP,
                sharedId,
              });
              await deliver(ctx, target.sessionId, message);
              delivered.push(`#${target.no}`);
            } catch (error) {
              failed.push(`#${target.no}: ${error?.message ?? 'unknown'}`);
            }
          }
          sendJson(res, 200, {
            delivered,
            failed,
            mode: KIND.GROUP,
            group: group.name,
            mentionOnly: allowed !== null,
          });
          return;
        }

        // thread = "2-3"：操控者往某两个人的私聊里插话。
        // 消息要同时投给双方，且归到同一对，这样两边都看得到、面板也只算一条串。
        const threadSpec = String(body.thread ?? '').trim();
        if (threadSpec !== '') {
          const parts = threadSpec.split('-').map((n) => Number(n));
          if (parts.length !== 2 || parts.some((n) => !Number.isInteger(n) || n <= 0)) {
            sendJson(res, 400, { code: 'bad-request', message: 'thread must look like "2-3"' });
            return;
          }
          const all = await rosterOf(key, selfId, undefined);
          const a = all.find((m) => m.no === parts[0]);
          const b = all.find((m) => m.no === parts[1]);
          if (a === undefined || b === undefined) {
            sendJson(res, 404, { code: 'not-found', message: `thread ${threadSpec} has an unknown member` });
            return;
          }
          const lo = Math.min(a.no, b.no);
          const hi = Math.max(a.no, b.no);
          const sharedId = randomUUID();
          const delivered = [];
          const failed = [];
          for (const target of [a, b]) {
            try {
              const message = createRelayMessage({
                senderId: OPERATOR.id,
                senderNo: OPERATOR.no,
                senderTitle: OPERATOR.title,
                thread: { aNo: lo, bNo: hi },
                text,
                mode: KIND.DIRECT,
                sharedId,
              });
              // 插话必须让两边都真的开一轮 —— 用 steer 的话，
              // 正在跑的那一方收尾后不会新起回合，看起来就像「没理我」。
              await deliver(ctx, target.sessionId, message, { queue: 'turn' });
              delivered.push(`#${target.no}`);
            } catch (error) {
              failed.push(`#${target.no}: ${error?.message ?? 'unknown'}`);
            }
          }
          sendJson(res, 200, { delivered, failed, mode: KIND.DIRECT, thread: `${lo}-${hi}` });
          return;
        }

        const targets = await resolveTarget(key, selfId, body.to, undefined);
        if (targets.length === 0) { sendJson(res, 404, { code: 'not-found', message: `no member ${body.to}` }); return; }
        const mode = body.to === '*' ? KIND.GROUP : KIND.DIRECT;
        // 面板里发言一律以**操控者**身份，不是冒充当前会话。
        const plan = mode === KIND.GROUP ? { groupId: randomUUID() } : {};
        const delivered = [];
        const failed = [];
        for (const target of targets) {
          try {
            const message = createRelayMessage({
              senderId: OPERATOR.id,
              senderNo: OPERATOR.no,
              senderTitle: OPERATOR.title,
              targetNo: mode === KIND.DIRECT ? target.no : undefined,
              thread: mode === KIND.DIRECT ? { aNo: OPERATOR.no, bNo: target.no } : undefined,
              text,
              mode,
              sharedId: plan.groupId,
            });
            await deliver(ctx, target.sessionId, message);
            delivered.push(`#${target.no}`);
          } catch (error) {
            failed.push(`#${target.no}: ${error?.message ?? 'unknown'}`);
          }
        }
        sendJson(res, 200, { delivered, failed, mode });
      } catch (error) {
        diag(`send route failed: ${error?.message ?? error}`);
        sendJson(res, 500, { code: 'internal', message: String(error?.message ?? error) });
      }
    },
  }), `workspace-chat: POST ${ROUTES.SEND}`);

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.ANNOUNCE,
    handler: async (req, res) => {
      if (rejected(req, res)) return;
      if (req.method !== 'POST') { res.statusCode = 405; res.setHeader('allow', 'POST'); res.end(); return; }
      const body = await readBody(req);
      if (body === undefined) { sendJson(res, 400, { code: 'bad-request', message: 'body unreadable' }); return; }
      const selfId = String(body.sessionId ?? '');
      const live = ctx.sessions.get(selfId);
      const key = normalizeCwd(live?.header?.cwd);
      if (key === undefined) { sendJson(res, 404, { code: 'not-found', message: 'session has no workspace' }); return; }
      const revision = board.setAnnouncement(key, String(body.text ?? ''));
      invalidateSnapshot();
      sendJson(res, 200, { revision });
    },
  }), `workspace-chat: POST ${ROUTES.ANNOUNCE}`);

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.NOTES,
    handler: async (req, res) => {
      if (rejected(req, res)) return;
      if (req.method !== 'POST') { res.statusCode = 405; res.setHeader('allow', 'POST'); res.end(); return; }
      const body = await readBody(req);
      if (body === undefined) { sendJson(res, 400, { code: 'bad-request', message: 'body unreadable' }); return; }
      const selfId = String(body.sessionId ?? '');
      const live = ctx.sessions.get(selfId);
      const key = normalizeCwd(live?.header?.cwd);
      if (key === undefined) { sendJson(res, 404, { code: 'not-found', message: 'session has no workspace' }); return; }
      const targets = await resolveTarget(key, selfId, body.targetId, undefined);
      if (targets.length === 0) { sendJson(res, 404, { code: 'not-found', message: `no member ${body.targetId}` }); return; }
      board.setNote(key, targets[0].sessionId, String(body.text ?? ''));
      invalidateSnapshot();
      sendJson(res, 200, { ok: true, no: targets[0].no });
    },
  }), `workspace-chat: POST ${ROUTES.NOTES}`);

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.NUDGE,
    handler: async (req, res) => {
      if (rejected(req, res)) return;
      if (req.method !== 'POST') { res.statusCode = 405; res.setHeader('allow', 'POST'); res.end(); return; }
      const body = await readBody(req);
      if (body === undefined) { sendJson(res, 400, { code: 'bad-request', message: 'body unreadable' }); return; }
      const selfId = String(body.sessionId ?? '');
      const live = ctx.sessions.get(selfId);
      const key = normalizeCwd(live?.header?.cwd);
      if (key === undefined) { sendJson(res, 404, { code: 'not-found', message: 'session has no workspace' }); return; }
      const targets = await resolveTarget(key, selfId, body.targetId, undefined);
      if (targets.length === 0) { sendJson(res, 404, { code: 'not-found', message: `no member ${body.targetId}` }); return; }
      const note = board.noteOf(key, targets[0].sessionId);
      if (note === undefined || note === '') {
        sendJson(res, 409, { code: 'empty-note', message: '这条主线还没有准则可读' });
        return;
      }
      try {
        await deliver(ctx, targets[0].sessionId, {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: `[调度请你读一下本主线的行事准则]\n${note}` }],
          source: { kind: 'workspace-chat-nudge', senderSessionId: selfId },
        });
        sendJson(res, 200, { ok: true, no: targets[0].no });
      } catch (error) {
        sendJson(res, 500, { code: 'internal', message: String(error?.message ?? error) });
      }
    },
  }), `workspace-chat: POST ${ROUTES.NUDGE}`);

  // ── 开启/关闭本工作区的群聊 ──────────────────────────────────────────────
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.ENABLE,
    handler: async (req, res) => {
      if (rejected(req, res)) return;
      if (req.method !== 'POST') { res.statusCode = 405; res.setHeader('allow', 'POST'); res.end(); return; }
      const body = await readBody(req);
      if (body === undefined) { sendJson(res, 400, { code: 'bad-request', message: 'body unreadable' }); return; }
      const selfId = String(body.sessionId ?? '');
      const live = ctx.sessions.get(selfId);
      const key = normalizeCwd(live?.header?.cwd);
      if (key === undefined) { sendJson(res, 404, { code: 'not-found', message: 'session has no workspace' }); return; }
      const enabled = board.setEnabled(key, body.enabled !== false);
      invalidateSnapshot();
      sendJson(res, 200, { enabled });
    },
  }), `workspace-chat: POST ${ROUTES.ENABLE}`);

  // ── 置顶/取消置顶一个成员 ────────────────────────────────────────────────
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.PIN,
    handler: async (req, res) => {
      if (rejected(req, res)) return;
      if (req.method !== 'POST') { res.statusCode = 405; res.setHeader('allow', 'POST'); res.end(); return; }
      const body = await readBody(req);
      if (body === undefined) { sendJson(res, 400, { code: 'bad-request', message: 'body unreadable' }); return; }
      const selfId = String(body.sessionId ?? '');
      const live = ctx.sessions.get(selfId);
      const key = normalizeCwd(live?.header?.cwd);
      if (key === undefined) { sendJson(res, 404, { code: 'not-found', message: 'session has no workspace' }); return; }
      const targets = await resolveTarget(key, selfId, body.targetId, undefined);
      if (targets.length === 0) { sendJson(res, 404, { code: 'not-found', message: `no member ${body.targetId}` }); return; }
      const pinned = board.setPinned(key, targets[0].sessionId, body.pinned !== false);
      invalidateSnapshot();
      sendJson(res, 200, { pinned });
    },
  }), `workspace-chat: POST ${ROUTES.PIN}`);

  // ── 前端异常上报 ────────────────────────────────────────────────────────
  //
  // 面板跑在 iframe 里，用户看不到控制台。出问题时把异常写进诊断日志，
  // 看一眼日志就知道是哪一行，不用靠截图猜。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.LOG,
    handler: async (req, res) => {
      if (rejected(req, res)) return;
      if (req.method !== 'POST') { res.statusCode = 405; res.setHeader('allow', 'POST'); res.end(); return; }
      const body = await readBody(req);
      const message = String(body?.message ?? '').slice(0, 4000);
      diag(`[panel] ${message}`);
      sendJson(res, 200, { ok: true });
    },
  }), `workspace-chat: POST ${ROUTES.LOG}`);

  // ── 在外部打开独立窗口 ──────────────────────────────────────────────────
  //
  // 面板跑在 iframe 里，Electron 通常会把 window.open 拦掉（弹窗被拒），
  // 用户看到的就是「点了转一圈什么也没发生」。所以前端 window.open 失败时
  // 回来找这个接口，由 Host 调系统的默认浏览器打开。
  //
  // URL 由 Host 自己拼：前端不要传绝对地址 —— 它眼里的 origin 和 Host 看到的
  // Host 头未必一致（代理、端口转发都会让它对不上），一校验就报「不合法」。
  // 这里只收 sessionId，地址用本次请求自己的 Host 拼出来，必然是同一个源。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.OPEN,
    handler: async (req, res) => {
      if (rejected(req, res)) return;
      if (req.method !== 'POST') { res.statusCode = 405; res.setHeader('allow', 'POST'); res.end(); return; }
      const body = await readBody(req);
      const sessionId = String(body?.sessionId ?? '').trim();
      if (sessionId === '') { sendJson(res, 400, { code: 'bad-request', message: 'sessionId is required' }); return; }

      const host = String(req.headers.host ?? '');
      if (host === '') { sendJson(res, 400, { code: 'bad-request', message: '拿不到请求的 Host' }); return; }

      const proto = req.socket?.encrypted === true ? 'https' : 'http';
      const token = launchTokenOf();
      // 带上令牌：系统浏览器里没有 DSH 的 cookie，靠它给面板自己的接口授权。
      const url = `${proto}://${host}${ROUTES.APP}?sessionId=${encodeURIComponent(sessionId)}`
        + (token === undefined ? '' : `&wsc=${encodeURIComponent(token)}`);
      try {
        openInShell(url);
        diag(`opened standalone window: ${url}`);
        sendJson(res, 200, { ok: true, url });
      } catch (error) {
        diag(`open external failed: ${error?.message ?? error}`);
        sendJson(res, 500, { code: 'internal', message: String(error?.message ?? error) });
      }
    },
  }), `workspace-chat: POST ${ROUTES.OPEN}`);

  // ── 永久清屏 ────────────────────────────────────────────────────────────
  //
  // 用户的要求是「清掉之后就不想再看到」。所以时间点存盘，而不是只存在浏览器
  // 内存里。只影响面板显示：各会话日志里的原始记录一条不动，模型该知道的
  // 上下文也还在。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.CLEAR,
    handler: async (req, res) => {
      if (rejected(req, res)) return;
      if (req.method !== 'POST') { res.statusCode = 405; res.setHeader('allow', 'POST'); res.end(); return; }
      const body = await readBody(req);
      if (body === undefined) { sendJson(res, 400, { code: 'bad-request', message: 'body unreadable' }); return; }
      const selfId = String(body.sessionId ?? '');
      const live = ctx.sessions.get(selfId);
      const key = normalizeCwd(live?.header?.cwd);
      if (key === undefined) { sendJson(res, 404, { code: 'not-found', message: 'session has no workspace' }); return; }

      const conversation = String(body.conversation ?? '');
      // 只接受两种键，避免把任意字符串塞进存储
      if (!/^group:[A-Za-z0-9_-]+$/.test(conversation) && !/^thread:\d+-\d+$/.test(conversation)) {
        sendJson(res, 400, { code: 'bad-request', message: 'conversation 格式不对' });
        return;
      }

      const at = body.restored === true ? null : Date.now();
      const cleared = board.setCleared(key, conversation, at);
      invalidateSnapshot();
      diag(`cleared ${conversation} -> ${at === null ? 'restored' : at}`);
      sendJson(res, 200, { cleared });
    },
  }), `workspace-chat: POST ${ROUTES.CLEAR}`);

  // ── 群管理（面板新建 / 解散）────────────────────────────────────────────
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.GROUP,
    handler: async (req, res) => {
      if (rejected(req, res)) return;
      if (req.method !== 'POST') { res.statusCode = 405; res.setHeader('allow', 'POST'); res.end(); return; }
      const body = await readBody(req);
      if (body === undefined) { sendJson(res, 400, { code: 'bad-request', message: 'body unreadable' }); return; }
      const selfId = String(body.sessionId ?? '');
      const live = ctx.sessions.get(selfId);
      const key = normalizeCwd(live?.header?.cwd);
      if (key === undefined) { sendJson(res, 404, { code: 'not-found', message: 'session has no workspace' }); return; }

      const action = String(body.action ?? 'create');
      try {
        if (action === 'delete') {
          const ok = board.deleteGroup(key, String(body.id ?? ''));
          invalidateSnapshot();
          sendJson(res, ok ? 200 : 404, ok ? { deleted: true } : { code: 'not-found', message: '没有这个群' });
          return;
        }

        const members = await rosterOf(key, selfId, undefined);
        const nameOf = new Map(members.map((m) => [m.no, m.title]));
        const wanted = Array.isArray(body.members) ? body.members : [];
        const nos = [];
        const unknown = [];
        for (const raw of wanted) {
          const cleaned = String(raw).replace(/^#/, '').trim();
          const hit = members.find((m) => String(m.no) === cleaned || m.sessionId === cleaned);
          if (hit === undefined) unknown.push(String(raw));
          else nos.push(hit.no);
        }
        if (unknown.length > 0) {
          sendJson(res, 400, { code: 'bad-request', message: `找不到成员：${unknown.join(', ')}` });
          return;
        }
        if (nos.length === 0) { sendJson(res, 400, { code: 'bad-request', message: '至少要选一个成员' }); return; }

        const created = board.createGroup(key, {
          id: groupId(),
          name: String(body.name ?? ''),
          members: nos,
          createdBy: OPERATOR.id,
        });
        if (created.error !== undefined) { sendJson(res, 400, { code: 'bad-request', message: created.error }); return; }
        invalidateSnapshot();
        sendJson(res, 200, {
          id: created.id,
          name: created.name,
          members: created.members.map((no) => ({ no, title: nameOf.get(no) ?? `#${no}` })),
        });
      } catch (error) {
        diag(`group route failed: ${error?.message ?? error}`);
        sendJson(res, 500, { code: 'internal', message: String(error?.message ?? error) });
      }
    },
  }), `workspace-chat: POST ${ROUTES.GROUP}`);

  // ── 独立窗口应用页 ──────────────────────────────────────────────────────
  //
  // 页面本身从磁盘读，不打包进 JS：改样式不用重启 Host。
  const APP_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'app.html');

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.APP,
    handler: async (req, res) => {
      if (rejected(req, res)) return;
      if (req.method !== 'GET') { res.statusCode = 405; res.setHeader('allow', 'GET'); res.end(); return; }
      let html;
      try {
        html = fs.readFileSync(APP_PATH, 'utf8');
      } catch (error) {
        res.statusCode = 500;
        res.setHeader('content-type', 'text/plain; charset=utf-8');
        res.end(`app.html 读不到：${error?.message ?? error}\n路径：${APP_PATH}`);
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(html);
    },
  }), `workspace-chat: GET ${ROUTES.APP}`);

  // ── 会话列表（独立窗口选择身份用）────────────────────────────────────────
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.SESSIONS,
    handler: async (req, res) => {
      if (rejected(req, res)) return;
      if (req.method !== 'GET') { res.statusCode = 405; res.setHeader('allow', 'GET'); res.end(); return; }
      try {
        const all = await collectSessions(ctx, undefined);
        const byKey = new Map();
        for (const entry of all) {
          const key = normalizeCwd(entry.cwd);
          if (key === undefined) continue;
          if (!byKey.has(key)) byKey.set(key, []);
          byKey.get(key).push(entry);
        }
        const sessions = [];
        for (const [key, entries] of byKey) {
          const enabled = board.isEnabled(key);
          for (const entry of entries) {
            const { title, named } = resolveTitle(eventsOfSession(ctx, entry.id));
            sessions.push({
              sessionId: entry.id,
              no: registry.idOf(key, entry.id),
              title: title ?? `会话 ${entry.id.slice(0, 8)}`,
              named,
              cwd: entry.cwd,
              running: entry.running,
              enabled,
            });
          }
        }
        sessions.sort((a, b) => (a.enabled === b.enabled ? a.no - b.no : a.enabled ? -1 : 1));
        sendJson(res, 200, { sessions });
      } catch (error) {
        diag(`sessions route failed: ${error?.message ?? error}`);
        sendJson(res, 500, { code: 'internal', message: String(error?.message ?? error) });
      }
    },
  }), `workspace-chat: GET ${ROUTES.SESSIONS}`);

  // 提示词里只放「有这个能力」，公告正文不进来。
  try {
    ctx.systemPrompt.section({
      name: 'workspace-chat:policy',
      order: 2799,
      text: [
        '这个工作区里可能同时有多个会话，它们和你在同一个工作目录下，可以互相发消息。',
        '- 看有谁（看编号，编号永不变）：workspace_chat_roster',
        '- 找人：workspace_chat_send（to 填编号；to="*" 是群聊）',
        '- 看群聊记录：workspace_chat_read',
        '- 建群、看群：workspace_chat_group_create / workspace_chat_group_list',
        '- 读行事准则：workspace_chat_notes（不传参读群公告；传编号读该主线准则）',
        '群公告会在你第一次进入这个工作区时自动给你，读过就不必再读。主线准则不强制，按调度要求读。',
        '',
        '关于点名（@）消息：消息开头如果是 `@#2 #3` 这种，说明操控者只点了这几个人的名，',
        '其他人根本收不到这条。这种情况下默认**只回复操控者本人**（用你收到的这条的发送方），',
        '不要顺手往群里广播——一广播就会把没被点名的人全部唤醒，白烧一轮。',
        '确实需要全员知道时才发全体，并且说明为什么。',
        '',
        '关于认人（重要）：这个工作区里**名字经常重复** —— 同一个模板派出去的子任务，',
        '标题往往一模一样；也可能只剩「1」「2」「B」这种一个字的名字。',
        '所以：**不要用名字判断对方是谁**。消息前缀里的 `~xxxxxxxx` 是会话 id 前 8 位，',
        '它是唯一且不会变的；编号（#65）同样唯一。要指认或转述某人时，带上编号或这个短 id。',
        'workspace_chat_send 的 to 参数既接受编号也接受完整 sessionId。',
        '如果你发现两个名字一样、分不清是谁，先 workspace_chat_roster 看编号，别猜。',
      ].join('\n'),
    });
  } catch (error) {
    diag(`systemPrompt.section failed: ${error?.message ?? error}`);
  }
}

