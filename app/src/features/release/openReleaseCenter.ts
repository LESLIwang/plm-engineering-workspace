import { useTabs } from '../../components/tabs';

/** 物料树和物料页保留当前选中对象，使用页签模型打开同一个流程中心。 */
export function useStartMaterialRelease() {
  const { open } = useTabs();
  return (materialId: number | null | undefined) => {
    if (!materialId) return;
    open({ kind: 'page', title: '流程中心', route: '/release-center?action=release&materialId=' + materialId, closable: true });
  };
}
