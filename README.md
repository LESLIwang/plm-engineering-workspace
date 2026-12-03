# PLM 工程工作区

一台机器人由许多零件组成。图纸改过一版，工程师要知道哪些装配还在用旧版，采购也要拿到与这次下单对应的图纸。PLM 工程工作区围绕这些交接，把物料、版本、BOM、技术资料和审批记录放在同一个工作区里。

**项目状态**　R6 社区版应用源码已按 Apache-2.0 开放。企业数据、账号及专用 ERP 模板由各部署方自行管理。

[本地构建和安装](app/README.md) · [源码许可证](app/LICENSE) · [第三方依赖](app/THIRD-PARTY.md) · [在线演示](https://82.157.193.196/demo/)


## 操作演示

[建料与资料](#物料创建与资料) · [工程 BOM](#搭建工程-bom) · [审批与 ERP](#发布审批与-erp) · [采购下载](#采购下载) · [移交与升版](#维护权与版本) · [2.0 预览与反馈](#工程预览与页面反馈)

每张动图展示一项工作，从选择对象、操作到核对结果。11 项采用真实工作区画面，鼠标轨迹按操作位置重现。两项采购演示重现下载步骤，并实际打开示例 PDF 和 ZIP 核对内容。点击图片可查看原尺寸。

## 物料创建与资料

### 批量建料

从工作簿逐行预览，一次创建一批物料草稿。

[![批量建料的鼠标操作演示](media/batch-materials.gif)](https://raw.githubusercontent.com/LESLIwang/plm-engineering-workspace/main/media/batch-materials.gif)

### 新建一颗物料

填写名称、规格和工程类型，创建后从 Home 继续整理。

[![新建一颗物料的鼠标操作演示](media/single-material.gif)](https://raw.githubusercontent.com/LESLIwang/plm-engineering-workspace/main/media/single-material.gif)

### 上传采购资料

文件归入指定物料版本的采购资料目录。

[![上传采购资料的鼠标操作演示](media/attach.gif)](https://raw.githubusercontent.com/LESLIwang/plm-engineering-workspace/main/media/attach.gif)

### 搭建工程 BOM

向父件草稿批量加入子件，明确每一行的版本和用量。

[![搭建工程 BOM的鼠标操作演示](media/bom.gif)](https://raw.githubusercontent.com/LESLIwang/plm-engineering-workspace/main/media/bom.gif)

## 发布审批与 ERP

### 提交发布申请

按物料永久号加入草稿，提交后本次版本冻结。

[![提交发布申请的鼠标操作演示](media/apply.gif)](https://raw.githubusercontent.com/LESLIwang/plm-engineering-workspace/main/media/apply.gif)

### 办理发布审批

查看提交时的冻结内容，再对当前物料作出审批决定。

[![办理发布审批的鼠标操作演示](media/approve.gif)](https://raw.githubusercontent.com/LESLIwang/plm-engineering-workspace/main/media/approve.gif)

### ERP 表格交接

领取审批通过的物料，导出基础表、回填编码，再生成组织表。PLM 内的表格实际生成，金蝶发号与审核回执采用演示数据。

[![ERP 表格交接的鼠标操作演示](media/erp.gif)](https://raw.githubusercontent.com/LESLIwang/plm-engineering-workspace/main/media/erp.gif)

## 采购下载

### 下载单份采购文件

打开目标版本，只取该物料的一份采购资料。

[![下载单份采购文件的鼠标操作演示](media/purchase-file.gif)](https://raw.githubusercontent.com/LESLIwang/plm-engineering-workspace/main/media/purchase-file.gif)

### 打包下载 BOM 采购资料

从已发布版本一次取齐下级采购文件，ZIP 内按物料分目录。

[![打包下载 BOM 采购资料的鼠标操作演示](media/purchase-zip.gif)](https://raw.githubusercontent.com/LESLIwang/plm-engineering-workspace/main/media/purchase-zip.gif)

## 维护权与版本

### 移交维护权

选择下一位维护人，填写原因后确认移交。

[![移交维护权的鼠标操作演示](media/handover.gif)](https://raw.githubusercontent.com/LESLIwang/plm-engineering-workspace/main/media/handover.gif)

### 从已发布版本升版

从已发布版本发起升版，后续设计修改写入新草稿。

[![从已发布版本升版的鼠标操作演示](media/revise.gif)](https://raw.githubusercontent.com/LESLIwang/plm-engineering-workspace/main/media/revise.gif)

## 工程预览与页面反馈

这两项已部署到公网内测版。内测人员可使用自己的账号，在有权查看的物料版本上体验。

[![PLM 内打开的双零件 STEP 外形预览](media/step-view.png)](#工程预览与页面反馈)

*试用构建实拍，双零件合成装配。可在附件预览中切换等轴和侧视。*

### 查看 STEP 装配外形

打开附件后按需生成等轴和侧视图，大装配列明真实外形、外框和省略件数。

[![查看 STEP 装配外形的鼠标操作演示](media/step.gif)](https://raw.githubusercontent.com/LESLIwang/plm-engineering-workspace/main/media/step.gif)

### 框选反馈配图

点选问题控件，上传截图并框出一行，让管理员准确读到料号和数量。

[![框选反馈配图的鼠标操作演示](media/feedback.gif)](https://raw.githubusercontent.com/LESLIwang/plm-engineering-workspace/main/media/feedback.gif)

## 从一个零件到一套可采购的组件

1. **建料**　工程师在物料库创建零件，也可以从表格批量建料。每颗物料获得永久编号，并在个人 Home 中有自己的物料文件夹。
2. **搭建 BOM**　在父件草稿中加入子件，指定版本与用量。工程树可以逐层展开，也可以反查某个版本用在哪些上级装配中。
3. **提交发布**　维护人补齐采购资料后发起申请，版本随提交冻结。审核员办理审批，物料管理员通过表格与 ERP 交接编码，完成审核确认后发布。
4. **交付采购**　采购可以从单颗物料下载采购资料，也可以从已发布的 BOM 下载整套资料。压缩包按物料分目录，方便核对每份文件的归属。
5. **继续迭代**　修改已发布物料时，工程师从原版本创建新草稿。版本号记录设计变化，T1 样机、T2 试产、T3 量产分别记录供应链成熟度。管理员也可以把维护权移交给下一位同事。

## 现在能体验到什么

| 工作区 | 典型操作 |
| --- | --- |
| Home、物料库、公共资料库 | 在工程树与表格之间定位对象，打开物料抽屉，查看版本、资料和 ERP 编码 |
| BOM 与采购资料 | 核对指定版本、对照层级、导出层级 Excel 或 ERP 模板，按物料打包采购图纸 |
| 流程中心 | 发起发布，跟踪审批进度，按岗位处理待办 |
| 管理与追溯 | 管理角色权限和维护权，查询下载审计，备份数据库与附件 |

## 后续开放计划

在线演示使用独立的演示环境。请使用合成样件体验各项操作。

欢迎在 Issues 中讨论公开的使用场景和建议。举例时请使用虚构物料和演示数据，避免上传企业图纸、真实料号清单或账号信息。
