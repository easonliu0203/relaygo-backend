import { haversineKm } from '../constants/city_centers';

/**
 * 包車跨區費（2026-12-15 新算法）
 *
 * 計費路程 = 來回 × max(上車地→行程城市中心, 下車地→行程城市中心) 的「實際開車距離」（Google Distance Matrix）
 * 分段收費（來回公里）：
 *   0 ~ free_km（50）        免費
 *   free_km ~ 200            全額 × 每公里費率
 *   200 以上的部分            半價
 * 例：台北 → 宜蘭，單程 64 km、來回 128 km；9人座 12 元/km → (128 - 50) × 12 ≈ 940 元
 *
 * Google 查不到時 fallback：直線距離 × ROAD_FACTOR。
 */

export const ROAD_FACTOR = 1.3;
export const FULL_RATE_UNTIL_KM = 200;
export const FAR_RATE_RATIO = 0.5;

const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY || process.env.GOOGLE_PLACES_API_KEY || '';
const CACHE_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_MAX = 5000;
const cache = new Map<string, { km: number; at: number }>();

type LatLng = { lat: number; lng: number };

const key = (a: LatLng, b: LatLng) =>
  `${a.lat.toFixed(3)},${a.lng.toFixed(3)}>${b.lat.toFixed(3)},${b.lng.toFixed(3)}`;

/** 每個起點到 dest 的開車公里數；Google 失敗的用直線 × ROAD_FACTOR */
export async function drivingKmTo(
  origins: LatLng[],
  dest: LatLng
): Promise<{ km: number[]; source: 'google' | 'estimate' }> {
  const out: (number | null)[] = origins.map((o) => {
    const hit = cache.get(key(o, dest));
    return hit && Date.now() - hit.at < CACHE_MS ? hit.km : null;
  });
  const missing = origins.map((o, i) => (out[i] === null ? i : -1)).filter((i) => i >= 0);
  let source: 'google' | 'estimate' = 'google';

  if (missing.length && GOOGLE_API_KEY) {
    try {
      const url = 'https://maps.googleapis.com/maps/api/distancematrix/json'
        + `?origins=${encodeURIComponent(missing.map((i) => `${origins[i].lat},${origins[i].lng}`).join('|'))}`
        + `&destinations=${encodeURIComponent(`${dest.lat},${dest.lng}`)}`
        + `&mode=driving&key=${GOOGLE_API_KEY}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      const data = (await res.json()) as any;
      missing.forEach((i, row) => {
        const el = data?.rows?.[row]?.elements?.[0];
        if (el?.status === 'OK' && typeof el.distance?.value === 'number') {
          const km = el.distance.value / 1000;
          out[i] = km;
          if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
          cache.set(key(origins[i], dest), { km, at: Date.now() });
        }
      });
    } catch (e) {
      console.warn('[Charter Surcharge] Google Distance Matrix 失敗，改用直線估算:', (e as Error).message);
    }
  }

  const km = origins.map((o, i) => {
    if (out[i] !== null) return out[i] as number;
    source = 'estimate';
    return haversineKm(o.lat, o.lng, dest.lat, dest.lng) * ROAD_FACTOR;
  });
  return { km, source };
}

/** 來回公里 → 跨區費（分段：免費 / 全額 / 半價） */
export function tieredSurcharge(roundTripKm: number, ratePerKm: number, freeKm: number) {
  const fullKm = Math.max(0, Math.min(roundTripKm, FULL_RATE_UNTIL_KM) - freeKm);
  const farKm = Math.max(0, roundTripKm - Math.max(FULL_RATE_UNTIL_KM, freeKm));
  const surcharge = Math.round(fullKm * ratePerKm + farKm * ratePerKm * FAR_RATE_RATIO);
  return { surcharge, fullKm, farKm };
}
