// 技工完成归因: 拉取工单详情时间线(/task/request/pc/instpage), 取最后一位非管理员/AI 的人工操作人
// 归因结果缓存到 data/technician_ledger.json, 供每日"今日完成榜"与"近30日累计榜"复用
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getToken } from "./ge_login.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const todayCN = (d = new Date()) => d.toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
const config = JSON.parse(await readFile(join(__dirname, "config.json"), "utf8"));
const API = `${config.baseUrl}${config.apiPrefix}`;
const LEDGER_PATH = join(__dirname, "data", "technician_ledger.json");
const IGNORED_USERS = new Set(["admin", "wyai", "system", "iot", "aibj", "energy-agent"]);
// 登录账号本人(管理者/批量导入操作人)不计入"技工完成榜"
const SELF_USER = String(config.username || "").toLowerCase();

async function readLedger() {
  try { return JSON.parse(await readFile(LEDGER_PATH, "utf8")); } catch { return {}; }
}
async function writeLedger(ledger) {
  await mkdir(join(__dirname, "data"), { recursive: true });
  await writeFile(LEDGER_PATH, JSON.stringify(ledger));
}

// 从 comments 时间线取完成人: 排除 admin/AI/登录账号本人, 取最后一条"姓名 动作"记录
export function technicianOf(comments) {
  const humans = (comments || []).filter(
    (c) =>
      c.createBy &&
      !IGNORED_USERS.has(String(c.createBy)) &&
      String(c.createBy).toLowerCase() !== SELF_USER &&
      /^\S+\s+\S/.test(String(c.createName || ""))
  );
  const last = humans[humans.length - 1];
  if (!last) return null;
  return { name: String(last.createName).trim().split(/\s+/)[0], user: String(last.createBy) };
}

async function fetchTimeline(id, token) {
  const res = await fetch(`${API}/task/request/pc/instpage?taskRequestid=${id}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  if (j.code === 401) { const e = new Error("token-expired"); e.code = 401; throw e; }
  if (j.code !== 200) throw new Error(`code ${j.code}`);
  return j.data || {};
}

// 有限并发
async function mapLimit(items, limit, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

// 为一条工单归因(带 1 次重试 + token 过期重登)
async function attributeOne(id) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const token = await getToken();
      const d = await fetchTimeline(id, token);
      return technicianOf(d.comments);
    } catch (e) {
      if (e.code === 401) {
        const { login } = await import("./ge_login.mjs");
        await login({ quiet: true }).catch(() => {});
        continue;
      }
      if (attempt >= 2) return null;
      await new Promise((r) => setTimeout(r, 1200));
    }
  }
  return null;
}

// 批量归因并写入台账; done 为 [{taskRequestid, finishTime}]
async function attributeBatch(done, ledger, concurrency = 4) {
  const missing = done.filter((r) => !ledger[String(r.taskRequestid)]);
  let failed = 0;
  await mapLimit(missing, concurrency, async (r) => {
    const rec = await attributeOne(r.taskRequestid);
    if (!rec) { failed++; return; }
    ledger[String(r.taskRequestid)] = { name: rec.name, user: rec.user, date: String(r.finishTime || "").slice(0, 10) };
  });
  return failed;
}

// 指定日期的今日完成榜 + 近 30 日滚动榜
export async function attributeDate(rows, date = todayCN(), { concurrency = 4 } = {}) {
  const done = rows.filter((r) => r.taskStatus === "2" && String(r.finishTime || "").slice(0, 10) === date);
  const ledger = await readLedger();
  let failed = 0;
  try { failed = await attributeBatch(done, ledger, concurrency); } catch { failed = done.length; }
  try { await writeLedger(ledger); } catch {}
  const cnt = {};
  for (const r of done) {
    const e = ledger[String(r.taskRequestid)];
    if (!e?.name) continue;
    if (e.user && String(e.user).toLowerCase() === SELF_USER) continue;
    cnt[e.name] = (cnt[e.name] || 0) + 1;
  }
  const today = Object.entries(cnt).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
  const attributed = today.reduce((s, x) => s + x.count, 0);
  return { date, total: done.length, attributed, failed, people: today.length, today, rolling30: rolling(ledger, 30, date) };
}

// 台账窗口内累计
export function rolling(ledger, days, endDate = todayCN()) {
  const end = Date.parse(`${endDate}T00:00:00+08:00`);
  const start = end - (days - 1) * 86400000;
  const cnt = {};
  for (const e of Object.values(ledger)) {
    if (!e?.name || !e?.date) continue;
    if (e.user && String(e.user).toLowerCase() === SELF_USER) continue;
    const t = Date.parse(`${e.date}T00:00:00+08:00`);
    if (t >= start && t <= end) cnt[e.name] = (cnt[e.name] || 0) + 1;
  }
  return Object.entries(cnt).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
}

// 一次性回填: 归因最近 days 天已归档工单(供近30日榜有历史基数)
export async function attributeRange(rows, days = 30, endDate = todayCN(), { concurrency = 4 } = {}) {
  const end = Date.parse(`${endDate}T00:00:00+08:00`);
  const start = end - (days - 1) * 86400000;
  const done = rows.filter((r) => {
    if (r.taskStatus !== "2") return false;
    const t = Date.parse(`${String(r.finishTime || "").slice(0, 10)}T00:00:00+08:00`);
    return t >= start && t <= end;
  });
  const ledger = await readLedger();
  const before = Object.keys(ledger).length;
  const failed = await attributeBatch(done, ledger, concurrency);
  await writeLedger(ledger);
  return { days, total: done.length, attributed: Object.keys(ledger).length - before, failed, ledgerSize: Object.keys(ledger).length };
}
