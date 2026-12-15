import { Router, Request, Response } from 'express';
import { createClient } from '@supabase/supabase-js';
import { TW_CITY_CENTERS } from '../constants/city_centers';
import { drivingKmTo, tieredSurcharge, FULL_RATE_UNTIL_KM } from '../services/charterSurcharge';

/**
 * AI 客服知識庫（2026-12-15）
 *
 * GET /api/support-ai/knowledge
 * 把公開的價目表、行程方案、取消政策整理成一段繁體中文文字，給 Cloud Function `supportAiReply`
 * 當作 AI 客服回答的唯一依據。內容全部是客戶在 APP / 官網本來就看得到的公開資訊。
 * 後台改價錢、改取消政策後，最多 10 分鐘 AI 就會用新資料。
 */

const router = Router();

const supabase = createClient(
  process.env.SUPABASE_URL || '',
  process.env.SUPABASE_SERVICE_ROLE_KEY || ''
);

const CACHE_MS = 10 * 60 * 1000;
let cache: { text: string; at: number } | null = null;

const VEHICLE_NAMES: Record<string, string> = {
  S: 'S 5人座轎車',
  M: 'M 5人座休旅車',
  L: 'L 9人座',
  XL: 'XL Toyota Alphard',
};
const VEHICLE_ORDER = ['S', 'M', 'L', 'XL'];
const AIRPORTS: Array<[string, string]> = [
  ['tpe_price', '桃園機場'],
  ['tsa_price', '松山機場'],
  ['rmq_price', '台中清泉崗機場'],
  ['khh_price', '高雄小港機場'],
];
const REGION_LABELS: Record<string, string> = {
  default: '全台通用',
  north: '北部',
  central: '中部',
  south: '南部',
  east: '東部',
};

const byVehicle = (a: { vehicle_type: string }, b: { vehicle_type: string }) =>
  VEHICLE_ORDER.indexOf(a.vehicle_type) - VEHICLE_ORDER.indexOf(b.vehicle_type);

/** HTML → 純文字（法律文件存的是 HTML） */
function htmlToText(html: string): string {
  return html
    .replace(/<\/(p|h\d|li|div)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

async function buildKnowledge(): Promise<string> {
  const [charter, crossRegion, airport, regions, packages, policy, settings] = await Promise.all([
    supabase
      .from('vehicle_pricing')
      .select('region, vehicle_type, duration_hours, base_price, overtime_rate')
      .eq('is_active', true)
      .eq('country', 'TW'),
    supabase.from('cross_region_km_rates').select('vehicle_type, rate_per_km, free_km').eq('country', 'TW'),
    supabase
      .from('airport_transfer_pricing')
      .select('region, vehicle_type, tpe_price, tsa_price, rmq_price, khh_price')
      .eq('is_active', true),
    supabase
      .from('region_definitions')
      .select('region_key, parent_region_key, included_districts')
      .eq('is_active', true),
    supabase.from('tour_packages').select('name, city').eq('is_active', true).order('display_order'),
    supabase
      .from('legal_documents')
      .select('content')
      .eq('doc_key', 'cancellation_policy')
      .eq('role', 'customer')
      .eq('is_active', true)
      .maybeSingle(),
    supabase.from('system_settings').select('value').eq('key', 'pricing_config').maybeSingle(),
  ]);

  for (const r of [charter, crossRegion, airport, regions, packages]) {
    if (r.error) throw new Error(r.error.message);
  }

  const lines: string[] = [];

  lines.push('# 車型');
  for (const vt of VEHICLE_ORDER) lines.push(`- ${VEHICLE_NAMES[vt]}`);

  lines.push('', '# 包車（單位：新台幣）');
  const charterRows = [...(charter.data || [])].sort(
    (a, b) => String(a.region).localeCompare(String(b.region)) || byVehicle(a, b) || a.duration_hours - b.duration_hours
  );
  for (const r of charterRows) {
    const region = REGION_LABELS[r.region] || r.region;
    lines.push(
      `- ${region}｜${VEHICLE_NAMES[r.vehicle_type] || r.vehicle_type}｜${r.duration_hours} 小時 ${Number(r.base_price)} 元｜超時每小時 ${Number(r.overtime_rate)} 元`
    );
  }
  const rates = [...(crossRegion.data || [])].sort(byVehicle);
  const freeKm = rates[0]?.free_km ?? 50;
  lines.push('- 跨區費：包車行程以「行程所在的城市」為中心。上車地點、下車地點、行程中停靠的地點，只要有任何一個離這個城市比較遠，' +
    '就要收跨區費；全部都在行程城市附近（例如住台北、玩台北）就不會有跨區費。');
  lines.push(`  - 算法：用實際開車距離算「來回」公里數（司機要開過去再開回來）。來回 ${freeKm} 公里內免費；` +
    `${freeKm}～${FULL_RATE_UNTIL_KM} 公里按每公里費率全額收；超過 ${FULL_RATE_UNTIL_KM} 公里的部分半價`);
  lines.push('  - 每公里費率：' + rates.map((r) => `${VEHICLE_NAMES[r.vehicle_type] || r.vehicle_type} ${r.rate_per_km} 元`).join('、'));
  const from = TW_CITY_CENTERS['台北'];
  if (from && rates.length) {
    // 跟 pricing.ts /charter-surcharge 同一套算法（services/charterSurcharge.ts），金額才會一致
    const examples = ['宜蘭', '新竹', '台中', '高雄'].filter((c) => TW_CITY_CENTERS[c]);
    const kms = await Promise.all(
      examples.map((c) => drivingKmTo([from], TW_CITY_CENTERS[c]).then((r) => r.km[0]))
    );
    lines.push('  - 舉例（在台北市上車、下車，包其他城市的行程）：');
    examples.forEach((c, i) => {
      const rt = kms[i] * 2;
      lines.push(`    - 台北市到${c}市單程約 ${Math.round(kms[i])} 公里，來回約 ${Math.round(rt)} 公里：` +
        rates.map((r) => `${VEHICLE_NAMES[r.vehicle_type] || r.vehicle_type} 約 ${tieredSurcharge(rt, Number(r.rate_per_km), Number(r.free_km)).surcharge} 元`).join('、'));
    });
  }
  lines.push('  - APP 下單頁面的跨區費只依上車、下車地點計算；行程中停靠的地點如果離行程城市比較遠，這部分跨區費由司機在現場依實際路程另外收取');
  lines.push('  - 包車有加購接送機時，免收跨區費');

  lines.push('', '# 包車行程方案');
  for (const p of packages.data || []) lines.push(`- ${p.name}（${p.city || ''}）`);

  lines.push('', '# 機場接送（單程固定價，單位：新台幣）');
  lines.push('價格依上車/下車地點所在地區而定，同一地區不分距離。');
  const districts = new Map<string, string>();
  for (const r of regions.data || []) {
    const list = (r.included_districts || []).filter(Boolean);
    if (list.length) districts.set(r.region_key, list.join('、'));
  }
  const airportByRegion = new Map<string, any[]>();
  for (const r of airport.data || []) {
    if (!airportByRegion.has(r.region)) airportByRegion.set(r.region, []);
    airportByRegion.get(r.region)!.push(r);
  }
  for (const [region, rows] of [...airportByRegion.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const d = districts.get(region);
    lines.push(`## ${region}${d ? `（包含：${d}）` : ''}`);
    for (const r of rows.sort(byVehicle)) {
      const prices = AIRPORTS.map(([col, name]) => `${name} ${r[col] ?? '-'}`).join('／');
      lines.push(`- ${VEHICLE_NAMES[r.vehicle_type] || r.vehicle_type}：${prices}`);
    }
  }

  const depositRate = Number((settings.data as any)?.value?.depositRate);
  lines.push('', '# 付款');
  if (depositRate > 0) {
    lines.push(`- 下單時先付訂金，訂金為訂單金額的 ${Math.round(depositRate * 100)}%`);
  }
  lines.push('- 出發前 2 小時內才下的急單，需全額付款');

  // 常見規則：公司規定、資料庫沒有的。新增規則加在這裡
  lines.push('', '# 常見規則');
  lines.push('- 包車跨區費：上車、下車、行程中停靠的地點只要有一個離行程城市比較遠，就會收跨區費。APP 下單時只先算上下車地點；停靠點造成的跨區費，由司機在現場依實際路程另外收取。');

  const policyText = policy.data?.content ? htmlToText(policy.data.content) : '';
  if (policyText) {
    lines.push('', '# 取消政策（客戶下單前已同意）', policyText);
  }

  return lines.join('\n');
}

router.get('/knowledge', async (_req: Request, res: Response) => {
  try {
    if (!cache || Date.now() - cache.at > CACHE_MS) {
      cache = { text: await buildKnowledge(), at: Date.now() };
    }
    res.json({ success: true, text: cache.text, generatedAt: new Date(cache.at).toISOString() });
  } catch (error) {
    console.error('[SupportKnowledge] 產生知識庫失敗:', error);
    res.status(500).json({ success: false, error: '產生知識庫失敗' });
  }
});

export default router;
