// 一次性回填技工完成台账: node ge_backfill_technicians.mjs [天数=30]
import { fetchAllWorkorders } from "./ge_stats.mjs";
import { attributeRange } from "./ge_technicians.mjs";

const days = Number(process.argv[2] || 30);
const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
const rows = await fetchAllWorkorders();
const res = await attributeRange(rows, days, today);
console.log(JSON.stringify({ ok: true, ...res }));
