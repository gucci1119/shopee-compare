-- One inventory row represents one physical unit. Shopee already owns shopee_sn.
begin;
set local lock_timeout = '3s';

alter table public.inventory
  add column joom_store_id text,
  add column joom_order_id text,
  add column joom_variant_sku text,
  add column joom_order_quantity integer,
  add constraint inventory_one_market_order check (
    (joom_store_id is null and joom_order_id is null and
      joom_variant_sku is null and joom_order_quantity is null)
    or
    (coalesce(btrim(joom_store_id), '') <> '' and coalesce(btrim(joom_order_id), '') <> '' and
      coalesce(btrim(joom_variant_sku), '') <> '' and coalesce(joom_order_quantity, 0) > 0 and
      coalesce(btrim(shopee_sn), '') = '' and status is not distinct from '販売済み' and
      sku is not distinct from joom_variant_sku)
  ) not valid;

-- The tracking job reads waiting units before fetching carrier results. A unit
-- may be received and sold on Joom before that job submits its bulk update.
create function public.preserve_joom_sale_on_tracking_update()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  tracking_fields constant text[] := array[
    'status', 'edited_at', 'delivery_synced_at', 'delivery_status',
    'delivery_place', 'delivery_eta', 'delivery_history', 'row_updated_at'
  ];
begin
  -- The existing inventory timestamp trigger also sets row_updated_at.
  -- Automatic receipt sets both timestamps to the same value. Keep other
  -- inventory edits subject to the one-market-order constraint below the trigger.
  if new.delivery_synced_at is not null and new.edited_at = new.delivery_synced_at and
     new.edited_at is distinct from old.edited_at and
     to_jsonb(new) - tracking_fields = to_jsonb(old) - tracking_fields then
    new.status := old.status;
    new.edited_at := old.edited_at;

    if new.delivery_synced_at < old.delivery_synced_at then
      new.delivery_synced_at := old.delivery_synced_at;
      new.delivery_status := old.delivery_status;
      new.delivery_place := old.delivery_place;
      new.delivery_eta := old.delivery_eta;
      new.delivery_history := old.delivery_history;
    end if;
  end if;
  return new;
end;
$function$;

revoke all on function public.preserve_joom_sale_on_tracking_update() from public, anon, authenticated;

create trigger preserve_joom_sale_on_tracking_update
  before update of status on public.inventory
  for each row
  when (old.joom_order_id is not null and new.status = '在庫保管中')
  execute function public.preserve_joom_sale_on_tracking_update();

-- A stock split can run from a browser snapshot older than the Joom allocation.
create function public.prevent_delete_of_allocated_joom_stock()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $function$
begin
  raise exception 'Inventory is allocated to a Joom order'
    using errcode = '23514';
end;
$function$;

revoke all on function public.prevent_delete_of_allocated_joom_stock() from public, anon, authenticated;

create trigger prevent_delete_of_allocated_joom_stock
  before delete on public.inventory
  for each row
  when (old.joom_order_id is not null)
  execute function public.prevent_delete_of_allocated_joom_stock();

create function public.claim_joom_inventory(
  p_store_id text,
  p_order_id text,
  p_variant_sku text,
  p_quantity integer,
  p_item_ids text[]
)
returns text[]
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  current_item public.inventory%rowtype;
  wanted_count integer := cardinality(p_item_ids);
  checked_count integer := 0;
  new_count integer := 0;
  assigned_items text[];
begin
  if coalesce(btrim(p_store_id), '') = '' or coalesce(btrim(p_order_id), '') = '' or
     coalesce(btrim(p_variant_sku), '') = '' or coalesce(p_quantity, 0) < 1 or
     coalesce(wanted_count, 0) < 1 or wanted_count > p_quantity or
     wanted_count <> (select count(distinct id) from unnest(p_item_ids) as ids(id) where btrim(id) <> '') then
    raise exception using errcode = '22023', message = 'Invalid Joom order or inventory selection';
  end if;

  -- Serialise claims for one order, including requests for disjoint inventory rows.
  perform pg_advisory_xact_lock(hashtextextended(jsonb_build_array(p_store_id, p_order_id)::text, 0));

  if exists (select 1 from public.inventory
    where joom_store_id = p_store_id and joom_order_id = p_order_id
      and (joom_variant_sku <> p_variant_sku or joom_order_quantity <> p_quantity)) then
    raise exception 'Joom order SKU or quantity differs from the existing assignment';
  end if;

  -- Lock selected units in a consistent order, and compare against the current stock.
  for current_item in
    select * from public.inventory where item_id = any(p_item_ids) order by item_id for update
  loop
    checked_count := checked_count + 1;
    if current_item.joom_store_id = p_store_id and current_item.joom_order_id = p_order_id then
      continue;
    end if;
    if current_item.joom_order_id is not null or coalesce(btrim(current_item.shopee_sn), '') <> '' or
       current_item.status is distinct from '在庫保管中' or current_item.sku is distinct from p_variant_sku then
      raise exception 'Stock is assigned, unavailable, or has a different SKU';
    end if;
    new_count := new_count + 1;
  end loop;
  if checked_count <> wanted_count then
    raise exception 'One or more stock items were not found';
  end if;

  if new_count + (select count(*) from public.inventory
    where joom_store_id = p_store_id and joom_order_id = p_order_id) > p_quantity then
    raise exception 'Assignment would exceed the Joom order quantity';
  end if;

  update public.inventory
    set joom_store_id = p_store_id, joom_order_id = p_order_id,
        joom_variant_sku = p_variant_sku, joom_order_quantity = p_quantity,
        status = '販売済み', edited_at = now()
    where item_id = any(p_item_ids) and joom_order_id is null;

  select array_agg(item_id::text order by item_id) into assigned_items
    from public.inventory where joom_store_id = p_store_id and joom_order_id = p_order_id;
  return assigned_items;
end;
$function$;

create function public.read_joom_inventory(
  p_store_id text,
  p_order_id text,
  p_variant_sku text
)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $function$
  select jsonb_build_object(
    'assigned', coalesce((select jsonb_agg(item_id::text order by item_id)
      from public.inventory where joom_store_id = p_store_id and joom_order_id = p_order_id), '[]'::jsonb),
    'available', coalesce((select jsonb_agg(item_id::text order by item_id)
      from (select item_id from public.inventory
        where sku = p_variant_sku and btrim(p_variant_sku) <> '' and status = '在庫保管中'
          and joom_order_id is null and coalesce(btrim(shopee_sn), '') = ''
        order by item_id limit 64) as candidates), '[]'::jsonb)
  );
$function$;

revoke all on function public.claim_joom_inventory(text, text, text, integer, text[])
  from public, anon, authenticated;
grant execute on function public.claim_joom_inventory(text, text, text, integer, text[])
  to service_role;
revoke all on function public.read_joom_inventory(text, text, text) from public, anon, authenticated;
grant execute on function public.read_joom_inventory(text, text, text) to service_role;
notify pgrst, 'reload schema';
commit;
