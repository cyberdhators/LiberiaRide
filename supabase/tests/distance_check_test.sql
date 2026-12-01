-- =====================================================================
-- LiberiaRide · QLS driver-distance checks, max 3 per ride (migration 0042)
-- One DO block that ends by raising TEST_RESULT, so everything rolls back.
-- Expect "FAILURES": [].
-- =====================================================================
do $test$
declare
  pax  uuid := gen_random_uuid();
  d1   uuid := gen_random_uuid();
  other uuid := gen_random_uuid();
  v_car uuid := (select id from public.vehicle_categories where code = 'car');
  v_est public.fare_estimates;
  v_b   public.bookings;
  v_offer uuid;
  j jsonb;
  ok boolean;
  r jsonb := '{}'::jsonb;
  failures text[] := '{}';
  k text;
begin
  r := r || jsonb_build_object(
    'anon_cannot_claim', not has_function_privilege('anon', 'public.claim_distance_check(uuid, text)', 'execute'),
    'users_cannot_record', not has_function_privilege('authenticated', 'public.record_distance_check(uuid, text, numeric, text)', 'execute'));

  insert into auth.users (instance_id, id, aud, role, email, encrypted_password, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
  select '00000000-0000-0000-0000-000000000000', u, 'authenticated', 'authenticated', u::text || '@dc.invalid', '', '{}', '{"full_name":"DC Test"}', now(), now()
    from unnest(array[pax, d1, other]) u;
  insert into public.drivers(id, status, licence_number, licence_expiry, is_online, went_online_at)
  values (d1, 'approved', 'DC-' || left(d1::text, 8), current_date + 365, true, now());
  insert into public.vehicles(driver_id, category_id, make, model, color, plate_number, status)
  values (d1, v_car, 'Toyota', 'Corolla', 'Silver', 'DC-' || left(d1::text, 6), 'approved');
  update public.drivers d set current_vehicle_id = v.id from public.vehicles v where v.driver_id = d.id and d.id = d1;
  -- Driver right by the pickup (Capitol Hill) so the ride is offered to them first.
  insert into public.driver_locations(driver_id, location, accuracy_m, recorded_at, received_at)
  values (d1, public.make_point(6.3010, -10.7990), 10, now(), now());
  update public.configuration_settings set value = '"soft"' where key = 'dispatch.default_strategy';

  perform set_config('request.jwt.claims', json_build_object('sub', pax, 'role', 'authenticated')::text, true);
  set local role authenticated;
  v_est := public.create_fare_estimate('car', 'USD', 6.3002, -10.7983, 'Capitol Hill', 6.2394, -10.7066, 'ELWA Junction');
  v_b := public.create_booking(v_est.id, 'cash', 'dc_' || replace(gen_random_uuid()::text, '-', ''), true, null, null);
  -- The passenger is not the driver: refused.
  begin
    perform public.claim_distance_check(v_b.id, 'accepted');
    ok := false;
  exception when others then ok := sqlstate = 'P0002';
  end;
  r := r || jsonb_build_object('passenger_refused', ok);
  reset role;

  select id into v_offer from public.booking_offers where booking_id = v_b.id and status = 'pending' and driver_id = d1;
  perform set_config('request.jwt.claims', json_build_object('sub', d1, 'role', 'authenticated')::text, true);
  set local role authenticated;
  -- Before accepting, the driver is not on the ride.
  begin
    perform public.claim_distance_check(v_b.id, 'accepted');
    ok := false;
  exception when others then ok := sqlstate = 'P0002';
  end;
  r := r || jsonb_build_object('before_accept_refused', ok);
  perform public.accept_offer(v_offer);
  reset role;
  -- After accepting, the driver is ~3 km away (as if they accepted from across town).
  update public.driver_locations set location = public.make_point(6.3270, -10.7900), received_at = now() where driver_id = d1;
  perform set_config('request.jwt.claims', json_build_object('sub', d1, 'role', 'authenticated')::text, true);
  set local role authenticated;

  j := public.claim_distance_check(v_b.id, 'accepted');
  r := r || jsonb_build_object('accepted_claimed', (j->>'claimed')::boolean and (j->'driver'->>'lat')::float between 6.32 and 6.33
                                                   and (j->'stop'->>'lat')::float between 6.30 and 6.301);
  j := public.claim_distance_check(v_b.id, 'accepted');
  r := r || jsonb_build_object('accepted_not_twice', j->>'reason' = 'already_done');
  j := public.claim_distance_check(v_b.id, 'approaching');
  r := r || jsonb_build_object('approaching_waits_until_close', j->>'reason' = 'not_close_yet');
  j := public.claim_distance_check(v_b.id, 'arrived');
  r := r || jsonb_build_object('arrived_waits_for_status', j->>'reason' = 'wrong_status');
  j := public.claim_distance_check(v_b.id, 'teleport');
  r := r || jsonb_build_object('bad_stage', j->>'reason' = 'bad_stage');
  reset role;

  -- Stale GPS: not claimed. Then ~800 m away and fresh: approaching is claimed.
  update public.driver_locations set received_at = now() - interval '5 minutes' where driver_id = d1;
  perform set_config('request.jwt.claims', json_build_object('sub', d1, 'role', 'authenticated')::text, true);
  set local role authenticated;
  j := public.claim_distance_check(v_b.id, 'approaching');
  r := r || jsonb_build_object('stale_gps_refused', j->>'reason' = 'no_fresh_gps');
  reset role;
  update public.driver_locations set location = public.make_point(6.3070, -10.7983), received_at = now() where driver_id = d1;
  perform set_config('request.jwt.claims', json_build_object('sub', d1, 'role', 'authenticated')::text, true);
  set local role authenticated;
  j := public.claim_distance_check(v_b.id, 'approaching');
  r := r || jsonb_build_object('approaching_claimed', (j->>'claimed')::boolean and (j->>'postgis_m')::int between 700 and 800);
  reset role;

  -- Another signed-in user cannot read the checks; the server records the answer once.
  perform public.record_distance_check(v_b.id, 'accepted', 2.95, null);
  perform public.record_distance_check(v_b.id, 'accepted', 9.99, null);   -- ignored: already answered
  r := r || jsonb_build_object('recorded_once', (select qls_km from public.trip_distance_checks where booking_id = v_b.id and stage = 'accepted') = 2.950,
                               'two_rows', (select count(*) from public.trip_distance_checks where booking_id = v_b.id) = 2);
  perform set_config('request.jwt.claims', json_build_object('sub', other, 'role', 'authenticated')::text, true);
  set local role authenticated;
  r := r || jsonb_build_object('others_cannot_read', (select count(*) from public.trip_distance_checks where booking_id = v_b.id) = 0);
  reset role;

  for k in select key from jsonb_each(r) where value <> 'true'::jsonb loop failures := failures || k; end loop;
  raise exception 'TEST_RESULT %', jsonb_build_object('FAILURES', to_jsonb(failures), 'results', r);
end $test$;
