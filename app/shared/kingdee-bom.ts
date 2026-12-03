import organization from './organization.json';
 

export type KingdeeBasis = 'confirmed' | 'observed' | 'missing';

 
export const KINGDEE_ORG = organization;

 
export type KingdeeUnitPair = { code: string; name: string };
export type KingdeeUnitResolution = KingdeeUnitPair | { error: string };

export const KINGDEE_UNIT_STANDARD: ReadonlyArray<KingdeeUnitPair> = [
  { code: 'pcs', name: '个' },
  { code: 'tao', name: '套' },
  { code: 'zu', name: '组' },
  { code: 'm', name: '米' },
  { code: 'kg', name: '千克' },
  { code: 'l', name: '升' },
  { code: 'sqm', name: '平方米' },
];

export const KINGDEE_UNIT_CODES = KINGDEE_UNIT_STANDARD.map((item) => item.code);
const UNIT_BY_CODE = new Map(KINGDEE_UNIT_STANDARD.map((item) => [item.code, item]));
const UNIT_BY_NAME = new Map(KINGDEE_UNIT_STANDARD.map((item) => [item.name, item]));

 
const UNIT_ALIASES: Record<string, string> = {
  '㎡': 'sqm', 'm²': 'sqm', '平方': 'sqm', '平方米': 'sqm',
   
  m2: 'sqm',
  公尺: 'm', 米: 'm',
  公斤: 'kg', 千克: 'kg',
  公升: 'l', 升: 'l',
  只数: 'pcs', 个: 'pcs',
  套: 'tao', 组: 'zu',
};

 
const UNIT_LEGACY: Record<string, string> = {
  条: 'pcs', 件: 'pcs', 只: 'pcs', 台: 'pcs',
  张: 'pcs', 片: 'pcs', 根: 'pcs', 块: 'pcs',
  副: 'tao', 对: 'tao',
  批: 'zu', 箱: 'zu',
};

 
const PHYSICAL_UNITS: Record<string, string> = {
  mm: '毫米', cm: '厘米', dm: '分米', km: '千米', um: '微米', μm: '微米', nm: '纳米',
  g: '克', mg: '毫克', t: '吨', ton: '吨',
  ml: '毫升', m3: '立方米', 'm³': '立方米', 立方: '立方米',
  'l/s': '升/秒', 'kg/m': '公斤/米', 'n·m': '牛米', kn: '千牛',
  小时: '小时', min: '分钟', 秒: '秒', s: '秒', h: '小时',
};

 
export const KINGDEE_UNITS: Record<string, KingdeeUnitPair> = Object.fromEntries([
  ...KINGDEE_UNIT_STANDARD.map((item) => [item.code, item] as const),
  ...KINGDEE_UNIT_STANDARD.map((item) => [item.name, item] as const),
  ...Object.entries(UNIT_ALIASES).map(([key, code]) => [key, UNIT_BY_CODE.get(code)!] as const),
  ...Object.entries(UNIT_LEGACY).map(([key, code]) => [key, UNIT_BY_CODE.get(code)!] as const),
]);

function normalizeUnitText(value: string | null | undefined): string {
  return String(value ?? '').replace(/\u3000/g, ' ').trim()
    .replace(/（/g, '(').replace(/）/g, ')').replace(/【/g, '[').replace(/】/g, ']')
    .replace(/\s+/g, '');
}

function unitListText(): string {
  return KINGDEE_UNIT_STANDARD.map((item) => `${item.name}（${item.code}）`).join('、');
}

 
export function resolveKingdeeUnit(unit: string | null | undefined): KingdeeUnitResolution {
  const raw = String(unit ?? '').trim();
  const normalized = normalizeUnitText(raw);
  if (!normalized) return { error: '单位为空' };

  const lower = normalized.toLowerCase();
  const byCode = UNIT_BY_CODE.get(lower);
  if (byCode) return byCode;
  const byName = UNIT_BY_NAME.get(normalized);
  if (byName) return byName;

  const alias = UNIT_ALIASES[normalized];
  if (alias) return UNIT_BY_CODE.get(alias)!;

  const nameFirst = /^([^()\[\]]{1,12})[\(\[]([^()\[\]]{1,8})[\)\]]$/.exec(normalized);
  if (nameFirst) {
    const name = nameFirst[1].trim();
    const codeText = nameFirst[2].trim().toLowerCase();
    const expected = UNIT_BY_NAME.get(name);
    const byCodeText = UNIT_BY_CODE.get(codeText);
    if (expected && byCodeText && expected.code === byCodeText.code) return expected;
    if (expected && byCodeText && expected.code !== byCodeText.code) {
      return { error: `「${raw}」里名称和代码对不上：${name} 是 ${expected.code}，不是 ${codeText}` };
    }
    if (!expected && byCodeText) {
      return { error: `「${raw}」里的名称「${name}」对不上代码「${codeText}」（${codeText} 对应 ${byCodeText.name}）` };
    }
  }

  const codeFirst = /^([A-Za-z0-9²³]{1,8})[\(\[]([^()\[\]]{1,12})[\)\]]$/.exec(normalized);
  if (codeFirst) {
    const codeText = codeFirst[1].trim().toLowerCase();
    const name = codeFirst[2].trim();
    if (UNIT_BY_CODE.get(codeText)?.name === name) return UNIT_BY_CODE.get(codeText)!;
  }

  const legacy = UNIT_LEGACY[normalized];
  if (legacy) return UNIT_BY_CODE.get(legacy)!;

  const physical = PHYSICAL_UNITS[lower] ?? PHYSICAL_UNITS[normalized];
  if (physical) {
    return {
      error: `「${raw}」（${physical}）是物理量单位，本轮没有数量换算授权，不能只改标签成 m/kg/l；请按七项标准单位填写（${unitListText()}），或先确认换算口径`,
    };
  }

  return {
    error: `单位「${raw}」不在标准七项内（${unitListText()}）；旧单位 条/件/只/台/张/片/根/块/副/对/批/箱 会自动归并，其余须先归一`,
  };
}

export function kingdeeUnit(unit: string | null | undefined): KingdeeUnitPair | null {
  const resolved = resolveKingdeeUnit(unit);
  return 'code' in resolved ? resolved : null;
}

 
export const KINGDEE_HEADER_DEFAULTS = {
  bomTypeCode: 'MFGBOM',
  bomTypeName: '标准BOM',
  bomGroupCode: '001',
  bomGroupName: '标准BOM',
  productionQty: 1,
  baseQty: 1,
  isCoproduct: '否',
} as const;

 
export const KINGDEE_ENTRY_DEFAULTS = {
  qtyType: '变动',
  childType: '标准件',
  ownerType: '业务组织',
  issueMode: '生产领料',
  stockAlloc: '否',
  backflush: '不倒冲',
  jumpLevel: '否',
  isReplacePlanMM: '否',
  isReplace: '否',
  priority: 0,
  isOptional: '否',
  isSelectable: '否',
  isModifiable: '否',
  isReplaceable: '否',
   
  entryType: '库存',
  replaceShow: '否',
} as const;

export type KingdeeCellValue = { text?: string; number?: number };

export type KingdeeGap = {
  column: string;
  key: string;
  label: string;
  basis: KingdeeBasis;
  action: string;
};

 
export type KingdeeGapImpact = 'blocks_import' | 'wrong_behavior' | 'registry_only';

export type KingdeeFillIn = KingdeeGap & {
   
  requiredByTemplate: boolean;
  impact: KingdeeGapImpact;
   
  verifiedInErp: boolean;
   
  verify: string | null;
};

 
export const KINGDEE_FILL_INS: KingdeeFillIn[] = [
  {
    column: 'D', key: 'number', label: 'BOM编码', basis: 'missing',
    requiredByTemplate: true, impact: 'blocks_import', verifiedInErp: false,
    action: '留空。PLM 不掌握金蝶 BOM 编号规则，不代编、不推测。',
    verify: '金蝶是否允许 BOM 编码留空并自动发号：在测试账套用本文件原样导入一条，看是自动生成 `BOM-xxxxxxxx` 还是报「编码不能为空」。未验证前不得对外称「金蝶会自动发号」。',
  },
  {
    column: 'G', key: 'bomuse', label: 'BOM用途', basis: 'missing',
    requiredByTemplate: true, impact: 'wrong_behavior', verifiedInErp: false,
    action: '留空。批注枚举为自制/委外/报价/组装（逗号分隔，可多选），需按该 BOM 实际用途填写。',
    verify: null,
  },
  {
    column: 'GL', key: 'entryvaliddate', label: '生效时间', basis: 'missing',
    requiredByTemplate: true, impact: 'blocks_import', verifiedInErp: false,
    action: '留空。不得沿用原厂样例的日期——那是样例所属单据的历史配置，与本次 BOM 无关。',
    verify: null,
  },
  {
    column: 'GM', key: 'entryinvaliddate', label: '失效时间', basis: 'missing',
    requiredByTemplate: true, impact: 'blocks_import', verifiedInErp: false,
    action: '留空。有明确停用日才填；无停用计划时按金蝶要求填其默认上限，需办理人在端上确认。',
    verify: null,
  },
];

 
export const KINGDEE_REQUIRED_GAPS = KINGDEE_FILL_INS;

 
export type KingdeeImpactEffect = 'calculation' | 'ownership' | 'classification' | 'evidenced';

export type KingdeeSampleImpact = {
  column: string;
  label: string;
  value: string;
  effect: KingdeeImpactEffect;
  note: string;
};

export const KINGDEE_SAMPLE_IMPACT: KingdeeSampleImpact[] = [
  { column: 'E', label: 'BOM类型.编码', value: 'MFGBOM', effect: 'calculation',
    note: '决定该 BOM 参与制造还是委外业务；类型错会导致业务单据选不到这张 BOM。' },
  { column: 'F', label: 'BOM类型.名称', value: '标准BOM', effect: 'classification',
    note: '与 E 成对的显示名，改名不影响业务判定。' },
  { column: 'H', label: 'BOM分组.编码', value: '001', effect: 'classification',
    note: '分组用于筛选与报表归类，不影响数量计算。' },
  { column: 'I', label: 'BOM分组.名称', value: '标准BOM', effect: 'classification',
    note: '与 H 成对的显示名。' },
  { column: 'BK', label: '生产单位数量', value: '1', effect: 'calculation',
    note: '与 BM 构成「生产单位 : 基本单位」换算。本版按父修订单位输出 BI/BJ，BK/BM 均 1；不做单位换算；若父件存在「1 套 = N 个」，须另行确认后再改。' },
  { column: 'BM', label: '基本单位数量', value: '1', effect: 'calculation',
    note: '与 BK 构成换算分母。单位存在换算关系（1 套 = N 个）时，此项须按实际改，否则 MRP 会按错误基数展开。' },
  { column: 'BL', label: '联副产品', value: '否', effect: 'classification',
    note: '标记是否走联副产品区；本版子项均为投入件，故为否。' },
  { column: 'EH', label: '子项编码.物料属性', value: '（空）', effect: 'classification',
    note: '原厂样例为空，属物料主数据属性，不参与计算。' },
  { column: 'EI', label: '物料版本.编码', value: '（空）', effect: 'evidenced',
    note: '基础表组织配置 `isenablematerialversion=否`（既有双表交付实测），未启用版本管理时该列留空。' },
  { column: 'EJ', label: '物料版本.名称', value: '（空）', effect: 'evidenced',
    note: '与 EI 同源；未启用版本管理时同样留空，不影响展开。' },
  { column: 'GJ', label: '用量：分母', value: '1', effect: 'calculation',
    note: '用量 = 分子/分母。分母 1 表示直接用分子；PLM 的小数用量（如 1.5）写在分子即可，不改分母。' },
  { column: 'GK', label: '用量类型', value: '变动', effect: 'calculation',
    note: '**高风险**。变动=按 BOM 用量随产量线性消耗；固定=每批固定消耗；阶梯=分段。选错会直接算错领料量与成本，须按物料实际消耗特性确认。' },
  { column: 'GR', label: '子项类型', value: '标准件', effect: 'calculation',
    note: '**高风险**。返还件是「产出」而非「消耗」，选错会让物料流向与成本方向完全相反。本版投放的全是投入件。' },
  { column: 'GS', label: '货主类型', value: '业务组织', effect: 'ownership',
    note: '**高风险**。决定物权归属与结算对象；选错会把委外/客户料当自有料。' },
  { column: 'HB', label: '领送料方式', value: '生产领料', effect: 'calculation',
    note: '**高风险**。不领料=不生成领料单、不扣库存；本版按生产领料处理，须确认。' },
  { column: 'HC', label: '备料调拨', value: '否', effect: 'calculation',
    note: '备料调拨=先调拨到线边再领料，影响库存地点与单据链；本版按不调拨处理。' },
  { column: 'HJ', label: '倒冲', value: '不倒冲', effect: 'calculation',
    note: '**高风险**。倒冲=按入库倒算消耗并扣料，影响扣料时点与成本；本版按不倒冲处理。' },
  { column: 'HK', label: '跳层', value: '否', effect: 'calculation',
    note: '批注写明「虚拟件必须勾选跳层」。本版无虚拟件概念，全部填否；若 PLM 以后引入虚拟件，此项必须随之为是，否则下级件不会被展开。' },
  { column: 'HX', label: '选配类型（废弃）', value: '库存', effect: 'classification',
    note: '列名标注废弃但模板仍带 *；写「库存」表示按库存件处理，不参与选配。' },
  { column: 'HO', label: '替代主料', value: '否', effect: 'classification',
    note: '标记该行是否为替代组主料；本版不建替代组，故为否。' },
  { column: 'HP', label: '替代件', value: '否', effect: 'classification',
    note: '无替代件，与 HO 配对使用。' },
  { column: 'HQ', label: '优先级', value: '0', effect: 'classification',
    note: '替代优先级；无替代时无实际作用。' },
  { column: 'HT', label: '选配', value: '否', effect: 'classification',
    note: '标记该子项是否为选配件；本版全部为固定装配件。' },
  { column: 'HU', label: '可选', value: '否', effect: 'classification',
    note: '选配件是否可选；本版无选配件。' },
  { column: 'HV', label: '可修改', value: '否', effect: 'classification',
    note: '下单时是否可改选配；本版无选配件。' },
  { column: 'HW', label: '可替换', value: '否', effect: 'classification',
    note: '是否允许现场替换同组替代件；本版无替代组，故为否。' },
  { column: 'HZ', label: '替代显示', value: '否', effect: 'classification',
    note: '无替代时不显示。' },
];

 
export const KINGDEE_HIGH_RISK = KINGDEE_SAMPLE_IMPACT.filter(
  (item) => item.effect === 'calculation' || item.effect === 'ownership',
);

 
export const KINGDEE_REQUIRED_MAPPED: Array<{ column: string; key: string; label: string; source: string }> = [
  { column: 'B', key: 'createorg.number', label: '创建组织.编码', source: '实例组织配置' },
  { column: 'E', key: 'type.number', label: 'BOM类型.编码', source: '原厂样例 `MFGBOM`（标准BOM）' },
  { column: 'J', key: 'material.number', label: '产品编码.编码', source: '父件 ERP 正式码；无正式码则不出清单' },
  { column: 'BI', key: 'unitid.number', label: '生产单位.编码', source: '单位映射 pcs' },
  { column: 'EE', key: 'entrymaterial.number', label: '子项编码.编码', source: '子件 ERP 正式码' },
  { column: 'GG', key: 'childunitid.number', label: '子项单位.编码', source: '单位映射 pcs' },
  { column: 'GI', key: 'childnumerator', label: '用量：分子', source: 'PLM 子件用量' },
  { column: 'GJ', key: 'childdenominator', label: '用量：分母', source: '固定 1（用量=分子/分母）' },
  { column: 'GK', key: 'entryqtytype', label: '用量类型', source: '原厂样例 `变动`（高风险，见 KINGDEE_SAMPLE_IMPACT）' },
  { column: 'GR', key: 'entrychildtype', label: '子项类型', source: '原厂样例 `标准件`（高风险）' },
  { column: 'GS', key: 'entryownertype', label: '货主类型', source: '原厂样例 `业务组织`（高风险）' },
  { column: 'HB', key: 'entryissuemode', label: '领送料方式', source: '原厂样例 `生产领料`（高风险）' },
  { column: 'HJ', key: 'entryisbackflush', label: '倒冲', source: '原厂样例 `不倒冲`（高风险）' },
  { column: 'HX', key: 'entrytype', label: '选配类型（废弃）', source: '列名标注废弃但模板仍带 *；原厂样例 `库存`' },
];

 
export const KINGDEE_UNMAPPED = [
  {
    field: '位号 / position',
    reason: '236 列中无位号或装配位置字段（已逐列核对技术行与中文行）。位号只保留在 PLM 与 BOM 层级表，不写入金蝶模板。',
  },
  {
    field: 'PLM 永久号 / plm_no',
    reason: '金蝶只认物料编码；PLM 永久号写入会被当作错误编码。仅用于 PLM 侧追溯。',
  },
  {
    field: '成熟度 / maturity',
    reason: '金蝶 BOM 无成熟度列；试制/正式由 BOM 用途与物料版本体现，本版不做映射。',
  },
  {
    field: '历史子版本标记 / historical',
    reason: '金蝶无对应列；历史子版本仅影响 PLM 侧确认流程，导出时以子件当前 ERP 码为准，不另加标记。',
  },
] as const;

export type KingdeeBomLineInput = {
  erpCode: string | null;
  erpName: string;
  name: string;
  spec: string;
  qty: number;
  unit: string;
};

export type KingdeeBomInput = {
  orgCode: string;
  orgName: string;
  parentCode: string | null;
  parentName: string;
  parentSpec: string;
  unitCode: string;
  unitName: string;
   
  parentUnitRaw?: string;
  lines: KingdeeBomLineInput[];
};

export type KingdeeIssue = { column: string; key: string; label: string; message: string };

 
export function buildKingdeeCells(input: KingdeeBomInput): Array<Record<string, KingdeeCellValue>> {
  const rows: Array<Record<string, KingdeeCellValue>> = [];
  input.lines.forEach((line, offset) => {
    const cells: Record<string, KingdeeCellValue> = {};
     
    if (offset === 0) {
      cells.B = { text: input.orgCode };
      cells.C = { text: input.orgName };
       
      cells.E = { text: KINGDEE_HEADER_DEFAULTS.bomTypeCode };
      cells.F = { text: KINGDEE_HEADER_DEFAULTS.bomTypeName };
      cells.H = { text: KINGDEE_HEADER_DEFAULTS.bomGroupCode };
      cells.I = { text: KINGDEE_HEADER_DEFAULTS.bomGroupName };
      cells.J = { text: input.parentCode ?? '' };
      cells.K = { text: input.parentName };
      cells.L = { text: input.parentSpec };
      cells.BI = { text: input.unitCode };
      cells.BJ = { text: input.unitName };
      cells.BK = { number: KINGDEE_HEADER_DEFAULTS.productionQty };
      cells.BL = { text: KINGDEE_HEADER_DEFAULTS.isCoproduct };
      cells.BM = { number: KINGDEE_HEADER_DEFAULTS.baseQty };
    }
     
    cells.EE = { text: line.erpCode ?? '' };
    cells.EF = { text: line.erpName || line.name };
    cells.EG = { text: line.spec };
     
    const childUnit = kingdeeUnit(line.unit);
    cells.GG = { text: childUnit?.code ?? '' };
    cells.GH = { text: childUnit?.name ?? '' };
    cells.GI = { number: line.qty };
    cells.GJ = { number: 1 };
    cells.GK = { text: KINGDEE_ENTRY_DEFAULTS.qtyType };
    cells.GR = { text: KINGDEE_ENTRY_DEFAULTS.childType };
    cells.GS = { text: KINGDEE_ENTRY_DEFAULTS.ownerType };
    cells.HB = { text: KINGDEE_ENTRY_DEFAULTS.issueMode };
    cells.HC = { text: KINGDEE_ENTRY_DEFAULTS.stockAlloc };
    cells.HJ = { text: KINGDEE_ENTRY_DEFAULTS.backflush };
    cells.HK = { text: KINGDEE_ENTRY_DEFAULTS.jumpLevel };
    cells.HO = { text: KINGDEE_ENTRY_DEFAULTS.isReplacePlanMM };
    cells.HP = { text: KINGDEE_ENTRY_DEFAULTS.isReplace };
    cells.HQ = { number: KINGDEE_ENTRY_DEFAULTS.priority };
    cells.HT = { text: KINGDEE_ENTRY_DEFAULTS.isOptional };
    cells.HU = { text: KINGDEE_ENTRY_DEFAULTS.isSelectable };
    cells.HV = { text: KINGDEE_ENTRY_DEFAULTS.isModifiable };
    cells.HW = { text: KINGDEE_ENTRY_DEFAULTS.isReplaceable };
    cells.HX = { text: KINGDEE_ENTRY_DEFAULTS.entryType };
    cells.HZ = { text: KINGDEE_ENTRY_DEFAULTS.replaceShow };
    rows.push(cells);
  });
  return rows;
}

 

 
export function kingdeeSelfCheck(input: KingdeeBomInput): KingdeeIssue[] {
  const issues: KingdeeIssue[] = [];
  if (!input.parentCode) {
    issues.push({ column: 'J', key: 'material.number', label: '产品编码.编码', message: '父件没有 ERP 正式码，不能生成金蝶 BOM 模板' });
  }
  if (!input.unitCode) {
    issues.push({
      column: 'BI', key: 'unitid.number', label: '生产单位.编码',
      message: `父项单位「${input.parentUnitRaw || '空'}」不能映射到七项标准单位（${unitListText()}）；不得用子件单位代替，请先修正父修订单位`,
    });
  }
  if (input.lines.length === 0) {
    issues.push({ column: 'EE', key: 'entrymaterial.number', label: '子项编码.编码', message: '父版本没有任何子项，空 BOM 不能导入金蝶' });
  }
  input.lines.forEach((line, i) => {
    if (!line.erpCode) {
      issues.push({ column: 'EE', key: 'entrymaterial.number', label: '子项编码.编码', message: `第 ${i + 1} 个子项没有 ERP 正式码` });
    }
    if (!(line.qty > 0)) {
      issues.push({ column: 'GI', key: 'childnumerator', label: '用量：分子', message: `第 ${i + 1} 个子项用量不是正数` });
    }
    const childUnit = resolveKingdeeUnit(line.unit);
    if ('error' in childUnit) {
      issues.push({
        column: 'GG', key: 'childunitid.number', label: '子项单位.编码',
        message: `第 ${i + 1} 行子项 ${line.erpCode ?? line.name}：${childUnit.error}；本行不得继承父项单位，请补映射后重导`,
      });
    }
  });
  return issues;
}

 
export function kingdeeFillInCheck(): KingdeeFillIn[] {
  return KINGDEE_FILL_INS.slice();
}
