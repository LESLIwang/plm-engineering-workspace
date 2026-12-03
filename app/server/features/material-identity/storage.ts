 
import { MaterialIdentityError, miError } from './errors';

/** better-sqlite3 的基础码与 6 个扩展码（8 | n<<8） */
const READONLY_CODES = new Set([
  'SQLITE_READONLY',
  'SQLITE_READONLY_RECOVERY',
  'SQLITE_READONLY_CANTLOCK',
  'SQLITE_READONLY_ROLLBACK',
  'SQLITE_READONLY_DBMOVED',
  'SQLITE_READONLY_CANTINIT',
  'SQLITE_READONLY_DIRECTORY',
]);

const READONLY_ERRNOS = new Set([8, 264, 520, 776, 1032, 1288, 1544]);

/** 判定是否为"连接只读"这一类错误（含 better-sqlite3 把扩展码放在 errno 的情况） */
export function isDatabaseReadonly(error: unknown): boolean {
  const value = error as { code?: string; errno?: number; message?: string } | null;
  if (!value) return false;
  if (value.code && READONLY_CODES.has(value.code)) return true;
  if (typeof value.errno === 'number' && READONLY_ERRNOS.has(value.errno)) return true;
  return typeof value.message === 'string' && /readonly database|read-only database/i.test(value.message);
}

/**
 * 把只读错误映射成 `MI_DB_READONLY`；其它错误**原样返回**（不吞、不改写）。
 * 幂等：已是 `MaterialIdentityError` 时不再包装，避免把业务码改成数据库码。
 */
export function mapStorageError(error: unknown): unknown {
  if (error instanceof MaterialIdentityError) return error;
  if (!isDatabaseReadonly(error)) return error;

  const value = error as { code?: string; errno?: number };
  return miError(
    'MI_DB_READONLY',
    '本次写入受阻，请保留原请求标识，由系统核对处理状态；需管理员检查数据库',
    [
      {
        field: 'database',
        message: '连接处于只读状态，写入被拒绝（可能是只读降级、文件/目录权限或磁盘只读）',
      },
      { field: 'sqlite', message: `code=${value.code ?? '(none)'} errno=${value.errno ?? '(none)'}` },
      {
        field: 'status',
        message: '不承诺本次任何写入的提交结果：独立预留事务可能已提交，业务事务可能已回滚',
      },
      {
        field: 'retry',
        message: '不要在业务代码里盲目重试或自动重连；由运维核查后按原请求标识重放，幂等会复用已预留的号',
      },
      {
        field: 'admin',
        message: '需管理员核查库文件与所在目录权限、以及连接状态；不排除条件修复后同一连接可写',
      },
    ],
  );
}
