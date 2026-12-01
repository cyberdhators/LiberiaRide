-- =====================================================================
-- LiberiaRide · 0042 · QLS driver-distance checks: at most 3 per ride
--
-- The QLS provider advises calling driver-distance as the driver moves. Each
-- call costs ~US$0.10, so (owner decision 2026-11-30) a ride gets at most three:
--   accepted     driver has just accepted          → distance to pickup
--   approaching  driver is within 1.2 km of pickup → distance to pickup
--   arrived      driver has tapped "I have arrived" → distance to pickup
-- The live map stays on the free phone GPS → PostGIS path.
--
-- claim_distance_check() is called by the web server AS THE DRIVER. It checks
-- the caller is the assigned driver, the ride is at the right stage and the
-- driver's SERVER-SIDE position is fresh, then claims the stage (unique per
-- ride, so a stage is never paid for twice) and returns the points to send.
-- Coordinates never come from the client. The server records the result with
-- the service role via record_distance_check().
-- =====================================================================

create table public.trip_distance_checks (
  id           uuid primary key default gen_random_uuid(),
  booking_id   uuid not null references public.bookings(id) on delete cascade,
  stage        text not null check (stage in ('accepted', 'approaching', 'arrived')),
  target       text not null check (target in ('pickup', 'dropoff')),
  driver_point extensions.geography(Point, 4326) not null,
  postgis_m    integer not null,            -- our own straight-line distance at the same moment
  qls_km       numeric(9,3),                -- filled when QLS answers
  error_code   text,                        -- filled when QLS fails (the stage is not retried)
  created_at   timestamptz not null default now(),
  answered_at  timestamptz,
  unique (booking_id, stage)
);
alter table public.trip_distance_checks enable row level security;
create policy trip_distance_checks_staff_read on public.trip_distance_checks
  for select to authenticated using (public.is_staff());
grant select on public.trip_distance_checks to authenticated;   -- rows still limited to staff by the policy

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
begin
  if p_stage not in ('accepted', 'approaching', 'arrived') then
    return jsonb_build_object('claimed', false, 'reason', 'bad_stage');
  end if;
  select * into v_b from public.bookings where id = p_booking_id;
  if not found or v_b.driver_id is distinct from v_uid then
    raise exception 'booking not found' using errcode = 'P0002';
  end if;
  v_ok := case p_stage
    when 'accepted'    then v_b.status in ('DRIVER_ASSIGNED', 'DRIVER_ARRIVING')
    when 'approaching' then v_b.status in ('DRIVER_ASSIGNED', 'DRIVER_ARRIVING')
    when 'arrived'     then v_b.status = 'DRIVER_ARRIVED'
  end;
  if not v_ok then return jsonb_build_object('claimed', false, 'reason', 'wrong_status'); end if;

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

-- Server (service role) only: store the QLS answer for a claimed stage.
create or replace function public.record_distance_check(p_booking_id uuid, p_stage text, p_km numeric, p_error text)
returns void
language sql
security definer
set search_path = public, extensions, pg_temp
as $$
  update public.trip_distance_checks
     set qls_km = p_km, error_code = p_error, answered_at = now()
   where booking_id = p_booking_id and stage = p_stage and answered_at is null;
$$;

revoke execute on function public.claim_distance_check(uuid, text) from public, anon;
grant execute on function public.claim_distance_check(uuid, text) to authenticated;
revoke execute on function public.record_distance_check(uuid, text, numeric, text) from public, anon, authenticated;
grant execute on function public.record_distance_check(uuid, text, numeric, text) to service_role;
