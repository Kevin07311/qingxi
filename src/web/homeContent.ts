export interface HomeItem {
  id: string;
  title: string;
  description: string;
  order: number;
  startsAt?: string;
  endsAt?: string;
  target?: string;
}

interface HomeAd extends HomeItem {
  lead: string;
  theme: 'teal' | 'indigo';
  target: string;
  action: string;
  image: string;
}

export const banners: readonly HomeAd[] = [
  {
    id: 'hunan-exhaust-cleaning',
    order: 1,
    lead: '专业承接湖南省内',
    title: '商业油烟管道清洗和维修',
    description: '烟罩 · 排烟管道 · 风机',
    theme: 'teal',
    target: '/consult',
    action: '咨询清洗服务',
    image: '/home/commercial-exhaust-hood.webp',
  },
  {
    id: 'hunan-exhaust-repair',
    order: 2,
    lead: '湖南省内餐饮门店',
    title: '商用后厨排烟设备检修',
    description: '排烟不畅、风机异响，可在线报修',
    theme: 'indigo',
    target: '/consult?category=fault',
    action: '提交故障报修',
    image: '/home/commercial-kitchen-equipment.webp',
  },
];
export const announcements: readonly HomeItem[] = [
  { id: 'walkthrough', order: 1, title: '现场演示指引', description: '打开扫码核点，扫描演示门店码。进入门店后可查看工单、历史台账、报告与整改。' },
  { id: 'documents', order: 2, title: '报告和记录证明查阅说明', description: '进入报告与检查可查已出具的演示文件。扫描纸面报告码可核对当前报告版本。' },
];

export function activeHomeItems<T extends HomeItem>(items: readonly T[], now = Date.now()) {
  return items.filter(item => (!item.startsAt || Date.parse(item.startsAt) <= now) && (!item.endsAt || now < Date.parse(item.endsAt)))
    .sort((a, b) => a.order - b.order);
}

export const homeEntries = [
  { text: '履约公司', to: '/contractor', icon: 'work' },
  { text: '清洗作业', to: '/work-orders', icon: 'work' },
  { text: '委托台账', to: '/client/dashboard', icon: 'list' },
  { text: '报告与检查', to: '/archive', icon: 'report' },
  { text: '组织者控制台', to: '/organizer', icon: 'control' },
];
export const relatedEntries = [
  { text: '历史台账', to: '/client/history', icon: 'history' },
  { text: '整改记录', to: '/client/rectifications', icon: 'check' },
  { text: '在线咨询', to: '/consult', icon: 'message' },
];
export const steps = [
  { id: 'A', name: '核点与准备', description: '扫一扫确认门店和工单，再完成开工前安全确认。', to: '/scan', action: '去扫码核点' },
  { id: 'B', name: '清洗与取证', description: '记录测厚和清洗过程，按部位留存现场影像。', to: '/work-orders', action: '查看清洗作业' },
  { id: 'C', name: '验收与整改', description: '查看验收结果，追溯隐患处理、移交或复洗。', to: '/client/rectifications', action: '查看整改记录' },
  { id: 'D', name: '签署与报告', description: '恢复确认后签署，出具验收报告和记录证明。', to: '/archive', action: '查看报告与检查' },
  { id: 'E', name: '张贴与归档', description: '补充张贴记录，查阅验真结果和完整档案。', to: '/client/history', action: '查看历史台账' },
];
