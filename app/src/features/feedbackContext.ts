export type FeedbackSource={materialId:number;revisionId:number;area?:'rd'|'purchase';fileId?:number};
export type FeedbackSnapshot={materialId:number;revisionId:number;area:'rd'|'purchase'|null;fileId:number|null;
  plmNo:string;materialName:string;revisionLabel:string|null;status:string;maturity:string|null;fileName:string|null};
export function feedbackObject(materialId:number|undefined,revisionId:number|undefined,area?:'rd'|'purchase'|null,fileId?:number){
  return materialId&&revisionId?JSON.stringify({materialId,revisionId,area:area??undefined,fileId}):undefined;
}
export function snapshotText(row:FeedbackSnapshot){
  const states:Record<string,string>={draft:'草稿',frozen:'在审冻结',published:'已发布',abandoned:'已作废'};
  return [row.plmNo,row.materialName,row.revisionLabel,states[row.status]??row.status,row.maturity,
    '修订 #'+row.revisionId,row.area==='rd'?'研发资料':row.area==='purchase'?'采购资料':null,
    row.fileName&&row.fileName+'（附件 #'+row.fileId+'）'].filter(Boolean).join(' · ');
}
