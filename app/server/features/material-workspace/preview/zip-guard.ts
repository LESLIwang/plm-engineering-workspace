/**
 * 压缩包前置检查（不解压）。
 *
 * 只读中央目录：条目数、单个解压后大小、累计解压后大小。
 * 这样 ZIP 炸弹在 `JSZip.loadAsync` 之前就被拒，不会先把内存吃满再判断。
 * 只做“读数与限额”，不写盘、不执行任何内容。
 */
import { invalidProblem, limitProblem, type PreviewLimits } from './types';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;

export type ZipGuardResult = {
  entries: number;
  maxEntryBytes: number;
  totalUncompressed: number;
  /** 前若干个条目名，仅用于诊断，不参与路径拼接 */
  names: string[];
};

function humanBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
  if (bytes >= 1024) return `${Math.round((bytes / 1024) * 10) / 10} KB`;
  return `${bytes} B`;
}

export function guardZip(buffer: Buffer, limits: PreviewLimits): ZipGuardResult {
  let eocd = -1;
  const floor = Math.max(0, buffer.length - 65_557);
  for (let index = buffer.length - 22; index >= floor; index -= 1) {
    if (buffer.readUInt32LE(index) === EOCD_SIGNATURE) { eocd = index; break; }
  }
  if (eocd < 0) {
    throw invalidProblem('这个文件不是有效的 Office 压缩包（找不到目录尾），可能已损坏或扩展名与实际格式不符');
  }

  const declared = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (declared === 0xffff || centralOffset === 0xffffffff || centralSize === 0xffffffff) {
    throw limitProblem('这是 ZIP64 压缩包，超出预览解析上限（预览只支持普通 OOXML 包）');
  }
  if (centralOffset + centralSize > buffer.length) {
    throw invalidProblem('这个文件的目录区不完整，可能已损坏');
  }

  let position = centralOffset;
  let entries = 0;
  let maxEntryBytes = 0;
  let totalUncompressed = 0;
  const names: string[] = [];

  while (position + 46 <= buffer.length && buffer.readUInt32LE(position) === CENTRAL_SIGNATURE) {
    const uncompressed = buffer.readUInt32LE(position + 24);
    const nameLength = buffer.readUInt16LE(position + 28);
    const extraLength = buffer.readUInt16LE(position + 30);
    const commentLength = buffer.readUInt16LE(position + 32);
    if (uncompressed === 0xffffffff) {
      throw limitProblem('压缩包内有 ZIP64 条目，超出预览解析上限');
    }
    entries += 1;
    totalUncompressed += uncompressed;
    if (uncompressed > maxEntryBytes) maxEntryBytes = uncompressed;
    if (names.length < 40) {
      names.push(buffer.toString('utf8', position + 46, position + 46 + Math.min(nameLength, 120)));
    }

    if (entries > limits.maxEntries) {
      throw limitProblem(
        `压缩包条目超过预览上限：本包已超过 ${limits.maxEntries} 个条目（当前上限由管理员配置为 ${limits.maxEntries}）`,
      );
    }
    if (uncompressed > limits.maxEntryBytes) {
      throw limitProblem(
        `压缩包内有单个条目解压后为 ${humanBytes(uncompressed)}，超过单项上限 ${humanBytes(limits.maxEntryBytes)}`,
      );
    }
    if (totalUncompressed > limits.maxTotalUncompressed) {
      throw limitProblem(
        `压缩包累计解压后为 ${humanBytes(totalUncompressed)}，超过累计上限 ${humanBytes(limits.maxTotalUncompressed)}`,
      );
    }

    position += 46 + nameLength + extraLength + commentLength;
  }

  if (entries === 0) throw invalidProblem('这个压缩包没有可读条目，可能已损坏');
  return { entries, maxEntryBytes, totalUncompressed, names };
}
