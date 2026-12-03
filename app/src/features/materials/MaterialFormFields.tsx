import { Field, Input, Select, Textarea } from '../../components/ui';
import { UOM_OPTIONS, isUomCode, uomLabel, uomOptionLabel } from '../../../shared/uom';

/**
 * 物料表单字段集（**唯一一份**）。
 *
 * 物料台账（`Materials.tsx`）与工作区"目录建料"弹窗共用这里的字段、必填规则与下拉集合，
 * 避免两处各写一份"看起来差不多"的表单——那种重复迟早会一边加字段、一边漏校验。
 *
 * 本组件只负责**渲染与回填**，不做提交、不做错误语义判断：
 * - 必填与分类末级规则由服务端（`createMaterial` / `assertUsableCategory`）最终判定；
 * - `errors` 由调用方给（字段名 → 文案），这样两个入口能各自决定提示时机。
 */

export type MaterialFormValues = {
  code_prefix: string;
  mat_name: string;
  mat_spec: string;
  mat_type: string;
  mat_group_id: string;
  sup_type: string;
  mat_prop: string;
  base_uom: string;
  /**
   * 是否固定资产：'1' 是 / '0' 否 / '' **未确认**（只出现在编辑历史数据时，库里是 NULL）。
   *
   * 为什么要有 ''：三态是业务事实，不是实现细节。历史物料当年没有这个字段，
   * 它的资产身份"没人说过"；把它显示成"否"再整表回传，等于系统替人确认了一次。
   */
  is_fixed_asset: '0' | '1' | '';
  ctrl_level: string;
  drawing_no: string;
  drawing_ver: string;
  brand: string;
  is_key_part: boolean;
  lc_stage: string;
  legacy_code: string;
  reason: string;
};

export const emptyMaterialForm: MaterialFormValues = {
  code_prefix: '1',
  mat_name: '',
  mat_spec: '',
  mat_type: 'STANDARD',
  mat_group_id: '',
  sup_type: 'PURCHASED',
  mat_prop: 'PURCHASE',
  base_uom: 'pcs',
  is_fixed_asset: '0',
  ctrl_level: 'C',
  drawing_no: '',
  drawing_ver: '',
  brand: '',
  is_key_part: false,
  lc_stage: '研发',
  legacy_code: '',
  reason: '',
};

export const CTRL_LEVELS = ['A', 'B', 'C'] as const;
export const LC_STAGES = ['研发', '试制', '量产', '停用', '报废'] as const;

export const CTRL_HINT: Record<string, string> = {
  A: '核心物料（批次+序列号）',
  B: '批次管理（单价>1000元）',
  C: '低价值物料（≤1000元）',
};

export type CategoryOption = {
  id: number;
  parent_id: number | null;
  node_code: string;
  node_name: string;
  /** 服务端算好的"能不能挂料"；有就用它，没有才退回按父子关系推断 */
  selectable?: boolean;
};

/** 只允许挂末级分类：中间层挂料会让「按分类统计」永远说不清归谁 */
export function pickCategoryOptions<T extends CategoryOption>(list: T[]): T[] {
  if (list.some((item) => item.selectable !== undefined)) {
    return list.filter((item) => item.selectable === true);
  }
  const nonLeafIds = new Set(list.map((item) => item.parent_id).filter((id): id is number => id !== null));
  return list.filter((item) => !nonLeafIds.has(item.id));
}

export function MaterialFormFields({
  form,
  onChange,
  errors = {},
  categoryOptions,
  legacyUom,
  showReason = false,
}: {
  form: MaterialFormValues;
  onChange: (next: MaterialFormValues) => void;
  errors?: Record<string, string>;
  categoryOptions: CategoryOption[];
  /**
   * 编辑既有物料时，它**原本**的单位。
   *
   * 为什么需要：老物料里有 `件`/`台`/`L` 这类历史写法，新填只开放 7 项；
   * 若下拉里没有这个值，React 会把选中项显示成空（甚至悄悄落到第一项），
   * 用户以为单位被改了。这里只把"这一条自己的原值"补进选项，
   * 新填仍然只能从 7 项里选。
   */
  legacyUom?: string;
  /** 编辑既有物料时才显示"变更原因" */
  showReason?: boolean;
}) {
  const patch = (part: Partial<MaterialFormValues>) => onChange({ ...form, ...part });

  return (
    <>
      <Field label="财务大类" required error={errors.code_prefix}>
        <Select value={form.code_prefix} onChange={(event) => patch({ code_prefix: event.target.value })}>
          <option value="1">1 生产类物料</option>
          <option value="2">2 外购成品</option>
          <option value="3">3 研发类物料</option>
          <option value="4">4 生产耗材</option>
          <option value="5">5 产成品</option>
          <option value="6">6 工具类</option>
          <option value="7">7 工装类</option>
          <option value="8">8 固定资产</option>
          <option value="9">9 技术服务</option>
        </Select>
      </Field>
      <Field label="物料类型" required>
        <Select value={form.mat_type} onChange={(event) => patch({ mat_type: event.target.value })}>
          <option value="SUITE">销售套件</option>
          <option value="PRODUCT">产品</option>
          <option value="ASSEMBLY">组件</option>
          <option value="MACHINED">机加工件</option>
          <option value="CUSTOM">定制件</option>
          <option value="STANDARD">标准件</option>
          <option value="PCBA">PCBA</option>
          <option value="PCB">PCB</option>
          <option value="ELECTRONIC">电子料</option>
          <option value="HARNESS">线束</option>
          <option value="CONSUMABLE">耗材</option>
          <option value="PACKING">包材</option>
          <option value="SOFTWARE">软件程序</option>
        </Select>
      </Field>
      <Field label="物料名称" required error={errors.mat_name}>
        <Input
          value={form.mat_name}
          onChange={(event) => patch({ mat_name: event.target.value })}
          placeholder="通用名+特征，不含详细规格"
        />
      </Field>
      <Field label="规格型号" required error={errors.mat_spec}>
        <Input
          value={form.mat_spec}
          onChange={(event) => patch({ mat_spec: event.target.value })}
          placeholder="材质、尺寸、型号等（查重键）"
        />
      </Field>
      <Field label="分类节点" required error={errors.mat_group_id}>
        <Select value={form.mat_group_id} onChange={(event) => patch({ mat_group_id: event.target.value })}>
          <option value="">请选择分类</option>
          {categoryOptions.map((item) => (
            <option key={item.id} value={item.id}>
              {item.node_code} {item.node_name}
            </option>
          ))}
        </Select>
      </Field>
      <Field
        label="是否为固定资产"
        required={form.is_fixed_asset !== ''}
        hint={form.is_fixed_asset === '1'
          ? '资产在 ERP 里只能按「外购」建立，供应属性已锁定为采购件；存货类别与业务属性由系统推导。'
          : form.is_fixed_asset === ''
            ? '这条是历史数据，当年没有这一项（显示为「未确认」）。不改它就保持未确认；要改就明确选是或否。'
            : '设备类（研发设备、生产设备、办公资产）选「是」；选了会同时锁定供应属性为采购件。'}
      >
        <Select
          value={form.is_fixed_asset}
          onChange={(event) => {
            const next = event.target.value as '0' | '1' | '';
            // 联动但不静默：选「是」时把供应属性一起改成采购件，并在上方提示原因；
            // 切回「否」不还原用户原来选的属性（避免"我改回去了但值没回来"的困惑）。
            patch(next === '1' ? { is_fixed_asset: next, sup_type: 'PURCHASED' } : { is_fixed_asset: next });
          }}
        >
          {/* 「未确认」只在历史数据上出现：新建立刻就要给明确值，不给"以后再想"的选项 */}
          {form.is_fixed_asset === '' && <option value="">未确认（历史数据，保持原值）</option>}
          <option value="0">否</option>
          <option value="1">是</option>
        </Select>
      </Field>
      <Field label="供应属性" required hint={form.is_fixed_asset === '1' ? '固定资产只能外购，此项已锁定' : undefined}>
        <Select
          value={form.is_fixed_asset === '1' ? 'PURCHASED' : form.sup_type}
          disabled={form.is_fixed_asset === '1'}
          onChange={(event) => patch({ sup_type: event.target.value })}
        >
          <option value="SELF">自制件</option>
          <option value="OUTSOURCED">外协件</option>
          <option value="PURCHASED">采购件</option>
          <option value="CUSTOMER">客供件</option>
        </Select>
      </Field>
      <Field label="物料属性" required>
        <Select value={form.mat_prop} onChange={(event) => patch({ mat_prop: event.target.value })}>
          <option value="SELF">自制</option>
          <option value="SUBCONTRACT">委外</option>
          <option value="PURCHASE">外购</option>
          <option value="PHANTOM">虚拟</option>
          <option value="CONFIGURE">配置件</option>
        </Select>
      </Field>
      <Field
        label="基本单位"
        required
        hint={legacyUom && !isUomCode(legacyUom)
          ? `原单位「${uomLabel(legacyUom)}」保留不变；若确需更换，只能从这 7 项里选。`
          : '新填只开放这 7 项；括号里是对外单据使用的单位代码。'}
      >
        <Select value={form.base_uom} onChange={(event) => patch({ base_uom: event.target.value })}>
          {/* 选项来源是 `shared/uom.ts` 的 7 项，与台账、目录建料、服务端校验同一份 */}
          {legacyUom && !isUomCode(legacyUom) && (
            <option value={legacyUom}>{uomLabel(legacyUom)}（历史单位，保持原值）</option>
          )}
          {UOM_OPTIONS.map((option) => (
            <option key={option.code} value={option.code}>{uomOptionLabel(option)}</option>
          ))}
        </Select>
      </Field>
      <Field label="管控等级" required hint={CTRL_HINT[form.ctrl_level]}>
        <Select value={form.ctrl_level} onChange={(event) => patch({ ctrl_level: event.target.value })}>
          {CTRL_LEVELS.map((item) => <option key={item}>{item}</option>)}
        </Select>
      </Field>
      <Field label="生命周期阶段" required>
        <Select value={form.lc_stage} onChange={(event) => patch({ lc_stage: event.target.value })}>
          {LC_STAGES.map((item) => <option key={item}>{item}</option>)}
        </Select>
      </Field>
      <Field label="图号"><Input value={form.drawing_no} onChange={(event) => patch({ drawing_no: event.target.value })} /></Field>
      <Field label="图号版本"><Input value={form.drawing_ver} onChange={(event) => patch({ drawing_ver: event.target.value })} /></Field>
      <Field label="品牌/供应商"><Input value={form.brand} onChange={(event) => patch({ brand: event.target.value })} /></Field>
      <Field label="旧物料编码"><Input value={form.legacy_code} onChange={(event) => patch({ legacy_code: event.target.value })} /></Field>
      <Field label="是否关键件">
        <Select value={form.is_key_part ? 'true' : 'false'} onChange={(event) => patch({ is_key_part: event.target.value === 'true' })}>
          <option value="false">普通</option>
          <option value="true">关键件</option>
        </Select>
      </Field>
      {showReason && (
        <div className="span-2">
          <Field label="变更原因" hint="修改名称、规格、分类、供应属性、级别、单位时必填">
            <Textarea value={form.reason} onChange={(event) => patch({ reason: event.target.value })} />
          </Field>
        </div>
      )}
    </>
  );
}
