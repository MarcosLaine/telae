// Reserva do keep-alive do Supabase: a Vercel chama isto 1x por dia (ver vercel.json → crons).
const URL = 'https://bxyugzfovhchouqaqyjg.supabase.co';

export default async function handler(req, res) {
  try {
    const cfg = await fetch(`https://${req.headers.host}/js/config.js`).then((r) => r.text());
    const key = (cfg.match(/SUPABASE_ANON_KEY = '([^']+)'/) || [])[1];
    const r = await fetch(`${URL}/rest/v1/products?select=id&limit=1`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
    res.status(r.ok ? 200 : 502).json({ ok: r.ok, status: r.status, at: new Date().toISOString() });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e) });
  }
}
