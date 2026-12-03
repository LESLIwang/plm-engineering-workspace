import type { ReactNode } from 'react';
import {
  ArchiveRestore, ArrowUpRight, CalendarCheck, ClipboardCheck, FileClock, FileStack, GitBranch,
  LayoutDashboard, PackageOpen, PackageSearch, Send,
} from 'lucide-react';
import type { TabKind } from '../components/tabs';
import { Badge, Button, Modal } from '../components/ui';

/**
 * 暂存区：收纳"从别处借来、暂时用不上、连用途都还没定"的模块入口。
 *
 * 设计意图：
 * - 主导航只留每天真会点的东西，这些模块不占位置
 * - 但也不删代码、不删数据 —— 哪天想起来了，点「打开」照常能用
 * - 每条都写清「这是什么」和「为什么先放这」，避免下次又要问一遍
 */

export type AtticItem = {
  label: string;
  route: string;
  /** 打开方式：默认普通页面；/reqs 这类有专属页签类型的必须写对，否则会落到别的页 */
  kind?: TabKind;
  icon: ReactNode;
  /** 这个模块本来是干什么的 */
  what: string;
  /** 为什么被放进暂存区 */
  why: string;
  status: '未启用' | '退役中' | '待定';
  /** 出处，便于日后追溯设计来源 */
  from: string;
};

export const ATTIC_ITEMS: AtticItem[] = [
  {
    label: '建料预览（测试）',
    route: '/material-create-preview',
    icon: <PackageOpen size={16} />,
    what: '管理员菜单里的建料弹窗预览，用来检查表单布局与字段，不是正式建料入口。',
    why: '正式建料走 Home／物料库／资料库；测试入口不占管理员日常菜单，按负责人裁决收进暂存区，页面与接口保留。',
    status: '待定',
    from: '管理员菜单的测试入口',
  },
  {
    label: '总览',
    route: '/dashboard',
    icon: <LayoutDashboard size={16} />,
    what: '按指标卡汇总物料、申请、发放数量，是早期版本的首页。',
    why: '负责人 2026-11-25 原话「其他的工作页面都是之前的老风格」：本版不做它的改版，日常入口改为 Home／物料库／流程中心，先收进来。',
    status: '退役中',
    from: '第一版首页',
  },
  {
    label: '周五核对',
    route: '/friday',
    icon: <CalendarCheck size={16} />,
    what: '按周列出需要人工核对的清单项，来自早期的周核对习惯。',
    why: '本版没有对应任务；等核对口径定下来再改版，先把入口收进来。',
    status: '待定',
    from: '自研周核对',
  },
  {
    label: '产品与批次',
    route: '/products',
    icon: <PackageSearch size={16} />,
    what: '按产品型号和批次组织物料与清单，是旧结构（产品为中心）的入口。',
    why: '结构已迁到料号对象（物料文件夹的 BOM 块）；历史数据保留可查，但不再作为日常入口。',
    status: '退役中',
    from: '旧「产品→批次→清单」模型',
  },
  {
    label: '物料发布申请（旧表）',
    route: '/reqs',
    kind: 'reqs',
    icon: <FileClock size={16} />,
    what: '早期按“申请单号”建料与提交发布的旧表单。',
    why: '负责人 2026-11-25 原话「正确的，正式的留下」：正式入口统一为「流程中心」，旧表退出日常路径；历史单据仍可在此按权查阅。',
    status: '退役中',
    from: 'REL-01 之前的申请单入口',
  },
  {
    label: '变更单（通用）',
    route: '/ecns',
    icon: <FileClock size={16} />,
    what: '通用的工程变更单：谁提的、改什么、谁批的。',
    why: '负责人 2026-11-25 原话「变更单有什么用吗？」：本版保留 PRD ECN-01 的生产切换、成熟度与父 BOM 核对，通用变更单暂不作为日常入口。',
    status: '待定',
    from: '仿 TC 的通用 ECN',
  },
  {
    label: '切换执行',
    route: '/switches',
    icon: <GitBranch size={16} />,
    what: '记录"老料号换成新料号"在产线上怎么落地：旧库存消耗完再切，还是到某天一刀切。同时跟库存、采购、交付三方是否跟上，执行后还要双人核对。',
    why: '现在没有正在进行的料号替换，这个流程空转。等真出现换料时再拿出来用。',
    status: '未启用',
    from: '仿 TC（Teamcenter）的变更生效执行',
  },
  {
    label: '受控发放',
    route: '/releases',
    icon: <Send size={16} />,
    what: '把已发布的清单、图纸、规格书发给谁、哪天生效、对方有没有确认收到，旧版本要不要回收。',
    why: '目前是单人使用，没有需要发放的接收方，回执也就无从谈起。等有外部协作者再启用。',
    status: '未启用',
    from: '仿 TC 的文件发放与接收回执',
  },
  {
    label: '试产偏离',
    route: '/deviations',
    icon: <ClipboardCheck size={16} />,
    what: '试产时临时用替代料、走手工工序或让步接收的登记：谁批的、多少数量、到期有没有处置。',
    why: '它挂在旧清单的发布快照行上，旧结构退役后这套挂法就不成立了，要等改成挂物料版本。',
    status: '待定',
    from: '仿试产特采单',
  },
  {
    label: '清单版本（旧）',
    route: '/boms',
    icon: <FileStack size={16} />,
    what: '改造之前按"产品"组织的清单版本，带 D/T 双轨和不可变的发布快照。',
    why: '结构已经迁到料号对象的 BOM 块，接口随时可停，只留查看历史。',
    status: '退役中',
    from: '自研，已被物料级 BOM 取代',
  },
];

const TONE: Record<AtticItem['status'], 'gray' | 'orange' | 'blue'> = {
  未启用: 'gray',
  待定: 'orange',
  退役中: 'blue',
};

export function AtticPanel({ open, onClose, onOpen }: {
  open: boolean;
  onClose: () => void;
  onOpen: (item: AtticItem) => void;
}) {
  return <Modal
    open={open}
    onClose={onClose}
    wide
    title="暂存区"
    description="从别处借来、暂时用不上、或者还没想清用途的模块。功能都还在，只是不占主界面；没有确认之前，不删代码也不删数据。"
  >
    <div className="attic-list">
      {ATTIC_ITEMS.map((item) => <article className="attic-item" key={item.label}>
        <div className="attic-swatch">{item.icon}</div>
        <div className="attic-copy">
          <div className="attic-head">
            <strong>{item.label}</strong>
            <Badge tone={TONE[item.status]}>{item.status}</Badge>
          </div>
          <p className="attic-what">{item.what}</p>
          <p className="attic-why"><span>先放这的原因</span>{item.why}</p>
          <p className="attic-from">来源：{item.from}</p>
        </div>
        <Button size="sm" variant="secondary" onClick={() => onOpen(item)}>
          打开<ArrowUpRight size={13} />
        </Button>
      </article>)}
    </div>
    <p className="attic-foot">
      <ArchiveRestore size={14} />
      判断标准很简单：想不起来它是干什么的，就该在这里。哪天用得上了，点「打开」照常使用，不需要重新装回来。
    </p>
  </Modal>;
}
