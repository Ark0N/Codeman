/**
 * @fileoverview Dependency-free browser localization and user-facing branding.
 *
 * English remains the canonical source language. The translator covers the static
 * application shell plus DOM content inserted later by the plain-JS UI modules.
 * It deliberately skips terminal/file/response/user-name surfaces so user content
 * is never mistaken for application copy. Missing entries fall back to English.
 *
 * @dependency none (loads after constants.js, before all UI modules)
 * @loadorder 1.5 of 16
 */

(function initCodemanI18n(global) {
  'use strict';

  const DEFAULT_NAME = 'Codeman';
  const SUPPORTED_LANGUAGES = new Set(['en', 'zh-CN']);
  const TRANSLATABLE_ATTRIBUTES = ['title', 'aria-label', 'placeholder'];
  const SKIP_SELECTOR = [
    '[data-i18n-skip]',
    '.xterm',
    '.terminal-container',
    '.terminal-output',
    '.response-content',
    '.response-viewer-content',
    '.file-preview-content',
    '.session-tab-name',
    '.tab-name',
    '.session-name',
    '.case-name',
    '.notif-item-message',
    'pre',
    'code',
    'script',
    'style',
    'textarea',
  ].join(',');
  const USER_TEXT_SELECTOR = [
    '.history-item-title',
    '.history-item-subtitle',
    '.history-detail-prompt',
    '.history-detail-path',
    '.folder-history-subtitle',
  ].join(',');

  // Exact English-source translations. Technical names, command examples, model
  // names, keyboard chords, and user-authored content intentionally stay unchanged.
  const ZH_CN = Object.freeze({
    'Default Codex model': 'Codex 默认模型',
    'Default Codex reasoning effort': 'Codex 默认思考强度',
    'Use Codex configuration': '使用 Codex 配置',
    'Model ID for new local Codex sessions, including WSL. Leave empty to use Codex configuration.':
      '新本地 Codex 会话（包括 WSL）使用的模型 ID。留空时使用 Codex 配置。',
    'Applies to new local sessions; supported levels depend on the model and Codex version. Custom endpoints, Docker and remote sessions keep their own settings.':
      '应用于新本地会话；可用强度取决于模型和 Codex 版本。自定义端点、Docker 和远程会话保留自己的设置。',
    'Default Codex model may only contain letters, digits, ".", "_", "-" and "/"':
      'Codex 默认模型只能包含字母、数字、"."、"_"、"-" 和 "/"',
    'Allow network access': '允许网络访问',
    "Lets commands in Codex's workspace-write sandbox use the network, which the Codeman skill needs to reach this server. Those commands can then call Codeman's API, which can start a session outside the sandbox with no approval prompt, even when a password is set. So with this on, Codex's sandbox does not contain a prompt-injected command: treat it as close to Bypass. Applies to every new local Codex session, not scheduled jobs. It does not change Codex's sandbox mode: a folder Codex runs read-only (one it does not trust) keeps the network closed and asks per command.":
      '允许 Codex 的 workspace-write 沙箱中的命令使用网络，Codeman 技能需要网络才能连接到此服务器。这些命令随后可以调用 Codeman 的 API，而该 API 可以在沙箱之外启动会话且不弹出审批提示，即使设置了密码也是如此。因此开启后，Codex 的沙箱无法约束被提示注入的命令：请把它视为接近“绕过审批与沙箱”。应用于所有新的本地 Codex 会话，不包括定时任务。它不会改变 Codex 的沙箱模式：Codex 以只读方式运行的文件夹（即它不信任的文件夹）仍会保持网络关闭，并逐条命令询问。',
    'Skip to terminal': '跳转到终端',
    'Go to main page': '返回主页',
    'Session tabs': '会话标签页',
    /* 'Sessions' (the sidebar heading) is already mapped further down. */
    'Collapse session sidebar': '收起会话侧边栏',
    'Expand session sidebar': '展开会话侧边栏',
    'Filter sessions': '筛选会话',
    'Search sessions': '搜索会话',
    'No sessions match': '没有匹配的会话',
    'Admin Panel': '管理面板',
    'Open admin panel': '打开管理面板',
    'Re-dock to dashboard (close window)': '重新停靠到主界面（关闭窗口）',
    'Tunnel status': '隧道状态',
    'Decrease font size': '减小字体',
    'Increase font size': '增大字体',
    'Current font size': '当前字体大小',
    'System resource usage': '系统资源使用情况',
    'Redraw terminal': '重绘终端',
    'Redraw terminal to fit current screen (Ctrl+Shift+R)': '重绘终端以适应当前屏幕（Ctrl+Shift+R）',
    'View last response': '查看最近一次回复',
    'Away Digest': '离开期间摘要',
    'Open away digest': '打开离开期间摘要',
    'Session Manager': '会话管理器',
    'Session actions': '会话操作',
    Ungrouped: '未分组',
    'Group actions': '分组操作',
    'Group name': '分组名称',
    'Web tab actions': '网页标签操作',
    'Web tab settings': '网页标签设置',
    'Close web tab': '关闭网页标签',
    'New group': '新建分组',
    'Rename group': '重命名分组',
    'Rename case': '重命名案例',
    'Rename case (and its folder)': '重命名案例（及其文件夹）',
    Rename: '重命名',
    'New name': '新名称',
    'letters, numbers, - and _': '字母、数字、- 和 _',
    'Also rename the folder on disk': '同时重命名磁盘上的文件夹',
    'A case under the cases folder is renamed together with its folder.':
      '案例文件夹下的案例会连同其文件夹一起重命名。',
    'Stop sessions and rename': '停止会话并重命名',
    'Enter a different name.': '请输入不同的名称。',
    'Use only letters, numbers, hyphens and underscores.': '只能使用字母、数字、连字符和下划线。',
    'Failed to rename the case.': '重命名案例失败。',
    'Move group up': '上移分组',
    'Move group down': '下移分组',
    'Delete group': '删除分组',
    'Move up': '上移',
    'Move down': '下移',
    'Move to Ungrouped': '移到未分组',
    'Move to new group': '移到新分组',
    'Retitle session': '重新命名会话标题',
    'Retitling session…': '正在重新生成会话标题…',
    'Retitle session from conversation': '根据对话重新生成会话标题',
    "Adds a Retitle session action to a session's ⋯ menu that updates the tab name and Claude's own session title from the conversation using an isolated Haiku one-shot (local Claude sessions only; typed titles are API-only). The ⋯ menu is on the active tab of the tab strip (not on phones), in the vertical tab rail, the expanded left sidebar and each tile's header. Off by default; while off the route refuses every request.":
      '在会话的 ⋯ 菜单中添加“重新命名会话标题”操作，使用隔离的 Haiku 单次调用根据对话更新标签页名称和 Claude 自身的会话标题（仅限本地 Claude 会话；手动指定标题仅支持 API）。⋯ 菜单位于标签栏的当前标签页上（手机除外）、垂直标签栏、展开的左侧边栏和每个窗格的标题栏中。默认关闭；关闭时该接口会拒绝所有请求。',
    'New session': '新建会话',
    // The Cmd+K palette's new-session agent switch (panels-ui.js, its title tooltip).
    'Agent for the new session (Left/Right to change)': '新会话使用的智能体（按左/右方向键切换）',
    'New session here': '在此新建会话',
    'New session here…': '在此新建会话…',
    "New session in this tab's case": '在此标签页的案例中新建会话',
    "This tab's folder is not a case, so there is nothing to start beside it.":
      '此标签页的文件夹不是案例，无法在其旁边新建会话。',
    'A session is already starting.': '已有会话正在启动。',
    'Follow parent again': '重新跟随父会话',
    'Parent closed; placed on its own': '父会话已关闭；单独放置',
    'Parent loop; placed on its own': '父会话形成循环；单独放置',
    // The Focus section pinned at the top of the vertical rail (shortcuts to tabs).
    Focus: '焦点',
    'Add to Focus': '添加到焦点',
    'Remove from Focus': '从焦点移除',
    'Focus actions': '焦点操作',
    'Could not save tab groups.': '无法保存标签分组。',
    'Tab groups changed elsewhere; part of your edit no longer applies.':
      '标签分组已在别处更改；你的部分编辑已不再适用。',
    'Tab groups kept changing elsewhere; your edit was not saved.': '标签分组在别处持续更改；你的编辑未保存。',
    'Your tab group edit was not saved.': '你的标签分组编辑未保存。',
    'Open session manager': '打开会话管理器',
    Attachments: '附件',
    'Open attachment history': '打开附件历史',
    'File Viewer': '文件查看器',
    'Open file viewer': '打开文件查看器',
    'Open Codeman across all displays': '在所有显示器上打开 {name}',
    'Split: open a second session beside this one': '分屏：在旁边打开第二个会话',
    'Split: close the second session': '分屏：关闭第二个会话',
    'Close split': '关闭分屏',
    'No other sessions to split with': '没有其他可用于分屏的会话',
    // Tile grid (tile-grid.js, docs/tile-grid-plan.md). 平铺 is the feature (the
    // button, the setting, the grid), 窗格 one tile in it. Key names stay as
    // they are; Click / Right-click are mouse actions, Arrows the arrow keys.
    // Counts, exit codes and durations are patterns in translateDynamic.
    Tiles: '平铺',
    Split: '分屏',
    'Tiled sessions': '平铺的会话',
    'Tiles: show several sessions side by side (right-click for how many)':
      '平铺：并排显示多个会话（右键单击可选择窗格数量）',
    'Tiles: back to a single session (right-click for how many tiles)': '平铺：返回单个会话（右键单击可选择窗格数量）',
    'How many tiles': '窗格数量',
    // The Tiles button's hover card (the count and the fits note are patterns).
    'Click: open the grid': '单击：打开平铺网格',
    'Click: close the grid': '单击：关闭平铺网格',
    'Right-click: choose 2, 4 or 6 tiles': '右键单击：选择 2、4 或 6 个窗格',
    'Shift+F10: the same menu from the keyboard': 'Shift+F10：用键盘打开同一菜单',
    'Split: unavailable while tiles are open': '分屏：平铺打开时不可用',
    'Toggle Tile Grid': '切换平铺网格',
    'Focus Tile Left': '聚焦左侧窗格',
    'Focus Tile Right': '聚焦右侧窗格',
    'Focus Tile Up': '聚焦上方窗格',
    'Focus Tile Down': '聚焦下方窗格',
    'Focus Tile Left / Right / Up / Down': '聚焦左侧 / 右侧 / 上方 / 下方窗格',
    'Move Tile Left': '向左移动窗格',
    'Move Tile Right': '向右移动窗格',
    'Move Tile Up': '向上移动窗格',
    'Move Tile Down': '向下移动窗格',
    'Move Tile Left / Right / Up / Down': '向左 / 右 / 上 / 下移动窗格',
    Drag: '拖动',
    "a tile's header": '窗格的标题栏',
    'Move the Tile (onto Another: Swap)': '移动窗格（拖到另一个窗格上：互换位置）',
    "a tile's header out of the window": '窗格的标题栏到窗口之外',
    'Open the Tile in Its Own Window (Detach Tiles)': '在独立窗口中打开窗格（分离窗格）',
    'Zoom Focused Tile': '放大聚焦的窗格',
    'Remove Focused Tile': '移除聚焦的窗格',
    'Add the Session to the Tile Grid': '将该会话加入平铺网格',
    'Choose How Many Tiles (2, 4 or 6)': '选择窗格数量（2、4 或 6）',
    'a tab': '标签页',
    'the Tiles button': '平铺按钮',
    Click: '单击',
    'Right-click': '右键单击',
    Arrows: '方向键',
    'not bound': '未绑定',
    'Open group as tiles': '以平铺方式打开分组',
    'No sessions to show as tiles': '没有可平铺显示的会话',
    'This group has no session to show as tiles': '此分组没有可平铺显示的会话',
    'Zoom this tile': '放大此窗格',
    'Restore the grid': '恢复平铺网格',
    'Remove tile (the session keeps running)': '移除窗格（会话继续运行）',
    'Drop a tab or a tile here': '将标签页或窗格拖放到此处',
    // A file of an unsupported type dropped on a tile (tile-grid.js) or the single
    // view (image-input.js).
    'Unsupported file type': '不支持的文件类型',
    // Redraw (Ctrl+Shift+R, terminal-ui.js restoreTerminalSize) on the main pane, a tile or Pane B.
    'No active session': '没有活动会话',
    'This session is sized by its own window': '此会话的尺寸由它自己的窗口决定',
    'Terminal not connected: its size is sent when it reconnects': '终端未连接：重新连接后会发送其尺寸',
    'Could not determine terminal size': '无法确定终端尺寸',
    'Failed to restore terminal size': '恢复终端尺寸失败',
    // A tile header's tooltip while tiles can move (with the state above it: a pattern below).
    'Drag to move the tile': '拖动可移动窗格',
    // The same with Detach Tiles on (tile-grid.js _paintTileHandle), and a
    // pop-out window's title as a handle back onto the tiles.
    'Drag to move the tile, or out of the window to open it on its own': '拖动可移动窗格，拖出窗口可在独立窗口中打开',
    'Drag out of the window to open the tile on its own': '拖出窗口可在独立窗口中打开此窗格',
    "Drag onto a Codeman window's tiles to dock this session there": '拖到 {name} 窗口的窗格上，即可将此会话停靠到那里',
    'Resize tile columns': '调整窗格列宽',
    'Resize tile rows': '调整窗格行高',
    Attach: '附加',
    'Attaching…': '正在附加…',
    'Not attached': '未附加',
    'The session ended': '会话已结束',
    'The agent exited': '智能体已退出',
    'It cannot be restarted in place: close it from ⋯ (Close session).': '无法原地重启：请通过 ⋯（关闭会话）关闭它。',
    'Could not attach the session': '无法附加会话',
    // The tab's exited-agent badge (app.js applyPaneExitBadge, Ark0N/Codeman#446);
    // its exit-code forms and the tab's accessible name are patterns.
    exited: '已退出',
    // The Run button family (session-ui.js _applyRunMode; "Run CC", "Run SH" ...
    // are a pattern; mode codes and product names stay), and the toolbar beside it.
    'Terminal / Shell': '终端 / Shell',
    'Send Enter': '发送回车',
    // The Help modal and the shortcut overlay. Key names stay; Wheel is a mouse
    // input like Click (单击).
    Tabs: '标签页',
    'Toggle Session Sidebar': '切换会话侧边栏',
    // Chat view (chat-view.js) and its App Settings row.
    'Toggle Chat / Terminal View': '切换聊天 / 终端视图',
    Chat: '聊天',
    Message: '消息',
    'Message {agent}': '给 {agent} 发消息',
    '/{command} opens in the terminal. Press Alt+Shift+C to go back to Chat.':
      '/{command} 在终端中打开。按 Alt+Shift+C 返回聊天。',
    'Message {agent} (Enter to send, Shift+Enter for a new line)': '给 {agent} 发消息（Enter 发送，Shift+Enter 换行）',
    Commands: '命令',
    'Attach files': '附加文件',
    'Open terminal': '打开终端',
    'Jump to latest': '跳到最新消息',
    Conversation: '对话',
    'Session view': '会话视图',
    'Show the conversation (Alt+Shift+C)': '显示对话 (Alt+Shift+C)',
    'Show the terminal (Alt+Shift+C)': '显示终端 (Alt+Shift+C)',
    'Interrupt the current turn (sends Esc)': '中断当前轮次（发送 Esc）',
    'Chat view: queued note': '排队中',
    'No messages yet. Send a prompt to start.': '还没有消息。发送提示词开始。',
    'Message may not have been sent. Check the connection and the conversation before sending it again.':
      '消息可能未发送。请先检查连接和对话，再重新发送。',
    // The `/` menu's built-in command descriptions (claude-slash-commands.ts CLAUDE_BUILTIN_COMMANDS).
    // Command names stay; skill descriptions come from users' files and stay as written.
    'Add a working directory': '添加工作目录',
    'Let Claude consult a stronger model at key moments': '让 Claude 在关键时刻咨询更强的模型',
    'Ask a side question without interrupting Claude': '在不打断 Claude 的情况下问一个附带问题',
    'Start a new session with empty context; the old one stays in /resume':
      '以空上下文开始新会话；旧会话保留在 /resume 中',
    'Free up context by summarizing the conversation so far': '总结目前的对话以释放上下文',
    'Open settings': '打开设置',
    'Show what fills the context': '显示上下文中占用空间的内容',
    "Set the model's effort level": '设置模型的思考强度',
    'Export this session to a file or clipboard': '将此会话导出到文件或剪贴板',
    'Set a goal Claude checks before stopping': '设置 Claude 停止前要检查的目标',
    'Show help and available commands': '显示帮助和可用命令',
    'View hook configurations for tool events': '查看工具事件的 hook 配置',
    'Manage MCP servers': '管理 MCP 服务器',
    'Edit CLAUDE.md files and memory settings': '编辑 CLAUDE.md 文件和记忆设置',
    'Set the AI model for Claude Code': '设置 Claude Code 使用的 AI 模型',
    'List output styles or switch to one': '列出输出样式或切换到其中一种',
    'Manage allow and deny tool permission rules': '管理工具的允许和拒绝权限规则',
    'Turn on plan mode or view the plan': '开启计划模式或查看计划',
    'Manage Claude Code plugins': '管理 Claude Code 插件',
    'Pick up skills added or changed on disk during this session': '载入本会话期间在磁盘上新增或更改的技能',
    'Rename the current conversation': '重命名当前对话',
    'Resume an earlier conversation': '恢复之前的对话',
    'Restore earlier code, conversation, or both': '恢复之前的代码、对话或两者',
    'List available skills': '列出可用技能',
    'Show version, account, model, MCP servers, and setup warnings': '显示版本、账户、模型、MCP 服务器和设置警告',
    "View and manage this session's background work": '查看和管理此会话的后台任务',
    'Show session cost, plan usage, and activity stats': '显示会话费用、套餐用量和活动统计',
    'Open Claude sessions in Chat view': '以聊天视图打开 Claude 会话',
    "Show a session's conversation rendered as text, with a message box, instead of the terminal. Each session remembers its own choice, and Alt+Shift+C or the Chat / Terminal switch changes it. Not on phones.":
      '以渲染后的文本和消息框显示会话的对话，代替终端。每个会话记住自己的选择，可用 Alt+Shift+C 或聊天 / 终端开关切换。手机上不可用。',
    'Show the Chat / Terminal switch': '显示聊天 / 终端开关',
    'Show the Chat / Terminal switch at the top right of a Claude session. Alt+Shift+C switches views without it. Not on phones.':
      '在 Claude 会话右上角显示聊天 / 终端开关。没有它时，Alt+Shift+C 也能切换视图。手机上不可用。',
    'Copy Selection': '复制选中内容',
    'Copy Selection (interrupts when nothing is selected)': '复制选中内容（无选中内容时中断）',
    'Focus Tabs': '聚焦标签页',
    Wheel: '滚轮',
    'Ultracode / Workflow agents': 'Ultracode / Workflow 智能体',
    'Open ultracode workflow agents': '打开 Ultracode 工作流智能体',
    Notifications: '通知',
    'Toggle notifications': '切换通知面板',
    'Session Lifecycle Log': '会话生命周期日志',
    'Open session lifecycle log': '打开会话生命周期日志',
    'App Settings': '应用设置',
    'Open app settings': '打开应用设置',
    'Total tokens across all sessions': '所有会话的 Token 总数',
    'Token usage across active sessions': '活动会话的 Token 使用量',
    'Instance count': '实例数量',
    'No response yet': '暂无回复',
    'No response yet — send a message in this session first.': '暂无回复，请先在此会话中发送一条消息。',
    'No full conversation history available for this session': '此会话没有可显示的完整对话历史',
    'Last Response': '最近一次回复',
    'Response files': '回复中的文件',
    'Open Codex response files': '打开 Codex 回复中的文件',
    'Dock preview': '停靠预览',
    'No previewable files in the latest response.': '最新回复中没有可预览的文件。',
    'Unable to load response files': '无法加载回复中的文件',
    'Discard unsaved changes?': '放弃未保存的更改？',
    More: '更多',
    'Copy Markdown': '复制 Markdown',
    'Copy response as Markdown': '将回复复制为 Markdown',
    'Copied response as Markdown': '已将回复复制为 Markdown',
    'Failed to copy response as Markdown': '无法将回复复制为 Markdown',
    'No response content to copy': '没有可复制的回复内容',
    'Codeman version': '{name}版本',
    Stop: '停止',
    Watching: '监视中',
    Orchestrator: '编排器',
    Close: '关闭',
    'Close window': '关闭窗口',
    'Session unavailable': '会话不可用',
    'This session has ended or is no longer available.': '此会话已结束或不再可用。',
    // A pop-out whose session a dashboard took back, when it cannot close itself (app.js _showSoloReleased).
    'Session moved': '会话已移走',
    'This session is back in a Codeman window. This one can be closed.': '此会话已回到 {name} 窗口中。可以关闭此窗口。',

    // Welcome / quick start / common actions
    'Manage AI Coding tools in persistent tmux sessions.': '在持久化 tmux 会话中管理 AI 编程工具。',
    'tmux runtime': 'tmux 运行环境',
    'New sessions:': '新会话：',
    'Socket:': '套接字：',
    'Installed version:': '已安装版本：',
    'Server version:': '服务器版本：',
    'Version unavailable': '版本不可用',
    'Server is not running': '服务器未运行',
    'Server status unavailable': '服务器状态不可用',
    'Panes:': '窗格数：',
    'Executable:': '可执行文件：',
    'Build date:': '构建日期：',
    'Build date unavailable': '构建日期不可用',
    'File modified:': '文件修改时间：',
    'Server PID:': '服务器进程 ID：',
    'Server started:': '服务器启动时间：',
    'Version mismatch: running server differs from the installed client.':
      '版本不匹配：运行中的服务器与已安装的客户端版本不同。',
    'Select case': '选择案例',
    'Select Case': '选择案例',
    'Search cases': '搜索案例',
    'No matching cases': '没有匹配的案例',
    'All cases': '全部案例',
    'No directory': '未选择目录',
    Run: '运行',
    'Run Claude Code': '运行 Claude Code',
    'Run OpenCode': '运行 OpenCode',
    'Run Codex': '运行 Codex',
    'Run Gemini': '运行 Gemini',
    'Run Antigravity': '运行 Antigravity',
    'Run Pi': '运行 Pi',
    'Run Grok': '运行 Grok',
    'Run DeepSeek': '运行 DeepSeek',
    'Run OMP': '运行 OMP',
    'Run GitHub Copilot': '运行 GitHub Copilot',
    'Run jcode': '运行 jcode',
    'Run Shell': '运行 Shell',
    'More tools': '更多工具',
    'Select AI backend': '选择 AI 后端',
    'Create New Case': '新建案例',
    'Create new case': '新建案例',
    'Link Existing': '关联现有目录',
    // The toolbar case picker's action rows (session-ui.js CASE_PICKER_ACTIONS),
    // which replaced the "+" and gear buttons, and its empty state.
    'New or link a case…': '新建或关联案例…',
    'Case settings…': '案例设置…',
    'No cases match': '没有匹配的案例',
    // Git worktrees of a case (session-ui.js openWorktreeModal, the case picker row, the
    // phone case sheet and Close Session's worktree option). Worktree and branch names,
    // paths and git's own messages are user/git text and pass through untranslated.
    'Git worktrees…': 'Git 工作树…',
    'Git worktrees': 'Git 工作树',
    'Close git worktrees': '关闭 Git 工作树',
    Worktrees: '工作树',
    'Worktrees…': '工作树…',
    "Each worktree is its own checkout of the case's repository, on its own branch, in .claude/worktrees/ of the case. Agents working in parallel then never share one folder.":
      '每个工作树都是案例仓库的独立检出，有自己的分支，位于案例的 .claude/worktrees/ 中。并行工作的智能体因此不会共用同一个文件夹。',
    'Start sessions with': '启动会话所用',
    'New worktree': '新建工作树',
    Branch: '分支',
    'Start from': '起点',
    "New branch worktree-<name> from the case's current commit, unless you pick another below.":
      '从案例当前提交新建分支 worktree-<name>，除非在下方另行选择。',
    'Branch and start point': '分支和起点',
    "A branch, tag or commit. Default: the case's current commit (HEAD).":
      '分支、标签或提交。默认：案例当前提交（HEAD）。',
    'Create & start session': '创建并启动会话',
    'Loading worktrees…': '正在加载工作树…',
    'No worktrees yet. Create one below.': '还没有工作树。请在下方创建。',
    'detached HEAD': '游离 HEAD',
    'main checkout': '主检出',
    'not created by Codeman': '非 {name} 创建',
    locked: '已锁定',
    missing: '已丢失',
    Open: '打开',
    'Start a session in this worktree': '在此工作树中启动会话',
    'Remove…': '移除…',
    'git worktree remove refuses while the worktree has uncommitted or untracked files. Codeman never forces it.':
      '工作树中有未提交或未跟踪的文件时，git worktree remove 会拒绝执行。{name} 从不强制移除。',
    'Its folder is gone. Removing it clears the record git keeps of it, so the name can be used again.':
      '它的文件夹已不存在。移除它会清除 git 保存的记录，这个名称便可再次使用。',
    'Remove worktree': '移除工作树',
    'Kill & remove worktree': '终止并移除工作树',
    'git refuses while the worktree has uncommitted or untracked files; nothing is forced':
      '工作树中有未提交或未跟踪的文件时 git 会拒绝；不会强制执行',
    'Also delete its branch (git branch -d keeps a branch that is not merged)':
      '同时删除其分支（git branch -d 会保留未合并的分支）',
    'Name: letters, digits, ".", "_" and "-", starting with a letter or digit, at most 64 characters.':
      '名称：字母、数字、"."、"_" 和 "-"，以字母或数字开头，最多 64 个字符。',
    'A launch is already in progress': '已有启动正在进行',
    'Codeman did not answer.': '{name} 没有响应。',
    'Add Case': '添加案例',
    'Open sessions': '打开会话',
    'Recent Sessions': '最近会话',
    'Search sessions by name, prompt, or path…': '按名称、提示词或路径搜索会话…',
    'Search open sessions or start a new one': '搜索已打开会话或启动新会话',
    'Find Open Session': '查找已打开会话',
    'No background agents': '没有后台智能体',
    'No background agents detected': '未检测到后台智能体',
    'No notifications': '没有通知',
    'No mux sessions': '没有 mux 会话',
    'No lifecycle entries found': '未找到生命周期记录',
    'No ultracode runs detected': '未检测到 Ultracode 运行',

    // Global/common controls
    Display: '显示',
    'Claude CLI': 'Claude CLI',
    'Codex CLI': 'Codex CLI',
    Models: '模型',
    Shortcuts: '快捷键',
    Voice: '语音',
    Save: '保存',
    Cancel: '取消',
    Apply: '应用',
    Create: '创建',
    Add: '添加',
    Delete: '删除',
    'New folder': '新建文件夹',
    'Upload files': '上传文件',
    'Uploaded 1 file': '已上传 1 个文件',
    'Files cannot be uploaded here for this session': '此会话无法在这里上传文件',
    'New folder name:': '新文件夹名称：',
    'Folders cannot be created here for this session': '此会话无法在这里新建文件夹',
    Remove: '移除',
    Edit: '编辑',
    Fetch: '拉取',
    Refresh: '刷新',
    Back: '返回',
    Next: '下一步',
    Previous: '上一步',
    Clear: '清除',
    'Clear all': '全部清除',
    'Clear All': '全部清除',
    Search: '搜索',
    Filter: '筛选',
    Enable: '启用',
    Enabled: '已启用',
    Disabled: '已禁用',
    Active: '活动',
    'Not active': '未活动',
    On: '开',
    Off: '关',
    Yes: '是',
    No: '否',
    Optional: '可选',
    Default: '默认',
    Custom: '自定义',
    Name: '名称',
    Description: '描述',
    Status: '状态',
    Reason: '原因',
    Time: '时间',
    Event: '事件',
    Events: '事件',
    Session: '会话',
    Sessions: '会话',
    Files: '文件',
    History: '历史',
    Summary: '摘要',
    Details: '详情',
    Options: '选项',
    Settings: '设置',
    Help: '帮助',
    Loading: '正在加载',
    Error: '错误',
    Errors: '错误',
    Warning: '警告',
    Warnings: '警告',
    Info: '信息',
    Complete: '完成',
    Completed: '已完成',
    Stopped: '已停止',
    Running: '运行中',
    Idle: '空闲',
    Working: '工作中',
    Waiting: '等待中',
    Today: '今天',
    Home: '主页',
    Local: '本地',
    Remote: '远程',
    Docker: 'Docker',
    Terminal: '终端',
    Prompt: '提示词',
    Source: '来源',
    Type: '类型',
    Language: '语言',

    // Display settings
    'Branding & Language': '品牌与语言',
    'Display Name': '显示名称',
    'Interface Language': '界面语言',
    'Name shown in the browser UI and window title. Supports Unicode, including Chinese.':
      '显示在浏览器界面和窗口标题中的名称。支持 Unicode，包括中文。',
    'Language for this device. Dynamic status messages and dialogs use the same language.':
      '此设备使用的界面语言。动态状态消息与对话框也会使用同一语言。',
    English: 'English',
    Appearance: '外观',
    // App Settings > Animations (#571). 平铺 is the grid, 窗格 one tile in it.
    Animations: '动画',
    'How tabs, terminal panes, agent windows and tiles arrive. All off by default, applied as you pick them.':
      '标签页、终端面板、智能体窗口和平铺窗格如何出现。默认全部关闭，选择后立即生效。',
    Entrances: '入场',
    'Entrance Theme': '入场主题',
    'One look for how new tabs, terminal panes, agent windows and their lines arrive.':
      '为新标签页、终端面板、智能体窗口及其连线的出现方式选择统一的风格。',
    'Off (default)': '关闭（默认）',
    'Terminal (CRT)': '终端（CRT）',
    'Beam down': '光束降临',
    'Launch (tiles fly from tabs)': '发射（窗格从标签页飞出）',
    'Soft focus (blur)': '柔焦（模糊）',
    Quiet: '安静',
    Playful: '活泼',
    'Custom (set in the lab)': '自定义（在实验室中设置）',
    'Tile Animations': '平铺动画',
    'How tiles arrive when the grid opens and leave when it closes. A theme above presets it.':
      '平铺打开时窗格如何出现、关闭时如何离开。上方的主题会预设此项。',
    'Fly from tab': '从标签页飞出',
    Deal: '发牌',
    Cascade: '级联',
    Pop: '弹出',
    Soft: '柔和',
    'None (tiles just appear)': '无（窗格直接出现）',
    Lab: '实验室',
    'Animation Lab': '动画实验室',
    'Closes settings and opens every style per surface side by side, with replay and speed. Same as adding ?animlab=1 to the URL.':
      '关闭设置，并按界面并排打开所有样式，可重放和调速。等同于在网址后添加 ?animlab=1。',
    'Open lab': '打开实验室',
    Skin: '皮肤',
    'Visual theme for this device (not synced)': '此设备的视觉主题（不同步）',
    'Daylight Blue': '日光蓝',
    'Daylight Green': '日光绿',
    'OG Codeman': '经典 {name}',
    Performance: '性能',
    'WebGL Renderer': 'WebGL 渲染器',
    'Header Displays': '顶部栏显示',
    'Font Controls': '字体控制',
    'System Stats': '系统状态',
    'GPU Stats': 'GPU 状态',
    'CPU MHz': 'CPU 频率',
    'Lifecycle Log': '生命周期日志',
    'Response Viewer': '回复查看器',
    'Codex files': 'Codex 文件',
    'Codex sessions: underlined labels open a matching web link after confirming or a file in the preview, Codex sidebar file tabs open in the preview, a Response files header button, and a Dock control on file previews':
      'Codex 会话：带下划线的标签在确认后打开匹配的网页链接或在预览中打开文件，Codex 侧边栏文件标签在预览中打开，标题栏显示回复中的文件按钮，以及文件预览上的停靠控件',
    'Attachments Button': '附件按钮',
    'Multi-monitor Button': '多显示器按钮',
    'Session Manager Button': '会话管理器按钮',
    'Away Digest Button': '离开期间摘要按钮',
    'Cron Button': '定时任务按钮',
    'Redraw Terminal Button': '重绘终端按钮',
    'Tab Bar': '标签栏',
    'Session List Layout': '会话列表布局',
    'Session Name Font Size': '会话名称字体大小',
    'Adjust only session names in the vertical sidebar.': '仅调整垂直侧边栏中的会话名称。',
    'Header tab strip': '顶栏标签条',
    'Left sidebar': '左侧边栏',
    'Left sidebar simple': '左侧边栏（简洁）',
    'Horizontal strip in the header, or a collapsible left sidebar (Alt+B). The rich sidebar carries the same per-session detail as the home screen.':
      '会话列表显示为顶栏横向标签条，或左侧可折叠侧边栏（Alt+B）。完整侧边栏为每个会话显示与主界面相同的详细信息。',
    'Tall Tabs (Name + Folder)': '双行标签（名称 + 文件夹）',
    'Pop-out Button on Tabs': '标签页弹出窗口按钮',
    'New Session Button on Tabs': '标签页新建会话按钮',
    'A + on the tab that starts a session in the same case and group, in any installed CLI.':
      '标签页上的 + 按钮，可在同一案例和分组中，用任一已安装的 CLI 启动新会话。',
    'CLI Logos on Tabs': '标签页上的 CLI 图标',
    "Show each agent's CLI logo before the session name on tabs and the home screen's tab list. Off leaves the status dot and the shell's SH badge. Tiles, split headers and the Run menus keep their logos.":
      '在标签页和主界面的标签列表中，于会话名称前显示每个智能体的 CLI 图标。关闭后仍保留状态圆点和 Shell 的 SH 标记。平铺、分屏标题栏和运行菜单中的图标不受影响。',
    'Detach Tiles': '分离窗格',
    "Drag a tile's header out of the browser to open it in its own window, or onto another Codeman window's tiles to move it there. A popped-out window's title drags back onto tiles.":
      '将窗格的标题栏拖出浏览器，即可在独立窗口中打开它；拖到另一个 {name} 窗口的窗格上，即可将它移到那里。弹出窗口的标题也可以拖回窗格中。',
    // Tab Layout and Header Stats Style (Discussion #426). The header style's
    // "Tiles" is 磁贴, never 平铺: that is the tile grid's word (the Tiles
    // button), and "Tiles (label over value)" must not read as the grid.
    'Tab Layout': '标签页布局',
    'By state: a row each for needs you, waiting, working and idle. By case: one box per case. Ledger: an aligned column grid. Classic: the single list, as before. By state and By case group the side rail and sidebar too. Alt+1..9 keeps the tab order.':
      '按状态：需要你、等待中、工作中和空闲各占一行。按案例：每个案例一个框。台账：对齐的列网格。经典：与以前相同的单一列表。按状态和按案例也会为侧边标签栏和侧边栏分组。Alt+1..9 仍按标签页顺序切换。',
    'By state (rows per state)': '按状态（每种状态一行）',
    'By case (clusters)': '按案例（分组框）',
    'Ledger (aligned columns)': '台账（对齐的列）',
    'Classic (default)': '经典（默认）',
    'State Order': '状态顺序',
    'For Tab Layout by state. At the bottom flips the rows, so needs you sits right above the terminal.':
      '用于按状态的标签页布局。选择在底部会倒转各行，让“需要你”紧挨在终端上方。',
    'Needs you on top (default)': '“需要你”在顶部（默认）',
    'Needs you at the bottom': '“需要你”在底部',
    'Header Stats Style': '顶部栏状态样式',
    'How WS, CPU, MEM and the plan-usage windows are drawn. Compact puts a ring beside each value in two pills; Tiles put each label over its value with a bar underneath.':
      'WS、CPU、MEM 和套餐用量窗口的显示方式。紧凑：在两个胶囊中每个数值旁显示一个圆环；磁贴：每个标签位于数值上方，下方带一条进度条。',
    'As before (bars)': '与以前相同（进度条）',
    'Compact (default)': '紧凑（默认）',
    'Tiles (label over value)': '磁贴（标签在数值上方）',
    // The connection tile's value word in that style (app.js
    // _connectionTileValueText). Scoped keys on purpose: the bare words also
    // name other things ("retry" is the orchestrator's Retry button, "LIVE" a
    // badge in the resume list), and a bare key would translate those too.
    'Connection tile: live': '已连接',
    'Connection tile: fallback': '回退',
    'Connection tile: offline': '离线',
    'Connection tile: queued': '已排队',
    'Connection tile: retry': '重连中',
    // Reboot-restore banner (reboot-restore-ui.js); its counted line and its rows are patterns below.
    'Some sessions could not be restored': '部分会话无法恢复',
    'Conversations return; terminal history does not.': '对话会恢复，终端历史记录不会恢复。',
    'workspace is missing': '工作区不存在',
    'workspace is outside your space': '工作区不在您的空间内',
    'conversation could not be matched': '无法匹配到对话',
    'mode is not supported': '不支持该模式',
    'no working directory': '没有工作目录',
    'already open': '已打开',
    'session limit reached': '已达到会话数量上限',
    'the local model is not ready': '本地模型尚未就绪',
    'the agent would not start': '智能体无法启动',
    'Session expired': '会话已过期',
    'You have been signed out. Reload the page to sign in again.': '您已退出登录。请重新加载页面以再次登录。',
    'Reload to sign in': '重新加载以登录',
    // App Settings → Bottom bar, translated as one group (the Git status rows, #543's two included, and the
    // two Git fetch rows, in the order the page lists them). Keys are the trimmed label text, without the
    // scope tag. The Session Options → Git strings are in that group's own block further down.
    'Bottom bar': '底部栏',
    'Git status': 'Git 状态',
    "Shows, at the right of the bottom bar, when the active session's repository (or each repository inside its folder, up to two levels down) has uncommitted files or commits that are not pushed. Click it for the list. Read-only apart from Fetch: Codeman never commits or changes the repository, and `git fetch` runs only when you click Fetch in that window, or on the interval below if you turned it on. It is the only git command the Git window runs that writes, and the only one Codeman runs on a timer (cloning and worktree management write too, but only when you asked for them at the moment you asked). Not shown for Docker or remote sessions. Off by default.":
      '在底部栏右侧显示当前会话的仓库（或其文件夹内向下两层以内的每个仓库）是否有未提交的文件或未推送的提交。点击可查看列表。除拉取外只读：{name} 从不提交或更改仓库，而拉取是 Git 窗口运行的唯一会写入的 git 命令，也是 {name} 唯一会按间隔自行运行的命令（克隆和工作树管理也会写入，但只在您当时要求时才运行），它只在您点击该窗口中的拉取按钮时运行，或在您开启了下方的定时后按间隔运行。Docker 和远程会话不显示。默认关闭。',
    'Git status: group files by folder': 'Git 状态：按文件夹分组显示文件',
    'In the Git window, show changed files under their folders, collapsed until you click a folder. Off lists every file by its full path. On by default.':
      '在 Git 窗口中，将更改的文件显示在各自的文件夹下，点击文件夹前保持折叠。关闭时按完整路径列出每个文件。默认开启。',
    'Git status: max repositories': 'Git 状态：最多仓库数',
    "When the session's folder holds several projects instead of being one, the Git window lists up to this many (1 to 50, default 12). Each one costs a few git commands per refresh.":
      '当会话的文件夹包含多个项目（而不是本身就是一个项目）时，Git 窗口最多列出这么多个（1 到 50，默认 12）。每个仓库每次刷新都要运行几条 git 命令。',
    'Git status: git timeout': 'Git 状态：git 超时',
    'Seconds one git command may run before that repository is reported as unreadable (5 to 120, default 30). Raise it for repositories on a slow network share.':
      '单条 git 命令可运行的秒数，超时后该仓库会被报告为无法读取（5 到 120，默认 30）。仓库位于较慢的网络共享上时请调高此值。',
    'Git fetch on an interval': 'Git 定时拉取',
    'Runs `git fetch` for the repositories the Git window lists on a timer, so the "behind" number is current without a click. Off by default: this is the only git command the Git panel runs that writes, and the only one Codeman runs on a timer (cloning and worktree management write too, but only when you asked for them at the moment you asked), so nothing runs until you turn it on. A session can override both the switch and the interval in Session Options → Git.':
      '按间隔为 Git 窗口列出的仓库运行拉取，这样“落后”的数字无需点击就是最新的。默认关闭：这是 Git 窗口运行的唯一会写入的 git 命令，也是 {name} 唯一会按间隔自行运行的命令（克隆和工作树管理也会写入，但只在您当时要求时才运行），所以在您开启之前不会有任何运行。会话可以在“会话选项 → Git”中同时覆盖开关和间隔。',
    'Git fetch: how often': 'Git 定时拉取：多久一次',
    'Seconds between runs for a session that has no override of its own (30 to 3600, default 300). Only a session that is on (here, or in Session Options → Git) is fetched, and sessions sharing one folder are fetched by one run.':
      '没有自己覆盖设置的会话，两次运行之间的秒数（30 到 3600，默认 300）。只有已开启的会话（这里，或在“会话选项 → Git”）才会被拉取，共用一个文件夹的会话由一次运行拉取。',
    'Fetch git status': '拉取 Git 状态',
    'Refresh git status': '刷新 Git 状态',
    'Close git status': '关闭 Git 状态',
    // Edit history (edit-history-ui.js): settings chip, header button and panel.
    // The two row badges use scoped keys: a bare "new"/"edit" key would also
    // translate unrelated words elsewhere (the lookup is case-insensitive).
    'Edit history': '编辑历史',
    'Open edit history': '打开编辑历史',
    'Refresh edit history': '刷新编辑历史',
    'Close edit history': '关闭编辑历史',
    'Group by file': '按文件分组',
    'Main agent only': '仅主智能体',
    'Open a session to see its edits.': '打开一个会话以查看其编辑。',
    'Reading the edit history…': '正在读取编辑历史…',
    'Could not read the edit history.': '无法读取编辑历史。',
    'Edit history is only available for Claude sessions outside Docker.':
      '编辑历史仅适用于 Docker 之外的 Claude 会话。',
    'Edit history is not available for a tmux session opened outside Codeman.':
      '在 Codeman 之外打开的 tmux 会话无法使用编辑历史。',
    'Showing saved entries only: {reason}': '仅显示已保存的条目：{reason}',
    'No transcript found for this session yet. It is picked up with the next prompt; until then a CLAUDE_CONFIG_DIR set outside Codeman cannot be found.':
      '尚未找到此会话的记录。它会在下一次提示时被识别；在此之前，在 Codeman 之外设置的 CLAUDE_CONFIG_DIR 无法被找到。',
    'No transcript found on the remote host yet (Claude writes it with the first prompt). A CLAUDE_CONFIG_DIR set only in a shell profile (.profile, .bash_profile, .zshrc) cannot be found.':
      '远程主机上尚未找到记录（Claude 会在第一次提示时写入）。仅在 shell 配置文件（.profile、.bash_profile、.zshrc）中设置的 CLAUDE_CONFIG_DIR 无法被找到。',
    'No edits yet.': '暂无编辑。',
    'No edits by the main agent.': '主智能体没有编辑。',
    'Load older': '加载更早的编辑',
    'Loading older edits…': '正在加载更早的编辑…',
    'Edit history badge: new': '新建',
    'Edit history badge: edit': '编辑',
    'File created': '已创建文件',
    'File edited ({tool})': '已编辑文件（{tool}）',
    Image: '图片',
    Subagent: '子智能体',
    'Open in the file preview': '在文件预览中打开',
    'Show what changed': '显示更改内容',
    'Hide the diff': '隐藏差异',
    'Reading the diff…': '正在读取差异…',
    'Could not read the diff.': '无法读取差异。',
    'No textual changes.': '没有文本更改。',
    'Diff cut short: it is larger than the viewer shows.': '差异已截断：内容超出查看器可显示的范围。',
    Panels: '面板',
    Monitor: '监视器',
    'Project Insights': '项目洞察',
    'File Browser': '文件浏览器',
    Subagents: '子智能体',
    'Ultracode Agents': 'Ultracode 智能体',
    'Ultracode Floating Windows': 'Ultracode 浮动窗口',
    'Approvals Inbox': '审批收件箱',
    'Auto-name Sessions': '自动命名会话',
    'Spawned Tabs Follow Their Parent': '派生的标签跟随父会话',
    "A session started by another one keeps following its parent's tab into its group and moves with it, until you move it by hand. Off: it starts next to its parent and stays where it is.":
      '由另一个会话启动的会话会跟随父会话的标签进入其分组并随之移动，直到你手动移动它。关闭时：它出现在父会话旁边并停留在原处。',
    Approvals: '审批',
    'Prompts waiting on you, across all sessions': '所有会话中等待您处理的提示',
    'No pending approvals': '没有待处理的审批',
    'Approvals waiting on you': '等待您审批的请求',
    'Open approvals inbox': '打开审批收件箱',
    'Close approvals inbox': '关闭审批收件箱',
    Approve: '批准',
    'Deny (Esc)': '拒绝 (Esc)',
    Deny: '拒绝',
    'Open session': '打开会话',
    Dismiss: '忽略',
    Send: '发送',
    Permission: '权限',
    Question: '问题',
    'Read My Mind': '读心术',
    'Read My Mind: predict your next prompt': '读心术：预测您的下一条提示',
    'Predict my next prompt': '预测我的下一条提示',
    'Reading your mind…': '正在读取您的想法…',
    'No suggestion this time. Add a steer note and Rethink to try again.':
      '这次没有建议。可添加引导备注后点击「重想」再试一次。',
    Rethink: '重想',
    Insert: '插入',
    "Put the text on the session's composer without submitting it": '将文本放入会话输入框但不提交',
    'Predicted prompt, editable': '预测的提示，可编辑',
    'Use this suggestion instead': '改用此建议',
    "Steer the rethink, e.g. 'no, I meant the mobile bug'": '引导重想，例如："不，我是指移动端的问题"',
    'Steer note for Rethink': '重想的引导备注',
    'Select a session first': '请先选择一个会话',
    'Read My Mind works on Claude and Codex sessions only': '读心术仅适用于 Claude 和 Codex 会话',
    'Prompt sent': '提示已发送',
    'Inserted, press Enter in the terminal to send': '已插入，在终端中按 Enter 发送',
    'Could not reach the session': '无法连接到会话',
    'Custom model endpoints': '自定义模型端点',
    'Point a harness at your own OpenAI-compatible server (llama.cpp, vLLM, DGX Spark, Azure AI Foundry, OpenRouter) instead of its native cloud backend. When on, the Run menu offers an extra entry per harness that supports it, per saved endpoint.':
      '让工具指向您自己的兼容 OpenAI 服务器（llama.cpp、vLLM、DGX Spark、Azure AI Foundry、OpenRouter），而非其原生云端后端。开启后，"运行"菜单会为每个支持此功能的工具、每个已保存的端点新增一个条目。',
    'Enable custom model endpoints': '启用自定义模型端点',
    'Adds a per-endpoint entry to the Run menu for every harness that can redirect to one.':
      '为每个可重定向到端点的工具，在"运行"菜单中添加对应条目。',
    'No endpoints yet. Add one below to point a harness at a local or cloud OpenAI-compatible server.':
      '暂无端点。请在下方添加一个，以便将工具指向本地或云端的兼容 OpenAI 服务器。',
    Discover: '发现模型',
    '+ Add endpoint': '+ 添加端点',
    'Add endpoint': '添加端点',
    Id: 'ID',
    'Short, stable — used in URLs, never shown to the CLI.': '简短且固定 — 用于 URL，不会展示给 CLI。',
    Label: '标签',
    'Base URL': '基础 URL',
    'API key': 'API 密钥',
    'Optional. Left blank on edit keeps the existing key.': '可选。编辑时留空将保留现有密钥。',
    'Auth header': '认证请求头',
    'Default context length (tokens)': '默认上下文长度（token 数）',
    "Used for models whose size cannot be discovered. The model's whole window; the Claude floor check divides it by any stored slot count. Leave empty to let each CLI assume its own default.":
      '用于无法自动发现上下文大小的模型。这是模型的完整窗口；Claude 下限检查会将其除以已存储的槽位数。留空则让各个 CLI 使用其自身的默认值。',
    'Never send both — some servers hang indefinitely.': '切勿同时发送两者 — 部分服务器会因此无限期挂起。',
    'Authorization: Bearer (default)': 'Authorization: Bearer（默认）',
    'api-key header (Azure)': 'api-key 请求头（Azure）',
    'Default model': '默认模型',
    'What the Run-menu picker applies for this endpoint. Discover models first.':
      '运行菜单选择器会为此端点应用该模型。请先发现可用模型。',
    'Custom Endpoints': '自定义端点',
    'Choose a model': '选择模型',
    'Currently loaded': '当前已加载',
    'In use by a session': '会话正在使用',
    'Last used': '上次使用',
    'Nothing is marked: this endpoint did not report which model it has loaded, and none of your running sessions uses one. Pick the model to launch.':
      '未标记任何模型：此端点没有报告它已加载了哪个模型，你运行中的会话也没有在使用它。请选择要启动的模型。',
    'That endpoint no longer exists': '该端点已不存在',
    'No models discovered for this endpoint yet': '此端点尚未发现任何模型',
    // Model picker search box (index.html placeholder/aria-label and the no-matches line)
    'Search models': '搜索模型',
    'No models match': '没有匹配的模型',
    'Subagent Options': '子智能体选项',
    'Enable Tracking': '启用跟踪',
    'Active Tab Only': '仅活动标签页',
    'Image Watcher': '图像监视器',
    'Enable Globally': '全局启用',
    'Remote Access': '远程访问',
    'Cloudflare Tunnel': 'Cloudflare 隧道',
    'Tunnel URL': '隧道地址',
    Updates: '更新',
    'Current Version': '当前版本',
    'Check for Updates': '检查更新',
    'Check now': '立即检查',
    'Update available': '有可用更新',
    'Update now': '立即更新',
    'Show CPU and memory usage in header': '在顶部栏显示 CPU 与内存使用情况',
    'Show session lifecycle log button in header': '在顶部栏显示会话生命周期日志按钮',
    'Show the response viewer (eye) button in header': '在顶部栏显示回复查看器（眼睛）按钮',
    'Show the file viewer button in header (opens the file browser panel for the active session)':
      '在顶部栏显示文件查看器按钮（打开当前会话的文件浏览器面板）',
    'Show the attachments button in header (opens the attachment history drawer)':
      '在顶部栏显示附件按钮（打开附件历史抽屉）',
    'Show the multi-monitor button in the header (opens Codeman spanned across all displays)':
      '在顶部栏显示多显示器按钮（跨所有显示器打开 {name}）',
    'Show the session manager button in the header (opens the session manager — sessions also stay reachable via the Ctrl+K palette)':
      '在顶部栏显示会话管理器按钮（也可通过 Ctrl+K 面板访问会话）',
    "Show the away digest button in the header (opens the 'what happened while you were away' summary)":
      '在顶部栏显示离开期间摘要按钮',
    'Show the Cron button in the footer toolbar (opens the cron jobs manager)': '在底部工具栏显示定时任务按钮',
    'Show a terminal redraw button in the header — refit the terminal to the current screen size (useful when switching between devices)':
      '在顶部栏显示终端重绘按钮，以重新适配当前屏幕大小',
    'Show folder path below tab name and allow tab bar to wrap into multiple rows':
      '在标签名称下显示文件夹路径，并允许标签栏换行',
    'Show Monitor panel at bottom right': '在右下角显示监视器面板',
    'Show active tools and file viewers in a floating panel': '在浮动面板中显示活动工具与文件查看器',
    'Show file browser panel on the right side': '在右侧显示文件浏览器面板',
    'Show the Subagents panel (independent from Monitor)': '显示子智能体面板（独立于监视器）',
    'Monitor Claude Code background agents in real-time': '实时监视 Claude Code 后台智能体',
    'Only show subagent windows when their parent tab is selected': '仅在选中父标签页时显示子智能体窗口',
    'Automatically detect and popup new images in session directories': '自动检测并弹出会话目录中的新图像',
    'Expose Codeman via Cloudflare Tunnel for remote access': '通过 Cloudflare 隧道远程访问 {name}',
    'Codeman version currently running': '当前运行的{name}版本',
    'Check GitHub for a newer Codeman release': '检查 GitHub 上是否有新版 {name}',

    // Input settings
    Input: '输入',
    Font: '字体',
    'Terminal font': '终端字体',
    'Desktop link schemes': '桌面应用链接协议',
    'Enter up to 20 comma-separated schemes for apps you trust. Links that start with scheme:// open in apps on the device running this browser. Leave blank to disable desktop links.':
      '输入最多 20 个受信任应用的链接协议，以逗号分隔。以 scheme:// 开头的链接会在运行此浏览器的设备上打开对应应用。留空可禁用桌面应用链接。',
    'Enter up to 20 valid desktop link schemes. Use 1 to 32 characters, starting with a letter, and exclude reserved schemes.':
      '请输入最多 20 个有效的桌面应用链接协议。每个协议须为 1 至 32 个字符，以字母开头，且不能使用保留协议。',
    'Prepended to the built-in stack, so fallbacks (including bundled Nerd Font symbols) keep working. Must be installed on this device. Leave empty for the default.':
      '置于内置字体栈之前，回退字体（包括内置的 Nerd Font 图标）仍然生效。需已安装在本设备上。留空使用默认值。',
    'Normal font weight': '常规字重',
    'Weight for ordinary terminal text. Lowering it widens the step up to bold, which for a family shipping only a regular and a bold face is the only cue bold text carries. Needs a family with faces at that weight; the bundled font covers 100 to 800.':
      '终端普通文本的字重。调低可拉大与粗体之间的差距；对于只提供常规和粗体两种字形的字体，这一差距是粗体文本唯一的视觉提示。需要字体具备该字重的字形，内置字体覆盖 100 至 800。',
    'Bold font weight': '粗体字重',
    'Weight for bold terminal text. Only useful with a family carrying something heavier than its bold face.':
      '终端粗体文本的字重。仅当字体提供比其粗体更重的字形时才有意义。',
    'Local Echo': '本地回显',
    'Keep Size Under Keyboard': '键盘弹出时保持尺寸',
    "For local Claude sessions, opening the on-screen keyboard keeps the session's size and scrolls the view instead, so Claude does not reprint its screen and lose transcript lines. Full-screen interfaces (Codex, Claude's fullscreen mode) are resized as before.":
      '对于本地 Claude 会话，打开屏幕键盘时会保持会话尺寸并改为滚动视图，这样 Claude 不会重绘屏幕而丢失对话记录行。全屏界面（Codex、Claude 的全屏模式）仍像以前一样调整尺寸。',
    'CJK Input': '中日韩输入',
    'Input Field: Send on Enter': '输入框：按 Enter 发送',
    'CJK input (Enter = send, Esc = clear)': '中日韩输入（Enter 发送，Esc 清除）',
    'Type, Enter to send (Shift+Enter: new line, Esc: clear)': '输入文字，按 Enter 发送（Shift+Enter 换行，Esc 清除）',
    'With CJK Input on, keep typed text in the field until Enter instead of sending it as you type, so you can scroll the terminal and edit before sending. Autocorrect is on in this mode.':
      '开启中日韩输入后，输入的文字会保留在输入框中，直到按下 Enter 才发送，而不是边输入边发送，这样可以先滚动终端、编辑后再发送。此模式下会开启自动更正。',
    'Extended Keyboard Bar': '扩展键盘栏',
    'Gesture Control (beta)': '手势控制（测试版）',
    'Wheel Scrolls Local History': '滚轮滚动本地历史',
    'History Reload Button': '历史重新加载按钮',
    'When scrolled up after new output, offer a Reload history action that re-reads the full tmux history (a full capture on the server).':
      '有新输出后向上滚动时，提供“重新加载历史”操作，重新读取完整的 tmux 历史（在服务器上完整捕获）。',
    'Recent output may be missing from this view.': '此视图可能缺少最近的输出。',
    'Reload history': '重新加载历史',
    'Load full history': '加载完整历史',
    'Dismiss Reload history': '忽略“重新加载历史”',
    'Auto Copy Selection': '自动复制选中内容',
    'Selection & clipboard': '选中与剪贴板',
    'Auto Copy: selection copied': '自动复制：已复制选中内容',
    'Auto Copy failed: the browser blocked clipboard access': '自动复制失败：浏览器阻止了剪贴板访问',
    'Selection too large to copy automatically. Press Ctrl+C.': '选中内容过大，无法自动复制。请按 Ctrl+C。',
    'Instant typing feedback with local echo': '通过本地回显即时显示输入',
    'Dedicated IME input field for CJK languages': '为中日韩语言提供专用输入法文本框',
    'Extra keys: Tab, Esc, arrows, Ctrl+O': '附加按键：Tab、Esc、方向键、Ctrl+O',

    // CLI / model settings
    'Startup Mode': '启动模式',
    'Skip Permissions (default)': '跳过权限确认（默认）',
    'Auto (classifier-guarded, low prompts)': '自动（分类器保护，较少提示）',
    'Normal (with prompts)': '普通（显示提示）',
    'Allowed Tools Only': '仅允许指定工具',
    'Allowed Tools': '允许的工具',
    'Comma-separated list of tools to allow': '以逗号分隔允许使用的工具',
    'Enable Ralph / Todo Tracker': '启用 Ralph / 待办跟踪器',
    'Claude Permissions': 'Claude 权限',
    'Agent Teams': '智能体团队',
    'Claude Model': 'Claude 模型',
    '1M Opus Context': 'Opus 100 万上下文',
    'Default session group': '默认会话分组',
    'New sessions for this case land in this group': '此案例的新会话将放入此分组',
    'Could not save the default session group.': '无法保存默认会话分组。',
    'Remote auto-reconnect': '远程自动重连',
    'Session notebooks': '会话笔记本',
    'Experimental. Keep a private Markdown notebook for each session. Off by default.':
      '实验功能。为每个会话保留一本私有 Markdown 笔记本。默认关闭。',
    'Save response': '保存回复',
    'Session notebooks are disabled.': '会话笔记本已关闭。',
    'Notes request failed': '笔记请求失败',
    'Notes unavailable': '无法使用笔记',
    'Notes browser': '笔记浏览器',
    'Session notes': '会话笔记',
    'Back to session': '返回会话',
    'Close notes': '关闭笔记',
    'Resize notes panel': '调整笔记面板大小',
    'Notes projects': '笔记项目',
    'Search notes': '搜索笔记',
    'Search title and notes': '搜索标题和笔记',
    'Filter by originating session': '按来源会话筛选',
    'Session ID': '会话 ID',
    'Only unfinished items': '仅显示未完成事项',
    'Unfinished items': '未完成事项',
    'Choose a notebook. Notes remain available after its session ends.': '请选择一本笔记本。会话结束后仍可查看笔记。',
    'All projects': '所有项目',
    'Project display name': '项目显示名称',
    'No matching notebooks': '没有匹配的笔记本',
    'Notebook requires repair': '笔记本需要修复',
    'Retained notebook': '已保留的笔记本',
    'Not yet saved': '尚未保存',
    'Keep external version': '保留外部版本',
    'Keep staged version': '保留暂存版本',
    'Notebook title': '笔记本标题',
    'Source session': '来源会话',
    'Reassign notebook project': '更改笔记本所属项目',
    Preview: '预览',
    'Download Markdown': '下载 Markdown',
    'Insert starter headings': '插入起始标题',
    'Save now / Retry': '立即保存或重试',
    'Send to session': '发送到会话',
    'Save response to notes': '将回复保存到笔记',
    'Markdown notes': 'Markdown 笔记',
    'Save or resolve the draft before reassigning its project.': '请先保存草稿或解决冲突，再更改所属项目。',
    'Current project': '当前项目',
    'Notes changed. Compare before saving.': '笔记已更改。请先比较版本再保存。',
    'Current file': '当前文件',
    'Current file unavailable': '无法读取当前文件',
    'Your draft': '你的草稿',
    'Reload current': '重新加载当前版本',
    'Combine current and draft': '合并当前版本与草稿',
    'Replace current with my draft': '用草稿替换当前版本',
    'Automatic saving is blocked. Your draft is retained; open the notebook from the browser to inspect repair or recovery options.':
      '自动保存已暂停，草稿已保留。请从笔记浏览器打开笔记本，查看修复或恢复选项。',
    'Original bytes are preserved. Repair is an explicit action; this content will not autosave.':
      '原始数据已保留。请手动确认修复，此内容不会自动保存。',
    'Repaired Markdown notes': '修复后的 Markdown 笔记',
    'Repair notebook': '修复笔记本',
    'Trusted original session metadata is unavailable. Restore a valid notebook from your backup before editing.':
      '无法读取可信的原始会话元数据。请先从备份恢复有效的笔记本，再进行编辑。',
    'Session history unavailable. Retained source summary shown above.': '无法读取会话历史。上方显示已保留的来源摘要。',
    'Session history unavailable. The retained source summary is shown above.':
      '无法读取会话历史。上方显示已保留的来源摘要。',
    'Text to send': '待发送的文本',
    'Destination session': '目标会话',
    'Choose an active destination': '选择一个活动的目标会话',
    'Choose a destination. No session will be started or resumed.': '请选择目标会话。此操作不会启动或恢复会话。',
    'Confirm send': '确认发送',
    'Nothing was sent. The destination is unavailable.': '目标会话不可用，未发送文本。',
    'Use whole notebook': '使用整本笔记',
    'Whole notebook chosen. Choose a destination and review before sending.':
      '已选择整本笔记。请选定目标并在发送前检查内容。',
    'The notebook is empty. Add note text before sending.': '笔记本为空。请先添加笔记内容再发送。',
    'Select note text, or explicitly choose the whole notebook.': '请选择笔记文本，或明确选择整本笔记。',
    'No active destination owned by you. Notes remain editable.': '你没有可用的活动目标会话。仍可编辑笔记。',
    'Wait for the active terminal to finish loading, then select response text.':
      '请等当前终端加载完成，再选择回复文本。',
    'Select terminal response text before saving it to notes.': '请先选择终端中的回复文本，再保存到笔记。',
    'Selected response': '已选回复',
    'Destination notebook': '目标笔记本',
    'Current notebook': '当前笔记本',
    'Append to the current saved notebook. Local editor drafts are retained.':
      '将内容追加到已保存的笔记本。编辑器中的本地草稿会保留。',
    'Review the current notebook, then confirm append.': '请检查当前笔记本，然后确认追加。',
    'Confirm append': '确认追加',
    'Selected response appended. Any local draft is retained.': '已追加所选回复，本地草稿已保留。',
    'Review current notebook again': '重新检查当前笔记本',
    'Current saved notebook': '当前已保存的笔记本',
    'Browser draft storage unavailable. Keep this page open until saved.':
      '浏览器草稿存储不可用。保存前请保持此页面打开。',
    Unsaved: '未保存',
    'Save failed': '保存失败',
    Saving: '正在保存',
    'Could not save notes': '无法保存笔记',
    ' (historical)': '（历史项目）',
    'Experimental session notebooks are disabled. Turn on "Session notebooks" in Settings (sessionNotesEnabled) and save first.':
      '实验性会话笔记本已关闭。请先在设置中开启会话笔记本（sessionNotesEnabled）并保存。',
    'Experimental agent coordination': '实验性智能体协作',
    "Lets agents read another session's output in bounded pages and type a prompt into a local Codex composer, then press Enter once after checking it is unchanged (the inspect, stage and submit commands). Experimental: the commands and their HTTP routes may change in any release. Off by default; while off those routes refuse every request.":
      '允许智能体分页读取另一个会话的输出（每页有上限），并把提示词输入本地 Codex 输入框，确认未被改动后只按一次 Enter（即 inspect、stage 和 submit 命令）。实验性功能：这些命令及其 HTTP 路由可能在任何版本中变化。默认关闭；关闭时这些路由拒绝所有请求。',
    'Files panel': '文件面板',
    'Rename and new folder in the Files panel': '在文件面板中重命名和新建文件夹',
    'Adds a pencil that renames a file or folder to each row of the Files panel, and a + that makes a new folder to each folder row and the panel header. Nothing existing is ever replaced. On by default; while off both are refused for every request.':
      '在文件面板的每一行上添加铅笔按钮，用于重命名文件或文件夹，并在每个文件夹行和面板标题栏上添加 + 按钮，用于新建文件夹。绝不替换已有内容。默认开启；关闭时两者的所有请求都会被拒绝。',
    'Rename and new folder are off. Turn them on in Settings, under Files panel.':
      '重命名和新建文件夹已关闭。请在设置的“文件面板”下开启。',
    'Upload in the Files panel': '在文件面板中上传',
    "Adds an upload button to the Files panel header and to each folder row. Each picked image or document is saved under its own name in the chosen folder of the session's workspace, never over an existing file. Off by default; while off the upload is refused for every request.":
      '在文件面板标题栏和每个文件夹行上添加上传按钮。选中的每张图片或每份文档以原文件名保存到会话工作区中所选的文件夹，绝不覆盖已有文件。默认关闭；关闭时所有上传请求都会被拒绝。',
    'Upload is off. Turn it on in Settings, under Files panel.': '上传已关闭。请先在设置的“文件面板”中打开它。',
    'Too many file operations; 1 file was not sent. Wait a minute and try again.':
      '文件操作过多；有 1 个文件未发送。请等一分钟后再试。',
    'Pin tab names on the CLI': '在 CLI 上固定标签名',
    "Launch every Claude session with its tab name, so the CLI's prompt label and /resume list match your tabs. Claude then stops generating its own titles for those sessions, and a rename in Codeman holds only until the next turn. Applies from the next session start or respawn, no server restart needed.":
      '以标签名启动每个 Claude 会话，让 CLI 的提示框标签和 /resume 列表与你的标签一致。Claude 随后不再为这些会话生成自己的标题，在 Codeman 中的重命名也只保留到下一轮。从下一次会话启动或重新生成时生效，无需重启服务器。',
    'Thinking Effort': '思考强度',
    Low: '低',
    Medium: '中',
    High: '高',
    Max: '最高',
    'Nice Priority': 'Nice 优先级',
    'Enable Nice Priority Reduction': '启用 Nice 优先级调整',
    'Nice Value': 'Nice 值',
    'Bypass Approvals and Sandbox': '绕过审批与沙箱',
    'Default Model': '默认模型',
    'Show Optimizer Recommendations': '显示优化器建议',
    'Agent Type Overrides': '按智能体类型覆盖',
    'Use Default': '使用默认值',

    // Notifications / voice / shortcuts
    'Enable Notifications': '启用通知',
    'Master toggle for all notification layers': '所有通知层的总开关',
    'Browser Notifications': '浏览器通知',
    'Audio Alerts': '声音提醒',
    'Push Notifications': '推送通知',
    'Notification Levels': '通知级别',
    'Toast display time': '弹出提示显示时长',
    'How long the corner pop-ups stay on screen.': '角落弹出提示在屏幕上停留的时长。',
    'Browser notification display time': '浏览器通知显示时长',
    'How long a desktop notification stays up before Codeman closes it. Your OS may close it sooner.':
      '桌面通知在 Codeman 关闭它之前保持显示的时长。系统可能会更早关闭它。',
    Critical: '严重',
    'Per-Event Settings': '按事件设置',
    'Permission prompts': '权限提示',
    'Questions from Claude': 'Claude 提问',
    'Session idle': '会话空闲',
    'Response complete': '回复完成',
    'Respawn cycles': '重生循环',
    'Task complete': '任务完成',
    'Subagent activity': '子智能体活动',
    Browser: '浏览器',
    Audio: '声音',
    Push: '推送',
    'Voice Input': '语音输入',
    Provider: '服务商',
    'Active Provider': '当前服务商',
    'API Key': 'API 密钥',
    'Domain Keywords': '领域关键词',
    'Input Mode': '输入模式',
    'Direct to input': '直接输入',
    'Compose dialog': '编辑对话框',
    'Keyboard Shortcuts': '键盘快捷键',
    'Customize keyboard shortcuts. Click the binding to capture a new key combination.':
      '自定义键盘快捷键。点击按键组合即可录入新的组合。',
    'Show Shortcuts': '显示快捷键',
    'Full shortcut reference': '完整快捷键参考',

    // Mobile prompt composer (keyboard-accessory.js). The textarea's own
    // placeholder and label are looked up by the module at build time, since
    // the DOM translator skips <textarea> subtrees.
    'Compose prompt': '撰写提示词',
    'Open a session to attach a file': '请先打开一个会话再添加附件',
    '📎 Attach': '📎 添加附件',
    'Compose prompt, draft saved': '撰写提示词，草稿已保存',
    'Resume saved prompt draft': '继续编辑已保存的提示词草稿',
    'Enter adds a new line': '按 Enter 换行',
    'Write your prompt…': '请输入提示词…',
    'Use terminal keyboard': '使用终端键盘',
    'Uploading…': '上传中…',

    // Mobile overview (phone home screen)
    'Needs you': '需要你',
    'Current sessions': '当前会话',
    'Past sessions': '历史会话',
    'Show all past sessions': '显示全部历史会话',
    'Show fewer': '收起',
    'Choose what to run': '选择运行方式',
    'Web / URL': '网页 / 链接',
    'Add URL…': '添加链接…',
    'Nothing running. Hit Run to start something.': '当前没有运行中的会话。点击“运行”开始。',
    'No past conversations yet': '尚无历史对话',
    'Loading…': '加载中…',
    // Status pills are deliberately NOT listed: they are single generic words
    // ("idle", "done", "error") that also appear as state strings elsewhere, so
    // they carry data-i18n-skip in the DOM instead of a translation entry here.
    'Overview Home Screen': '概览主页',
    'On phones, the C logo opens a session overview (needs you / spaces / idle) instead of the welcome screen':
      '在手机上，点击 C 图标打开会话概览（需要你 / 空间 / 空闲），而不是欢迎页',
    Phone: '手机',

    // Desktop home screen tab column (home-sessions.js)
    'Open tabs': '打开的标签',

    // Session/case dialogs
    'Session Options': '会话选项',
    'Session Name': '会话名称',
    'Session Color': '会话颜色',
    'Working Directory': '工作目录',
    'Set working directory': '设置工作目录',
    // Session Options > Session > Working folder (session-ui.js openSessionOptions).
    'Working folder': '工作目录',
    "Where this session's CLI runs, on the machine hosting Codeman.":
      '此会话的 CLI 运行所在的目录，位于运行{name}的机器上。',
    "Where this session's CLI runs, on the remote host it reaches over SSH, not on this machine.":
      '此会话的 CLI 运行所在的目录，位于通过 SSH 连接的远程主机上，而不是本机。',
    "On the machine hosting Codeman, mounted into the Docker container this session's CLI runs in.":
      '位于运行{name}的机器上，并挂载到此会话 CLI 运行所在的 Docker 容器中。',
    'Path copied': '路径已复制',
    'Copy failed': '复制失败',
    'Resume Conversation': '继续对话',
    'Close Session': '关闭会话',
    'Choose how to close': '选择关闭方式',
    'Tmux session keeps running in background': 'Tmux 会话继续在后台运行',
    'Terminate the session completely': '彻底终止会话',
    'Cancel close session': '取消关闭会话',
    'Case Name': '案例名称',
    'Folder Path': '文件夹路径',
    'Default Working Directory': '默认工作目录',
    'Default directory for new sessions.': '新会话的默认目录。',
    'Default CLAUDE.md Template': '默认 CLAUDE.md 模板',
    'Used when creating new cases. Leave empty for built-in template.': '创建新案例时使用；留空则使用内置模板。',
    'Remote Path': '远程路径',
    'SSH Host/IP': 'SSH 主机/IP',
    'SSH Username': 'SSH 用户名',
    'SSH Port': 'SSH 端口',
    'Identity File': '身份文件',
    'Jump Host': '跳板主机',
    'Advanced SSH': '高级 SSH',
    'Discover existing sessions': '发现现有会话',
    'Workspace Path': '工作区路径',
    'Container settings (optional, sensible defaults)': '容器设置（可选，默认值合理）',
    Template: '模板',
    Network: '网络',
    CPUs: 'CPU 数',
    Memory: '内存',
    GPUs: 'GPU',

    // Session Options → Git (the tab's blurb, its group head, its hint and its three rows in index.html, plus
    // the save toast session-ui.js raises). 'Status' is not a key here: that row's text is built at runtime
    // by updateGitFetchStatus, and 'Git' stays a technical name.
    "Whether Codeman fetches this session's repositories on a timer.": '{name} 是否按间隔拉取此会话的仓库。',
    'Fetch on an interval': '按间隔拉取',
    "Fetching is the only git command the Git panel runs that writes, and the only one Codeman runs on a timer, so nothing runs until you turn it on (here, or in App Settings → Bottom bar). Cloning and worktree management write too, but only when you asked for them at the moment you asked. The panel's Fetch button is always just a click.":
      '拉取是 Git 窗口运行的唯一会写入的 git 命令，也是 {name} 唯一会按间隔自行运行的命令，所以在您开启之前（这里，或“应用设置 → 底部栏”）不会有任何运行。克隆和工作树管理也会写入，但只在您当时要求时才运行。该窗口中的拉取按钮始终只是一次点击。',
    'Follow the app setting': '跟随应用设置',
    'Uses the app-wide switch and interval for this session. Switch it off to pick your own.':
      '为此会话使用应用级的开关和间隔。关闭它即可自行选择。',
    'Fetch this session': '拉取此会话',
    "Runs on its own even while the app-wide switch is off: a session that turned itself on means exactly that. Sessions sharing one folder share one run, and each sees that run's result.":
      '即使应用级开关关闭也自行运行：一个自己开启的会话正是这个意思。共用一个文件夹的会话共享一次运行，每个会话都会看到该运行的结果。',
    'How often': '多久一次',
    '30 sec to 1 hr, timed from the start of a run, so a slow repository does not push the next one out.':
      '30 秒到 1 小时，从一次运行的开始计时，所以较慢的仓库不会把下一次推远。',
    'Git fetch settings saved': 'Git 定时拉取设置已保存',

    // Cron / lifecycle / panels
    'Cron Jobs': '定时任务',
    '+ New Job': '+ 新建任务',
    'New Cron Job': '新建定时任务',
    Schedule: '计划',
    'Schedule Type': '计划类型',
    Once: '一次',
    Interval: '间隔',
    Daily: '每天',
    Weekly: '每周',
    'Run At': '运行时间',
    'Every (minutes)': '每隔（分钟）',
    Weekdays: '工作日',
    "Times use the server's local timezone.": '时间使用服务器本地时区。',
    'All Events': '全部事件',
    Created: '已创建',
    Started: '已启动',
    Exit: '退出',
    Deleted: '已删除',
    Recovered: '已恢复',
    'Stale Cleaned': '已清理过期项',
    'Mux Died': 'Mux 已终止',
    'Server Started': '服务器已启动',
    'Server Stopped': '服务器已停止',
    Extra: '附加信息',
    'Token Usage Statistics': 'Token 使用统计',
    'Daily Breakdown': '每日明细',
    'Export JSON': '导出 JSON',
    'Export MD': '导出 Markdown',

    // Dynamic common status / toasts
    'Settings saved': '设置已保存',
    // The once-per-release toast (settings-ui.js checkWhatsNew); its highlights stay English.
    "See what's new": '查看更新内容',
    // The security-notice cards' own eyebrow (panels-ui.js showSecurityNotice/showUpdateNotice);
    // each notice's title, message and link label carry their own zh-CN text and are skipped.
    'Security notice': '安全提示',
    'Settings applied': '设置已应用',
    'Save and keep Settings open': '保存并保持设置打开',
    'Settings saved locally': '设置已保存到本机',
    // Multi-user mode, a non-admin (settings-ui.js / session-ui.js): server-wide settings
    // writes are admin-only there.
    'Saved on this device. Server-wide settings can only be changed by an admin.':
      '已保存到本设备。服务器全局设置只能由管理员更改。',
    'Server-wide settings can only be changed by an admin': '服务器全局设置只能由管理员更改',
    // The reason a settings write gives when no answer came back (settings-ui.js _settingsWriteError).
    'the server could not be reached': '无法连接到服务器',
    'Tunnel active': '隧道已启用',
    'Tunnel starting — QR code will appear when ready...': '隧道正在启动，准备好后将显示二维码…',
    'Push notifications enabled': '推送通知已启用',
    'Push notifications disabled': '推送通知已禁用',
    'Permission Required': '需要授权',
    'Waiting for Input': '等待输入',
    'Question Asked': 'Claude 正在提问',
    'Response Complete': '回复完成',
    'Task Completed': '任务已完成',
    'Teammate Idle': '队友空闲',
    'Session Error': '会话错误',
    'Respawn Blocked': '重生已阻止',
    'Task Complete': '任务完成',
    'Copied to clipboard': '已复制到剪贴板',
    'Nothing to copy': '没有可复制的内容',
    // A `#session=<id>` link whose session never appeared (app.js _armUrlSessionWait).
    'Session not found': '未找到会话',
    // A native host that would not open a window (app.js openInHostWindow); the
    // "dashboard" is a web tab.
    'Could not open a new window for this session': '无法在新窗口中打开此会话',
    'Could not open a new window for this preview': '无法在新窗口中打开此预览',
    'Could not open a new window for this dashboard': '无法在新窗口中打开此网页标签',
    // The Codeman desktop app's shim when the app would not open the window a
    // page asked for (packages/desktop/src/assets.rs).
    'Could not open a new window': '无法打开新窗口',
    // A subagent transcript or a detached preview whose window.open came back
    // null (panels-ui.js viewSubagentTranscript / detachFilePreview).
    'Could not open the transcript window: pop-up windows are blocked here': '无法打开对话记录窗口：此处已阻止弹出窗口',
    'Pop-up blocked: allow pop-ups for this site to detach previews':
      '弹出窗口已被阻止：请允许此网站的弹出窗口以分离预览',
    // A file preview tab whose link names no file, or whose session cannot be
    // read (app.js _initFilePreviewPage).
    'File preview': '文件预览',
    'This preview link is incomplete.': '此预览链接不完整。',
    'Cannot open this preview.': '无法打开此预览。',
    // Dictation whose session closed before the text was sent (voice-input.js).
    'That session has closed; dictation not sent': '该会话已关闭，语音输入未发送',
    // Terminal touch-selection bar (long-press to select). The bar is a sibling of
    // `.xterm`, not a descendant, so SKIP_SELECTOR does not cover it and these apply.
    Copy: '复制',
    Line: '整行',
    'Clear selection': '清除选择',
    'Failed to copy': '复制失败',
    'Checking…': '正在检查…',
    'Starting…': '正在启动…',
    'Starting update…': '正在开始更新…',
    'Queued…': '已排队…',
    'Preparing…': '正在准备…',
    'Stashing local changes…': '正在暂存本地更改…',
    'Fetching release…': '正在获取发行版…',
    'Checking out release…': '正在检出发行版…',
    'Installing dependencies…': '正在安装依赖…',
    'Building…': '正在构建…',
    'Restarting Codeman…': '正在重启 {name}…',
    'Try again': '重试',
    'Could not check for updates. Try again later.': '无法检查更新，请稍后重试。',
    'The previous version is still running.': '先前版本仍在运行。',

    // Remaining settings, wizard, case and management surfaces
    'Advanced Options': '高级选项',
    'Advanced container settings': '高级容器设置',
    Basics: '基本设置',
    Behavior: '行为',
    Alerts: '提醒',
    Limits: '限制',
    Paths: '路径',
    Notes: '备注',
    Context: '上下文',
    Duration: '持续时间',
    Iterations: '迭代次数',
    Elapsed: '已用时间',
    Launch: '启动',
    'Launch Command': '启动命令',
    'Background Agents': '后台智能体',
    'Background Tasks': '后台任务',
    Tasks: '任务',
    'Explore Tasks': '探索任务',
    'Implement Tasks': '实现任务',
    'Test Tasks': '测试任务',
    'Review Tasks': '审查任务',
    'Agent Type': '智能体类型',
    'Implementation Plan': '实施计划',
    Plan: '计划',
    'Plan:': '计划：',
    'Plan Usage Limits': '套餐使用限制',
    'Plan Wizard Agents': '计划向导智能体',
    'Fix Plan Menu': '修复计划菜单',
    'View Fix Plan': '查看修复计划',
    'Regenerate Plan': '重新生成计划',
    'Cancel plan generation': '取消生成计划',
    'Describe your task below. Claude will generate an implementation plan with testing steps.':
      '请在下方描述任务，Claude 将生成包含测试步骤的实施计划。',
    'What do you want to build?': '你想构建什么？',
    'A brief description...': '简要描述…',
    Describe: '描述',
    Enhanced: '增强',
    'Enhanced: parallel subagents + verification (slower but more thorough)':
      '增强：并行子智能体 + 验证（速度较慢，但更全面）',
    Standard: '标准',
    'Single-pass generation with Opus 4.5': '使用 Opus 4.5 单轮生成',
    'Initializing deep reasoning model': '正在初始化深度推理模型',
    'Starting Opus 4.5...': '正在启动 Opus 4.5…',
    'Auto-launch when plan completes': '计划完成后自动启动',
    'Auto-accept prompts': '自动接受提示',
    'Presses Enter for plan approvals and default question options': '对计划审批和默认问题选项自动按 Enter',
    'Auto-accepts, auto-clears, agent completions': '自动接受、自动清理和智能体完成提醒',
    'Or click Run to start': '或点击“运行”开始',
    'to edit your task, or': '以编辑任务，或',
    'to continue without a plan': '以不使用计划直接继续',

    // Ralph / respawn
    Respawn: '重生',
    'Respawn loop': '重生循环',
    'Enable Respawn': '启用重生',
    'Stop Respawn': '停止重生',
    'Auto-resume when usage limit resets': '使用限制重置后自动继续',
    // Prompt-cache keep-warm (Session Options → Respawn, App Settings → System → Automation, session-ui.js toasts).
    'Keep the cache warm while idle': '空闲时保持缓存预热',
    "Sends a one-line keep-alive just before the cache expires, so your next prompt still reads from cache. Runs only while idle, up to the limit in App Settings → System → Automation; switch on before launch to also stop Claude Code's own idle compaction.":
      '在缓存即将过期前发送一行保活消息，让您的下一条提示仍能从缓存读取。仅在空闲时运行，最长不超过“应用设置 → 系统 → 自动化”中的上限；在启动前开启还会关闭 Claude Code 自带的空闲压缩。',
    'Keep prompt caches warm': '保持提示缓存预热',
    "Default for Claude sessions that have not chosen on their Respawn tab (a session an agent started needs its own switch): shortly before an idle session's prompt cache would expire, send a one-line keep-alive turn so the next prompt still reads the conversation from cache instead of re-processing it.":
      '未在“重生”标签页中单独设置的 Claude 会话的默认值（由智能体启动的会话需单独开启）：在空闲会话的提示缓存即将过期前发送一行保活消息，让下一条提示仍从缓存读取对话，而不必重新处理。',
    'Keep warm for at most': '最长保持预热',
    'Hours after your last prompt in a session during which keep-alives are sent; past that the cache is left to expire. A keep-alive costs a small fraction of the re-write it prevents, so a few hours of them pay off, an overnight gap does not.':
      '会话中最后一条提示之后发送保活消息的小时数；超过之后任由缓存过期。一次保活的开销只是它所避免的重新写入的一小部分，因此几个小时的保活是值得的，整夜的空档则不值得。',
    hours: '小时',
    'Prompt-cache keep-warm enabled': '提示缓存预热已开启',
    'Prompt-cache keep-warm disabled': '提示缓存预热已关闭',
    'Auto-restart sessions when context fills up (usually not needed)': '上下文已满时自动重启会话（通常不需要）',
    'Auto-Compact': '自动压缩',
    'Auto-Clear': '自动清空',
    'Token Management': 'Token 管理',
    'Use 1M token context window': '使用 100 万 Token 上下文窗口',
    'Use 1M token context window for new sessions': '新会话使用 100 万 Token 上下文窗口',
    'Full context reset at threshold (use higher than compact)': '达到阈值时完全重置上下文（阈值应高于压缩阈值）',
    'Idle Threshold': '空闲阈值',
    'Max Iterations': '最大迭代次数',
    'Max Iterations:': '最大迭代次数：',
    'Max Todos': '最大待办数',
    'Todo Expiration': '待办过期时间',
    'Completion Phrase': '完成短语',
    'Completion Phrase:': '完成短语：',
    'Phrase Claude outputs when loop is complete (without <promise> tags)':
      '循环完成时 Claude 输出的短语（不含 <promise> 标签）',
    'Prompt to send when idle': '空闲时发送的提示词',
    'Prompt to send into the session': '发送到会话的提示词',
    'Prompt Source': '提示词来源',
    'Prompt File Path': '提示词文件路径',
    'Prompt file path': '提示词文件路径',
    'Prompt Preview': '提示词预览',
    'Load Preset': '加载预设',
    Presets: '预设',
    'Apply preset': '应用预设',
    'Save Preset': '保存预设',
    'Save Respawn Preset': '保存重生预设',
    'Save current config as preset': '将当前配置保存为预设',
    'Preset Name': '预设名称',
    'Description (optional)': '描述（可选）',
    'When to use this preset': '此预设的适用场景',
    'Start Loop': '启动循环',
    'Start Ralph Loop': '启动 Ralph 循环',
    'Enable Tracker': '启用跟踪器',
    'Ralph / Todo': 'Ralph / 待办',
    'Ralph / Todo Tracker': 'Ralph / 待办跟踪器',
    'Cycle Steps': '循环步骤',
    '1. Update Prompt': '1. 更新提示词',
    '2. Send /clear': '2. 发送 /clear',
    '3. Send /init': '3. 发送 /init',
    '4. Kickstart Prompt': '4. 启动提示词',
    'Sent only when /init completes but Claude stays idle · Auto-accept presses Enter for plan approvals and default options':
      '仅在 /init 完成后 Claude 仍空闲时发送；自动接受会对计划审批和默认选项按 Enter',
    'One autonomous work cycle: whenever Claude goes idle, Codeman sends the update prompt, optionally runs /clear + /init, and kickstarts the next round — repeating for the chosen duration. All settings below belong to this loop; configure them, then press Enable.':
      '一个自主工作循环：Claude 每次空闲时，{name}都会发送更新提示词，可选执行 /clear + /init，并启动下一轮，持续到设定时长。下方设置均属于此循环；配置后点击“启用”。',
    'If Claude pauses on a usage limit ("limit reached · resets 3pm"), Codeman waits for the reset time and automatically continues the work. Independent of the respawn loop below.':
      '如果 Claude 因使用限制暂停（“limit reached · resets 3pm”），{name}会等待限制重置并自动继续工作。此功能独立于下方的重生循环。',

    // Search, session and panel surfaces
    'Search sessions, events, files…': '搜索会话、事件和文件…',
    'Search across sessions': '跨会话搜索',
    'Filter by case': '按案例筛选',
    'Filter by date range': '按日期范围筛选',
    'Filter by session status': '按会话状态筛选',
    'Filter files...': '筛选文件…',
    'Filter loaded files · Enter to search workspace': '筛选已加载的文件 · 按 Enter 搜索工作区',
    'Loading folder...': '正在加载文件夹…',
    'Incomplete folder': '文件夹内容不完整',
    'Load more': '加载更多',
    'Retry loading': '重试加载',
    'No files in this folder': '此文件夹中没有文件',
    'Folder unavailable': '文件夹不可用',
    'Workspace changed; refresh files': '工作区已更改，请刷新文件列表',
    'No matches in loaded folders · Enter to search workspace': '已加载的文件夹中没有匹配项 · 按 Enter 搜索工作区',
    'Search incomplete; no matches in scanned files': '搜索未完成；已扫描的文件中没有匹配项',
    Worktree: '工作树',
    'Session folder': '会话文件夹',
    'Back to worktree': '返回工作树',
    'Not fully scanned': '未完全扫描',
    'Any status': '任意状态',
    'Any time': '任意时间',
    'Last hour': '最近一小时',
    'Last 7 Days': '最近 7 天',
    'Past 24h': '过去 24 小时',
    'Past 7 days': '过去 7 天',
    'Past 30 days': '过去 30 天',
    'Since last visit': '自上次访问以来',
    Since: '开始时间',
    Until: '结束时间',
    'Away digest range': '离开期间摘要范围',
    'Open the digest to load recent activity': '打开摘要以加载最近活动',
    'Refresh away digest': '刷新离开期间摘要',
    'Refresh summary': '刷新摘要',
    'Select a session to view files': '选择会话以查看文件',
    'Select a session to view summary': '选择会话以查看摘要',
    'Select an agent to view details': '选择智能体以查看详情',
    'Select a run to view its agents': '选择一次运行以查看其智能体',
    'Source type filter': '来源类型筛选',
    'Copy content': '复制内容',
    'Edit file': '编辑文件',
    'Back (Alt+←)': '后退 (Alt+←)',
    'Forward (Alt+→)': '前进 (Alt+→)',
    'Back to the previous file': '返回上一个文件',
    'Forward to the next file': '前进到下一个文件',
    Expand: '展开',
    'Drag to resize': '拖动以调整大小',
    'Rendered markdown': '渲染 Markdown',
    'Line numbers': '行号',
    'Wrap lines': '自动换行',
    Outline: '大纲',
    'Document outline': '文档大纲',
    'Only the first 1000 headings are listed.': '仅列出前 1000 个标题。',
    'Reading view': '阅读视图',
    'Unsaved changes': '未保存的更改',
    Saved: '已保存',
    'Loading spreadsheet…': '正在加载电子表格…',
    'This workbook is too large to preview (10 MB limit).': '此工作簿太大，无法预览（上限 10 MB）。',
    'This workbook has no visible worksheets.': '此工作簿没有可见的工作表。',
    'This worksheet is empty.': '此工作表为空。',
    'Some workbook features are not shown': '部分工作簿功能未显示',
    'Spreadsheet preview timed out.': '电子表格预览超时。',
    'Spreadsheet preview failed': '电子表格预览失败',
    'Spreadsheet parser failed.': '电子表格解析器出错。',
    'Spreadsheet parser failed to start': '电子表格解析器启动失败',
    'Spreadsheet parser message failed.': '电子表格解析器消息出错。',
    'Spreadsheet parser message failed': '电子表格解析器消息出错',
    'Spreadsheet preview is unavailable.': '电子表格预览不可用。',
    'Spreadsheet preview must use a same-origin URL': '电子表格预览必须使用同源 URL',
    // Worker refusals, one sentence per error code (spreadsheet-preview.js
    // WORKER_ERROR_TEXT), and the notice bar's items (renderWarnings). The
    // counted ones are patterns in translateDynamic below.
    'This workbook is password-protected or in the old .xls format, so it cannot be previewed.':
      '此工作簿受密码保护或为旧版 .xls 格式，无法预览。',
    'This workbook uses ZIP64, which the preview does not support.': '此工作簿使用 ZIP64 格式，预览不支持该格式。',
    'This workbook is too large or complex to preview.': '此工作簿过大或过于复杂，无法预览。',
    'This workbook could not be read. The file may be damaged or not a valid .xlsx file.':
      '无法读取此工作簿。文件可能已损坏，或不是有效的 .xlsx 文件。',
    // The features the preview leaves out (spreadsheet-preview.js warningText).
    // Scoped keys on purpose: a bare 'charts' or 'macros' key would also
    // translate a folder or case of that name (a Helm chart's charts/, a dbt
    // project's macros/) in the Files panel and the case picker.
    'Spreadsheet feature: charts': '图表',
    'Spreadsheet feature: drawings': '绘图',
    'Spreadsheet feature: pivot tables': '数据透视表',
    'Spreadsheet feature: external links': '外部链接',
    'Spreadsheet feature: macros': '宏',
    'Formula has no cached result': '公式没有缓存的计算结果',
    'Unsupported cell value': '不支持的单元格值',
    'Unsupported number format': '不支持的数字格式',
    'Export as JSON': '导出为 JSON',
    'Export as Markdown': '导出为 Markdown',
    'Mark all read': '全部标为已读',
    'Clear search': '清除搜索',
    'Clear all tracked subagents': '清除所有已跟踪的子智能体',
    'Kill All Sessions': '终止所有会话',
    'Kill all sessions and their tmux processes': '终止所有会话及其 tmux 进程',
    'Kill All Claude + Tmux': '终止全部 Claude + Tmux',
    'Kill Tmux & Claude Code': '终止 Tmux 与 Claude Code',
    'Terminate everything completely': '彻底终止所有内容',
    'Tmux Sessions': 'Tmux 会话',
    'Tmux sessions keep running in background': 'Tmux 会话继续在后台运行',
    'Refresh tmux sessions': '刷新 Tmux 会话',
    'Restore Terminal Size': '恢复终端大小',
    'Clear Terminal': '清空终端',
    'Stop current run': '停止当前运行',
    'Stop respawn': '停止重生',
    'Stop (Ctrl+C)': '停止（Ctrl+C）',

    // Case, remote and Docker details
    Case: '案例',
    'Case:': '案例：',
    'Case settings': '案例设置',
    'Create New': '新建',
    'Auto (directory name)': '自动（目录名）',
    'Custom name shown in the tab (right-click tab to rename inline)':
      '标签页中显示的自定义名称（右键标签可直接重命名）',
    'Name to identify this case in Codeman': '用于在{name}中标识此案例的名称',
    'Name to identify this remote case in Codeman': '用于在{name}中标识此远程案例的名称',
    'Absolute path on the remote host. Codeman will not create or delete it.':
      '远程主机上的绝对路径；{name}不会创建或删除该目录。',
    'Absolute path to an existing project folder, e.g. /home/you/my-project':
      '现有项目文件夹的绝对路径，例如 /home/you/my-project',
    'Letters, numbers, hyphens, underscores only. Created in ~/codeman-cases/':
      '仅允许字母、数字、连字符和下划线；将在 ~/codeman-cases/ 中创建。',
    'Letters, numbers, hyphens, underscores only. Created inside the parent folder below.':
      '仅允许字母、数字、连字符和下划线；将在下方的父文件夹中创建。',
    'A fresh workspace under ~/codeman-cases, scaffolded with its own CLAUDE.md.':
      '在 ~/codeman-cases 下新建工作区，并生成独立的 CLAUDE.md。',
    'A fresh workspace in a folder you choose, scaffolded with its own CLAUDE.md.':
      '在你选择的文件夹中新建工作区，并生成独立的 CLAUDE.md。',
    'Create in a custom folder': '在自定义文件夹中创建',
    '📁 Create in a custom folder': '📁 在自定义文件夹中创建',
    'By default a new case is created under ~/codeman-cases. Choose another folder and the case is created there instead; it is listed like any other case.':
      '新案例默认创建在 ~/codeman-cases 下。选择其他文件夹后，案例会改为创建在那里，并像其他案例一样列出。',
    'Parent Folder': '父文件夹',
    'Pick the folder the new case folder should be created inside.': '选择要在其中创建新案例文件夹的文件夹。',
    'Choose the folder to create the case in': '选择要在其中创建案例的文件夹',
    'Not available for a Docker case': 'Docker 案例不可用',
    'Not available with a custom folder': '使用自定义文件夹时不可用',
    'Browse…': '浏览…',
    'Docker exports': 'Docker 导出',
    'No exports yet. Export a docker case from its tab.': '暂无导出；请从 Docker 案例标签页导出。',
    'Runs inside an isolated container. Multiple sessions can share the same container.':
      '在隔离容器内运行；多个会话可以共享同一容器。',
    'Runs this case in a hardened, isolated container. The base image is built automatically on first use. Docker/Podman must be installed.':
      '在加固的隔离容器中运行此案例。首次使用时会自动构建基础镜像；必须安装 Docker/Podman。',
    'Run in an isolated Docker container': '在隔离的 Docker 容器中运行',
    'Attach to an existing container': '接入已在运行的容器',
    'On: Codeman only runs docker exec into a container you already built and run — it never creates, starts, stops or removes it. The CLIs must already be installed and logged in inside it.':
      '开启后，{name}只会 docker exec 进入你自己构建并运行的容器，绝不创建、启动、停止或删除它；容器内必须已安装并登录好相应 CLI。',
    'Container Name': '容器名称',
    'Pick from the running containers or type a name.': '从正在运行的容器中选择，或直接输入名称。',
    'Check container': '检查容器',
    'Container Workdir': '容器内工作目录',
    'A path that already exists inside the container. Adoption mounts nothing, so this need not match the host workspace path.':
      '容器内已存在的路径。接入不挂载任何目录，因此它不必与主机工作区路径相同。',
    'Already have a container running?': '已经有正在运行的容器？',
    'Attach to it instead': '改为接入该容器',
    'Codeman only runs docker exec into it and never touches its lifecycle.':
      '{name}只会 docker exec 进入它，绝不触碰其生命周期。',
    'Absolute HOST directory, bind-mounted into the container. Codeman scaffolds CLAUDE.md + hooks into it.':
      '绑定挂载到容器中的主机绝对目录；{name}会在其中生成 CLAUDE.md 和 hooks。',
    'A reusable docker host profile. Reuse the same ID across cases to share settings.':
      '可复用的 Docker 主机配置；多个案例使用同一 ID 可共享设置。',
    'Mount host credentials (~/.claude etc.)': '挂载主机凭据（~/.claude 等）',
    'On: your existing login just works (creds stay on the host, never in exports). Off: sealed sandbox, log in inside the container.':
      '开启：直接使用现有登录（凭据保留在主机且不会进入导出）；关闭：使用密封沙箱，需要在容器内登录。',
    'Disk is elastic: storage grows automatically as data flows in (no fixed cap).':
      '磁盘为弹性容量：会随数据自动增长（无固定上限）。',
    'Needs the NVIDIA container toolkit on the host.': '主机需要安装 NVIDIA Container Toolkit。',
    'GPU — 8 GB RAM, 4 CPU, all GPUs': 'GPU — 8 GB 内存、4 CPU、全部 GPU',
    'Large — 8 GB RAM, 4 CPU': '大型 — 8 GB 内存、4 CPU',
    'Medium — 4 GB RAM, 2 CPU (default)': '中型 — 4 GB 内存、2 CPU（默认）',
    'Small — 2 GB RAM, 1 CPU': '小型 — 2 GB 内存、1 CPU',
    'bridge (internet on, default)': '桥接（可联网，默认）',
    'bridge (internet on)': '桥接（可联网）',
    'none (fully isolated, no network)': '无（完全隔离，不联网）',
    'none (fully isolated)': '无（完全隔离）',
    'Resume last conversation on relaunch': '重新启动时继续最近一次对话',
    'Extra -o Options': '附加 -o 选项',
    'SOCKS Proxy': 'SOCKS 代理',
    'Host ID': '主机 ID',
    'Optional. Leave blank for the default port 22.': '可选；留空使用默认端口 22。',
    'Optional. Path to a private key on this machine (passed to ssh -i). Never the key contents.':
      '可选；本机私钥文件路径（传给 ssh -i），请勿填写密钥内容。',
    'Optional. [user@]host[:port] for ssh -J (jump/bastion host).':
      '可选；ssh -J 使用的 [user@]host[:port]（跳板机）。',
    'Optional. One KEY=VALUE per line; each becomes an ssh -o option.':
      '可选；每行一个 KEY=VALUE，每项都会成为 ssh -o 选项。',

    // Settings descriptions and remaining common controls
    'Use the GPU-accelerated WebGL terminal renderer (desktop only). Turn off to force the DOM renderer if you hit GPU glitches. Codeman also auto-falls-back to the DOM renderer after repeated GPU stalls.':
      '使用 GPU 加速的 WebGL 终端渲染器（仅桌面端）。如遇 GPU 显示问题，可关闭以强制使用 DOM 渲染器；多次 GPU 卡顿后{name}也会自动回退。',
    'Show A-/A+ font size buttons in header': '在顶部栏显示 A-/A+ 字体大小按钮',
    'Show Claude plan usage limits (5-hour & weekly) in the header. Applies to newly created sessions.':
      '在顶部栏显示 Claude 套餐使用限制（5 小时和每周）；适用于新建会话。',
    'Show ultracode / Workflow runs as a master-detail tab (tasks on the left, agents with tokens + tool calls on the right)':
      '以主从标签页显示 Ultracode / Workflow 运行（左侧任务，右侧智能体 Token 与工具调用）',
    'Pop a floating window for each active ultracode / Workflow run, connected by a line to its session tab (additional to the Ultracode Agents panel)':
      '为每个活动的 Ultracode / Workflow 运行弹出浮动窗口，并用连线连接到其会话标签页',
    'Shows typed characters instantly via overlay while forwarding keystrokes to the server in the background. Enables Tab completion, preserves input across tab switches, and protects against session crashes. Recommended for mobile and high-latency connections.':
      '通过覆盖层即时显示输入，同时在后台把按键转发到服务器。支持 Tab 补全、切换标签时保留输入并防止会话崩溃丢字；推荐移动端和高延迟连接使用。',
    "Show a dedicated input field below the terminal for CJK (Chinese/Japanese/Korean) IME composition. Recommended for mobile devices with Chinese input methods where xterm's native input handling may drop characters.":
      '在终端下方显示中日韩输入法专用文本框。推荐在可能因 xterm 原生输入而丢字的移动端中文输入法中使用。',
    'Show additional buttons (Tab, Shift+Tab, Ctrl+O, Esc, Alt+Enter, left/right arrows) in the mobile keyboard accessory bar.':
      '在移动端键盘工具栏显示附加按键（Tab、Shift+Tab、Ctrl+O、Esc、Alt+Enter、左右方向键）。',
    'Scroll local history (when mouse passthrough is active)': '滚动本地历史（鼠标直通启用时）',
    'Plain wheel/trackpad pages the terminal scrollback': '使用普通滚轮/触控板翻阅终端历史',
    'Camera hand-tracking overlay (applied on reload)': '摄像头手势跟踪覆盖层（重新加载后生效）',
    'Enable the camera hand-tracking gesture overlay (applied on reload). The instance must run with CODEMAN_GESTURE=1.':
      '启用摄像头手势跟踪覆盖层（重新加载后生效）；实例必须以 CODEMAN_GESTURE=1 运行。',
    'How Claude CLI is started in screen sessions. Auto Mode runs without routine prompts behind a background safety classifier (needs Claude Code 2.1.207+ and Opus 4.6+/Sonnet 4.6+/Fable 5)':
      '设置 Claude CLI 在会话中的启动方式。自动模式由后台安全分类器保护，无需常规确认（需要 Claude Code 2.1.207+ 和 Opus 4.6+/Sonnet 4.6+/Fable 5）。',
    'Auto-enable for new sessions (otherwise auto-enables on Ralph pattern detection)':
      '为新会话自动启用（否则检测到 Ralph 模式时自动启用）',
    'Enable experimental Agent Teams for all new Claude sessions (disabled by default)':
      '为所有新 Claude 会话启用实验性智能体团队（默认关闭）',
    'Automatically re-establish remote (SSH) sessions when the connection drops, reattaching to the durable remote tmux session (on by default; bounded backoff)':
      '连接断开时自动重建远程 SSH 会话，并重新附加到持久化远程 tmux 会话（默认开启，有限退避）',
    'Default effort for new Claude sessions — soft default, switchable anytime in-session via /effort (e.g. /effort ultracode)':
      '新 Claude 会话的默认思考强度；这是软默认值，可随时在会话中通过 /effort 切换。',
    'Lower priority of Claude sessions (reduces system impact, only affects new sessions)':
      '降低 Claude 会话的进程优先级（减少系统影响，仅影响新会话）',
    'Process priority (-20 to 19, higher = lower priority, default: 10)':
      '进程优先级（-20 到 19；数值越大优先级越低；默认 10）',
    'Start new Codex sessions with --dangerously-bypass-approvals-and-sandbox':
      '使用 --dangerously-bypass-approvals-and-sandbox 启动新的 Codex 会话',
    'Model used for execution tasks. Optimizer suggestions are advisory only.':
      '执行任务使用的模型；优化器建议仅供参考。',
    "Show what the optimizer recommends (doesn't override your choice)": '显示优化器建议（不会覆盖你的选择）',
    'Optionally set specific models for each task type. Leave as "Use Default" to use your default model.':
      '可为每种任务类型指定模型；保留“使用默认值”即可使用默认模型。',
    'Request browser notification permission': '请求浏览器通知权限',
    'Show OS-level notifications when tab is hidden': '标签页隐藏时显示系统级通知',
    'OS-level push notifications — works even when tab is closed': '系统级推送通知，即使标签页关闭也可接收',
    'Play a short beep for critical events': '严重事件发生时播放短提示音',
    'Completions, budget warnings, stuck sessions': '完成提醒、预算警告和会话卡住提醒',
    'Errors, crashes, agent failures': '错误、崩溃和智能体失败',
    'Notify when a session is idle longer than this': '会话空闲超过此时长时通知',
    'Stored locally only, never sent to server. Get a key at': '仅存储在本机，绝不会发送到服务器。可在此获取密钥：',
    'Comma-separated terms to boost recognition accuracy': '以逗号分隔可提高识别准确率的术语',
    'Start voice input': '开始语音输入',
    'Voice input': '语音输入',
    'Voice input (Ctrl+Shift+V)': '语音输入（Ctrl+Shift+V）',
    'Insert Newline': '插入换行',
    'Close Panels': '关闭面板',
    'File Viewer Back / Forward': '文件查看器后退 / 前进',
    'Previous / Next Session': '上一个 / 下一个会话',
    'Next Session': '下一个会话',
    'Previous Session': '上一个会话',
    'Next Session (alternate)': '下一个会话（备用）',
    'Switch to Tab N': '切换到第 N 个标签页',
    'Move Active Tab Left': '向左移动当前标签页',
    'Move Active Tab Right': '向右移动当前标签页',
    'Focus First Tab': '聚焦第一个标签页',
    'Focus Last Tab': '聚焦最后一个标签页',
    'Focus Next Tab': '聚焦下一个标签页',
    'Focus Previous Tab': '聚焦上一个标签页',
    'Activate Focused Tab': '激活聚焦的标签页',
    'Remove Tab': '移除标签页',
    'Remove All Tabs': '移除所有标签页',
    'Use arrows to reorder. Changes are saved automatically.': '使用方向键重新排序；更改会自动保存。',
    // Sessions opened outside Codeman (foreign-sessions.js, the close dialog and Session Options).
    'Opened outside Codeman': '在 Codeman 之外打开',
    'Also scan containers and remote hosts (slower)': '同时扫描容器和远程主机（较慢）',
    'Scan containers and remote hosts again': '重新扫描容器和远程主机',
    '⟳ all': '⟳ 全部',
    '⟳ local': '⟳ 本机',
    'Scanning…': '扫描中…',
    Rescan: '重新扫描',
    'Opening…': '正在打开…',
    'Go to tab': '转到标签页',
    'this machine': '本机',
    container: '容器',
    remote: '远程',
    'No sessions found outside Codeman.': '未发现在 Codeman 之外打开的会话。',
    'Could not reach the server.': '无法连接服务器。',
    'Could not open that session. Refreshing the list.': '无法打开该会话，正在刷新列表。',
    'Close Tab': '关闭标签页',
    'Detaches only. The tmux session keeps running for whoever started it.':
      '仅断开连接。该 tmux 会话会继续运行，供其启动者使用。',
    'Where the tmux session was when it was opened here. It was started outside Codeman and keeps running if this tab closes.':
      '该 tmux 会话在此处打开时所在的位置。它是在 Codeman 之外启动的，关闭此标签页后仍会继续运行。',
    'Git status is not available for a tmux session opened outside Codeman.':
      '在 Codeman 之外打开的 tmux 会话无法使用 Git 状态。',
    // Run a model on this Mac (local-model-ui.js: the welcome button, the chooser window and its
    // App Settings group). The first block is the page's and the module's own text; sizes and
    // names fill the {placeholder} slots.
    'Model on this Mac': '此 Mac 上的模型',
    'Run a coding model on the Mac that Codeman runs on. No account and no API key.':
      '在运行 {name} 的这台 Mac 上运行编程模型。无需账号，也无需 API 密钥。',
    'Run a model on this Mac': '在此 Mac 上运行模型',
    'Run a local model': '运行本地模型',
    'Local model': '本地模型',
    'The Mac that Codeman runs on, which is not always the device you are reading on.':
      '指运行 {name} 的那台 Mac，不一定是你正在使用的这台设备。',
    '{chip}, {memory} GB memory, {free} GB free': '{chip}，内存 {memory} GB，可用磁盘空间 {free} GB',
    '{chip}, {memory} GB memory': '{chip}，内存 {memory} GB',
    '{memory} GB memory, {free} GB free': '内存 {memory} GB，可用磁盘空间 {free} GB',
    '{memory} GB memory': '内存 {memory} GB',
    // The App Settings row: where the install stands, in a few words.
    'No model installed': '尚未安装模型',
    'Installing {model}': '正在安装 {model}',
    'The install of {model} is paused': '{model} 的安装已暂停',
    'The install of {model} stopped': '{model} 的安装已中止',
    // A switch to a model that is on this Mac already: nothing is downloaded.
    'Switching to {model}': '正在切换到 {model}',
    'The switch to {model} is paused': '切换到 {model} 的操作已暂停',
    'The switch to {model} stopped': '切换到 {model} 的操作已中止',
    'The switch waits until you continue.': '切换会等你点击继续后再进行。',
    'You can close this window. The switch continues while Codeman is running.':
      '可以关闭此窗口。只要 {name} 在运行，切换就会继续。',
    // The models on this Mac: the list of the installed screen, its states and its two actions.
    'Models on this Mac': '此 Mac 上的模型',
    'On disk': '占用磁盘',
    '{context} tokens': '{context} 个令牌',
    'In use': '使用中',
    Ready: '就绪',
    Changed: '已变化',
    Missing: '已缺失',
    'Not checked': '未检查',
    'On this Mac': '已在此 Mac 上',
    Use: '使用',
    'Use {model}': '使用 {model}',
    'Use this model': '使用此模型',
    'Delete {model}': '删除 {model}',
    'Delete {model} from this Mac?': '要从此 Mac 删除 {model} 吗？',
    'This frees {size} GB.': '这会释放 {size} GB。',
    'Downloaded models use {size} GB on this Mac.': '已下载的模型在此 Mac 上占用 {size} GB。',
    'Press Start to delete a single model.': '点击“启动”后才能删除单个模型。',
    'Add a model': '添加模型',
    'Delete the downloaded models from this Mac?': '要从此 Mac 删除已下载的模型吗？',
    'Models from an earlier install still use {size} GB on this Mac.':
      '之前安装留下的模型仍在此 Mac 上占用 {size} GB。',
    'Delete them': '删除它们',
    '{model} is running': '{model} 正在运行',
    '{model} is installed and stopped': '{model} 已安装，当前已停止',
    'Checking this Mac': '正在检查此 Mac',
    // The chooser: the memory bar, the list, the coding agent.
    'About {need} of {budget} GB of memory': '约需 {need} GB 内存，共 {budget} GB 可用',
    estimated: '估算',
    'The selected model needs {share}% of the memory this Mac can give a model':
      '所选模型需要此 Mac 可分配给模型的内存的 {share}%',
    'The model': '模型',
    'Context, {context} tokens': '上下文，{context} 个 Token',
    'Brief peaks': '短时峰值',
    'Stays free': '剩余可用',
    'Good fit': '宽裕',
    'Tight fit': '偏紧',
    'Models that fit this Mac': '此 Mac 装得下的模型',
    Speed: '速度',
    Download: '下载',
    'speed not known': '速度未知',
    '{speed} tokens/s': '{speed} Token/秒',
    'about {speed} tokens/s': '约 {speed} Token/秒',
    'Runs with': '搭配',
    'Not on this Mac yet. Codeman installs it for you.': '此 Mac 上尚未安装，{name} 会为你一并安装。',
    'The first answer can take minutes.': '第一次回答可能需要几分钟。',
    'No account and no API key. The model runs only on this Mac.': '无需账号，也无需 API 密钥。模型只在此 Mac 上运行。',
    'Install on this Mac': '安装到此 Mac',
    // The confirm screen: the download as a table, where it goes.
    'What will be downloaded': '将下载的内容',
    'At {context} tokens of context, with {cli}': '上下文 {context} 个 Token，搭配 {cli}',
    'Ollama {version}': 'Ollama {version}',
    'The program that runs the model': '用于运行模型的程序',
    Total: '合计',
    'Not on this Mac yet. Its own installer fetches it with this command:':
      '此 Mac 上尚未安装。它自带的安装程序会用以下命令获取它：',
    'Not on this Mac yet. Its own installer fetches it.': '此 Mac 上尚未安装。它自带的安装程序会获取它。',
    'Goes into': '存放位置：',
    'No administrator password.': '无需管理员密码。',
    'Download and install': '下载并安装',
    // Progress, and the same picture paused.
    '{done} of {total} GB': '已下载 {done} GB，共 {total} GB',
    '{speed} MB per second, {left}': '每秒 {speed} MB，{left}',
    '{speed} MB per second': '每秒 {speed} MB',
    'less than a minute left': '剩余不到 1 分钟',
    'about 1 minute left': '剩余约 1 分钟',
    'about {minutes} minutes left': '剩余约 {minutes} 分钟',
    'about 1 hour left': '剩余约 1 小时',
    'about {hours} hours left': '剩余约 {hours} 小时',
    'Getting the runtime': '获取运行时',
    'Downloading the model': '下载模型',
    'Loading and checking': '加载并检查',
    'Installing {cli}': '安装 {cli}',
    Connecting: '正在连接',
    'Download of the model': '模型下载进度',
    '0 of {total} GB': '已下载 0 GB，共 {total} GB',
    'You can close this window. The download continues while Codeman is running.':
      '你可以关闭此窗口。只要 {name} 在运行，下载就会继续。',
    'You can close this window. The install continues while Codeman is running.':
      '你可以关闭此窗口。只要 {name} 在运行，安装就会继续。',
    'The download waits until you continue.': '下载会等你点击继续后再进行。',
    'The install waits until you continue.': '安装会等你点击继续后再进行。',
    Continue: '继续',
    'Choose another model': '选择其他模型',
    // After an error: the one action that helps.
    'Use another port': '改用其他端口',
    'Try {model}': '试试 {model}',
    Start: '启动',
    'The server did not accept that.': '服务器未接受该请求。',
    // Installed, and the Remove question.
    '{model} is ready on this Mac.': '{model} 已在此 Mac 上准备就绪。',
    '{model} is installed on this Mac.': '{model} 已安装在此 Mac 上。',
    'Runs with {cli}.': '搭配 {cli} 运行。',
    'Context {context} tokens.': '上下文 {context} 个 Token。',
    'Takes {memory} GB of memory now, and up to about {peak} GB at its peak, with all of the context in use.':
      '目前占用 {memory} GB 内存；上下文全部用满时，峰值约为 {peak} GB。',
    'Takes {memory} GB of memory now.': '目前占用 {memory} GB 内存。',
    'All of it is on the GPU.': '全部位于 GPU 上。',
    'Start a session': '开始会话',
    // The coding agents of an installed model: one chip each, and the line under the selected one.
    'Start a session with': '开始会话时使用',
    Installing: '正在安装',
    'Not installed': '未安装',
    'Needs setup': '需要设置',
    'Install {cli}': '安装 {cli}',
    'Installing {cli}. You can start a session with another agent meanwhile.':
      '正在安装 {cli}。在此期间，你可以用其他智能体开始会话。',
    '{cli} is not on this Mac yet. Codeman installs it with this command:':
      '此 Mac 上尚未安装 {cli}。{name} 会用下面这条命令安装它：',
    '{cli} needs a setup of its own. Set it up from the Run menu, then start a session with it here.':
      '{cli} 需要单独设置。请先在"运行"菜单中完成设置，然后就可以在这里用它开始会话。',
    'Remove the local model from this Mac?': '要从此 Mac 移除本地模型吗？',
    'Also delete the downloaded model': '同时删除已下载的模型',
    'The coding agent stays installed.': '编程智能体会保留，不会被卸载。',
    // The sentences and labels the SERVER picks (LOCAL_MODEL_LABELS in src/types/local-model.ts), keyed
    // by their exact English text: changing a text there means changing its key here.
    'Best fit for this Mac': '最适合此 Mac 的选择',
    'Recommended for this Mac': '为此 Mac 推荐',
    'This Mac can run a small model. It handles small edits and questions. It does not replace a cloud model.':
      '此 Mac 可以运行小型模型。它能处理小幅修改和问答，但不能替代云端模型。',
    'Codeman has not run this on a Mac like this yet.': '{name} 尚未在同类 Mac 上运行过它。',
    'The best fit is a small model. It handles small edits and questions. It does not replace a cloud model.':
      '最适合的是一个小型模型。它能处理小幅修改和问答，但不能替代云端模型。',
    '{model} fits the memory of this Mac too, but its download needs about {missing} GB more free disk space.':
      '{model} 也能装入此 Mac 的内存，但下载它还需要再腾出约 {missing} GB 的可用磁盘空间。',
    Good: '良好',
    Tight: '偏紧',
    Slow: '较慢',
    'Speed unknown': '速度未知',
    'Codeman recommends a local model only on a Mac with Apple silicon.':
      '{name} 仅在搭载 Apple 芯片的 Mac 上推荐本地模型。',
    'Local coding models need Apple silicon, and this Mac has an Intel processor.':
      '本地编程模型需要 Apple 芯片，而此 Mac 使用的是 Intel 处理器。',
    'With {memory} GB of memory, this Mac cannot run a model that can drive a coding agent.':
      '此 Mac 只有 {memory} GB 内存，无法运行能够驱动编程智能体的模型。',
    'This Mac can give a model about {budget} GB of memory, and the smallest model a coding agent can work with needs about {need} GB.':
      '此 Mac 可分配给模型的内存约为 {budget} GB，而编程智能体能够使用的最小模型约需 {need} GB。',
    'Codeman could not read how much memory this Mac has, so it recommends no model here.':
      '{name} 无法读取此 Mac 的内存大小，因此在此不推荐任何模型。',
    'Free up about {missing} GB of disk space to install the smallest model that fits this Mac.':
      '请腾出约 {missing} GB 磁盘空间，以便安装适合此 Mac 的最小模型。',
    'Local models need macOS {minimum} or newer, and this Mac runs macOS {version}.':
      '本地模型需要 macOS {minimum} 或更高版本，而此 Mac 运行的是 macOS {version}。',
    'No coding agent that Codeman can connect to a local model is available on this Mac.':
      '此 Mac 上没有 {name} 可以连接到本地模型的编程智能体。',
    // The tag of a model row (LOCAL_MODEL_TAG_LABELS in src/types/local-model.ts). Tight and Slow are
    // the entries above.
    'Tested on a Mac like this': '已在同类 Mac 上测试',
    'Best fit': '最适合',
    'Best fit, tight': '最适合，内存偏紧',
    'Small model': '小型模型',
    // The sentences of the install (LOCAL_MODEL_INSTALL_LABELS in src/types/local-model-install.ts):
    // why a job stopped, why a request was refused, and the one sentence about the developer tools.
    'The download of the runtime stopped and could not be continued. Check the network connection, then try again.':
      '运行时的下载已中断，且无法继续。请检查网络连接，然后重试。',
    'The runtime download was damaged and has been deleted. Try again.': '下载的运行时已损坏，已被删除。请重试。',
    'The runtime could not be unpacked on this Mac.': '无法在此 Mac 上解压运行时。',
    'The runtime did not start on this Mac.': '运行时未能在此 Mac 上启动。',
    'The runtime keeps stopping, so Codeman no longer restarts it.': '运行时反复停止，因此 {name} 不再重新启动它。',
    'The model on this Mac is not running. Start it first.': '此 Mac 上的模型没有在运行。请先启动它。',
    'Port {port} is in use by another program.': '端口 {port} 已被其他程序占用。',
    'The disk is full. Free up space, then try again.': '磁盘已满。请腾出空间，然后重试。',
    'The download keeps stopping. The network may be damaging data. Try again or use another network.':
      '下载反复中断。网络可能正在损坏数据。请重试，或换一个网络。',
    '{model} is no longer offered under this name. Update Codeman or pick another model.':
      '{model} 已不再以此名称提供。请更新 {name}，或选择其他模型。',
    '{model} does not fit in the memory of this Mac after all.': '{model} 终究装不进此 Mac 的内存。',
    '{model} loaded with a context of {actual} tokens instead of {wanted}.':
      '{model} 加载时的上下文为 {actual} 个 Token，而不是 {wanted} 个。',
    '{model} did not load on this Mac.': '{model} 未能在此 Mac 上加载。',
    '{model} loaded but did not call a tool, so a coding agent cannot work with it.':
      '{model} 已加载，但没有调用工具，因此编程智能体无法使用它。',
    'The check of {model} did not finish.': '对 {model} 的检查没有完成。',
    '{cli} could not be installed.': '无法安装 {cli}。',
    'A saved model connection named {id} already exists and was not created here. Rename or delete it in App Settings, then try again.':
      '已存在名为 {id} 的已保存模型连接，而它不是在这里创建的。请在“应用设置”中重命名或删除它，然后重试。',
    'Codeman could not save the connection to the model.': '{name} 无法保存与模型的连接。',
    'The model on this Mac changed since it was installed. Remove it and install it again.':
      '此 Mac 上的模型在安装后发生了变化。请移除后重新安装。',
    'The model on this Mac is being changed and is not ready. Finish or undo that in the local model window first.':
      '此 Mac 上的模型正在更换，尚未就绪。请先在本地模型窗口中完成或撤销这一操作。',
    'The install stopped on an unexpected error.': '安装因意外错误而中止。',
    'An install is already running.': '已有一个安装正在进行。',
    'This model is already in use on this Mac.': '此 Mac 已在使用这个模型。',
    '{model} is the model in use. Switch to another model first, or remove the local model.':
      '{model} 是正在使用的模型。请先切换到其他模型，或移除本地模型。',
    'The download is {size} GB now. Check the sizes and confirm again.':
      '现在的下载大小为 {size} GB。请核对大小后再次确认。',
    'Sessions are still using this model: {sessions}. Close them first.':
      '仍有会话在使用此模型：{sessions}。请先关闭它们。',
    'That is not possible in the current state.': '当前状态下无法执行此操作。',
    'This model at this context is not offered for this Mac right now.':
      '目前不为此 Mac 提供这一上下文大小下的该模型。',
    'This coding agent is not offered for this model.': '该模型不提供这个编程智能体。',
    '{cli} is not installed and cannot be installed from here.': '{cli} 尚未安装，也无法从这里安装。',
    'Only {model} is in use on this Mac. Switch models in the local model window first.':
      '此 Mac 目前只使用 {model}。请先在本地模型窗口中切换模型。',
    'This model is not one of the checked models on this Mac.': '该模型不在此 Mac 上已检查的模型之列。',
    'This model is not on this Mac.': '此 Mac 上没有这个模型。',
    '{cli} is not installed on this Mac. Install a coding agent in the local model window first.':
      '此 Mac 上没有安装 {cli}。请先在本地模型窗口中安装一个编程智能体。',
    '{model} could not be deleted from this Mac.': '无法从此 Mac 删除 {model}。',
    // What the endpoint routes answer for the record of the model on this Mac (shown as a toast).
    'This endpoint belongs to the model Codeman runs on this Mac. Change or remove it in the local model window.':
      '此端点属于 {name} 在此 Mac 上运行的模型。请在本地模型窗口中更改或移除它。',
    'This endpoint id is reserved for the model Codeman runs on this Mac. Pick another id.':
      '此端点标识已保留给 {name} 在此 Mac 上运行的模型。请换一个标识。',
    'Coding agents use git and Python. This Mac has no developer tools yet, so macOS will offer to install them the first time an agent needs one.':
      '编程智能体会用到 git 和 Python。此 Mac 尚未安装开发者工具，因此在智能体首次需要时，macOS 会提示安装。',
  });

  const ZH_CN_LOWER = new Map(Object.entries(ZH_CN).map(([key, value]) => [key.toLocaleLowerCase('en'), value]));

  const textState = new WeakMap();
  const attributeState = new WeakMap();
  let language = normalizeLanguage(global.__codemanLanguage);
  let displayName = DEFAULT_NAME;
  let observer = null;
  let applying = false;

  function normalizeLanguage(value) {
    return SUPPORTED_LANGUAGES.has(value) ? value : 'en';
  }

  function normalizeDisplayName(value) {
    if (typeof value !== 'string') return DEFAULT_NAME;
    const normalized = value
      .normalize('NFC')
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim();
    return normalized ? Array.from(normalized).slice(0, 40).join('') : DEFAULT_NAME;
  }

  function interpolate(value, variables) {
    return value.replace(/\{([a-zA-Z][\w]*)\}/g, (_match, key) => String(variables[key] ?? ''));
  }

  // The six-state words of a tile header's tooltip (tile-grid.js _paintTileHandle).
  const TILE_STATE_ZH = {
    'needs you': '需要你',
    error: '错误',
    waiting: '等待中',
    working: '工作中',
    idle: '空闲',
    done: '已完成',
    exited: '已退出',
  };

  function translateDynamic(source) {
    const patterns = [
      [/^Rename project (.+)$/, (_m, name) => `重命名项目 ${name}`],
      [/^Complete (.+)$/, (_m, task) => `完成 ${task}`],
      [/^(.+) \(historical\)$/, (_m, name) => `${name}（历史项目）`],
      [/^(.+) \| (\d+) unfinished$/, (_m, date, count) => `${date} | ${count} 项未完成`],
      [/^Source: (.+)$/, (_m, name) => `来源：${name}`],
      [/^Source session: (.+)$/, (_m, name) => `来源会话：${name}`],
      [/^Destination: (.+)$/, (_m, name) => `目标：${name}`],
      [
        /^Submitted to (.+)\. Agent processing is not confirmed\.$/,
        (_m, name) => `已提交到 ${name}。处理状态尚未确认。`,
      ],
      [
        /^(.+) Delivery may be unknown\. Inspect the destination before sending again\.$/,
        (_m, error) => `${t(error)} 发送状态可能未知。请先检查目标会话，再重试。`,
      ],
      [/^(.+) Selected response is retained here\.$/, (_m, error) => `${t(error)} 所选回复已保留在此处。`],
      [
        /^(.+) Selected response is retained\. Review current content before confirming again\.$/,
        (_m, error) => `${t(error)} 所选回复已保留。请检查当前内容后再确认。`,
      ],
      [
        /^(\d+) match(?:es)? in loaded folders · Enter to search workspace$/,
        (_m, n) => `已加载的文件夹中有 ${n} 个匹配项 · 按 Enter 搜索工作区`,
      ],
      [
        /^(\d+) files, (\d+) dirs · loaded folders( · hidden shown)?$/,
        (_m, files, dirs, hidden) => `${files} 个文件，${dirs} 个文件夹 · 已加载${hidden ? ' · 已显示隐藏项' : ''}`,
      ],
      // Reboot-restore banner (reboot-restore-ui.js): the names and paths in a row stay as they are.
      [/^Restore (\d+) sessions? from before the reboot$/, (_m, count) => `恢复重启前的 ${count} 个会话`],
      [
        /^(.+?): (workspace is missing|workspace is outside your space|conversation could not be matched|mode is not supported|no working directory|already open|session limit reached|the local model is not ready|the agent would not start)( - .+)?$/,
        (_m, name, reason, path) => `${name}：${ZH_CN[reason]}${path || ''}`,
      ],
      [/^(\d+) tokens?$/, (_m, count) => `${count} 个 Token`],
      [/^(\d+) sessions?$/, (_m, count) => `${count} 个会话`],
      [/^(\d+) tasks?$/, (_m, count) => `${count} 个任务`],
      [/^(\d+) running$/, (_m, count) => `${count} 个运行中`],
      [/^(\d+) active$/, (_m, count) => `${count} 个活动`],
      [/^Show (\d+) more$/, (_m, count) => `再显示 ${count} 项`],
      // Chat view (chat-view.js).
      [/^Show all \((\d+) lines?\)$/, (_m, count) => `显示全部（${count} 行）`],
      [
        /^Message too long to send \(maximum (.+) characters\)$/,
        (_m, max) => `消息过长，无法发送（最多 ${max} 个字符）`,
      ],
      [/^Message not sent: (.+)$/, (_m, why) => `消息未发送：${why}`],
      // Retitle session (session-ui.js).
      [/^Retitled: (.+)$/, (_m, title) => `已重新命名：${title}`],
      [/^Retitled in Codeman only: (.+)$/, (_m, title) => `仅在 Codeman 中重新命名：${title}`],
      [/^Title unchanged: (.+)$/, (_m, title) => `标题未变：${title}`],
      [/^Retitle failed: (.+)$/, (_m, why) => `重新命名失败：${why}`],
      [/^Show (\d+) more \((\d+) remaining\)$/, (_m, count, remaining) => `再显示 ${count} 项（剩余 ${remaining} 项）`],
      [/^Lifetime: (\d+) sessions created$/, (_m, count) => `累计已创建 ${count} 个会话`],
      [/^Tunnel active: (.+)$/, (_m, url) => `隧道已启用：${url}`],
      [/^Tunnel error: (.+)$/, (_m, error) => `隧道错误：${error}`],
      [/^Tunnel not stopped: ([\s\S]+)$/, (_m, why) => `隧道未停止：${why}`],
      [/^Update to v(.+)$/, (_m, version) => `更新到 v${version}`],
      [/^You're up to date \(v(.+)\)\.$/, (_m, version) => `已是最新版本（v${version}）。`],
      [/^Update available: v(.+)$/, (_m, version) => `有可用更新：v${version}`],
      [
        /^Codeman updated to v([^:\s]+): (.+?)(?: \(\+(\d+) more\))?$/,
        (_m, version, shown, more) => `Codeman 已更新到 v${version}：${shown}${more ? `（另有 ${more} 项）` : ''}`,
      ],
      [/^Selected: (.+)$/, (_m, value) => `已选择：${value}`],
      [/^Case renamed to "(.+)"$/, (_m, name) => `案例已重命名为“${name}”`],
      [/^New name for "(.+)"$/, (_m, name) => `“${name}”的新名称`],
      [
        /^These sessions have the folder open: (.+)\. They will be closed \(their tabs go away and nothing is restarted\) before the folder is renamed\.$/,
        (_m, list) => `这些会话正在使用该文件夹：${list}。重命名前将关闭它们（其标签页会消失，不会重新启动）。`,
      ],
      [/^Failed to (.+)$/, (_m, action) => `操作失败：${action}`],
      [/^Will create: (.+)$/, (_m, path) => `将创建：${path}`],
      // The spreadsheet preview: an HTTP status, and the notice bar's counts.
      [/^Spreadsheet preview failed \((\d+)\)$/, (_m, status) => `电子表格预览失败（${status}）`],
      [/^Terminal restored to (\d+)x(\d+)$/, (_m, cols, rows) => `终端已恢复为 ${cols}x${rows}`],
      [/^View truncated to the first (\d+) cells$/, (_m, n) => `视图仅显示前 ${n} 个单元格`],
      [/^(\d+) unsupported number formats$/, (_m, n) => `${n} 种不支持的数字格式`],
      // Git worktree toasts (session-ui.js): worktree and branch names and git's own
      // words pass through untranslated.
      [/^Worktree (\S+) created on branch (\S+)$/, (_m, wt, branch) => `已创建工作树 ${wt}，分支 ${branch}`],
      [
        /^Worktree (\S+) removed\. Branch (\S+) kept: ([\s\S]+)$/,
        (_m, wt, branch, why) => `已移除工作树 ${wt}。保留了分支 ${branch}：${why}`,
      ],
      [/^Worktree (\S+) and branch (\S+) removed$/, (_m, wt, branch) => `已移除工作树 ${wt} 和分支 ${branch}`],
      [/^Worktree (\S+) removed$/, (_m, wt) => `已移除工作树 ${wt}`],
      [/^Worktree (\S+) was kept: ([\s\S]+)$/, (_m, wt, why) => `工作树 ${wt} 已保留：${why}`],
      // A pick, drop or paste that mixed admitted files with refused ones (image-input.js).
      [/^(\d+) files? skipped: unsupported type$/, (_m, n) => `已跳过 ${n} 个不支持类型的文件`],
      // The Codeman desktop app's download toasts (packages/desktop/src/assets.rs).
      // The file name is user text: it passes through untranslated.
      [/^Downloaded (.+) to Downloads$/, (_m, name) => `已将 ${name} 下载到“下载”文件夹`],
      [/^Download of (.+) failed$/, (_m, name) => `下载 ${name} 失败`],
      // The Files panel's delete button (panels-ui.js): the path is user text, and the server's
      // reason passes through untranslated.
      [/^Delete the file ([\s\S]+)\? This cannot be undone\.$/, (_m, path) => `删除文件 ${path}？此操作无法撤销。`],
      [/^File deleted: ([\s\S]+)$/, (_m, path) => `已删除文件：${path}`],
      [/^Delete failed: ([\s\S]+)$/, (_m, why) => `删除失败：${why}`],
      // The Files panel's rename and new folder (panels-ui.js): paths and names are user text, and the
      // server's reason passes through untranslated.
      [/^Rename ([\s\S]+) to:$/, (_m, path) => `将 ${path} 重命名为：`],
      [/^Renamed to ([\s\S]+)$/, (_m, path) => `已重命名为：${path}`],
      [/^Rename failed: ([\s\S]+)$/, (_m, why) => `重命名失败：${why}`],
      [/^Rename ([\s\S]+)$/, (_m, path) => `重命名 ${path}`],
      [/^New folder in ([\s\S]+):$/, (_m, path) => `在 ${path} 中新建文件夹：`],
      [/^New folder in ([\s\S]+)$/, (_m, path) => `在 ${path} 中新建文件夹`],
      [/^Upload files to ([\s\S]+)$/, (_m, path) => `上传文件到 ${path}`],
      [/^([\d,]+) words? \u2022 (\d+) min read$/, (_m, words, minutes) => `${words} 字 \u2022 阅读约 ${minutes} 分钟`],
      [/^Folder created: ([\s\S]+)$/, (_m, path) => `已创建文件夹：${path}`],
      [/^New folder failed: ([\s\S]+)$/, (_m, why) => `新建文件夹失败：${why}`],
      [/^Upload failed: ([\s\S]+)$/, (_m, why) => `上传失败：${why}`],
      [/^Uploaded (\d+) files$/, (_m, n) => `已上传 ${n} 个文件`],
      [
        /^Too many file operations; (\d+) files were not sent\. Wait a minute and try again\.$/,
        (_m, n) => `文件操作过多；有 ${n} 个文件未发送。请等一分钟后再试。`,
      ],
      // Group names are user text: they pass through untranslated.
      [/^Move to "(.+)"$/, (_m, group) => `移到“${group}”`],
      // Session names are user text too.
      [/^Follows (.+)$/, (_m, parent) => `跟随 ${parent}`],
      [/^Placed by hand \(parent: (.+)\)$/, (_m, parent) => `已手动放置（父会话：${parent}）`],
      [
        /^Delete group "(.+)"\? Its tabs move to Ungrouped\.$/,
        (_m, group) => `删除分组“${group}”？其中的标签将移到未分组。`,
      ],
      // Tile grid: counts, exit codes and durations pass through.
      [/^(\d+) tiles$/, (_m, n) => `${n} 个窗格`],
      [/^Tiles \u00B7 (\d+)$/, (_m, n) => `平铺 · ${n}`],
      [
        /^This window fits (\d+) tiles?: a click opens (\d+)$/,
        (_m, n, m) => `此窗口可容纳 ${n} 个窗格：单击将打开 ${m} 个`,
      ],
      [/^This window fits (\d+) tiles?$/, (_m, n) => `此窗口可容纳 ${n} 个窗格`],
      [/^The grid holds at most (\d+) tiles$/, (_m, n) => `平铺网格最多容纳 ${n} 个窗格`],
      [
        /^The grid already holds what this window fits \((\d+)\)$/,
        (_m, n) => `平铺网格已达到此窗口可容纳的数量（${n}）`,
      ],
      [
        /^The grid holds at most (\d+) tiles: the new session opens on its own$/,
        (_m, n) => `平铺网格最多容纳 ${n} 个窗格：新会话将单独打开`,
      ],
      [
        /^The grid already holds what this window fits \((\d+)\): the new session opens on its own$/,
        (_m, n) => `平铺网格已达到此窗口可容纳的数量（${n}）：新会话将单独打开`,
      ],
      [
        /^The window is too small for (\d+) tiles: showing the focused one$/,
        (_m, n) => `窗口太小，容纳不下 ${n} 个窗格：只显示聚焦的窗格`,
      ],
      [/^The agent exited \((-?\d+)\)$/, (_m, code) => `智能体已退出（${code}）`],
      // A settings write the server did not store (settings-ui.js). The server's reason passes
      // through untranslated; the one the page supplies itself has its own entry.
      [
        /^Saved on this device, not on the server: ([\s\S]+)$/,
        (_m, why) => `已保存到本设备，但未保存到服务器：${ZH_CN[why] || why}`,
      ],
      [
        /^(Run mode|Respawn presets) saved on this device, not on the server: ([\s\S]+)$/,
        (_m, what, why) =>
          `${what === 'Run mode' ? '运行模式' : '重生预设'}已保存到本设备，但未保存到服务器：${ZH_CN[why] || why}`,
      ],
      // The case-options save (session-ui.js _pushCaseSettings): the case name passes through.
      [
        /^Options for "([^"]+)" \(until the next sync\) saved on this device, not on the server: ([\s\S]+)$/,
        (_m, name, why) => `案例“${name}”的选项已保存到本设备（同步前有效），但未保存到服务器：${ZH_CN[why] || why}`,
      ],
      // A dialog read off a hook-less CLI's screen (src/web/screen-blocked.ts), as the
      // notification drawer shows it, and the chat view's notice, which ends in a period.
      // The agent's label passes through.
      [
        /^(.+) is waiting for your answer in the terminal(\.?)$/,
        (_m, who, dot) => `${who} 正在终端中等待你的回答${dot ? '。' : ''}`,
      ],
      // The chat view's refused send for an agent that exited; the agent's label passes through.
      [
        /^(.+) has exited\. The terminal shows how it ended\.$/,
        (_m, who) => `${who} 已退出。终端中显示了它是如何结束的。`,
      ],
      [/^The agent exited \(signal (\d+)\)$/, (_m, signal) => `智能体已退出（信号 ${signal}）`],
      // A session header's harness logo (tile grid, split pane): "<harness> · <model>",
      // and where the model came from when the CLI did not report it. The harness
      // and model names pass through untranslated.
      [/^(.+) \(set at launch\)$/, (_m, names) => `${names}（启动时设定）`],
      [/^(.+) \(custom endpoint\)$/, (_m, names) => `${names}（自定义端点）`],
      [/^(.+) \(from config\)$/, (_m, names) => `${names}（来自配置）`],
      // The Run button's mode codes ("Run CC", "Run SH", "Run OC" ...; a registry
      // CLI's shortBadge too). Exact entries win first ("Run Shell", "Run OMP").
      [/^Run ([A-Z][A-Z0-9]{1,5})$/, (_m, code) => `运行 ${code}`],
      // The tab's exited-agent badge, and the tab's accessible name carrying it.
      // The session name is user text: it passes through untranslated.
      [/^exited \((-?\d+)\)$/, (_m, code) => `已退出（${code}）`],
      [/^exited \(signal (\d+)\)$/, (_m, signal) => `已退出（信号 ${signal}）`],
      [
        /^(.+) session, agent exited \(signal (\d+)\)$/,
        (_m, name, signal) => `${name} 会话，智能体已退出（信号 ${signal}）`,
      ],
      [/^(.+) session, agent exited \((-?\d+)\)$/, (_m, name, code) => `${name} 会话，智能体已退出（${code}）`],
      [/^(.+) session, agent exited$/, (_m, name) => `${name} 会话，智能体已退出`],
      // A session name is user text: it passes through untranslated.
      [
        /^(.+) was stopped after crashing repeatedly\. Restart it\?$/,
        (_m, name) => `${name} 因反复崩溃已被停止。要重启吗？`,
      ],
      // A tile header's tooltip: a state and how long ("idle 3m"). The duration
      // is required: bare state words stay out of the table, they collide with
      // state strings on other surfaces (see mobile-overview.js).
      [
        /^(needs you|error|waiting|working|idle|done|exited) (<1m|\d+[dhm](?: \d+[hm])?)$/,
        (_m, state, duration) => `${TILE_STATE_ZH[state]} ${duration}`,
      ],
      // The same while tiles can move, with the drag hint on a second line.
      // Anchored on the hint, so a bare state word is safe here.
      [
        /^(needs you|error|waiting|working|idle|done|exited)(?: (<1m|\d+[dhm](?: \d+[hm])?))?\n(Drag to move the tile|Drag to move the tile, or out of the window to open it on its own|Drag out of the window to open the tile on its own)$/,
        (_m, state, duration, hint) => `${TILE_STATE_ZH[state]}${duration ? ` ${duration}` : ''}\n${ZH_CN[hint]}`,
      ],
    ];
    for (const [pattern, replacement] of patterns) {
      const match = source.match(pattern);
      if (match) return replacement(...match);
    }
    const actionMatch = source.match(
      /^(Open|Close|Show|Hide|Enable|Disable|Start|Stop|Refresh|Save|Cancel|Clear|Select|View|Export|Import|Remove|Kill|Toggle|Increase|Decrease) (.+)$/i
    );
    if (actionMatch) {
      const action = {
        open: '打开',
        close: '关闭',
        show: '显示',
        hide: '隐藏',
        enable: '启用',
        disable: '禁用',
        start: '启动',
        stop: '停止',
        refresh: '刷新',
        save: '保存',
        cancel: '取消',
        clear: '清除',
        select: '选择',
        view: '查看',
        export: '导出',
        import: '导入',
        remove: '移除',
        kill: '终止',
        toggle: '切换',
        increase: '增大',
        decrease: '减小',
      }[actionMatch[1].toLowerCase()];
      const object = ZH_CN[actionMatch[2]] || ZH_CN_LOWER.get(actionMatch[2].toLocaleLowerCase('en'));
      if (action && object) return `${action}${object}`;
    }
    return null;
  }

  function brand(source) {
    if (!source || displayName === DEFAULT_NAME) return source;
    return source.replace(/Codeman/g, displayName).replace(/codeman(?=:)/g, displayName);
  }

  function t(source, variables = {}) {
    if (typeof source !== 'string' || !source) return source;
    const vars = { name: displayName, ...variables };
    if (language === 'zh-CN') {
      const translated = ZH_CN[source] || ZH_CN_LOWER.get(source.toLocaleLowerCase('en')) || translateDynamic(source);
      if (translated) return brand(interpolate(translated, vars));
    }
    return brand(interpolate(source, vars));
  }

  function shouldSkip(node) {
    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    return !element || Boolean(element.closest(SKIP_SELECTOR));
  }

  // xterm's DOM renderer rewrites its rows (`.xterm-rows > div`) on every frame
  // a pane changes: thousands of mutation records a second with a grid of tiles,
  // each paying a closest() over the whole skip list. All rows of one terminal
  // share that parent, so its own shouldSkip() verdict is kept once it says
  // skip; a skip verdict cannot lapse, since xterm keeps `.xterm-rows` inside
  // its `.xterm`. A rows container that is not skipped is never kept: its rows
  // go through the full check below like any other node.
  const skippedRows = new WeakSet();
  function isSkippedRow(node) {
    const rows = node.parentNode;
    if (!rows?.classList?.contains('xterm-rows')) return false;
    if (skippedRows.has(rows)) return true;
    if (!shouldSkip(rows)) return false;
    skippedRows.add(rows);
    return true;
  }

  function shouldSkipText(node) {
    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    return shouldSkip(node) || Boolean(element?.closest(USER_TEXT_SELECTOR));
  }

  function preserveWhitespace(source, translated) {
    const leading = source.match(/^\s*/)?.[0] || '';
    const trailing = source.match(/\s*$/)?.[0] || '';
    return leading + translated + trailing;
  }

  function translateTextNode(node) {
    let state = textState.get(node);
    if (shouldSkipText(node) || (!state && !/[A-Za-z]/.test(node.nodeValue || ''))) return;
    if (!state || node.nodeValue !== state.applied) {
      state = { source: node.nodeValue, applied: node.nodeValue };
    }
    const trimmed = state.source.trim();
    if (!trimmed) return;
    const next = preserveWhitespace(state.source, t(trimmed));
    state.applied = next;
    textState.set(node, state);
    if (node.nodeValue !== next) node.nodeValue = next;
  }

  function translateAttributes(element) {
    if (shouldSkip(element) || element.matches('.history-item[title]')) return;
    let states = attributeState.get(element);
    if (!states) states = new Map();
    for (const attribute of TRANSLATABLE_ATTRIBUTES) {
      if (!element.hasAttribute(attribute)) continue;
      const current = element.getAttribute(attribute) || '';
      let state = states.get(attribute);
      if (!state || current !== state.applied) state = { source: current, applied: current };
      const next = t(state.source);
      state.applied = next;
      states.set(attribute, state);
      if (current !== next) element.setAttribute(attribute, next);
    }
    attributeState.set(element, states);
  }

  function translateNode(root) {
    if (!root || applying) return;
    applying = true;
    try {
      if (root.nodeType === Node.TEXT_NODE) {
        translateTextNode(root);
        return;
      }
      if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_NODE) return;
      if (root.nodeType === Node.ELEMENT_NODE) translateAttributes(root);
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.nodeType === Node.TEXT_NODE) translateTextNode(node);
        else translateAttributes(node);
      }
    } finally {
      applying = false;
    }
  }

  function refreshDocumentTitle() {
    const current = document.title || '';
    const titleState = document.documentElement.dataset.i18nTitleSource || current;
    document.documentElement.dataset.i18nTitleSource = titleState;
    document.title = brand(titleState);
  }

  function configure(options = {}) {
    const previousDisplayName = displayName;
    language = normalizeLanguage(options.language ?? language);
    displayName = normalizeDisplayName(options.displayName ?? displayName);
    global.__codemanLanguage = language;
    global.__codemanDisplayName = displayName;
    document.documentElement.lang = language;
    document.documentElement.dataset.language = language;
    if (previousDisplayName !== displayName) {
      const source = document.documentElement.dataset.i18nTitleSource || document.title || '';
      if (previousDisplayName !== DEFAULT_NAME && source.includes(previousDisplayName)) {
        document.documentElement.dataset.i18nTitleSource = source.replaceAll(previousDisplayName, displayName);
      }
    }
    translateNode(document.body);
    refreshDocumentTitle();
    return { language, displayName };
  }

  function start() {
    translateNode(document.body);
    refreshDocumentTitle();
    if (observer) return;
    observer = new MutationObserver((mutations) => {
      if (applying) return;
      for (const mutation of mutations) {
        // A change inside a skipped surface cannot need translating: every
        // node it adds or edits sits under the same skip ancestor, so both
        // translators would return on their own closest() check anyway. One
        // check per record instead of one per text node and attribute matters
        // for xterm's DOM renderer, which replaces rows every frame (the split
        // pane, every tile of the grid).
        if (isSkippedRow(mutation.target) || shouldSkip(mutation.target)) continue;
        if (mutation.type === 'characterData') translateNode(mutation.target);
        if (mutation.type === 'attributes') translateAttributes(mutation.target);
        for (const added of mutation.addedNodes) translateNode(added);
      }
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: TRANSLATABLE_ATTRIBUTES,
    });
  }

  const api = Object.freeze({
    t,
    configure,
    start,
    translateNode,
    normalizeDisplayName,
    normalizeLanguage,
    get language() {
      return language;
    },
    get displayName() {
      return displayName;
    },
  });

  global.CodemanI18n = api;
  global.codemanT = t;
  const nativeConfirm = typeof global.confirm === 'function' ? global.confirm.bind(global) : null;
  const nativeAlert = typeof global.alert === 'function' ? global.alert.bind(global) : null;
  const nativePrompt = typeof global.prompt === 'function' ? global.prompt.bind(global) : null;
  if (nativeConfirm) global.confirm = (message) => nativeConfirm(t(String(message)));
  if (nativeAlert) global.alert = (message) => nativeAlert(t(String(message)));
  if (nativePrompt) global.prompt = (message, value) => nativePrompt(t(String(message)), value);
  document.addEventListener('DOMContentLoaded', start, { once: true });
})(window);
