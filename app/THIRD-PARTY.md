# 第三方软件与发行边界

应用源码按本目录 Apache-2.0 授权。README 所引用的仓库展示动图与截图为单独的项目展示资料。各 npm 包的原始版权、许可和声明由原包提供，安装时一并取得；本发行不提交依赖目录、前端构建物或第三方二进制。

| 直接依赖 | 锁定版本 | 上游声明 |
|---|---|---|
| @vitejs/plugin-react | 5.2.0 | MIT |
| archiver | 5.3.2 | MIT |
| better-sqlite3 | 12.11.1 | MIT |
| cors | 2.8.6 | MIT |
| exceljs | 4.4.0 | MIT |
| express | 4.22.3 | MIT |
| helmet | 8.3.0 | MIT |
| jszip | 3.10.2 | (MIT OR GPL-3.0-or-later) |
| lucide-react | 0.468.0 | ISC |
| multer | 2.5.0 | MIT |
| pino | 9.14.0 | MIT |
| pino-http | 10.5.0 | MIT |
| react | 19.3.1 | MIT |
| react-dom | 19.3.1 | MIT |
| typescript | 5.9.3 | Apache-2.0 |
| vite | 7.3.7 | MIT |
| zod | 4.6.7 | MIT |

所有传递依赖和完整性摘要列在 package-lock.json。构建前端分发自己的二进制包时，请保留所捆绑第三方组件要求的声明。

可选阅读器由部署方单独安装和授权。Office 转换依赖 LibreOffice，PDF 工具使用 Poppler；STEP 外形预览需配置 OCCT Import JS 阅读器目录（PLM_STEP_READER_ROOT）和带 Pillow 的 Python（PLM_CAD_PYTHON）。各阅读器、字体、CAD 内核与云服务受各自条款约束。此仓库不提供 Teamcenter、商业 CAD 桌面客户端、厂商私有模板或外部服务账号。
