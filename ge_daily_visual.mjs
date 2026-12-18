// 每日工单分析可视化: 生成 HTML → Chrome headless 截图 PNG(可选飞书发送)
// 用法: node ge_daily_visual.mjs [--date=YYYY-MM-DD] [--send]
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { runStats, todayCN } from "./ge_stats.mjs";

const run = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(await readFile(join(__dirname, "config.json"), "utf8"));
const args = process.argv.slice(2);
const date = args.find((a) => a.startsWith("--date="))?.split("=")[1] || todayCN();
const doSend = args.includes("--send");
const DEFAULT_CHROME = process.platform === "win32"
  ? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
  : process.platform === "darwin"
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : "google-chrome";
const CHROME = process.env.CHROME_PATH || DEFAULT_CHROME;
const log = (...a) => console.error("[visual]", ...a);

const stats = await runStats({ date, withTechnicians: true });
await mkdir(join(__dirname, "data"), { recursive: true });

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const num = (n) => Number(n || 0).toLocaleString("zh-CN");
const pct = (v, max) => Math.max(2, Math.round((v / Math.max(1, max)) * 100));

const t = stats.totals;
const tech = stats.technicians || {};
const techTop = (tech.today || []).slice(0, 8);
const techMax = Math.max(1, ...techTop.map((x) => x.count));
const rolling = (tech.rolling30 || []).slice(0, 5);
const SPEC_CATS = new Set(["wxbs", "wxbsnb", "zhgl", "sbbj", "ks"]);
const specTop = (stats.tags || []).filter((x) => SPEC_CATS.has(x.category)).sort((a, b) => b.all_total - a.all_total).slice(0, 6);
const specMax = Math.max(1, ...specTop.map((x) => x.all_total));
const st = stats.stale || { count30: 0, count60: 0, maxAge: 0, oldest: [] };
const dup = stats.duplicates || { totalGroups: 0, totalOrders: 0, groups: [] };
const net = t.new_today - t.finished_today;
const periodicUrgent = (stats.urgent || []).filter((u) => String(u.tagKey).startsWith("_cat_")).length;

// 建议(与日报口径一致)
const advice = [];
if (tech?.today?.length) {
  const top = tech.today[0];
  const share = Math.round((top.count / Math.max(1, tech.attributed)) * 100);
  if (tech.attributed >= 8 && share >= 35) advice.push(`今日完成集中在 ${top.name}（${top.count} 单，占 ${share}%），核查派工是否均衡。`);
  if (tech.people <= 3 && tech.attributed >= 8) advice.push(`今日仅 ${tech.people} 人有完成记录，确认其他技工是否在岗/接单。`);
}
if (specTop[0]?.ongoing_total > 0) advice.push(`「${specTop[0].label}」累计 ${specTop[0].all_total} 单、进行中 ${specTop[0].ongoing_total}，建议作为本周主攻方向。`);
if (st.count30) advice.push(`滞留≥30天 ${st.count30} 单，占积压 ${Math.round((st.count30 / Math.max(1, t.ongoing_total)) * 100)}%，按项目/负责人派单限期清理。`);
if (dup.groups?.[0]) advice.push(`同题重复最多「${dup.groups[0].title}」${dup.groups[0].count} 单，合并处置或排查重复建单根因。`);
if (periodicUrgent) advice.push(`周期任务逾期 ${periodicUrgent} 单，建议今日派工销项。`);
if (net > 0 && advice.length < 5) advice.push(`今日净增 ${net} 单（新增 ${t.new_today} / 完成 ${t.finished_today}），处置产能偏紧。`);

const projectChips = (stats.projects || []).filter((p) => p.totals.all_total).map((p) => `
  <div class="proj"><div class="pn">${esc(p.name.replace(/^南京金鹰世界-/, ""))}</div>
  <div class="pv">进行中 <b>${num(p.totals.ongoing_total)}</b> · 新增 ${num(p.totals.new_today)} · 完成 ${num(p.totals.finished_today)}</div></div>`).join("");

const techRows = techTop.map((x, i) => `
  <div class="bar-row"><div class="bname">${i + 1}. ${esc(x.name)}</div>
  <div class="track"><div class="fill" style="width:${pct(x.count, techMax)}%"></div></div>
  <div class="bval">${x.count}</div></div>`).join("") || `<div class="empty">今日暂无完成记录</div>`;
const restPeople = Math.max(0, (tech.today || []).length - techTop.length);
const restCount = (tech.today || []).slice(techTop.length).reduce((s, x) => s + x.count, 0);
const restLine = restPeople ? `<div class="more">其余 ${restPeople} 人合计 ${restCount} 单</div>` : "";

const specRows = specTop.map((x, i) => `
  <div class="bar-row"><div class="bname">${esc(x.label)}</div>
  <div class="track"><div class="fill soft" style="width:${pct(x.all_total, specMax)}%"></div></div>
  <div class="bval">${num(x.all_total)}<span class="sub">累计</span></div>
  <div class="bval ongoing">${num(x.ongoing_total)}<span class="sub">进行中</span></div></div>`).join("");

const staleItems = (st.oldest || []).slice(0, 3).map((x) => `
  <li><span class="age">${x.age}天</span> ${esc(String(x.title).replace(/[\(（]\d+[\)）]$/, ""))}<span class="meta">${esc(x.project.replace(/^南京金鹰世界-/, ""))}</span></li>`).join("");
const dupItems = (dup.groups || []).slice(0, 3).map((g) => `
  <li><span class="cnt">×${g.count}</span> ${esc(g.title)}<span class="meta">${esc(g.project.replace(/^南京金鹰世界-/, ""))}${g.maxAge ? ` · 最久 ${g.maxAge} 天` : ""}</span></li>`).join("");

const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<style>
  * { box-sizing: border-box; }
  html,body { margin:0; padding:0; background:#fff; color:#222; }
  body { width:1240px; font:14px/1.55 "DM Sans","PingFang SC","Microsoft YaHei",system-ui,sans-serif;
         padding:34px 38px 26px; }
  .top { display:flex; align-items:flex-end; justify-content:space-between; border-bottom:2px solid #1456f0; padding-bottom:18px; }
  .brand { font-size:12px; letter-spacing:.14em; color:#6b7280; text-transform:uppercase; }
  h1 { font-size:34px; line-height:1.1; margin:8px 0 6px; letter-spacing:-.02em; }
  .date { font-size:13px; color:#6b7280; font-variant-numeric:tabular-nums; }
  .stamp { text-align:right; }
  .stamp .big { font-size:26px; font-weight:700; font-variant-numeric:tabular-nums; }
  .kpis { display:grid; grid-template-columns:repeat(5,1fr); gap:14px; margin:22px 0 8px; }
  .kpi { border:1px solid #e8eaee; border-radius:14px; padding:14px 16px 12px; }
  .kpi .v { font-size:34px; font-weight:700; letter-spacing:-.02em; font-variant-numeric:tabular-nums; }
  .kpi .k { font-size:12px; color:#6b7280; margin-top:2px; }
  .kpi.red .v { color:#dc2626; } .kpi.blue .v { color:#1456f0; } .kpi.green .v { color:#16a34a; }
  .projs { display:flex; gap:12px; margin:6px 0 20px; }
  .proj { flex:1; background:#f7f8fa; border-radius:12px; padding:12px 16px; display:flex; align-items:center; gap:16px; }
  .proj .pn { font-weight:700; font-size:15px; }
  .proj .pv { color:#6b7280; font-size:12.5px; font-variant-numeric:tabular-nums; }
  .proj .pv b { color:#222; }
  .grid { display:grid; grid-template-columns:1fr 1fr; gap:18px; align-items:start; }
  .card { border:1px solid #e8eaee; border-radius:16px; padding:18px 20px 14px; }
  .card h2 { font-size:16px; margin:0 0 2px; letter-spacing:-.01em; }
  .card .hint { font-size:12px; color:#6b7280; margin-bottom:12px; }
  .bar-row { display:flex; align-items:center; gap:10px; margin:11px 0; }
  .bname { width:96px; font-size:13px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .track { flex:1; height:9px; background:#eef1f6; border-radius:99px; overflow:hidden; }
  .fill { height:100%; background:#1456f0; border-radius:99px; }
  .fill.soft { background:#7c9cf5; }
  .bval { width:64px; text-align:right; font-weight:700; font-variant-numeric:tabular-nums; }
  .bval .sub { display:block; font-size:10px; color:#9aa3b2; font-weight:400; }
  .bval.ongoing { width:58px; color:#6b7280; font-weight:600; }
  .roll { display:flex; gap:8px; flex-wrap:wrap; margin-top:14px; padding-top:12px; border-top:1px dashed #e8eaee; }
  .chip { background:#f2f5ff; color:#1456f0; border-radius:99px; padding:4px 10px; font-size:12px; font-variant-numeric:tabular-nums; }
  .chip b { font-weight:700; }
  .huge { display:flex; align-items:baseline; gap:10px; margin:4px 0 8px; }
  .huge .n { font-size:42px; font-weight:700; letter-spacing:-.03em; color:#dc2626; font-variant-numeric:tabular-nums; }
  .huge .u { color:#6b7280; font-size:13px; }
  .subline { font-size:12px; color:#6b7280; margin-bottom:10px; font-variant-numeric:tabular-nums; }
  ul.items { list-style:none; margin:0; padding:0; }
  ul.items li { font-size:12.8px; padding:8px 0; border-top:1px solid #f1f2f5; line-height:1.5; }
  ul.items li:first-child { border-top:none; }
  .meta { display:block; color:#9aa3b2; font-size:11.5px; margin-top:1px; }
  .age { display:inline-block; background:#fef2f2; color:#dc2626; border-radius:6px; padding:0 6px; font-size:11.5px; font-weight:700; margin-right:4px; }
  .cnt { display:inline-block; background:#fff7ed; color:#ea580c; border-radius:6px; padding:0 6px; font-size:11.5px; font-weight:700; margin-right:4px; }
  .dupn { display:flex; align-items:baseline; gap:10px; margin:4px 0 8px; }
  .dupn .n { font-size:30px; font-weight:700; font-variant-numeric:tabular-nums; }
  .dupn .u { font-size:12px; color:#6b7280; }
  ol.advice { margin:0; padding-left:20px; }
  ol.advice li { font-size:12.8px; margin:8px 0; color:#333; }
  .alert { margin-top:12px; background:#fff7ed; border:1px solid #fed7aa; color:#9a3412; border-radius:10px; padding:9px 12px; font-size:12.5px; }
  .foot { margin-top:18px; padding-top:10px; border-top:1px solid #e8eaee; display:flex; justify-content:space-between; color:#9aa3b2; font-size:11px; }
  .empty { color:#9aa3b2; font-size:13px; padding:16px 0; }
  .more { text-align:right; color:#9aa3b2; font-size:11.5px; margin-top:2px; }
</style></head><body>
  <div class="top">
    <div><div class="brand">Jinying Smart Property · Task Report</div>
      <h1>工单日报分析</h1>
      <div class="date">${date} · 南京金鹰世界 · 商业 / 写字楼</div></div>
    <div class="stamp"><div class="big">${num(stats.workorderTotal)}</div><div class="date">全量工单</div></div>
  </div>
  <div class="kpis">
    <div class="kpi blue"><div class="v">${num(t.ongoing_total)}</div><div class="k">进行中累计</div></div>
    <div class="kpi"><div class="v">${num(t.new_today)}</div><div class="k">今日新增</div></div>
    <div class="kpi green"><div class="v">${num(t.finished_today)}</div><div class="k">今日完成</div></div>
    <div class="kpi ${net > 0 ? "red" : "green"}"><div class="v">${net > 0 ? "+" : ""}${num(net)}</div><div class="k">今日净增</div></div>
    <div class="kpi red"><div class="v">${num(stats.urgentSummary?.total || 0)}</div><div class="k">到期未完成</div></div>
  </div>
  <div class="projs">${projectChips}</div>
  <div class="grid">
    <div class="card">
      <h2>技工完成榜 · 今日</h2><div class="hint">按完成单量降序 · 已归因 ${num(tech.attributed)}/${num(tech.total)} 单</div>
      ${techRows}${restLine}
      <div class="roll">${rolling.map((x) => `<span class="chip">${esc(x.name)} <b>${num(x.count)}</b></span>`).join("")}<span class="chip" style="background:#f6f7f9;color:#6b7280">近30日累计</span></div>
    </div>
    <div class="card">
      <h2>专业累计 TOP</h2><div class="hint">按累计工单量 · 仅人工专业</div>
      ${specRows}
    </div>
    <div class="card">
      <h2>死单预警 · 滞留未完成</h2>
      <div class="huge"><span class="n">${num(st.count30)}</span><span class="u">单 ≥30天未完成</span></div>
      <div class="subline">≥60天 ${num(st.count60)} 单 · 最久 ${num(st.maxAge)} 天 · 占积压 ${Math.round((st.count30 / Math.max(1, t.ongoing_total)) * 100)}%</div>
      <ul class="items">${staleItems || `<li class="empty">无</li>`}</ul>
      ${periodicUrgent ? `<div class="alert">周期任务（巡检/普查）逾期 ${periodicUrgent} 单，建议今日派工销项。</div>` : ""}
    </div>
    <div class="card">
      <h2>同题重复未完成</h2>
      <div class="dupn"><span class="n">${num(dup.totalGroups)}</span><span class="u">组 / ${num(dup.totalOrders)} 单</span></div>
      <div class="subline">标题归一化后同题 ≥2 单（已排除"维修报事"等通用标题）</div>
      <ul class="items">${dupItems || `<li class="empty">无</li>`}</ul>
    </div>
  </div>
  <div class="card" style="margin-top:18px">
    <h2>今日建议</h2><div class="hint">由当日数据自动生成</div>
    <ol class="advice">${advice.map((a) => `<li>${esc(a)}</li>`).join("")}</ol>
  </div>
  <div class="foot"><span>数据来源：金鹰智慧物业运营平台 · /prod-api/task/request/list?searchType=10</span><span>生成 ${new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}</span></div>
</body></html>`;

const htmlPath = join(__dirname, "data", `daily-${date}.html`);
const pngPath = join(__dirname, "data", `daily-${date}.png`);
await writeFile(htmlPath, html);
log("HTML:", htmlPath);

await run(CHROME, [
  "--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars",
  `--user-data-dir=${join(tmpdir(), `chrome-visual-${process.pid}`)}`,
  "--window-size=1240,1430",
  `--screenshot=${pngPath}`,
  pathToFileURL(htmlPath).href,
], { timeout: 90000, maxBuffer: 4 * 1024 * 1024 });
log("PNG:", pngPath);

if (doSend) {
  const selfId = config.notify?.selfFeishuId || config.notify?.fallbackFeishuId;
  if (!selfId) throw new Error("未配置 notify.selfFeishuId");
  const rel = pngPath.replace(__dirname + "/", "");
  const { stdout } = await run("lark-cli", ["im", "+messages-send", "--as", "user", "--user-id", selfId, "--image", rel], { cwd: __dirname, timeout: 60000 });
  log("发送:", stdout.trim().slice(0, 300));
}
