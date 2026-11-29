// Telaé — Edge Function "loja"
// Ações: quote (frete), checkout (cria pedido + pagamento Mercado Pago), sync (confere pagamento)
// e recebe as notificações (webhook) do Mercado Pago.
// Deploy com "Verify JWT" DESLIGADO (o Mercado Pago chama sem token).
import { createClient } from 'npm:@supabase/supabase-js@2.45.4';

const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false },
});
const FN_URL = `${Deno.env.get('SUPABASE_URL')}/functions/v1/loja`;
const SITE_DEFAULT = 'https://telaebolsas.vercel.app';
const ALLOWED_ORIGINS = [
  /^https:\/\/telaebolsas(-[a-z0-9-]+)?\.vercel\.app$/,
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,
];

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
class UserError extends Error {}

const digits = (s: unknown) => String(s ?? '').replace(/\D/g, '');
const clip = (s: unknown, n: number) => String(s ?? '').trim().slice(0, n);
const round2 = (n: number) => Math.round(n * 100) / 100;

async function secret(name: string) {
  const { data } = await sb.from('store_secrets').select('value').eq('name', name).maybeSingle();
  return (data?.value as string) || '';
}
async function getSettings(): Promise<Record<string, any>> {
  const { data } = await sb.from('settings').select('data').eq('id', 1).maybeSingle();
  return (data?.data as Record<string, any>) || {};
}
async function getProduct(slug: string) {
  const { data } = await sb.from('products').select('*').eq('slug', slug).eq('active', true).maybeSingle();
  if (!data) throw new UserError('Esta bolsa não está mais disponível.');
  if (!data.made_to_order && data.stock <= 0) throw new UserError('Esta peça já foi vendida. Toque em “Quero personalizar” para encomendar uma parecida.');
  return data;
}

/* ---------------- Frete ---------------- */
// price = o que a cliente paga; label_price = custo da etiqueta (só o servidor e o painel veem)
type ShipOpt = { id: string; name: string; company: string; price: number; label_price?: number; days: number | null; method: 'envio' | 'retirada' };

// Acréscimo configurado no painel (R$ fixo + % sobre a etiqueta), embutido no frete mostrado à cliente
function withExtra(label: number, S: Record<string, any>) {
  const fixed = Math.max(0, Number(S.ship_extra_fixed) || 0);
  const pct = Math.max(0, Number(S.ship_extra_pct) || 0);
  return round2(label + fixed + label * pct / 100);
}

async function shippingOptions(p: any, S: Record<string, any>, cep: string): Promise<ShipOpt[]> {
  const opts: ShipOpt[] = [];
  if (S.pickup_enabled !== false) {
    opts.push({ id: 'retirada', name: `Retirar em ${S.city || 'Bom Despacho - MG'}`, company: '', price: 0, days: null, method: 'retirada' });
  }
  if (cep.length !== 8) return opts;

  const token = await secret('me_token');
  const origin = digits(S.origin_cep);
  let quoted: ShipOpt[] = [];
  if (token && origin.length === 8) {
    const pkg = {
      weight: Number(p.weight_kg || S.pkg_weight || 0.8),
      height: Number(p.height_cm || S.pkg_height || 15),
      width: Number(p.width_cm || S.pkg_width || 30),
      length: Number(p.length_cm || S.pkg_length || 35),
    };
    try {
      const r = await fetch('https://www.melhorenvio.com.br/api/v2/me/shipment/calculate', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'User-Agent': `Telae Loja (${S.email || 'loja telae'})`,
        },
        body: JSON.stringify({
          from: { postal_code: origin },
          to: { postal_code: cep },
          products: [{ id: String(p.id), ...pkg, insurance_value: Number(p.price), quantity: 1 }],
          options: { receipt: false, own_hand: false },
        }),
      });
      const arr = await r.json().catch(() => null);
      if (r.ok && Array.isArray(arr)) {
        quoted = arr
          .filter((o: any) => !o.error && Number(o.custom_price ?? o.price) > 0)
          .map((o: any) => ({
            id: `me:${o.id}`,
            name: String(o.name || ''),
            company: String(o.company?.name || ''),
            label_price: round2(Number(o.custom_price ?? o.price)),
            price: withExtra(round2(Number(o.custom_price ?? o.price)), S),
            days: Number(o.custom_delivery_time ?? o.delivery_time) || null,
            method: 'envio' as const,
          }))
          .sort((a: ShipOpt, b: ShipOpt) => a.price - b.price)
          .slice(0, 5);
      } else {
        console.error('Melhor Envio', r.status, JSON.stringify(arr)?.slice(0, 500));
      }
    } catch (e) {
      console.error('Melhor Envio falhou', e);
    }
  }
  if (!quoted.length && Number(S.shipping_flat) > 0) {
    const flat = round2(Number(S.shipping_flat));
    quoted = [{ id: 'flat', name: 'Envio pelos Correios', company: '', label_price: flat, price: withExtra(flat, S), days: null, method: 'envio' }];
  }
  return opts.concat(quoted);
}

async function actionQuote(body: any) {
  const S = await getSettings();
  const p = await getProduct(clip(body.slug, 120));
  const cep = digits(body.cep);
  const options = await shippingOptions(p, S, cep);
  if (cep.length === 8 && !options.some((o) => o.method === 'envio')) {
    throw new UserError('Não conseguimos calcular o frete para este CEP agora. Confira o CEP ou fale com a Raquel no WhatsApp.');
  }
  // a cliente recebe só o valor final do frete
  return { options: options.map(({ label_price: _l, ...o }) => o) };
}

/* ---------------- Checkout ---------------- */
async function newCode() {
  for (;;) {
    const code = 'TL' + crypto.randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase();
    const { data } = await sb.from('orders').select('id').eq('code', code).maybeSingle();
    if (!data) return code;
  }
}

async function actionCheckout(body: any, req: Request) {
  const token = await secret('mp_access_token');
  if (!token) throw new UserError('O pagamento online ainda não está ativo. Fale com a Raquel pelo WhatsApp.');
  const S = await getSettings();
  const p = await getProduct(clip(body.slug, 120));

  const c = body.customer || {};
  const customer = { name: clip(c.name, 120), email: clip(c.email, 120).toLowerCase(), phone: clip(c.phone, 30) };
  if (customer.name.split(/\s+/).length < 2) throw new UserError('Informe seu nome completo.');
  if (!/^\S+@\S+\.\S+$/.test(customer.email)) throw new UserError('Informe um e-mail válido.');
  if (digits(customer.phone).length < 10) throw new UserError('Informe seu WhatsApp com DDD.');

  const cep = digits(body.cep);
  const options = await shippingOptions(p, S, cep);
  const ship = options.find((o) => o.id === body.shipping_id);
  if (!ship) throw new UserError('Escolha a forma de entrega novamente (o frete foi atualizado).');

  let address: Record<string, string> = {};
  if (ship.method === 'envio') {
    const a = body.address || {};
    address = {
      cep, street: clip(a.street, 160), number: clip(a.number, 20), complement: clip(a.complement, 80),
      district: clip(a.district, 80), city: clip(a.city, 80), uf: clip(a.uf, 2).toUpperCase(),
    };
    if (!address.street || !address.number || !address.district || !address.city || address.uf.length !== 2) {
      throw new UserError('Preencha o endereço completo de entrega.');
    }
  }

  const colors: string[] = p.colors || [];
  const color = colors.includes(body.color) ? body.color : (colors[0] || '');
  const price = round2(Number(p.price));
  const item = {
    id: p.id, slug: p.slug, name: p.name, price, qty: 1, color, image: p.images?.[0] || '',
    made_to_order: p.made_to_order, production_days: p.production_days,
  };
  const total = round2(price + ship.price);
  const code = await newCode();

  const { error: insErr } = await sb.from('orders').insert({
    code,
    customer,
    shipping: {
      method: ship.method, service: [ship.company, ship.name].filter(Boolean).join(' · '), service_id: ship.id, days: ship.days, address,
      label_price: ship.label_price ?? 0, extra: round2(ship.price - (ship.label_price ?? 0)),
    },
    items: [item],
    subtotal: price, discount: 0, shipping_fee: ship.price, total,
    payment_method: 'mercadopago',
    notes: clip(body.notes, 1000),
    status: 'aguardando_pagamento',
  });
  if (insErr) throw insErr;

  const reqOrigin = req.headers.get('origin') || '';
  const site = ALLOWED_ORIGINS.some((re) => re.test(reqOrigin)) ? reqOrigin : SITE_DEFAULT;
  const back = `${site}/?pedido=${code}`;
  const abs = (u: string) => (/^https?:/.test(u) ? u : `${SITE_DEFAULT}/${u.replace(/^\//, '')}`);
  const [first, ...rest] = customer.name.split(/\s+/);

  const items: any[] = [{
    id: p.id, title: `${p.name}${color && colors.length > 1 ? ` (${color})` : ''}`.slice(0, 250),
    description: 'Bolsa artesanal Telaé', picture_url: item.image ? abs(item.image) : undefined,
    category_id: 'fashion', quantity: 1, currency_id: 'BRL', unit_price: price,
  }];
  if (ship.price > 0) {
    items.push({ id: 'frete', title: `Frete: ${[ship.company, ship.name].filter(Boolean).join(' ')}`.slice(0, 250), quantity: 1, currency_id: 'BRL', unit_price: ship.price });
  }

  const pref = {
    items,
    payer: { name: first, surname: rest.join(' '), email: customer.email,
      phone: { area_code: digits(customer.phone).replace(/^55(?=\d{10,11}$)/, '').slice(0, 2), number: digits(customer.phone).replace(/^55(?=\d{10,11}$)/, '').slice(2) } },
    external_reference: code,
    back_urls: { success: back, pending: back, failure: back },
    auto_return: 'approved',
    notification_url: FN_URL,
    statement_descriptor: 'TELAE',
    payment_methods: { excluded_payment_types: [{ id: 'ticket' }, { id: 'atm' }], installments: 12 },
    metadata: { order_code: code },
  };

  const r = await fetch('https://api.mercadopago.com/checkout/preferences', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Idempotency-Key': code },
    body: JSON.stringify(pref),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.init_point) {
    console.error('Mercado Pago preference', r.status, JSON.stringify(data).slice(0, 800));
    await sb.from('orders').update({ status: 'cancelado', admin_notes: 'Falha ao abrir o pagamento no Mercado Pago (verifique o Access Token).' }).eq('code', code);
    throw new UserError('Não foi possível abrir o pagamento agora. Tente de novo em instantes ou fale com a Raquel no WhatsApp.');
  }
  await sb.from('orders').update({ mp_preference_id: data.id }).eq('code', code);
  const url = token.startsWith('TEST-') ? (data.sandbox_init_point || data.init_point) : data.init_point;
  return { code, url };
}

/* ---------------- Pagamentos ---------------- */
async function fetchPayment(token: string, id: string) {
  const r = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${token}` } });
  return r.ok ? await r.json() : null;
}
async function latestPaymentFor(token: string, code: string) {
  const u = `https://api.mercadopago.com/v1/payments/search?external_reference=${encodeURIComponent(code)}&sort=date_created&criteria=desc&limit=10`;
  const r = await fetch(u, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) return null;
  const d = await r.json();
  const list: any[] = d.results || [];
  return list.find((x) => x.status === 'approved') || list[0] || null;
}

// Fonte da verdade é sempre a API do Mercado Pago: notificações falsas não confirmam nada.
async function applyPayment(pay: any) {
  const code = String(pay?.external_reference || '');
  if (!code) return null;
  if (pay.status === 'approved') {
    const method = pay.payment_method_id === 'pix' ? 'pix' : String(pay.payment_type_id || '');
    const { error } = await sb.rpc('mark_order_paid', { p_code: code, p_payment_id: String(pay.id), p_method: method, p_amount: Number(pay.transaction_amount) });
    if (error) console.error('mark_order_paid', error);
  } else {
    await sb.from('orders').update({ mp_status: String(pay.status), mp_payment_id: String(pay.id), updated_at: new Date().toISOString() })
      .eq('code', code).eq('status', 'aguardando_pagamento');
  }
  return code;
}

async function actionSync(body: any) {
  const code = clip(body.code, 20).toUpperCase();
  const token = await secret('mp_access_token');
  if (token && code) {
    const pid = digits(body.payment_id);
    let pay = pid ? await fetchPayment(token, pid) : null;
    if (!pay || pay.external_reference !== code) pay = await latestPaymentFor(token, code);
    if (pay && pay.external_reference === code) await applyPayment(pay);
  }
  const { data } = await sb.rpc('order_public', { p_code: code });
  if (!data) throw new UserError('Pedido não encontrado.');
  return { order: data };
}

async function webhook(url: URL, body: any) {
  const token = await secret('mp_access_token');
  if (!token) return;
  const type = body?.type || url.searchParams.get('type') || url.searchParams.get('topic');
  const id = body?.data?.id || url.searchParams.get('data.id') || url.searchParams.get('id');
  if (type !== 'payment' || !id) return;
  const pay = await fetchPayment(token, digits(id));
  if (pay) await applyPayment(pay);
}

/* ---------------- Entrada ---------------- */
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const url = new URL(req.url);
  let body: any = {};
  try { body = req.method === 'POST' ? await req.json() : {}; } catch { body = {}; }

  try {
    switch (body.action) {
      case 'quote': return json(await actionQuote(body));
      case 'checkout': return json(await actionCheckout(body, req));
      case 'sync': return json(await actionSync(body));
      default:
        // Notificação do Mercado Pago: responde 200 sempre para não gerar reenvios infinitos.
        try { await webhook(url, body); } catch (e) { console.error('webhook', e); }
        return json({ ok: true });
    }
  } catch (e) {
    if (e instanceof UserError) return json({ error: e.message }, 400);
    console.error(e);
    return json({ error: 'Erro inesperado. Tente novamente.' }, 500);
  }
});
