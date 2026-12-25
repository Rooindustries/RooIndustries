set lock_timeout = '5s';
set statement_timeout = '120s';
create or replace function public.roo_fetch_commerce_availability() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select jsonb_build_object(
    'bookings', coalesce((
      select jsonb_agg(jsonb_build_object(
        '_id', booking.legacy_sanity_id,
        'startTimeUTC', to_char(
          booking.start_time_utc at time zone 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
        ),
        'packageTitle', booking.package_title,
        'originalOrderId', coalesce(booking.booking_payload->>'originalOrderId', ''),
        'status', booking.status
      ) order by booking.start_time_utc, booking.legacy_sanity_id)
      from commerce.bookings booking
      join migration.source_documents source
        on source.document_type = 'booking'
        and source.legacy_sanity_id = booking.legacy_sanity_id
        and not source.tombstoned
      where booking.start_time_utc >= now() - interval '2 days'
        and booking.legacy_sanity_id is not null
    ), '[]'::jsonb),
    'holds', coalesce((
      select jsonb_agg(jsonb_build_object(
        '_id', hold.legacy_sanity_id,
        'startTimeUTC', to_char(
          hold.start_time_utc at time zone 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
        ),
        'phase', coalesce(nullif(hold.payload->>'phase', ''), hold.phase),
        'expiresAt', to_char(
          hold.expires_at at time zone 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
        )
      ) order by hold.start_time_utc, hold.legacy_sanity_id)
      from commerce.slot_holds hold
      join migration.source_documents source
        on source.document_type = 'slotHold'
        and source.legacy_sanity_id = hold.legacy_sanity_id
        and not source.tombstoned
      where hold.legacy_sanity_id is not null
        and hold.start_time_utc >= now() - interval '2 days'
        and hold.phase not in ('released', 'consumed', 'expired')
        and (hold.phase = 'payment' or hold.expires_at > now())
    ), '[]'::jsonb),
    'slotLocks', coalesce((
      select jsonb_agg(jsonb_build_object(
        '_id', slot.legacy_sanity_id,
        'bookingId', booking.legacy_sanity_id,
        'startTimeUTC', to_char(
          slot.start_time_utc at time zone 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
        ),
        'status', slot.status
      ) order by slot.start_time_utc, slot.legacy_sanity_id)
      from commerce.booking_slots slot
      join commerce.bookings booking on booking.id = slot.booking_id
      join migration.source_documents slot_source
        on slot_source.document_type = 'bookingSlot'
        and slot_source.legacy_sanity_id = slot.legacy_sanity_id
        and not slot_source.tombstoned
      join migration.source_documents booking_source
        on booking_source.document_type = 'booking'
        and booking_source.legacy_sanity_id = booking.legacy_sanity_id
        and not booking_source.tombstoned
      where slot.legacy_sanity_id is not null and slot.status = 'active'
        and slot.start_time_utc >= now() - interval '2 days'
    ), '[]'::jsonb)
  );
$$;
