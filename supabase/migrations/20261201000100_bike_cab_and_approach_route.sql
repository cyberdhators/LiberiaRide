-- =====================================================================
-- LiberiaRide · 0043 · Bike + Cab; driver→pickup route on the map
--
-- 1. Ride types (owner decision 2026-11-30): Bike, Keke, Cab, Comfort, XL.
--    The existing inactive "motorbike" category becomes "Bike" (1 rider) and
--    starts with a copy of the Keke fares; the owner sets real Bike fares in
--    Admin → Fares. "Car" is shown as "Cab" (code stays 'car').
-- 2. Approach route: the first distance check of a ride ("accepted") now asks
--    QLS for DIRECTIONS driver → pickup instead of driver-distance, so both apps
--    can draw the road route (blue line) with distance and time. Still at most
--    3 QLS calls per ride. get_approach_route() serves it to the ride's
--    passenger and driver (and staff) while the driver is on the way.
-- 3. The "arrived" check also counts in the first 2 minutes of the trip (the
--    PIN can be entered seconds after arrival), and "approaching" is skipped
--    when the driver accepted from within 1.5 km (it would repeat "accepted").
-- =====================================================================

-- 1. Ride types
update public.vehicle_categories
   set name = 'Bike', description = 'Motorbike taxi — quickest through traffic', seats = 1, sort_order = 5, is_active = true
 where code = 'motorbike';
update public.vehicle_categories set name = 'Cab', description = 'Standard 4-seat car' where code = 'car';

insert into public.fare_rules(category_id, geofence_id, currency, base_fare_minor, per_km_minor, per_minute_minor,
  minimum_fare_minor, booking_fee_minor, per_stop_minor, waiting_free_minutes, waiting_per_minute_minor,
  cancellation_fee_minor, cancellation_grace_seconds, rounding_increment_minor, commission_bps,
  bidding_enabled, bid_min_pct, bid_max_pct, is_active)
select (select id from public.vehicle_categories where code = 'motorbike'), f.geofence_id, f.currency, f.base_fare_minor,
       f.per_km_minor, f.per_minute_minor, f.minimum_fare_minor, f.booking_fee_minor, f.per_stop_minor, f.waiting_free_minutes,
       f.waiting_per_minute_minor, f.cancellation_fee_minor, f.cancellation_grace_seconds, f.rounding_increment_minor,
       f.commission_bps, f.bidding_enabled, f.bid_min_pct, f.bid_max_pct, true
  from public.fare_rules f
  join public.vehicle_categories k on k.id = f.category_id and k.code = 'keke'
 where f.is_active
   and not exists (select 1 from public.fare_rules b join public.vehicle_categories c on c.id = b.category_id
                    where c.code = 'motorbike' and b.is_active and b.currency = f.currency
                      and b.geofence_id is not distinct from f.geofence_id);

insert into public.audit_logs(actor_id, actor_role, action, entity_type, entity_id, after, reason)
values (null, 'system', 'category.update', 'vehicle_categories', 'motorbike',
        '{"name":"Bike","is_active":true,"fares":"copied from keke"}'::jsonb, 'Owner decision: add Bike; set real fares in admin'),
       (null, 'system', 'category.update', 'vehicle_categories', 'car', '{"name":"Cab"}'::jsonb, 'Owner decision: show Car as Cab');

-- 2. Approach route
alter table public.trip_distance_checks
  add column route_polyline   text,
  add column route_distance_m integer,
  add column route_duration_s integer;

create or replace function public.record_approach_route(p_booking_id uuid, p_polyline text, p_distance_m integer, p_duration_s integer)
returns void
language sql
security definer
set search_path = public, extensions, pg_temp
as $$
  update public.trip_distance_checks
     set route_polyline = p_polyline, route_distance_m = p_distance_m, route_duration_s = p_duration_s,
         qls_km = round(p_distance_m / 1000.0, 3), answered_at = now()
   where booking_id = p_booking_id and stage = 'accepted' and answered_at is null;
$$;

create or replace function public.get_approach_route(p_booking_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_uid uuid := public.require_active_user();
  v_b   public.bookings;
  v_c   public.trip_distance_checks;
begin
  select * into v_b from public.bookings where id = p_booking_id;
  if not found or not (v_b.passenger_id = v_uid or v_b.driver_id = v_uid or public.is_staff()) then
    raise exception 'booking not found' using errcode = 'P0002';
  end if;
  if v_b.status not in ('DRIVER_ASSIGNED', 'DRIVER_ARRIVING', 'DRIVER_ARRIVED') then return null; end if;
  select * into v_c from public.trip_distance_checks where booking_id = p_booking_id and stage = 'accepted';
  if not found or v_c.route_polyline is null then return null; end if;
  return jsonb_build_object('polyline', v_c.route_polyline, 'distance_m', v_c.route_distance_m,
                            'duration_s', v_c.route_duration_s, 'at', v_c.answered_at);
end;
$$;

-- 3. Stage rules
create or replace function public.claim_distance_check(p_booking_id uuid, p_stage text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_uid uuid := public.require_active_user();
  v_b   public.bookings;
  v_loc public.driver_locations;
  v_m   integer;
  v_ok  boolean;
  v_started timestamptz;
begin
  if p_stage not in ('accepted', 'approaching', 'arrived') then
    return jsonb_build_object('claimed', false, 'reason', 'bad_stage');
  end if;
  select * into v_b from public.bookings where id = p_booking_id;
  if not found or v_b.driver_id is distinct from v_uid then
    raise exception 'booking not found' using errcode = 'P0002';
  end if;
  if p_stage = 'arrived' and v_b.status = 'IN_PROGRESS' then
    select max(created_at) into v_started from public.booking_events where booking_id = p_booking_id and to_status = 'IN_PROGRESS';
  end if;
  v_ok := case p_stage
    when 'accepted'    then v_b.status in ('DRIVER_ASSIGNED', 'DRIVER_ARRIVING')
    when 'approaching' then v_b.status in ('DRIVER_ASSIGNED', 'DRIVER_ARRIVING')
    when 'arrived'     then v_b.status = 'DRIVER_ARRIVED'
                         or (v_b.status = 'IN_PROGRESS' and v_started > now() - interval '2 minutes')
  end;
  if not v_ok then return jsonb_build_object('claimed', false, 'reason', 'wrong_status'); end if;
  if p_stage = 'approaching' and exists (select 1 from public.trip_distance_checks
       where booking_id = p_booking_id and stage = 'accepted' and postgis_m <= 1500) then
    return jsonb_build_object('claimed', false, 'reason', 'not_needed');
  end if;

  select * into v_loc from public.driver_locations
   where driver_id = v_uid and received_at > now() - interval '60 seconds';
  if not found then return jsonb_build_object('claimed', false, 'reason', 'no_fresh_gps'); end if;
  v_m := round(st_distance(v_loc.location, v_b.pickup))::integer;
  if p_stage = 'approaching' and v_m > 1200 then
    return jsonb_build_object('claimed', false, 'reason', 'not_close_yet', 'postgis_m', v_m);
  end if;

  insert into public.trip_distance_checks(booking_id, stage, target, driver_point, postgis_m)
  values (p_booking_id, p_stage, 'pickup', v_loc.location, v_m)
  on conflict (booking_id, stage) do nothing;
  if not found then return jsonb_build_object('claimed', false, 'reason', 'already_done'); end if;

  return jsonb_build_object('claimed', true, 'target', 'pickup', 'postgis_m', v_m,
    'driver', jsonb_build_object('lat', st_y(v_loc.location::geometry), 'lng', st_x(v_loc.location::geometry)),
    'stop',   jsonb_build_object('lat', st_y(v_b.pickup::geometry),     'lng', st_x(v_b.pickup::geometry)));
end;
$$;

revoke execute on function public.record_approach_route(uuid, text, integer, integer) from public, anon, authenticated;
grant execute on function public.record_approach_route(uuid, text, integer, integer) to service_role;
revoke execute on function public.get_approach_route(uuid) from public, anon;
grant execute on function public.get_approach_route(uuid) to authenticated;
