# PLM 工程工作区社区版

社区版提供可自行构建的 Web 前端与 Node.js/SQLite 服务端，包括物料版本、工程 BOM、发布及成熟度流程、采购资料包完整性核验、历史交付、受影响装配查询、文件权限和下载审计。仓库中的程序源码使用 [Apache License 2.0](LICENSE)。

## 在自己的电脑运行

安装 Node.js 22（验证版本 22.23.4）和 npm。首次安装需联网获取 npm 依赖。使用应用目录同级或其他位置的空目录保存数据库、附件与备份。项目内禁止放业务数据。

在本目录执行：

```sh
npm ci
npm run build
```

Windows PowerShell 7：

```powershell
$env:PLM_PILOT_DATA = Join-Path $env:LOCALAPPDATA 'plm-community-data'
$env:PLM_PILOT_PORT = '8492'
$env:PLM_INITIAL_ADMIN_PASSWORD = Read-Host '设置初始管理员口令' -MaskInput
try { npm start } finally { Remove-Item Env:PLM_INITIAL_ADMIN_PASSWORD -ErrorAction SilentlyContinue }
```

Linux/macOS 的 Bash：

```bash
export PLM_PILOT_DATA="$HOME/plm-community-data"
export PLM_PILOT_PORT=8492
read -rs -p 'Initial administrator password: ' PLM_INITIAL_ADMIN_PASSWORD
echo
export PLM_INITIAL_ADMIN_PASSWORD
npm start
unset PLM_INITIAL_ADMIN_PASSWORD
```

打开 [本机工作区](http://127.0.0.1:8492/)。首次使用账号 `admin` 与自己设置的口令登录，并按提示修改密码。初始口令须为 12–72 位并包含字母和数字。管理员从账号管理创建其他账号并分配角色。后续启动只需设置同一数据目录与端口，已有账号口令保持原值。将口令保存在自己的凭据管理器中。

本服务默认只监听回环地址。面向其他设备部署时，请自行配置 HTTPS 反向代理和访问范围。初次运行应使用空目录；社区版采用独立数据库标识。

## 自定义与数据交接

工程分类及编号示例在 `shared/material-classify/`。ERP 组织示例在 `shared/organization.json`，财务分类和导出映射需由采用者根据实际 ERP 确认。运行 `npm run example:export -- ./example.xlsx` 可以生成一份含物料、组织、工程 BOM 的通用工作簿；它只用于人工交接。系统内亦可按 BOM 导出层级 Excel。

企业专用清洗批次、真实账号与数据库、原始图纸、原厂 ERP Excel、第三方 CAD/Office 程序均未打包。专用 ERP 模板导出须自行取得适用版本的授权模板，按照 `server/features/material-md/erp-template.ts` 规定的布局放在 `server/assets/erp/`，并先在测试账套验证。仓库不内置金蝶生产连接。离线 Office、PDF 多页及 STEP 外形转换依赖操作系统和本地可选转换器，见 [第三方说明](THIRD-PARTY.md)。未配置时，转换类预览受限，既有权限下的原件下载仍可用。

服务通过 `GET /ready` 提供就绪信息，数据存于所选私有目录。源码、展示素材和第三方程序的授权范围见 [授权说明](THIRD-PARTY.md)。
