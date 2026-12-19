# Aether 数据分析工作台

Aether 是一款在 Windows 本机运行的数据分析工具。导入一张表，写 SQL 汇总数据，直接用查询结果绘图，再把图表和结论导出为报告。数据集、查询、图表和报告都保存在同一个项目里，可以回到之前的版本复查。

**[下载 Windows x64 安装包](https://github.com/TaLettre/aether-workbench/releases/download/v2.2.0/Aether-2.2.0-win-x64-setup.exe)** · [下载 v2.2.0 源码](https://github.com/TaLettre/aether-workbench/releases/download/v2.2.0/Aether-2.2.0-source.zip) · [版本说明与校验文件](https://github.com/TaLettre/aether-workbench/releases/tag/v2.2.0)

![年度销售看板，按区域、品类、商品和渠道展示销售额](docs/screenshots/dashboard.png)

同一份年度订单可以从四个角度查看。华东的销售额最高，数码产品占全年销售额的 60.93%，三个渠道的销售额占比接近。[查看深色模式](docs/screenshots/dashboard-dark.png)

## 安装与第一次分析

1. 在 Windows x64 上运行 `Aether-2.2.0-win-x64-setup.exe`。桌面版需要 Microsoft Edge WebView2 运行时，缺少时安装程序可能需要联网下载。无需单独安装 Python、Node.js 或数据库服务。
2. 打开 Aether，选择「新建项目」，再用「导入数据」打开 CSV、XLSX 或 Parquet 文件。检查日期和金额列的类型，确认后导入。
3. 选中数据集，在「SQL 查询」里按 `Ctrl+Enter` 运行查询。点击「使用结果」可以生成图表、撰写报告、继续查询或使用 Python 分析。
4. 在图表中选择「加入仪表盘」组合多张图，或选择「生成报告」补充分析结论。报告支持 PDF、Word、HTML 和 Markdown 格式。

安装程序未做数字签名。下载后可在文件所在目录运行以下命令，将结果与 [SHA256SUMS-2.2.0.txt](https://github.com/TaLettre/aether-workbench/releases/download/v2.2.0/SHA256SUMS-2.2.0.txt) 中同名文件的值核对。

```powershell
Get-FileHash .\Aether-2.2.0-win-x64-setup.exe -Algorithm SHA256
```

## 实测示例

### 哪个月销售额最高？

以下截图使用 2025 年的 **1,200 条合成订单**。按月汇总后得到 12 行，4 月销售额最高，为 **50,093.10**。点击图片可查看完整界面。

| 在 DuckDB 中按月汇总 | 用查询结果生成趋势图 |
| :---: | :---: |
| [![SQL 编辑器和 12 个月的订单汇总结果](docs/screenshots/monthly-sql.png)](docs/screenshots/monthly-sql.png) | [![2025 年月度销售额面积图，4 月达到峰值](docs/screenshots/monthly-trend.png)](docs/screenshots/monthly-trend.png) |

在本地 SQL 编辑器中，`data` 代表当前数据集。如果每行是一笔订单，且「下单日期」为日期类型、「销售额」为数值类型，可以运行下面的查询。使用自己的表时，请替换对应列名。

```sql
SELECT
    strftime("下单日期", '%Y-%m') AS "月份",
    COUNT(*) AS "订单数",
    ROUND(SUM("销售额"), 2) AS "销售总额"
FROM data
GROUP BY 1
ORDER BY 1;
```

选择「使用结果 → 生成图表」，用「月份」作横轴、「销售总额」作纵轴，即可复现上图的分析过程。

### 月度与品类汇总能否对上？

在 Agent 中提出「请比较月度趋势和品类销售额，核对全年总计并生成报告」。本次实测中，12 个月的销售额合计与 4 个品类的销售额合计均为 **549,087.00**。两张图分别统计了同一批订单，不能把两张图的总额相加。

![Aether 的品类销售额报告及右侧 Agent 统计核验记录](docs/screenshots/agent-report.png)

### 如何查询外部数据库？

连接 MySQL、PostgreSQL、SQLite 或 DuckDB 后，可以浏览表结构、执行只读查询，也可以把结果导入为本地快照。下图中，MySQL 测试库的查询返回两行，金额分别为 12.34 和 23.45。

![MySQL 只读查询，左侧是库表结构，中间是 SQL 与两行结果](docs/screenshots/mysql-query.png)

## 数据与模型

- **本机分析**无需配置 API 密钥。可以直接使用 SQL、隔离环境中的 Python、数据清洗、图表和报告功能。导入的文件、数据快照和项目索引保存在本机。
- **模型辅助**可选。在「连接大模型」中配置自己的模型和密钥。Ask 用于咨询，Plan 用于拟定计划，Agent 可逐步执行分析任务。涉及清洗、写入或覆盖的操作需要确认。
- **共享范围**取决于模型设置。连接外部模型时，服务商会收到问题、字段、资源名称和统计摘要等信息。样本共享默认关闭。处理敏感数据前请检查模型设置和提问内容。
- **备份与恢复**可在「项目与存储」中操作。桌面版默认数据目录为 `%LOCALAPPDATA%\local.aether.workbench\data`，源码启动的 Web 版默认为项目根目录下的 `.aether`。换机前请备份完整数据目录和自定义项目目录。

## 从源码运行

准备 Windows x64、Python 3.12、Node.js 22.12 或更高版本及 npm。解压源码后，在包含 `package.json` 的根目录打开 PowerShell。

```powershell
py -3.12 -m venv .venv-aether
.\.venv-aether\Scripts\python.exe -m pip install -r backend/requirements.lock
npm ci
.\scripts\start.ps1 -Rebuild
```

启动成功后，打开 [本地工作台](http://127.0.0.1:8765)。以后可直接运行 `.\scripts\start.ps1`，按 `Ctrl+C` 停止服务。

<details>
<summary>构建 Windows 桌面版</summary>

先完成上面的依赖安装，准备 Rust、对应的 Windows 链接器和资源编译器。首次构建需要联网获取 Tauri 和 NSIS 依赖。停止本地服务后，在同一目录运行以下命令。

```powershell
.\.venv-aether\Scripts\python.exe -m pip install pyinstaller==6.22.3
.\scripts\bundle-desktop.ps1
```

构建脚本将桌面程序写入 `.local\windows-v22`，并生成 `.local\Aether_2.2.0_x64-setup.exe`。

</details>

## 源码结构

| 目录 | 职责 |
| --- | --- |
| [apps/web](apps/web) | React、TypeScript 与 Vite 工作台，包含数据表、SQL 编辑器、ECharts 和 Plotly 图表 |
| [backend/aether](backend/aether) | FastAPI 服务、DuckDB 查询、Polars 数据处理、Python 沙箱、模型调用与报告导出 |
| [apps/desktop/src-tauri](apps/desktop/src-tauri) | Rust 与 Tauri 桌面窗口、本机服务进程管理和 Windows 安装配置 |
| [packages/api-client](packages/api-client) | 前端请求封装、OpenAPI 定义与 TypeScript 类型 |
| [scripts](scripts) | 启动服务、生成接口定义、构建后端与桌面应用 |
