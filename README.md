# task-report-workorder · 工单日报智能体（ZCode Skill）

针对**金鹰智慧物业运营平台**（任务/工单系统）的每日工单统计与推送智能体。

自动登录（算术验证码 OCR）→ 拉全量工单 → 按 **项目 × 技能标签** 聚合五指标 → 飞书/邮件推送 + HTML 可视化晨报。

> 系统是固定的一套（接口/地址/状态枚举已适配好）。使用者只需：**填自己的账号密码、填自己的飞书接收人、选择要统计的项目**。

## 功能

- **自动登录**：算术验证码（如 `3+5=?`）视觉识别 + 本地计算 + 失败重试；token 过期自动重登。
- **统计**：按项目×技能标签聚合：进行中累计 / 今日新增 / 未完成累计 / 今日新增未完成 / 今日完成。巡检/维保/普查等**周期任务**没有子类，按业务大类单独统计（标签键 `_cat_<大类>`，负责人也用该键配置）。
- **到期/逾期**：未完成且 `deadline≤报告日` 的工单会单列，标注已逾期天数/今日到期及负责人。
- **技工完成榜**：读工单详情时间线（`/task/request/pc/instpage` 的 comments）归因到最后一位人工处置人，输出**今日完成单量降序** + **近30日累计**；归因台账 `data/technician_ledger.json`，首次用 `node ge_backfill_technicians.mjs 30` 回填。
- **多维分析**：专业累计 TOP（综合维修/电工/电梯等）、死单预警（滞留≥30/60天、最久多少天）、同题重复未完成（如某设备告警重复 52 单），并据此生成 5 条建议。
- **可视化日报图**：把上述分析渲染成 HTML 仪表盘，再用 Chrome headless 截图为 PNG 发飞书图片消息（`node ge_daily_visual.mjs [--date=YYYY-MM-DD] [--send]`）；日报推送时会自动附带（`notify.sendVisual`，默认开）。
- **推送**：飞书私信（机器人或个人身份）+ 邮件；`只发本人` 或 `按负责人群发` 两种模式。
- **HTML 晨报**：KPI 卡 + 项目/标签明细 + 负责人落实 + 建议，可选 AI 洞察与 PDF 导出。
- **配置前端**：本地网页维护"项目→技能标签→负责人"。

## 快速开始

```bash
cp config.example.json config.json     # 生成真实配置(勿提交)
# 编辑 config.json: username / password(或用环境变量 TRW_PASSWORD) / notify.selfFeishuId / report.projectIds
lark-cli auth login && agently-cli auth login   # 首次授权
node ge_report.mjs --dry-run           # 预览
node ge_backfill_technicians.mjs 30    # 首次: 回填近30日技工完成台账(约3分钟)
node ge_report.mjs                     # 推送(文字日报 + 可视化图片)
node ge_daily_visual.mjs --send        # 单独生成并发送今日可视化图
node ge_server.mjs                     # 配置前端 http://127.0.0.1:8790
node ge_report_html.mjs                # 昨日 HTML 晨报
```

依赖：Node ≥ 18、lark-cli、agently-cli；可视化图片另需本机 Chrome（或设置 `CHROME_PATH`）。验证码识别走**多模态视觉 API**（OpenAI 兼容，推荐 `qwen3.8-flash`）：配置 `config.json` 的 `ocr.apiBase/apiKey/model` 或环境变量 `OCR_API_BASE/OCR_API_KEY/OCR_MODEL`；未配置时回退 mmx CLI。详见 [SKILL.md](./SKILL.md)。

## 定时

- 日报（今日数据）：每天 18:00 `node ge_report.mjs`
- 晨报（昨日 HTML）：每天 08:00 `node ge_report_html.mjs`

## 注意

- 验证码 OCR 实测：`qwen3.8-flash`/`qwen3.8-max` 首次即识别成功（推荐 flash，更省更快）；飞桨 PaddleOCR 对带干扰线的算术验证码识别为乱码、不适用。
- 完成判定只认 `taskStatus==2`（归档）；`finishTime` 实为更新时间，不能单独判完成。
- 周期任务（`busSubcategory` 为空）不应并入"未分类"：按 `busCategory` 拆为 `_cat_gcxj` 等虚拟标签；未在配置前端配负责人的会显示"未配置"。
- 飞书机器人受"应用可用范围"限制；默认 `sendTo=self` 只发本人不受限。
- 密码不要写进提交；用环境变量或本地 `config.json`（已 gitignore）。
