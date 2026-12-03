import MaterialLibraryV2Page from './MaterialLibraryV2Page';

/**
 * 旧物料库 / 物料台账入口的安全落地（UI-UNIFY）。
 *
 * 两条旧地址（`/materials`、`/ledger`）不再渲染旧页面：
 *  - 不带对象参数：直接进入统一「物料库」，行为与新入口一致；
 *  - 带 `id`（旧整数编号）：**不做按整数 ID 的盲跳**——旧 `materials.id` 与新 `md_material.id`
 *    是两套身份，相同数字不代表同一物料。这里给出明确说明，让用户用名称/规格/PLM 号在物料库检索；
 *  - 后续若接入"旧编号 → 新身份"的唯一映射，再在这里补自动定位；映射不唯一时仍停在本页。
 */
export default function LegacyMaterialEntry({ route }: { route: string }) {
  /**
   * FIX3：旧地址不再单独渲染说明页，而是**直接进入物料库**（同一工作区、同一页签）。
   * 带旧编号时由物料库自己显示一条说明并给「回到物料库」入口——
   * 这样三栏、目录树/属性开关、刷新都保持可用，不会因为一条旧书签换掉整套导航。
   */
  return <MaterialLibraryV2Page route={route} />;
}
