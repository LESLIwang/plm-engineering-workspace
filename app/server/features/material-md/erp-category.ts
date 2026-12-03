import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * ERP 分类解析（ERP-R3-CLOSE）
 *
 * 这里要解决的是一个**被写错很久**的取值：基础表「物料分类.编码/名称」（X/Y，24/25 列）
 * 与「分类信息.物料分类编码/名称」（AW/AX，49/50 列），ERP 要的是**末级分类**
 * （例如 `1010101` 骨架），而 PLM 原来写的是 `code_prefix` —— 那是**财务大类**
 * （1=生产类物料），只在料号首位用。用大类冒充末级分类，ERP 要么挂错分类，
 * 要么整批拒收，而且因为"看着是个合理数字"，很难在导入前发现。
 *
 * 四个概念必须分开，不许互相顶替：
 *   财务大类   PLM `code_prefix`（1–9），用于料号首位，**不进分类列**
 *   PLM 工程分类 `md_category_node.node_code/node_name`，PLM 自己的树
 *   ERP 末级分类 `category-dict.json` 里 leaf=true 的节点，**这才是要写进 24/25/49/50 的值**
 *   库存类别   组织表 11/12 列，由属性规则推导，与本文件无关
 *
 * 解析只认两种"可靠"情形，其余一律阻断：
 *   ① **同码同名**：PLM 的 node_code 在 ERP 字典里存在、且是末级、且名称逐字相同
 *      —— 这能证明是同一套编码体系（只是 PLM 还没把人造码换成 ERP 码）。
 *   ② **显式映射**：category-map.json 里有人签过字的条目，且目标必须是字典里的末级。
 * 绝不按名称相似去猜：PLM 的「结构件」在自建码里可能挂在第 2 层，而 ERP 的「结构件」
 * 是 `10101` 第 3 层，名字一样层级不同，猜出来的编码会把物料挂到错误的父节点下。
 */

export type ErpCategoryNode = {
  code: string;
  name: string;
  level: number;
  parent: string;
  path: string;
  leaf: boolean;
};

export type CategoryDictMeta = {
  source_file: string;
  source_sheet: string;
  source_sha256: string;
  generated_at: string;
  generated_by: string;
  row_count: number;
  leaf_count: number;
  upstream?: string;
  note?: string;
};

export type CategoryMapEntry = {
  plm_code: string;
  erp_code: string;
  basis: string;
  confirmed_by: string;
  confirmed_at?: string;
};

/** 解析失败的原因码。给前端/报告用，不要用中文串判分支。 */
export type CategoryProblem =
  | 'placeholder'          // 占位分类（waitgroup 待分类），不可挂料
  | 'plm_code_missing'     // PLM 节点没有编码
  | 'plm_not_in_dict'      // PLM 编码不在 ERP 字典里，且无显式映射
  | 'erp_not_leaf'         // 编码命中但该节点是上级分类（有下级），挂不上物料
  | 'name_mismatch'        // 编码相同、名称不同 —— 不能断定是同一个分类
  | 'map_target_invalid';  // 映射表指到了不存在/非末级的 ERP 编码（配置错误）

export type ResolvedCategory = {
  ok: true;
  code: string;
  name: string;
  path: string;
  /** same-code = 同码同名（已证实同一体系）；explicit-map = 人工签字的显式映射 */
  basis: 'same-code' | 'explicit-map';
};

export type CategoryFailure = {
  ok: false;
  problem: CategoryProblem;
  /** 给人看的完整一句话（含该怎么办），直接进阻断清单 */
  detail: string;
};

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSET_DIR = path.resolve(HERE, '..', '..', 'assets', 'erp');

const DICT_FILE = path.join(ASSET_DIR, 'category-dict.json');
const MAP_FILE = path.join(ASSET_DIR, 'category-map.json');

type DictFile = { meta: CategoryDictMeta; nodes: ErpCategoryNode[] };
type MapFile = { version?: number; note?: string; entries?: CategoryMapEntry[] };

let dictCache: { meta: CategoryDictMeta; byCode: Map<string, ErpCategoryNode> } | null = null;
let mapCache: { entries: Map<string, CategoryMapEntry>; problems: string[] } | null = null;

/**
 * 读分类字典。**不给默认值、不兜底**：文件缺失或结构不对就直接抛，
 * 因为"没有字典"意味着无法判断末级分类，任何兜底（比如退回财务大类）都会写错数据。
 */
export function loadCategoryDict(): { meta: CategoryDictMeta; byCode: Map<string, ErpCategoryNode> } {
  if (dictCache) return dictCache;
  const raw = fs.readFileSync(DICT_FILE, 'utf-8');
  const parsed = JSON.parse(raw) as DictFile;
  if (!parsed?.meta || !Array.isArray(parsed.nodes) || !parsed.nodes.length) {
    throw new Error(`ERP 分类字典为空或结构不对：${DICT_FILE}`);
  }
  const byCode = new Map<string, ErpCategoryNode>();
  for (const node of parsed.nodes) {
    if (!node?.code || !node?.name) throw new Error(`ERP 分类字典存在缺编码/名称的节点：${JSON.stringify(node)}`);
    if (byCode.has(node.code)) throw new Error(`ERP 分类字典编码重复：${node.code}`);
    byCode.set(node.code, node);
  }
  dictCache = { meta: parsed.meta, byCode };
  return dictCache;
}

/**
 * 读显式映射表。
 *
 * 映射表本身也可能是错的（人写错编码、指到上级节点），所以**在加载时就把坏条目挑出来**
 * 记成 problems —— 导出时遇到对应 PLM 分类就按配置错误阻断并说明，
 * 而不是悄悄跳过然后退回"没有映射"的通用提示（那样排查会绕远路）。
 */
export function loadCategoryMap(): { entries: Map<string, CategoryMapEntry>; problems: string[] } {
  if (mapCache) return mapCache;
  const { byCode } = loadCategoryDict();
  const entries = new Map<string, CategoryMapEntry>();
  const problems: string[] = [];

  if (!fs.existsSync(MAP_FILE)) {
    mapCache = { entries, problems: ['映射表文件不存在：' + MAP_FILE] };
    return mapCache;
  }
  const parsed = JSON.parse(fs.readFileSync(MAP_FILE, 'utf-8')) as MapFile;
  for (const entry of parsed?.entries ?? []) {
    const plm = String(entry?.plm_code ?? '').trim();
    const erp = String(entry?.erp_code ?? '').trim();
    if (!plm || !erp) {
      problems.push(`映射表有条目缺 plm_code 或 erp_code：${JSON.stringify(entry)}`);
      continue;
    }
    if (!String(entry.basis ?? '').trim() || !String(entry.confirmed_by ?? '').trim()) {
      problems.push(`映射 ${plm} → ${erp} 没有写明依据或确认人，不算"明确映射"`);
      continue;
    }
    const target = byCode.get(erp);
    if (!target) {
      problems.push(`映射 ${plm} → ${erp} 的目标编码不在 ERP 分类字典里`);
      continue;
    }
    if (!target.leaf) {
      problems.push(`映射 ${plm} → ${erp}（${target.name}）指向的是上级分类，不能挂物料；请改到末级`);
      continue;
    }
    entries.set(plm, { ...entry, plm_code: plm, erp_code: erp });
  }
  mapCache = { entries, problems };
  return mapCache;
}

/** 供测试/配置检查使用：清缓存（改了 json 之后要重读） */
export function resetCategoryCache(): void {
  dictCache = null;
  mapCache = null;
}

export type PlmCategoryRef = {
  node_code?: string | null;
  node_name?: string | null;
  /** 占位分类（waitgroup 待分类）不可挂料 */
  placeholder?: boolean;
};

/**
 * 把 PLM 分类解析成「该写进 ERP 基础表的末级分类」。
 *
 * 注意返回的是**失败原因 + 该怎么办**，不是异常：导出时要把整单所有问题一次列全，
 * 逐行抛异常会让用户改一行、重下一次、再撞下一行。
 */
export function resolveCategory(ref: PlmCategoryRef | null | undefined): ResolvedCategory | CategoryFailure {
  return resolveCategoryWith(ref, loadCategoryDict().byCode, loadCategoryMap());
}

 
export function resolveCategoryWith(
  ref: PlmCategoryRef | null | undefined,
  byCode: Map<string, ErpCategoryNode>,
  map: { entries: Map<string, CategoryMapEntry>; problems: string[] },
): ResolvedCategory | CategoryFailure {
  if (!ref) {
    return {
      ok: false, problem: 'plm_code_missing',
      detail: '这一行没有分类信息，无法确定 ERP 末级分类',
    };
  }
  if (ref.placeholder) {
    return {
      ok: false, problem: 'placeholder',
      detail: `分类「${ref.node_name ?? ''}」是占位分类（待分类），不能挂物料；请选一个真实末级分类`,
    };
  }
  const code = String(ref.node_code ?? '').trim();
  const name = String(ref.node_name ?? '').trim();
  if (!code) {
    return { ok: false, problem: 'plm_code_missing', detail: 'PLM 分类没有编码，无法确定 ERP 末级分类' };
  }

  const { entries, problems } = map;

  const mapped = entries.get(code);
  if (mapped) {
    // 映射表在加载时已经校验过一遍，这里再校验一次：`resolveCategoryWith` 是纯函数，
    // 任何人都能直接喂一份 entries 进来（测试、未来的导入工具）。不能假定上游校验过。
    const target = byCode.get(mapped.erp_code);
    if (!target) {
      return {
        ok: false, problem: 'map_target_invalid',
        detail: `映射 ${code} → ${mapped.erp_code} 的目标编码不在 ERP 分类字典里。`
          + '这是映射表配置问题，导出已阻断；请修正 server/assets/erp/category-map.json 后重试',
      };
    }
    if (!target.leaf) {
      return {
        ok: false, problem: 'map_target_invalid',
        detail: `映射 ${code} → ${target.code}（${target.name}）指向的是上级分类，不能挂物料。`
          + '这是映射表配置问题，导出已阻断；请修正 server/assets/erp/category-map.json 后重试',
      };
    }
    return { ok: true, code: target.code, name: target.name, path: target.path, basis: 'explicit-map' };
  }
  // 明确写了映射但条目坏了：直接把坏在哪说出来，不要退化成"没有映射"
  const broken = problems.find((text) => text.startsWith(`映射 ${code} `));
  if (broken) {
    return {
      ok: false, problem: 'map_target_invalid',
      detail: `${broken}。这是映射表配置问题，导出已阻断；请修正 server/assets/erp/category-map.json 后重试`,
    };
  }

  const hit = byCode.get(code);
  if (!hit) {
    return {
      ok: false, problem: 'plm_not_in_dict',
      detail: `PLM 分类「${name || code}」（编码 ${code}）不在 ERP 分类字典里，也没有显式映射；`
        + '不能按名称猜对应关系',
    };
  }
  if (!hit.leaf) {
    return {
      ok: false, problem: 'erp_not_leaf',
      detail: `分类编码 ${code}（${hit.name}）在 ERP 里是上级分类（有下级节点），物料只能挂末级；`
        + `请选末级分类，或在映射表里明确指到一个末级`,
    };
  }
  if (hit.name !== name) {
    return {
      ok: false, problem: 'name_mismatch',
      detail: `分类编码 ${code} 在 ERP 里叫「${hit.name}」，PLM 这里叫「${name}」；`
        + '编码相同但名称不同，不能断定是同一个分类，需要确认后在映射表里写一条',
    };
  }
  return { ok: true, code: hit.code, name: hit.name, path: hit.path, basis: 'same-code' };
}

/** 字典/映射的配置自检：给运维与测试一个"现在能不能用"的确定答案 */
export function categoryConfigHealth(): {
  ok: boolean;
  dict: CategoryDictMeta;
  map_entry_count: number;
  map_problems: string[];
} {
  const { meta } = loadCategoryDict();
  const { entries, problems } = loadCategoryMap();
  return {
    ok: problems.length === 0,
    dict: meta,
    map_entry_count: entries.size,
    map_problems: problems,
  };
}
