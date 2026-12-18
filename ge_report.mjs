// 任务系统工单日报: 统计 -> 按负责人分组 -> 邮件(agently-cli)/飞书(lark-cli)推送
// 用法: node ge_report.mjs [--date=YYYY-MM-DD] [--dry-run] [--no-email] [--no-feishu]
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { execFile, execSync } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runStats, todayCN } from "./ge_stats.mjs";

const run = promisify(execFile);
// 跨平台调用 lark-cli: 非 Windows 直接 execFile("lark-cli", args, {shell:false}) 即可正确传多行正文;
// Windows 的 cmd.exe 会在第一个换行处截断多行参数, 故改用 node 直跑其 JS 入口 run.js。
const IS_WIN = process.platform === "win32";
let LARK_RUN = null;
if (IS_WIN) {
  LARK_RUN = process.env.LARK_CLI_RUN || null;
  if (!LARK_RUN) {
    try {
      const root = execSync("npm root -g", { encoding: "utf8" }).trim().replace(/\\/g, "/");
      LARK_RUN = root + "/@larksuite/cli/scripts/run.js";
    } catch { LARK_RUN = "C:/Users/Administrator/AppData/Roaming/npm/node_modules/@larksuite/cli/scripts/run.js"; }
  }
}
const __dirname = dirname(fileURLToPath(import.meta.url));
const configPath = join(__dirname, "config.json");
const config = JSON.parse(await readFile(configPath, "utf8"));

const args = process.argv.slice(2);
const getArg = (n) => args.find((a) => a.startsWith(`--${n}=`))?.split("=")[1];
const hasFlag = (n) => args.includes(`--${n}`);
const date = getArg("date") || todayCN();
const dryRun = hasFlag("dry-run");
const emailOn = !hasFlag("no-email") && (config.notify?.channels || ["email"]).includes("email");
const feishuOn = !hasFlag("no-feishu") && (config.notify?.channels || ["email"]).includes("feishu");

const log = (...a) => console.error("[report]", ...a);

function buildMessage(ownerName, projItems, grand) {
  const lines = [];
  lines.push(`【任务系统工单日报】${date}`);
  lines.push(`负责人：${ownerName}`);
  const tagCount = projItems.reduce((n, p) => n + p.items.length, 0);
  lines.push(`涉及 ${projItems.length} 个项目、${tagCount} 个技能标签`);
  for (const { project, items } of projItems) {
    lines.push("");
    lines.push(`▍项目：${project}`);
    for (const { tag } of items) {
      lines.push(`  · ${tag.label}（${tag.categoryLabel}）：进行中 ${tag.ongoing_total} ｜ 今日新增 ${tag.new_today} ｜ 未完成 ${tag.unfinished_total} ｜ 今日新增未完成 ${tag.new_today_unfinished} ｜ 今日完成 ${tag.finished_today}`);
    }
    const sub = items.reduce((acc, { tag }) => {
      for (const k of KEYS) acc[k] += tag[k];
      return acc;
    }, { ongoing_total: 0, new_today: 0, unfinished_total: 0, new_today_unfinished: 0, finished_today: 0 });
    lines.push(`  小计：进行中 ${sub.ongoing_total} ｜ 今日新增 ${sub.new_today} ｜ 未完成 ${sub.unfinished_total} ｜ 今日新增未完成 ${sub.new_today_unfinished} ｜ 今日完成 ${sub.finished_today}`);
  }
  lines.push("");
  lines.push(`【总计】进行中累计 ${grand.ongoing_total} ｜ 今日新增 ${grand.new_today} ｜ 未完成累计 ${grand.unfinished_total} ｜ 今日新增未完成 ${grand.new_today_unfinished} ｜ 今日完成 ${grand.finished_today}`);
  lines.push(`数据来源：金鹰智慧物业运营平台-任务报表（全量 ${projItems[0]?.items[0]?.tag?.statsTotal ?? "-"} 单；完成=归档状态，作废单不计入未完成/完成）`);
  return lines.join("\n");
}
const KEYS = ["ongoing_total", "new_today", "unfinished_total", "new_today_unfinished", "finished_today"];

async function resolveFeishuOpenId(owner) {
  if (owner.feishuId) return owner.feishuId;
  const key = owner.feishuEmail || owner.name;
  if (!key) return null;
  // 1) 飞书联系人库精确匹配(唯一命中才采用)
  try {
    const fc = JSON.parse(await readFile(join(__dirname, "feishu_contacts.json"), "utf8"));
    const hits = (fc.contacts || []).filter((c) => c.name === key);
    if (hits.length === 1) return hits[0].openId;
  } catch {}
  const cacheFile = join(__dirname, "data", "feishu_ids.json");
  let cache = {};
  try { cache = JSON.parse(await readFile(cacheFile, "utf8")); } catch {}
  if (cache[key]) return cache[key];
  try {
    const sub = ["contact", "+search-user", "--query", key, "--as", "user", "--format", "json"];
    const { stdout } = await run(IS_WIN ? process.execPath : "lark-cli", IS_WIN ? [LARK_RUN, ...sub] : sub, { timeout: 45000 });
    const m = stdout.match(/ou_[a-f0-9]{20,}/);
    if (m) {
      cache[key] = m[0];
      await writeFile(cacheFile, JSON.stringify(cache, null, 2));
      return m[0];
    }
  } catch (e) { log(`飞书 open_id 解析失败(${key}): ${String(e).slice(0, 100)}`); }
  return null;
}

async function sendEmail(to, subject, body) {
  const bodyFile = join(__dirname, "data", `.mail_body_${Date.now()}.md`);
  await writeFile(bodyFile, body, "utf8");
  try {
    const { stdout } = await run("agently-cli", ["message", "+send", "--to", to, "--subject", subject, "--body-file", bodyFile, "--confirmed"], { shell: true, timeout: 90000, cwd: __dirname });
    return { ok: !/error|fail/i.test(stdout.slice(0, 200)), detail: stdout.slice(0, 200) };
  } finally {
    try { await writeFile(bodyFile, ""); } catch {}
  }
}

let feishuIdentity = null; // null=自动探测(优先个人身份), 之后固定为 "user" 或 "bot"

async function trySendFeishu(identity, openId, body) {
  const sub = ["im", "+messages-send", "--as", identity, "--user-id", openId, "--text", body, "--format", "json"];
  const cmd = IS_WIN ? process.execPath : "lark-cli";
  const argv = IS_WIN ? [LARK_RUN, ...sub] : sub;
  try {
    const { stdout } = await run(cmd, argv, { timeout: 60000 });
    const j = JSON.parse(stdout);
    return { ok: j.ok === true || !!(j.message_id || j.data?.message_id), raw: j };
  } catch (e) {
    const out = String(e.stdout || "") + String(e.stderr || "");
    let raw = {};
    const jm = out.match(/\{[\s\S]*\}/);
    if (jm) { try { raw = JSON.parse(jm[0]); } catch {} }
    return { ok: false, raw };
  }
}

// 优先用个人身份(张宸熙可私信任意同事, 不受 bot 可用范围限制); 若缺 im:message.send_as_user 权限则自动回退 bot
async function sendFeishu(openId, body) {
  const order = feishuIdentity ? [feishuIdentity] : ["user", "bot"];
  let lastErr = "";
  for (const idt of order) {
    const r = await trySendFeishu(idt, openId, body);
    if (r.ok) { feishuIdentity = idt; return { ok: true, identity: idt, detail: (r.raw.data?.message_id || "ok") }; }
    const code = r.raw?.error?.code;
    lastErr = r.raw?.error?.message || JSON.stringify(r.raw).slice(0, 120);
    if (idt === "user" && code === 99991679) { feishuIdentity = "bot"; continue; } // 缺个人发送权限, 永久回退 bot
    if (idt === "bot") break;
  }
  return { ok: false, detail: lastErr || "发送失败" };
}

// 兜底汇总: 发给回退接收人(默认张宸熙), 覆盖全部项目/标签数据 + 未送达名单
function buildFallbackDigest(stats, unreachable) {
  const L = [];
  L.push(`【工单日报·兜底汇总】${date}`);
  L.push(`以下 ${unreachable.length} 位负责人飞书/邮件均未送达（应用可用范围未覆盖），完整数据汇总给您：`);
  for (const p of stats.projects || []) {
    if (!p.totals.all_total) continue;
    L.push('');
    L.push(`▍${p.name}：进行中 ${p.totals.ongoing_total} ｜ 今日新增 ${p.totals.new_today} ｜ 未完成 ${p.totals.unfinished_total} ｜ 今日新增未完成 ${p.totals.new_today_unfinished} ｜ 今日完成 ${p.totals.finished_today}`);
    for (const t of p.tags.filter((x) => x.all_total > 0).slice(0, 12)) {
      L.push(`  · ${t.label}：进行中 ${t.ongoing_total} ｜ 新增 ${t.new_today} ｜ 完成 ${t.finished_today}`);
    }
  }
  L.push('');
  L.push(`【全局】进行中 ${stats.totals.ongoing_total} ｜ 今日新增 ${stats.totals.new_today} ｜ 未完成 ${stats.totals.unfinished_total} ｜ 今日新增未完成 ${stats.totals.new_today_unfinished} ｜ 今日完成 ${stats.totals.finished_today}`);
  L.push('未送达负责人：' + unreachable.map((r) => r.owner).join('、'));
  L.push('建议：飞书后台将日报应用的"可用范围"改为"全部成员"并发布，或授权个人发送权限。');
  return L.join('\n');
}

// 数据驱动的建议(每日推送用)
function buildAdvice(stats) {
  const A = [];
  const tech = stats.technicians;
  if (tech?.today?.length) {
    const top = tech.today[0];
    const share = Math.round((top.count / Math.max(1, tech.attributed)) * 100);
    if (tech.attributed >= 8 && share >= 35) A.push(`今日完成集中在 ${top.name}（${top.count} 单，占 ${share}%），建议核查派工是否均衡、避免单点过载。`);
    if (tech.people <= 3 && tech.attributed >= 8) A.push(`今日仅 ${tech.people} 人有完成记录，建议确认其他技工是否在岗/接单。`);
  }
  const spec = [...(stats.tags || [])].filter((t) => ["wxbs", "wxbsnb", "zhgl", "sbbj", "ks"].includes(t.category)).sort((a, b) => b.all_total - a.all_total)[0];
  if (spec && spec.ongoing_total > 0) A.push(`累计最多的专业是「${spec.label}」（累计 ${spec.all_total}、进行中 ${spec.ongoing_total}），建议作为本周主攻方向。`);
  if (stats.stale?.count30) {
    const pct = Math.round((stats.stale.count30 / Math.max(1, stats.totals.ongoing_total)) * 100);
    A.push(`滞留≥30天 ${stats.stale.count30} 单，占积压 ${pct}%，建议按项目/负责人派单并设清理期限。`);
  }
  const g = stats.duplicates?.groups?.[0];
  if (g) A.push(`同题重复最多「${g.title}」${g.count} 单，建议合并处置或排查重复建单根因（设备告警类优先查传感器/规则）。`);
  const pu = (stats.urgent || []).filter((u) => String(u.tagKey).startsWith("_cat_"));
  if (pu.length) A.push(`周期任务逾期 ${pu.length} 单（工程巡检/品质普查为主），建议今日派工销项。`);
  const net = stats.totals.new_today - stats.totals.finished_today;
  if (net > 0 && A.length < 5) A.push(`今日净增 ${net} 单（新增 ${stats.totals.new_today} / 完成 ${stats.totals.finished_today}），处置产能仍偏紧。`);
  return A.slice(0, 5);
}

// 发给本人的完整日报(不群发负责人): 全局 + 各项目 + 各标签五指标
function buildSelfDigest(stats) {
  const L = [];
  L.push(`【工单日报】${date}`);
  L.push(`【全局】进行中 ${stats.totals.ongoing_total} ｜ 今日新增 ${stats.totals.new_today} ｜ 未完成 ${stats.totals.unfinished_total} ｜ 今日新增未完成 ${stats.totals.new_today_unfinished} ｜ 今日完成 ${stats.totals.finished_today}`);
  L.push(`（全量 ${stats.workorderTotal} 单，作废 ${stats.totals.voided_total}）`);
  for (const p of stats.projects || []) {
    if (!p.totals.all_total) continue;
    L.push('');
    L.push(`▍${p.name}：进行中 ${p.totals.ongoing_total} ｜ 今日新增 ${p.totals.new_today} ｜ 未完成 ${p.totals.unfinished_total} ｜ 今日新增未完成 ${p.totals.new_today_unfinished} ｜ 今日完成 ${p.totals.finished_today}`);
    for (const t of p.tags.filter((x) => x.ongoing_total > 0 || x.new_today > 0 || x.finished_today > 0)) {
      L.push(`  · ${t.label}：进行中 ${t.ongoing_total} ｜ 新增 ${t.new_today} ｜ 未完成 ${t.unfinished_total} ｜ 新增未完成 ${t.new_today_unfinished} ｜ 完成 ${t.finished_today}`);
    }
  }
  // 技工完成榜(按单量降序) + 近30日累计
  const tech = stats.technicians;
  if (tech && (tech.today?.length || tech.total)) {
    L.push('');
    L.push(`🧑‍🔧 今日完成榜（按单量降序）`);
    if (tech.today?.length) {
      tech.today.slice(0, 10).forEach((t, i) => L.push(`  ${i + 1}. ${t.name} ${t.count} 单`));
      if (tech.today.length > 10) L.push(`  … 其余 ${tech.today.length - 10} 人`);
      L.push(`  合计 ${tech.people} 人完成 ${tech.attributed} 单（已归因 ${tech.attributed}/${tech.total}${tech.failed ? `，${tech.failed} 单明细缺失` : ""}）`);
    } else {
      L.push('  今日暂无完成记录');
    }
    if (tech.rolling30?.length) L.push(`  近30日累计：${tech.rolling30.slice(0, 5).map((x) => `${x.name} ${x.count}`).join(" · ")}`);
  } else if (tech?.error) {
    L.push('');
    L.push(`🧑‍🔧 今日完成榜：明细接口失败（${tech.error}）`);
  }
  // 专业累计榜(只看维修/综合/设备等人工专业, 排除 AI 告警与未分类)
  const SPEC_CATS = new Set(["wxbs", "wxbsnb", "zhgl", "sbbj", "ks"]);
  const specTop = (stats.tags || []).filter((t) => SPEC_CATS.has(t.category)).sort((a, b) => b.all_total - a.all_total).slice(0, 6);
  if (specTop.length) {
    L.push('');
    L.push('📊 专业累计 TOP（按累计工单量）');
    specTop.forEach((t, i) => L.push(`  ${i + 1}. ${t.label} ${t.all_total} 单（进行中 ${t.ongoing_total}）`));
  }
  // 死单 / 同题重复单
  const st = stats.stale || {};
  const dup = stats.duplicates || {};
  if (st.count30 || dup.totalGroups) {
    L.push('');
    L.push('🪦 死单 / 重复单预警');
    if (st.count30) {
      L.push(`  · 滞留≥30天未完成 ${st.count30} 单（≥60天 ${st.count60}，最久 ${st.maxAge} 天）`);
      for (const x of (st.oldest || []).slice(0, 3)) L.push(`    - [${x.project}] ${String(x.title).replace(/[\(（]\d+[\)）]$/, "")}（滞留 ${x.age} 天）`);
    }
    if (dup.totalGroups) {
      L.push(`  · 同题重复未完成 ${dup.totalGroups} 组 / ${dup.totalOrders} 单`);
      for (const g of (dup.groups || []).slice(0, 3)) L.push(`    - 「${g.title}」×${g.count}（${g.project}${g.maxAge ? `，最久 ${g.maxAge} 天` : ""}）`);
    }
  }
  // 建议
  const advice = buildAdvice(stats);
  if (advice.length) {
    L.push('');
    L.push('💡 建议');
    advice.forEach((a, i) => L.push(`  ${i + 1}. ${a}`));
  }
  // 今日到期 / 已逾期 的未完成工单(周期性任务巡检/维保/普查等按 deadline)
  const urg = stats.urgent || [];
  if (urg.length) {
    const us = stats.urgentSummary || {};
    L.push('');
    L.push(`⚠️ 到期未完成 ${urg.length} 单（已逾期 ${us.overdue || 0}、今日到期 ${us.dueToday || 0}）：`);
    for (const u of urg.slice(0, 40)) {
      const o = ((config.projectOwners || {})[String(u.projectId)] || {})[u.tagKey || u.busSubcategory];
      const tag = (u.busCategoryDesc || u.busSubcategoryDesc || u.busCategory || '').replace(/\(.+\)$/, "");
      const od = u.overdueDays > 0 ? `逾期${u.overdueDays}天` : "今日到期";
      L.push(`  · [${u.project}] ${tag}｜${u.title}｜期限 ${u.deadline}（${od}）｜负责人：${o && o.name ? o.name : "未配置"}`);
    }
    if (urg.length > 40) L.push(`  … 其余 ${urg.length - 40} 单详见晨报 HTML`);
  }
  return L.join('\n');
}

// ---- main ----
await mkdir(join(__dirname, "data"), { recursive: true });
let stats;
try {
  stats = await runStats({ date, withTechnicians: true });
} catch (e) {
  const reason = String(e.message || e).slice(0, 200);
  log("统计失败(任务系统 list 接口可能超时/不可用): " + reason);
  console.log(JSON.stringify({ ok: false, date, reason: "stats-failed", error: reason }));
  process.exit(1);
}
await writeFile(join(__dirname, "data", `stats-${date}.json`), JSON.stringify(stats, null, 2));
log(`统计完成: 全量 ${stats.workorderTotal} 单, 快照已存 data/stats-${date}.json`);

// 模式: self=只发本人(默认) / owners=按负责人群发
const sendTo = config.notify?.sendTo || "self";
if (sendTo === "self") {
  const selfId = config.notify?.selfFeishuId || config.notify?.fallbackFeishuId || "";
  const digest = buildSelfDigest(stats);
  let result = null;
  if (dryRun) { result = { ok: true, dryRun: true, message: digest }; log(`[dry-run] 发本人:\n${digest}`); }
  else if (feishuOn) { result = await sendFeishu(selfId, digest); log(`日报已发本人(${selfId.slice(0, 12)}…): ${result.ok ? "成功" : "失败 " + result.detail}`); }
  // 可视化图片(HTML→PNG→飞书), 失败不影响文字日报
  let visual = null;
  if (!dryRun && feishuOn && config.notify?.sendVisual !== false) {
    try {
      const { stdout } = await run(process.execPath, [join(__dirname, "ge_daily_visual.mjs"), `--date=${date}`, `--stats=data/stats-${date}.json`, "--send"], {
        cwd: __dirname, timeout: 240000, maxBuffer: 2 * 1024 * 1024,
      });
      visual = { ok: true, detail: String(stdout).trim().split("\n").slice(-1)[0].slice(0, 500) };
      log("可视化图片已发本人: 成功");
    } catch (e) {
      visual = { ok: false, detail: String(e.stdout || e.message || e).slice(0, 200) };
      log(`可视化图片发送失败(不影响文字日报): ${visual.detail}`);
    }
  }
  await writeFile(join(__dirname, "data", `push-log-${date}.json`), JSON.stringify({ mode: "self", recipient: selfId, result, visual, totals: stats.totals }, null, 2));
  console.log(JSON.stringify({ ok: !!result?.ok, date, mode: "self", recipient: selfId, totals: stats.totals, result, visual }, null, 2));
  process.exit(result?.ok ? 0 : 1);
}

const projectOwners = config.projectOwners || {};
const groups = new Map(); // key: email|feishu|name -> {owner, byProject: Map<项目名, items[]>}
for (const proj of stats.projects || []) {
  const ownersOfProj = projectOwners[String(proj.id)] || {};
  for (const tag of proj.tags) {
    const o = ownersOfProj[tag.value];
    if (!o || o.enabled === false || !o.name) continue;
    const key = o.email || o.feishuId || o.name;
    if (!groups.has(key)) groups.set(key, { owner: o, byProject: new Map() });
    const g = groups.get(key);
    if (!g.byProject.has(proj.name)) g.byProject.set(proj.name, []);
    g.byProject.get(proj.name).push({ tag: { ...tag, statsTotal: stats.workorderTotal } });
  }
}

if (!groups.size) {
  log("未配置任何技能标签负责人, 跳过推送。请先在配置前端设置负责人。");
  console.log(JSON.stringify({ ok: true, date, pushed: 0, reason: "no-owners", totals: stats.totals }));
  process.exit(0);
}

const results = [];
for (const { owner, byProject } of groups.values()) {
  const projItems = [...byProject.entries()].map(([project, items]) => ({ project, items }));
  const grand = projItems.reduce((acc, p) => {
    for (const { tag } of p.items) for (const k of KEYS) acc[k] += tag[k];
    return acc;
  }, { ongoing_total: 0, new_today: 0, unfinished_total: 0, new_today_unfinished: 0, finished_today: 0 });
  const msg = buildMessage(owner.name, projItems, grand);
  const allTags = projItems.flatMap((p) => p.items.map((i) => i.tag.label));
  const subject = `【工单日报 ${date}】${[...new Set(allTags)].slice(0, 3).join("/")}${allTags.length > 3 ? " 等" : ""}`;
  const rec = { owner: owner.name, email: owner.email || null, scope: projItems.map((p) => ({ project: p.project, tags: p.items.map((i) => i.tag.label) })) };
  if (dryRun) {
    rec.dryRun = true;
    rec.message = msg;
    log(`[dry-run] ${owner.name}:\n${msg}\n----`);
  } else {
    if (emailOn && owner.email) {
      try { rec.emailResult = await sendEmail(owner.email, subject, msg); }
      catch (e) { rec.emailResult = { ok: false, detail: String(e).slice(0, 150) }; }
      await new Promise((r) => setTimeout(r, 7000)); // agently-cli 限速 10 次/分钟
    }
    if (feishuOn) {
      const openId = await resolveFeishuOpenId(owner);
      if (openId) {
        try { rec.feishuResult = await sendFeishu(openId, msg); rec.feishuTo = openId; }
        catch (e) { rec.feishuResult = { ok: false, detail: String(e).slice(0, 150) }; }
      } else rec.feishuResult = { ok: false, detail: "无法解析 open_id" };
    }
  }
  results.push(rec);
}

// 兜底: 有负责人完全发不出去时, 把完整汇总发给回退接收人(默认张宸熙), 保证日报不丢失
const fallbackId = config.notify?.fallbackFeishuId || "";
const unreachable = results.filter((r) => !r.dryRun && !((r.feishuResult || {}).ok) && !((r.emailResult || {}).ok));
let fallbackResult = null;
if (!dryRun && feishuOn && fallbackId && unreachable.length) {
  try {
    const digest = buildFallbackDigest(stats, unreachable);
    fallbackResult = await sendFeishu(fallbackId, digest);
    log(`兜底汇总已发回退人(${fallbackId.slice(0, 12)}…): ${fallbackResult.ok ? "成功" : "失败 " + fallbackResult.detail}`);
  } catch (e) { fallbackResult = { ok: false, detail: String(e.message || e).slice(0, 120) }; log("兜底发送异常: " + fallbackResult.detail); }
}

await writeFile(join(__dirname, "data", `push-log-${date}.json`), JSON.stringify({ results, fallback: fallbackResult }, null, 2));
const failed = results.filter((r) => !r.dryRun && ((r.emailResult && !r.emailResult.ok) || (r.feishuResult && !r.feishuResult.ok)));
console.log(JSON.stringify({ ok: !failed.length, date, pushed: results.length, failed: failed.length, fallback: fallbackResult, results }, null, 2));
process.exit(failed.length ? 1 : 0);
