// 工单统计模块: 拉取全量工单 + 字典, 按技能标签(业务子类)聚合指标
// 口径 v1 (待用户细化):
//   进行中累计   = taskStatus=="1"
//   未完成累计   = taskStatus=="1"  (当前数据下与进行中相同; 作废"4"不计入)
//   今日新增     = createTime 为当天 (任意状态)
//   今日新增未完成 = createTime 为当天 且 taskStatus=="1"
//   今日完成     = taskStatus=="2"(归档) 且 finishTime 为当天
import { getToken } from "./ge_login.mjs";
import { attributeDate } from "./ge_technicians.mjs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(await readFile(join(__dirname, "config.json"), "utf8"));
const API = `${config.baseUrl}${config.apiPrefix}`;

export function todayCN(d = new Date()) {
  return d.toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" }); // YYYY-MM-DD
}
// 昨日(亚洲/上海时区)
export function yesterdayCN(d = new Date()) {
  const y = new Date(d);
  y.setDate(y.getDate() - 1);
  return todayCN(y);
}

async function apiGet(path, params = {}, retryAuth = true) {
  const token = await getToken();
  const qs = new URLSearchParams(params).toString();
  let j;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${API}${path}${qs ? "?" + qs : ""}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(60000),
      });
      j = await res.json();
      break;
    } catch (e) {
      if (attempt >= 3) throw new Error(`接口 ${path} 请求失败(重试3次): ${String(e.message || e).slice(0, 100)}`);
      await new Promise((r) => setTimeout(r, 3000 * attempt));
    }
  }
  if (j.code === 401 && retryAuth) {
    // token 失效: 删缓存重登再试一次
    const { login } = await import("./ge_login.mjs");
    await login({ quiet: true });
    return apiGet(path, params, false);
  }
  if (j.code !== undefined && j.code !== 200) throw new Error(`接口 ${path} 返回异常: ${JSON.stringify(j).slice(0, 150)}`);
  return j;
}

export async function fetchAllWorkorders() {
  const rows = [];
  let pageNum = 1;
  const pageSize = 500;
  for (;;) {
    const j = await apiGet("/task/request/list", { pageNum, pageSize, searchType: 10 });
    rows.push(...(j.rows || []));
    if (rows.length >= (j.total ?? 0) || !(j.rows || []).length) break;
    pageNum++;
    if (pageNum > 200) throw new Error("分页超过 200 页, 疑似死循环");
  }
  return rows;
}

// 周期任务(巡检/维保/普查等)只挂业务大类, busSubcategory 为空;
// 这类工单没有子类可配负责人, 故用虚拟标签 _cat_<大类> 作为统计与负责人配置键。
const PERIODIC_CATEGORY_LABELS = {
  gcxj: "工程巡检", gcwb: "工程维保", pzpc: "品质普查", apjc: "安全检查",
  aqpx: "安全培训", aqpc: "安全普查", zxpc: "秩序普查",
};

export async function fetchDicts() {
  const sub = await apiGet("/system/dict/data/type/business_subcategory");
  let cat = [];
  try { cat = (await apiGet("/system/dict/data/type/business_category")).data || []; } catch {}
  const catFallback = {
    aispbj: "AI视频巡更", wxbs: "维修报事", wxbsnb: "维修报事(内部)",
    sbbj: "设备报警", zhgl: "综合管理", ks: "客服",
  };
  const catMap = {};
  for (const c of cat) catMap[c.dictValue] = c.dictLabel;
  const tags = (sub.data || []).map((d) => {
    const catKey = String(d.dictValue).split("_")[0];
    return { value: d.dictValue, label: d.dictLabel, category: catKey, categoryLabel: catMap[catKey] || catFallback[catKey] || catKey };
  });
  // 去重: 同 dictValue 可能出现两次(如 aispbj_08)
  const seen = new Set();
  const uniq = tags.filter((t) => (seen.has(t.value) ? false : seen.add(t.value)));
  // 已知周期任务大类补一条虚拟标签, 如 _cat_gcxj→工程巡检;
  // 其余大类是否出现由 runStats 按实际工单动态发现, 避免把无关字典项塞进配置页。
  for (const [v, label] of Object.entries(PERIODIC_CATEGORY_LABELS)) {
    const value = `_cat_${v}`;
    if (!seen.has(value)) { seen.add(value); uniq.push({ value, label, category: "periodic", categoryLabel: "周期性任务", isCategory: true }); }
  }
  return uniq;
}

export async function fetchProjects() {
  try {
    const j = await apiGet("/system/sysproject/listAll");
    return (j.data || j.rows || []).map((p) => ({ id: p.projectId, name: p.projectName }));
  } catch { return []; }
}

export async function fetchUsers() {
  try {
    const j = await apiGet("/system/user/select");
    return (j.data || j.rows || []).map((u) => ({ value: u.value, text: u.text }));
  } catch { return []; }
}

export async function runStats({ date = todayCN(), asOf = null, withTechnicians = false } = {}) {
  const [rows, tags, projects] = await Promise.all([fetchAllWorkorders(), fetchDicts(), fetchProjects()]);
  const tagMap = new Map(tags.map((t) => [t.value, t]));
  const catTagSet = new Set(tags.filter((t) => t.isCategory).map((t) => t.value));
  const subCatSet = new Set(tags.filter((t) => !t.isCategory).map((t) => t.category));
  const dynLabels = new Map(); // 数据中新出现、字典未预置的周期大类: _cat_x -> 中文名
  const projMap = new Map(projects.map((p) => [p.id, p.name]));
  const blank = () => ({ ongoing_total: 0, new_today: 0, unfinished_total: 0, new_today_unfinished: 0, finished_today: 0, finished_total: 0, voided_total: 0, all_total: 0 });
  const accumulate = (m, r, created, finished) => {
    // asOf 截止: created 晚于 asOf 的工单不计入任何累计/当日指标(晨报取昨日快照)
    if (asOf && created > asOf) return;
    m.all_total++;
    if (r.taskStatus === "1") { m.ongoing_total++; m.unfinished_total++; }
    if (r.taskStatus === "2") m.finished_total++;
    if (r.taskStatus === "4") m.voided_total++;
    if (created === date) {
      m.new_today++;
      if (r.taskStatus === "1") m.new_today_unfinished++;
    }
    if (r.taskStatus === "2" && finished === date) m.finished_today++;
  };
  const byTag = new Map();                                    // 全局: tagValue -> metrics
  const byProj = new Map();                                   // projectId -> {name, totals, byTag: Map}
  const urgent = [];                                          // 未完成且有期限、deadline<=报告日 的工单(逾期/今日到期)
  // 死单/重复单分析
  const normTitle = (s) => String(s || "").replace(/[\(（]\s*\d+\s*[\)）]\s*$/, "").trim();
  const genericTitles = new Set(["维修报事", "设备报警", "设备告警", "报修", "报事报修", "综合维修"]);
  for (const t of tags) genericTitles.add(t.label);
  const stale = { count30: 0, count60: 0, maxAge: 0, oldest: [] };
  const dupMap = new Map();
  const dateMs = new Date(date + "T00:00:00+08:00").getTime();
  for (const r of rows) {
    // 周期任务没有子类: 按大类归到 _cat_<大类>, 其余无子类历史数据仍归"未分类"
    const cat = r.busCategory ? String(r.busCategory) : "";
    const key = r.busSubcategory || (cat && (catTagSet.has(`_cat_${cat}`) || !subCatSet.has(cat)) ? `_cat_${cat}` : "_unknown");
    if (key.startsWith("_cat_") && !tagMap.has(key)) dynLabels.set(key, r.busCategoryDesc || cat);
    const created = String(r.createTime || "").slice(0, 10);
    const finished = String(r.finishTime || "").slice(0, 10);
    const pid = r.taskCompany ?? "_noproject";
    if (!byTag.has(key)) byTag.set(key, blank());
    accumulate(byTag.get(key), r, created, finished);
    if (!byProj.has(pid)) byProj.set(pid, { id: pid, name: r.taskCompanyName || projMap.get(pid) || String(pid), totals: blank(), byTag: new Map() });
    const pj = byProj.get(pid);
    accumulate(pj.totals, r, created, finished);
    if (!pj.byTag.has(key)) pj.byTag.set(key, blank());
    accumulate(pj.byTag.get(key), r, created, finished);
    if (r.taskStatus === "1") {
      // 滞留天数(相对报告日)
      const age = created ? Math.floor((dateMs - new Date(created + "T00:00:00+08:00").getTime()) / 86400000) : null;
      if (age !== null && age >= 30) {
        stale.count30++;
        if (age >= 60) stale.count60++;
        if (age > stale.maxAge) stale.maxAge = age;
        stale.oldest.push({ id: r.taskRequestid, title: r.taskTitle || r.busCategoryDesc || "", project: r.taskCompanyName || projMap.get(pid) || String(pid), tagKey: key, age });
        if (stale.oldest.length > 50) {
          stale.oldest.sort((a, b) => b.age - a.age);
          stale.oldest.length = 10;
        }
      }
      // 同题重复未完成(排除"维修报事"等通用标题)
      const nt = normTitle(r.taskTitle);
      if (nt && !genericTitles.has(nt)) {
        const dk = `${pid}|${nt}`;
        if (!dupMap.has(dk)) dupMap.set(dk, { title: nt, projectId: pid, project: r.taskCompanyName || projMap.get(pid) || String(pid), tagKey: key, count: 0, ids: [], maxAge: 0 });
        const g = dupMap.get(dk);
        g.count++;
        if (g.ids.length < 5) g.ids.push(r.taskRequestid);
        if (age !== null && age > g.maxAge) g.maxAge = age;
      }
    }
    if (r.taskStatus === "1" && r.deadline) {
      const dl = String(r.deadline).slice(0, 10);
      if (dl <= date) {
        const overdueDays = Math.round((new Date(date + "T00:00:00+08:00") - new Date(dl + "T00:00:00+08:00")) / 86400000);
        urgent.push({
          id: r.taskRequestid, title: r.taskTitle || r.busCategoryDesc || "",
          projectId: r.taskCompany, project: r.taskCompanyName || projMap.get(r.taskCompany) || String(r.taskCompany),
          busCategory: r.busCategory, busCategoryDesc: r.busCategoryDesc,
          busSubcategory: r.busSubcategory, busSubcategoryDesc: r.busSubcategoryDesc,
          tagKey: key, deadline: dl, overdueDays,
        });
      }
    }
  }
  const decorate = (value, m) => {
    const t = tagMap.get(value);
    if (!t && value.startsWith("_cat_")) {
      return { value, label: dynLabels.get(value) || value.slice(5), category: "periodic", categoryLabel: "周期性任务", ...m };
    }
    return {
      value,
      label: t ? t.label : (value === "_unknown" ? "未分类" : value),
      category: t ? t.category : "_other",
      categoryLabel: t ? t.categoryLabel : "其他",
      ...m,
    };
  };
  const sortTags = (arr) => arr.sort((a, b) => b.ongoing_total - a.ongoing_total || b.all_total - a.all_total);
  const tagStats = sortTags([...byTag.entries()].map(([v, m]) => decorate(v, m)));
  const projectStats = [...byProj.values()]
    .map((p) => ({ id: p.id, name: p.name, totals: p.totals, tags: sortTags([...p.byTag.entries()].map(([v, m]) => decorate(v, m))) }))
    .sort((a, b) => b.totals.all_total - a.totals.all_total);
  const totals = blank();
  for (const t of tagStats) for (const k of Object.keys(totals)) totals[k] += t[k];
  urgent.sort((a, b) => (a.deadline < b.deadline ? -1 : a.deadline > b.deadline ? 1 : 0));
  const urgentSummary = { total: urgent.length, overdue: urgent.filter((u) => u.overdueDays > 0).length, dueToday: urgent.filter((u) => u.overdueDays === 0).length };
  stale.oldest.sort((a, b) => b.age - a.age);
  stale.oldest = stale.oldest.slice(0, 10);
  const dupGroups = [...dupMap.values()].filter((g) => g.count >= 2).sort((a, b) => b.count - a.count);
  const duplicates = {
    totalGroups: dupGroups.length,
    totalOrders: dupGroups.reduce((s, g) => s + g.count, 0),
    groups: dupGroups.slice(0, 20),
  };
  let technicians = null;
  if (withTechnicians) {
    try {
      technicians = await attributeDate(rows, date);
    } catch (e) {
      technicians = { date, total: 0, attributed: 0, failed: 0, people: 0, today: [], rolling30: [], error: String(e.message || e).slice(0, 120) };
    }
  }
  return { date, generatedAt: new Date().toISOString(), workorderTotal: rows.length, totals, tags: tagStats, projects: projectStats, urgent, urgentSummary, stale, duplicates, technicians };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const s = await runStats();
  console.log(JSON.stringify(s, null, 2));
}
