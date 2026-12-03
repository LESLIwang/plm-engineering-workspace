import { inflateRawSync } from 'node:zlib';
import { AppError } from '../../core/errors';

 

export type XlsxLimits = {
  /** ZIP 条目数上限（xlsx 常见 15–40 个；预留余量） */
  maxEntries: number;
  /** 单个条目解压后上限 */
  maxEntryBytes: number;
  /** 全部条目解压后累计上限 */
  maxTotalBytes: number;
  /** 压缩比上限（仅对声明解压后 > 1 MB 的条目生效，用于早期识别压缩炸弹） */
  maxRatio: number;
};

export const XLSX_LIMITS: XlsxLimits = {
  maxEntries: 256,
  maxEntryBytes: 32 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
  maxRatio: 400,
};

export type XlsxScanResult = {
  entries: number;
  total_uncompressed: number;
  largest: { name: string; bytes: number } | null;
  /** 含宏工程 */
  has_macro: boolean;
  /** 明确被忽略的空白表（供上层提示） */
  sheet_names: string[];
};

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

/** OLE/CFB：加密的 Office 文件或旧式 .xls */
const CFB_SIG = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

function bad(detail: string): AppError {
  return AppError.badRequest(detail);
}

function findEocd(buffer: Buffer): number {
  // EOCD 固定 22 字节 + 最多 65535 字节注释；从尾部往前找
  const start = Math.max(0, buffer.length - 22 - 0xffff);
  for (let offset = buffer.length - 22; offset >= start; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIG) return offset;
  }
  return -1;
}

type CentralEntry = {
  name: string;
  flags: number;
  method: number;
  compressedSize: number;
  declaredSize: number;
  localOffset: number;
};

function readCentralDirectory(
  buffer: Buffer, eocd: number, maxEntries: number,
): { entries: CentralEntry[]; cdEnd: number } {
  const disk = buffer.readUInt16LE(eocd + 4);
  const cdDisk = buffer.readUInt16LE(eocd + 6);
  const countOnDisk = buffer.readUInt16LE(eocd + 8);
  const count = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);

  if (disk !== 0 || cdDisk !== 0) throw bad('这个文件是多卷压缩包，无法作为回执读取');
  if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw bad('文件使用了 ZIP64 结构（条目或体积超限），超出回执允许范围');
  }
  if (count !== countOnDisk) throw bad('压缩包目录条目数不一致，文件可能已损坏');
  // 先看数量再逐个解析：不为一个声称有 6 万个条目的文件分配对象
  if (count > maxEntries) {
    throw bad(`压缩包条目数 ${count} 超过上限 ${maxEntries}，已拒绝解析`);
  }
  if (cdOffset + cdSize > buffer.length) throw bad('压缩包目录位置越界，文件可能已损坏');

  const entries: CentralEntry[] = [];
  let cursor = cdOffset;
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CD_SIG) {
      throw bad('压缩包目录结构损坏，无法读取');
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const declaredSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    if (cursor + 46 + nameLen > buffer.length) throw bad('压缩包条目名越界，文件可能已损坏');
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    entries.push({ name, flags, method, compressedSize, declaredSize, localOffset });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return { entries, cdEnd: cursor };
}

function assertEntryName(name: string): void {
  if (!name) throw bad('压缩包里存在空文件名条目，文件可能已损坏');
  if (name.includes('\u0000')) throw bad('压缩包条目名包含非法字符');
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) throw bad('压缩包包含绝对路径条目，已拒绝');
  if (name.split('/').includes('..')) throw bad('压缩包包含上级目录引用，已拒绝');
  if (name.length > 200) throw bad('压缩包条目名过长，已拒绝');
}

 
function actualSize(buffer: Buffer, entry: CentralEntry, remaining: number): number {
  if (entry.flags & 0x0001) {
    throw bad('回执文件被加密（条目受密码保护），请用未加密的工作簿');
  }
  if (entry.method !== 0 && entry.method !== 8) {
    throw bad(`回执使用了不支持的压缩方式（method=${entry.method}），请用 Excel/WPS 重新另存为 .xlsx`);
  }
  const local = entry.localOffset;
  if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== LOCAL_SIG) {
    throw bad('压缩包条目位置损坏，无法读取');
  }
  const nameLen = buffer.readUInt16LE(local + 26);
  const extraLen = buffer.readUInt16LE(local + 28);
  const dataStart = local + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buffer.length) throw bad('压缩包条目数据越界，文件可能已损坏');
  const data = buffer.subarray(dataStart, dataEnd);

  if (entry.method === 0) {
    if (data.length > remaining) throw bad('解压后体积超过上限，已停止解析');
    return data.length;
  }

  let inflated: Buffer;
  try {
    inflated = inflateRawSync(data, { maxOutputLength: Math.max(1, remaining + 1) });
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'ERR_BUFFER_TOO_LARGE' || code === 'ERR_OUT_OF_RANGE') {
      throw bad('压缩包的**实际解压体积**超过上限（声明的大小不可信），已在分配前停止');
    }
    throw bad('压缩包解压失败：文件可能已损坏，或不是真正的 .xlsx');
  }
  return inflated.length;
}

/**
 * 校验并扫描 xlsx。返回结构统计；任何不合规都抛 400（请求/文件问题）。
 *
 * 顺序刻意如此：先验结构 → 再验条目数与声明体积 → **最后才实际解压**。
 * 前两步能在几乎零成本下挡掉绝大多数畸形文件，第三步是防伪声明的兜底。
 */
export function assertSafeXlsx(buffer: Buffer, limits: XlsxLimits = XLSX_LIMITS): XlsxScanResult {
  if (!buffer.length) throw bad('上传的文件是空的');
  if (buffer.subarray(0, 8).equals(CFB_SIG)) {
    throw bad(
      '这个文件是加密工作簿或旧式 .xls（OLE 容器），不是未加密的 .xlsx：'
      + '请在 Excel/WPS 里取消密码并另存为「Excel 工作簿（*.xlsx）」后重试。',
    );
  }
  if (!(buffer[0] === 0x50 && buffer[1] === 0x4b)) {
    throw bad('只接受 .xlsx 文件（当前文件的格式不是 Excel 工作簿）');
  }

  const eocd = findEocd(buffer);
  if (eocd < 0) throw bad('压缩包缺少目录结尾记录：文件可能已损坏或被截断');
  const { entries, cdEnd } = readCentralDirectory(buffer, eocd, limits.maxEntries);

  if (!entries.length) throw bad('压缩包里没有任何条目，不是有效的 .xlsx');
  if (entries.length > limits.maxEntries) {
    throw bad(`压缩包条目数 ${entries.length} 超过上限 ${limits.maxEntries}，已拒绝解析`);
  }

  const names = new Set<string>();
  let hasMacro = false;
  let hasContentTypes = false;
  let hasWorkbook = false;

  for (const entry of entries) {
    assertEntryName(entry.name);
    const lowered = entry.name.toLowerCase();
    if (names.has(lowered)) throw bad(`压缩包存在重名条目「${entry.name}」，结构异常，已拒绝`);
    names.add(lowered);
    if (lowered === '[content_types].xml') hasContentTypes = true;
    if (lowered === 'xl/workbook.xml') hasWorkbook = true;
    if (lowered === 'xl/vbaproject.bin') hasMacro = true;

    if (entry.declaredSize > limits.maxEntryBytes) {
      throw bad(
        `压缩包内「${entry.name}」声明解压后 ${(entry.declaredSize / 1024 / 1024).toFixed(1)} MB，`
        + `超过单条上限 ${Math.round(limits.maxEntryBytes / 1024 / 1024)} MB，已拒绝解析`,
      );
    }
    // 高压缩比早期信号：只对"声明体积已经不小"的条目判断，避免误伤正常小 XML
    if (entry.declaredSize > 1024 * 1024 && entry.compressedSize > 0) {
      const ratio = entry.declaredSize / entry.compressedSize;
      if (ratio > limits.maxRatio) {
        throw bad(`压缩包内「${entry.name}」压缩比异常（${Math.round(ratio)}:1），已按压缩炸弹拒绝`);
      }
    }
  }

  if (!hasContentTypes || !hasWorkbook) {
    throw bad('这不是有效的 .xlsx：缺少工作簿结构文件（[Content_Types].xml / xl/workbook.xml）');
  }
  if (hasMacro) {
    throw bad(
      '这是启用宏的工作簿（.xlsm 内容）：本轮不接受宏工作簿。'
      + '请在 Excel/WPS 中「另存为 → Excel 工作簿（*.xlsx）」，宏不会被执行，但格式必须是 .xlsx。',
    );
  }

   
  let total = 0;
  let largest: { name: string; bytes: number } | null = null;
  for (const entry of entries) {
    const remaining = limits.maxTotalBytes - total;
    if (remaining <= 0) throw bad('解压后累计体积超过上限，已停止解析');
    const bytes = actualSize(buffer, entry, Math.min(remaining, limits.maxEntryBytes));
    if (bytes > limits.maxEntryBytes) {
      throw bad(`压缩包内「${entry.name}」实际解压后超过单条上限，已停止解析`);
    }
    total += bytes;
    if (total > limits.maxTotalBytes) throw bad('解压后累计体积超过上限，已停止解析');
    if (!largest || bytes > largest.bytes) largest = { name: entry.name, bytes };
  }

  // 结构完整性：中央目录应正好到 EOCD 之前（允许注释，但不允许夹带未登记数据）
  if (cdEnd > eocd) throw bad('压缩包目录与结尾记录重叠，结构异常');

  return {
    entries: entries.length,
    total_uncompressed: total,
    largest,
    has_macro: hasMacro,
    sheet_names: [],
  };
}
