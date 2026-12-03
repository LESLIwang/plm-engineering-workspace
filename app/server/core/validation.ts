import { z } from 'zod';

export const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式应为 YYYY-MM-DD');
export const text = (max = 1000) => z.string().trim().min(1, '不能为空').max(max);
export const optionalText = (max = 1000) => z.string().trim().max(max).nullish();
export const materialNameSchema = text(200).refine((value) => !/[\\/:*?"<>|\[\]{}#%／＼：＊？＂＜＞｜［］｛｝＃％]/.test(value), '物料名包含禁用字符');
export const materialNumberSchema = z.string().regex(/^(03\.\d{5}|01\.\d{4})$/, '料号须为 03.xxxxx 或 01.xxxx');
export const versionSchema = z.string().regex(/^[DT]\d+\.\d+$/, '版本号须为 D1.0 或 T1.0 格式');
export const approvalResultSchema = z.enum(['通过', '驳回']);
export const closureItems = ['新版已发布','行已改','映射已更新','库存有结论','发放已确认','旧版已作废','偏离已处置','工艺文件已同步'] as const;
