// 工作区群聊 · 浏览器半
//
// 这个文件是**手写的 DSH 客户端 bundle**，格式由 dsh-client-modules 规定：
//   window.__ModuleLoader__.load({ id, factory: (require) => module.exports })
// 只能通过 require() 拿宿主提供的模块（react 在平台的共享模块表里），
// 不能 import node: 或 @deepseek-ai/*，也不要写顶层 await。
//
// 它只做一件事：在右侧栏注册一个「工作区群聊」页签，正文是一个 iframe，
// 指向 Host 提供的同一个应用页（/workspace-chat/app）。所以独立窗口和
// 侧边栏嵌入跑的是同一套界面代码，不会出现两边行为不一致。

window.__ModuleLoader__.load({
  id: 'dsh-workspace-chat',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    var react = require('react');

    /** 页签类型 id；同一份 id 也是正文 slot 的 key，两者必须一致。 */
    var TAB_ID = 'workspace-chat';
    /** 这个页签的 kind；开页签时用它。 */
    var TAB_KIND = 'workspace-chat';
    /** Host 提供的应用页路径。 */
    var APP_PATH = '/workspace-chat/app';

    /** 拼出要嵌的地址。 */
    function appUrl(sessionId) {
      var base = APP_PATH + '?embed=1';
      if (typeof sessionId === 'string' && sessionId !== '') {
        base += '&sessionId=' + encodeURIComponent(sessionId);
      }
      return base;
    }

    /**
     * 页签正文：把应用页嵌进来。
     *
     * 用 iframe 而不是把界面重写成 React，是为了让「独立窗口」和「侧边栏」
     * 永远长一样、行为一致 —— 只有一层外壳不同。
     */
    function WorkspaceChatBody(props) {
      var sessionId = props && props.sessionId;
      return react.createElement('iframe', {
        src: appUrl(sessionId),
        title: '工作区群聊',
        style: {
          width: '100%',
          height: '100%',
          border: '0',
          display: 'block',
          background: '#f2f3f5',
        },
      });
    }

    /** 版本文案（页签标题）。 */
    function tabTitle() {
      return '工作区群聊';
    }

    /** 空右栏「开始」页里的入口卡片。 */
    function guideEntry() {
      return {
        id: TAB_ID,
        order: 50,
        title: tabTitle,
        description: function () {
          return '同工作区的会话群聊与私聊';
        },
      };
    }

    /** 页签类型定义。 */
    function tabDefinition() {
      return {
        id: TAB_ID,
        kind: TAB_KIND,
        // extension 优先级：不会盖掉内置类型
        priority: 'extension',
        title: tabTitle,
        guide: [guideEntry()],
      };
    }

    exports.inject = ['slots', 'sidebarRightTabs'];

    /**
     * 挂载：注册页签类型 + 正文。
     *
     * 全部包在 try/catch 里 —— 客户端的任何异常都会让整个 Web 界面白屏，
     * 这个面板出问题不该连累 DSH 本身。
     */
    function apply(ctx) {
      try {
        ctx.effect(function () {
          return ctx.sidebarRightTabs.register(tabDefinition());
        }, 'workspace-chat: tab type');
      } catch (error) {
        console.error('[workspace-chat] 注册页签类型失败：', error);
      }

      try {
        ctx.effect(function () {
          return ctx.slots.inject('sidebar.right.pane.tab', function () {
            return ctx.slots.register({
              name: 'sidebar.right.pane.tab',
              key: TAB_ID,
            }, WorkspaceChatBody);
          });
        }, 'workspace-chat: tab body');
      } catch (error) {
        console.error('[workspace-chat] 注册页签正文失败：', error);
      }
    }

    exports.apply = apply;
    exports.WorkspaceChatBody = WorkspaceChatBody;
    return module.exports;
  },
});
