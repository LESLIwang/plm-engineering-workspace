/**
 * 轻量预览的进程间契约与限额。
 *
 * 业务进程只做「权限 + 取原件 + 交付」，**解析一律在独立子进程**里完成：
 * 子进程崩溃、超时、超内存都被父进程结束并释放，业务服务不受影响。
 * 这里的类型同时被父进程、子进程与测试引用，保持零副作用。
 */

export type PreviewSource = {
  materialId: number | null;
  revisionId: number | null;
  revisionLabel: string | null;
  revisionStatus: string;
  fileId: number;
  name: string;
  ext: string;
  size: number;
  area: string;
};

export type PreviewBlock =
  | { type: 'p'; text: string; heading?: boolean }
  | { type: 'img'; src: string; alt: string };

/**
 * 原件访问口径（A 的第 1 条裁决）：
 *  - `read`      能否看**派生视图**（沿用 contentRightsOf 的 visible）；
 *  - `download`  能否取**原件字节**（沿用同区的 download 权）；
 *  - `inlineOriginal` 本窗口是否内嵌原件（PDF/图片），只有 download 才为 true；
 *  - `restrictedReason` 无原件权时的原因，界面直接显示，不自己猜。
 */
export type PreviewAccess = {
  read: boolean;
  download: boolean;
  inlineOriginal: boolean;
  restrictedReason: string | null;
};

export type PreviewDwgPath = { pts: number[]; closed: boolean; layer: string };
export type PreviewDwgLayer = { name: string; count: number; bounds: [number, number, number, number] };

export type PreviewStepRepresentative = {
  name: string;
  path: string;
  size: [number, number, number];
  color: string;
  representation: 'mesh' | 'bounds';
};

 
export type PreviewStepDisplay = {
  mode: 'full' | 'overview';
  coverage: 'complete' | 'partial';
  /** 本次实际纳入统计和总览的源零件数；partial 时只代表已覆盖部分 */
  sourcePartCount: number;
  sourcePartCountExact: boolean;
  sourceTriangleCount: number;
  sourceTriangleCountExact: boolean;
  /** 使用原网格的源零件数（可打包进多个输出批次） */
  meshPartCount: number;
   
  proxyPartCount: number;
  /** 返回给画布的输出批次数，不超过 maxStepParts */
  outputPartCount: number;
  outputTriangleCount: number;
  /** 极端件数时未纳入本次总览的已发现零件数 */
  omittedPartCount: number;
  sourceScanLimit: number;
  representatives: PreviewStepRepresentative[];
};

/** STEP 零件：一个带网格的节点；装配节点只作为 `path` 前缀，不单独成为零件 */
export type PreviewStepPart = {
  id: number;
  name: string;
  /** 从根到本件的路径，例如 "ASM-TWO-PART / A-LB" */
  path: string;
  depth: number;
  color: string;
  /** [minX,minY,minZ,maxX,maxY,maxZ]，单位毫米，装配坐标 */
  bbox: [number, number, number, number, number, number];
  size: [number, number, number];
  triangles: number;
  vertices: number;
   
  sourceParts?: number;
   
  representation?: 'mesh' | 'bounds' | 'mixed';
  /** 三角网格：position 每 3 个数一个点，index 每 3 个数一个面 */
  position: number[];
  index: number[];
};

export type PreviewManifest =
  | {
    kind: 'pdf'; source: PreviewSource; access: PreviewAccess;
    /** 仅 access.inlineOriginal=true 时给出；只读账号没有这个地址 */
    streamUrl?: string;
    pageCount: number | null;
    /** 受限账号也能读取的逐页 PNG；下载账号可与原件通道并存。 */
    pagePreview?: import('./pdf-pages-bridge.ts').PdfPagePreviewDescriptor;
    /** 只读账号拿不到原件：给清楚受限状态，而不是空 iframe */
    restricted?: boolean;
    note: string;
  }
  | {
    kind: 'image'; source: PreviewSource; access: PreviewAccess;
    streamUrl?: string;
    restricted?: boolean;
    note: string;
  }
  | {
    kind: 'docx'; source: PreviewSource; access: PreviewAccess;
    pages: PreviewBlock[][]; pageCount: number; imageCount: number;
    truncation: string[]; note: string;
  }
  | {
    kind: 'pptx'; source: PreviewSource; access: PreviewAccess;
    slides: Array<{ index: number; title: string | null; lines: string[]; images: string[] }>;
    truncation: string[]; note: string;
  }
  | {
    kind: 'xlsx'; source: PreviewSource; access: PreviewAccess;
    sheets: Array<{ name: string; rows: string[][]; truncated: boolean }>;
    truncation: string[]; note: string;
  }
  | {
    kind: 'dwg'; source: PreviewSource; access: PreviewAccess;
    version: string; release: string; units: string;
    /** 全图范围（含图框）；CAD 坐标，Y 向上 */
    bounds: [number, number, number, number];
    sheet: { width: number; height: number };
    /** 不含 Title / Center 图层：零件本体范围 */
    partBounds: [number, number, number, number] | null;
    titleBounds: [number, number, number, number] | null;
    layers: PreviewDwgLayer[];
    paths: PreviewDwgPath[];
    entityCount: number; primitiveCount: number; pointCount: number;
    typeCounts: Record<string, number>;
    warnings: string[]; skipped: Record<string, number>;
    truncated: string[];
    note: string;
  }
  | {
    kind: 'step'; source: PreviewSource; access: PreviewAccess;
    units: 'mm';
    /** 文件内部声明的长度单位（从 STEP 文本读出，不是从文件名猜）；显示一律换算成 mm */
    declaredUnits: string;
    schema: string;
    /** [minX,minY,minZ,maxX,maxY,maxZ]，装配坐标（毫米） */
    bounds: [number, number, number, number, number, number];
    size: [number, number, number];
    parts: PreviewStepPart[];
    partCount: number; triangleCount: number; vertexCount: number;
    maxDepth: number; nodeCount: number;
    display: PreviewStepDisplay;
    truncated: string[]; warnings: string[];
    note: string;
  }
  | { kind: 'unsupported'; source: PreviewSource; access: PreviewAccess; reason: string; reasonCode?: string; canDownload: boolean }
  /** 体量/耗时/并发限额命中：不是格式不支持，也不是文件损坏 */
  | { kind: 'limited'; source: PreviewSource; access: PreviewAccess; reason: string; reasonCode?: string; canDownload: boolean };

type PreviewManifestJob = {
  op: 'pdf' | 'office' | 'dwg' | 'step';
  filePath: string;
  source: PreviewSource;
  /** 仅用于拼装返回结构（是否内嵌原件由父进程决定），子进程不做权限判断 */
  access: PreviewAccess;
  limits: PreviewLimits;
};

/** PDF 页任务只接收父进程已授权并核实存在的服务端路径。 */
export type PdfPagesWorkerJob =
  | { op: 'pdf-pages-info'; filePath: string; limits: PreviewLimits }
  | { op: 'pdf-pages-page'; filePath: string; page: number; limits: PreviewLimits };

/** 父进程交给子进程的一次解析任务；路径由父进程解析并核实存在 */
export type PreviewJob = PreviewManifestJob | PdfPagesWorkerJob;

export type PdfPagesWorkerPayload =
  | { kind: 'info'; info: import('./pdf-pages.ts').PdfPageInfo }
  | {
    kind: 'page';
    image: Omit<import('./pdf-pages.ts').PdfPageImage, 'bytes'> & {
      /** 子进程不能直接通过 JSON/IPC 传 Buffer；父进程解码后恢复为 PNG 字节。 */
      bytesBase64: string;
    };
  };

export type PreviewWorkerResult =
  | { ok: true; manifest: PreviewManifest }
  | { ok: true; pdfPages: PdfPagesWorkerPayload }
  | {
    ok: false; reason: string; limited: boolean; reasonCode?: string;
    /** 由已裁剪的 PdfPageError 还原，不携带命令、路径或底层输出。 */
    pdfPagesError?: { code: string; status: 422 | 503 | 504 };
  };

/**
 * 限额。全部可用环境变量调小，便于在正常样件上登记边界（不用破坏性输入）。
 *
 * | 变量 | 默认 |
 * |---|---|
 * | PLM_PREVIEW_MAX_INPUT_BYTES       | 40 MB |
 * | PLM_PREVIEW_MAX_ENTRIES           | 512 个压缩包条目 |
 * | PLM_PREVIEW_MAX_ENTRY_BYTES       | 16 MB（单个解压后） |
 * | PLM_PREVIEW_MAX_TOTAL_BYTES       | 96 MB（累计解压后） |
 * | PLM_PREVIEW_TIMEOUT_MS            | 12000 |
 * | PLM_PREVIEW_CONCURRENCY           | 2 |
 * | PLM_PREVIEW_QUEUE                 | 8 |
 */
export type PreviewLimits = {
  maxInputBytes: number;
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalUncompressed: number;
  maxWallMs: number;
  concurrency: number;
  maxQueue: number;
  queueWaitMs: number;
  maxImages: number;
  maxImageBytes: number;
  maxTextChars: number;
  maxDocxPages: number;
  maxDocxParagraphs: number;
  maxXlsxSheets: number;
  maxXlsxRows: number;
  maxXlsxCols: number;
  maxXlsxCells: number;
  maxPptxSlides: number;
  /** DWG：展开块后最多处理多少个实体 / 输出图元 / 点 */
  maxDwgEntities: number;
  maxDwgPrimitives: number;
  maxDwgPoints: number;
  maxDwgBlockDepth: number;
  /** STEP：装配展开后最多多少个带网格零件 / 三角面 / 嵌套层数 */
  maxStepParts: number;
  maxStepTriangles: number;
  maxStepDepth: number;
  /** 总览最多扫描的实例数；超过时只返回前 N 个并明确标成 partial */
  maxStepSources: number;
  /** 子进程堆上限（MB）；超了由 V8 自行中止，父进程按异常退出处理 */
  workerHeapMb: number;
};

const MB = 1024 * 1024;

export const DEFAULT_PREVIEW_LIMITS: PreviewLimits = {
  maxInputBytes: 40 * MB,
  maxEntries: 512,
  maxEntryBytes: 16 * MB,
  maxTotalUncompressed: 96 * MB,
  maxWallMs: 12000,
  concurrency: 2,
  maxQueue: 8,
  queueWaitMs: 15000,
  maxImages: 24,
  maxImageBytes: 4 * MB,
  maxTextChars: 400_000,
  maxDocxPages: 200,
  maxDocxParagraphs: 6000,
  maxXlsxSheets: 20,
  maxXlsxRows: 200,
  maxXlsxCols: 40,
  maxXlsxCells: 6000,
  maxPptxSlides: 100,
  maxDwgEntities: 20000,
  maxDwgPrimitives: 5000,
  maxDwgPoints: 100000,
  maxDwgBlockDepth: 16,
  maxStepParts: 120,
  maxStepTriangles: 30000,
  maxStepDepth: 16,
  maxStepSources: 1800,
  workerHeapMb: 256,
};

function intFromEnv(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

export function previewLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): PreviewLimits {
  return {
    ...DEFAULT_PREVIEW_LIMITS,
    maxInputBytes: intFromEnv(env, 'PLM_PREVIEW_MAX_INPUT_BYTES', DEFAULT_PREVIEW_LIMITS.maxInputBytes),
    maxEntries: intFromEnv(env, 'PLM_PREVIEW_MAX_ENTRIES', DEFAULT_PREVIEW_LIMITS.maxEntries),
    maxEntryBytes: intFromEnv(env, 'PLM_PREVIEW_MAX_ENTRY_BYTES', DEFAULT_PREVIEW_LIMITS.maxEntryBytes),
    maxTotalUncompressed: intFromEnv(env, 'PLM_PREVIEW_MAX_TOTAL_BYTES', DEFAULT_PREVIEW_LIMITS.maxTotalUncompressed),
    maxWallMs: intFromEnv(env, 'PLM_PREVIEW_TIMEOUT_MS', DEFAULT_PREVIEW_LIMITS.maxWallMs),
    concurrency: intFromEnv(env, 'PLM_PREVIEW_CONCURRENCY', DEFAULT_PREVIEW_LIMITS.concurrency),
    maxQueue: intFromEnv(env, 'PLM_PREVIEW_QUEUE', DEFAULT_PREVIEW_LIMITS.maxQueue),
    maxImages: intFromEnv(env, 'PLM_PREVIEW_MAX_IMAGES', DEFAULT_PREVIEW_LIMITS.maxImages),
    maxImageBytes: intFromEnv(env, 'PLM_PREVIEW_MAX_IMAGE_BYTES', DEFAULT_PREVIEW_LIMITS.maxImageBytes),
    maxTextChars: intFromEnv(env, 'PLM_PREVIEW_MAX_TEXT_CHARS', DEFAULT_PREVIEW_LIMITS.maxTextChars),
    maxDwgEntities: intFromEnv(env, 'PLM_PREVIEW_MAX_DWG_ENTITIES', DEFAULT_PREVIEW_LIMITS.maxDwgEntities),
    maxDwgPrimitives: intFromEnv(env, 'PLM_PREVIEW_MAX_DWG_PRIMITIVES', DEFAULT_PREVIEW_LIMITS.maxDwgPrimitives),
    maxDwgPoints: intFromEnv(env, 'PLM_PREVIEW_MAX_DWG_POINTS', DEFAULT_PREVIEW_LIMITS.maxDwgPoints),
    maxDwgBlockDepth: intFromEnv(env, 'PLM_PREVIEW_MAX_DWG_BLOCK_DEPTH', DEFAULT_PREVIEW_LIMITS.maxDwgBlockDepth),
    maxStepParts: intFromEnv(env, 'PLM_PREVIEW_MAX_STEP_PARTS', DEFAULT_PREVIEW_LIMITS.maxStepParts),
    maxStepTriangles: intFromEnv(env, 'PLM_PREVIEW_MAX_STEP_TRIANGLES', DEFAULT_PREVIEW_LIMITS.maxStepTriangles),
    maxStepDepth: intFromEnv(env, 'PLM_PREVIEW_MAX_STEP_DEPTH', DEFAULT_PREVIEW_LIMITS.maxStepDepth),
    maxStepSources: intFromEnv(env, 'PLM_PREVIEW_MAX_STEP_SOURCES', DEFAULT_PREVIEW_LIMITS.maxStepSources),
    workerHeapMb: intFromEnv(env, 'PLM_PREVIEW_WORKER_HEAP_MB', DEFAULT_PREVIEW_LIMITS.workerHeapMb),
  };
}

/**
 * 解析阶段的“可预期拒绝”：限额与格式问题都走它，不算 500。
 * `kind=limit` 会在界面上说“超出预览上限”；`kind=invalid` 说“这份文件读不出来”。
 */
export class PreviewProblem extends Error {
  /** code 用于界面区分“格式本来就不支持”和“读取器没启用/配置无效”，不靠匹配文案 */
  constructor(public kind: 'limit' | 'invalid', message: string, public code?: string) {
    super(message);
    this.name = 'PreviewProblem';
  }
}

export function limitProblem(message: string): PreviewProblem {
  return new PreviewProblem('limit', message);
}

export function invalidProblem(message: string): PreviewProblem {
  return new PreviewProblem('invalid', message);
}
