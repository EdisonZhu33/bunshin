// UI strings added or changed by the "overview" area of the redesign: rows [key, zh-CN, en].
// Overrides rows of the same key in i18n.js. Keep both languages in every row.
// The access words (acc.*, note.*, cap.*.join), avatar glyph names and role.* live in foundation.js.
const I = window.BunshinI18n;
const P = I.P;
I.add([
  // page head
  ['ov.title', '概览', 'Overview'],
  ['ov.stat.online', '{a} / {b} 台在线', '{a} of {b} online'],
  ['ov.view', '视图', 'View'],
  ['ov.view.cards', '卡片', 'Cards'],
  ['ov.view.rel', '关系', 'Relationships'],
  ['ov.alerts', '{n} 项提醒', P('{n} alert', '{n} alerts')],
  ['ov.alerts.title', '需要留意', 'Needs attention'],
  ['ov.alerts.more', '还有 {n} 项', '{n} more'],
  // groups and the master
  ['ov.group.devices', '注册设备', 'Registered devices'],
  ['ov.group.visitors', '外部访问者', 'Outside visitors'],
  ['ov.onboard', '添加第一台设备', 'Add your first device'],
  // relationship rows
  ['rel.usedBy', '谁能用它', 'Who can use it'],
  ['rel.canUse', '它能用', 'Can use'],
  ['rel.more', '+{n}', '+{n} more'],
  ['rel.aria', '{who} 能用 {machine}：{s}', '{who} can use {machine}: {s}'],
  ['card.hidden', '已隐藏', 'Hidden'],
  ['card.noKnown', '暂无记录', 'None known'],
  ['card.actions', '{name} 的操作', 'Actions for {name}'],
  ['card.expiring', '即将到期', 'Expiring soon'],
  ['card.open', '打开设备', 'Open device'],
  // focus, locked, errors
  ['ov.locked.pill', '访问关系已隐藏', 'Access is hidden'],
  ['ov.viewOnly.pill', '这台电脑只能查看', 'View only on this computer'],
  ['ov.err.pill', '读不到访问关系', "Couldn't read access"],
  ['ov.err.devices', '读不到设备列表', "Couldn't load devices"],
  ['ov.visitors.more', '+{n} 位', '+{n} more'],
  // visitor popover
  ['vis.kind', '外部访问者', 'Outside visitor'],
  ['vis.addTo', '添加到其他设备…', 'Add to another device…'],
  ['vis.icon', '图标', 'Icon'],
  ['vis.glyph.ai', 'AI 服务器', 'AI server'],
  ['vis.glyph.laptop', '笔记本', 'Laptop'],
  ['vis.glyph.desktop', '台式机', 'Desktop'],
  ['vis.glyph.server', '服务器', 'Server'],
  ['vis.glyph.phone', '手机', 'Phone'],
  ['vis.glyph.person', '个人', 'Person'],
  // relationship view (SPEC addendum)
  ['rel.pick', '选择机器或访问者', 'Choose a machine or visitor'],
  ['rel.stage', '{name} 的访问关系', 'Access around {name}'],
  ['rel.role.master', '主控', 'Master'],
  ['rel.role.visitor', '外部访问者', 'Outside visitor'],
  ['rel.emptyIn', '没有别人能用它', 'No one else can use it'],
  ['rel.emptyOut', '它不能用别的机器', "It can't use other machines"],
  ['rel.g.cpu', 'CPU', 'CPU'],
  ['rel.g.mem', '内存', 'Memory'],
  ['rel.g.disk', '磁盘', 'Disk'],
  ['rel.g.gpu', 'GPU', 'GPU'],
  // attention popover (SPEC 5.7)
  ['attn.helperAsk', '{cap}需确认，但桌面助手没运行', "{cap} asks, but the helper isn't running"],
  ['attn.noManage', '主控不能管理', "Master can't manage"],
  ['attn.capEnds', '{cap} {t}后到期', '{cap} ends in {t}'],
  ['attn.ends', '{t}后到期', 'Ends in {t}'],
  // the machine and identity sheets
  ['sheet.id', '设备 ID', 'Device ID'],
  ['sheet.more', '更多', 'More'],
  ['sheet.conn', '连接', 'Connection'],
  ['sheet.keys', '钥匙', 'Keys'],
  ['sheet.openDevice', '打开设备页', 'Open in Devices'],
  // round 2 QA, overview-relations (appended): the gate's default notes, collapsed in the machine sheet
  ['dd.notes.default', '默认说明', 'Default notes'],
]);
