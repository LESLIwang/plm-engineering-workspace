export type FlowKind = 'custom' | 'first-release' | 'revision-release' | 'maturity';
/** 发起自定义流程的独立动作权限；办理已指派节点不需要此权限。 */
export const CUSTOM_FLOW_START_PERMISSION = 'workflow.start';
export function canStartCustomFlow(actor: { isAdmin?: boolean | number; permissions?: readonly string[] } | null | undefined) {
  return Boolean(actor && (actor.isAdmin || actor.permissions?.includes(CUSTOM_FLOW_START_PERMISSION)));
}
export interface FlowNode { name: string; roleCode: string }
export interface FlowTemplate {
  id: number; kind: FlowKind; name: string; version: number; nodes: FlowNode[]; fixedSteps: string[];
}
export interface FlowEvent {
  action: 'submit' | 'approve' | 'return'; step: number; actorName: string; at: string; comment: string;
}
export interface FlowInstance {
  id: number; templateId: number; templateName: string; templateVersion: number; kind: FlowKind;
  title: string; note: string; applicantName: string; createdAt: string;
  status: 'pending' | 'approved' | 'returned'; currentStep: number;
  nodes: FlowNode[]; events: FlowEvent[]; businessId: number | null;
}
export interface FlowCatalog { roles: {code: string; name: string}[]; templates: FlowTemplate[] }
export interface FlowQueues { mine: FlowInstance[]; todo: FlowInstance[] }


export type ApplicantProgressEvent = {
  label:string; at:string; actor:string|null; detail:string|null;
};
export interface ApplicantProgress {
  itemId:number; requestNo:string; current:string; handler:string; detail:string|null; events:ApplicantProgressEvent[];
}
