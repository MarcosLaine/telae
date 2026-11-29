-- =========================================================
-- Patch 002 — compra pelo site (Mercado Pago) + frete automático (Melhor Envio)
-- =========================================================

-- ---------- Tokens privados (nunca legíveis pelo navegador) ----------
create table if not exists public.store_secrets (
  name text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);
alter table public.store_secrets enable row level security;
revoke all on public.store_secrets from anon, authenticated;
-- sem policies: só o servidor (service role, nas Edge Functions) lê.

-- Salva/remove um token (só admin). Também liga/desliga a flag pública na config.
create or replace function public.set_secret(p_name text, p_value text)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare flag text;
begin
  if not public.is_admin() then raise exception 'Sem permissão'; end if;
  if p_name = 'mp_access_token' then flag := 'mp_enabled';
  elsif p_name = 'me_token' then flag := 'me_enabled';
  else raise exception 'Token desconhecido'; end if;

  if coalesce(trim(p_value), '') = '' then
    delete from public.store_secrets where name = p_name;
  else
    insert into public.store_secrets (name, value, updated_at) values (p_name, trim(p_value), now())
    on conflict (name) do update set value = excluded.value, updated_at = now();
  end if;

  insert into public.settings (id, data) values (1, '{}'::jsonb) on conflict (id) do nothing;
  update public.settings
     set data = jsonb_set(data, array[flag], to_jsonb(coalesce(trim(p_value), '') <> '')), updated_at = now()
   where id = 1;
  return public.secrets_status();
end $$;

-- Mostra ao admin se cada token está configurado (sem revelar o valor)
create or replace function public.secrets_status()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare r jsonb := '{}'::jsonb; s record;
begin
  if not public.is_admin() then raise exception 'Sem permissão'; end if;
  for s in select * from public.store_secrets loop
    r := r || jsonb_build_object(s.name, jsonb_build_object(
      'tail', right(s.value, 4),
      'test', s.value like 'TEST-%',
      'updated_at', s.updated_at));
  end loop;
  return r;
end $$;

revoke all on function public.set_secret(text, text) from public;
revoke all on function public.secrets_status() from public;
grant execute on function public.set_secret(text, text) to authenticated;
grant execute on function public.secrets_status() to authenticated;

-- ---------- Medidas para o frete (opcionais; sem preencher usa o padrão da loja) ----------
alter table public.products add column if not exists weight_kg numeric(6,3);
alter table public.products add column if not exists height_cm int;
alter table public.products add column if not exists width_cm int;
alter table public.products add column if not exists length_cm int;

-- ---------- Pagamento nos pedidos ----------
alter table public.orders add column if not exists mp_preference_id text;
alter table public.orders add column if not exists mp_payment_id text;
alter table public.orders add column if not exists mp_status text;
alter table public.orders add column if not exists paid_at timestamptz;

-- Confirma pagamento (chamada só pelo servidor). Idempotente; baixa o estoque uma única vez.
create or replace function public.mark_order_paid(p_code text, p_payment_id text, p_method text, p_amount numeric)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare o public.orders; it jsonb; prod public.products; warn text := '';
begin
  update public.orders
     set status = 'pago', paid_at = now(), mp_payment_id = p_payment_id, mp_status = 'approved',
         payment_method = coalesce(nullif(p_method, ''), payment_method), updated_at = now()
   where code = p_code and status in ('novo', 'aguardando_pagamento', 'cancelado')
     and p_amount >= total - 0.01
  returning * into o;
  if not found then return jsonb_build_object('updated', false); end if;

  for it in select * from jsonb_array_elements(o.items) loop
    select * into prod from public.products where id = (it->>'id')::uuid for update;
    if found and not prod.made_to_order then
      if prod.stock < coalesce((it->>'qty')::int, 1) then
        warn := warn || 'Atenção: "' || prod.name || '" já estava sem estoque quando este pagamento entrou. ';
      end if;
      update public.products set stock = greatest(0, stock - coalesce((it->>'qty')::int, 1)) where id = prod.id;
    end if;
  end loop;
  if warn <> '' then
    update public.orders set admin_notes = trim(warn || admin_notes) where id = o.id;
  end if;
  return jsonb_build_object('updated', true);
end $$;
revoke all on function public.mark_order_paid(text, text, text, numeric) from public, anon, authenticated;

-- Página de retorno do pagamento (sem dados pessoais)
create or replace function public.order_public(p_code text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'code', code, 'status', status, 'mp_status', mp_status, 'total', total, 'shipping_fee', shipping_fee,
    'shipping', jsonb_build_object('method', shipping->>'method', 'service', shipping->>'service', 'days', shipping->'days'),
    'items', (select coalesce(jsonb_agg(jsonb_build_object('slug', i->>'slug', 'name', i->>'name', 'image', i->>'image', 'color', i->>'color', 'price', i->'price', 'made_to_order', i->'made_to_order', 'production_days', i->'production_days')), '[]'::jsonb)
              from jsonb_array_elements(items) i),
    'first_name', split_part(customer->>'name', ' ', 1),
    'created_at', created_at)
  from public.orders where upper(code) = upper(trim(p_code)) limit 1;
$$;
grant execute on function public.order_public(text) to anon, authenticated;

-- ---------- Padrões de frete na configuração ----------
update public.settings set data = jsonb_build_object(
  'origin_cep', '', 'pickup_enabled', true,
  'pkg_weight', 0.8, 'pkg_height', 15, 'pkg_width', 30, 'pkg_length', 35,
  'mp_enabled', false, 'me_enabled', false) || data
where id = 1;
