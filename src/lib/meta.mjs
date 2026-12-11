import fs from 'node:fs';

const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

export const VERSION = pkg.version || '0.1.0';

export const KINDS = [
  'ui.session.start', 'ui.session.end', 'ui.route.enter', 'ui.click', 'ui.input',
  'ui.form.submit', 'ui.form.abandon', 'ui.search', 'ui.error',
  'data.create', 'data.update', 'data.delete',
  'system.payment', 'system.notification', 'system.calendar', 'system.app', 'system.usage',
  'agent.call',
  'engine.baseline', 'engine.warning',
];

export const SOURCES = ['ui', 'data', 'system', 'agent', 'engine'];

export const KIND_LABELS = {
  'ui.session.start': '打开应用',
  'ui.session.end': '离开应用',
  'ui.route.enter': '进入页面',
  'ui.click': '点击',
  'ui.input': '输入',
  'ui.form.submit': '提交表单',
  'ui.form.abandon': '放弃填写',
  'ui.search': '搜索',
  'ui.error': '遇到报错',
  'data.create': '新增数据',
  'data.update': '修改数据',
  'data.delete': '删除数据',
  'system.payment': '付款通知',
  'system.notification': '系统通知',
  'system.calendar': '日历同步',
  'system.app': '应用切换',
  'system.usage': '使用记录',
  'agent.call': '助手调用',
  'engine.baseline': '建立基线',
  'engine.warning': '引擎告警',
};

export const DOMAIN_LABELS = {
  ledger: '账本',
  schedule: '日程',
  focus: '专注',
  trip: '旅记',
  countdown: '倒计时',
  course: '课程',
  workplace: '兼职单位',
  service: '校园服务',
  assistant: '助手',
  system: '系统',
  app: '应用',
  auth: '账户',
  settings: '设置',
  social: '社交',
  video: '视频',
  work: '工作',
  device: '电脑',
  overview: '汇总',
};

export const TRIGGER_LABELS = {
  burst: '突发操作',
  sequence: '重复序列',
  residue: '未完成操作',
  quiet: '静默梳理',
  daily: '每日复盘',
  morning: '早间梳理',
  manual: '手动分析',
};

export const STATUS_LABELS = {
  new: '新',
  accepted: '已采纳',
  dismissed: '已忽略',
};

export function kindLabel(kind) {
  return KIND_LABELS[kind] ?? kind;
}

export function domainLabel(domain) {
  return DOMAIN_LABELS[domain] ?? (domain || '通用');
}
