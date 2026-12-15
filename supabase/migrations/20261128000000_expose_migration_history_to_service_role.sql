set lock_timeout = '5s';
set statement_timeout = '120s';
set check_function_bodies = false;
set standard_conforming_strings = on;
CREATE SCHEMA IF NOT EXISTS accounts;
CREATE SCHEMA IF NOT EXISTS cms;
CREATE SCHEMA IF NOT EXISTS commerce;
CREATE SCHEMA IF NOT EXISTS licensing;
CREATE SCHEMA IF NOT EXISTS migration;
CREATE SCHEMA IF NOT EXISTS ops;
CREATE FUNCTION accounts.assign_principal_id() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if new.user_id is null then
    new.principal_id := null;
    return new;
  end if;
  new.principal_id := accounts.ensure_principal_for_user(new.user_id, 'migration');
  return new;
end;
$$;
CREATE FUNCTION accounts.ensure_principal_for_user(p_user_id uuid, p_source text DEFAULT 'migration'::text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_principal_id uuid;
begin
  if p_user_id is null or not exists (
    select 1 from auth.users auth_user where auth_user.id = p_user_id
  ) then
    raise exception 'Auth user was not found' using errcode = 'P0002';
  end if;
  select mapping.principal_id into v_principal_id
  from accounts.principal_auth_users mapping
  where mapping.user_id = p_user_id;
  if v_principal_id is not null then return v_principal_id; end if;
  insert into accounts.principals (id) values (p_user_id)
  on conflict (id) do nothing;
  insert into accounts.principal_auth_users (
    principal_id, user_id, is_primary, source
  ) values (
    p_user_id, p_user_id, true,
    case when p_source in ('migration', 'signup', 'link', 'merge')
      then p_source else 'migration' end
  ) on conflict (user_id) do nothing;
  return (
    select mapping.principal_id
    from accounts.principal_auth_users mapping
    where mapping.user_id = p_user_id
  );
end;
$$;
CREATE FUNCTION accounts.guard_referral_email_dispatch_terminal_state() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if old.status in ('sent', 'resolved') and new is distinct from old then
    raise exception 'A terminal referral email dispatch is immutable'
      using errcode = '23514';
  end if;
  return new;
end;
$$;
CREATE FUNCTION accounts.principal_account_json(p_principal_id uuid, p_login_user_id uuid DEFAULT NULL::uuid) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  with selected_profile as (
    select profile.*
    from public.profiles profile
    join accounts.principal_auth_users mapping
      on mapping.user_id = profile.user_id
    where mapping.principal_id = p_principal_id
    order by
      case when profile.user_id = p_login_user_id then 0 else 1 end,
      case when mapping.is_primary then 0 else 1 end,
      profile.created_at
    limit 1
  ), selected_user as (
    select mapping.user_id
    from accounts.principal_auth_users mapping
    where mapping.principal_id = p_principal_id
    order by
      case when mapping.user_id = p_login_user_id then 0 else 1 end,
      case when mapping.is_primary then 0 else 1 end,
      mapping.linked_at
    limit 1
  )
  select jsonb_build_object(
    'principal_id', principal.id,
    'user_id', selected_user.user_id,
    'primary_email', lower(auth_user.email),
    'verified_real_email', accounts.real_verified_email(principal.id),
    'display_name', coalesce(profile.display_name, ''),
    'avatar_url', profile.avatar_url,
    'status', principal.status,
    'session_version', principal.session_version,
    'roles', coalesce((
      select jsonb_agg(role.role order by role.role)
      from accounts.account_roles role
      where role.principal_id = principal.id
    ), '[]'::jsonb),
    'connected_providers', coalesce((
      select jsonb_agg(distinct identity_link.provider order by identity_link.provider)
      from accounts.identity_links identity_link
      where identity_link.principal_id = principal.id
    ), '[]'::jsonb),
    'creator_legacy_sanity_id', creator.legacy_sanity_id,
    'legacy_sanity_id', coalesce(creator.legacy_sanity_id, tourney.legacy_sanity_id),
    'referral_code', creator.referral_code,
    'creator_active', creator.active,
    'tourney_legacy_player_id', tourney.legacy_sanity_id,
    'tourney_username', tourney.username,
    'tourney_role', tourney.role,
    'tourney_active', tourney.active,
    'tourney_status', tourney.lifecycle_status,
    'credential_version', tourney.credential_version,
    'credential_status', credential.status,
    'credential_kind', credential.credential_kind,
    'legacy_source', credential.legacy_source
  )
  from accounts.principals principal
  cross join selected_user
  join auth.users auth_user on auth_user.id = selected_user.user_id
  left join selected_profile profile on true
  left join accounts.creator_profiles creator
    on creator.principal_id = principal.id
  left join accounts.tourney_accounts tourney
    on tourney.principal_id = principal.id
  left join accounts.credential_migrations credential
    on credential.user_id = selected_user.user_id
  where principal.id = p_principal_id;
$$;
CREATE FUNCTION accounts.principal_domain(p_principal_id uuid) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select case
    when exists (
      select 1 from accounts.creator_profiles creator
      where creator.principal_id = p_principal_id
    ) then 'referral'
    when exists (
      select 1 from accounts.tourney_accounts tourney
      where tourney.principal_id = p_principal_id
    ) or exists (
      select 1 from accounts.account_roles historical
      where historical.principal_id = p_principal_id
        and historical.role = 'tourney_retired'
    ) then 'tourney'
    else 'referral'
  end;
$$;
CREATE FUNCTION accounts.real_verified_email(p_principal_id uuid) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $_$
  with verified_email as (
    select
      identity_link.provider_email as email,
      case identity_link.provider
        when 'email' then 0 when 'google' then 1
        when 'discord' then 2 else 3
      end as priority,
      identity_link.linked_at as verified_at
    from accounts.identity_links identity_link
    where identity_link.principal_id = p_principal_id
      and identity_link.email_verified
      and identity_link.provider_email is not null
    union all
    select
      alias.normalized_value,
      4,
      alias.updated_at
    from accounts.login_aliases alias
    where alias.principal_id = p_principal_id
      and alias.alias_type in ('email', 'tourney_email')
      and alias.verified
  )
  select verified_email.email
  from verified_email
  where verified_email.email ~* '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
    and verified_email.email !~* '@auth[.]rooindustries[.]invalid$'
  order by verified_email.priority, verified_email.verified_at
  limit 1;
$_$;
CREATE FUNCTION accounts.referral_email_dispatch_source_error(p_referral_id text, p_dispatch_kind text, p_recipient_hash text, p_token_hash text, p_expires_at timestamp with time zone) RETURNS text
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_source migration.source_documents%rowtype;
  v_source_expiry timestamptz;
  v_expiry_text text;
begin
  select * into v_source
  from migration.source_documents source
  where source.legacy_sanity_id = p_referral_id
    and source.document_type = 'referral'
    and not source.tombstoned;
  if not found then
    return 'source_document_missing';
  end if;
  if encode(
    extensions.digest(lower(btrim(coalesce(v_source.payload->>'creatorEmail', ''))), 'sha256'),
    'hex'
  ) is distinct from p_recipient_hash then
    return 'source_recipient_changed';
  end if;
  if p_dispatch_kind = 'registration_verification' then
    if v_source.payload->>'registrationStatus' is distinct from 'pending_email' then
      return 'source_registration_not_pending';
    end if;
    if lower(coalesce(v_source.payload->>'registrationVerificationTokenHash', ''))
      is distinct from p_token_hash then
      return 'source_token_changed';
    end if;
    v_expiry_text := nullif(
      btrim(v_source.payload->>'registrationVerificationExpiresAt'),
      ''
    );
  elsif p_dispatch_kind = 'password_reset' then
    if coalesce(v_source.payload->>'registrationStatus', 'active') = 'pending_email' then
      return 'source_registration_pending';
    end if;
    if lower(coalesce(v_source.payload->>'resetTokenHash', ''))
      is distinct from p_token_hash then
      return 'source_token_changed';
    end if;
    v_expiry_text := nullif(btrim(v_source.payload->>'resetTokenExpiresAt'), '');
  else
    return 'source_dispatch_kind_invalid';
  end if;
  if v_expiry_text is null then
    return 'source_expiry_missing';
  end if;
  begin
    v_source_expiry := v_expiry_text::timestamptz;
  exception when others then
    return 'source_expiry_invalid';
  end;
  if v_source_expiry is distinct from p_expires_at then
    return 'source_expiry_changed';
  end if;
  if v_source_expiry <= now() then
    return 'link_expired';
  end if;
  return null;
end;
$$;
CREATE FUNCTION accounts.reject_orphan_identity_reclaim_audit_mutation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  raise exception 'Orphan identity reclaim audit rows are immutable'
    using errcode = '55000';
end;
$$;
CREATE FUNCTION accounts.require_active_principal_for_user(p_user_id uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_principal_id uuid;
begin
  select mapping.principal_id into v_principal_id
  from accounts.principal_auth_users mapping
  join accounts.principals principal on principal.id = mapping.principal_id
  where mapping.user_id = p_user_id
    and principal.status = 'active'
  for share of principal;
  if v_principal_id is null then
    raise exception 'active licensing principal not found'
      using errcode = 'P0002';
  end if;
  return v_principal_id;
end;
$$;
CREATE FUNCTION accounts.revoke_inactive_principal_sessions() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_principal_id uuid;
begin
  if tg_op = 'DELETE' then
    v_principal_id := old.id;
  elsif new.status in ('disabled', 'deleted')
        and new.status is distinct from old.status then
    v_principal_id := new.id;
    new.session_version := greatest(new.session_version, old.session_version + 1);
  else
    return new;
  end if;
  update auth.users auth_user
  set
    banned_until = 'infinity'::timestamptz,
    updated_at = pg_catalog.clock_timestamp()
  where auth_user.id in (
    select mapping.user_id
    from accounts.principal_auth_users mapping
    where mapping.principal_id = v_principal_id
  );
  delete from auth.refresh_tokens refresh_token
  where refresh_token.user_id::text in (
    select mapping.user_id::text
    from accounts.principal_auth_users mapping
    where mapping.principal_id = v_principal_id
  );
  delete from auth.sessions session
  where session.user_id in (
    select mapping.user_id
    from accounts.principal_auth_users mapping
    where mapping.principal_id = v_principal_id
  );
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;
CREATE FUNCTION accounts.set_discord_assignment_pending_since() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if current_setting('roo.tourney_mirror_apply',true)='1' then return new; end if;
  if new.status in ('pending','processing','retry') then
    if tg_op='INSERT' or old.status not in ('pending','processing','retry')
       or old.generation is distinct from new.generation
       or old.discord_user_id is distinct from new.discord_user_id
       or old.guild_id is distinct from new.guild_id
       or old.desired_role is distinct from new.desired_role then
      new.pending_since:=now();
    else
      new.pending_since:=coalesce(old.pending_since,old.updated_at,old.created_at,now());
    end if;
  else new.pending_since:=null;
  end if;
  return new;
end;
$$;
CREATE FUNCTION cms.sync_document_from_source(p_payload jsonb, p_content_hash text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_id text := p_payload->>'_id';
  v_type text := p_payload->>'_type';
  v_slug text := coalesce(
    p_payload->'slug'->>'current',
    case
      when jsonb_typeof(p_payload->'slug') = 'string' then p_payload->>'slug'
      else null
    end
  );
  v_title text := coalesce(
    p_payload->>'title',
    p_payload->>'heading',
    p_payload->>'name',
    p_payload->>'label'
  );
  v_status text := case
    when v_id like 'drafts.%' then 'draft'
    else 'published'
  end;
  v_cms_types constant text[] := array[
    'about',
    'benchmark',
    'contact',
    'discordBanner',
    'faqSection',
    'faqSettings',
    'footer',
    'hero',
    'howItWorks',
    'meetTheTeam',
    'package',
    'packageBullet',
    'packagesSettings',
    'privacyPolicy',
    'proReviewsCarousel',
    'referralBox',
    'review',
    'reviewsCarousel',
    'services',
    'siteSettings',
    'supportedGames',
    'terms',
    'tool',
    'upgradeLink'
  ];
begin
  if not (v_type = any(v_cms_types)) then
    return;
  end if;
  insert into cms.documents (
    legacy_sanity_id,
    document_type,
    slug,
    title,
    publication_status,
    payload,
    content_hash,
    source_revision,
    source_created_at,
    source_updated_at,
    imported_at,
    published_at,
    updated_at
  )
  values (
    v_id,
    v_type,
    nullif(v_slug, ''),
    nullif(v_title, ''),
    v_status,
    p_payload,
    p_content_hash,
    p_payload->>'_rev',
    nullif(p_payload->>'_createdAt', '')::timestamptz,
    nullif(p_payload->>'_updatedAt', '')::timestamptz,
    now(),
    case when v_status = 'published' then now() else null end,
    now()
  )
  on conflict (legacy_sanity_id) do update
  set
    document_type = excluded.document_type,
    slug = excluded.slug,
    title = excluded.title,
    publication_status = excluded.publication_status,
    payload = excluded.payload,
    content_hash = excluded.content_hash,
    source_revision = excluded.source_revision,
    source_created_at = excluded.source_created_at,
    source_updated_at = excluded.source_updated_at,
    imported_at = excluded.imported_at,
    published_at = coalesce(cms.documents.published_at, excluded.published_at),
    updated_at = now();
end;
$$;
CREATE FUNCTION commerce.booking_confirmation_is_inactive(p_booking_id uuid) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select coalesce((
    select lower(btrim(coalesce(source.payload->>'status', '')))
      in ('failed', 'refunded', 'cancelled', 'canceled')
    from commerce.bookings booking
    join migration.source_documents source on source.legacy_sanity_id = booking.legacy_sanity_id
    where booking.id = p_booking_id and not source.tombstoned
  ), true);
$$;
CREATE FUNCTION commerce.dodo_cleanup_allowed(p_payload jsonb, p_now timestamp with time zone, p_dodo_enabled boolean) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select (coalesce(p_dodo_enabled, false) or not commerce.is_pending_or_partial_dodo_state(p_payload->>'providerPaymentState')
    or (commerce.has_active_late_capture_watch(p_payload) and commerce.safe_payload_timestamptz(p_payload, 'lateCaptureWatchUntil') <= p_now)) is true;
$$;
CREATE FUNCTION commerce.exhausted_cleanup_watch_active(p_status text, p_payload jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select (lower(coalesce(p_payload->>'provider', '')) = 'dodo' and (p_payload->'reconciliationRecoveryTerminal' = 'true'::jsonb)
    and not ((p_payload->'providerRecoveryTerminal' = 'true'::jsonb) is true) and not commerce.has_preserved_owner_review(p_status, p_payload)
    and lower(coalesce(p_status, '')) in ('failed', 'abandoned') and commerce.has_active_late_capture_watch(p_payload)) is true;
$$;
CREATE FUNCTION commerce.exhausted_late_capture_watch_needs_resume(payload jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
    select payload->>'provider' in ('paypal', 'razorpay', 'dodo')
      and lower(payload->>'status') = 'abandoned'
      and payload->'reconciliationRecoveryTerminal' = 'true'::jsonb
      and payload->>'recoveryReason' = any(array[
        'paypal_lookup_failed_401', 'paypal_lookup_failed_403', 'paypal_lookup_failed_404', 'paypal_lookup_failed_429',
        'paypal_lookup_failed_500', 'paypal_lookup_failed_502', 'paypal_lookup_failed_503', 'paypal_lookup_failed_504',
        'razorpay_lookup_failed_401', 'razorpay_lookup_failed_403', 'razorpay_lookup_failed_404', 'razorpay_lookup_failed_429',
        'razorpay_lookup_failed_500', 'razorpay_lookup_failed_502', 'razorpay_lookup_failed_503', 'razorpay_lookup_failed_504',
        'dodo_lookup_failed_401', 'dodo_lookup_failed_403', 'dodo_lookup_failed_404', 'dodo_lookup_failed_429',
        'dodo_lookup_failed_500', 'dodo_lookup_failed_502', 'dodo_lookup_failed_503', 'dodo_lookup_failed_504',
        'paypal_lookup_exception', 'razorpay_lookup_exception'
      ])
      and payload->'recoveryFailureCount' = '12'::jsonb
      and payload->>'nextRecoveryAt' = '9999-12-31T23:59:59.999Z'
      and nullif(payload->>'lateCaptureWatchUntil', '') is not null
      and coalesce(payload->>'providerRecoveryTerminal', 'false') = 'false'
      and coalesce(payload->>'recoveryOwnerReviewRequired', 'false') = 'false'
      and coalesce(payload->>'resourceReleasePending', 'false') = 'false'
      and coalesce(payload->>'refundRequiresBookingSync', 'false') = 'false'
      and coalesce(payload->>'providerRefundDetailsMissing', 'false') = 'false';
  $$;
CREATE FUNCTION commerce.exhausted_live_dodo_state_needs_resume(p_status text, p_payload jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select (lower(coalesce(p_payload->>'provider', '')) = 'dodo' and (p_payload->'reconciliationRecoveryTerminal' = 'true'::jsonb)
    and not ((p_payload->'resourceReleasePending' = 'true'::jsonb) is true) and not ((p_payload->'providerRecoveryTerminal' = 'true'::jsonb) is true)
    and not commerce.has_preserved_owner_review(p_status, p_payload) and commerce.is_pending_or_partial_dodo_state(p_payload->>'providerPaymentState')) is true;
$$;
CREATE FUNCTION commerce.exhausted_pending_cleanup_needs_resume(p_status text, p_payload jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select (lower(coalesce(p_payload->>'provider', '')) = 'dodo' and (p_payload->'reconciliationRecoveryTerminal' = 'true'::jsonb)
    and (p_payload->'resourceReleasePending' = 'true'::jsonb) and not ((p_payload->'providerRecoveryTerminal' = 'true'::jsonb) is true)
    and not commerce.has_preserved_owner_review(p_status, p_payload)) is true;
$$;
CREATE FUNCTION commerce.exhausted_resume_is_due(p_payload jsonb, p_next_recovery_at timestamp with time zone, p_now timestamp with time zone) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select (coalesce(commerce.safe_payload_timestamptz(p_payload, 'nextRecoveryAt'), p_next_recovery_at) is null
    or coalesce(commerce.safe_payload_timestamptz(p_payload, 'nextRecoveryAt'), p_next_recovery_at) <= p_now
    or coalesce(commerce.safe_payload_timestamptz(p_payload, 'nextRecoveryAt'), p_next_recovery_at) >= '2090-01-01T00:00:00Z'::timestamptz) is true;
$$;
CREATE FUNCTION commerce.expire_timed_out_reconcile_runs(p_now timestamp with time zone DEFAULT clock_timestamp()) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_count integer := 0;
begin
  update commerce.reconcile_cleanup_runs
  set state = 'timed_out', finished_at = p_now, fenced_seq = nextval('commerce.reconcile_fence_seq')
  where state = 'running' and lease_expires_at <= p_now;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
CREATE FUNCTION commerce.guard_booking_confirmation_source() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if new.document_type = 'booking' and not new.tombstoned then
    new.payload := commerce.normalize_booking_confirmation_source(
      case when tg_op = 'UPDATE' then old.payload else '{}'::jsonb end, new.payload);
    new.source_hash := encode(extensions.digest(new.payload::text, 'sha256'), 'hex');
  end if;
  return new;
end;
$$;
CREATE FUNCTION commerce.has_active_late_capture_watch(p_payload jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select commerce.safe_payload_timestamptz(p_payload, 'lateCaptureWatchUntil') is not null;
$$;
CREATE FUNCTION commerce.has_explicit_owner_review(p_status text, p_payload jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select ((p_payload->'recoveryOwnerReviewRequired' = 'true'::jsonb)
    or coalesce(p_payload->>'recoveryReason', '') in ('captured_payment_release_requires_review', 'late_capture_watch_unverified_owner_review', 'resource_release_exhausted_owner_review')
    or coalesce(p_payload->>'providerRecoveryTerminalReason', '') = 'dodo_refund_details_incomplete'
    or (lower(coalesce(p_status, '')) = 'needs_recovery' and (p_payload->'reconciliationRecoveryTerminal' = 'true'::jsonb)
      and coalesce(p_payload->>'recoveryReason', '') in ('upgrade_credit_changed_after_quote', 'upgrade_credit_unverified'))) is true;
$$;
CREATE FUNCTION commerce.has_preserved_owner_review(p_status text, p_payload jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select (commerce.has_explicit_owner_review(p_status, p_payload)
    or (lower(coalesce(p_payload->>'provider', '')) = 'dodo' and (p_payload->'providerRecoveryTerminal' = 'true'::jsonb)
      and lower(coalesce(p_status, '')) = 'needs_recovery' and not commerce.has_verified_reversal(p_payload))) is true;
$$;
CREATE FUNCTION commerce.has_verified_reversal(p_payload jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select (lower(coalesce(p_payload->>'providerPaymentState', '')) in ('refunded', 'disputed') and (p_payload->'providerReversalVerified' = 'true'::jsonb)) is true;
$$;
CREATE FUNCTION commerce.is_cleanup_pending(p_status text, p_resource_release_pending boolean, p_payload jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select (case when p_payload ? 'resourceReleasePending' then (p_payload->'resourceReleasePending' = 'true'::jsonb) is true else coalesce(p_resource_release_pending, false) end
    and not commerce.has_preserved_owner_review(p_status, p_payload)) is true;
$$;
CREATE FUNCTION commerce.is_pending_or_partial_dodo_state(p_state text) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select lower(btrim(coalesce(p_state, ''))) in ('processing', 'requires_payment_method', 'requires_customer_action', 'requires_merchant_action', 'requires_confirmation', 'requires_capture', 'partially_captured', 'partially_captured_and_capturable');
$$;
CREATE FUNCTION commerce.normalize_booking_confirmation_source(p_previous jsonb, p_document jsonb) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_previous jsonb := coalesce(p_previous, '{}'::jsonb);
  v_document jsonb := p_document;
  v_inactive boolean := lower(btrim(coalesce(p_document->>'status', '')))
    in ('failed', 'refunded', 'cancelled', 'canceled');
  v_was_inactive boolean := lower(btrim(coalesce(p_previous->>'status', '')))
    in ('failed', 'refunded', 'cancelled', 'canceled');
  v_field text;
  v_receipt record;
  v_recipient text;
  v_unknown boolean;
  v_receipt_repair boolean := false;
begin
  if v_inactive then
    for v_receipt in
      select dispatch.recipient_type, dispatch.sent_at, dispatch.provider_message_id
      from commerce.email_dispatches dispatch
      join commerce.bookings booking on booking.id = dispatch.booking_id
      where booking.legacy_sanity_id = v_document->>'_id'
        and dispatch.dispatch_kind = 'booking_confirmation' and dispatch.status = 'sent'
    loop
      v_recipient := case when v_receipt.recipient_type = 'customer' then 'Client' else 'Owner' end;
      if nullif(v_document->>('emailDispatch' || v_recipient || 'SentAt'), '') is null
        and v_receipt.sent_at is not null then
        v_document := v_document || jsonb_build_object('emailDispatch' || v_recipient || 'SentAt', v_receipt.sent_at);
        v_receipt_repair := true;
      end if;
      if nullif(v_document->>('emailDispatch' || v_recipient || 'ProviderId'), '') is null
        and v_receipt.provider_message_id is not null then
        v_document := v_document || jsonb_build_object('emailDispatch' || v_recipient || 'ProviderId', v_receipt.provider_message_id);
      end if;
    end loop;
    if v_was_inactive and (
      (nullif(p_document->>'emailDispatchLeaseId', '') is not null
        and p_document->>'emailDispatchLeaseId' is distinct from p_previous->>'emailDispatchLeaseId')
      or p_document->>'emailDispatchClientFirstAttemptAt' is distinct from p_previous->>'emailDispatchClientFirstAttemptAt'
      or p_document->>'emailDispatchOwnerFirstAttemptAt' is distinct from p_previous->>'emailDispatchOwnerFirstAttemptAt'
    ) and not v_receipt_repair then
      raise exception 'inactive booking cannot acquire an email transport lease' using errcode = 'PT409';
    end if;
    if v_was_inactive then
      foreach v_field in array array['emailDispatchAttemptCount', 'emailDispatchLastAttemptAt',
        'emailDispatchClientFirstAttemptAt', 'emailDispatchOwnerFirstAttemptAt'] loop
        v_document := v_document - v_field;
        if v_previous ? v_field then
          v_document := v_document || jsonb_build_object(v_field, v_previous->v_field);
        end if;
      end loop;
    end if;
    v_unknown := lower(btrim(coalesce(v_document->>'emailDispatchStatus', '')))
      in ('delivery_unknown', 'historical_unknown')
      or lower(btrim(coalesce(v_previous->>'emailDispatchStatus', '')))
        in ('delivery_unknown', 'historical_unknown');
    v_document := v_document || jsonb_build_object(
      'emailDispatchStatus', case
        when nullif(v_document->>'emailDispatchClientSentAt', '') is not null
          and nullif(v_document->>'emailDispatchOwnerSentAt', '') is not null then 'sent'
        when v_unknown then 'delivery_unknown'
        when nullif(v_document->>'emailDispatchClientSentAt', '') is not null
          or nullif(v_document->>'emailDispatchOwnerSentAt', '') is not null then 'partial'
        else 'failed' end,
      'emailDispatchLastError', case when v_unknown then 'email_delivery_unknown' else 'booking_inactive' end,
      'emailDispatchLeaseId', '', 'emailDispatchLeaseExpiresAt', '',
      'emailDispatchNextAttemptAt', '', 'emailDispatchDeferred', false
    );
  elsif v_was_inactive then
    if lower(btrim(coalesce(v_document->>'emailDispatchStatus', '')))
        not in ('delivery_unknown', 'historical_unknown') then
      if (nullif(v_previous->>'emailDispatchClientSentAt', '') is null
          and nullif(v_previous->>'emailDispatchClientFirstAttemptAt', '') is null)
        or (nullif(v_previous->>'emailDispatchOwnerSentAt', '') is null
          and nullif(v_previous->>'emailDispatchOwnerFirstAttemptAt', '') is null) then
        v_document := v_document || '{"emailDispatchAttemptCount":0}'::jsonb;
      end if;
      if v_document->>'emailDispatchLastError' = 'booking_inactive' then
        v_document := v_document || '{"emailDispatchLastError":""}'::jsonb;
      end if;
    end if;
    v_document := v_document || '{"emailDispatchLeaseId":"","emailDispatchLeaseExpiresAt":"","emailDispatchNextAttemptAt":""}'::jsonb;
  end if;
  return v_document;
end;
$$;
CREATE FUNCTION commerce.payment_protects_expired_hold(p_status text, p_payload jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select (commerce.has_preserved_owner_review(p_status, p_payload)
    or (lower(coalesce(p_payload->>'providerPaymentState', '')) in ('refunded', 'disputed') and not commerce.has_verified_reversal(p_payload))
    or (lower(coalesce(p_payload->>'provider', '')) = 'dodo' and (p_payload->'resourceReleasePending' = 'true'::jsonb)
      and (coalesce(p_payload->>'recoveryReason', '') = 'resource_release_exhausted'
        or ((p_payload->'reconciliationRecoveryTerminal' = 'true'::jsonb) and jsonb_typeof(p_payload->'recoveryFailureCount') = 'number' and (p_payload->>'recoveryFailureCount')::numeric >= 12)))
    or (not commerce.has_verified_reversal(p_payload) and (
      lower(coalesce(p_status, '')) in ('captured', 'captured_client', 'captured_webhook', 'verified_server', 'finalizing', 'booked', 'email_partial')
      or lower(coalesce(p_payload->>'verificationState', '')) = 'server_verified'
      or lower(coalesce(p_payload->>'providerPaymentState', '')) in ('succeeded', 'processing', 'requires_merchant_action', 'requires_capture', 'partially_captured', 'partially_captured_and_capturable')
      or coalesce(p_payload->>'recoveryReason', '') = 'dodo_refund_requires_reconciliation'
      or nullif(btrim(coalesce(p_payload->>'captureClaimedAt', '')), '') is not null))) is true;
$$;
CREATE FUNCTION commerce.preserve_refund_payment_binding() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  existing_payment_id uuid;
begin
  if tg_op = 'UPDATE' and (
    new.provider is distinct from old.provider
    or new.provider_refund_id is distinct from old.provider_refund_id
    or new.payment_record_id is distinct from old.payment_record_id
  ) then
    raise exception 'refund payment binding conflict'
      using errcode = '23505';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('commerce-refund:' || new.provider || ':' || new.provider_refund_id, 0)
  );
  select refund.payment_record_id into existing_payment_id
  from commerce.refunds refund
  where refund.provider = new.provider
    and refund.provider_refund_id = new.provider_refund_id
  for update;
  if found and existing_payment_id is distinct from new.payment_record_id then
    raise exception 'refund payment binding conflict'
      using errcode = '23505';
  end if;
  return new;
end;
$$;
CREATE FUNCTION commerce.preserve_terminal_email_dispatch() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if tg_op = 'UPDATE' and old.status = 'sent' and new.status <> 'sent' then
    new.status := 'sent';
    new.sent_at := old.sent_at;
    new.provider_message_id := old.provider_message_id;
    new.last_error_code := null;
  elsif tg_op = 'UPDATE' and old.status = 'historical_unknown'
    and new.status not in ('historical_unknown', 'sent') then
    new.status := 'historical_unknown';
    new.last_error_code := old.last_error_code;
  end if;
  if new.status in ('sent', 'historical_unknown') then
    new.lease_id := null;
    new.lease_expires_at := null;
    new.next_attempt_at := null;
  elsif new.dispatch_kind = 'booking_confirmation' then
    if commerce.booking_confirmation_is_inactive(new.booking_id) then
      new.status := 'failed';
      new.last_error_code := 'booking_inactive';
      new.payload := coalesce(new.payload, '{}'::jsonb) || '{"booking_inactive":true}'::jsonb;
      if tg_op = 'UPDATE' and old.lease_id is not null then
        new.payload := new.payload || jsonb_build_object('booking_inactive_lease_id', old.lease_id);
      end if;
      new.lease_id := null;
      new.lease_expires_at := null;
      new.next_attempt_at := null;
    elsif new.last_error_code = 'booking_inactive'
      or (tg_op = 'UPDATE' and old.status = 'failed' and old.last_error_code = 'booking_inactive') then
      if new.status <> 'sending' then new.status := 'pending'; end if;
      new.last_error_code := null;
      new.next_attempt_at := null;
    end if;
  end if;
  return new;
end;
$$;
CREATE FUNCTION commerce.safe_payload_timestamptz(p_payload jsonb, p_key text) RETURNS timestamp with time zone
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO ''
    AS $_$
declare v_raw text; v_ts timestamptz;
begin
  if p_payload is null or jsonb_typeof(p_payload->p_key) <> 'string' then return null; end if;
  v_raw := btrim(p_payload->>p_key, E' \t\r\n');
  if v_raw = '' or v_raw !~ '^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$' then return null; end if;
  v_ts := v_raw::timestamptz;
  if not pg_catalog.isfinite(v_ts) then return null; end if;
  return v_ts;
exception when others then return null;
end;
$_$;
CREATE FUNCTION licensing.roo_activate_device_without_principal_check(p_user_id uuid, p_entitlement_id uuid, p_device_fingerprint_hmac text, p_request_id text, p_device_label text DEFAULT NULL::text, p_app_version text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_entitlement licensing.entitlements%rowtype;
  v_activation licensing.device_activations%rowtype;
  v_existing_active licensing.device_activations%rowtype;
  v_existing_event licensing.activation_events%rowtype;
  v_action text := 'activate';
begin
  if p_device_fingerprint_hmac is null or p_device_fingerprint_hmac !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid device fingerprint'
      using errcode = '22023';
  end if;
  if p_request_id is null or char_length(p_request_id) not between 8 and 128 then
    raise exception 'invalid activation request id'
      using errcode = '22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_request_id, 0)
  );
  select *
  into v_entitlement
  from licensing.entitlements
  where id = p_entitlement_id
  for update;
  if not found
     or v_entitlement.user_id is distinct from p_user_id
     or v_entitlement.status <> 'active'
     or (v_entitlement.expires_at is not null and v_entitlement.expires_at <= clock_timestamp()) then
    raise exception 'active entitlement not found'
      using errcode = 'P0002';
  end if;
  select *
  into v_existing_event
  from licensing.activation_events
  where request_id = p_request_id;
  if found then
    if v_existing_event.entitlement_id <> p_entitlement_id
       or v_existing_event.actor_user_id is distinct from p_user_id
       or v_existing_event.action not in ('activate', 'reactivate', 'heartbeat', 'reject') then
      raise exception 'activation request id was reused'
        using errcode = '23505';
    end if;
    if v_existing_event.action = 'reject' then
      if v_existing_event.metadata->>'device_fingerprint_hmac'
         is distinct from p_device_fingerprint_hmac then
        raise exception 'activation request id payload mismatch'
          using errcode = '23505';
      end if;
      return jsonb_build_object(
        'activation_id', v_existing_event.activation_id,
        'entitlement_id', p_entitlement_id,
        'status', 'device_limit_reached',
        'idempotent_replay', true
      );
    end if;
    select *
    into v_activation
    from licensing.device_activations
    where id = v_existing_event.activation_id;
    if not found
       or v_activation.entitlement_id is distinct from p_entitlement_id
       or v_activation.device_fingerprint_hmac <> p_device_fingerprint_hmac then
      raise exception 'activation request id payload mismatch'
        using errcode = '23505';
    end if;
    return jsonb_build_object(
      'activation_id', v_activation.id,
      'entitlement_id', p_entitlement_id,
      'status', v_activation.status,
      'activated_at', v_activation.activated_at,
      'idempotent_replay', true
    );
  end if;
  select *
  into v_existing_active
  from licensing.device_activations
  where entitlement_id = p_entitlement_id
    and status = 'active'
  for update;
  if found then
    if v_existing_active.device_fingerprint_hmac <> p_device_fingerprint_hmac then
      insert into licensing.activation_events (
        entitlement_id,
        activation_id,
        action,
        request_id,
        actor_user_id,
        metadata
      )
      values (
        p_entitlement_id,
        v_existing_active.id,
        'reject',
        p_request_id,
        p_user_id,
        jsonb_build_object(
          'reason', 'device_limit_reached',
          'device_fingerprint_hmac', p_device_fingerprint_hmac
        )
      );
      return jsonb_build_object(
        'activation_id', v_existing_active.id,
        'entitlement_id', p_entitlement_id,
        'status', 'device_limit_reached',
        'idempotent_replay', false
      );
    end if;
    v_action := 'heartbeat';
    update licensing.device_activations
    set
      last_seen_at = now(),
      app_version = coalesce(p_app_version, app_version),
      device_label = coalesce(p_device_label, device_label)
    where id = v_existing_active.id
    returning * into v_activation;
  else
    select *
    into v_activation
    from licensing.device_activations
    where entitlement_id = p_entitlement_id
      and device_fingerprint_hmac = p_device_fingerprint_hmac
    for update;
    if found then
      v_action := 'reactivate';
      update licensing.device_activations
      set
        status = 'active',
        activated_at = now(),
        last_seen_at = now(),
        revoked_at = null,
        revoked_by = null,
        revocation_reason = null,
        app_version = coalesce(p_app_version, app_version),
        device_label = coalesce(p_device_label, device_label)
      where id = v_activation.id
      returning * into v_activation;
    else
      insert into licensing.device_activations (
        entitlement_id,
        device_fingerprint_hmac,
        device_label,
        app_version,
        status,
        last_seen_at
      )
      values (
        p_entitlement_id,
        p_device_fingerprint_hmac,
        p_device_label,
        p_app_version,
        'active',
        now()
      )
      returning * into v_activation;
    end if;
  end if;
  insert into licensing.activation_events (
    entitlement_id,
    activation_id,
    action,
    request_id,
    actor_user_id,
    metadata
  )
  values (
    p_entitlement_id,
    v_activation.id,
    v_action,
    p_request_id,
    p_user_id,
    jsonb_build_object('app_version', p_app_version)
  );
  return jsonb_build_object(
    'activation_id', v_activation.id,
    'entitlement_id', p_entitlement_id,
    'status', 'active',
    'activated_at', v_activation.activated_at,
    'idempotent_replay', false
  );
end;
$_$;
CREATE FUNCTION licensing.roo_claim_entitlement_without_principal_check(p_user_id uuid, p_verified_email text, p_purchase_reference text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_entitlement licensing.entitlements%rowtype;
begin
  select *
  into v_entitlement
  from licensing.entitlements
  where buyer_email = lower(btrim(p_verified_email))
    and status in ('unclaimed', 'active')
    and (p_purchase_reference is null or purchase_reference = p_purchase_reference)
    and (user_id is null or user_id = p_user_id)
  order by created_at
  limit 1
  for update;
  if not found then
    raise exception 'eligible entitlement not found'
      using errcode = 'P0002';
  end if;
  update licensing.entitlements
  set
    user_id = p_user_id,
    status = 'active',
    claimed_at = coalesce(claimed_at, now()),
    updated_at = now()
  where id = v_entitlement.id;
  insert into licensing.activation_events (
    entitlement_id,
    action,
    request_id,
    actor_user_id,
    metadata
  )
  values (
    v_entitlement.id,
    'claim',
    'claim:' || v_entitlement.id::text || ':' || p_user_id::text,
    p_user_id,
    jsonb_build_object('purchase_reference', v_entitlement.purchase_reference)
  )
  on conflict (request_id) do nothing;
  return jsonb_build_object(
    'entitlement_id', v_entitlement.id,
    'status', 'active',
    'product_id', v_entitlement.product_id,
    'max_devices', v_entitlement.max_devices
  );
end;
$$;
CREATE FUNCTION licensing.roo_entitlement_status_without_principal_check(p_user_id uuid) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'entitlement_id', e.id,
        'product_id', e.product_id,
        'sku', p.sku,
        'name', p.name,
        'status', e.status,
        'max_devices', e.max_devices,
        'claimed_at', e.claimed_at,
        'expires_at', e.expires_at,
        'active_device', (
          select jsonb_build_object(
            'activation_id', da.id,
            'device_label', da.device_label,
            'app_version', da.app_version,
            'activated_at', da.activated_at,
            'last_seen_at', da.last_seen_at
          )
          from licensing.device_activations da
          where da.entitlement_id = e.id
            and da.status = 'active'
          limit 1
        )
      )
      order by e.created_at
    ),
    '[]'::jsonb
  )
  from licensing.entitlements e
  join licensing.products p on p.id = e.product_id
  where e.user_id = p_user_id;
$$;
CREATE FUNCTION licensing.roo_revoke_device_without_principal_check(p_entitlement_id uuid, p_request_id text, p_reason text, p_actor_user_id uuid DEFAULT NULL::uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_activation licensing.device_activations%rowtype;
  v_existing_event licensing.activation_events%rowtype;
  v_outcome text;
begin
  if p_request_id is null or char_length(p_request_id) not between 8 and 128 then
    raise exception 'invalid revocation request id'
      using errcode = '22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_request_id, 0)
  );
  select *
  into v_existing_event
  from licensing.activation_events
  where request_id = p_request_id;
  if found then
    if v_existing_event.entitlement_id <> p_entitlement_id
       or v_existing_event.actor_user_id is distinct from p_actor_user_id
       or v_existing_event.action <> 'revoke' then
      raise exception 'revocation request id was reused'
        using errcode = '23505';
    end if;
    return jsonb_build_object(
      'activation_id', v_existing_event.activation_id,
      'entitlement_id', p_entitlement_id,
      'status', coalesce(v_existing_event.metadata->>'outcome', 'revoked'),
      'idempotent_replay', true
    );
  end if;
  perform 1
  from licensing.entitlements
  where id = p_entitlement_id
  for update;
  if not found then
    raise exception 'entitlement not found'
      using errcode = 'P0002';
  end if;
  select *
  into v_activation
  from licensing.device_activations
  where entitlement_id = p_entitlement_id
    and status = 'active'
  for update;
  if found then
    update licensing.device_activations
    set
      status = 'revoked',
      revoked_at = now(),
      revoked_by = p_actor_user_id,
      revocation_reason = nullif(p_reason, '')
    where id = v_activation.id;
    v_outcome := 'revoked';
  else
    v_outcome := 'no_active_device';
  end if;
  insert into licensing.activation_events (
    entitlement_id,
    activation_id,
    action,
    request_id,
    actor_user_id,
    metadata
  )
  values (
    p_entitlement_id,
    v_activation.id,
    'revoke',
    p_request_id,
    p_actor_user_id,
    jsonb_build_object(
      'reason', nullif(p_reason, ''),
      'outcome', v_outcome
    )
  );
  return jsonb_build_object(
    'activation_id', v_activation.id,
    'entitlement_id', p_entitlement_id,
    'status', v_outcome,
    'idempotent_replay', false
  );
end;
$$;
CREATE FUNCTION migration.apply_cms_commerce_mutation(p_command_id text, p_mutation jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_generation integer;
  v_starts_paused boolean;
  v_request_hash text;
  v_existing migration.commerce_commands%rowtype;
  v_operation text := coalesce(p_mutation->>'operation', '');
  v_id text := coalesce(p_mutation->>'id', p_mutation->'document'->>'_id', '');
  v_expected_revision text := nullif(p_mutation->>'expected_revision', '');
  v_current migration.source_documents%rowtype;
  v_current_exists boolean := false;
  v_type text := nullif(btrim(coalesce(p_mutation->'document'->>'_type', '')), '');
  v_payload jsonb;
  v_revision text;
  v_hash text;
  v_now timestamptz;
  v_documents jsonb := '[]'::jsonb;
  v_deleted_ids text[] := '{}'::text[];
  v_canonical_hash text;
  v_event_key text;
  v_result jsonb;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0));
  if coalesce(p_command_id, '') !~ '^[A-Za-z0-9._:-]{8,160}$'
     or v_operation not in ('create', 'replace', 'delete')
     or v_id = '' then
    raise exception 'invalid CMS commerce mutation'
      using errcode = '22023';
  end if;
  select generation, starts_paused into v_generation, v_starts_paused
  from migration.commerce_control
  where singleton
  for share;
  if not found then
    raise exception 'commerce control is unavailable'
      using errcode = '55000';
  end if;
  if v_starts_paused then
    raise exception 'CMS commerce writes are paused'
      using errcode = '55006';
  end if;
  perform migration.assert_commerce_write_fence(v_generation);
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('cms-commerce-document:' || v_id, 0)
  );
  select * into v_current
  from migration.source_documents
  where legacy_sanity_id = v_id
  for update;
  v_current_exists := found;
  if v_operation = 'delete' then
    if not v_current_exists or v_current.tombstoned then
      raise exception 'document not found: %', v_id using errcode = 'P0002';
    end if;
    v_type := v_current.document_type;
  end if;
  if v_type not in ('bookingSettings', 'coupon', 'package', 'upgradeLink') then
    raise exception 'document type is outside the CMS commerce domain: %', coalesce(v_type, '')
      using errcode = '22023';
  end if;
  v_request_hash := migration.commerce_command_hash(
    'document_mutation',
    jsonb_build_array(p_mutation),
    v_generation
  );
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_command_id, 0)
  );
  select * into v_existing
  from migration.commerce_commands
  where command_id = p_command_id
  for update;
  if found then
    if v_existing.request_hash is distinct from v_request_hash then
      raise exception 'commerce command id was reused with different input'
        using errcode = '23505';
    end if;
    return v_existing.result;
  end if;
  if v_operation = 'create' and v_current_exists and not v_current.tombstoned then
    raise exception 'document already exists: %', v_id using errcode = '23505';
  end if;
  if v_operation in ('replace', 'delete')
     and (not v_current_exists or v_current.tombstoned) then
    raise exception 'document not found: %', v_id using errcode = 'P0002';
  end if;
  if v_operation = 'replace' and v_current.document_type is distinct from v_type then
    raise exception 'document type cannot change during replacement'
      using errcode = '22023';
  end if;
  if v_expected_revision is not null
     and v_current.source_revision is distinct from v_expected_revision then
    raise exception 'document revision conflict: %', v_id using errcode = 'PT409';
  end if;
  if v_operation = 'delete' then
    update migration.source_documents
    set
      tombstoned = true,
      tombstoned_at = now(),
      last_seen_at = now(),
      backend_owner = 'supabase',
      cutover_generation = v_generation
    where legacy_sanity_id = v_id;
    delete from cms.documents where legacy_sanity_id = v_id;
    if v_type = 'bookingSettings' then
      delete from commerce.booking_settings where legacy_sanity_id = v_id;
    elsif v_type = 'coupon' then
      update commerce.coupons
      set active = false, updated_at = now(), backend_owner = 'supabase'
      where legacy_sanity_id = v_id;
    end if;
    v_deleted_ids := array[v_id];
  else
    if coalesce(p_mutation->'document'->>'_id', '') <> v_id then
      raise exception 'CMS commerce document identity mismatch'
        using errcode = '22023';
    end if;
    v_payload := p_mutation->'document';
    v_now := clock_timestamp();
    v_revision := replace(gen_random_uuid()::text, '-', '');
    v_payload := v_payload || jsonb_build_object(
      '_id', v_id,
      '_type', v_type,
      '_rev', v_revision,
      '_updatedAt', v_now,
      'backendOwner', 'supabase',
      'cutoverGeneration', v_generation
    );
    if not (v_payload ? '_createdAt') then
      v_payload := v_payload || jsonb_build_object(
        '_createdAt', coalesce(v_current.payload->'_createdAt', to_jsonb(v_now))
      );
    end if;
    v_hash := encode(extensions.digest(v_payload::text, 'sha256'), 'hex');
    insert into migration.source_documents (
      legacy_sanity_id, document_type, source_revision, source_hash, payload,
      source_created_at, source_updated_at, first_seen_at, last_seen_at,
      operational_imported, cms_imported, tombstoned, tombstoned_at,
      backend_owner, cutover_generation
    ) values (
      v_id, v_type, v_revision, v_hash, v_payload,
      nullif(v_payload->>'_createdAt', '')::timestamptz, v_now, now(), now(),
      false, false, false, null, 'supabase', v_generation
    )
    on conflict (legacy_sanity_id) do update set
      document_type = excluded.document_type,
      source_revision = excluded.source_revision,
      source_hash = excluded.source_hash,
      payload = excluded.payload,
      source_created_at = coalesce(
        migration.source_documents.source_created_at,
        excluded.source_created_at
      ),
      source_updated_at = excluded.source_updated_at,
      last_seen_at = now(),
      tombstoned = false,
      tombstoned_at = null,
      backend_owner = 'supabase',
      cutover_generation = excluded.cutover_generation;
    perform cms.sync_document_from_source(v_payload, v_hash);
    select jsonb_build_array(source.payload)
    into v_documents
    from migration.source_documents source
    where source.legacy_sanity_id = v_id and not source.tombstoned;
  end if;
  perform migration.project_commerce_document_ids(array[v_id]);
  perform migration.project_commerce_extensions(array[v_id]);
  perform migration.restore_commerce_owners(array[v_id]);
  perform migration.project_commerce_recovery_fields(array[v_id]);
  perform migration.cleanup_commerce_document_ids(array[v_id]);
  if v_type = 'bookingSettings' and v_operation <> 'delete' then
    update commerce.booking_settings
    set source_backend = 'supabase', updated_at = now()
    where legacy_sanity_id = v_id;
  end if;
  v_canonical_hash := encode(
    extensions.digest(
      jsonb_build_object(
        'documents', coalesce((
          select jsonb_agg(
            migration.canonical_business_document(item.value)
            order by item.value->>'_id'
          ) from jsonb_array_elements(v_documents) item(value)
        ), '[]'::jsonb),
        'deleted_ids', to_jsonb(v_deleted_ids),
        'generation', v_generation
      )::text,
      'sha256'
    ),
    'hex'
  );
  v_event_key := 'commerce-mirror:' || encode(
    extensions.digest(p_command_id || ':' || v_canonical_hash, 'sha256'),
    'hex'
  );
  v_result := jsonb_build_object(
    'command_id', p_command_id,
    'cutover_generation', v_generation,
    'event_key', v_event_key,
    'results', case
      when v_operation = 'delete'
        then jsonb_build_array(jsonb_build_object('_id', v_id, 'deleted', true))
      else v_documents
    end
  );
  insert into migration.commerce_commands (
    command_id, request_hash, cutover_generation, operation, result, completed_at
  ) values (
    p_command_id, v_request_hash, v_generation,
    'document_mutation', v_result, now()
  );
  return v_result;
end;
$_$;
CREATE FUNCTION migration.assert_commerce_start_fence(p_generation integer) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_control migration.commerce_control%rowtype;
begin
  perform migration.assert_commerce_write_fence(p_generation);
  select * into v_control
  from migration.commerce_control
  where singleton
  for share;
  if v_control.starts_paused then
    raise exception 'New commerce starts are paused'
      using errcode = '55006';
  end if;
end;
$$;
CREATE FUNCTION migration.assert_commerce_write_fence(p_generation integer) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_control migration.commerce_control%rowtype;
begin
  select * into v_control
  from migration.commerce_control
  where singleton
  for share;
  if not found or v_control.primary_backend <> 'supabase' then
    raise exception 'Supabase is not the authoritative commerce writer'
      using errcode = '55000';
  end if;
  if coalesce(p_generation, -1) <> v_control.generation then
    raise exception 'Commerce generation is stale'
      using errcode = 'PT409';
  end if;
end;
$$;
CREATE FUNCTION migration.assert_referral_coupon_namespace(p_mutations jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_mutation jsonb; v_document jsonb; v_code text; v_old_code text;
begin
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity',0));
 for v_mutation in select value from jsonb_array_elements(p_mutations) loop
  v_document:=v_mutation->'document';
  if v_mutation->>'operation' not in ('create','replace') or v_document->>'_type' is distinct from 'referral' then continue; end if;
  v_code:=lower(btrim(v_document#>>'{slug,current}'));
  select lower(btrim(payload#>>'{slug,current}')) into v_old_code from migration.source_documents where legacy_sanity_id=v_document->>'_id' and not tombstoned;
  if v_code is not distinct from v_old_code then continue; end if;
  if nullif(v_code,'') is not null and exists(select 1 from migration.source_documents where document_type='coupon' and not tombstoned and lower(btrim(payload->>'code'))=v_code) then raise exception 'CMS_CODE_CONFLICT' using errcode='23505'; end if;
 end loop;
end;
$$;
CREATE FUNCTION migration.assert_slot_claim_integrity(p_start_time timestamp with time zone) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_booking_count integer;
  v_hold_count integer;
  v_booking_id uuid;
  v_hold_id uuid;
  v_claim commerce.slot_claims%rowtype;
  v_claim_found boolean;
begin
  if p_start_time is null then
    return;
  end if;
  select
    count(*)::integer,
    (array_agg(slot.booking_id order by slot.booking_id))[1]
  into v_booking_count, v_booking_id
  from commerce.booking_slots slot
  where slot.start_time_utc = p_start_time
    and slot.status = 'active';
  select
    count(*)::integer,
    (array_agg(hold.id order by hold.id))[1]
  into v_hold_count, v_hold_id
  from commerce.slot_holds hold
  where hold.start_time_utc = p_start_time
    and (hold.phase = 'payment' or (hold.phase = 'active'
    and hold.expires_at > pg_catalog.clock_timestamp()));
  select * into v_claim
  from commerce.slot_claims claim
  where claim.start_time_utc = p_start_time;
  v_claim_found := found;
  if v_booking_count + v_hold_count > 1
     or (
       v_booking_count = 1
       and (
         not v_claim_found
         or v_claim.claim_type <> 'booking'
         or v_claim.booking_id is distinct from v_booking_id
       )
     )
     or (
       v_hold_count = 1
       and (
         not v_claim_found
         or v_claim.claim_type <> 'hold'
         or v_claim.hold_id is distinct from v_hold_id
       )
     )
     or (v_booking_count + v_hold_count = 0 and v_claim_found) then
    raise exception 'commerce slot claim invariant failed for %', p_start_time
      using errcode = '23505', constraint = 'slot_claims_pkey';
  end if;
end;
$$;
CREATE FUNCTION migration.block_legacy_discord_reauth(p_apply boolean DEFAULT false) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_candidate_count integer := 0;
  v_candidate_digest text := '';
  v_command_id text := '';
  v_control record;
  v_updated_count integer := 0;
  v_unresolved_count integer := 0;
begin
  select primary_backend, generation, writes_paused, hardened_active
  into v_control
  from tourney.cutover_metadata
  where id = 'tourney'
  for share;
  if not found then
    raise exception 'Tourney cutover controls are unavailable'
      using errcode = '55000';
  end if;
  select count(*)
  into v_unresolved_count
  from accounts.discord_role_assignments assignment
  where assignment.status in ('pending', 'retry', 'processing')
    and not exists (
      select 1
      from accounts.identity_links projected
      where projected.principal_id = assignment.principal_id
        and projected.provider = 'discord'
    )
    and not exists (
      select 1
      from accounts.principal_auth_users auth_mapping
      join auth.identities identity
        on identity.user_id = auth_mapping.user_id
        and identity.provider = 'discord'
      where auth_mapping.principal_id = assignment.principal_id
    );
  with candidates as (
    select assignment.principal_id, assignment.user_id,
      assignment.discord_user_id
    from accounts.discord_role_assignments assignment
    join accounts.principals principal
      on principal.id = assignment.principal_id
      and principal.status = 'active'
    join accounts.principal_auth_users mapping
      on mapping.user_id = assignment.user_id
      and mapping.principal_id = assignment.principal_id
    join tourney.tourney_players player
      on player.id = assignment.player_id
      and player.principal_id = assignment.principal_id
    where assignment.status in ('pending', 'retry', 'processing')
      and (
        assignment.status <> 'processing'
        or assignment.lease_expires_at is null
        or assignment.lease_expires_at <= now()
      )
      and assignment.lease_id is null
      and assignment.tourney_role = 'tourney_player'
      and assignment.desired_role = 'none'
      and assignment.applied_role = 'participant'
      and not exists (
        select 1
        from accounts.identity_links projected
        where projected.principal_id = assignment.principal_id
          and projected.provider = 'discord'
      )
      and not exists (
        select 1
        from accounts.principal_auth_users auth_mapping
        join auth.identities identity
          on identity.user_id = auth_mapping.user_id
          and identity.provider = 'discord'
        where auth_mapping.principal_id = assignment.principal_id
      )
      and not exists (
        select 1
        from tourney.external_operations operation
        where operation.operation_kind in (
            'discord_membership', 'discord_role_reconcile'
          )
          and operation.status in ('pending', 'processing', 'retry')
          and (
            operation.desired_state#>>'{assignment,principalId}' =
              assignment.principal_id::text
            or operation.desired_state#>>'{oauthProjection,principalId}' =
              assignment.principal_id::text
            or operation.entity_id = assignment.principal_id::text
          )
      )
  )
  select count(*), encode(extensions.digest(coalesce(string_agg(
    principal_id::text || ':' || user_id::text || ':' || discord_user_id,
    '|' order by principal_id
  ), ''), 'sha256'), 'hex')
  into v_candidate_count, v_candidate_digest
  from candidates;
  if p_apply and v_candidate_count <> v_unresolved_count then
    raise exception 'Ambiguous Discord re-auth assignments require review'
      using errcode = '21000',
        detail = pg_catalog.format(
          'eligible=%s unresolved=%s', v_candidate_count, v_unresolved_count
        );
  end if;
  if not p_apply or v_candidate_count = 0 then
    return jsonb_build_object(
      'ok', true,
      'applied', false,
      'candidateCount', v_candidate_count,
      'unresolvedCount', v_unresolved_count,
      'candidateDigest', v_candidate_digest
    );
  end if;
  if v_control.primary_backend is distinct from 'supabase'
    or v_control.generation <> 1
    or not v_control.writes_paused
    or not v_control.hardened_active
  then
    raise exception 'Discord re-auth repair requires paused hardened Supabase generation 1'
      using errcode = '55000';
  end if;
  v_command_id := 'discord-reauth-block:' || v_candidate_digest;
  perform set_config('roo.tourney_backend', 'supabase', true);
  perform set_config('roo.tourney_mirror_enabled', '1', true);
  perform set_config('roo.tourney_generation', '1', true);
  perform set_config('roo.tourney_mirror_apply', '0', true);
  perform set_config('roo.tourney_command_id', v_command_id, true);
  insert into tourney.command_receipts (
    command_id, purpose, request_hash, status, result_status, result_body,
    generation, committed_at, completed_at, updated_at
  ) values (
    v_command_id,
    'discord:legacy-reauth-block',
    encode(extensions.digest(v_command_id, 'sha256'), 'hex'),
    'completed',
    200,
    jsonb_build_object(
      'ok', true,
      'blockedReauth', v_candidate_count,
      'reason', 'discord_auth_reconnect_required'
    ),
    1,
    now(),
    now(),
    now()
  ) on conflict (command_id) do nothing;
  update accounts.discord_role_assignments assignment
  set status = 'blocked_reauth',
    last_error = 'discord_auth_reconnect_required',
    blocked_at = now(),
    lease_id = null,
    lease_expires_at = null,
    updated_at = now()
  where assignment.status in ('pending', 'retry', 'processing')
    and (
      assignment.status <> 'processing'
      or assignment.lease_expires_at is null
      or assignment.lease_expires_at <= now()
    )
    and assignment.lease_id is null
    and assignment.tourney_role = 'tourney_player'
    and assignment.desired_role = 'none'
    and assignment.applied_role = 'participant'
    and exists (
      select 1
      from accounts.principals principal
      where principal.id = assignment.principal_id
        and principal.status = 'active'
    )
    and exists (
      select 1
      from accounts.principal_auth_users mapping
      where mapping.user_id = assignment.user_id
        and mapping.principal_id = assignment.principal_id
    )
    and exists (
      select 1
      from tourney.tourney_players player
      where player.id = assignment.player_id
        and player.principal_id = assignment.principal_id
    )
    and not exists (
      select 1
      from accounts.identity_links projected
      where projected.principal_id = assignment.principal_id
        and projected.provider = 'discord'
    )
    and not exists (
      select 1
      from accounts.principal_auth_users auth_mapping
      join auth.identities identity
        on identity.user_id = auth_mapping.user_id
        and identity.provider = 'discord'
      where auth_mapping.principal_id = assignment.principal_id
    )
    and not exists (
      select 1
      from tourney.external_operations operation
      where operation.operation_kind in (
          'discord_membership', 'discord_role_reconcile'
        )
        and operation.status in ('pending', 'processing', 'retry')
        and (
          operation.desired_state#>>'{assignment,principalId}' =
            assignment.principal_id::text
          or operation.desired_state#>>'{oauthProjection,principalId}' =
            assignment.principal_id::text
          or operation.entity_id = assignment.principal_id::text
        )
    );
  get diagnostics v_updated_count = row_count;
  if v_updated_count <> v_candidate_count then
    raise exception 'Discord re-auth repair candidate set changed'
      using errcode = 'PT409';
  end if;
  return jsonb_build_object(
    'ok', true,
    'applied', true,
    'candidateCount', v_candidate_count,
    'unresolvedCount', v_unresolved_count,
    'candidateDigest', v_candidate_digest,
    'commandId', v_command_id
  );
end;
$$;
CREATE FUNCTION migration.booking_currency(p_payload jsonb, p_legacy_id text) RETURNS text
    LANGUAGE plpgsql STABLE
    SET search_path TO ''
    AS $$
    declare
      currency_values jsonb := jsonb_build_array(p_payload->'currency', p_payload->'bookingPayload'->'currency');
      payment jsonb;
    begin
      for payment in select source.payload from migration.source_documents source
        where source.document_type = 'paymentRecord' and not source.tombstoned
          and (source.legacy_sanity_id = nullif(p_payload->>'paymentRecordId', '')
            or source.payload->>'bookingId' = p_legacy_id) loop
        currency_values := currency_values || to_jsonb(migration.payment_currency(payment, to_jsonb(migration.resolve_currency(jsonb_build_array(
          p_payload->'currency', p_payload->'bookingPayload'->'currency')))));
      end loop;
      return migration.resolve_currency(currency_values);
    end;
    $$;
CREATE FUNCTION migration.booking_paid_event_fields(p_payload jsonb) RETURNS TABLE(payment_record_ref text, provider text, value numeric, attribution jsonb)
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
    select
      fields.payment_record_ref,
      fields.provider,
      fields.value,
      case
        when jsonb_typeof(p_payload->'salesAttribution') = 'object'
          then p_payload->'salesAttribution'
      end
    from (
      select
        nullif(btrim(coalesce(p_payload->>'paymentRecordId', '')), '') as payment_record_ref,
        lower(btrim(coalesce(p_payload->>'paymentProvider', ''))) as provider,
        round(migration.try_numeric(p_payload->>'netAmount'), 2) as value
    ) fields
    where fields.payment_record_ref is not null
      and fields.provider in ('paypal', 'razorpay', 'dodo')
      and fields.value > 0
      and fields.value < 10000000000;
  $$;
CREATE FUNCTION migration.booking_paid_event_id(p_payment_record_ref text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
    select left(encode(sha256(convert_to('booking-confirmed:' || p_payment_record_ref, 'UTF8')), 'hex'), 40);
  $$;
CREATE FUNCTION migration.canonical_business_document(p_payload jsonb) RETURNS jsonb
    LANGUAGE sql IMMUTABLE STRICT
    SET search_path TO ''
    AS $$
  select case
    when p_payload->>'_type' = 'referral' then p_payload - array[
      '_rev', '_createdAt', '_updatedAt', '_system',
      '_supabaseRevision', '_supabaseCanonicalHash', '_supabaseSequence',
      '_supabaseSequences', '_commerceCutoverGeneration',
      '_supabaseMirroredAt', 'creatorPassword', 'resetToken',
      'resetTokenHash', 'resetTokenExpiresAt', 'resetDeliveryToken',
      'registrationVerificationTokenHash',
      'registrationVerificationExpiresAt',
      'registrationVerificationDeliveryToken',
      'passwordResetRequired', 'credentialVersion'
    ]
    else p_payload - array[
      '_rev', '_createdAt', '_updatedAt', '_system',
      '_supabaseRevision', '_supabaseCanonicalHash', '_supabaseSequence',
      '_supabaseSequences', '_commerceCutoverGeneration',
      '_supabaseMirroredAt'
    ]
  end;
$$;
CREATE FUNCTION migration.canonical_business_hash(p_payload jsonb) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT
    SET search_path TO ''
    AS $$
  select encode(
    extensions.digest(migration.canonical_business_document(p_payload)::text, 'sha256'),
    'hex'
  );
$$;
CREATE FUNCTION migration.check_slot_claim_integrity_trigger() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if tg_op <> 'INSERT' then
    perform migration.assert_slot_claim_integrity(old.start_time_utc);
  end if;
  if tg_op <> 'DELETE'
     and (tg_op = 'INSERT' or new.start_time_utc is distinct from old.start_time_utc) then
    perform migration.assert_slot_claim_integrity(new.start_time_utc);
  elsif tg_op = 'UPDATE' then
    perform migration.assert_slot_claim_integrity(new.start_time_utc);
  end if;
  return null;
end;
$$;
CREATE FUNCTION migration.cleanup_commerce_document_ids(p_document_ids text[]) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_holds integer := 0;
  v_slots integer := 0;
  v_coupons integer := 0;
  v_claims integer := 0;
begin
  if p_document_ids is null or cardinality(p_document_ids) < 1 then
    return jsonb_build_object(
      'released_holds', 0,
      'released_slots', 0,
      'disabled_coupons', 0,
      'removed_slot_claims', 0
    );
  end if;
  delete from commerce.slot_claims claim
  where claim.hold_id in (
      select hold.id
      from commerce.slot_holds hold
      join migration.source_documents source
        on source.legacy_sanity_id = hold.legacy_sanity_id
      where source.tombstoned
        and source.legacy_sanity_id = any(p_document_ids)
    )
    or claim.booking_id in (
      select slot.booking_id
      from commerce.booking_slots slot
      join migration.source_documents source
        on source.legacy_sanity_id = slot.legacy_sanity_id
      where source.tombstoned
        and source.legacy_sanity_id = any(p_document_ids)
    );
  get diagnostics v_claims = row_count;
  update commerce.slot_holds hold
  set phase = case when hold.expires_at <= now() then 'expired' else 'released' end,
      released_at = coalesce(hold.released_at, now()),
      release_reason = coalesce(hold.release_reason, 'source_tombstoned'),
      updated_at = now()
  from migration.source_documents source
  where source.legacy_sanity_id = hold.legacy_sanity_id
    and source.tombstoned
    and source.legacy_sanity_id = any(p_document_ids)
    and hold.phase not in ('released', 'expired', 'consumed');
  get diagnostics v_holds = row_count;
  update commerce.booking_slots slot
  set status = 'released',
      released_at = coalesce(slot.released_at, now()),
      release_reason = coalesce(slot.release_reason, 'source_tombstoned'),
      updated_at = now()
  from migration.source_documents source
  where source.legacy_sanity_id = slot.legacy_sanity_id
    and source.tombstoned
    and source.legacy_sanity_id = any(p_document_ids)
    and slot.status = 'active';
  get diagnostics v_slots = row_count;
  update commerce.coupons coupon
  set active = false,
      updated_at = now()
  from migration.source_documents source
  where source.legacy_sanity_id = coupon.legacy_sanity_id
    and source.tombstoned
    and source.legacy_sanity_id = any(p_document_ids)
    and coupon.active;
  get diagnostics v_coupons = row_count;
  delete from commerce.payment_upgrade_locks lock
  using migration.source_documents source
  where source.legacy_sanity_id = lock.legacy_sanity_id
    and source.tombstoned
    and source.legacy_sanity_id = any(p_document_ids);
  return jsonb_build_object(
    'released_holds', v_holds,
    'released_slots', v_slots,
    'disabled_coupons', v_coupons,
    'removed_slot_claims', v_claims
  );
end;
$$;
CREATE FUNCTION migration.cms_nested_refs(p_document jsonb) RETURNS TABLE(ref text, field_path text)
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
 with recursive nodes(value,path) as (
 select p_document,''::text
 union all
 select child.value,case when nodes.path='' then child.key else nodes.path||'.'||child.key end
 from nodes cross join lateral (
 select key,value from jsonb_each(case when jsonb_typeof(nodes.value)='object' then nodes.value else '{}'::jsonb end)
 union all select (ordinality-1)::text,value from jsonb_array_elements(case when jsonb_typeof(nodes.value)='array' then nodes.value else '[]'::jsonb end) with ordinality
 ) child
 ) select value->>'_ref',path from nodes where jsonb_typeof(value)='object' and value ? '_ref';
$$;
CREATE FUNCTION migration.cms_package_namespace(p_title text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $_$
 with whitespace as (select U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF' chars), normalized as (select lower(btrim(regexp_replace(btrim(coalesce(p_title,''),chars),'[(]upgrade[)]$','','i'),chars) collate pg_catalog."und-x-icu") title,chars from whitespace)
 select case when title ~ ('^(performance vertex max|xoc(['||chars||']*/['||chars||']*extreme overclocking)?)$') then 'performance vertex max' else title end from normalized;
$_$;
CREATE TABLE cms.uploads (
    upload_id uuid NOT NULL,
    actor text NOT NULL,
    kind text NOT NULL,
    file_name text NOT NULL,
    declared_byte_size bigint NOT NULL,
    declared_sha1 text NOT NULL,
    declared_sha256 text NOT NULL,
    declared_mime_type text NOT NULL,
    declared_width integer,
    declared_height integer,
    attempt_count integer DEFAULT 0 NOT NULL,
    last_error_code text,
    staging_bucket text DEFAULT 'cms-upload-staging'::text NOT NULL,
    staging_path text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    status text DEFAULT 'issued'::text NOT NULL,
    asset_id text,
    result jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    staging_cleaned_at timestamp with time zone,
    CONSTRAINT uploads_actor_check CHECK ((actor ~ '^admin:[A-Za-z0-9._@/-]{1,120}$'::text)),
    CONSTRAINT uploads_attempt_count_check CHECK (((attempt_count >= 0) AND (attempt_count <= 6))),
    CONSTRAINT uploads_check CHECK (((status = 'completed'::text) = ((asset_id IS NOT NULL) AND (result IS NOT NULL) AND (completed_at IS NOT NULL)))),
    CONSTRAINT uploads_check1 CHECK (((kind <> 'image'::text) OR (declared_byte_size <= 20971520))),
    CONSTRAINT uploads_declared_byte_size_check CHECK (((declared_byte_size > 0) AND (declared_byte_size <= 67108864))),
    CONSTRAINT uploads_declared_height_check CHECK (((declared_height IS NULL) OR (declared_height > 0))),
    CONSTRAINT uploads_declared_sha1_check CHECK ((declared_sha1 ~ '^[0-9a-f]{40}$'::text)),
    CONSTRAINT uploads_declared_sha256_check CHECK ((declared_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT uploads_declared_width_check CHECK (((declared_width IS NULL) OR (declared_width > 0))),
    CONSTRAINT uploads_file_name_check CHECK (((char_length(file_name) >= 1) AND (char_length(file_name) <= 240))),
    CONSTRAINT uploads_kind_check CHECK ((kind = ANY (ARRAY['image'::text, 'file'::text]))),
    CONSTRAINT uploads_staging_bucket_check CHECK ((staging_bucket = 'cms-upload-staging'::text)),
    CONSTRAINT uploads_status_check CHECK ((status = ANY (ARRAY['issued'::text, 'completed'::text, 'refused'::text])))
);
CREATE FUNCTION migration.cms_upload_json(p_upload cms.uploads) RETURNS jsonb
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
 select to_jsonb(p_upload)||jsonb_build_object('uploadId',p_upload.upload_id,'kind',p_upload.kind,'fileName',p_upload.file_name,'mimeType',p_upload.declared_mime_type,'byteSize',p_upload.declared_byte_size,'sha1',p_upload.declared_sha1,'sha256',p_upload.declared_sha256,'width',p_upload.declared_width,'height',p_upload.declared_height,'bucket',p_upload.staging_bucket,'path',p_upload.staging_path,'expiresAt',p_upload.expires_at,'status',p_upload.status);
$$;
CREATE FUNCTION migration.cms_usable_price(p_price text) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO ''
    AS $_$
declare v text:=btrim(regexp_replace(p_price,'[,$€£₹]','','g'),U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF'); n double precision;
begin
 if v is null or v !~ '^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)$' then return false; end if;
 n:=v::double precision;
 return n>=0.005 and n<='1.7976931348623157e308'::double precision;
exception when numeric_value_out_of_range or invalid_text_representation then return false;
end;
$_$;
CREATE FUNCTION migration.commerce_command_hash(p_operation text, p_payload jsonb, p_generation integer) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT
    SET search_path TO ''
    AS $$
  select encode(
    extensions.digest(
      jsonb_build_object(
        'operation', p_operation,
        'payload', p_payload,
        'generation', p_generation
      )::text,
      'sha256'
    ),
    'hex'
  );
$$;
CREATE FUNCTION migration.commerce_document_start_times(p_document_ids text[]) RETURNS timestamp with time zone[]
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select coalesce(
    array_agg(distinct candidate.start_time_utc order by candidate.start_time_utc),
    '{}'::timestamptz[]
  )
  from (
    select migration.try_timestamptz(source.payload->>'startTimeUTC') start_time_utc
    from migration.source_documents source
    where source.legacy_sanity_id = any(p_document_ids)
    union all
    select hold.start_time_utc
    from commerce.slot_holds hold
    where hold.legacy_sanity_id = any(p_document_ids)
    union all
    select slot.start_time_utc
    from commerce.booking_slots slot
    where slot.legacy_sanity_id = any(p_document_ids)
    union all
    select slot.start_time_utc
    from commerce.booking_slots slot
    join commerce.bookings booking on booking.id = slot.booking_id
    where booking.legacy_sanity_id = any(p_document_ids)
  ) candidate
  where candidate.start_time_utc is not null;
$$;
CREATE FUNCTION migration.commerce_reconcilable_document_types() RETURNS text[]
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select array_remove(migration.commerce_shadow_document_types(), 'referral');
$$;
CREATE FUNCTION migration.commerce_shadow_document_types() RETURNS text[]
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select array[
    'bookingSettings',
    'booking',
    'slotHold',
    'bookingSlot',
    'paymentRecord',
    'paymentStartClaim',
    'paymentProofClaim',
    'paymentUpgradeLock',
    'paymentWebhookReceipt',
    'paymentRecoveryCase',
    'bookingRecoveryCase',
    'coupon',
    'couponRedemption',
    'referral',
    'owedReferral',
    'creatorPayout',
    'package',
    'upgradeLink'
  ]::text[];
$$;
CREATE FUNCTION migration.currency_code(p_value text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $_$
  select case
    when upper(btrim(coalesce(p_value, ''))) ~ '^[A-Z]{3}$'
      then upper(btrim(p_value))
    else 'USD'
  end;
$_$;
CREATE FUNCTION migration.document_uuid(p_kind text, p_legacy_id text) RETURNS uuid
    LANGUAGE sql IMMUTABLE STRICT
    SET search_path TO ''
    AS $$
  select extensions.uuid_generate_v5(
    '6b18b9d2-c7f4-4d04-b02b-9f9db840c632'::uuid,
    p_kind || ':' || p_legacy_id
  );
$$;
CREATE FUNCTION migration.finalize_inactive_noop_discord_assignments(p_apply boolean DEFAULT false) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_candidate_count integer := 0;
  v_candidate_digest text := '';
  v_command_id text := '';
  v_control record;
  v_updated_count integer := 0;
begin
  select primary_backend, generation, writes_paused, hardened_active
  into v_control
  from tourney.cutover_metadata
  where id = 'tourney'
  for share;
  if not found then
    raise exception 'Tourney cutover controls are unavailable'
      using errcode = '55000';
  end if;
  with candidates as (
    select assignment.principal_id, assignment.user_id,
      assignment.discord_user_id, assignment.generation
    from accounts.discord_role_assignments assignment
    join accounts.principals principal
      on principal.id = assignment.principal_id
      and principal.status = 'active'
    join accounts.principal_auth_users mapping
      on mapping.user_id = assignment.user_id
      and mapping.principal_id = assignment.principal_id
    join accounts.tourney_accounts account
      on account.user_id = assignment.user_id
      and account.principal_id = assignment.principal_id
    where assignment.status in ('pending', 'retry', 'processing')
      and (
        assignment.status <> 'processing'
        or assignment.lease_expires_at is null
        or assignment.lease_expires_at <= now()
      )
      and assignment.lease_id is null
      and assignment.tourney_role = 'tourney_player'
      and assignment.desired_role = 'none'
      and assignment.applied_role = 'none'
      and assignment.applied_generation < assignment.generation
      and (not account.active or account.lifecycle_status <> 'approved')
      and exists (
        select 1
        from accounts.identity_links projected
        where projected.principal_id = assignment.principal_id
          and projected.provider = 'discord'
      )
      and exists (
        select 1
        from accounts.principal_auth_users auth_mapping
        join auth.identities identity
          on identity.user_id = auth_mapping.user_id
          and identity.provider = 'discord'
        where auth_mapping.principal_id = assignment.principal_id
      )
      and not exists (
        select 1
        from tourney.external_operations operation
        where operation.operation_kind in (
            'discord_membership', 'discord_role_reconcile'
          )
          and operation.status in ('pending', 'processing', 'retry')
          and (
            operation.desired_state#>>'{assignment,principalId}' =
              assignment.principal_id::text
            or operation.desired_state#>>'{oauthProjection,principalId}' =
              assignment.principal_id::text
            or operation.entity_id = assignment.principal_id::text
          )
      )
  )
  select count(*), encode(extensions.digest(coalesce(string_agg(
    principal_id::text || ':' || user_id::text || ':' || discord_user_id ||
      ':' || generation::text,
    '|' order by principal_id
  ), ''), 'sha256'), 'hex')
  into v_candidate_count, v_candidate_digest
  from candidates;
  if not p_apply or v_candidate_count = 0 then
    return jsonb_build_object(
      'ok', true,
      'applied', false,
      'candidateCount', v_candidate_count,
      'candidateDigest', v_candidate_digest
    );
  end if;
  if v_control.primary_backend is distinct from 'supabase'
    or v_control.generation <> 1
    or not v_control.writes_paused
    or not v_control.hardened_active
  then
    raise exception 'No-op Discord repair requires paused hardened Supabase generation 1'
      using errcode = '55000';
  end if;
  v_command_id := 'discord-noop-finalize:' || v_candidate_digest;
  perform set_config('roo.tourney_backend', 'supabase', true);
  perform set_config('roo.tourney_mirror_enabled', '1', true);
  perform set_config('roo.tourney_generation', '1', true);
  perform set_config('roo.tourney_mirror_apply', '0', true);
  perform set_config('roo.tourney_command_id', v_command_id, true);
  insert into tourney.command_receipts (
    command_id, purpose, request_hash, status, result_status, result_body,
    generation, committed_at, completed_at, updated_at
  ) values (
    v_command_id,
    'discord:inactive-noop-finalize',
    encode(extensions.digest(v_command_id, 'sha256'), 'hex'),
    'completed',
    200,
    jsonb_build_object(
      'ok', true,
      'finalized', v_candidate_count,
      'reason', 'inactive_desired_state_already_applied'
    ),
    1,
    now(),
    now(),
    now()
  ) on conflict (command_id) do nothing;
  update accounts.discord_role_assignments assignment
  set status = 'applied',
    applied_generation = assignment.generation,
    applied_at = coalesce(assignment.applied_at, now()),
    lease_id = null,
    lease_expires_at = null,
    last_error = null,
    blocked_at = null,
    updated_at = now()
  where assignment.status in ('pending', 'retry', 'processing')
    and (
      assignment.status <> 'processing'
      or assignment.lease_expires_at is null
      or assignment.lease_expires_at <= now()
    )
    and assignment.lease_id is null
    and assignment.tourney_role = 'tourney_player'
    and assignment.desired_role = 'none'
    and assignment.applied_role = 'none'
    and assignment.applied_generation < assignment.generation
    and exists (
      select 1
      from accounts.principals principal
      where principal.id = assignment.principal_id
        and principal.status = 'active'
    )
    and exists (
      select 1
      from accounts.principal_auth_users mapping
      where mapping.user_id = assignment.user_id
        and mapping.principal_id = assignment.principal_id
    )
    and exists (
      select 1
      from accounts.tourney_accounts account
      where account.user_id = assignment.user_id
        and account.principal_id = assignment.principal_id
        and (not account.active or account.lifecycle_status <> 'approved')
    )
    and exists (
      select 1
      from accounts.identity_links projected
      where projected.principal_id = assignment.principal_id
        and projected.provider = 'discord'
    )
    and exists (
      select 1
      from accounts.principal_auth_users auth_mapping
      join auth.identities identity
        on identity.user_id = auth_mapping.user_id
        and identity.provider = 'discord'
      where auth_mapping.principal_id = assignment.principal_id
    )
    and not exists (
      select 1
      from tourney.external_operations operation
      where operation.operation_kind in (
          'discord_membership', 'discord_role_reconcile'
        )
        and operation.status in ('pending', 'processing', 'retry')
        and (
          operation.desired_state#>>'{assignment,principalId}' =
            assignment.principal_id::text
          or operation.desired_state#>>'{oauthProjection,principalId}' =
            assignment.principal_id::text
          or operation.entity_id = assignment.principal_id::text
        )
    );
  get diagnostics v_updated_count = row_count;
  if v_updated_count <> v_candidate_count then
    raise exception 'No-op Discord repair candidate set changed'
      using errcode = 'PT409';
  end if;
  return jsonb_build_object(
    'ok', true,
    'applied', true,
    'candidateCount', v_candidate_count,
    'candidateDigest', v_candidate_digest,
    'commandId', v_command_id
  );
end;
$$;
CREATE FUNCTION migration.is_payment_hold_document(document_type text, tombstoned boolean, payload jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select coalesce(document_type = 'slotHold' and not tombstoned
    and pg_catalog.lower(coalesce(payload->>'phase', 'active')) in ('payment', 'payment_pending'), false);
$$;
CREATE FUNCTION migration.mark_cms_source_imported() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  update migration.source_documents source set cms_imported = true
  where source.legacy_sanity_id = new.legacy_sanity_id
    and source.source_hash = new.content_hash
    and not source.tombstoned;
  return new;
end;
$$;
CREATE FUNCTION migration.money_subunits(p_value text) RETURNS bigint
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select greatest(
    0,
    coalesce(round(migration.try_numeric(p_value) * 100), 0)::bigint
  );
$$;
CREATE FUNCTION migration.money_subunits(p_value text, p_currency text) RETURNS bigint
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
      select greatest(0, coalesce(round(migration.try_numeric(p_value) *
        case
          when migration.currency_code(p_currency) in
            ('BIF','CLP','DJF','GNF','ISK','JPY','KMF','KRW','PYG','RWF','UGX','UYI','VND','VUV','XAF','XOF','XPF') then 1
          when migration.currency_code(p_currency) in
            ('BHD','IQD','JOD','KWD','LYD','OMR','TND') then 1000
          else 100
        end), 0)::bigint);
    $$;
CREATE FUNCTION migration.money_subunits_exact(p_value jsonb) RETURNS bigint
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO ''
    AS $_$
declare
  v_text text;
begin
  if p_value is null or p_value = 'null'::jsonb then
    return 0;
  end if;
  v_text := btrim(p_value #>> '{}');
  if v_text !~ '^-?[0-9]+([.][0-9]{1,2})?$' then
    raise exception 'ambiguous money value: %', left(v_text, 64)
      using errcode = '22023';
  end if;
  return round(v_text::numeric * 100)::bigint;
end;
$_$;
CREATE FUNCTION migration.normalize_new_creator_terms_total() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  new.total_basis_points := greatest(
    new.total_basis_points,
    new.commission_basis_points + new.discount_basis_points
  );
  return new;
end;
$$;
CREATE FUNCTION migration.payment_currency(p_payload jsonb, p_currency jsonb DEFAULT NULL::jsonb) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
      with currencies as (
        select jsonb_build_array(
          p_payload->'pricingSnapshot'->'currency', p_payload->'bookingPayload'->'currency',
          p_payload->'providerPublicData'->'currency', p_payload->'refundCurrency'
        ) || coalesce((select jsonb_agg(refund->'currency')
          from jsonb_array_elements(case when jsonb_typeof(p_payload->'refunds') = 'array'
            then p_payload->'refunds' else '[]'::jsonb end) refund), '[]'::jsonb) currency_values
      )
      select migration.resolve_currency(currency_values || case when exists (
        select 1 from jsonb_array_elements(currency_values) value
        where value <> 'null'::jsonb
          and (jsonb_typeof(value) <> 'string' or btrim(value #>> '{}') <> '')
      ) then '[]'::jsonb else jsonb_build_array(p_currency) end)
      from currencies;
    $$;
CREATE FUNCTION migration.populate_commerce_mirror_delete_guards() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  select coalesce(jsonb_object_agg(
    deleted_id,
    jsonb_build_object(
      'source_revision', source.source_revision,
      'canonical_hash', migration.canonical_business_hash(source.payload),
      'cutover_generation', source.cutover_generation
    )
  ), '{}'::jsonb)
  into new.delete_guards
  from unnest(coalesce(new.deleted_ids, '{}'::text[])) deleted_id
  join migration.source_documents source
    on source.legacy_sanity_id = deleted_id;
  return new;
end;
$$;
CREATE FUNCTION migration.project_commerce_document_ids(p_document_ids text[]) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_before timestamptz[];
  v_after timestamptz[];
  v_affected timestamptz[];
  v_result jsonb;
begin
  v_before := migration.commerce_document_start_times(p_document_ids);
  v_result := migration.project_commerce_document_ids_unserialized(p_document_ids);
  v_after := migration.commerce_document_start_times(p_document_ids);
  select coalesce(
    array_agg(distinct start_time order by start_time),
    '{}'::timestamptz[]
  ) into v_affected
  from unnest(
    coalesce(v_before, '{}'::timestamptz[])
      || coalesce(v_after, '{}'::timestamptz[])
  ) start_time
  where start_time is not null;
  perform migration.reconcile_slot_claims_for_times(v_affected);
  return v_result;
end;
$$;
CREATE FUNCTION migration.project_commerce_document_ids_unserialized(p_document_ids text[]) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_counts jsonb;
begin
  if p_document_ids is null
    or cardinality(p_document_ids) < 1
    or cardinality(p_document_ids) > 500
    or exists (
      select 1 from unnest(p_document_ids) document_id
      where nullif(btrim(coalesce(document_id, '')), '') is null
    ) then
    raise exception 'A valid list of at most 500 commerce document IDs is required'
      using errcode = '22023';
  end if;
  insert into commerce.booking_settings (
    id,
    payload,
    legacy_sanity_id,
    source_revision,
    source_hash,
    source_backend,
    source_updated_at,
    imported_at,
    updated_at
  )
  select
    'default',
    source.payload,
    source.legacy_sanity_id,
    source.source_revision,
    source.source_hash,
    'sanity',
    source.source_updated_at,
    now(),
    now()
  from migration.source_documents source
  where source.legacy_sanity_id = any(p_document_ids)
    and source.document_type = 'bookingSettings'
    and not source.tombstoned
  order by source.source_updated_at desc nulls last
  limit 1
  on conflict (id) do update
  set
    payload = excluded.payload,
    legacy_sanity_id = excluded.legacy_sanity_id,
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    source_backend = 'sanity',
    source_updated_at = excluded.source_updated_at,
    imported_at = now(),
    updated_at = now();
  insert into commerce.bookings (
    id,
    legacy_sanity_id,
    source_backend,
    source_revision,
    source_hash,
    status,
    customer_email,
    payer_email,
    customer_name,
    package_legacy_id,
    package_title,
    start_time_utc,
    customer_timezone,
    amount_subunits,
    currency,
    coupon_code,
    requires_reschedule,
    cancelled_at,
    refunded_at,
    completed_at,
    booking_payload,
    source_created_at,
    source_updated_at,
    imported_at,
    updated_at,
    backend_owner
  )
  select
    migration.document_uuid('booking', source.legacy_sanity_id),
    source.legacy_sanity_id,
    'sanity',
    source.source_revision,
    source.source_hash,
    case lower(coalesce(source.payload->>'status', 'pending'))
      when 'canceled' then 'cancelled'
      when 'cancelled' then 'cancelled'
      when 'captured' then 'captured'
      when 'completed' then 'completed'
      when 'failed' then 'failed'
      when 'refunded' then 'refunded'
      else 'pending'
    end,
    nullif(lower(btrim(source.payload->>'email')), ''),
    nullif(lower(btrim(source.payload->>'payerEmail')), ''),
    nullif(btrim(coalesce(
      source.payload->>'customerName',
      source.payload->'bookingPayload'->>'customerName'
    )), ''),
    nullif(source.payload->>'packageId', ''),
    coalesce(
      nullif(source.payload->>'packageTitle', ''),
      nullif(source.payload->'bookingPayload'->>'packageTitle', ''),
      'Unknown package'
    ),
    coalesce(
      migration.try_timestamptz(source.payload->>'startTimeUTC'),
      migration.try_timestamptz(source.payload->>'originalRequestedStartTimeUTC')
    ),
    nullif(coalesce(
      source.payload->>'localTimeZone',
      source.payload->>'customerTimeZone'
    ), ''),
    migration.money_subunits(coalesce(
      source.payload->>'grossAmount',
      source.payload->>'netAmount',
      source.payload->'bookingPayload'->>'netAmount'
    ), migration.booking_currency(source.payload, source.legacy_sanity_id)),
    migration.booking_currency(source.payload, source.legacy_sanity_id),
    nullif(lower(btrim(source.payload->>'couponCode')), ''),
    coalesce(migration.try_boolean(source.payload->>'requiresReschedule'), false),
    case
      when lower(coalesce(source.payload->>'status', '')) in ('cancelled', 'canceled')
        then coalesce(
          migration.try_timestamptz(source.payload->>'cancelledAt'),
          source.source_updated_at
        )
      else null
    end,
    case
      when lower(coalesce(source.payload->>'status', '')) = 'refunded'
        then coalesce(
          migration.try_timestamptz(source.payload->>'refundedAt'),
          source.source_updated_at
        )
      else null
    end,
    case
      when lower(coalesce(source.payload->>'status', '')) = 'completed'
        then coalesce(
          migration.try_timestamptz(source.payload->>'completedAt'),
          source.source_updated_at
        )
      else null
    end,
    source.payload,
    source.source_created_at,
    source.source_updated_at,
    now(),
    now(),
    'sanity'
  from migration.source_documents source
  where source.legacy_sanity_id = any(p_document_ids)
    and source.document_type = 'booking'
    and not source.tombstoned
  on conflict (legacy_sanity_id) do update
  set
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    status = excluded.status,
    customer_email = excluded.customer_email,
    payer_email = excluded.payer_email,
    customer_name = excluded.customer_name,
    package_legacy_id = excluded.package_legacy_id,
    package_title = excluded.package_title,
    start_time_utc = excluded.start_time_utc,
    customer_timezone = excluded.customer_timezone,
    amount_subunits = excluded.amount_subunits,
    currency = excluded.currency,
    coupon_code = excluded.coupon_code,
    requires_reschedule = excluded.requires_reschedule,
    cancelled_at = excluded.cancelled_at,
    refunded_at = excluded.refunded_at,
    completed_at = excluded.completed_at,
    booking_payload = excluded.booking_payload,
    source_created_at = excluded.source_created_at,
    source_updated_at = excluded.source_updated_at,
    imported_at = now(),
    updated_at = now(),
    backend_owner = 'sanity';
  insert into commerce.coupons (
    id,
    legacy_sanity_id,
    code,
    active,
    discount_kind,
    discount_basis_points,
    discount_amount_subunits,
    currency,
    maximum_uses,
    consumed_uses,
    reserved_uses,
    expires_at,
    source_revision,
    source_hash,
    source_backend,
    payload,
    imported_at,
    updated_at,
    backend_owner
  )
  select
    migration.document_uuid('coupon', source.legacy_sanity_id),
    source.legacy_sanity_id,
    lower(btrim(source.payload->>'code')),
    coalesce(migration.try_boolean(source.payload->>'isActive'), false),
    case
      when lower(source.payload->>'discountType') = 'fixed'
        and migration.try_numeric(source.payload->>'discountAmount') is not null
        then 'fixed'
      else 'percent'
    end,
    case
      when lower(source.payload->>'discountType') = 'fixed'
        and migration.try_numeric(source.payload->>'discountAmount') is not null
        then null
      else least(
        10000,
        greatest(
          0,
          coalesce(round(migration.try_numeric(source.payload->>'discountPercent') * 100), 0)::integer
        )
      )
    end,
    case
      when lower(source.payload->>'discountType') = 'fixed'
        and migration.try_numeric(source.payload->>'discountAmount') is not null
        then migration.money_subunits(source.payload->>'discountAmount')
      else null
    end,
    case
      when lower(source.payload->>'discountType') = 'fixed'
        and migration.try_numeric(source.payload->>'discountAmount') is not null
        then migration.currency_code(source.payload->>'currency')
      else null
    end,
    greatest(0, migration.try_numeric(source.payload->>'maxUses')::integer),
    greatest(0, coalesce(migration.try_numeric(source.payload->>'timesUsed')::integer, 0)),
    greatest(0, coalesce(migration.try_numeric(source.payload->>'activeReservations')::integer, 0)),
    migration.try_timestamptz(source.payload->>'validTo'),
    source.source_revision,
    source.source_hash,
    'sanity',
    source.payload,
    now(),
    now(),
    'sanity'
  from migration.source_documents source
  where source.legacy_sanity_id = any(p_document_ids)
    and source.document_type = 'coupon'
    and not source.tombstoned
    and nullif(lower(btrim(source.payload->>'code')), '') is not null
  on conflict (legacy_sanity_id) do update
  set
    code = excluded.code,
    active = excluded.active,
    discount_kind = excluded.discount_kind,
    discount_basis_points = excluded.discount_basis_points,
    discount_amount_subunits = excluded.discount_amount_subunits,
    currency = excluded.currency,
    maximum_uses = excluded.maximum_uses,
    consumed_uses = excluded.consumed_uses,
    reserved_uses = excluded.reserved_uses,
    expires_at = excluded.expires_at,
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    payload = excluded.payload,
    imported_at = now(),
    updated_at = now(),
    backend_owner = 'sanity';
  with payment_sources as (
    select
      source.*,
      lower(coalesce(nullif(source.payload->>'provider', ''), 'free')) as normalized_provider,
      nullif(source.payload->>'providerOrderId', '') as normalized_order_id,
      nullif(source.payload->>'providerPaymentId', '') as normalized_payment_id
    from migration.source_documents source
    where source.legacy_sanity_id = any(p_document_ids)
    and source.document_type = 'paymentRecord'
      and not source.tombstoned
  ), ranked as (
    select
      payment_sources.*,
      row_number() over (
        partition by normalized_provider, normalized_order_id
        order by source_updated_at desc nulls last, legacy_sanity_id
      ) as order_rank,
      row_number() over (
        partition by normalized_provider, normalized_payment_id
        order by source_updated_at desc nulls last, legacy_sanity_id
      ) as payment_rank
    from payment_sources
  )
  insert into commerce.payment_records (
    id,
    legacy_sanity_id,
    source_backend,
    source_revision,
    source_hash,
    provider,
    status,
    session_scope,
    quote_fingerprint,
    pricing_fingerprint,
    provider_idempotency_key,
    provider_order_id,
    provider_payment_id,
    amount_subunits,
    currency,
    booking_id,
    provider_public_data,
    booking_payload,
    pricing_snapshot,
    immutable_snapshot_hash,
    session_expires_at,
    recovery_attempt_count,
    next_recovery_at,
    requires_reschedule,
    refund_state,
    email_dispatch_required,
    source_created_at,
    source_updated_at,
    imported_at,
    updated_at,
    backend_owner
  )
  select
    migration.document_uuid('payment_record', ranked.legacy_sanity_id),
    ranked.legacy_sanity_id,
    'sanity',
    ranked.source_revision,
    ranked.source_hash,
    case ranked.normalized_provider
      when 'paypal' then 'paypal'
      when 'razorpay' then 'razorpay'
      when 'dodo' then 'dodo'
      else 'free'
    end,
    case lower(coalesce(ranked.payload->>'status', 'failed'))
      when 'started' then 'started'
      when 'order_pending' then 'order_pending'
      when 'order_created' then 'order_created'
      when 'captured' then 'captured'
      when 'captured_client' then 'captured'
      when 'captured_webhook' then 'captured'
      when 'verified_server' then 'captured'
      when 'finalizing' then 'finalizing'
      when 'booked' then 'booked'
      when 'needs_recovery' then 'needs_recovery'
      when 'email_partial' then 'email_partial'
      when 'abandoned' then 'abandoned'
      when 'refunded' then 'refunded'
      when 'reversed' then 'reversed'
      else 'failed'
    end,
    coalesce(
      nullif(ranked.payload->>'sessionScope', ''),
      'legacy:' || ranked.legacy_sanity_id
    ),
    coalesce(
      nullif(ranked.payload->>'quoteFingerprint', ''),
      'legacy:' || ranked.source_hash
    ),
    nullif(ranked.payload->>'pricingFingerprint', ''),
    coalesce(
      nullif(ranked.payload->>'providerIdempotencyKey', ''),
      'legacy:' || ranked.legacy_sanity_id
    ),
    case
      when ranked.normalized_order_id is null or ranked.order_rank = 1
        then ranked.normalized_order_id
      else null
    end,
    case
      when ranked.normalized_payment_id is null or ranked.payment_rank = 1
        then ranked.normalized_payment_id
      else null
    end,
    migration.money_subunits(coalesce(
      ranked.payload->'pricingSnapshot'->>'netAmount',
      ranked.payload->'bookingPayload'->>'netAmount',
      ranked.payload->'pricingSnapshot'->>'grossAmount',
      ranked.payload->'bookingPayload'->>'grossAmount'
    ), migration.payment_currency(ranked.payload, to_jsonb(booking.currency))),
    migration.payment_currency(ranked.payload, to_jsonb(booking.currency)),
    booking.id,
    coalesce(ranked.payload->'providerPublicData', '{}'::jsonb),
    coalesce(ranked.payload->'bookingPayload', '{}'::jsonb),
    coalesce(ranked.payload->'pricingSnapshot', '{}'::jsonb),
    coalesce(
      nullif(ranked.payload->>'pricingFingerprint', ''),
      ranked.source_hash
    ),
    coalesce(
      migration.try_timestamptz(ranked.payload->>'sessionExpiresAt'),
      ranked.source_updated_at,
      ranked.source_created_at,
      now()
    ),
    greatest(0, coalesce(
      migration.try_numeric(ranked.payload->>'recoveryAttemptCount')::integer,
      0
    )),
    migration.try_timestamptz(ranked.payload->>'nextRecoveryAt'),
    coalesce(migration.try_boolean(ranked.payload->>'requiresReschedule'), false),
    nullif(ranked.payload->>'refundState', ''),
    coalesce(migration.try_boolean(ranked.payload->>'emailDispatchRequired'), false),
    ranked.source_created_at,
    ranked.source_updated_at,
    now(),
    now(),
    'sanity'
  from ranked
  left join commerce.bookings booking
    on booking.legacy_sanity_id = nullif(ranked.payload->>'bookingId', '')
  on conflict (legacy_sanity_id) do update
  set
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    provider = excluded.provider,
    status = excluded.status,
    session_scope = excluded.session_scope,
    quote_fingerprint = excluded.quote_fingerprint,
    pricing_fingerprint = excluded.pricing_fingerprint,
    provider_idempotency_key = excluded.provider_idempotency_key,
    provider_order_id = excluded.provider_order_id,
    provider_payment_id = excluded.provider_payment_id,
    amount_subunits = excluded.amount_subunits,
    currency = excluded.currency,
    booking_id = excluded.booking_id,
    provider_public_data = excluded.provider_public_data,
    booking_payload = excluded.booking_payload,
    pricing_snapshot = excluded.pricing_snapshot,
    immutable_snapshot_hash = excluded.immutable_snapshot_hash,
    session_expires_at = excluded.session_expires_at,
    recovery_attempt_count = excluded.recovery_attempt_count,
    next_recovery_at = excluded.next_recovery_at,
    requires_reschedule = excluded.requires_reschedule,
    refund_state = excluded.refund_state,
    email_dispatch_required = excluded.email_dispatch_required,
    source_created_at = excluded.source_created_at,
    source_updated_at = excluded.source_updated_at,
    imported_at = now(),
    updated_at = now(),
    backend_owner = 'sanity';
  update commerce.bookings booking
  set
    payment_record_id = payment.id,
    updated_at = now()
  from migration.source_documents source
  join commerce.payment_records payment
    on payment.legacy_sanity_id = nullif(source.payload->>'paymentRecordId', '')
  where source.legacy_sanity_id = any(p_document_ids)
    and source.document_type = 'booking'
    and not source.tombstoned
    and booking.legacy_sanity_id = source.legacy_sanity_id;
  delete from commerce.payment_events event
  where event.payment_record_id in (
    select payment.id
    from commerce.payment_records payment
    where payment.legacy_sanity_id = any(p_document_ids)
  );
  insert into commerce.payment_events (
    id,
    payment_record_id,
    event_key,
    status,
    source,
    reason,
    occurred_at,
    payload,
    legacy_sanity_id,
    source_revision,
    source_hash,
    backend_owner
  )
  select
    migration.document_uuid(
      'payment_event',
      source.legacy_sanity_id || ':' || coalesce(event.payload->>'_key', md5(event.payload::text))
    ),
    payment.id,
    coalesce(event.payload->>'_key', md5(event.payload::text)),
    nullif(event.payload->>'status', ''),
    nullif(event.payload->>'source', ''),
    nullif(event.payload->>'reason', ''),
    coalesce(
      migration.try_timestamptz(event.payload->>'at'),
      source.source_updated_at,
      source.source_created_at,
      now()
    ),
    event.payload,
    source.legacy_sanity_id || ':' || coalesce(event.payload->>'_key', md5(event.payload::text)),
    source.source_revision,
    source.source_hash,
    'sanity'
  from migration.source_documents source
  join commerce.payment_records payment
    on payment.legacy_sanity_id = source.legacy_sanity_id
  cross join lateral jsonb_array_elements(
    case
      when jsonb_typeof(source.payload->'events') = 'array'
        then source.payload->'events'
      else '[]'::jsonb
    end
  ) event(payload)
  where source.legacy_sanity_id = any(p_document_ids)
    and source.document_type = 'paymentRecord'
    and not source.tombstoned;
  insert into commerce.payment_start_claims (
    id,
    legacy_sanity_id,
    scope,
    payment_record_id,
    provider,
    quote_fingerprint,
    created_at,
    source_revision,
    source_hash,
    backend_owner
  )
  select
    migration.document_uuid('payment_start_claim', source.legacy_sanity_id),
    source.legacy_sanity_id,
    coalesce(nullif(source.payload->>'scope', ''), 'legacy:' || source.legacy_sanity_id),
    payment.id,
    payment.provider,
    coalesce(
      nullif(source.payload->>'quoteFingerprint', ''),
      payment.quote_fingerprint
    ),
    coalesce(
      migration.try_timestamptz(source.payload->>'createdAt'),
      source.source_created_at,
      now()
    ),
    source.source_revision,
    source.source_hash,
    'sanity'
  from migration.source_documents source
  join commerce.payment_records payment
    on payment.legacy_sanity_id = source.payload->>'paymentRecordId'
  where source.legacy_sanity_id = any(p_document_ids)
    and source.document_type = 'paymentStartClaim'
    and not source.tombstoned
  on conflict (legacy_sanity_id) do update
  set
    scope = excluded.scope,
    payment_record_id = excluded.payment_record_id,
    provider = excluded.provider,
    quote_fingerprint = excluded.quote_fingerprint,
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    backend_owner = 'sanity';
  insert into commerce.payment_proof_claims (
    id,
    legacy_sanity_id,
    payment_record_id,
    provider,
    provider_order_id,
    provider_payment_id,
    booking_id,
    status,
    claimed_at,
    updated_at,
    source_revision,
    source_hash,
    backend_owner
  )
  select
    migration.document_uuid('payment_proof_claim', source.legacy_sanity_id),
    source.legacy_sanity_id,
    payment.id,
    payment.provider,
    nullif(source.payload->>'providerOrderId', ''),
    nullif(source.payload->>'providerPaymentId', ''),
    booking.id,
    case lower(coalesce(source.payload->>'status', 'claimed'))
      when 'booked' then 'booked'
      when 'released' then 'released'
      else 'claimed'
    end,
    coalesce(
      migration.try_timestamptz(source.payload->>'claimedAt'),
      source.source_created_at,
      now()
    ),
    now(),
    source.source_revision,
    source.source_hash,
    'sanity'
  from migration.source_documents source
  join commerce.payment_records payment
    on payment.legacy_sanity_id = source.payload->>'paymentRecordId'
  left join commerce.bookings booking
    on booking.legacy_sanity_id = nullif(source.payload->>'bookingId', '')
  where source.legacy_sanity_id = any(p_document_ids)
    and source.document_type = 'paymentProofClaim'
    and not source.tombstoned
  on conflict (legacy_sanity_id) do update
  set
    payment_record_id = excluded.payment_record_id,
    provider = excluded.provider,
    provider_order_id = excluded.provider_order_id,
    provider_payment_id = excluded.provider_payment_id,
    booking_id = excluded.booking_id,
    status = excluded.status,
    claimed_at = excluded.claimed_at,
    updated_at = now(),
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    backend_owner = 'sanity';
  insert into commerce.payment_upgrade_locks (
    id,
    legacy_sanity_id,
    scope,
    payment_record_id,
    provider,
    quote_fingerprint,
    created_at,
    updated_at,
    source_revision,
    source_hash,
    backend_owner
  )
  select
    migration.document_uuid('payment_upgrade_lock', source.legacy_sanity_id),
    source.legacy_sanity_id,
    coalesce(nullif(source.payload->>'scope', ''), 'legacy:' || source.legacy_sanity_id),
    payment.id,
    payment.provider,
    coalesce(
      nullif(source.payload->>'quoteFingerprint', ''),
      payment.quote_fingerprint
    ),
    coalesce(source.source_created_at, now()),
    now(),
    source.source_revision,
    source.source_hash,
    'sanity'
  from migration.source_documents source
  join commerce.payment_records payment
    on payment.legacy_sanity_id = source.payload->>'paymentRecordId'
  where source.legacy_sanity_id = any(p_document_ids)
    and source.document_type = 'paymentUpgradeLock'
    and not source.tombstoned
  on conflict (legacy_sanity_id) do update
  set
    scope = excluded.scope,
    payment_record_id = excluded.payment_record_id,
    provider = excluded.provider,
    quote_fingerprint = excluded.quote_fingerprint,
    updated_at = now(),
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    backend_owner = 'sanity';
  insert into commerce.webhook_receipts (
    id,
    legacy_sanity_id,
    provider,
    event_id,
    event_type,
    status,
    payment_record_id,
    lease_id,
    lease_expires_at,
    http_status,
    payload_hash,
    received_at,
    processed_at,
    updated_at,
    source_revision,
    source_hash,
    backend_owner
  )
  select
    migration.document_uuid('webhook_receipt', source.legacy_sanity_id),
    source.legacy_sanity_id,
    case lower(source.payload->>'provider')
      when 'razorpay' then 'razorpay'
      when 'dodo' then 'dodo'
      else 'paypal'
    end,
    coalesce(nullif(source.payload->>'eventId', ''), source.legacy_sanity_id),
    coalesce(nullif(source.payload->>'eventType', ''), 'unknown'),
    case lower(coalesce(source.payload->>'status', 'received'))
      when 'processing' then 'processing'
      when 'processed' then 'processed'
      when 'ignored' then 'ignored'
      when 'retry' then 'retry'
      else 'received'
    end,
    payment.id,
    nullif(source.payload->>'leaseId', ''),
    migration.try_timestamptz(source.payload->>'leaseExpiresAt'),
    migration.try_numeric(source.payload->>'httpStatus')::integer,
    source.source_hash,
    coalesce(source.source_created_at, now()),
    migration.try_timestamptz(source.payload->>'processedAt'),
    now(),
    source.source_revision,
    source.source_hash,
    'sanity'
  from migration.source_documents source
  left join commerce.payment_records payment
    on payment.legacy_sanity_id = nullif(source.payload->>'paymentRecordId', '')
  where source.legacy_sanity_id = any(p_document_ids)
    and source.document_type = 'paymentWebhookReceipt'
    and not source.tombstoned
  on conflict (legacy_sanity_id) do update
  set
    provider = excluded.provider,
    event_id = excluded.event_id,
    event_type = excluded.event_type,
    status = excluded.status,
    payment_record_id = excluded.payment_record_id,
    lease_id = excluded.lease_id,
    lease_expires_at = excluded.lease_expires_at,
    http_status = excluded.http_status,
    payload_hash = excluded.payload_hash,
    processed_at = excluded.processed_at,
    updated_at = now(),
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    backend_owner = 'sanity';
  insert into commerce.coupon_redemptions (
    id,
    legacy_sanity_id,
    coupon_id,
    payment_record_id,
    booking_id,
    redemption_key,
    state,
    reservation_expires_at,
    consumed_at,
    released_at,
    restored_at,
    source_revision,
    source_hash,
    payload,
    updated_at,
    backend_owner
  )
  select
    migration.document_uuid('coupon_redemption', source.legacy_sanity_id),
    source.legacy_sanity_id,
    coupon.id,
    payment.id,
    booking.id,
    coalesce(
      nullif(source.payload->>'ownerId', ''),
      source.legacy_sanity_id
    ),
    case lower(coalesce(source.payload->>'status', 'reserved'))
      when 'consumed' then 'consumed'
      when 'released' then 'released'
      when 'refunded' then 'refunded'
      else 'reserved'
    end,
    migration.try_timestamptz(source.payload->>'expiresAt'),
    migration.try_timestamptz(source.payload->>'consumedAt'),
    migration.try_timestamptz(source.payload->>'releasedAt'),
    migration.try_timestamptz(source.payload->>'refundedAt'),
    source.source_revision,
    source.source_hash,
    source.payload,
    now(),
    'sanity'
  from migration.source_documents source
  join commerce.coupons coupon
    on coupon.legacy_sanity_id = source.payload->'coupon'->>'_ref'
  left join commerce.payment_records payment
    on payment.legacy_sanity_id = nullif(source.payload->>'paymentRecordId', '')
  left join commerce.bookings booking
    on booking.legacy_sanity_id = nullif(source.payload->>'bookingId', '')
  where source.legacy_sanity_id = any(p_document_ids)
    and source.document_type = 'couponRedemption'
    and not source.tombstoned
  on conflict (legacy_sanity_id) do update
  set
    coupon_id = excluded.coupon_id,
    payment_record_id = excluded.payment_record_id,
    booking_id = excluded.booking_id,
    redemption_key = excluded.redemption_key,
    state = excluded.state,
    reservation_expires_at = excluded.reservation_expires_at,
    consumed_at = excluded.consumed_at,
    released_at = excluded.released_at,
    restored_at = excluded.restored_at,
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    payload = excluded.payload,
    updated_at = now(),
    backend_owner = 'sanity';
  update commerce.payment_records payment
  set
    coupon_redemption_id = redemption.id,
    updated_at = now()
  from migration.source_documents source
  join commerce.coupon_redemptions redemption
    on redemption.legacy_sanity_id = source.payload->>'couponReservationId'
  where source.legacy_sanity_id = any(p_document_ids)
    and source.document_type = 'paymentRecord'
    and not source.tombstoned
    and payment.legacy_sanity_id = source.legacy_sanity_id;
  insert into commerce.recovery_cases (
    id,
    legacy_sanity_id,
    case_type,
    payment_record_id,
    booking_id,
    status,
    reason,
    requires_reschedule,
    attempt_count,
    next_attempt_at,
    lease_id,
    lease_expires_at,
    payload,
    source_revision,
    source_hash,
    opened_at,
    resolved_at,
    updated_at,
    backend_owner
  )
  select
    migration.document_uuid('recovery_case', source.legacy_sanity_id),
    source.legacy_sanity_id,
    case
      when source.document_type = 'bookingRecoveryCase' then 'booking'
      else 'payment'
    end,
    payment.id,
    booking.id,
    case lower(coalesce(source.payload->>'status', 'open'))
      when 'retrying' then 'retrying'
      when 'resolved' then 'resolved'
      when 'abandoned' then 'abandoned'
      else 'open'
    end,
    coalesce(nullif(source.payload->>'reason', ''), 'Legacy recovery case'),
    coalesce(
      migration.try_boolean(source.payload->>'requiresReschedule'),
      source.document_type = 'bookingRecoveryCase'
    ),
    greatest(0, coalesce(
      migration.try_numeric(source.payload->>'attemptCount')::integer,
      0
    )),
    migration.try_timestamptz(source.payload->>'nextAttemptAt'),
    nullif(source.payload->>'leaseId', ''),
    migration.try_timestamptz(source.payload->>'leaseExpiresAt'),
    source.payload,
    source.source_revision,
    source.source_hash,
    coalesce(
      migration.try_timestamptz(source.payload->>'createdAt'),
      source.source_created_at,
      now()
    ),
    case
      when lower(source.payload->>'status') = 'resolved'
        then coalesce(
          migration.try_timestamptz(source.payload->>'resolvedAt'),
          source.source_updated_at
        )
      else null
    end,
    now(),
    'sanity'
  from migration.source_documents source
  left join commerce.payment_records payment
    on payment.legacy_sanity_id = nullif(source.payload->>'paymentRecordId', '')
  left join commerce.bookings booking
    on booking.legacy_sanity_id = nullif(source.payload->>'bookingId', '')
  where source.legacy_sanity_id = any(p_document_ids)
    and source.document_type in ('paymentRecoveryCase', 'bookingRecoveryCase')
    and not source.tombstoned
  on conflict (legacy_sanity_id) do update
  set
    case_type = excluded.case_type,
    payment_record_id = excluded.payment_record_id,
    booking_id = excluded.booking_id,
    status = excluded.status,
    reason = excluded.reason,
    requires_reschedule = excluded.requires_reschedule,
    attempt_count = excluded.attempt_count,
    next_attempt_at = excluded.next_attempt_at,
    lease_id = excluded.lease_id,
    lease_expires_at = excluded.lease_expires_at,
    payload = excluded.payload,
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    opened_at = excluded.opened_at,
    resolved_at = excluded.resolved_at,
    updated_at = now(),
    backend_owner = 'sanity';
  insert into commerce.slot_holds (
    id,
    legacy_sanity_id,
    source_backend,
    source_revision,
    source_hash,
    start_time_utc,
    package_legacy_id,
    package_title,
    phase,
    expires_at,
    owner_token_hash,
    payment_record_id,
    released_at,
    release_reason,
    payload,
    source_created_at,
    source_updated_at,
    imported_at,
    updated_at,
    backend_owner
  )
  select
    migration.document_uuid('slot_hold', source.legacy_sanity_id),
    source.legacy_sanity_id,
    'sanity',
    source.source_revision,
    source.source_hash,
    migration.try_timestamptz(source.payload->>'startTimeUTC'),
    nullif(source.payload->>'packageId', ''),
    coalesce(nullif(source.payload->>'packageTitle', ''), 'Unknown package'),
    case lower(coalesce(source.payload->>'phase', 'active'))
      when 'holding' then 'active'
      when 'payment_pending' then 'payment'
      when 'payment' then 'payment'
      when 'consumed' then 'consumed'
      when 'released' then 'released'
      when 'expired' then 'expired'
      else 'active'
    end,
    migration.try_timestamptz(source.payload->>'expiresAt'),
    case
      when nullif(source.payload->>'holdNonce', '') is null then null
      else encode(
        extensions.digest(convert_to(source.payload->>'holdNonce', 'UTF8'), 'sha256'),
        'hex'
      )
    end,
    payment.id,
    case
      when lower(source.payload->>'phase') in ('released', 'expired')
        then coalesce(
          migration.try_timestamptz(source.payload->>'releasedAt'),
          migration.try_timestamptz(source.payload->>'expiresAt')
        )
      else null
    end,
    nullif(source.payload->>'releaseReason', ''),
    source.payload - 'holdNonce',
    source.source_created_at,
    source.source_updated_at,
    now(),
    now(),
    'sanity'
  from migration.source_documents source
  left join commerce.payment_records payment
    on payment.legacy_sanity_id = nullif(source.payload->>'paymentRecordId', '')
  where source.legacy_sanity_id = any(p_document_ids)
    and source.document_type = 'slotHold'
    and not source.tombstoned
    and migration.try_timestamptz(source.payload->>'startTimeUTC') is not null
    and migration.try_timestamptz(source.payload->>'expiresAt') is not null
  on conflict (legacy_sanity_id) do update
  set
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    start_time_utc = excluded.start_time_utc,
    package_legacy_id = excluded.package_legacy_id,
    package_title = excluded.package_title,
    phase = excluded.phase,
    expires_at = excluded.expires_at,
    owner_token_hash = excluded.owner_token_hash,
    payment_record_id = excluded.payment_record_id,
    released_at = excluded.released_at,
    release_reason = excluded.release_reason,
    payload = excluded.payload,
    source_created_at = excluded.source_created_at,
    source_updated_at = excluded.source_updated_at,
    imported_at = now(),
    updated_at = now(),
    backend_owner = 'sanity';
  insert into commerce.booking_slots (
    id,
    legacy_sanity_id,
    booking_id,
    start_time_utc,
    status,
    locked_at,
    released_at,
    release_reason,
    source_backend,
    source_revision,
    source_hash,
    imported_at,
    updated_at,
    backend_owner
  )
  select
    migration.document_uuid('booking_slot', source.legacy_sanity_id),
    source.legacy_sanity_id,
    booking.id,
    migration.try_timestamptz(source.payload->>'startTimeUTC'),
    case
      when lower(source.payload->>'status') = 'released' then 'released'
      else 'active'
    end,
    coalesce(
      migration.try_timestamptz(source.payload->>'lockedAt'),
      source.source_created_at,
      now()
    ),
    case
      when lower(source.payload->>'status') = 'released'
        then coalesce(
          migration.try_timestamptz(source.payload->>'releasedAt'),
          source.source_updated_at,
          now()
        )
      else null
    end,
    nullif(source.payload->>'releaseReason', ''),
    'sanity',
    source.source_revision,
    source.source_hash,
    now(),
    now(),
    'sanity'
  from migration.source_documents source
  join commerce.bookings booking
    on booking.legacy_sanity_id = source.payload->>'bookingId'
  where source.legacy_sanity_id = any(p_document_ids)
    and source.document_type = 'bookingSlot'
    and not source.tombstoned
    and migration.try_timestamptz(source.payload->>'startTimeUTC') is not null
  on conflict (legacy_sanity_id) do update
  set
    booking_id = excluded.booking_id,
    start_time_utc = excluded.start_time_utc,
    status = excluded.status,
    locked_at = excluded.locked_at,
    released_at = excluded.released_at,
    release_reason = excluded.release_reason,
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    imported_at = now(),
    updated_at = now(),
    backend_owner = 'sanity';
  insert into commerce.booking_slots (
    id,
    legacy_sanity_id,
    booking_id,
    start_time_utc,
    status,
    locked_at,
    source_backend,
    source_revision,
    source_hash,
    imported_at,
    updated_at,
    backend_owner
  )
  select
    migration.document_uuid('booking_slot_backfill', booking.legacy_sanity_id),
    'bookingSlot.backfill.' || booking.legacy_sanity_id,
    booking.id,
    booking.start_time_utc,
    'active',
    coalesce(booking.source_created_at, now()),
    'sanity',
    booking.source_revision,
    booking.source_hash,
    now(),
    now(),
    'sanity'
  from commerce.bookings booking
  where booking.backend_owner = 'sanity'
    and booking.legacy_sanity_id = any(p_document_ids)
    and booking.start_time_utc > now()
    and booking.status in ('pending', 'captured', 'completed')
    and not exists (
      select 1
      from commerce.booking_slots slot
      where slot.start_time_utc = booking.start_time_utc
        and slot.status = 'active'
    )
  on conflict (legacy_sanity_id) do update
  set
    booking_id = excluded.booking_id,
    start_time_utc = excluded.start_time_utc,
    status = 'active',
    released_at = null,
    release_reason = null,
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    imported_at = now(),
    updated_at = now(),
    backend_owner = 'sanity';
  delete from commerce.slot_claims claim
  where claim.hold_id in (
      select hold.id from commerce.slot_holds hold
      where hold.legacy_sanity_id = any(p_document_ids)
    )
    or claim.booking_id in (
      select booking.id from commerce.bookings booking
      where booking.legacy_sanity_id = any(p_document_ids)
    )
    or claim.start_time_utc in (
      select slot.start_time_utc from commerce.booking_slots slot
      where slot.legacy_sanity_id = any(p_document_ids)
    );
  insert into commerce.slot_claims (
    start_time_utc,
    claim_type,
    booking_id,
    claimed_at,
    legacy_sanity_id,
    source_revision,
    source_hash,
    backend_owner
  )
  select
    slot.start_time_utc,
    'booking',
    slot.booking_id,
    slot.locked_at,
    slot.legacy_sanity_id,
    slot.source_revision,
    slot.source_hash,
    'sanity'
  from commerce.booking_slots slot
  where slot.status = 'active'
    and slot.backend_owner = 'sanity'
    and slot.legacy_sanity_id = any(p_document_ids);
  insert into commerce.slot_claims (
    start_time_utc,
    claim_type,
    hold_id,
    expires_at,
    claimed_at,
    legacy_sanity_id,
    source_revision,
    source_hash,
    backend_owner
  )
  select
    hold.start_time_utc,
    'hold',
    hold.id,
    hold.expires_at,
    coalesce(hold.source_created_at, now()),
    hold.legacy_sanity_id,
    hold.source_revision,
    hold.source_hash,
    'sanity'
  from commerce.slot_holds hold
  where hold.backend_owner = 'sanity'
    and hold.legacy_sanity_id = any(p_document_ids)
    and (hold.phase = 'payment' or (hold.phase = 'active'
    and hold.expires_at > now()))
  on conflict (start_time_utc) do nothing;
  insert into commerce.rate_limit_buckets (
    bucket_key_hmac,
    window_started_at,
    count,
    reset_at,
    created_at,
    updated_at,
    legacy_sanity_id,
    source_revision,
    source_hash,
    backend_owner
  )
  select
    lower(source.payload->>'keyHash'),
    coalesce(source.source_created_at, source.source_updated_at, now() - interval '15 minutes'),
    greatest(0, coalesce(migration.try_numeric(source.payload->>'count')::integer, 0)),
    migration.try_timestamptz(source.payload->>'resetAt'),
    coalesce(source.source_created_at, now()),
    now(),
    source.legacy_sanity_id,
    source.source_revision,
    source.source_hash,
    'sanity'
  from migration.source_documents source
  where source.legacy_sanity_id = any(p_document_ids)
    and source.document_type = 'refRateLimitBucket'
    and not source.tombstoned
    and lower(source.payload->>'keyHash') ~ '^[0-9a-f]{64}$'
    and migration.try_timestamptz(source.payload->>'resetAt')
      > coalesce(source.source_created_at, source.source_updated_at, now() - interval '15 minutes')
  on conflict (legacy_sanity_id) do update
  set
    bucket_key_hmac = excluded.bucket_key_hmac,
    window_started_at = excluded.window_started_at,
    count = excluded.count,
    reset_at = excluded.reset_at,
    updated_at = now(),
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    backend_owner = 'sanity';
  update migration.source_documents
  set operational_imported = true
  where legacy_sanity_id = any(p_document_ids)
    and document_type in (
    'bookingSettings',
    'booking',
    'slotHold',
    'bookingSlot',
    'paymentRecord',
    'paymentStartClaim',
    'paymentProofClaim',
    'paymentUpgradeLock',
    'paymentWebhookReceipt',
    'paymentRecoveryCase',
    'bookingRecoveryCase',
    'coupon',
    'couponRedemption',
    'refRateLimitBucket'
  )
    and not tombstoned;
  select jsonb_build_object(
    'booking_settings', (select count(*) from commerce.booking_settings),
    'bookings', (select count(*) from commerce.bookings where backend_owner = 'sanity'),
    'slot_holds', (select count(*) from commerce.slot_holds where backend_owner = 'sanity'),
    'booking_slots', (select count(*) from commerce.booking_slots where backend_owner = 'sanity'),
    'slot_claims', (select count(*) from commerce.slot_claims where backend_owner = 'sanity'),
    'payment_records', (select count(*) from commerce.payment_records where backend_owner = 'sanity'),
    'payment_events', (select count(*) from commerce.payment_events where backend_owner = 'sanity'),
    'payment_start_claims', (select count(*) from commerce.payment_start_claims where backend_owner = 'sanity'),
    'payment_proof_claims', (select count(*) from commerce.payment_proof_claims where backend_owner = 'sanity'),
    'webhook_receipts', (select count(*) from commerce.webhook_receipts where backend_owner = 'sanity'),
    'coupons', (select count(*) from commerce.coupons where backend_owner = 'sanity'),
    'coupon_redemptions', (select count(*) from commerce.coupon_redemptions where backend_owner = 'sanity'),
    'recovery_cases', (select count(*) from commerce.recovery_cases where backend_owner = 'sanity'),
    'rate_limit_buckets', (select count(*) from commerce.rate_limit_buckets where backend_owner = 'sanity')
  ) into v_counts;
  return v_counts;
end;
$_$;
CREATE FUNCTION migration.project_commerce_extensions(p_document_ids text[] DEFAULT NULL::text[]) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_emails integer := 0;
  v_changed integer := 0;
  v_referrals integer := 0;
  v_refunds integer := 0;
begin
  -- New and changed booking delivery state. Historical-unknown rows stay inert
  -- unless an explicit sent timestamp is later observed.
  insert into commerce.email_dispatches (
    id, booking_id, recipient_type, recipient_email_hash, idempotency_key,
    status, lease_id, lease_expires_at, provider_message_id, attempt_count,
    next_attempt_at, sent_at, last_error_code, payload, legacy_sanity_id,
    source_revision, source_hash, backend_owner, dispatch_kind,
    cutover_generation, created_at, updated_at
  )
  select
    migration.document_uuid(
      'email_dispatch', source.legacy_sanity_id || ':' || recipient.kind || ':booking_confirmation'
    ),
    booking.id,
    recipient.kind,
    encode(extensions.digest(lower(coalesce(
      case when recipient.kind = 'customer'
        then coalesce(source.payload->>'email', source.payload->>'payerEmail')
        else coalesce(settings.payload->>'ownerEmail', '') end,
      ''
    )), 'sha256'), 'hex'),
    'booking-' || source.legacy_sanity_id || '-' ||
      case when recipient.kind = 'customer' then 'client' else 'owner' end,
    case
      when nullif(source.payload->>(case when recipient.kind = 'customer'
        then 'emailDispatchClientSentAt' else 'emailDispatchOwnerSentAt' end), '') is not null
        then 'sent'
      when lower(btrim(coalesce(source.payload->>'emailDispatchStatus', ''))) = 'delivery_unknown'
        then 'historical_unknown'
      when commerce.booking_confirmation_is_inactive(booking.id)
        and lower(btrim(coalesce(source.payload->>'emailDispatchStatus', ''))) <> 'sent' then 'failed'
      when lower(btrim(coalesce(source.payload->>'emailDispatchStatus', ''))) in ('partial', 'failed')
        then 'retry'
      when lower(btrim(coalesce(source.payload->>'emailDispatchStatus', ''))) = 'sent'
        then 'sent'
      else 'pending'
    end,
    nullif(source.payload->>'emailDispatchLeaseId', ''),
    migration.try_timestamptz(source.payload->>'emailDispatchLeaseExpiresAt'),
    nullif(source.payload->>(case when recipient.kind = 'customer'
      then 'emailDispatchClientProviderId' else 'emailDispatchOwnerProviderId' end), ''),
    greatest(0, coalesce(migration.try_numeric(source.payload->>'emailDispatchAttemptCount')::integer, 0)),
    migration.try_timestamptz(source.payload->>'emailDispatchNextAttemptAt'),
    migration.try_timestamptz(source.payload->>(case when recipient.kind = 'customer'
      then 'emailDispatchClientSentAt' else 'emailDispatchOwnerSentAt' end)),
    case
      when nullif(source.payload->>(case when recipient.kind = 'customer'
        then 'emailDispatchClientSentAt' else 'emailDispatchOwnerSentAt' end), '') is not null
        or lower(btrim(coalesce(source.payload->>'emailDispatchStatus', ''))) = 'sent' then null
      when lower(btrim(coalesce(source.payload->>'emailDispatchStatus', ''))) = 'delivery_unknown'
        then coalesce(nullif(source.payload->>'emailDispatchLastError', ''), 'email_delivery_unknown')
      when commerce.booking_confirmation_is_inactive(booking.id) then 'booking_inactive'
      when lower(btrim(coalesce(source.payload->>'emailDispatchLastError', ''))) = 'booking_inactive' then null
      else nullif(source.payload->>'emailDispatchLastError', '')
    end,
    jsonb_build_object('booking_id', source.legacy_sanity_id),
    source.legacy_sanity_id || ':' || recipient.kind || ':booking_confirmation',
    source.source_revision,
    source.source_hash,
    source.backend_owner,
    'booking_confirmation',
    source.cutover_generation,
    coalesce(source.source_created_at, now()),
    now()
  from migration.source_documents source
  join commerce.bookings booking on booking.legacy_sanity_id = source.legacy_sanity_id
  cross join (values ('customer'), ('owner')) recipient(kind)
  left join commerce.booking_settings settings on settings.id = 'default'
  where source.document_type = 'booking'
    and not source.tombstoned
    and (p_document_ids is null or source.legacy_sanity_id = any(p_document_ids))
  on conflict (idempotency_key) do update
  set
    booking_id = excluded.booking_id,
    recipient_email_hash = excluded.recipient_email_hash,
    status = case
      when commerce.email_dispatches.status = 'sent' then 'sent'
      when commerce.email_dispatches.status = 'historical_unknown'
        and excluded.status <> 'sent' then 'historical_unknown'
      when commerce.email_dispatches.status = 'failed'
        and commerce.email_dispatches.last_error_code = 'booking_inactive'
        and excluded.status not in ('sent', 'historical_unknown')
        and not commerce.booking_confirmation_is_inactive(excluded.booking_id) then 'pending'
      else excluded.status
    end,
    lease_id = excluded.lease_id,
    lease_expires_at = excluded.lease_expires_at,
    provider_message_id = coalesce(excluded.provider_message_id, commerce.email_dispatches.provider_message_id),
    attempt_count = greatest(commerce.email_dispatches.attempt_count, excluded.attempt_count),
    next_attempt_at = excluded.next_attempt_at,
    sent_at = coalesce(commerce.email_dispatches.sent_at, excluded.sent_at),
    last_error_code = case
      when commerce.email_dispatches.status = 'sent' or excluded.status = 'sent' then null
      when commerce.email_dispatches.status = 'historical_unknown' then commerce.email_dispatches.last_error_code
      when not commerce.booking_confirmation_is_inactive(excluded.booking_id)
        and commerce.email_dispatches.last_error_code = 'booking_inactive' then null
      else excluded.last_error_code
    end,
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    backend_owner = excluded.backend_owner,
    cutover_generation = excluded.cutover_generation,
    updated_at = now();
  get diagnostics v_emails = row_count;
  insert into commerce.email_dispatches (
    id, booking_id, recipient_type, recipient_email_hash, idempotency_key,
    status, lease_id, lease_expires_at, provider_message_id, attempt_count,
    next_attempt_at, sent_at, last_error_code, payload, legacy_sanity_id,
    source_revision, source_hash, backend_owner, dispatch_kind,
    cutover_generation, created_at, updated_at
  )
  select
    migration.document_uuid(
      'email_dispatch', source.legacy_sanity_id || ':' || recipient.kind || ':reschedule'
    ),
    booking.id,
    recipient.kind,
    encode(extensions.digest(lower(coalesce(
      case when recipient.kind = 'customer'
        then coalesce(source.payload->>'email', source.payload->>'payerEmail')
        else coalesce(settings.payload->>'ownerEmail', '') end,
      ''
    )), 'sha256'), 'hex'),
    'booking-' || source.legacy_sanity_id || '-reschedule-' ||
      case when recipient.kind = 'customer' then 'client' else 'owner' end,
    case
      when nullif(source.payload->>(case when recipient.kind = 'customer'
        then 'recoveryClientNotifiedAt' else 'recoveryOwnerNotifiedAt' end), '') is not null
        then 'sent'
      when lower(coalesce(source.payload->>'recoveryNotificationStatus', '')) = 'delivery_unknown'
        then 'historical_unknown'
      when lower(coalesce(source.payload->>'recoveryNotificationStatus', '')) = 'partial'
        then 'retry'
      else 'pending'
    end,
    nullif(source.payload->>'recoveryNotificationLeaseId', ''),
    migration.try_timestamptz(source.payload->>'recoveryNotificationLeaseExpiresAt'),
    nullif(source.payload->>(case when recipient.kind = 'customer'
      then 'recoveryClientProviderId' else 'recoveryOwnerProviderId' end), ''),
    greatest(0, coalesce(
      migration.try_numeric(source.payload->>'recoveryNotificationAttemptCount')::integer,
      0
    )),
    migration.try_timestamptz(source.payload->>'recoveryNotificationNextAttemptAt'),
    migration.try_timestamptz(source.payload->>(case when recipient.kind = 'customer'
      then 'recoveryClientNotifiedAt' else 'recoveryOwnerNotifiedAt' end)),
    nullif(source.payload->>'recoveryNotificationLastError', ''),
    jsonb_build_object('booking_id', source.legacy_sanity_id, 'requires_reschedule', true),
    source.legacy_sanity_id || ':' || recipient.kind || ':reschedule',
    source.source_revision,
    source.source_hash,
    source.backend_owner,
    'reschedule',
    source.cutover_generation,
    coalesce(source.source_created_at, now()),
    now()
  from migration.source_documents source
  join commerce.bookings booking on booking.legacy_sanity_id = source.legacy_sanity_id
  cross join (values ('customer'), ('owner')) recipient(kind)
  left join commerce.booking_settings settings on settings.id = 'default'
  where source.document_type = 'booking'
    and not source.tombstoned
    and coalesce(migration.try_boolean(source.payload->>'requiresReschedule'), false)
    and (p_document_ids is null or source.legacy_sanity_id = any(p_document_ids))
  on conflict (idempotency_key) do update
  set
    booking_id = excluded.booking_id,
    recipient_email_hash = excluded.recipient_email_hash,
    status = case
      when commerce.email_dispatches.status = 'historical_unknown'
        and excluded.status <> 'sent' then 'historical_unknown'
      else excluded.status
    end,
    lease_id = excluded.lease_id,
    lease_expires_at = excluded.lease_expires_at,
    provider_message_id = coalesce(
      excluded.provider_message_id,
      commerce.email_dispatches.provider_message_id
    ),
    attempt_count = greatest(commerce.email_dispatches.attempt_count, excluded.attempt_count),
    next_attempt_at = excluded.next_attempt_at,
    sent_at = coalesce(commerce.email_dispatches.sent_at, excluded.sent_at),
    last_error_code = excluded.last_error_code,
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    backend_owner = excluded.backend_owner,
    cutover_generation = excluded.cutover_generation,
    updated_at = now();
  get diagnostics v_changed = row_count;
  v_emails := v_emails + v_changed;
  insert into commerce.referral_ledger (
    id, creator_user_id, entry_type, amount_subunits, currency,
    idempotency_key, legacy_sanity_id, payload, occurred_at,
    source_revision, source_hash, backend_owner, cutover_generation, created_at
  )
  select
    migration.document_uuid('referral_ledger', source.legacy_sanity_id),
    profile.user_id,
    case when source.document_type = 'creatorPayout' then 'payout' else 'adjustment' end,
    migration.money_subunits_exact(
      case when source.document_type = 'creatorPayout'
        then source.payload->'amount' else source.payload->'totalOwed' end
    ),
    'USD',
    source.legacy_sanity_id,
    source.legacy_sanity_id,
    source.payload,
    coalesce(
      migration.try_timestamptz(source.payload->>'paidAt'),
      source.source_created_at,
      source.source_updated_at,
      now()
    ),
    source.source_revision,
    source.source_hash,
    source.backend_owner,
    source.cutover_generation,
    coalesce(source.source_created_at, now())
  from migration.source_documents source
  left join public.profiles profile
    on profile.legacy_sanity_id = source.payload#>>'{creator,_ref}'
  where source.document_type in ('owedReferral', 'creatorPayout')
    and not source.tombstoned
    and (p_document_ids is null or source.legacy_sanity_id = any(p_document_ids))
  on conflict (idempotency_key) do update
  set
    creator_user_id = excluded.creator_user_id,
    entry_type = excluded.entry_type,
    amount_subunits = excluded.amount_subunits,
    payload = excluded.payload,
    occurred_at = excluded.occurred_at,
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    backend_owner = excluded.backend_owner,
    cutover_generation = excluded.cutover_generation;
  get diagnostics v_referrals = row_count;
  insert into commerce.refunds (
    id, payment_record_id, booking_id, provider, provider_refund_id,
    event_type, status, amount_subunits, currency, full_refund,
    accounting_reversed, slot_released, payload, legacy_sanity_id,
    occurred_at, source_revision, source_hash, backend_owner,
    cutover_generation, created_at, updated_at
  )
  select
    migration.document_uuid(
      'refund', source.legacy_sanity_id || ':' || coalesce(
        nullif(refund.payload->>'providerRefundId', ''), refund.payload->>'_key'
      )
    ),
    payment.id,
    payment.booking_id,
    payment.provider,
    coalesce(nullif(refund.payload->>'providerRefundId', ''), refund.payload->>'_key'),
    coalesce(nullif(refund.payload->>'eventType', ''), 'unknown'),
    case
      when coalesce(migration.try_boolean(refund.payload->>'reversed'), false) then 'reversed'
      when lower(coalesce(refund.payload->>'status', 'pending')) = 'processed' then 'completed'
      when lower(coalesce(refund.payload->>'status', 'pending')) = 'failed' then 'failed'
      else 'pending'
    end,
    case
      when coalesce(migration.try_numeric(refund.payload->>'amountInSubunits'), 0) > 0
        then migration.try_numeric(refund.payload->>'amountInSubunits')::bigint
      else round(
        migration.money_subunits_exact(refund.payload->'amount')::numeric *
        migration.money_subunits('1', migration.resolve_currency(jsonb_build_array(
          refund.payload->'currency', to_jsonb(payment.currency)
        ))) / 100
      )::bigint
    end,
    migration.resolve_currency(jsonb_build_array(refund.payload->'currency', to_jsonb(payment.currency))),
    lower(coalesce(source.payload->>'refundState', '')) = 'full'
      or coalesce(migration.try_boolean(refund.payload->>'reversed'), false),
    coalesce(migration.try_boolean(source.payload#>>'{refundBookingSync,referralReversed}'), false),
    coalesce(migration.try_boolean(source.payload#>>'{refundBookingSync,reopenedSlot}'), false),
    refund.payload,
    source.legacy_sanity_id || ':' || coalesce(
      nullif(refund.payload->>'providerRefundId', ''), refund.payload->>'_key'
    ),
    coalesce(
      migration.try_timestamptz(refund.payload->>'updatedAt'),
      source.source_updated_at,
      now()
    ),
    source.source_revision,
    source.source_hash,
    source.backend_owner,
    source.cutover_generation,
    coalesce(source.source_created_at, now()),
    now()
  from migration.source_documents source
  join commerce.payment_records payment
    on payment.legacy_sanity_id = source.legacy_sanity_id
  cross join lateral jsonb_array_elements(
    case when jsonb_typeof(source.payload->'refunds') = 'array'
      then source.payload->'refunds' else '[]'::jsonb end
  ) refund(payload)
  where source.document_type = 'paymentRecord'
    and not source.tombstoned
    and coalesce(nullif(refund.payload->>'providerRefundId', ''), refund.payload->>'_key') is not null
    and (p_document_ids is null or source.legacy_sanity_id = any(p_document_ids))
  on conflict (provider, provider_refund_id) do update
  set
    booking_id = excluded.booking_id,
    event_type = excluded.event_type,
    status = excluded.status,
    amount_subunits = excluded.amount_subunits,
    currency = excluded.currency,
    full_refund = excluded.full_refund,
    accounting_reversed = excluded.accounting_reversed,
    slot_released = excluded.slot_released,
    payload = excluded.payload,
    occurred_at = excluded.occurred_at,
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    backend_owner = excluded.backend_owner,
    cutover_generation = excluded.cutover_generation,
    updated_at = now();
  get diagnostics v_refunds = row_count;
  update migration.source_documents
  set operational_imported = true
  where document_type in ('owedReferral', 'creatorPayout')
    and not tombstoned
    and (p_document_ids is null or legacy_sanity_id = any(p_document_ids));
  return jsonb_build_object(
    'email_dispatches', v_emails,
    'referral_ledger', v_referrals,
    'refunds', v_refunds
  );
end;
$$;
CREATE FUNCTION migration.project_commerce_recovery_fields(p_document_ids text[] DEFAULT NULL::text[]) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_updated integer := 0;
begin
  update commerce.payment_records payment
  set
    refund_requires_booking_sync = coalesce(
      migration.try_boolean(source.payload->>'refundRequiresBookingSync'), false
    ),
    resource_release_pending = coalesce(
      migration.try_boolean(source.payload->>'resourceReleasePending'), false
    ),
    late_capture_watch_until = migration.try_timestamptz(
      source.payload->>'lateCaptureWatchUntil'
    ),
    duplicate_payment_record = coalesce(
      migration.try_boolean(source.payload->>'duplicatePaymentRecord'), false
    ),
    canonical_payment_record_id = canonical.id
  from migration.source_documents source
  left join commerce.payment_records canonical
    on canonical.legacy_sanity_id =
      nullif(source.payload->>'canonicalPaymentRecordId', '')
  where source.document_type = 'paymentRecord'
    and not source.tombstoned
    and payment.legacy_sanity_id = source.legacy_sanity_id
    and (p_document_ids is null or source.legacy_sanity_id = any(p_document_ids));
  get diagnostics v_updated = row_count;
  return v_updated;
end;
$$;
CREATE FUNCTION migration.project_referral_source_change() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if new.document_type = 'referral' then
    perform public.roo_project_referral_account_shadow(array[new.legacy_sanity_id]);
  end if;
  return new;
end;
$$;
CREATE FUNCTION migration.reconcile_slot_claims_for_times(p_start_times timestamp with time zone[]) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_start_time timestamptz;
  v_booking_count integer;
  v_hold_count integer;
  v_booking_slot commerce.booking_slots%rowtype;
  v_hold commerce.slot_holds%rowtype;
begin
  for v_start_time in
    select distinct start_time
    from unnest(coalesce(p_start_times, '{}'::timestamptz[])) start_time
    where start_time is not null
    order by start_time
  loop
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('commerce-slot:' || v_start_time::text, 0)
    );
    select count(*)::integer into v_booking_count
    from commerce.booking_slots slot
    where slot.start_time_utc = v_start_time
      and slot.status = 'active';
    select count(*)::integer into v_hold_count
    from commerce.slot_holds hold
    where hold.start_time_utc = v_start_time
      and (hold.phase = 'payment' or (hold.phase = 'active'
      and hold.expires_at > pg_catalog.clock_timestamp()));
    if v_booking_count + v_hold_count > 1 then
      raise exception 'commerce slot % has conflicting active owners', v_start_time
        using errcode = '23505', constraint = 'slot_claims_pkey';
    end if;
    delete from commerce.slot_claims claim
    where claim.start_time_utc = v_start_time;
    if v_booking_count = 1 then
      select * into strict v_booking_slot
      from commerce.booking_slots slot
      where slot.start_time_utc = v_start_time
        and slot.status = 'active';
      insert into commerce.slot_claims (
        start_time_utc,
        claim_type,
        booking_id,
        claimed_at,
        legacy_sanity_id,
        source_revision,
        source_hash,
        backend_owner
      ) values (
        v_start_time,
        'booking',
        v_booking_slot.booking_id,
        v_booking_slot.locked_at,
        v_booking_slot.legacy_sanity_id,
        v_booking_slot.source_revision,
        v_booking_slot.source_hash,
        v_booking_slot.backend_owner
      );
    elsif v_hold_count = 1 then
      select * into strict v_hold
      from commerce.slot_holds hold
      where hold.start_time_utc = v_start_time
        and (hold.phase = 'payment' or (hold.phase = 'active'
        and hold.expires_at > pg_catalog.clock_timestamp()));
      insert into commerce.slot_claims (
        start_time_utc,
        claim_type,
        hold_id,
        expires_at,
        claimed_at,
        legacy_sanity_id,
        source_revision,
        source_hash,
        backend_owner
      ) values (
        v_start_time,
        'hold',
        v_hold.id,
        v_hold.expires_at,
        coalesce(v_hold.source_created_at, pg_catalog.clock_timestamp()),
        v_hold.legacy_sanity_id,
        v_hold.source_revision,
        v_hold.source_hash,
        v_hold.backend_owner
      );
    end if;
  end loop;
end;
$$;
CREATE FUNCTION migration.record_booking_paid_event() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
  begin
    insert into ops.booking_paid_events (
      event_id,
      booking_id,
      payment_record_ref,
      provider,
      value,
      currency,
      package_title,
      attribution
    )
    select
      migration.booking_paid_event_id(fields.payment_record_ref),
      new.id,
      fields.payment_record_ref,
      fields.provider,
      fields.value,
      new.currency,
      left(new.package_title, 120),
      fields.attribution
    from migration.booking_paid_event_fields(new.booking_payload) fields
    on conflict do nothing;
    return null;
  end;
  $$;
CREATE FUNCTION migration.referral_accounting_patch(p_payload jsonb) RETURNS jsonb
    LANGUAGE sql IMMUTABLE STRICT
    SET search_path TO ''
    AS $$
  select coalesce(jsonb_object_agg(field.key, field.value), '{}'::jsonb)
  from jsonb_each(p_payload) field
  where field.key = any(array[
    'successfulReferrals',
    'isFirstTime',
    'xocPayments',
    'vertexPayments',
    'earnedXoc',
    'earnedVertex',
    'earnedTotal',
    'paidXoc',
    'paidVertex',
    'paidTotal',
    'owedXoc',
    'owedVertex',
    'owedTotal',
    'notes'
  ]::text[]);
$$;
CREATE FUNCTION migration.referral_commerce_patch(p_payload jsonb) RETURNS jsonb
    LANGUAGE sql IMMUTABLE STRICT
    SET search_path TO ''
    AS $$
  select coalesce(jsonb_object_agg(field.key, field.value), '{}'::jsonb)
  from jsonb_each(p_payload) field
  where field.key = any(array[
    'successfulReferrals',
    'currentCommissionPercent',
    'currentDiscountPercent',
    'maxCommissionPercent',
    'bypassUnlock',
    'isFirstTime',
    'xocPayments',
    'vertexPayments',
    'earnedXoc',
    'earnedVertex',
    'earnedTotal',
    'paidXoc',
    'paidVertex',
    'paidTotal',
    'owedXoc',
    'owedVertex',
    'owedTotal',
    'notes'
  ]::text[]);
$$;
CREATE FUNCTION migration.reject_creator_terms_audit_mutation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  raise exception 'creator terms audit rows are immutable' using errcode = '55000';
end;
$$;
CREATE FUNCTION migration.release_credential_mirror_wait(p_operation_key text DEFAULT NULL::text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity',0));
 update accounts.credential_operations operation set status='auth_applied',source_recovery_blocked=false,source_recovery_blocked_at=null,next_retry_at=null,attempt_count=0,consecutive_error_count=0,last_error_class=null,last_error=null,last_error_code=null
 where operation.operation_key in (
 select candidate.operation_key from accounts.credential_operations candidate join accounts.principals principal on principal.id=candidate.principal_id where principal.status='active' and (p_operation_key is null or candidate.operation_key=p_operation_key) and candidate.status in ('auth_applied','failed') and candidate.source_backend in ('sanity','supabase') and candidate.last_error_code in ('CREDENTIAL_MIRROR_PENDING','CREDENTIAL_MIRROR_DEAD_LETTER') and candidate.sessions_revoked_at is not null and candidate.source_applied_at is not null and candidate.source_applied_revision is not null and exists(select 1 from auth.users u join accounts.principal_auth_users identity_link on identity_link.user_id=u.id where u.id=candidate.user_id and identity_link.principal_id=candidate.principal_id)
 and exists(select 1 from migration.source_documents source where source.legacy_sanity_id=candidate.source_document_id and not source.tombstoned and source.document_type='referral' and jsonb_typeof(candidate.source_mutation->'set')='object' and source.payload @> (candidate.source_mutation->'set') and jsonb_typeof(candidate.source_mutation->'unset')='array' and not exists(select 1 from jsonb_array_elements_text(candidate.source_mutation->'unset') key where source.payload ? key))
 order by candidate.created_at for update of principal skip locked limit 25
 );
end;
$$;
CREATE FUNCTION migration.require_asset_record() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if exists (
    select 1
    from cms.assets asset
    where asset.id = new.id
      and asset.migration_status = 'verified'
      and not exists (
        select 1
        from migration.source_documents document
        where document.legacy_sanity_id = asset.legacy_sanity_asset_id
          and document.document_type = case
            when asset.legacy_sanity_asset_id like 'image-%' then 'sanity.imageAsset'
            when asset.legacy_sanity_asset_id like 'file-%' then 'sanity.fileAsset'
          end
          and not document.tombstoned
      )
  ) then
    raise exception 'CMS_ASSET_RECORD_MISSING'
      using errcode = '23503';
  end if;
  return null;
end;
$$;
CREATE FUNCTION migration.require_commerce_lock_for_payment_hold_document() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_key bigint := pg_catalog.hashtextextended('cms-reference-integrity', 0);
  v_was_payment_hold boolean := false;
  v_previous_expiry text;
begin
  if tg_op = 'UPDATE'
    and (to_jsonb(old) - 'operational_imported') = (to_jsonb(new) - 'operational_imported') then
    return new;
  end if;
  if not exists (
    select 1 from pg_catalog.pg_locks held
    where held.pid = pg_catalog.pg_backend_pid()
      and held.locktype = 'advisory'
      and held.mode = 'ExclusiveLock'
      and held.granted
      and held.classid::bigint = ((v_key >> 32) & 4294967295)
      and held.objid::bigint = (v_key & 4294967295)
      and held.objsubid = 1
  ) then
    raise exception 'payment hold document requires the cms-reference-integrity commerce lock'
      using errcode = '23514';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  if tg_op = 'UPDATE' then
    v_was_payment_hold := migration.is_payment_hold_document(old.document_type, old.tombstoned, old.payload);
    v_previous_expiry := old.payload->>'expiresAt';
  else
    select migration.is_payment_hold_document(source.document_type, source.tombstoned, source.payload),
      source.payload->>'expiresAt'
    into v_was_payment_hold, v_previous_expiry
    from migration.source_documents source
    where source.legacy_sanity_id = new.legacy_sanity_id;
    v_was_payment_hold := coalesce(v_was_payment_hold, false);
  end if;
  if migration.is_payment_hold_document(new.document_type, new.tombstoned, new.payload)
    and (not v_was_payment_hold or v_previous_expiry is distinct from new.payload->>'expiresAt')
    and (migration.try_timestamptz(new.payload->>'expiresAt') >= pg_catalog.clock_timestamp() + interval '10 minutes') is not true then
    raise exception 'payment hold must start with a fresh expiry at least 10 minutes ahead'
      using errcode = '23514';
  end if;
  return new;
end;
$$;
CREATE FUNCTION migration.require_payment_hold_claim() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_claim commerce.slot_claims%rowtype;
begin
  if new.phase <> 'payment' then
    return new;
  end if;
  select * into v_claim
  from commerce.slot_claims claim
  where claim.start_time_utc = new.start_time_utc
  for update;
  if not found
     or v_claim.claim_type <> 'hold'
     or v_claim.hold_id is distinct from new.id then
    raise exception 'payment start requires an owned slot claim'
      using errcode = '23505', constraint = 'slot_claims_pkey';
  end if;
  return new;
end;
$$;
CREATE FUNCTION migration.resolve_currency(p_values jsonb) RETURNS text
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO ''
    AS $_$
    declare
      value jsonb;
      code text;
      resolved text;
    begin
      for value in select jsonb_array_elements(p_values) loop
        if value is null or value = 'null'::jsonb then continue; end if;
        if jsonb_typeof(value) <> 'string' then
          raise exception using errcode = '22023', message = 'payment_currency_invalid';
        end if;
        code := upper(btrim(value #>> '{}'));
        if code = '' then continue; end if;
        if code !~ '^[A-Z]{3}$' then
          raise exception using errcode = '22023', message = 'payment_currency_invalid';
        end if;
        if resolved is not null and resolved <> code then
          raise exception using errcode = '22023', message = 'payment_currency_mismatch';
        end if;
        resolved := code;
      end loop;
      return coalesce(resolved, 'USD');
    end;
    $_$;
CREATE FUNCTION migration.restore_commerce_owners(p_document_ids text[] DEFAULT NULL::text[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  update commerce.bookings target
  set
    backend_owner = source.backend_owner,
    source_backend = source.backend_owner,
    cutover_generation = source.cutover_generation
  from migration.source_documents source
  where source.document_type = 'booking'
    and target.legacy_sanity_id = source.legacy_sanity_id
    and (p_document_ids is null or source.legacy_sanity_id = any(p_document_ids));
  update commerce.slot_holds target
  set
    backend_owner = source.backend_owner,
    source_backend = source.backend_owner,
    cutover_generation = source.cutover_generation
  from migration.source_documents source
  where source.document_type = 'slotHold'
    and target.legacy_sanity_id = source.legacy_sanity_id
    and (p_document_ids is null or source.legacy_sanity_id = any(p_document_ids));
  update commerce.booking_slots target
  set
    backend_owner = source.backend_owner,
    source_backend = source.backend_owner,
    cutover_generation = source.cutover_generation
  from migration.source_documents source
  where source.document_type = 'bookingSlot'
    and target.legacy_sanity_id = source.legacy_sanity_id
    and (p_document_ids is null or source.legacy_sanity_id = any(p_document_ids));
  update commerce.payment_records target
  set
    backend_owner = source.backend_owner,
    source_backend = source.backend_owner,
    cutover_generation = source.cutover_generation
  from migration.source_documents source
  where source.document_type = 'paymentRecord'
    and target.legacy_sanity_id = source.legacy_sanity_id
    and (p_document_ids is null or source.legacy_sanity_id = any(p_document_ids));
  update commerce.coupons target
  set
    backend_owner = source.backend_owner,
    source_backend = source.backend_owner,
    cutover_generation = source.cutover_generation
  from migration.source_documents source
  where source.document_type = 'coupon'
    and target.legacy_sanity_id = source.legacy_sanity_id
    and (p_document_ids is null or source.legacy_sanity_id = any(p_document_ids));
  update commerce.coupon_redemptions target
  set
    backend_owner = source.backend_owner,
    cutover_generation = source.cutover_generation
  from migration.source_documents source
  where source.document_type = 'couponRedemption'
    and target.legacy_sanity_id = source.legacy_sanity_id
    and (p_document_ids is null or source.legacy_sanity_id = any(p_document_ids));
  update commerce.recovery_cases target
  set
    backend_owner = source.backend_owner,
    cutover_generation = source.cutover_generation
  from migration.source_documents source
  where source.document_type in ('paymentRecoveryCase', 'bookingRecoveryCase')
    and target.legacy_sanity_id = source.legacy_sanity_id
    and (p_document_ids is null or source.legacy_sanity_id = any(p_document_ids));
  update commerce.payment_start_claims target
  set backend_owner = source.backend_owner
  from migration.source_documents source
  where source.document_type = 'paymentStartClaim'
    and target.legacy_sanity_id = source.legacy_sanity_id
    and (p_document_ids is null or source.legacy_sanity_id = any(p_document_ids));
  update commerce.payment_proof_claims target
  set backend_owner = source.backend_owner
  from migration.source_documents source
  where source.document_type = 'paymentProofClaim'
    and target.legacy_sanity_id = source.legacy_sanity_id
    and (p_document_ids is null or source.legacy_sanity_id = any(p_document_ids));
  update commerce.payment_upgrade_locks target
  set backend_owner = source.backend_owner
  from migration.source_documents source
  where source.document_type = 'paymentUpgradeLock'
    and target.legacy_sanity_id = source.legacy_sanity_id
    and (p_document_ids is null or source.legacy_sanity_id = any(p_document_ids));
  update commerce.webhook_receipts target
  set backend_owner = source.backend_owner
  from migration.source_documents source
  where source.document_type = 'paymentWebhookReceipt'
    and target.legacy_sanity_id = source.legacy_sanity_id
    and (p_document_ids is null or source.legacy_sanity_id = any(p_document_ids));
end;
$$;
CREATE FUNCTION migration.roo_apply_commerce_document_mutations_unbounded(p_command_id text, p_mutations jsonb, p_cutover_generation integer DEFAULT 0) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_command_id text := btrim(coalesce(p_command_id, ''));
  v_request_hash text;
  v_legacy_request_hash text;
  v_existing migration.commerce_commands%rowtype;
  v_mutation jsonb;
  v_operation text;
  v_id text;
  v_expected_revision text;
  v_current migration.source_documents%rowtype;
  v_payload jsonb;
  v_type text;
  v_revision text;
  v_hash text;
  v_now timestamptz;
  v_results jsonb := '[]'::jsonb;
  v_changed_ids text[] := '{}';
  v_deleted_ids text[] := '{}';
  v_documents jsonb;
  v_canonical_hash text;
  v_event_key text;
  v_result jsonb;
  v_starts_new_commerce boolean := false;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0));
  if v_command_id !~ '^[A-Za-z0-9._:-]{8,160}$' then
    raise exception 'invalid commerce command id' using errcode = '22023';
  end if;
  if jsonb_typeof(p_mutations) <> 'array' or jsonb_array_length(p_mutations) < 1 then
    raise exception 'p_mutations must be a nonempty JSON array' using errcode = '22023';
  end if;
  if coalesce(p_cutover_generation, 0) < 0 then
    raise exception 'invalid cutover generation' using errcode = '22023';
  end if;
  v_legacy_request_hash := encode(
    extensions.digest(
      (p_mutations || jsonb_build_object('generation', p_cutover_generation))::text,
      'sha256'
    ),
    'hex'
  );
  v_request_hash := migration.commerce_command_hash(
    'document_mutation',
    p_mutations,
    p_cutover_generation
  );
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_command_id, 0)
  );
  select * into v_existing
  from migration.commerce_commands
  where command_id = v_command_id
  for update;
  if found then
    if v_existing.request_hash not in (v_request_hash, v_legacy_request_hash) then
      raise exception 'commerce command id was reused with different input'
        using errcode = '23505';
    end if;
    return v_existing.result;
  end if;
  select exists (
    select 1
    from jsonb_array_elements(p_mutations) item(value)
    where item.value->>'operation' in ('create', 'create_if_missing')
      and item.value->'document'->>'_type' in (
        'slotHold', 'paymentStartClaim', 'paymentUpgradeLock'
      )
  ) into v_starts_new_commerce;
  if v_starts_new_commerce then
    perform migration.assert_commerce_start_fence(p_cutover_generation);
  else
    perform migration.assert_commerce_write_fence(p_cutover_generation);
  end if;
  for v_mutation in
    select value
    from jsonb_array_elements(p_mutations)
    order by coalesce(value->>'id', value->'document'->>'_id')
  loop
    v_operation := v_mutation->>'operation';
    v_id := coalesce(v_mutation->>'id', v_mutation->'document'->>'_id');
    v_type := nullif(btrim(coalesce(v_mutation->'document'->>'_type', '')), '');
    v_expected_revision := nullif(v_mutation->>'expected_revision', '');
    if v_operation is null or v_operation not in ('create', 'create_if_missing', 'replace', 'delete') then
      raise exception 'unsupported document mutation operation' using errcode = '22023';
    end if;
    if nullif(btrim(coalesce(v_id, '')), '') is null then
      raise exception 'document mutation is missing id' using errcode = '22023';
    end if;
    if v_operation <> 'delete' and (
      v_type is null or not (v_type = any(array[
        'booking', 'slotHold', 'bookingSlot',
        'paymentRecord', 'paymentStartClaim', 'paymentUpgradeLock',
        'paymentProofClaim', 'paymentWebhookReceipt', 'paymentRecoveryCase',
        'bookingRecoveryCase', 'coupon', 'couponRedemption', 'referral',
        'owedReferral', 'creatorPayout'
      ]::text[]))
    ) then
      raise exception 'document type is outside the commerce domain: %', coalesce(v_type, '')
        using errcode = '22023';
    end if;
    if v_type = 'referral' and v_operation <> 'replace' then
      raise exception 'referral commerce mutations must patch an existing record'
        using errcode = '22023';
    end if;
    select * into v_current
    from migration.source_documents
    where legacy_sanity_id = v_id
    for update;
    if v_operation = 'create' and found and not v_current.tombstoned then
      raise exception 'document already exists: %', v_id using errcode = '23505';
    end if;
    if v_operation = 'create_if_missing' and found and not v_current.tombstoned then
      v_results := v_results || jsonb_build_array(v_current.payload);
      continue;
    end if;
    if v_operation in ('replace', 'delete') and (not found or v_current.tombstoned) then
      raise exception 'document not found: %', v_id using errcode = 'P0002';
    end if;
    if v_operation = 'delete' and found and not (
      v_current.document_type = any(array[
        'booking', 'slotHold', 'bookingSlot',
        'paymentRecord', 'paymentStartClaim', 'paymentUpgradeLock',
        'paymentProofClaim', 'paymentWebhookReceipt', 'paymentRecoveryCase',
        'bookingRecoveryCase', 'coupon', 'couponRedemption',
        'owedReferral', 'creatorPayout'
      ]::text[])
    ) then
      raise exception 'document type is outside the commerce domain: %', v_current.document_type
        using errcode = '22023';
    end if;
    if v_operation = 'replace' and v_current.document_type is distinct from v_type then
      raise exception 'document type cannot change during replacement'
        using errcode = '22023';
    end if;
    if v_expected_revision is not null
      and found and not v_current.tombstoned
      and v_current.source_revision is distinct from v_expected_revision then
      raise exception 'document revision conflict: %', v_id using errcode = 'PT409';
    end if;
    if v_operation = 'delete' then
      update migration.source_documents
      set
        tombstoned = true,
        tombstoned_at = now(),
        last_seen_at = now(),
        backend_owner = 'supabase',
        cutover_generation = p_cutover_generation
      where legacy_sanity_id = v_id;
      delete from cms.documents where legacy_sanity_id = v_id;
      v_deleted_ids := array_append(v_deleted_ids, v_id);
      v_changed_ids := array_append(v_changed_ids, v_id);
      v_results := v_results || jsonb_build_array(jsonb_build_object('_id', v_id, 'deleted', true));
      continue;
    end if;
    v_payload := v_mutation->'document';
    if v_payload is null or nullif(btrim(coalesce(v_type, '')), '') is null then
      raise exception 'document mutation is missing document type' using errcode = '22023';
    end if;
    if v_type = 'referral' then
      v_payload := v_current.payload
        || migration.referral_commerce_patch(v_payload);
    end if;
    if v_type = 'booking' then
      v_payload := commerce.normalize_booking_confirmation_source(v_current.payload, v_payload);
    end if;
    v_now := clock_timestamp();
    v_revision := replace(gen_random_uuid()::text, '-', '');
    v_payload := v_payload || jsonb_build_object(
      '_id', v_id,
      '_type', v_type,
      '_rev', v_revision,
      '_updatedAt', v_now,
      'backendOwner', 'supabase',
      'cutoverGeneration', p_cutover_generation
    );
    if not (v_payload ? '_createdAt') then
      v_payload := v_payload || jsonb_build_object(
        '_createdAt', coalesce(v_current.payload->'_createdAt', to_jsonb(v_now))
      );
    end if;
    v_hash := encode(extensions.digest(v_payload::text, 'sha256'), 'hex');
    insert into migration.source_documents (
      legacy_sanity_id, document_type, source_revision, source_hash, payload,
      source_created_at, source_updated_at, first_seen_at, last_seen_at,
      operational_imported, cms_imported, tombstoned, tombstoned_at,
      backend_owner, cutover_generation
    ) values (
      v_id, v_type, v_revision, v_hash, v_payload,
      nullif(v_payload->>'_createdAt', '')::timestamptz, v_now, now(), now(),
      false, false, false, null, 'supabase', p_cutover_generation
    )
    on conflict (legacy_sanity_id) do update set
      document_type = excluded.document_type,
      source_revision = excluded.source_revision,
      source_hash = excluded.source_hash,
      payload = excluded.payload,
      source_created_at = coalesce(migration.source_documents.source_created_at, excluded.source_created_at),
      source_updated_at = excluded.source_updated_at,
      last_seen_at = now(),
      tombstoned = false,
      tombstoned_at = null,
      backend_owner = 'supabase',
      cutover_generation = excluded.cutover_generation;
    perform cms.sync_document_from_source(v_payload, v_hash);
    v_changed_ids := array_append(v_changed_ids, v_id);
    v_results := v_results || jsonb_build_array(v_payload);
  end loop;
  select coalesce(array_agg(distinct changed_id order by changed_id), '{}'::text[])
  into v_changed_ids
  from unnest(v_changed_ids) changed_id;
  if cardinality(v_changed_ids) > 0 then
    perform migration.project_commerce_document_ids(v_changed_ids);
    perform migration.project_commerce_extensions(v_changed_ids);
    perform migration.restore_commerce_owners(v_changed_ids);
    perform migration.project_commerce_recovery_fields(v_changed_ids);
    perform migration.cleanup_commerce_document_ids(v_changed_ids);
  end if;
  select coalesce(jsonb_agg(source.payload order by source.legacy_sanity_id), '[]'::jsonb)
  into v_documents
  from migration.source_documents source
  where source.legacy_sanity_id = any(v_changed_ids) and not source.tombstoned;
  select coalesce(array_agg(distinct deleted_id order by deleted_id), '{}'::text[])
  into v_deleted_ids
  from unnest(v_deleted_ids) deleted_id
  where not exists (
    select 1 from migration.source_documents source
    where source.legacy_sanity_id = deleted_id and not source.tombstoned
  );
  select coalesce(array_agg(distinct changed_id order by changed_id), '{}'::text[])
  into v_changed_ids
  from unnest(v_changed_ids) changed_id;
  v_canonical_hash := encode(
    extensions.digest(
      jsonb_build_object(
        'documents', coalesce((
          select jsonb_agg(
            migration.canonical_business_document(item.value)
            order by item.value->>'_id'
          ) from jsonb_array_elements(v_documents) item(value)
        ), '[]'::jsonb),
        'deleted_ids', to_jsonb(v_deleted_ids),
        'generation', p_cutover_generation
      )::text,
      'sha256'
    ),
    'hex'
  );
  v_event_key := 'commerce-mirror:' || encode(
    extensions.digest(v_command_id || ':' || v_canonical_hash, 'sha256'),
    'hex'
  );
  v_result := jsonb_build_object(
    'results', v_results,
    'event_key', v_event_key,
    'command_id', v_command_id,
    'cutover_generation', p_cutover_generation
  );
  insert into migration.commerce_commands (
    command_id, request_hash, cutover_generation, operation, result, completed_at
  ) values (
    v_command_id, v_request_hash, p_cutover_generation,
    'document_mutation', v_result, now()
  );
  return v_result;
end;
$_$;
CREATE FUNCTION migration.shadow_filter_matches(p_payload jsonb, p_filter jsonb) RETURNS boolean
    LANGUAGE plpgsql STABLE
    SET search_path TO ''
    AS $_$
declare
  v_path text := btrim(coalesce(p_filter->>'path', ''));
  v_operator text := lower(btrim(coalesce(p_filter->>'op', 'eq')));
  v_actual jsonb;
  v_actual_type text;
  v_value jsonb := coalesce(p_filter->'value', 'null'::jsonb);
  v_value_type text;
  v_order integer;
begin
  if v_path !~ '^[A-Za-z_][A-Za-z0-9_.]*$' then
    return false;
  end if;
  v_actual := coalesce(p_payload #> string_to_array(v_path, '.'), 'null'::jsonb);
  v_actual_type := jsonb_typeof(v_actual);
  v_value_type := jsonb_typeof(v_value);
  if v_operator = 'eq' then
    return v_actual_type in ('null', 'string', 'number', 'boolean')
      and v_actual_type = v_value_type
      and v_actual = v_value;
  elsif v_operator = 'ieq' then
    if v_actual_type <> 'string' then
      return v_value_type = 'null';
    end if;
    return v_value_type = 'string'
      and lower((v_actual #>> '{}') collate "und-x-icu") = (v_value #>> '{}') collate "und-x-icu";
  elsif v_operator = 'in' then
    return v_value_type = 'array'
      and v_actual_type in ('null', 'string', 'number', 'boolean')
      and exists (
        select 1 from jsonb_array_elements(v_value) item
        where jsonb_typeof(item) = v_actual_type and item = v_actual
      );
  elsif v_operator in ('lt', 'lte', 'gt', 'gte') then
    if v_actual_type = 'number' and v_value_type = 'number' then
      v_order := sign((v_actual #>> '{}')::numeric - (v_value #>> '{}')::numeric)::integer;
    elsif v_actual_type = 'string' and v_value_type = 'string' then
      v_order := case
        when (v_actual #>> '{}') collate "C" < (v_value #>> '{}') collate "C" then -1
        when (v_actual #>> '{}') collate "C" > (v_value #>> '{}') collate "C" then 1
        else 0
      end;
    elsif v_actual_type = 'boolean' and v_value_type = 'boolean' then
      v_order := (v_actual #>> '{}')::boolean::integer - (v_value #>> '{}')::boolean::integer;
    else
      return false;
    end if;
    return case v_operator
      when 'lt' then v_order < 0
      when 'lte' then v_order <= 0
      when 'gt' then v_order > 0
      else v_order >= 0
    end;
  elsif v_operator = 'defined' then
    return v_actual_type <> 'null';
  end if;
  return false;
end;
$_$;
CREATE FUNCTION migration.skip_unchanged_commerce_projection() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
  begin
    if (to_jsonb(new) - array['updated_at', 'imported_at', 'sales_attribution']) =
       (to_jsonb(old) - array['updated_at', 'imported_at', 'sales_attribution']) then
      return null;
    end if;
    return new;
  end;
  $$;
CREATE FUNCTION migration.suppress_retired_sanity_outbox_insert() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$ begin return null; end; $$;
CREATE FUNCTION migration.sync_source_document_payload_revision() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if coalesce(new.source_revision, '') <> '' and coalesce(new.payload->>'_rev', '') is distinct from new.source_revision then
    new.payload := coalesce(new.payload, '{}'::jsonb) || jsonb_build_object('_rev', new.source_revision);
  end if;
  return new;
end;
$$;
CREATE FUNCTION migration.try_boolean(p_value text) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO ''
    AS $$
begin
  if p_value is null or btrim(p_value) = '' then
    return null;
  end if;
  if lower(btrim(p_value)) in ('true', 't', '1', 'yes', 'on') then
    return true;
  end if;
  if lower(btrim(p_value)) in ('false', 'f', '0', 'no', 'off') then
    return false;
  end if;
  return null;
end;
$$;
CREATE FUNCTION migration.try_numeric(p_value text) RETURNS numeric
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO ''
    AS $$
begin
  if p_value is null or btrim(p_value) = '' then
    return null;
  end if;
  return p_value::numeric;
exception when others then
  return null;
end;
$$;
CREATE FUNCTION migration.try_timestamptz(p_value text) RETURNS timestamp with time zone
    LANGUAGE plpgsql STABLE
    SET search_path TO ''
    AS $$
begin
  if p_value is null or btrim(p_value) = '' then
    return null;
  end if;
  return p_value::timestamptz;
exception when others then
  return null;
end;
$$;
CREATE FUNCTION ops.referral_email_failure_rows() RETURNS TABLE(email text, "orderId" text, "bookingId" uuid, "emailDispatchId" uuid, "emailType" text, "recipientType" text, "emailStatus" text, "emailFailureReason" text, "emailAttempts" integer, "providerMessageId" text, "recoveryCaseId" uuid, verdict text, "nextAttemptUTC" timestamp with time zone, "nextAttemptIST" text, "leaseExpiresUTC" timestamp with time zone, "leaseExpiresIST" text, "sentUTC" timestamp with time zone, "sentIST" text, "createdUTC" timestamp with time zone, "createdIST" text, "updatedUTC" timestamp with time zone, "updatedIST" text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select
    dispatch.recipient_email,
    dispatch.referral_id,
    null::uuid,
    dispatch.id,
    dispatch.dispatch_kind,
    'creator'::text,
    dispatch.status,
    coalesce(dispatch.last_error_code, 'no failure reason recorded'),
    dispatch.attempt_count,
    dispatch.provider_message_id,
    null::uuid,
    'referral dead letter'::text,
    dispatch.next_attempt_at,
    to_char(
      dispatch.next_attempt_at at time zone 'Asia/Kolkata',
      'DD Mon YYYY, HH12:MI AM'
    ) || ' IST',
    dispatch.lease_expires_at,
    case when dispatch.lease_expires_at is not null then to_char(
      dispatch.lease_expires_at at time zone 'Asia/Kolkata',
      'DD Mon YYYY, HH12:MI AM'
    ) || ' IST' end,
    dispatch.sent_at,
    case when dispatch.sent_at is not null then to_char(
      dispatch.sent_at at time zone 'Asia/Kolkata',
      'DD Mon YYYY, HH12:MI AM'
    ) || ' IST' end,
    dispatch.created_at,
    to_char(
      dispatch.created_at at time zone 'Asia/Kolkata',
      'DD Mon YYYY, HH12:MI AM'
    ) || ' IST',
    dispatch.updated_at,
    to_char(
      dispatch.updated_at at time zone 'Asia/Kolkata',
      'DD Mon YYYY, HH12:MI AM'
    ) || ' IST'
  from accounts.referral_email_dispatches dispatch
  where dispatch.status = 'dead_letter';
$$;
CREATE FUNCTION public.roo_account_by_user_id(p_user_id uuid) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select accounts.principal_account_json(mapping.principal_id, p_user_id)
  from accounts.principal_auth_users mapping
  where mapping.user_id = p_user_id;
$$;
CREATE FUNCTION public.roo_ack_booking_paid_events(p_event_ids text[]) RETURNS integer
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO ''
    AS $$
    with acknowledged as (
      update ops.booking_paid_events paid
      set status = 'reported', reported_at = now(), claimed_until = null
      where paid.event_id = any(coalesce(p_event_ids, array[]::text[]))
        and paid.status = 'claimed'
      returning paid.event_id
    )
    select count(*)::integer from acknowledged;
  $$;
CREATE FUNCTION public.roo_activate_device(p_user_id uuid, p_entitlement_id uuid, p_device_fingerprint_hmac text, p_request_id text, p_device_label text DEFAULT NULL::text, p_app_version text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  perform accounts.require_active_principal_for_user(p_user_id);
  return licensing.roo_activate_device_without_principal_check(
    p_user_id,
    p_entitlement_id,
    p_device_fingerprint_hmac,
    p_request_id,
    p_device_label,
    p_app_version
  );
end;
$$;
CREATE FUNCTION public.roo_admin_creator_terms_history(p_creator_id uuid, p_limit integer DEFAULT 20) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_result jsonb;
begin
  if p_creator_id is null then
    raise exception 'creator id is required' using errcode = '22023';
  end if;
  if coalesce(p_limit, 0) < 1 or p_limit > 100 then
    raise exception 'limit must be between 1 and 100' using errcode = '22023';
  end if;
  select coalesce(jsonb_agg(to_jsonb(rows) order by rows.created_at desc), '[]'::jsonb)
  into v_result
  from (
    select id, command_id, reason, old_terms, new_terms, source_revision, created_at
    from accounts.creator_terms_audit
    where creator_user_id = p_creator_id
    order by created_at desc
    limit p_limit
  ) rows;
  return v_result;
end;
$$;
CREATE FUNCTION public.roo_admin_list_creator_terms(p_search text DEFAULT ''::text, p_limit integer DEFAULT 100, p_offset integer DEFAULT 0) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_search text := lower(btrim(coalesce(p_search, '')));
  v_result jsonb;
begin
  if char_length(v_search) > 100 then
    raise exception 'search is too long' using errcode = '22023';
  end if;
  if coalesce(p_limit, 0) < 1 or p_limit > 200 then
    raise exception 'limit must be between 1 and 200' using errcode = '22023';
  end if;
  if coalesce(p_offset, -1) < 0 or p_offset > 1000000 then
    raise exception 'offset must be between 0 and 1000000' using errcode = '22023';
  end if;
  select coalesce(jsonb_agg(to_jsonb(rows) order by rows.referral_code), '[]'::jsonb)
  into v_result
  from (
    select
      creator.user_id as creator_id,
      creator.referral_code,
      coalesce(nullif(source.payload->>'name', ''), creator.referral_code) as name,
      nullif(lower(btrim(source.payload->>'creatorEmail')), '') as creator_email,
      creator.successful_referrals,
      creator.total_basis_points,
      creator.commission_basis_points,
      creator.discount_basis_points,
      creator.bypass_referral_requirement,
      creator.terms_version,
      creator.active,
      creator.source_revision,
      creator.updated_at
    from accounts.creator_profiles creator
    left join migration.source_documents source
      on source.legacy_sanity_id = creator.legacy_sanity_id
      and source.document_type = 'referral'
      and not source.tombstoned
    where creator.active
      and (
        v_search = ''
        or lower(creator.referral_code) like '%' || v_search || '%'
        or lower(coalesce(source.payload->>'name', '')) like '%' || v_search || '%'
        or lower(coalesce(source.payload->>'creatorEmail', '')) like '%' || v_search || '%'
      )
    order by creator.referral_code
    limit p_limit
    offset p_offset
  ) rows;
  return v_result;
end;
$$;
CREATE FUNCTION public.roo_admin_update_creator_terms(p_command_id text, p_creator_id uuid, p_expected_version bigint, p_total_basis_points integer, p_commission_basis_points integer, p_discount_basis_points integer, p_bypass_referral_requirement boolean, p_reason text, p_cutover_generation integer DEFAULT 0) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_command_id text := btrim(coalesce(p_command_id, ''));
  v_reason text := btrim(coalesce(p_reason, ''));
  v_request_hash text;
  v_existing accounts.creator_terms_audit%rowtype;
  v_creator accounts.creator_profiles%rowtype;
  v_updated accounts.creator_profiles%rowtype;
  v_source migration.source_documents%rowtype;
  v_starts_paused boolean;
  v_old_terms jsonb;
  v_new_terms jsonb;
  v_apply_result jsonb;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0));
  if v_command_id !~ '^[A-Za-z0-9._:-]{8,120}$' then
    raise exception 'invalid command id' using errcode = '22023';
  end if;
  if p_creator_id is null or coalesce(p_expected_version, 0) < 1 then
    raise exception 'creator id and expected version are required' using errcode = '22023';
  end if;
  if p_total_basis_points is null
    or p_commission_basis_points is null
    or p_discount_basis_points is null
    or p_bypass_referral_requirement is null
    or p_total_basis_points not between 0 and 10000
    or p_commission_basis_points not between 0 and 10000
    or p_discount_basis_points not between 0 and 10000
    or p_commission_basis_points + p_discount_basis_points > p_total_basis_points then
    raise exception 'invalid creator terms allocation' using errcode = '22023';
  end if;
  if char_length(v_reason) < 3 or char_length(v_reason) > 500 then
    raise exception 'reason must be between 3 and 500 characters' using errcode = '22023';
  end if;
  if coalesce(p_cutover_generation, -1) < 0 then
    raise exception 'invalid cutover generation' using errcode = '22023';
  end if;
  v_request_hash := encode(extensions.digest(jsonb_build_object(
    'creator_id', p_creator_id,
    'expected_version', p_expected_version,
    'total_basis_points', p_total_basis_points,
    'commission_basis_points', p_commission_basis_points,
    'discount_basis_points', p_discount_basis_points,
    'bypass_referral_requirement', p_bypass_referral_requirement,
    'reason', v_reason,
    'cutover_generation', p_cutover_generation
  )::text, 'sha256'), 'hex');
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('referral-terms:' || v_command_id, 0)
  );
  select * into v_existing
  from accounts.creator_terms_audit
  where command_id = v_command_id;
  if found then
    if v_existing.request_hash <> v_request_hash then
      raise exception 'command id was reused with different input' using errcode = '23505';
    end if;
    return v_existing.new_terms || jsonb_build_object(
      'command_id', v_existing.command_id,
      'source_revision', v_existing.source_revision,
      'updated_at', v_existing.created_at,
      'replayed', true
    );
  end if;
  select starts_paused into v_starts_paused
  from migration.commerce_control
  where singleton
  for share;
  if not found then
    raise exception 'commerce control is unavailable' using errcode = '55000';
  end if;
  if v_starts_paused then
    raise exception 'creator terms writes are paused' using errcode = '55006';
  end if;
  select * into v_creator
  from accounts.creator_profiles
  where user_id = p_creator_id
  for update;
  if not found or not v_creator.active then
    raise exception 'creator not found' using errcode = 'P0002';
  end if;
  if v_creator.terms_version <> p_expected_version then
    raise exception 'creator terms version conflict' using errcode = 'PT409';
  end if;
  if nullif(btrim(coalesce(v_creator.legacy_sanity_id, '')), '') is null then
    raise exception 'creator fallback identity is missing' using errcode = '55000';
  end if;
  select * into v_source
  from migration.source_documents
  where legacy_sanity_id = v_creator.legacy_sanity_id
    and document_type = 'referral'
    and not tombstoned
  for update;
  if not found then
    raise exception 'creator fallback document is missing' using errcode = '55000';
  end if;
  v_old_terms := jsonb_build_object(
    'creator_id', v_creator.user_id,
    'total_basis_points', v_creator.total_basis_points,
    'commission_basis_points', v_creator.commission_basis_points,
    'discount_basis_points', v_creator.discount_basis_points,
    'bypass_referral_requirement', v_creator.bypass_referral_requirement,
    'terms_version', v_creator.terms_version
  );
  v_apply_result := public.roo_apply_commerce_document_mutations(
    'referral-terms:' || v_command_id,
    jsonb_build_array(jsonb_build_object(
      'operation', 'replace',
      'document', v_source.payload || jsonb_build_object(
        'maxCommissionPercent', p_total_basis_points::numeric / 100,
        'currentCommissionPercent', p_commission_basis_points::numeric / 100,
        'currentDiscountPercent', p_discount_basis_points::numeric / 100,
        'bypassUnlock', p_bypass_referral_requirement
      ),
      'expected_revision', v_source.source_revision
    )),
    p_cutover_generation
  );
  update accounts.creator_profiles
  set terms_version = v_creator.terms_version + 1,
      updated_at = now()
  where user_id = p_creator_id
  returning * into v_updated;
  select * into v_source
  from migration.source_documents
  where legacy_sanity_id = v_creator.legacy_sanity_id;
  v_new_terms := jsonb_build_object(
    'creator_id', v_updated.user_id,
    'legacy_sanity_id', v_updated.legacy_sanity_id,
    'total_basis_points', v_updated.total_basis_points,
    'commission_basis_points', v_updated.commission_basis_points,
    'discount_basis_points', v_updated.discount_basis_points,
    'bypass_referral_requirement', v_updated.bypass_referral_requirement,
    'terms_version', v_updated.terms_version,
    'mirror_event_key', v_apply_result->>'event_key'
  );
  insert into accounts.creator_terms_audit (
    command_id,
    creator_user_id,
    actor,
    reason,
    request_hash,
    old_terms,
    new_terms,
    source_revision
  ) values (
    v_command_id,
    p_creator_id,
    'ref_admin_key',
    v_reason,
    v_request_hash,
    v_old_terms,
    v_new_terms,
    v_source.source_revision
  );
  return v_new_terms || jsonb_build_object(
    'command_id', v_command_id,
    'source_revision', v_source.source_revision,
    'updated_at', now(),
    'replayed', false
  );
end;
$_$;
CREATE FUNCTION public.roo_advance_commerce_generation(p_expected_generation integer, p_primary_backend text, p_starts_paused boolean, p_reason text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_previous migration.commerce_control%rowtype;
  v_next migration.commerce_control%rowtype;
  v_backend text := lower(btrim(coalesce(p_primary_backend, '')));
begin
  if v_backend not in ('sanity', 'supabase')
    or nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'Invalid commerce generation change' using errcode = '22023';
  end if;
  select * into v_previous from migration.commerce_control
  where singleton for update;
  if not found or v_previous.generation <> p_expected_generation then
    raise exception 'Commerce generation changed' using errcode = 'PT409';
  end if;
  update migration.commerce_control
  set primary_backend = v_backend,
      generation = generation + 1,
      starts_paused = coalesce(p_starts_paused, true),
      change_reason = left(btrim(p_reason), 240),
      updated_at = now()
  where singleton
  returning * into v_next;
  insert into migration.commerce_control_events (
    previous_backend, next_backend, previous_generation, next_generation,
    starts_paused, reason
  ) values (
    v_previous.primary_backend, v_next.primary_backend,
    v_previous.generation, v_next.generation,
    v_next.starts_paused, left(btrim(p_reason), 240)
  );
  return public.roo_commerce_control();
end;
$$;
CREATE FUNCTION public.roo_apply_cms_publish_command(p_command_id text, p_request_hash text, p_actor text, p_mutations jsonb, p_assets jsonb DEFAULT '[]'::jsonb, p_asset_links jsonb DEFAULT '[]'::jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_current migration.source_documents%rowtype;
  v_current_exists boolean;
  v_ref record;
  v_field text;
  v_document jsonb;
  v_singleton boolean;
  v_existing migration.cms_publish_commands%rowtype;
  v_inserted integer := 0;
  v_mutation jsonb;
  v_asset jsonb;
  v_link jsonb;
  v_id text;
  v_type text;
  v_operation text;
  v_mutated_ids text[] := '{}'::text[];
  v_results jsonb;
  v_result jsonb;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity',0));
  if coalesce(p_command_id, '') !~ '^cms:[0-9a-f]{64}$'
     or coalesce(p_request_hash, '') !~ '^[0-9a-f]{64}$'
     or right(p_command_id, 64) <> p_request_hash
     or coalesce(p_actor, '') !~ '^(sanity|admin):[A-Za-z0-9._@/-]{1,120}$'
     or p_mutations is null
     or jsonb_typeof(p_mutations) <> 'array'
     or jsonb_array_length(p_mutations) <> 1
     or p_assets is null
     or jsonb_typeof(p_assets) <> 'array'
     or jsonb_array_length(p_assets) > 100
     or p_asset_links is null
     or jsonb_typeof(p_asset_links) <> 'array'
     or jsonb_array_length(p_asset_links) > 500 then
    raise exception 'invalid CMS publish command input'
      using errcode = '22023';
  end if;
  v_mutation := p_mutations->0;
  v_operation := coalesce(v_mutation->>'operation', '');
  v_id := coalesce(v_mutation->>'id', v_mutation->'document'->>'_id', '');
  if v_operation not in ('create', 'replace', 'delete')
     or v_id = ''
     or v_id like 'drafts.%'
     or v_id like 'versions.%'
     or v_id !~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
     or position('..' in v_id) > 0 then
    raise exception 'invalid CMS document mutation'
      using errcode = '22023';
  end if;
  insert into migration.cms_publish_commands (
    command_id,
    request_hash,
    actor,
    operation,
    status
  ) values (
    p_command_id,
    p_request_hash,
    p_actor,
    v_operation,
    'processing'
  )
  on conflict (command_id) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then
    select * into v_existing
    from migration.cms_publish_commands
    where command_id = p_command_id
    for update;
    if v_existing.request_hash is distinct from p_request_hash
       or v_existing.actor is distinct from p_actor
       or v_existing.operation is distinct from v_operation then
      raise exception 'CMS command identity conflict'
        using errcode = 'PT409';
    end if;
    if v_existing.status = 'committed' then
      return v_existing.result || jsonb_build_object('replayed', true);
    end if;
    raise exception 'CMS command is already processing'
      using errcode = '55006';
  end if;
  select * into v_current from migration.source_documents where legacy_sanity_id=v_id for update;
  v_current_exists:=found;
  if p_actor like 'admin:%' and v_operation in ('replace','delete') and
     (nullif(v_mutation->>'expected_revision','') is null or v_mutation->>'expected_revision' is distinct from v_current.source_revision) then
    raise exception 'CMS_REVISION_CONFLICT' using errcode='PT409',detail=jsonb_build_object('currentRevision',v_current.source_revision)::text;
  end if;
  if p_actor like 'admin:%' and v_operation='create' then
    select * into v_existing from migration.cms_publish_commands where command_id<>p_command_id and actor like 'admin:%' and operation='create' and status='committed' and result->'document_ids' ? v_id order by committed_at limit 1;
    if found then raise exception 'CMS_CREATE_INTENT_CONFLICT' using errcode='23505',detail=jsonb_build_object('documentId',v_existing.result->'document_ids'->>0)::text; end if;
  end if;
  if v_operation='create' and v_current_exists then raise exception 'CMS document identity exists' using errcode='23505'; end if;
  if v_operation = 'delete' then
    select document_type into v_type
    from migration.source_documents
    where legacy_sanity_id = v_id
      and not tombstoned;
  else
    v_type := coalesce(v_mutation->'document'->>'_type', '');
    if coalesce(v_mutation->'document'->>'_id', '') <> v_id then
      raise exception 'invalid CMS document identity'
        using errcode = '22023';
    end if;
  end if;
  if v_type is null or v_type not in (
    'about',
    'benchmark',
    'bookingSettings',
    'contact',
    'coupon',
    'discordBanner',
    'faqSection',
    'faqSettings',
    'footer',
    'hero',
    'howItWorks',
    'meetTheTeam',
    'package',
    'packagesSettings',
    'privacyPolicy',
    'proReviewsCarousel',
    'referralBox',
    'review',
    'services',
    'siteSettings',
    'supportedGames',
    'terms',
    'tool',
    'upgradeLink'
  ) then
    raise exception 'unsupported CMS document type'
      using errcode = '22023';
  end if;
  if v_operation='replace' and v_current_exists and v_current.document_type<>v_type then raise exception 'CMS_TYPE_MISMATCH' using errcode='22023'; end if;
  v_singleton:=v_type=any(array['about','bookingSettings','contact','discordBanner','faqSettings','footer','hero','howItWorks','meetTheTeam','packagesSettings','privacyPolicy','proReviewsCarousel','referralBox','services','siteSettings','supportedGames','terms']);
  if v_type='bookingSettings' and v_id<>'6d8a3646-0ed2-44b5-ad45-c5c9d578126a' then raise exception 'CMS_SINGLETON_IDENTITY' using errcode='23514'; end if;
  if v_operation='create' and v_singleton and exists(select 1 from migration.source_documents where document_type=v_type and not tombstoned and legacy_sanity_id<>v_id) then raise exception 'CMS_SINGLETON_EXISTS' using errcode='23505'; end if;
  if p_actor like 'admin:%' then
    if v_operation='delete' and v_singleton then raise exception 'CMS_SINGLETON_REQUIRED' using errcode='23514'; end if;
    if jsonb_array_length(p_assets)>0 then raise exception 'CMS assets must be registered through verification' using errcode='22023'; end if;
  end if;
  if v_operation='delete' then
    if v_type='coupon' and (coalesce(migration.try_numeric(v_current.payload->>'timesUsed'),0)>0 or coalesce(migration.try_numeric(v_current.payload->>'activeReservations'),0)>0 or coalesce(migration.try_numeric(v_current.payload->>'redemptionCount'),0)>0) then
      raise exception 'CMS_REFERENCED' using errcode='23503',detail=jsonb_build_object('reason','This coupon has redemption or reservation history. Keep it for accounting.')::text;
    end if;
    if v_type='coupon' and exists(select 1 from migration.source_documents redemption where not redemption.tombstoned and redemption.document_type='couponRedemption' and redemption.payload->'coupon'->>'_ref'=v_id) then
      raise exception 'CMS_REFERENCED' using errcode='23503',detail=jsonb_build_object('reason','This coupon has redemption history and cannot be deleted.')::text;
    end if;
    if v_type='coupon' and exists(select 1 from migration.source_documents redemption where not redemption.tombstoned and redemption.document_type='couponRedemption' and redemption.payload->>'couponId'=v_id) then
      raise exception 'CMS_REFERENCED' using errcode='23503',detail=jsonb_build_object('reason','This coupon has redemption or reservation history. Keep it for accounting.')::text;
    end if;
    -- CMS document types from the publish allowlist above, including legacy references.
    select jsonb_build_object('referencedBy',jsonb_agg(jsonb_build_object('_id',legacy_sanity_id,'_type',document_type,'title',payload->>'title'))) into v_result
    from (select source.legacy_sanity_id,source.document_type,source.payload from migration.source_documents source where not source.tombstoned and source.legacy_sanity_id<>v_id and source.document_type in ('about','benchmark','bookingSettings','contact','coupon','discordBanner','faqSection','faqSettings','footer','hero','howItWorks','meetTheTeam','package','packagesSettings','privacyPolicy','proReviewsCarousel','referralBox','review','services','siteSettings','supportedGames','terms','tool','upgradeLink') and exists(select 1 from migration.cms_nested_refs(source.payload) refs where refs.ref=v_id) order by source.legacy_sanity_id limit 20) referenced;
    if v_result->'referencedBy'<>'null'::jsonb then raise exception 'CMS_REFERENCED' using errcode='23503',detail=v_result::text; end if;
  else
    v_document:=v_mutation->'document';
    if v_current_exists and v_current.payload ? '_createdAt' then v_document:=v_document||jsonb_build_object('_createdAt',v_current.payload->'_createdAt'); end if;
    if v_type='upgradeLink' then
      if coalesce(v_document#>>'{slug,current}','') !~ '^[A-Za-z0-9-]{1,80}$' then raise exception 'CMS_SLUG_INVALID' using errcode='22023'; end if;
      if exists(select 1 from migration.source_documents where document_type='upgradeLink' and not tombstoned and legacy_sanity_id<>v_id and lower(payload#>>'{slug,current}')=lower(v_document#>>'{slug,current}')) then raise exception 'CMS_SLUG_CONFLICT' using errcode='23505'; end if;
    end if;
    if v_type='coupon' then
      foreach v_field in array array['timesUsed','activeReservations','redemptionCount','autoDeactivatedByRedemptionId','autoDeactivatedAt'] loop
        v_document:=v_document-v_field;
        if v_operation='replace' and v_current.payload ? v_field then v_document:=v_document||jsonb_build_object(v_field,v_current.payload->v_field); end if;
      end loop;
      if v_operation='create' then v_document:=v_document||jsonb_build_object('timesUsed',0,'activeReservations',0,'redemptionCount',0); end if;
      if nullif(v_current.payload->>'autoDeactivatedByRedemptionId','') is not null then
        v_document:=v_document-'isActive';
        if v_current.payload ? 'isActive' then v_document:=v_document||jsonb_build_object('isActive',v_current.payload->'isActive'); end if;
      end if;
      if exists(select 1 from migration.source_documents where not tombstoned and legacy_sanity_id<>v_id and document_type in ('coupon','referral') and lower(btrim(coalesce(case when document_type='referral' then payload#>>'{slug,current}' end,payload->>'code',payload->>'referralCode','')))=lower(btrim(v_document->>'code'))) then raise exception 'CMS_CODE_CONFLICT' using errcode='23505'; end if;
    end if;
    if v_type='package' then
      if jsonb_typeof(v_document->'price') is distinct from 'string' or not migration.cms_usable_price(v_document->>'price') then raise exception 'CMS_PRICE_INVALID' using errcode='22023'; end if;
      if exists(select 1 from migration.source_documents where document_type='package' and not tombstoned and legacy_sanity_id<>v_id and migration.cms_package_namespace(payload->>'title')=migration.cms_package_namespace(v_document->>'title')) then raise exception 'CMS_PACKAGE_TITLE_CONFLICT' using errcode='23505'; end if;
    end if;
    v_mutation:=jsonb_set(v_mutation,'{document}',v_document);
    p_mutations:=jsonb_build_array(v_mutation);
    for v_ref in select * from migration.cms_nested_refs(v_document) where ref is null or ref !~ '^(image|file)-' loop
      if v_ref.ref is null or not exists(select 1 from migration.source_documents where legacy_sanity_id=v_ref.ref and not tombstoned and document_type='package') then raise exception 'CMS_REFERENCE_INVALID' using errcode='23503',detail=jsonb_build_object('path',v_ref.field_path,'reference',v_ref.ref)::text; end if;
    end loop;
  end if;
  for v_asset in
    select value from jsonb_array_elements(p_assets)
  loop
    if coalesce(v_asset->>'legacy_sanity_asset_id', '')
         !~ '^(image|file)-[A-Za-z0-9_.-]{1,240}$'
       or coalesce(v_asset->>'storage_bucket', '') not in (
         'site-content-public',
         'optimization-builds-private'
       ) then
      raise exception 'invalid CMS asset input'
        using errcode = '22023';
    end if;
    perform public.roo_upsert_asset(v_asset);
  end loop;
  if v_operation<>'delete' then
    for v_ref in select * from migration.cms_nested_refs(v_document) where ref ~ '^(image|file)-' loop
      if not exists(select 1 from cms.assets where legacy_sanity_asset_id=v_ref.ref and migration_status='verified' and verified_at is not null and sha256 ~ '^[0-9a-f]{64}$' and ((v_ref.ref like 'image-%' and storage_bucket='site-content-public' and storage_path like 'images/%') or (v_ref.ref like 'file-%' and storage_bucket='optimization-builds-private' and storage_path like 'builds/%'))) then raise exception 'CMS_ASSET_UNVERIFIED' using errcode='23503',detail=jsonb_build_object('path',v_ref.field_path,'reference',v_ref.ref)::text; end if;
    end loop;
  end if;
  if v_operation in ('replace','delete') and v_current_exists and not v_current.tombstoned then
    insert into cms.document_revisions(document_id,document_type,revision,document,actor,command_id,operation) values(v_id,v_current.document_type,v_current.source_revision,v_current.payload,p_actor,p_command_id,v_operation);
  end if;
  if v_type in ('bookingSettings', 'coupon', 'package', 'upgradeLink') then
    v_results := migration.apply_cms_commerce_mutation(
      p_command_id || ':commerce',
      v_mutation
    )->'results';
  else
    v_results := public.roo_apply_document_mutations(p_mutations);
  end if;
  v_mutated_ids := array[v_id];
  if p_actor like 'admin:%' and v_operation='delete' then v_results:=jsonb_build_array(jsonb_build_object('_id',v_id,'_rev',v_current.source_revision,'deleted',true)); end if;
  if v_operation <> 'delete' then
    delete from cms.document_assets target
    using cms.documents document
    where target.document_id = document.id
      and document.legacy_sanity_id = v_id;
    for v_link in
      select jsonb_build_object('document_legacy_id',v_id,'asset_legacy_id',ref,'field_path',field_path) from migration.cms_nested_refs(v_document) where ref ~ '^(image|file)-'
    loop
      if coalesce(v_link->>'document_legacy_id', '') <> v_id
         or coalesce(v_link->>'asset_legacy_id', '')
           !~ '^(image|file)-[A-Za-z0-9_.-]{1,240}$'
         or char_length(coalesce(v_link->>'field_path', '')) not between 1 and 500 then
        raise exception 'invalid CMS asset link input'
          using errcode = '22023';
      end if;
      insert into cms.document_assets (document_id, asset_id, field_path)
      select document.id, asset.id, v_link->>'field_path'
      from cms.documents document
      join cms.assets asset
        on asset.legacy_sanity_asset_id = v_link->>'asset_legacy_id'
       and asset.migration_status = 'verified'
      where document.legacy_sanity_id = v_id
      on conflict do nothing;
      if not exists (
        select 1
        from cms.documents document
        join cms.document_assets link on link.document_id = document.id
        join cms.assets asset on asset.id = link.asset_id
        where document.legacy_sanity_id = v_id
          and asset.legacy_sanity_asset_id = v_link->>'asset_legacy_id'
          and link.field_path = v_link->>'field_path'
      ) then
        raise exception 'CMS asset link is missing a verified document or asset'
          using errcode = '23503';
      end if;
    end loop;
  end if;
  v_result := jsonb_build_object(
    'assets', jsonb_array_length(p_assets),
    'command_id', p_command_id,
    'document_ids', to_jsonb(v_mutated_ids),
    'operation', v_operation,
    'replayed', false,
    'results', v_results
  );
  update migration.cms_publish_commands
  set
    status = 'committed',
    result = v_result,
    committed_at = now()
  where command_id = p_command_id
    and status = 'processing';
  if not found then
    raise exception 'CMS command receipt could not be committed'
      using errcode = '55000';
  end if;
  return v_result;
end;
$_$;
CREATE FUNCTION public.roo_apply_commerce_document_mutations(p_command_id text, p_mutations jsonb, p_cutover_generation integer DEFAULT 0) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_mutation jsonb;
  v_document jsonb;
  v_operation text;
  v_id text;
  v_type text;
  v_expected_revision text;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0));
  if btrim(coalesce(p_command_id, '')) !~ '^[A-Za-z0-9._:-]{8,160}$' then
    raise exception 'invalid commerce command id' using errcode = '22023';
  end if;
  if p_mutations is null
     or jsonb_typeof(p_mutations) <> 'array'
     or jsonb_array_length(p_mutations) < 1
     or jsonb_array_length(p_mutations) > 100 then
    raise exception 'p_mutations must contain between 1 and 100 mutations'
      using errcode = '22023';
  end if;
  if pg_catalog.octet_length(p_mutations::text) > 1048576 then
    raise exception 'commerce mutation payload exceeds 1 MiB'
      using errcode = '22023';
  end if;
  if coalesce(p_cutover_generation, -1) < 0 then
    raise exception 'invalid cutover generation' using errcode = '22023';
  end if;
  for v_mutation in
    select value from jsonb_array_elements(p_mutations)
  loop
    if jsonb_typeof(v_mutation) <> 'object' then
      raise exception 'commerce mutations must be JSON objects'
        using errcode = '22023';
    end if;
    v_operation := v_mutation->>'operation';
    v_document := v_mutation->'document';
    v_id := coalesce(v_mutation->>'id', v_document->>'_id', '');
    v_type := nullif(btrim(coalesce(v_document->>'_type', '')), '');
    v_expected_revision := nullif(v_mutation->>'expected_revision', '');
    if v_operation is null or v_operation not in ('create', 'create_if_missing', 'replace', 'delete') then
      raise exception 'unsupported document mutation operation'
        using errcode = '22023';
    end if;
    if v_id = ''
       or v_id !~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
       or position('..' in v_id) > 0 then
      raise exception 'document mutation is missing or has an invalid id'
        using errcode = '22023';
    end if;
    if v_expected_revision is not null
       and char_length(v_expected_revision) > 256 then
      raise exception 'document mutation revision is too long'
        using errcode = '22023';
    end if;
    if v_operation <> 'delete' then
      if jsonb_typeof(v_document) <> 'object'
         or pg_catalog.octet_length(v_document::text) > 262144
         or v_type is null
         or char_length(v_type) > 128
         or v_type !~ '^[A-Za-z][A-Za-z0-9_.-]*$' then
        raise exception 'document mutation has an invalid document'
          using errcode = '22023';
      end if;
      if v_document ? '_id' and v_document->>'_id' <> v_id then
        raise exception 'document mutation identity mismatch'
          using errcode = '22023';
      end if;
    end if;
  end loop;
  return migration.roo_apply_commerce_document_mutations_unbounded(
    p_command_id,
    p_mutations,
    p_cutover_generation
  );
end;
$_$;
CREATE FUNCTION public.roo_apply_credential_source_operation(p_operation_key text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_operation accounts.credential_operations%rowtype;
  v_source migration.source_documents%rowtype;
  v_set jsonb;
  v_unset text[];
  v_document jsonb;
  v_results jsonb;
  v_applied_revision text;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0));
  select *
  into v_operation
  from accounts.credential_operations operation
  where operation.operation_key = p_operation_key
  for update;
  if not found then
    raise exception 'Credential operation was not found'
      using errcode = 'P0002';
  end if;
  if v_operation.source_backend <> 'supabase'
     or v_operation.source_recovery_blocked
     or v_operation.status not in ('auth_applied', 'mirrored') then
    raise exception 'Credential source operation is not ready'
      using errcode = '55000';
  end if;
  if v_operation.source_applied_at is not null then
    return jsonb_build_object(
      'status', 'source_applied',
      'source_document_id', v_operation.source_document_id,
      'source_revision', v_operation.source_applied_revision,
      'idempotent', true
    );
  end if;
  select *
  into v_source
  from migration.source_documents source
  where source.legacy_sanity_id = v_operation.source_document_id
    and not source.tombstoned
  for update;
  if not found then
    raise exception 'Credential source document was not found'
      using errcode = 'P0002';
  end if;
  if v_operation.source_preconditions is null
     or v_operation.source_preconditions = '{}'::jsonb
     or not (v_source.payload @> v_operation.source_preconditions) then
    raise exception 'Credential source precondition changed'
      using errcode = 'PT409';
  end if;
  v_set := v_operation.source_mutation->'set';
  select coalesce(array_agg(field), '{}'::text[])
  into v_unset
  from jsonb_array_elements_text(v_operation.source_mutation->'unset') field;
  v_document := (v_source.payload || v_set) - v_unset;
  v_results := public.roo_apply_document_mutations(
    jsonb_build_array(
      jsonb_build_object(
        'operation', 'replace',
        'id', v_operation.source_document_id,
        'expected_revision', v_source.source_revision,
        'document', v_document
      )
    )
  );
  v_applied_revision := nullif(v_results->0->>'_rev', '');
  if v_applied_revision is null then
    raise exception 'Credential source mutation did not return a revision'
      using errcode = '55000';
  end if;
  update accounts.credential_operations operation
  set
    source_applied_revision = v_applied_revision,
    source_applied_at = now(),
    last_error_code = null,
    updated_at = now()
  where operation.id = v_operation.id;
  return jsonb_build_object(
    'status', 'source_applied',
    'source_document_id', v_operation.source_document_id,
    'source_revision', v_applied_revision,
    'idempotent', false
  );
end;
$$;
CREATE FUNCTION public.roo_apply_credential_source_operation_v2(p_operation_key text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_operation accounts.credential_operations%rowtype;
  v_source migration.source_documents%rowtype;
  v_set jsonb;
  v_unset text[];
  v_document jsonb;
  v_results jsonb;
  v_applied_revision text;
  v_retry jsonb;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0));
  perform migration.release_credential_mirror_wait(p_operation_key);
  select *
  into v_operation
  from accounts.credential_operations operation
  where operation.operation_key = p_operation_key
  for update;
  if not found then
    raise exception 'Credential operation was not found'
      using errcode = 'P0002';
  end if;
  if v_operation.source_recovery_blocked then
    return jsonb_build_object(
      'status', 'parked',
      'retry_status', 'parked',
      'idempotent', true,
      'parked', true,
      'attempt_count', v_operation.attempt_count,
      'error_code', v_operation.last_error_code,
      'last_error', v_operation.last_error,
      'error_class', v_operation.last_error_class,
      'parked_at', v_operation.source_recovery_blocked_at
    );
  end if;
  if v_operation.attempt_count >= 6 then
    update accounts.credential_operations operation
    set
      source_recovery_blocked = true,
      source_recovery_blocked_at = coalesce(
        operation.source_recovery_blocked_at,
        now()
      ),
      next_retry_at = null,
      last_error_code = coalesce(
        operation.last_error_code,
        'CREDENTIAL_RECOVERY_ATTEMPT_LIMIT'
      ),
      last_error = coalesce(
        operation.last_error,
        'Credential recovery reached the automatic attempt limit.'
      ),
      last_error_class = coalesce(operation.last_error_class, 'transient'),
      updated_at = now()
    where operation.id = v_operation.id
    returning * into v_operation;
    return jsonb_build_object(
      'status', 'parked',
      'retry_status', 'parked',
      'idempotent', false,
      'parked', true,
      'attempt_count', v_operation.attempt_count,
      'error_code', v_operation.last_error_code,
      'last_error', v_operation.last_error,
      'error_class', v_operation.last_error_class,
      'parked_at', v_operation.source_recovery_blocked_at
    );
  end if;
  if v_operation.next_retry_at is not null
     and v_operation.next_retry_at > now() then
    return jsonb_build_object(
      'status', 'backoff',
      'retry_status', 'backoff',
      'idempotent', true,
      'parked', false,
      'attempt_count', v_operation.attempt_count,
      'error_code', v_operation.last_error_code,
      'last_error', v_operation.last_error,
      'error_class', v_operation.last_error_class,
      'next_retry_at', v_operation.next_retry_at
    );
  end if;
  if v_operation.source_backend not in ('sanity','supabase')
     or v_operation.status not in ('auth_applied', 'mirrored') then
    return jsonb_build_object(
      'status', 'not_ready',
      'retry_status', 'not_ready',
      'idempotent', true,
      'parked', false,
      'error_code', 'CREDENTIAL_SOURCE_NOT_READY'
    );
  end if;
  if v_operation.source_applied_at is not null then
    return jsonb_build_object(
      'status', 'source_applied',
      'source_document_id', v_operation.source_document_id,
      'source_revision', v_operation.source_applied_revision,
      'idempotent', true
    );
  end if;
  select *
  into v_source
  from migration.source_documents source
  where source.legacy_sanity_id = v_operation.source_document_id
    and not source.tombstoned
  for update;
  if not found then
    v_retry := public.roo_record_credential_recovery_failure(
      p_operation_key,
      v_operation.status,
      'CREDENTIAL_SOURCE_DOCUMENT_UNAVAILABLE',
      'Credential source document is unavailable.',
      'transient'
    );
    return v_retry || jsonb_build_object(
      'source_document_id', v_operation.source_document_id
    );
  end if;
  if v_operation.source_preconditions is null
     or v_operation.source_preconditions = '{}'::jsonb
     or not (v_source.payload @> v_operation.source_preconditions) then
    v_retry := public.roo_record_credential_recovery_failure(
      p_operation_key,
      v_operation.status,
      'CREDENTIAL_SOURCE_PRECONDITION_CHANGED',
      'Credential source precondition changed.',
      'deterministic'
    );
    return v_retry || jsonb_build_object(
      'source_document_id', v_operation.source_document_id
    );
  end if;
  v_set := v_operation.source_mutation->'set';
  select coalesce(array_agg(field), '{}'::text[])
  into v_unset
  from jsonb_array_elements_text(v_operation.source_mutation->'unset') field;
  v_document := (v_source.payload || v_set) - v_unset;
  begin
    v_results := public.roo_apply_document_mutations(
      jsonb_build_array(
        jsonb_build_object(
          'operation', 'replace',
          'id', v_operation.source_document_id,
          'expected_revision', v_source.source_revision,
          'document', v_document
        )
      )
    );
  exception when sqlstate 'PT409' then
    v_retry := public.roo_record_credential_recovery_failure(
      p_operation_key,
      v_operation.status,
      'CREDENTIAL_SOURCE_WRITE_CONFLICT',
      'Credential source write conflicted with another transaction.',
      'transient'
    );
    return v_retry || jsonb_build_object(
      'source_document_id', v_operation.source_document_id
    );
  end;
  v_applied_revision := nullif(v_results->0->>'_rev', '');
  if v_applied_revision is null then
    raise exception 'Credential source mutation did not return a revision'
      using errcode = '55000';
  end if;
  update accounts.credential_operations operation
  set
    source_applied_revision = v_applied_revision,
    source_applied_at = now(),
    last_error_code = null,
    last_error = null,
    last_error_class = null,
    consecutive_error_count = 0,
    next_retry_at = null,
    updated_at = now()
  where operation.id = v_operation.id;
  return jsonb_build_object(
    'status', 'source_applied',
    'source_document_id', v_operation.source_document_id,
    'source_revision', v_applied_revision,
    'idempotent', false
  );
end;
$$;
CREATE FUNCTION public.roo_apply_document_mutations(p_mutations jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_mutation jsonb;
  v_operation text;
  v_id text;
  v_expected_revision text;
  v_current migration.source_documents%rowtype;
  v_payload jsonb;
  v_type text;
  v_revision text;
  v_hash text;
  v_now timestamptz;
  v_results jsonb := '[]'::jsonb;
  v_changed_ids text[] := '{}'::text[];
  v_deleted_by_id jsonb := '{}'::jsonb;
  v_documents jsonb := '[]'::jsonb;
  v_deleted_documents jsonb := '[]'::jsonb;
  v_canonical_hash text;
  v_applied integer;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0));
  if p_mutations is null
     or jsonb_typeof(p_mutations) <> 'array'
     or jsonb_array_length(p_mutations) > 100 then
    raise exception 'p_mutations must be a JSON array'
      using errcode = '22023';
  end if;
  for v_mutation in
    select value from jsonb_array_elements(p_mutations)
  loop
    v_operation := v_mutation->>'operation';
    v_id := coalesce(
      v_mutation->>'id',
      v_mutation->'document'->>'_id',
      ''
    );
    v_expected_revision := nullif(v_mutation->>'expected_revision', '');
    if v_operation is null or v_operation not in ('create', 'create_if_missing', 'replace', 'delete') then
      raise exception 'unsupported document mutation operation'
        using errcode = '22023';
    end if;
    if v_id = ''
       or v_id !~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
       or position('..' in v_id) > 0 then
      raise exception 'document mutation is missing or has an invalid id'
        using errcode = '22023';
    end if;
    select *
    into v_current
    from migration.source_documents
    where legacy_sanity_id = v_id
    for update;
    if v_operation = 'create' and found then
      raise exception 'document already exists: %', v_id
        using errcode = '23505';
    end if;
    if v_operation = 'create_if_missing' and found then
      v_results := v_results || jsonb_build_array(v_current.payload);
      continue;
    end if;
    if v_operation in ('replace', 'delete') and not found then
      raise exception 'document not found: %', v_id
        using errcode = 'P0002';
    end if;
    if v_expected_revision is not null
       and found
       and v_current.source_revision is distinct from v_expected_revision then
      raise exception 'document revision conflict: %', v_id
        using errcode = 'PT409';
    end if;
    if v_operation = 'delete' then
      v_changed_ids := array_append(v_changed_ids, v_id);
      v_deleted_by_id := jsonb_set(
        v_deleted_by_id,
        array[v_id],
        v_current.payload || jsonb_build_object(
          '_supabaseCanonicalHash', v_current.source_hash,
          '_supabaseRevision', v_current.source_revision
        ),
        true
      );
      delete from cms.documents where legacy_sanity_id = v_id;
      delete from migration.source_documents where legacy_sanity_id = v_id;
      v_results := v_results || jsonb_build_array(
        jsonb_build_object('_id', v_id, 'deleted', true)
      );
      continue;
    end if;
    v_payload := v_mutation->'document';
    v_type := nullif(btrim(coalesce(v_payload->>'_type', '')), '');
    if v_payload is null
       or v_type is null
       or char_length(v_type) > 128
       or v_type !~ '^[A-Za-z][A-Za-z0-9_.-]*$' then
      raise exception 'document mutation is missing document type'
        using errcode = '22023';
    end if;
    if v_payload ? '_id'
       and coalesce(v_payload->>'_id', '') <> v_id then
      raise exception 'document mutation identity mismatch'
        using errcode = '22023';
    end if;
    v_now := clock_timestamp();
    v_revision := replace(gen_random_uuid()::text, '-', '');
    v_payload := v_payload || jsonb_build_object(
      '_id', v_id,
      '_type', v_type,
      '_rev', v_revision,
      '_updatedAt', v_now
    );
    if not (v_payload ? '_createdAt') then
      v_payload := v_payload || jsonb_build_object(
        '_createdAt',
        coalesce(v_current.payload->'_createdAt', to_jsonb(v_now))
      );
    end if;
    v_hash := encode(extensions.digest(v_payload::text, 'sha256'), 'hex');
    insert into migration.source_documents (
      legacy_sanity_id,
      document_type,
      source_revision,
      source_hash,
      payload,
      source_created_at,
      source_updated_at,
      first_seen_at,
      last_seen_at,
      operational_imported,
      cms_imported,
      tombstoned,
      backend_owner
    )
    values (
      v_id,
      v_type,
      v_revision,
      v_hash,
      v_payload,
      nullif(v_payload->>'_createdAt', '')::timestamptz,
      v_now,
      now(),
      now(),
      false,
      false,
      false,
      'supabase'
    )
    on conflict (legacy_sanity_id) do update
    set
      document_type = excluded.document_type,
      source_revision = excluded.source_revision,
      source_hash = excluded.source_hash,
      payload = excluded.payload,
      source_updated_at = excluded.source_updated_at,
      last_seen_at = now(),
      tombstoned = false,
      backend_owner = 'supabase'
    where v_operation = 'replace';
    get diagnostics v_applied = row_count;
    if v_applied = 0 then
      if v_operation = 'create' then
        raise exception 'document already exists: %', v_id
          using errcode = '23505';
      end if;
      select payload into v_payload
      from migration.source_documents
      where legacy_sanity_id = v_id;
      v_results := v_results || jsonb_build_array(v_payload);
      continue;
    end if;
    perform cms.sync_document_from_source(v_payload, v_hash);
    v_changed_ids := array_append(v_changed_ids, v_id);
    v_results := v_results || jsonb_build_array(v_payload);
  end loop;
  v_changed_ids := array(
    select distinct changed_id
    from unnest(v_changed_ids) changed_id
    where nullif(btrim(changed_id), '') is not null
    order by changed_id
  );
  if cardinality(v_changed_ids) > 0 then
    select coalesce(
      jsonb_agg(
        source.payload || jsonb_build_object(
          '_supabaseCanonicalHash', source.source_hash,
          '_supabaseRevision', source.source_revision
        )
        order by source.legacy_sanity_id
      ),
      '[]'::jsonb
    )
    into v_documents
    from migration.source_documents source
    where source.legacy_sanity_id = any(v_changed_ids)
      and not source.tombstoned;
    select coalesce(
      jsonb_agg(v_deleted_by_id->changed_id order by changed_id),
      '[]'::jsonb
    )
    into v_deleted_documents
    from unnest(v_changed_ids) changed_id
    where v_deleted_by_id ? changed_id
      and not exists (
        select 1
        from migration.source_documents source
        where source.legacy_sanity_id = changed_id
          and not source.tombstoned
      );
    v_canonical_hash := encode(
      extensions.digest(
        jsonb_build_object(
          'documents', v_documents,
          'deleted_documents', v_deleted_documents
        )::text,
        'sha256'
      ),
      'hex'
    );
  end if;
  return v_results;
end;
$_$;
CREATE FUNCTION public.roo_apply_referral_registration_mutations(p_mutations jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0));
 perform migration.assert_referral_coupon_namespace(p_mutations);
 return public.roo_apply_document_mutations(p_mutations);
end;
$$;
CREATE FUNCTION public.roo_asset_manifest() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'legacy_sanity_asset_id', legacy_sanity_asset_id,
        'source_url', source_url,
        'storage_bucket', storage_bucket,
        'storage_path', storage_path,
        'mime_type', mime_type,
        'byte_size', byte_size,
        'width', width,
        'height', height,
        'sha256', sha256,
        'migration_status', migration_status
      )
      order by legacy_sanity_asset_id
    ),
    '[]'::jsonb
  )
  from cms.assets;
$$;
CREATE FUNCTION public.roo_asset_manifest_for_refs(p_asset_ids text[] DEFAULT NULL::text[], p_source_urls text[] DEFAULT NULL::text[]) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'legacy_sanity_asset_id', asset.legacy_sanity_asset_id,
    'source_url', asset.source_url,
    'storage_bucket', asset.storage_bucket,
    'storage_path', asset.storage_path,
    'mime_type', asset.mime_type,
    'byte_size', asset.byte_size,
    'width', asset.width,
    'height', asset.height,
    'sha256', asset.sha256,
    'migration_status', asset.migration_status,
    'sizes', document.payload #> '{metadata,sizes}'
  ) order by asset.legacy_sanity_asset_id), '[]'::jsonb)
  from cms.assets asset
  left join migration.source_documents document
    on document.legacy_sanity_id = asset.legacy_sanity_asset_id
    and not document.tombstoned
  where (
    coalesce(cardinality(p_asset_ids), 0) > 0
    and asset.legacy_sanity_asset_id = any(p_asset_ids)
  ) or (
    coalesce(cardinality(p_source_urls), 0) > 0
    and asset.source_url = any(p_source_urls)
  );
$$;
CREATE FUNCTION public.roo_begin_reconcile_record_inspection(p_run_id uuid, p_payment_record_id text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_now timestamptz; v_seq bigint;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0));
  v_now := clock_timestamp();
  perform commerce.expire_timed_out_reconcile_runs(v_now);
  if not exists (select 1 from commerce.reconcile_cleanup_runs where run_id = p_run_id and state = 'running' and lease_expires_at > v_now) then
    return jsonb_build_object('ok', false, 'reason', 'run_not_active');
  end if;
  v_seq := nextval('commerce.reconcile_fence_seq');
  insert into commerce.reconcile_hold_cleanup_blocks (payment_record_id, run_id, blocked_at, inspection_started_seq)
  values (p_payment_record_id, p_run_id, v_now, v_seq)
  on conflict (payment_record_id, run_id) do update set inspection_started_seq = excluded.inspection_started_seq;
  return jsonb_build_object('ok', true, 'inspection_started_seq', v_seq);
end;
$$;
CREATE FUNCTION public.roo_bootstrap_native_account(p_user_id uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_user auth.users%rowtype;
  v_principal_id uuid;
  v_email text;
  v_is_primary boolean;
  v_display_name text;
  v_avatar_url text;
begin
  select * into v_user from auth.users where id = p_user_id;
  if not found then raise exception 'Auth user was not found' using errcode = 'P0002'; end if;
  v_principal_id := accounts.ensure_principal_for_user(p_user_id, 'signup');
  select mapping.is_primary into v_is_primary
  from accounts.principal_auth_users mapping where mapping.user_id = p_user_id;
  perform public.roo_reconcile_auth_identity_links(p_user_id);
  v_email := accounts.real_verified_email(v_principal_id);
  v_display_name := coalesce(
    nullif(btrim(v_user.raw_user_meta_data->>'full_name'), ''),
    nullif(btrim(v_user.raw_user_meta_data->>'name'), ''),
    nullif(btrim(v_user.raw_user_meta_data->>'user_name'), ''),
    nullif(split_part(coalesce(v_email, ''), '@', 1), ''),
    'Roo Industries customer'
  );
  v_avatar_url := coalesce(
    nullif(btrim(v_user.raw_user_meta_data->>'avatar_url'), ''),
    nullif(btrim(v_user.raw_user_meta_data->>'picture'), '')
  );
  insert into public.profiles (
    user_id, principal_id, primary_email, display_name, avatar_url, status, source_backend
  ) values (
    p_user_id, v_principal_id, case when v_is_primary then v_email else null end,
    v_display_name, v_avatar_url, 'active', 'supabase'
  ) on conflict (user_id) do update set
    principal_id = excluded.principal_id,
    primary_email = excluded.primary_email,
    display_name = case when btrim(public.profiles.display_name) = ''
      then excluded.display_name else public.profiles.display_name end,
    avatar_url = coalesce(public.profiles.avatar_url, excluded.avatar_url),
    updated_at = now();
  insert into accounts.account_roles (user_id, principal_id, role, source_backend)
  values (p_user_id, v_principal_id, 'customer', 'supabase')
  on conflict (user_id, role) do update set principal_id = excluded.principal_id;
  return accounts.principal_account_json(v_principal_id, p_user_id);
end;
$$;
CREATE FUNCTION public.roo_claim_booking_email_dispatch(p_booking_legacy_id text, p_dispatch_kind text, p_recipient_type text, p_lease_id text, p_lease_seconds integer DEFAULT 120) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_booking_id text := btrim(coalesce(p_booking_legacy_id, ''));
  v_kind text := lower(btrim(coalesce(p_dispatch_kind, '')));
  v_recipient text := lower(btrim(coalesce(p_recipient_type, '')));
  v_lease_id text := btrim(coalesce(p_lease_id, ''));
  v_dispatch commerce.email_dispatches%rowtype;
begin
  if v_booking_id = ''
    or v_kind not in ('booking_confirmation', 'reschedule')
    or v_recipient not in ('customer', 'owner')
    or v_lease_id !~ '^[A-Za-z0-9._:-]{8,160}$'
    or coalesce(p_lease_seconds, 0) not between 30 and 300 then
    raise exception 'invalid email dispatch lease request'
      using errcode = '22023';
  end if;
  select dispatch.* into v_dispatch
  from commerce.email_dispatches dispatch
  join commerce.bookings booking on booking.id = dispatch.booking_id
  where booking.legacy_sanity_id = v_booking_id
    and dispatch.dispatch_kind = v_kind
    and dispatch.recipient_type = v_recipient
  for update of dispatch;
  if not found then
    raise exception 'email dispatch ledger row not found'
      using errcode = 'P0002';
  end if;
  if v_dispatch.status = 'sent' then
    return jsonb_build_object(
      'claimed', false,
      'sent', true,
      'historical_unknown', false,
      'in_progress', false,
      'idempotency_key', v_dispatch.idempotency_key,
      'provider_message_id', v_dispatch.provider_message_id,
      'sent_at', v_dispatch.sent_at
    );
  end if;
  if v_dispatch.status = 'historical_unknown' then
    return jsonb_build_object(
      'claimed', false,
      'sent', false,
      'historical_unknown', true,
      'in_progress', false,
      'idempotency_key', v_dispatch.idempotency_key
    );
  end if;
  if v_kind = 'booking_confirmation' and commerce.booking_confirmation_is_inactive(v_dispatch.booking_id) then
    update commerce.email_dispatches
    set status = 'failed', last_error_code = 'booking_inactive',
      lease_id = null, lease_expires_at = null, next_attempt_at = null, updated_at = now()
    where id = v_dispatch.id;
    return jsonb_build_object(
      'claimed', false, 'sent', false, 'historical_unknown', false,
      'in_progress', false, 'booking_inactive', true,
      'idempotency_key', v_dispatch.idempotency_key
    );
  end if;
  if v_dispatch.lease_id is not null
    and v_dispatch.lease_id <> v_lease_id
    and v_dispatch.lease_expires_at > now() then
    return jsonb_build_object(
      'claimed', false,
      'sent', false,
      'historical_unknown', false,
      'in_progress', true,
      'idempotency_key', v_dispatch.idempotency_key,
      'lease_expires_at', v_dispatch.lease_expires_at
    );
  end if;
  if v_dispatch.next_attempt_at is not null
    and v_dispatch.next_attempt_at > now()
    and v_dispatch.lease_id is distinct from v_lease_id then
    return jsonb_build_object(
      'claimed', false,
      'sent', false,
      'historical_unknown', false,
      'in_progress', true,
      'idempotency_key', v_dispatch.idempotency_key,
      'next_attempt_at', v_dispatch.next_attempt_at
    );
  end if;
  update commerce.email_dispatches
  set
    status = 'sending',
    lease_id = v_lease_id,
    lease_expires_at = now() + make_interval(secs => p_lease_seconds),
    attempt_count = attempt_count + 1,
    last_error_code = null,
    updated_at = now()
  where id = v_dispatch.id;
  return jsonb_build_object(
    'claimed', true,
    'sent', false,
    'historical_unknown', false,
    'in_progress', false,
    'previously_suppressed', coalesce(v_dispatch.payload->>'booking_inactive', 'false') = 'true',
    'idempotency_key', v_dispatch.idempotency_key
  );
end;
$_$;
CREATE FUNCTION public.roo_claim_booking_paid_events(p_limit integer) RETURNS TABLE(event_id text, booking_id uuid, payment_record_ref text, provider text, value numeric, currency text, package_title text, attribution jsonb, created_at timestamp with time zone, claimed_until timestamp with time zone)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO ''
    AS $$
    with claimable as (
      select pending.event_id
      from ops.booking_paid_events pending
      where pending.status = 'pending'
        or (pending.status = 'claimed' and pending.claimed_until <= now())
      order by pending.created_at, pending.event_id
      limit greatest(1, least(coalesce(p_limit, 50), 200))
      for update skip locked
    )
    update ops.booking_paid_events paid
    set status = 'claimed', claimed_until = now() + interval '5 minutes'
    from claimable
    where paid.event_id = claimable.event_id
    returning
      paid.event_id,
      paid.booking_id,
      paid.payment_record_ref,
      paid.provider,
      paid.value,
      paid.currency,
      paid.package_title,
      paid.attribution,
      paid.created_at,
      paid.claimed_until;
  $$;
CREATE FUNCTION public.roo_claim_contact_retries(p_limit integer) RETURNS TABLE(id uuid, name text, email text, message text, attempts integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
  begin
    delete from ops.contact_messages as purged
    where purged.status in ('sent', 'spam')
      and purged.created_at < now() - interval '30 days';
    return query
    with due as (
      select candidate.id
      from ops.contact_messages as candidate
      where candidate.status in ('pending', 'failed')
        and candidate.next_attempt_at <= now()
        and (candidate.lease_until is null or candidate.lease_until <= now())
      order by candidate.next_attempt_at, candidate.created_at
      limit greatest(1, least(coalesce(p_limit, 20), 100))
      for update skip locked
    )
    update ops.contact_messages as claimed
    set lease_until = now() + interval '5 minutes'
    from due
    where claimed.id = due.id
    returning claimed.id, claimed.name, claimed.email, claimed.message, claimed.attempts;
  end;
  $$;
CREATE FUNCTION public.roo_claim_document_mutation_mirror_events(p_lease_id uuid, p_limit integer DEFAULT 25, p_lease_seconds integer DEFAULT 120, p_preferred_document_ids text[] DEFAULT NULL::text[]) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$begin return '[]'::jsonb; end;$$;
CREATE FUNCTION public.roo_claim_entitlement(p_user_id uuid, p_verified_email text, p_purchase_reference text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  perform accounts.require_active_principal_for_user(p_user_id);
  return licensing.roo_claim_entitlement_without_principal_check(
    p_user_id,
    p_verified_email,
    p_purchase_reference
  );
end;
$$;
CREATE FUNCTION public.roo_claim_referral_email_dispatch(p_idempotency_key text, p_lease_id uuid, p_lease_seconds integer DEFAULT 120) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_key text := btrim(coalesce(p_idempotency_key, ''));
  v_dispatch accounts.referral_email_dispatches%rowtype;
  v_source_error text;
begin
  if v_key !~ '^referral-email-[0-9a-f]{64}$'
    or p_lease_id is null
    or coalesce(p_lease_seconds, 0) not between 30 and 300 then
    raise exception 'invalid referral email lease request'
      using errcode = '22023';
  end if;
  select * into v_dispatch
  from accounts.referral_email_dispatches
  where idempotency_key = v_key
  for update;
  if not found then
    raise exception 'referral email dispatch not found'
      using errcode = 'P0002';
  end if;
  if v_dispatch.status = 'sent' then
    return jsonb_build_object(
      'claimed', false,
      'sent', true,
      'dead_letter', false,
      'idempotency_key', v_dispatch.idempotency_key,
      'provider_message_id', v_dispatch.provider_message_id
    );
  end if;
  if v_dispatch.status = 'resolved' then
    return jsonb_build_object(
      'claimed', false,
      'sent', false,
      'dead_letter', true,
      'resolved', true,
      'idempotency_key', v_dispatch.idempotency_key
    );
  end if;
  if v_dispatch.status = 'dead_letter' then
    return jsonb_build_object(
      'claimed', false,
      'sent', false,
      'dead_letter', true,
      'idempotency_key', v_dispatch.idempotency_key
    );
  end if;
  if v_dispatch.status = 'sending'
    and v_dispatch.lease_expires_at > now() then
    return jsonb_build_object(
      'claimed', false,
      'sent', false,
      'dead_letter', false,
      'in_progress', true,
      'idempotency_key', v_dispatch.idempotency_key
    );
  end if;
  v_source_error := accounts.referral_email_dispatch_source_error(
    v_dispatch.referral_id,
    v_dispatch.dispatch_kind,
    v_dispatch.recipient_hash,
    v_dispatch.token_hash,
    v_dispatch.expires_at
  );
  if v_source_error is not null then
    update accounts.referral_email_dispatches
    set status = 'dead_letter',
        lease_id = null,
        lease_expires_at = null,
        next_attempt_at = now(),
        last_error_code = 'source_state_changed',
        dead_lettered_at = now(),
        delivery_payload = delivery_payload - 'token',
        updated_at = now()
    where id = v_dispatch.id;
    return jsonb_build_object(
      'claimed', false,
      'sent', false,
      'dead_letter', true,
      'source_state_changed', true,
      'idempotency_key', v_dispatch.idempotency_key
    );
  end if;
  if v_dispatch.expires_at <= now()
    or v_dispatch.attempt_count >= v_dispatch.max_attempts then
    update accounts.referral_email_dispatches
    set status = 'dead_letter',
        lease_id = null,
        lease_expires_at = null,
        next_attempt_at = now(),
        last_error_code = case
          when expires_at <= now() then 'link_expired'
          else 'retry_exhausted'
        end,
        dead_lettered_at = now(),
        updated_at = now()
    where id = v_dispatch.id;
    return jsonb_build_object(
      'claimed', false,
      'sent', false,
      'dead_letter', true,
      'idempotency_key', v_dispatch.idempotency_key
    );
  end if;
  if v_dispatch.status in ('pending', 'retry')
    and v_dispatch.next_attempt_at > now() then
    return jsonb_build_object(
      'claimed', false,
      'sent', false,
      'dead_letter', false,
      'in_progress', true,
      'idempotency_key', v_dispatch.idempotency_key
    );
  end if;
  update accounts.referral_email_dispatches
  set status = 'sending',
      attempt_count = attempt_count + 1,
      lease_id = p_lease_id,
      lease_expires_at = now() + make_interval(secs => p_lease_seconds),
      last_error_code = null,
      updated_at = now()
  where id = v_dispatch.id
  returning * into v_dispatch;
  return jsonb_build_object(
    'claimed', true,
    'sent', false,
    'dead_letter', false,
    'idempotency_key', v_dispatch.idempotency_key,
    'dispatch_kind', v_dispatch.dispatch_kind,
    'recipient_email', v_dispatch.recipient_email,
    'delivery_payload', v_dispatch.delivery_payload,
    'attempt_count', v_dispatch.attempt_count,
    'expires_at', v_dispatch.expires_at
  );
end;
$_$;
CREATE FUNCTION public.roo_claim_referral_email_dispatches(p_lease_id uuid, p_limit integer DEFAULT 25, p_lease_seconds integer DEFAULT 120) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_rows jsonb;
begin
  if p_lease_id is null
    or coalesce(p_limit, 0) not between 1 and 100
    or coalesce(p_lease_seconds, 0) not between 30 and 300 then
    raise exception 'invalid referral email batch lease request'
      using errcode = '22023';
  end if;
  with eligible as (
    select dispatch.id
    from accounts.referral_email_dispatches dispatch
    where dispatch.status in ('pending', 'retry')
      or (dispatch.status = 'sending' and dispatch.lease_expires_at <= now())
    order by dispatch.next_attempt_at, dispatch.created_at, dispatch.id
    for update skip locked
    limit least(400, greatest(p_limit * 4, p_limit))
  ), source_invalid as (
    select dispatch.id
    from eligible
    join accounts.referral_email_dispatches dispatch on dispatch.id = eligible.id
    where accounts.referral_email_dispatch_source_error(
      dispatch.referral_id,
      dispatch.dispatch_kind,
      dispatch.recipient_hash,
      dispatch.token_hash,
      dispatch.expires_at
    ) is not null
  )
  update accounts.referral_email_dispatches dispatch
  set status = 'dead_letter',
      lease_id = null,
      lease_expires_at = null,
      next_attempt_at = now(),
      last_error_code = 'source_state_changed',
      dead_lettered_at = now(),
      delivery_payload = dispatch.delivery_payload - 'token',
      updated_at = now()
  from source_invalid
  where dispatch.id = source_invalid.id;
  with eligible as (
    select dispatch.id
    from accounts.referral_email_dispatches dispatch
    where dispatch.status in ('pending', 'retry')
      or (dispatch.status = 'sending' and dispatch.lease_expires_at <= now())
    order by dispatch.next_attempt_at, dispatch.created_at, dispatch.id
    for update skip locked
    limit least(400, greatest(p_limit * 4, p_limit))
  ), terminal as (
    select dispatch.id
    from eligible
    join accounts.referral_email_dispatches dispatch on dispatch.id = eligible.id
    where dispatch.expires_at <= now()
      or dispatch.attempt_count >= dispatch.max_attempts
  )
  update accounts.referral_email_dispatches dispatch
  set status = 'dead_letter',
      lease_id = null,
      lease_expires_at = null,
      next_attempt_at = now(),
      last_error_code = case
        when dispatch.expires_at <= now() then 'link_expired'
        else 'retry_exhausted'
      end,
      dead_lettered_at = now(),
      delivery_payload = dispatch.delivery_payload - 'token',
      updated_at = now()
  from terminal
  where dispatch.id = terminal.id;
  with candidates as (
    select dispatch.id
    from accounts.referral_email_dispatches dispatch
    where ((
      dispatch.status in ('pending', 'retry')
      and dispatch.next_attempt_at <= now()
    ) or (
      dispatch.status = 'sending'
      and dispatch.lease_expires_at <= now()
    ))
    and accounts.referral_email_dispatch_source_error(
      dispatch.referral_id,
      dispatch.dispatch_kind,
      dispatch.recipient_hash,
      dispatch.token_hash,
      dispatch.expires_at
    ) is null
    order by dispatch.next_attempt_at, dispatch.created_at, dispatch.id
    for update skip locked
    limit p_limit
  ), claimed as (
    update accounts.referral_email_dispatches dispatch
    set status = 'sending',
        attempt_count = dispatch.attempt_count + 1,
        lease_id = p_lease_id,
        lease_expires_at = now() + make_interval(secs => p_lease_seconds),
        last_error_code = null,
        updated_at = now()
    from candidates
    where dispatch.id = candidates.id
    returning dispatch.*
  )
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'idempotency_key', claimed.idempotency_key,
        'dispatch_kind', claimed.dispatch_kind,
        'recipient_email', claimed.recipient_email,
        'delivery_payload', claimed.delivery_payload,
        'attempt_count', claimed.attempt_count,
        'expires_at', claimed.expires_at
      )
      order by claimed.next_attempt_at, claimed.created_at, claimed.id
    ),
    '[]'::jsonb
  ) into v_rows
  from claimed;
  return v_rows;
end;
$$;
CREATE FUNCTION public.roo_cleanup_commerce_metrics(p_before timestamp with time zone DEFAULT (now() - '14 days'::interval)) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_removed integer;
begin
  delete from migration.commerce_request_metrics
  where recorded_at < coalesce(p_before, now() - interval '14 days');
  get diagnostics v_removed = row_count;
  return v_removed;
end;
$$;
CREATE FUNCTION public.roo_cleanup_commerce_rate_limits(p_now timestamp with time zone DEFAULT now()) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_removed integer;
begin
  delete from commerce.rate_limit_buckets
  where reset_at <= coalesce(p_now, now());
  get diagnostics v_removed = row_count;
  return v_removed;
end;
$$;
CREATE FUNCTION public.roo_cleanup_expired_supabase_holds(p_cutover_generation integer, p_limit integer DEFAULT 100, p_include_payment_holds boolean DEFAULT true) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_candidate record; v_claim_existed boolean; v_expired_holds integer := 0; v_removed_slot_claims integer := 0;
  v_mutation_result jsonb; v_payment_legacy_id text; v_payment_status text; v_payment_payload jsonb;
  v_has_active_run boolean := false; v_now timestamptz;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0));
  v_now := clock_timestamp();
  if coalesce(p_cutover_generation, -1) < 0 then raise exception 'invalid cutover generation' using errcode = '22023'; end if;
  if coalesce(p_limit, 0) < 1 or p_limit > 500 then raise exception 'cleanup limit must be between 1 and 500' using errcode = '22023'; end if;
  perform migration.assert_commerce_write_fence(p_cutover_generation);
  perform commerce.expire_timed_out_reconcile_runs(v_now);
  delete from commerce.reconcile_hold_cleanup_blocks b using commerce.reconcile_cleanup_runs r
  where b.run_id = r.run_id and r.state in ('failed', 'timed_out')
    and (not exists (select 1 from commerce.slot_holds h join commerce.payment_records p on p.id = h.payment_record_id where p.legacy_sanity_id = b.payment_record_id and h.phase = 'payment')
      or (b.blocked_at <= v_now - interval '24 hours'
        and not exists (select 1 from commerce.payment_records p join migration.source_documents s on s.legacy_sanity_id = p.legacy_sanity_id
          where p.legacy_sanity_id = b.payment_record_id and not s.tombstoned and p.provider = 'dodo'
            and nullif(btrim(coalesce(s.payload->>'bookingId', '')), '') is null
            and nullif(btrim(coalesce(s.payload->>'providerOrderId', '')), '') is not null)));
  delete from commerce.reconcile_cleanup_runs r
  where r.state <> 'running' and r.finished_at <= v_now - interval '1 hour'
    and not exists (select 1 from commerce.reconcile_hold_cleanup_blocks b where b.run_id = r.run_id);
  select exists (select 1 from commerce.reconcile_cleanup_runs where state = 'running' and lease_expires_at > v_now) into v_has_active_run;
  for v_candidate in
    select hold.id hold_id, hold.phase hold_phase, hold.payment_record_id, source.legacy_sanity_id document_id, source.source_revision, source.payload
    from commerce.slot_holds hold join migration.source_documents source on source.legacy_sanity_id = hold.legacy_sanity_id
    where hold.cutover_generation = p_cutover_generation
      and ((hold.phase = 'active' and hold.expires_at <= v_now)
        or (coalesce(p_include_payment_holds, true) and not v_has_active_run and hold.phase = 'payment' and hold.expires_at <= v_now - interval '24 hours'
          and not exists (
            select 1 from commerce.payment_records payment
            left join migration.source_documents payment_source on payment_source.legacy_sanity_id = payment.legacy_sanity_id and payment_source.document_type = 'paymentRecord' and not payment_source.tombstoned
            where payment.id = hold.payment_record_id
              and (commerce.payment_protects_expired_hold(payment.status, payment_source.payload)
                or exists (select 1 from commerce.reconcile_hold_cleanup_blocks b where b.payment_record_id = payment.legacy_sanity_id)))))
      and source.cutover_generation = p_cutover_generation and source.document_type = 'slotHold' and not source.tombstoned
      and lower(coalesce(source.payload->>'phase', 'active')) in ('active', 'holding', 'payment', 'payment_pending')
    order by hold.expires_at, source.legacy_sanity_id for update of source skip locked limit least(p_limit, 100)
  loop
    if v_candidate.hold_phase = 'payment' and v_candidate.payment_record_id is not null then
      begin
        select payment.legacy_sanity_id, payment.status into v_payment_legacy_id, v_payment_status
        from commerce.payment_records payment where payment.id = v_candidate.payment_record_id for update nowait;
      exception when lock_not_available then continue;
      end;
      if v_payment_legacy_id is not null then
        if exists (select 1 from commerce.reconcile_hold_cleanup_blocks b where b.payment_record_id = v_payment_legacy_id) then continue; end if;
        v_payment_payload := null;
        begin
          select ps.payload into v_payment_payload from migration.source_documents ps
          where ps.legacy_sanity_id = v_payment_legacy_id and ps.document_type = 'paymentRecord' and not ps.tombstoned for update nowait;
        exception when lock_not_available then continue;
        end;
        if found and commerce.payment_protects_expired_hold(v_payment_status, v_payment_payload) then continue; end if;
      end if;
    end if;
    select exists (select 1 from commerce.slot_claims claim where claim.hold_id = v_candidate.hold_id) into v_claim_existed;
    select public.roo_apply_commerce_document_mutations(
      'cleanup.expired-hold.' || encode(extensions.digest(v_candidate.document_id || ':' || v_candidate.source_revision, 'sha256'), 'hex'),
      jsonb_build_array(jsonb_build_object('operation', 'replace', 'expected_revision', v_candidate.source_revision,
        'document', v_candidate.payload || jsonb_build_object('phase', 'expired', 'releasedAt', v_now, 'releaseReason', 'expired_by_operational_cleanup', 'holdNonce', gen_random_uuid()::text))),
      p_cutover_generation
    ) into v_mutation_result;
    v_expired_holds := v_expired_holds + 1;
    if v_claim_existed and not exists (select 1 from commerce.slot_claims claim where claim.hold_id = v_candidate.hold_id) then
      v_removed_slot_claims := v_removed_slot_claims + 1;
    end if;
  end loop;
  return jsonb_build_object('expired_holds', v_expired_holds, 'removed_slot_claims', v_removed_slot_claims, 'mirror_events_enqueued', 0, 'cutover_generation', p_cutover_generation);
end;
$$;
CREATE FUNCTION public.roo_cleanup_operational_shadow() RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_expired_holds integer := 0;
  v_removed_source_holds integer := 0;
  v_released_slots integer := 0;
  v_released_slots_additional integer := 0;
  v_removed_claims integer := 0;
  v_removed_rate_buckets integer := 0;
begin
  update commerce.slot_holds hold
  set
    phase = 'expired',
    released_at = coalesce(hold.released_at, hold.expires_at, now()),
    release_reason = coalesce(hold.release_reason, 'Shadow hold expired'),
    updated_at = now()
  where hold.backend_owner = 'sanity'
    and hold.phase = 'active'
    and hold.expires_at <= now();
  get diagnostics v_expired_holds = row_count;
  update commerce.slot_holds hold
  set
    phase = case when hold.expires_at <= now() then 'expired' else 'released' end,
    released_at = coalesce(hold.released_at, least(hold.expires_at, now())),
    release_reason = coalesce(hold.release_reason, 'Source hold removed'),
    updated_at = now()
  where hold.backend_owner = 'sanity'
    and hold.phase in ('active', 'payment')
    and not exists (
      select 1
      from migration.source_documents source
      where source.legacy_sanity_id = hold.legacy_sanity_id
        and source.document_type = 'slotHold'
        and not source.tombstoned
    );
  get diagnostics v_removed_source_holds = row_count;
  update commerce.booking_slots slot
  set
    status = 'released',
    released_at = coalesce(slot.released_at, now()),
    release_reason = coalesce(slot.release_reason, 'Source slot lock removed'),
    updated_at = now()
  where slot.backend_owner = 'sanity'
    and slot.status = 'active'
    and slot.legacy_sanity_id not like 'bookingSlot.backfill.%'
    and not exists (
      select 1
      from migration.source_documents source
      where source.legacy_sanity_id = slot.legacy_sanity_id
        and source.document_type = 'bookingSlot'
        and not source.tombstoned
    );
  get diagnostics v_released_slots = row_count;
  update commerce.booking_slots slot
  set
    status = 'released',
    released_at = coalesce(slot.released_at, now()),
    release_reason = coalesce(slot.release_reason, 'Booking is no longer active'),
    updated_at = now()
  from commerce.bookings booking
  where slot.backend_owner = 'sanity'
    and slot.booking_id = booking.id
    and slot.status = 'active'
    and (
      booking.status in ('cancelled', 'refunded', 'failed')
      or booking.requires_reschedule
    );
  get diagnostics v_released_slots_additional = row_count;
  v_released_slots := v_released_slots + v_released_slots_additional;
  delete from commerce.slot_claims claim
  where claim.backend_owner = 'sanity'
    and (
      (
        claim.hold_id is not null
        and not exists (
          select 1
          from commerce.slot_holds hold
          where hold.id = claim.hold_id
            and (hold.phase = 'payment' or (hold.phase = 'active'
            and hold.expires_at > now()))
        )
      )
      or (
        claim.booking_id is not null
        and not exists (
          select 1
          from commerce.booking_slots slot
          where slot.booking_id = claim.booking_id
            and slot.start_time_utc = claim.start_time_utc
            and slot.status = 'active'
        )
      )
    );
  get diagnostics v_removed_claims = row_count;
  delete from commerce.rate_limit_buckets bucket
  where bucket.backend_owner = 'sanity'
    and bucket.reset_at <= now();
  get diagnostics v_removed_rate_buckets = row_count;
  return jsonb_build_object(
    'expired_holds', v_expired_holds,
    'removed_source_holds', v_removed_source_holds,
    'released_slots', v_released_slots,
    'removed_claims', v_removed_claims,
    'removed_rate_buckets', v_removed_rate_buckets
  );
end;
$$;
CREATE FUNCTION public.roo_clear_reconcile_cleanup_block(p_run_id uuid, p_payment_record_id text, p_conclusive_provider_evidence boolean DEFAULT false) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_now timestamptz; v_started_seq bigint; v_fenced_cleared integer := 0;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0));
  v_now := clock_timestamp();
  perform commerce.expire_timed_out_reconcile_runs(v_now);
  if not exists (select 1 from commerce.reconcile_cleanup_runs where run_id = p_run_id and state = 'running' and lease_expires_at > v_now) then
    return jsonb_build_object('ok', false, 'reason', 'run_not_active');
  end if;
  select inspection_started_seq into v_started_seq from commerce.reconcile_hold_cleanup_blocks where payment_record_id = p_payment_record_id and run_id = p_run_id;
  delete from commerce.reconcile_hold_cleanup_blocks where payment_record_id = p_payment_record_id and run_id = p_run_id;
  if (p_conclusive_provider_evidence is true) and v_started_seq is not null then
    delete from commerce.reconcile_hold_cleanup_blocks b using commerce.reconcile_cleanup_runs r
    where b.run_id = r.run_id and b.payment_record_id = p_payment_record_id
      and r.state in ('failed', 'timed_out') and r.fenced_seq is not null and v_started_seq > r.fenced_seq;
    get diagnostics v_fenced_cleared = row_count;
  elsif v_started_seq is not null then
    update commerce.reconcile_hold_cleanup_blocks b set blocked_at = v_now
    from commerce.reconcile_cleanup_runs r
    where b.run_id = r.run_id and b.payment_record_id = p_payment_record_id
      and r.state in ('failed', 'timed_out');
  end if;
  return jsonb_build_object('ok', true, 'fenced_cleared', v_fenced_cleared);
end;
$$;
CREATE FUNCTION public.roo_cms_document_revision(p_revision_id uuid) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$ select document from cms.document_revisions where id=p_revision_id; $$;
CREATE FUNCTION public.roo_cms_document_revisions(p_document_id text, p_limit integer DEFAULT 50) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
 select coalesce(jsonb_agg(jsonb_build_object('revisionId',id,'createdAt',created_at,'actor',actor,'operation',operation) order by created_at desc,id),'[]'::jsonb) from (select * from cms.document_revisions where document_id=p_document_id order by created_at desc,id limit greatest(1,least(coalesce(p_limit,50),100))) r;
$$;
CREATE FUNCTION public.roo_cms_image_size_records(p_after text DEFAULT NULL::text, p_limit integer DEFAULT 100) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select coalesce(jsonb_agg(to_jsonb(image) order by image.id), '[]'::jsonb)
  from (
    select
      asset.legacy_sanity_asset_id as id,
      asset.storage_bucket,
      asset.storage_path,
      asset.byte_size,
      asset.sha256,
      asset.width,
      asset.height,
      case
        when document.legacy_sanity_id is null then 'missing'
        when document.tombstoned then 'tombstoned'
        else 'present'
      end as document,
      case
        when not document.tombstoned
          and jsonb_typeof(document.payload #> '{metadata,sizes}') = 'array'
        then document.payload #> '{metadata,sizes}'
      end as sizes
    from cms.assets asset
    left join migration.source_documents document
      on document.legacy_sanity_id = asset.legacy_sanity_asset_id
    where asset.legacy_sanity_asset_id like 'image-%'
      and asset.migration_status = 'verified'
      and asset.verified_at is not null
      and asset.legacy_sanity_asset_id > coalesce(p_after, '')
    order by asset.legacy_sanity_asset_id
    limit greatest(1, least(coalesce(p_limit, 100), 100))
  ) image;
$$;
CREATE FUNCTION public.roo_cms_publish_command_result(p_command_id text, p_request_hash text, p_actor text) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_command migration.cms_publish_commands%rowtype;
begin
  if coalesce(p_command_id, '') !~ '^cms:[0-9a-f]{64}$'
     or coalesce(p_request_hash, '') !~ '^[0-9a-f]{64}$'
     or right(p_command_id, 64) <> p_request_hash
     or coalesce(p_actor, '') !~ '^(sanity|admin):[A-Za-z0-9._@/-]{1,120}$' then
    raise exception 'invalid CMS receipt lookup'
      using errcode = '22023';
  end if;
  select * into v_command
  from migration.cms_publish_commands
  where command_id = p_command_id;
  if not found then return null; end if;
  if v_command.request_hash is distinct from p_request_hash
     or v_command.actor is distinct from p_actor then
    raise exception 'CMS command identity conflict'
      using errcode = 'PT409';
  end if;
  if v_command.status <> 'committed' then return null; end if;
  return v_command.result || jsonb_build_object('replayed', true);
end;
$_$;
CREATE FUNCTION public.roo_commerce_canonical_manifest() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', legacy_sanity_id,
    'type', document_type,
    'hash', migration.canonical_business_hash(payload),
    'tombstoned', tombstoned
  ) order by legacy_sanity_id), '[]'::jsonb)
  from migration.source_documents;
$$;
CREATE FUNCTION public.roo_commerce_canonical_manifest_for_types(p_document_types text[]) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if p_document_types is null or exists (
    select 1
    from unnest(p_document_types) document_type
    where not (document_type = any(migration.commerce_shadow_document_types()))
  ) then
    raise exception 'manifest requested a type outside the commerce shadow scope'
      using errcode = '22023';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', source.legacy_sanity_id,
      'type', source.document_type,
      'hash', migration.canonical_business_hash(source.payload),
      'tombstoned', source.tombstoned
    ) order by source.legacy_sanity_id), '[]'::jsonb)
    from migration.source_documents source
    where source.document_type = any(p_document_types)
  );
end;
$$;
CREATE FUNCTION public.roo_commerce_control() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select jsonb_build_object(
    'primary_backend', primary_backend,
    'generation', generation,
    'starts_paused', starts_paused,
    'change_reason', change_reason,
    'updated_at', updated_at
  )
  from migration.commerce_control
  where singleton;
$$;
CREATE FUNCTION public.roo_commerce_derived_count(p_kind text, p_value text) RETURNS bigint
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if p_kind = 'referral_success' then
    return (
      select count(*) from commerce.bookings booking
      where booking.status in ('captured', 'completed')
        and booking.booking_payload#>>'{referral,_ref}' = p_value
    );
  elsif p_kind = 'coupon_usage' then
    return (
      select count(*) from commerce.bookings booking
      where booking.status in ('captured', 'completed')
        and lower(coalesce(booking.coupon_code, '')) = lower(coalesce(p_value, ''))
    );
  elsif p_kind = 'coupon_redemptions' then
    return (
      select count(*) from commerce.coupon_redemptions redemption
      join commerce.coupons coupon on coupon.id = redemption.coupon_id
      where coupon.legacy_sanity_id = p_value and redemption.state = 'consumed'
    );
  end if;
  raise exception 'Commerce count kind is invalid' using errcode = '22023';
end;
$$;
CREATE FUNCTION public.roo_commerce_typed_gap_summary() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  with active as (
    select * from migration.source_documents where not tombstoned
  ), refund_sources as (
    select count(*)::bigint as count
    from active source
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(source.payload->'refunds') = 'array'
        then source.payload->'refunds' else '[]'::jsonb end
    ) refund(payload)
    where source.document_type = 'paymentRecord'
      and coalesce(
        nullif(refund.payload->>'providerRefundId', ''),
        refund.payload->>'_key'
      ) is not null
  ), expected_emails as (
    select booking.id booking_id,
      'booking_confirmation'::text dispatch_kind,
      recipient.recipient_type
    from active source
    join commerce.bookings booking
      on booking.legacy_sanity_id = source.legacy_sanity_id
    cross join (values ('customer'::text), ('owner'::text)) recipient(recipient_type)
    where source.document_type = 'booking'
    union all
    select booking.id,
      'reschedule'::text,
      recipient.recipient_type
    from active source
    join commerce.bookings booking
      on booking.legacy_sanity_id = source.legacy_sanity_id
    cross join (values ('customer'::text), ('owner'::text)) recipient(recipient_type)
    where source.document_type = 'booking'
      and coalesce(migration.try_boolean(source.payload->>'requiresReschedule'), false)
  ), active_email_dispatches as (
    select dispatch.*
    from commerce.email_dispatches dispatch
    join commerce.bookings booking on booking.id = dispatch.booking_id
    join active source
      on source.document_type = 'booking'
      and source.legacy_sanity_id = booking.legacy_sanity_id
  )
  select jsonb_build_object(
    'bookings', jsonb_build_object(
      'source', (select count(*) from active where document_type = 'booking'),
      'typed', (
        select count(*) from commerce.bookings target
        join active source
          on source.document_type = 'booking'
          and source.legacy_sanity_id = target.legacy_sanity_id
      ),
      'preserved_tombstoned_history', (
        select count(*) from commerce.bookings target
        join migration.source_documents source
          on source.document_type = 'booking'
          and source.legacy_sanity_id = target.legacy_sanity_id
          and source.tombstoned
      ),
      'hash_mismatches', (
        select count(*) from active source
        join commerce.bookings target
          on target.legacy_sanity_id = source.legacy_sanity_id
        where source.document_type = 'booking'
          and target.source_hash <> source.source_hash
      )
    ),
    'payments', jsonb_build_object(
      'source', (select count(*) from active where document_type = 'paymentRecord'),
      'typed', (
        select count(*) from commerce.payment_records target
        join active source
          on source.document_type = 'paymentRecord'
          and source.legacy_sanity_id = target.legacy_sanity_id
      ),
      'preserved_tombstoned_history', (
        select count(*) from commerce.payment_records target
        join migration.source_documents source
          on source.document_type = 'paymentRecord'
          and source.legacy_sanity_id = target.legacy_sanity_id
          and source.tombstoned
      ),
      'hash_mismatches', (
        select count(*) from active source
        join commerce.payment_records target
          on target.legacy_sanity_id = source.legacy_sanity_id
        where source.document_type = 'paymentRecord'
          and target.source_hash <> source.source_hash
      )
    ),
    'coupons', jsonb_build_object(
      'source', (select count(*) from active where document_type = 'coupon'),
      'typed', (
        select count(*) from commerce.coupons target
        join active source
          on source.document_type = 'coupon'
          and source.legacy_sanity_id = target.legacy_sanity_id
      ),
      'preserved_tombstoned_history', (
        select count(*) from commerce.coupons target
        join migration.source_documents source
          on source.document_type = 'coupon'
          and source.legacy_sanity_id = target.legacy_sanity_id
          and source.tombstoned
      ),
      'hash_mismatches', (
        select count(*) from active source
        join commerce.coupons target
          on target.legacy_sanity_id = source.legacy_sanity_id
        where source.document_type = 'coupon'
          and target.source_hash <> source.source_hash
      )
    ),
    'holds', jsonb_build_object(
      'source', (select count(*) from active where document_type = 'slotHold'),
      'typed', (
        select count(*) from commerce.slot_holds target
        join active source
          on source.document_type = 'slotHold'
          and source.legacy_sanity_id = target.legacy_sanity_id
      ),
      'preserved_tombstoned_history', (
        select count(*) from commerce.slot_holds target
        join migration.source_documents source
          on source.document_type = 'slotHold'
          and source.legacy_sanity_id = target.legacy_sanity_id
          and source.tombstoned
      ),
      'hash_mismatches', (
        select count(*) from active source
        join commerce.slot_holds target
          on target.legacy_sanity_id = source.legacy_sanity_id
        where source.document_type = 'slotHold'
          and target.source_hash <> source.source_hash
      )
    ),
    'email_dispatches', jsonb_build_object(
      'expected', (select count(*) from expected_emails),
      'typed', (select count(*) from active_email_dispatches),
      'preserved_tombstoned_history', (
        select count(*)
        from commerce.email_dispatches dispatch
        join commerce.bookings booking on booking.id = dispatch.booking_id
        join migration.source_documents source
          on source.document_type = 'booking'
          and source.legacy_sanity_id = booking.legacy_sanity_id
          and source.tombstoned
      ),
      'missing_required', (
        select count(*)
        from expected_emails expected
        left join active_email_dispatches dispatch
          on dispatch.booking_id = expected.booking_id
          and dispatch.dispatch_kind = expected.dispatch_kind
          and dispatch.recipient_type = expected.recipient_type
        where dispatch.id is null
      ),
      'unexpected_active', (
        select count(*)
        from active_email_dispatches dispatch
        left join expected_emails expected
          on expected.booking_id = dispatch.booking_id
          and expected.dispatch_kind = dispatch.dispatch_kind
          and expected.recipient_type = dispatch.recipient_type
        where expected.booking_id is null
      ),
      'unsafe_historical_retries', (
        select count(*) from commerce.email_dispatches
        where payload->>'historical_backfill' = 'true'
          and sent_at is null and status <> 'historical_unknown'
      )
    ),
    'referral_ledger', jsonb_build_object(
      'expected', (
        select count(*) from active
        where document_type in ('owedReferral', 'creatorPayout')
      ),
      'typed', (select count(*) from commerce.referral_ledger),
      'missing_creator_links', (
        select count(*) from commerce.referral_ledger
        where creator_user_id is null
      )
    ),
    'refunds', jsonb_build_object(
      'expected', (select count from refund_sources),
      'typed', (select count(*) from commerce.refunds)
    ),
    'duplicate_provider_orders', (
      select count(*) from (
        select provider, provider_order_id from commerce.payment_records
        where provider_order_id is not null
        group by provider, provider_order_id having count(*) > 1
      ) duplicate
    ),
    'duplicate_provider_payments', (
      select count(*) from (
        select provider, provider_payment_id from commerce.payment_records
        where provider_payment_id is not null
        group by provider, provider_payment_id having count(*) > 1
      ) duplicate
    ),
    'duplicate_email_keys', (
      select count(*) from (
        select idempotency_key from commerce.email_dispatches
        group by idempotency_key having count(*) > 1
      ) duplicate
    )
  );
$$;
CREATE FUNCTION public.roo_complete_booking_email_dispatch(p_idempotency_key text, p_lease_id text, p_success boolean, p_provider_message_id text DEFAULT NULL::text, p_error_code text DEFAULT NULL::text, p_sent_at timestamp with time zone DEFAULT now(), p_next_attempt_at timestamp with time zone DEFAULT NULL::timestamp with time zone) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_key text := btrim(coalesce(p_idempotency_key, ''));
  v_lease_id text := btrim(coalesce(p_lease_id, ''));
  v_dispatch commerce.email_dispatches%rowtype;
  v_status text;
begin
  if v_key = '' or v_lease_id !~ '^[A-Za-z0-9._:-]{8,160}$' then
    raise exception 'invalid email dispatch completion'
      using errcode = '22023';
  end if;
  select * into v_dispatch
  from commerce.email_dispatches
  where idempotency_key = v_key
  for update;
  if not found then
    raise exception 'email dispatch ledger row not found'
      using errcode = 'P0002';
  end if;
  if v_dispatch.status = 'sent' and coalesce(p_success, false) then
    return jsonb_build_object(
      'completed', true,
      'sent', true,
      'idempotent', true,
      'provider_message_id', v_dispatch.provider_message_id,
      'sent_at', v_dispatch.sent_at
    );
  end if;
  if v_dispatch.status = 'historical_unknown' and not coalesce(p_success, false) then
    return jsonb_build_object(
      'completed', true, 'sent', false, 'historical_unknown', true,
      'idempotent', true, 'status', v_dispatch.status,
      'provider_message_id', v_dispatch.provider_message_id,
      'sent_at', v_dispatch.sent_at
    );
  end if;
  if v_dispatch.status = 'failed' and v_dispatch.last_error_code = 'booking_inactive'
    and not coalesce(p_success, false)
    and lower(btrim(coalesce(p_error_code, ''))) <> 'email_delivery_unknown' then
    return jsonb_build_object(
      'completed', true, 'sent', false, 'booking_inactive', true,
      'idempotent', true, 'status', v_dispatch.status,
      'provider_message_id', v_dispatch.provider_message_id,
      'sent_at', v_dispatch.sent_at
    );
  end if;
  if v_dispatch.lease_id is distinct from v_lease_id and not coalesce((
    v_dispatch.status = 'failed' and v_dispatch.last_error_code = 'booking_inactive'
    and (v_dispatch.payload->>'booking_inactive_lease_id' = v_lease_id or exists (
      select 1 from commerce.bookings booking
      join migration.source_documents source on source.legacy_sanity_id = booking.legacy_sanity_id
      where booking.id = v_dispatch.booking_id and not source.tombstoned
        and source.payload->>'emailDispatchLeaseId' = v_lease_id
        and migration.try_timestamptz(source.payload->>'emailDispatchLeaseExpiresAt') > now()
    ))
  ), false) then
    raise exception 'email dispatch lease conflict'
      using errcode = 'PT409';
  end if;
  v_status := case
    when coalesce(p_success, false) then 'sent'
    when lower(btrim(coalesce(p_error_code, ''))) = 'email_delivery_unknown' then 'historical_unknown'
    when v_dispatch.dispatch_kind = 'booking_confirmation' and lower(btrim(coalesce(p_error_code, ''))) = 'booking_inactive' then 'failed'
    when v_dispatch.attempt_count >= 12 then 'failed'
    else 'retry'
  end;
  update commerce.email_dispatches
  set
    status = v_status,
    provider_message_id = case
      when coalesce(p_success, false)
        then coalesce(nullif(btrim(p_provider_message_id), ''), provider_message_id)
      else provider_message_id
    end,
    sent_at = case
      when coalesce(p_success, false) then coalesce(p_sent_at, now())
      else sent_at
    end,
    last_error_code = case
      when coalesce(p_success, false) then null
      else left(coalesce(nullif(btrim(p_error_code), ''), 'EMAIL_SEND_FAILED'), 128)
    end,
    next_attempt_at = case
      when coalesce(p_success, false) or v_status in ('failed', 'historical_unknown') then null
      else coalesce(p_next_attempt_at, now() + interval '5 minutes')
    end,
    lease_id = null,
    lease_expires_at = null,
    updated_at = now()
  where id = v_dispatch.id
  returning * into v_dispatch;
  return jsonb_build_object(
    'completed', true,
    'sent', v_dispatch.status = 'sent',
    'historical_unknown', v_dispatch.status = 'historical_unknown',
    'booking_inactive', v_dispatch.status = 'failed' and v_dispatch.last_error_code = 'booking_inactive',
    'idempotent', false,
    'status', v_dispatch.status,
    'provider_message_id', v_dispatch.provider_message_id,
    'sent_at', v_dispatch.sent_at
  );
end;
$_$;
CREATE FUNCTION public.roo_complete_cms_upload(p_upload_id uuid, p_result jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v cms.uploads%rowtype;a cms.assets%rowtype;v_asset_id text:=coalesce(p_result#>>'{asset,_ref}',p_result->>'assetId',p_result->>'asset_id');
begin
 select * into v from cms.uploads where upload_id=p_upload_id for update;
 if not found then raise exception 'CMS_UPLOAD_NOT_FOUND' using errcode='P0002'; end if;
 if v.status='completed' then
  if v.asset_id is distinct from v_asset_id or v.result is distinct from p_result then raise exception 'CMS_UPLOAD_IDENTITY_CONFLICT' using errcode='23505'; end if;
  return migration.cms_upload_json(v);
 end if;
 if v.status<>'issued' or v.expires_at<=now() or p_result is null then raise exception 'CMS_UPLOAD_NOT_READY' using errcode='55000'; end if;
 select * into a from cms.assets where legacy_sanity_asset_id=v_asset_id and migration_status='verified';
 if not found or a.verified_at is null or a.sha256 is distinct from v.declared_sha256 or a.byte_size is distinct from v.declared_byte_size or v_asset_id not like (case when v.kind='image' then 'image-' else 'file-' end)||v.declared_sha1||'-%' or (v.declared_width is not null and a.width is distinct from v.declared_width) or (v.declared_height is not null and a.height is distinct from v.declared_height) or not (a.mime_type=v.declared_mime_type or (v.declared_mime_type='application/x-zip-compressed' and a.mime_type='application/zip' and v_asset_id like 'file-%-zip') or (v_asset_id like 'file-%-exe' and a.mime_type='application/vnd.microsoft.portable-executable' and v.declared_mime_type in ('application/octet-stream','application/vnd.microsoft.portable-executable','application/x-msdownload'))) then raise exception 'CMS_UPLOAD_ASSET_MISMATCH' using errcode='23514'; end if;
 update cms.uploads set status='completed',asset_id=v_asset_id,result=p_result,completed_at=now() where upload_id=p_upload_id returning * into v;
 return migration.cms_upload_json(v);
end;
$$;
CREATE FUNCTION public.roo_complete_contact_message(p_id uuid, p_sent boolean, p_provider_message_id text, p_error_code text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
  declare
    v_row ops.contact_messages%rowtype;
    v_attempts integer;
  begin
    select * into v_row
    from ops.contact_messages
    where id = p_id
    for update;
    if not found then
      raise exception 'contact message not found' using errcode = 'P0002';
    end if;
    if v_row.status not in ('pending', 'failed') then
      return v_row.status;
    end if;
    v_attempts := v_row.attempts + 1;
    if coalesce(p_sent, false) then
      update ops.contact_messages
      set status = 'sent',
        attempts = v_attempts,
        provider_message_id = left(nullif(p_provider_message_id, ''), 200),
        last_error_code = null,
        next_attempt_at = null,
        lease_until = null,
        sent_at = now()
      where id = p_id;
      return 'sent';
    end if;
    update ops.contact_messages
    set status = case when v_attempts >= 5 then 'dead' else 'failed' end,
      attempts = v_attempts,
      last_error_code = left(coalesce(nullif(p_error_code, ''), 'email_send_failed'), 80),
      next_attempt_at = case
        when v_attempts >= 5 then null
        else now() + make_interval(mins => 5 * power(2, v_attempts - 1)::integer)
      end,
      lease_until = null
    where id = p_id;
    return case when v_attempts >= 5 then 'dead' else 'failed' end;
  end;
  $$;
CREATE FUNCTION public.roo_complete_credential_migration(p_user_id uuid) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO ''
    AS $$
  update accounts.credential_migrations
  set
    credential_kind = 'bcrypt',
    status = 'upgraded',
    upgraded_at = now(),
    last_attempt_at = now(),
    attempt_count = attempt_count + 1,
    failure_reason = null,
    updated_at = now()
  where user_id = p_user_id;
$$;
CREATE FUNCTION public.roo_complete_credential_operation(p_operation_key text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_principal_id uuid;
  v_operation accounts.credential_operations%rowtype;
  v_version bigint;
begin
  select operation.principal_id
  into v_principal_id
  from accounts.credential_operations operation
  where operation.operation_key = p_operation_key;
  if not found then
    raise exception 'Credential operation was not found'
      using errcode = 'P0002';
  end if;
  select principal.session_version
  into v_version
  from accounts.principals principal
  where principal.id = v_principal_id
  for update;
  if not found then
    raise exception 'Credential principal was not found'
      using errcode = 'P0002';
  end if;
  select *
  into v_operation
  from accounts.credential_operations operation
  where operation.operation_key = p_operation_key
  for update;
  if v_operation.principal_id is distinct from v_principal_id then
    raise exception 'Credential operation principal changed'
      using errcode = 'PT409';
  end if;
  if v_operation.status = 'mirrored' then
    return jsonb_build_object(
      'status', 'mirrored',
      'session_version', v_version,
      'idempotent', true
    );
  end if;
  if v_operation.status <> 'auth_applied' then
    raise exception 'Credential operation is not ready to complete'
      using errcode = '55000';
  end if;
  if v_operation.sessions_revoked_at is null then
    raise exception 'Credential sessions have not been revoked'
      using errcode = '55000';
  end if;
  if v_operation.source_recovery_blocked then
    raise exception 'Credential source operation requires audited repair'
      using errcode = '55000';
  end if;
  if v_operation.source_backend is not null
     and v_operation.source_applied_at is null then
    raise exception 'Credential source operation is not complete'
      using errcode = '55000';
  end if;
  update accounts.credential_operations operation
  set
    status = 'mirrored',
    attempt_count = operation.attempt_count + 1,
    last_error_code = null,
    mirrored_at = coalesce(operation.mirrored_at, now()),
    updated_at = now()
  where operation.id = v_operation.id;
  return jsonb_build_object(
    'status', 'mirrored',
    'session_version', v_version,
    'idempotent', false
  );
end;
$$;
CREATE FUNCTION public.roo_complete_credential_operation_v2(p_operation_key text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_principal_id uuid;
  v_operation accounts.credential_operations%rowtype;
  v_version bigint;
begin
  perform migration.release_credential_mirror_wait(p_operation_key);
  select operation.principal_id
  into v_principal_id
  from accounts.credential_operations operation
  where operation.operation_key = p_operation_key;
  if not found then
    raise exception 'Credential operation was not found'
      using errcode = 'P0002';
  end if;
  select principal.session_version
  into v_version
  from accounts.principals principal
  where principal.id = v_principal_id
  for update;
  if not found then
    raise exception 'Credential principal was not found'
      using errcode = 'P0002';
  end if;
  select *
  into v_operation
  from accounts.credential_operations operation
  where operation.operation_key = p_operation_key
  for update;
  if v_operation.principal_id is distinct from v_principal_id then
    raise exception 'Credential operation principal changed'
      using errcode = '55000';
  end if;
  if v_operation.status = 'mirrored' then
    return jsonb_build_object(
      'status', 'mirrored',
      'session_version', v_version,
      'idempotent', true
    );
  end if;
  if v_operation.status <> 'auth_applied' then
    raise exception 'Credential operation is not ready to complete'
      using errcode = '55000';
  end if;
  if v_operation.sessions_revoked_at is null then
    raise exception 'Credential sessions have not been revoked'
      using errcode = '55000';
  end if;
  if v_operation.source_recovery_blocked then
    return jsonb_build_object(
      'status', 'parked',
      'retry_status', 'parked',
      'idempotent', true,
      'parked', true,
      'attempt_count', v_operation.attempt_count,
      'error_code', v_operation.last_error_code,
      'last_error', v_operation.last_error
    );
  end if;
  if v_operation.source_backend is not null
     and v_operation.source_applied_at is null then
    raise exception 'Credential source operation is not complete'
      using errcode = '55000';
  end if;
  update accounts.credential_operations operation
  set
    status = 'mirrored',
    last_error_code = null,
    last_error = null,
    last_error_class = null,
    consecutive_error_count = 0,
    next_retry_at = null,
    mirrored_at = coalesce(operation.mirrored_at, now()),
    updated_at = now()
  where operation.id = v_operation.id;
  return jsonb_build_object(
    'status', 'mirrored',
    'session_version', v_version,
    'idempotent', false
  );
end;
$$;
CREATE FUNCTION public.roo_complete_discord_role_assignment(p_user_id uuid, p_generation bigint, p_applied_role text, p_status text, p_error text DEFAULT NULL::text, p_joined boolean DEFAULT false) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_principal_id uuid; v_row accounts.discord_role_assignments%rowtype;
begin
  if p_applied_role not in ('none', 'participant', 'host')
     or p_status not in ('applied', 'retry', 'blocked') then
    raise exception 'Discord role completion is invalid' using errcode = '22023';
  end if;
  select principal_id into v_principal_id
  from accounts.principal_auth_users where user_id = p_user_id;
  update accounts.discord_role_assignments set
    applied_role = case when p_status = 'applied' then p_applied_role else applied_role end,
    applied_generation = case when p_status = 'applied' then p_generation else applied_generation end,
    status = p_status, attempt_count = attempt_count + 1,
    last_error = nullif(left(coalesce(p_error, ''), 120), ''),
    joined_at = case when p_joined then coalesce(joined_at, now()) else joined_at end,
    applied_at = case when p_status = 'applied' then now() else applied_at end,
    previous_discord_user_id = case when p_status = 'applied' then null else previous_discord_user_id end,
    updated_at = now()
  where principal_id = v_principal_id and generation = p_generation
  returning * into v_row;
  if not found then raise exception 'Discord role generation changed' using errcode = 'PT409'; end if;
  return jsonb_build_object(
    'user_id', v_row.user_id, 'principal_id', v_row.principal_id,
    'generation', v_row.generation, 'status', v_row.status,
    'applied_role', v_row.applied_role
  );
end;
$$;
CREATE FUNCTION public.roo_complete_document_mutation_mirror_event(p_event_key uuid, p_lease_id uuid, p_success boolean, p_error_code text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$begin return jsonb_build_object('event_key',p_event_key,'status','retired','idempotent',true); end;$$;
CREATE FUNCTION public.roo_complete_incremental_commerce_sync(p_stream_name text, p_lease_id text, p_run_id uuid, p_cursor_value text, p_source_updated_at timestamp with time zone, p_counters jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_stream_name text := btrim(coalesce(p_stream_name, ''));
  v_lease_id text := btrim(coalesce(p_lease_id, ''));
begin
  update migration.sync_runs
  set
    status = 'completed',
    completed_at = now(),
    counters = coalesce(p_counters, '{}'::jsonb),
    error_summary = null
  where id = p_run_id
    and status = 'running';
  if not found then
    raise exception 'active sync run not found'
      using errcode = 'P0002';
  end if;
  update migration.sync_cursors cursor
  set
    cursor_value = p_cursor_value,
    source_updated_at = p_source_updated_at,
    last_successful_run_id = p_run_id,
    lease_id = null,
    lease_expires_at = null,
    last_error_code = null,
    updated_at = now()
  where cursor.stream_name = v_stream_name
    and cursor.lease_id = v_lease_id;
  if not found then
    raise exception 'commerce sync lease conflict'
      using errcode = 'PT409';
  end if;
  return jsonb_build_object(
    'completed', true,
    'run_id', p_run_id,
    'cursor_value', p_cursor_value
  );
end;
$$;
CREATE FUNCTION public.roo_complete_reconcile_cleanup_run(p_run_id uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_now timestamptz; v_state text; v_lease timestamptz; v_remaining integer := 0; v_fenced_seq bigint;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0));
  v_now := clock_timestamp();
  perform commerce.expire_timed_out_reconcile_runs(v_now);
  select state, lease_expires_at into v_state, v_lease from commerce.reconcile_cleanup_runs where run_id = p_run_id;
  select count(*)::integer into v_remaining from commerce.reconcile_hold_cleanup_blocks where run_id = p_run_id;
  if v_state = 'running' and v_lease > v_now and v_remaining = 0 then
    update commerce.reconcile_cleanup_runs set state = 'completed', finished_at = v_now where run_id = p_run_id;
    delete from commerce.reconcile_cleanup_runs r
    where r.state <> 'running' and r.run_id <> p_run_id and r.finished_at <= v_now - interval '1 hour'
      and not exists (select 1 from commerce.reconcile_hold_cleanup_blocks b where b.run_id = r.run_id);
    return jsonb_build_object('ok', true, 'completed', true, 'remaining_blocks', 0);
  end if;
  if v_state = 'running' then
    update commerce.reconcile_cleanup_runs set state = 'failed', finished_at = v_now, fenced_seq = nextval('commerce.reconcile_fence_seq')
    where run_id = p_run_id returning fenced_seq into v_fenced_seq;
  end if;
  return jsonb_build_object('ok', false, 'completed', false, 'remaining_blocks', v_remaining, 'fenced_seq', v_fenced_seq);
end;
$$;
CREATE FUNCTION public.roo_complete_referral_email_dispatch(p_idempotency_key text, p_lease_id uuid, p_success boolean, p_provider_message_id text DEFAULT NULL::text, p_error_code text DEFAULT NULL::text, p_retry_delay_seconds integer DEFAULT 300) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_key text := btrim(coalesce(p_idempotency_key, ''));
  v_dispatch accounts.referral_email_dispatches%rowtype;
  v_status text;
  v_error_code text;
begin
  if v_key !~ '^referral-email-[0-9a-f]{64}$'
    or p_lease_id is null
    or char_length(coalesce(p_provider_message_id, '')) > 256
    or char_length(coalesce(p_error_code, '')) > 256
    or coalesce(p_retry_delay_seconds, 0) not between 30 and 3600 then
    raise exception 'invalid referral email completion request'
      using errcode = '22023';
  end if;
  select * into v_dispatch
  from accounts.referral_email_dispatches
  where idempotency_key = v_key
  for update;
  if not found then
    raise exception 'referral email dispatch not found'
      using errcode = 'P0002';
  end if;
  if v_dispatch.status = 'sent' then
    return jsonb_build_object(
      'completed', true,
      'sent', true,
      'idempotent', true,
      'provider_message_id', v_dispatch.provider_message_id
    );
  end if;
  if v_dispatch.status = 'resolved' then
    return jsonb_build_object(
      'completed', true,
      'sent', false,
      'resolved', true,
      'idempotent', true,
      'provider_message_id', v_dispatch.provider_message_id
    );
  end if;
  if v_dispatch.lease_id is distinct from p_lease_id
    or v_dispatch.status <> 'sending' then
    raise exception 'referral email dispatch lease conflict'
      using errcode = 'PT409';
  end if;
  v_error_code := left(
    regexp_replace(
      coalesce(nullif(btrim(p_error_code), ''), 'email_send_failed'),
      '[^A-Za-z0-9_.:-]',
      '_',
      'g'
    ),
    128
  );
  v_status := case
    when coalesce(p_success, false) then 'sent'
    when v_dispatch.attempt_count >= v_dispatch.max_attempts
      or v_dispatch.expires_at <= now() + make_interval(secs => p_retry_delay_seconds)
      then 'dead_letter'
    else 'retry'
  end;
  update accounts.referral_email_dispatches
  set status = v_status,
      provider_message_id = case
        when coalesce(p_success, false)
          then coalesce(nullif(btrim(p_provider_message_id), ''), provider_message_id)
        else provider_message_id
      end,
      sent_at = case when coalesce(p_success, false) then now() else sent_at end,
      last_error_code = case
        when coalesce(p_success, false) then null
        else v_error_code
      end,
      next_attempt_at = case
        when v_status = 'retry'
          then now() + make_interval(secs => p_retry_delay_seconds)
        else next_attempt_at
      end,
      dead_lettered_at = case when v_status = 'dead_letter' then now() else null end,
      delivery_payload = case
        when v_status = 'sent' then delivery_payload - 'token'
        else delivery_payload
      end,
      lease_id = null,
      lease_expires_at = null,
      updated_at = now()
  where id = v_dispatch.id
  returning * into v_dispatch;
  return jsonb_build_object(
    'completed', true,
    'sent', v_dispatch.status = 'sent',
    'dead_letter', v_dispatch.status = 'dead_letter',
    'status', v_dispatch.status,
    'idempotent', false,
    'provider_message_id', v_dispatch.provider_message_id
  );
end;
$_$;
CREATE FUNCTION public.roo_consume_quote_rate_limit_and_get_pricing(p_bucket_key_hmac text, p_window_started_at timestamp with time zone, p_reset_at timestamp with time zone, p_max integer, p_package_titles text[], p_referral_id text, p_referral_code text, p_coupon_code text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_limit jsonb;
  v_package jsonb;
  v_referral jsonb;
  v_coupon jsonb;
begin
  if coalesce(array_length(p_package_titles, 1), 0) not between 1 and 12
    or exists (
      select 1 from unnest(p_package_titles) title
      where length(btrim(title)) not between 1 and 160
    )
    or length(coalesce(p_referral_id, '')) > 200
    or length(coalesce(p_referral_code, '')) > 160
    or length(coalesce(p_coupon_code, '')) > 160
  then
    raise exception 'invalid quote pricing command' using errcode = '22023';
  end if;
  v_limit := public.roo_consume_rate_limit(
    p_bucket_key_hmac,
    p_window_started_at,
    p_reset_at,
    p_max
  );
  if coalesce((v_limit->>'allowed')::boolean, false) is not true then
    return jsonb_build_object('rateLimit', v_limit);
  end if;
  select jsonb_build_object(
    '_id', source.legacy_sanity_id,
    'title', source.payload->'title',
    'price', source.payload->'price'
  ) into v_package
  from migration.source_documents source
  where source.document_type = 'package'
    and not source.tombstoned
    and source.payload->>'title' = any(p_package_titles)
  order by array_position(p_package_titles, source.payload->>'title')
  limit 1;
  if btrim(coalesce(p_referral_id, '')) <> '' then
    select jsonb_build_object(
      '_id', source.legacy_sanity_id,
      'slug', source.payload->'slug',
      'currentCommissionPercent', source.payload->'currentCommissionPercent',
      'currentDiscountPercent', source.payload->'currentDiscountPercent'
    ) into v_referral
    from migration.source_documents source
    where source.document_type = 'referral'
      and not source.tombstoned
      and source.legacy_sanity_id = btrim(p_referral_id)
      and coalesce(source.payload->>'registrationStatus', '') <> 'pending_email'
    limit 1;
  elsif btrim(coalesce(p_referral_code, '')) <> '' then
    select jsonb_build_object(
      '_id', source.legacy_sanity_id,
      'slug', source.payload->'slug',
      'currentCommissionPercent', source.payload->'currentCommissionPercent',
      'currentDiscountPercent', source.payload->'currentDiscountPercent'
    ) into v_referral
    from migration.source_documents source
    where source.document_type = 'referral'
      and not source.tombstoned
      and lower(source.payload#>>'{slug,current}') = lower(btrim(p_referral_code))
      and coalesce(source.payload->>'registrationStatus', '') <> 'pending_email'
    order by source.legacy_sanity_id
    limit 1;
  end if;
  if btrim(coalesce(p_coupon_code, '')) <> '' then
    select jsonb_build_object(
      '_id', source.legacy_sanity_id,
      'code', source.payload->'code',
      'isActive', source.payload->'isActive',
      'timesUsed', source.payload->'timesUsed',
      'maxUses', source.payload->'maxUses',
      'validFrom', source.payload->'validFrom',
      'validTo', source.payload->'validTo',
      'canCombineWithReferral', source.payload->'canCombineWithReferral',
      'discountType', source.payload->'discountType',
      'discountPercent', source.payload->'discountPercent',
      'discountAmount', source.payload->'discountAmount',
      'eligiblePackages', coalesce(source.payload->'eligiblePackages', '[]'::jsonb)
    ) into v_coupon
    from migration.source_documents source
    where source.document_type = 'coupon'
      and not source.tombstoned
      and lower(source.payload->>'code') = lower(btrim(p_coupon_code))
    order by source.legacy_sanity_id
    limit 1;
  end if;
  return jsonb_build_object(
    'rateLimit', v_limit,
    'package', v_package,
    'referral', v_referral,
    'coupon', v_coupon
  );
end;
$$;
CREATE FUNCTION public.roo_consume_rate_limit(p_bucket_key_hmac text, p_window_started_at timestamp with time zone, p_reset_at timestamp with time zone, p_max integer) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_count integer;
begin
  if p_bucket_key_hmac !~ '^[0-9a-f]{64}$'
    or p_window_started_at is null
    or p_reset_at <= p_window_started_at
    or p_max < 1 then
    raise exception 'invalid rate limit command' using errcode = '22023';
  end if;
  insert into commerce.rate_limit_buckets (
    bucket_key_hmac, window_started_at, count, reset_at, backend_owner
  ) values (
    p_bucket_key_hmac, p_window_started_at, 1, p_reset_at, 'supabase'
  )
  on conflict (bucket_key_hmac, window_started_at) do update
  set
    count = commerce.rate_limit_buckets.count + 1,
    reset_at = greatest(commerce.rate_limit_buckets.reset_at, excluded.reset_at),
    updated_at = now(),
    backend_owner = 'supabase'
  returning count into v_count;
  return jsonb_build_object(
    'allowed', v_count <= p_max,
    'count', v_count,
    'remaining', greatest(0, p_max - v_count),
    'reset_at', p_reset_at
  );
end;
$_$;
CREATE FUNCTION public.roo_consume_reauth_grant(p_token_hash text, p_user_id uuid, p_purpose text, p_provider text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_grant accounts.reauth_grants%rowtype;
begin
  update accounts.reauth_grants grant_row set used_at = now()
  where grant_row.token_hash = lower(btrim(p_token_hash))
    and grant_row.user_id = p_user_id
    and grant_row.purpose = p_purpose
    and grant_row.provider is not distinct from p_provider
    and grant_row.used_at is null and grant_row.expires_at > now()
  returning * into v_grant;
  if not found then raise exception 'Recent authentication is required' using errcode = '42501'; end if;
  return jsonb_build_object(
    'id', v_grant.id, 'principal_id', v_grant.principal_id,
    'purpose', v_grant.purpose, 'provider', v_grant.provider
  );
end;
$$;
CREATE FUNCTION public.roo_create_cms_upload(p_upload jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v cms.uploads%rowtype; v_id uuid:=(p_upload->>'uploadId')::uuid;v_actor text:=coalesce(p_upload->>'actor','admin:key');v_kind text:=p_upload->>'kind';v_mime text:=p_upload->>'mimeType';v_expiry timestamptz:=(p_upload->>'expiresAt')::timestamptz;
begin
 if p_upload is null or jsonb_typeof(p_upload)<>'object' or v_id is null or v_kind is null or p_upload->>'fileName' is null or p_upload->>'byteSize' is null or p_upload->>'sha1' is null or p_upload->>'sha256' is null or v_mime is null or v_expiry is null or v_expiry<=now() or v_expiry>now()+interval '24 hours' or not ((v_kind='image' and v_mime=any(array['image/png','image/jpeg','image/webp','image/avif','image/gif','image/svg+xml'])) or (v_kind='file' and v_mime=any(array['application/zip','application/x-zip-compressed','application/octet-stream','application/vnd.microsoft.portable-executable','application/x-msdownload']))) then raise exception 'CMS_UPLOAD_INVALID' using errcode='22023'; end if;
 if (p_upload ? 'bucket' and p_upload->>'bucket' is distinct from 'cms-upload-staging') or (p_upload ? 'path' and p_upload->>'path' is distinct from 'uploads/'||v_id::text) then raise exception 'CMS_UPLOAD_PATH_INVALID' using errcode='22023'; end if;
 insert into cms.uploads(upload_id,actor,kind,file_name,declared_byte_size,declared_sha1,declared_sha256,declared_mime_type,declared_width,declared_height,staging_path,expires_at) values(v_id,v_actor,v_kind,p_upload->>'fileName',(p_upload->>'byteSize')::bigint,p_upload->>'sha1',p_upload->>'sha256',v_mime,nullif(p_upload->>'width','')::integer,nullif(p_upload->>'height','')::integer,'uploads/'||v_id::text,v_expiry) on conflict(upload_id) do nothing;
 select * into v from cms.uploads where upload_id=v_id for update;
 if (v.actor,v.kind,v.file_name,v.declared_byte_size,v.declared_sha1,v.declared_sha256,v.declared_mime_type,v.declared_width,v.declared_height) is distinct from (v_actor,v_kind,p_upload->>'fileName',(p_upload->>'byteSize')::bigint,p_upload->>'sha1',p_upload->>'sha256',v_mime,nullif(p_upload->>'width','')::integer,nullif(p_upload->>'height','')::integer) then raise exception 'CMS_UPLOAD_IDENTITY_CONFLICT' using errcode='23505'; end if;
 return migration.cms_upload_json(v);
end;
$$;
CREATE FUNCTION public.roo_create_oauth_intent(p_intent jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_flow text := pg_catalog.lower(pg_catalog.btrim(p_intent->>'flow'));
  v_action text := pg_catalog.lower(pg_catalog.btrim(p_intent->>'action'));
  v_provider text := pg_catalog.lower(pg_catalog.btrim(p_intent->>'provider'));
  v_token_hash text := pg_catalog.lower(pg_catalog.btrim(p_intent->>'token_hash'));
  v_target_user_id uuid := nullif(p_intent->>'target_user_id', '')::uuid;
  v_domain_subject text := nullif(pg_catalog.btrim(p_intent->>'domain_subject'), '');
  v_return_path text := p_intent->>'return_path';
  v_expires_at timestamptz := (p_intent->>'expires_at')::timestamptz;
  v_reauth_hash text := pg_catalog.lower(
    pg_catalog.btrim(coalesce(p_intent->>'reauth_token_hash', ''))
  );
  v_reauth_purpose text := nullif(
    pg_catalog.lower(pg_catalog.btrim(p_intent->>'reauth_purpose')),
    ''
  );
  v_recovery_for_intent_id uuid :=
    nullif(p_intent->>'recovery_for_intent_id', '')::uuid;
  v_principal_id uuid;
  v_reauth_grant_id uuid;
  v_id uuid;
  v_recovery_source accounts.oauth_intents%rowtype;
begin
  if v_flow not in ('referral', 'tourney')
     or v_action not in ('signin', 'signup', 'link', 'reauth', 'merge', 'reclaim')
     or v_provider not in ('google', 'discord')
     or v_token_hash !~ '^[0-9a-f]{64}$'
     or v_return_path is null
     or pg_catalog.left(v_return_path, 1) <> '/'
     or pg_catalog.left(v_return_path, 2) = '//'
     or v_return_path ~ '[[:cntrl:]\\]'
     or pg_catalog.char_length(v_return_path) > 500
     or v_expires_at <= pg_catalog.now()
     or v_expires_at > pg_catalog.now() + interval '15 minutes 10 seconds'
     or ((v_action in ('link', 'reauth', 'merge', 'reclaim')) <>
       (v_target_user_id is not null))
     or ((v_action = 'reauth') <> (v_reauth_purpose is not null))
     or ((v_action = 'reclaim') <> (v_recovery_for_intent_id is not null))
     or (v_action = 'reclaim' and v_flow <> 'referral') then
    raise exception 'OAuth intent is invalid' using errcode = '22023';
  end if;
  if v_reauth_purpose is not null and v_reauth_purpose not in (
    'link_identity', 'unlink_identity', 'merge_account', 'change_password'
  ) then
    raise exception 'OAuth reauthentication purpose is invalid'
      using errcode = '22023';
  end if;
  if v_target_user_id is not null then
    select mapping.principal_id into v_principal_id
    from accounts.principal_auth_users mapping
    where mapping.user_id = v_target_user_id;
    if v_principal_id is null then
      raise exception 'OAuth target principal was not found' using errcode = 'P0002';
    end if;
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        v_principal_id::text || ':' || v_provider || ':' || v_action,
        0
      )
    );
  end if;
  if v_action = 'reclaim' then
    select * into v_recovery_source
    from accounts.oauth_intents source_intent
    where source_intent.id = v_recovery_for_intent_id
      and source_intent.action = 'link'
      and source_intent.flow = 'referral'
      and source_intent.provider = v_provider
      and source_intent.target_user_id = v_target_user_id
      and source_intent.principal_id = v_principal_id
      and source_intent.domain_subject is not distinct from v_domain_subject
      and source_intent.status = 'failed'
      and source_intent.failure_code = 'identity_already_exists'
    for share;
    if not found then
      raise exception 'Identity recovery source was not found' using errcode = '42501';
    end if;
  end if;
  if v_action in ('link', 'reclaim') then
    if v_reauth_hash !~ '^[0-9a-f]{64}$' then
      raise exception 'Recent authentication is required' using errcode = '42501';
    end if;
    select grant_row.id into v_reauth_grant_id
    from accounts.reauth_grants grant_row
    where grant_row.token_hash = v_reauth_hash
      and grant_row.user_id = v_target_user_id
      and grant_row.principal_id = v_principal_id
      and grant_row.purpose = 'link_identity'
      and (grant_row.provider is null or grant_row.provider = v_provider)
      and grant_row.used_at is null
      and grant_row.bound_intent_id is null
      and grant_row.expires_at > pg_catalog.now()
    for update;
    if v_reauth_grant_id is null then
      raise exception 'Recent authentication is required' using errcode = '42501';
    end if;
  end if;
  if v_target_user_id is not null then
    update accounts.oauth_intents intent
    set
      status = 'replaced',
      failure_code = 'replaced',
      updated_at = pg_catalog.now()
    where intent.target_user_id = v_target_user_id
      and intent.provider = v_provider
      and intent.action = v_action
      and intent.status = 'pending';
  end if;
  insert into accounts.oauth_intents (
    token_hash,
    flow,
    action,
    provider,
    target_user_id,
    principal_id,
    domain_subject,
    return_path,
    expires_at,
    reauth_grant_id,
    reauth_purpose,
    recovery_for_intent_id
  ) values (
    v_token_hash,
    v_flow,
    v_action,
    v_provider,
    v_target_user_id,
    v_principal_id,
    v_domain_subject,
    v_return_path,
    v_expires_at,
    v_reauth_grant_id,
    v_reauth_purpose,
    v_recovery_for_intent_id
  ) returning id into v_id;
  if v_reauth_grant_id is not null then
    update accounts.reauth_grants grant_row
    set
      bound_intent_id = v_id,
      bound_at = pg_catalog.now()
    where grant_row.id = v_reauth_grant_id
      and grant_row.bound_intent_id is null;
    if not found then
      raise exception 'Recent authentication is already in use' using errcode = '42501';
    end if;
  end if;
  return pg_catalog.jsonb_build_object(
    'id', v_id,
    'expires_at', v_expires_at
  );
end;
$_$;
CREATE FUNCTION public.roo_create_reauth_grant(p_user_id uuid, p_token_hash text, p_purpose text, p_provider text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_principal_id uuid;
  v_grant accounts.reauth_grants%rowtype;
begin
  if p_token_hash !~ '^[0-9a-f]{64}$'
     or p_purpose not in ('link_identity', 'unlink_identity', 'merge_account', 'change_password')
     or (p_provider is not null and p_provider not in ('google', 'discord')) then
    raise exception 'Reauthentication grant is invalid' using errcode = '22023';
  end if;
  select mapping.principal_id into v_principal_id
  from accounts.principal_auth_users mapping
  where mapping.user_id = p_user_id;
  if v_principal_id is null then
    raise exception 'Account principal was not found' using errcode = 'P0002';
  end if;
  insert into accounts.reauth_grants (
    token_hash, user_id, principal_id, purpose, provider, expires_at
  ) values (
    lower(p_token_hash), p_user_id, v_principal_id, p_purpose, p_provider,
    now() + interval '10 minutes'
  ) returning * into v_grant;
  return jsonb_build_object(
    'id', v_grant.id,
    'principal_id', v_principal_id,
    'purpose', v_grant.purpose,
    'provider', v_grant.provider,
    'expires_at', v_grant.expires_at
  );
end;
$_$;
CREATE FUNCTION public.roo_creator_registration_conflicts(p_email text, p_referral_code text, p_user_id uuid DEFAULT NULL::uuid, p_legacy_sanity_ids text[] DEFAULT '{}'::text[]) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_code text := lower(btrim(coalesce(p_referral_code, '')));
  v_legacy_ids text[] := array(
    select distinct btrim(value)
    from unnest(coalesce(p_legacy_sanity_ids, '{}')) value
    where nullif(btrim(value), '') is not null
  );
  v_principal_id uuid;
begin
  if char_length(v_email) > 254
     or v_code !~ '^[a-z0-9]([a-z0-9-]{1,48}[a-z0-9])$' then
    raise exception 'creator registration conflict lookup is invalid'
      using errcode = '22023';
  end if;
  if p_user_id is not null then
    select mapping.principal_id
    into v_principal_id
    from accounts.principal_auth_users mapping
    where mapping.user_id = p_user_id;
  end if;
  return jsonb_build_object(
    'email_reserved', v_email <> '' and exists (
      select 1
      from (
        select profile.principal_id, creator.legacy_sanity_id
        from public.profiles profile
        left join accounts.creator_profiles creator
          on creator.principal_id = profile.principal_id
        where lower(btrim(profile.primary_email)) = v_email
        union
        select alias.principal_id,
          coalesce(creator.legacy_sanity_id, alias.legacy_sanity_id)
        from accounts.login_aliases alias
        left join accounts.creator_profiles creator
          on creator.principal_id = alias.principal_id
        where alias.alias_type = 'email'
          and alias.normalized_value = v_email
      ) reservation
      where (v_principal_id is null or reservation.principal_id <> v_principal_id)
        and not exists (
          select 1
          from unnest(v_legacy_ids) retry_id
          where reservation.legacy_sanity_id = retry_id
        )
    ),
    'referral_code_reserved', exists (
      select 1
      from (
        select creator.principal_id, creator.legacy_sanity_id
        from accounts.creator_profiles creator
        where creator.referral_code = v_code
        union
        select alias.principal_id, creator.legacy_sanity_id
        from accounts.login_aliases alias
        left join accounts.creator_profiles creator
          on creator.principal_id = alias.principal_id
        where alias.alias_type = 'referral_code'
          and alias.normalized_value = v_code
      ) reservation
      where (
        v_principal_id is null
        or reservation.principal_id <> v_principal_id
      )
        and not exists (
          select 1
          from unnest(v_legacy_ids) retry_id
          where reservation.legacy_sanity_id = retry_id
        )
    )
  );
end;
$_$;
CREATE FUNCTION public.roo_document_mutation_mirror_backlog() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$select jsonb_build_object('pending',0,'actionable',0,'processing',0,'retry',0,'dead_letters',0,'superseded',0,'overdue',0,'expired_leases',0,'oldest_created_at',null,'oldest_age_seconds',0,'checkpoint',null,'ready',true,'retired',true);$$;
CREATE FUNCTION public.roo_document_mutation_mirror_status_for_ids(p_document_ids text[]) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$begin return jsonb_build_object('pending',0,'actionable',0,'processing',0,'retry',0,'dead_letters',0,'superseded',0,'overdue',0,'expired_leases',0,'oldest_created_at',null,'oldest_age_seconds',0,'checkpoint',null,'ready',true,'retired',true); end;$$;
CREATE FUNCTION public.roo_enqueue_referral_email_mutation(p_mutations jsonb, p_referral_id text, p_dispatch_kind text, p_recipient_email text, p_recipient_hash text, p_token_hash text, p_delivery_payload jsonb, p_expires_at timestamp with time zone) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_referral_id text := btrim(coalesce(p_referral_id, ''));
  v_kind text := lower(btrim(coalesce(p_dispatch_kind, '')));
  v_email text := lower(btrim(coalesce(p_recipient_email, '')));
  v_recipient_hash text := lower(btrim(coalesce(p_recipient_hash, '')));
  v_token_hash text := lower(btrim(coalesce(p_token_hash, '')));
  v_idempotency_key text;
  v_dispatch accounts.referral_email_dispatches%rowtype;
  v_source_error text;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0));
 perform migration.assert_referral_coupon_namespace(p_mutations);
  if v_referral_id = '' or char_length(v_referral_id) > 256
    or v_kind not in ('registration_verification', 'password_reset')
    or v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
    or char_length(v_email) > 254
    or v_recipient_hash !~ '^[0-9a-f]{64}$'
    or v_token_hash !~ '^[0-9a-f]{64}$'
    or jsonb_typeof(p_delivery_payload) <> 'object'
    or nullif(p_delivery_payload->>'token', '') is null
    or char_length(p_delivery_payload->>'token') > 256
    or char_length(coalesce(p_delivery_payload->>'name', '')) > 200
    or octet_length(p_delivery_payload::text) > 8192
    or p_expires_at is null
    or p_expires_at <= now()
    or p_expires_at > now() + interval '24 hours'
    or jsonb_typeof(p_mutations) <> 'array'
    or jsonb_array_length(p_mutations) < 1 then
    raise exception 'invalid referral email enqueue request'
      using errcode = '22023';
  end if;
  if encode(extensions.digest(v_email, 'sha256'), 'hex') <> v_recipient_hash
    or encode(
      extensions.digest(p_delivery_payload->>'token', 'sha256'),
      'hex'
    ) <> v_token_hash then
    raise exception 'referral email digest mismatch'
      using errcode = '22023';
  end if;
  if not exists (
    select 1
    from jsonb_array_elements(p_mutations) mutation
    where mutation->>'operation' in ('create', 'replace')
      and mutation->'document'->>'_id' = v_referral_id
      and mutation->'document'->>'_type' = 'referral'
      and lower(btrim(mutation->'document'->>'creatorEmail')) = v_email
      and case v_kind
        when 'registration_verification' then
          mutation->'document'->>'registrationStatus' = 'pending_email'
          and mutation->'document'->>'registrationVerificationTokenHash' = v_token_hash
          and (mutation->'document'->>'registrationVerificationExpiresAt')::timestamptz
            = p_expires_at
        when 'password_reset' then
          coalesce(mutation->'document'->>'registrationStatus', '') <> 'pending_email'
          and mutation->'document'->>'resetTokenHash' = v_token_hash
          and (mutation->'document'->>'resetTokenExpiresAt')::timestamptz
            = p_expires_at
        else false
      end
  ) then
    raise exception 'referral email mutation does not match its dispatch'
      using errcode = '22023';
  end if;
  v_idempotency_key := 'referral-email-' || encode(
    extensions.digest(
      v_kind || ':' || v_referral_id || ':' || v_token_hash || ':' || v_recipient_hash,
      'sha256'
    ),
    'hex'
  );
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('referral-email:' || v_kind || ':' || v_referral_id, 0)
  );
  select * into v_dispatch
  from accounts.referral_email_dispatches
  where idempotency_key = v_idempotency_key
  for update;
  if found then
    if v_dispatch.referral_id <> v_referral_id
      or v_dispatch.dispatch_kind <> v_kind
      or v_dispatch.recipient_hash <> v_recipient_hash
      or v_dispatch.token_hash <> v_token_hash then
      raise exception 'referral email idempotency conflict'
        using errcode = '23505';
    end if;
    v_source_error := accounts.referral_email_dispatch_source_error(
      v_dispatch.referral_id,
      v_dispatch.dispatch_kind,
      v_dispatch.recipient_hash,
      v_dispatch.token_hash,
      v_dispatch.expires_at
    );
    if v_source_error is not null then
      raise exception 'referral email source state changed'
        using errcode = 'PT409', detail = v_source_error;
    end if;
    return jsonb_build_object(
      'dispatch_id', v_dispatch.id,
      'idempotency_key', v_dispatch.idempotency_key,
      'status', v_dispatch.status,
      'replayed', true,
      'token_hash', v_dispatch.token_hash
    );
  end if;
  select * into v_dispatch
  from accounts.referral_email_dispatches
  where referral_id = v_referral_id
    and dispatch_kind = v_kind
    and status in ('pending', 'sending', 'retry')
    and expires_at > now()
  order by created_at desc, id
  limit 1
  for update;
  if found then
    v_source_error := accounts.referral_email_dispatch_source_error(
      v_dispatch.referral_id,
      v_dispatch.dispatch_kind,
      v_dispatch.recipient_hash,
      v_dispatch.token_hash,
      v_dispatch.expires_at
    );
    if v_source_error is null then
      if v_dispatch.recipient_hash <> v_recipient_hash then
        raise exception 'referral email recipient conflict'
          using errcode = '23505';
      end if;
      return jsonb_build_object(
        'dispatch_id', v_dispatch.id,
        'idempotency_key', v_dispatch.idempotency_key,
        'status', v_dispatch.status,
        'replayed', true,
        'token_hash', v_dispatch.token_hash
      );
    end if;
    if v_dispatch.status = 'sending' and v_dispatch.lease_expires_at > now() then
      raise exception 'referral email source state changed during delivery'
        using errcode = 'PT409', detail = v_source_error;
    end if;
    update accounts.referral_email_dispatches
    set status = 'dead_letter',
        lease_id = null,
        lease_expires_at = null,
        next_attempt_at = now(),
        last_error_code = 'source_state_changed',
        dead_lettered_at = now(),
        delivery_payload = delivery_payload - 'token',
        updated_at = now()
    where id = v_dispatch.id;
  end if;
  perform public.roo_apply_document_mutations(p_mutations);
  v_source_error := accounts.referral_email_dispatch_source_error(
    v_referral_id,
    v_kind,
    v_recipient_hash,
    v_token_hash,
    p_expires_at
  );
  if v_source_error is not null then
    raise exception 'referral email mutation did not establish source state'
      using errcode = 'PT409', detail = v_source_error;
  end if;
  insert into accounts.referral_email_dispatches (
    command_id,
    idempotency_key,
    referral_id,
    dispatch_kind,
    recipient_email,
    recipient_hash,
    token_hash,
    delivery_payload,
    expires_at
  ) values (
    'dispatch:' || v_idempotency_key,
    v_idempotency_key,
    v_referral_id,
    v_kind,
    v_email,
    v_recipient_hash,
    v_token_hash,
    p_delivery_payload,
    p_expires_at
  )
  returning * into v_dispatch;
  return jsonb_build_object(
    'dispatch_id', v_dispatch.id,
    'idempotency_key', v_dispatch.idempotency_key,
    'status', v_dispatch.status,
    'replayed', false,
    'token_hash', v_dispatch.token_hash
  );
end;
$_$;
CREATE FUNCTION public.roo_entitlement_status(p_user_id uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  perform accounts.require_active_principal_for_user(p_user_id);
  return licensing.roo_entitlement_status_without_principal_check(p_user_id);
end;
$$;
CREATE FUNCTION public.roo_expired_cms_uploads(p_limit integer DEFAULT 20) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
 select coalesce(jsonb_agg(migration.cms_upload_json(u) order by expires_at,upload_id),'[]'::jsonb) from (
 select * from cms.uploads where staging_cleaned_at is null and expires_at<now()-interval '1 day' and staging_bucket='cms-upload-staging' and staging_path='uploads/'||upload_id::text order by expires_at,upload_id limit greatest(1,least(coalesce(p_limit,20),20))
 ) u;
$$;
CREATE FUNCTION public.roo_fail_oauth_intent(p_intent_id uuid, p_token_hash text, p_failure_code text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_intent accounts.oauth_intents%rowtype;
  v_failure_code text := pg_catalog.lower(pg_catalog.btrim(p_failure_code));
begin
  if v_failure_code !~ '^[a-z0-9_]{1,80}$' then
    raise exception 'OAuth failure code is invalid' using errcode = '22023';
  end if;
  select * into v_intent
  from accounts.oauth_intents intent
  where intent.id = p_intent_id
    and intent.token_hash = pg_catalog.lower(pg_catalog.btrim(p_token_hash))
  for update;
  if not found then
    raise exception 'OAuth intent was not found' using errcode = 'P0002';
  end if;
  if v_intent.status = 'failed' and v_intent.failure_code = v_failure_code then
    return pg_catalog.jsonb_build_object(
      'id', v_intent.id,
      'failed', true,
      'idempotent', true
    );
  end if;
  if v_intent.status <> 'pending' then
    raise exception 'OAuth intent is no longer active' using errcode = '22023';
  end if;
  update accounts.oauth_intents intent
  set
    status = 'failed',
    failure_code = v_failure_code,
    completed_at = pg_catalog.now(),
    updated_at = pg_catalog.now()
  where intent.id = v_intent.id;
  return pg_catalog.jsonb_build_object(
    'id', v_intent.id,
    'failed', true,
    'failure_code', v_failure_code,
    'idempotent', false
  );
end;
$_$;
CREATE FUNCTION public.roo_fail_reconcile_cleanup_run(p_run_id uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_now timestamptz; v_fenced_seq bigint;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0));
  v_now := clock_timestamp();
  perform commerce.expire_timed_out_reconcile_runs(v_now);
  update commerce.reconcile_cleanup_runs
  set state = 'failed', finished_at = v_now, fenced_seq = coalesce(fenced_seq, nextval('commerce.reconcile_fence_seq'))
  where run_id = p_run_id and state = 'running' returning fenced_seq into v_fenced_seq;
  return jsonb_build_object('ok', true, 'fenced_seq', v_fenced_seq);
end;
$$;
CREATE FUNCTION public.roo_fetch_commerce_availability() RETURNS jsonb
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
      where booking.start_time_utc is not null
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
    ), '[]'::jsonb)
  );
$$;
CREATE FUNCTION public.roo_fetch_owner_review_dodo_documents(p_run_id uuid, p_now timestamp with time zone DEFAULT NULL::timestamp with time zone, p_limit integer DEFAULT 20) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_now timestamptz; v_limit integer := greatest(1, least(coalesce(p_limit, 20), 100)); v_due_cutoff timestamptz; v_result jsonb := '[]'::jsonb;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0));
  v_now := clock_timestamp();
  v_due_cutoff := coalesce(p_now, v_now) - interval '1 hour';
  perform commerce.expire_timed_out_reconcile_runs(v_now);
  if p_run_id is not null and not exists (select 1 from commerce.reconcile_cleanup_runs where run_id = p_run_id and state = 'running' and lease_expires_at > v_now) then
    raise exception 'reconcile_run_not_active' using errcode = 'P0001';
  end if;
  with base as (
    select payment.legacy_sanity_id, payment.legacy_sanity_id collate "C" as sort_id, source.payload,
      lower(btrim(coalesce(source.payload->>'providerPaymentState', ''))) as pstate,
      commerce.safe_payload_timestamptz(source.payload, 'providerStateCheckedAt') as checked_at,
      (select min(b.blocked_at) from commerce.reconcile_hold_cleanup_blocks b join commerce.reconcile_cleanup_runs r on r.run_id = b.run_id where b.payment_record_id = payment.legacy_sanity_id and r.state in ('failed', 'timed_out')) as fenced_blocked_at,
      exists (select 1 from commerce.slot_holds h where h.payment_record_id = payment.id and h.phase = 'payment') as has_payment_hold
    from commerce.payment_records payment join migration.source_documents source on source.legacy_sanity_id = payment.legacy_sanity_id
    where not source.tombstoned and payment.provider = 'dodo'
      and nullif(btrim(coalesce(source.payload->>'bookingId', '')), '') is null
      and nullif(btrim(coalesce(source.payload->>'providerOrderId', '')), '') is not null
  ),
  eligible as (
    select legacy_sanity_id, sort_id, payload, tier, sort_ts from (
      select legacy_sanity_id, sort_id, payload,
        case when fenced_blocked_at is not null and has_payment_hold then 0
          when pstate in ('refunded', 'disputed') and not ((payload->'providerReversalVerified' = 'true'::jsonb) is true)
            and coalesce(payload->>'providerRecoveryTerminalReason', '') not in ('dodo_session_mismatch', 'dodo_payment_binding_mismatch')
            and (checked_at is null or checked_at <= v_due_cutoff or checked_at >= '2090-01-01T00:00:00Z'::timestamptz) then 1
          when (pstate = 'unknown' or commerce.is_pending_or_partial_dodo_state(pstate)) and checked_at is not null and checked_at <= v_due_cutoff then 2
          when pstate = 'succeeded' and checked_at is not null and checked_at <= v_due_cutoff then 3 else 9 end as tier,
        case when fenced_blocked_at is not null and has_payment_hold then fenced_blocked_at else coalesce(checked_at, '-infinity'::timestamptz) end as sort_ts
      from base
    ) ranked where tier < 9
  ),
  reserved_succeeded as (select * from eligible where tier = 3 order by sort_ts asc, sort_id asc limit least(4, v_limit)),
  top_priority as (select * from eligible where tier in (0, 1) order by tier asc, sort_ts asc, sort_id asc limit greatest(0, v_limit - (select count(*) from reserved_succeeded))),
  unconfirmed_fill as (select * from eligible where tier = 2 order by sort_ts asc, sort_id asc limit greatest(0, v_limit - (select count(*) from top_priority) - (select count(*) from reserved_succeeded))),
  extra_succeeded as (select * from eligible where tier = 3 and legacy_sanity_id not in (select legacy_sanity_id from reserved_succeeded) order by sort_ts asc, sort_id asc limit greatest(0, v_limit - (select count(*) from top_priority) - (select count(*) from reserved_succeeded) - (select count(*) from unconfirmed_fill))),
  picked as (select * from top_priority union all select * from unconfirmed_fill union all select * from reserved_succeeded union all select * from extra_succeeded),
  registered as (
    insert into commerce.reconcile_hold_cleanup_blocks (payment_record_id, run_id, blocked_at)
    select p.legacy_sanity_id, p_run_id, v_now from picked p where p_run_id is not null on conflict (payment_record_id, run_id) do nothing returning payment_record_id
  )
  select coalesce(jsonb_agg(p.payload order by p.tier asc, p.sort_ts asc, p.sort_id asc), '[]'::jsonb) into v_result from picked p;
  return v_result;
end;
$$;
CREATE FUNCTION public.roo_fetch_public_content_documents(p_document_types text[] DEFAULT NULL::text[], p_ids text[] DEFAULT NULL::text[], p_filters jsonb DEFAULT '[]'::jsonb, p_limit integer DEFAULT 500) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select jsonb_build_object(
    'revision', public.roo_read_public_content_revision(),
    'documents', public.roo_fetch_shadow_documents_targeted(p_document_types, p_ids, p_filters, p_limit)
  );
$$;
CREATE FUNCTION public.roo_fetch_recovery_payment_documents(p_backend text, p_statuses text[], p_refunded_status text, p_booked_status text, p_abandoned_status text, p_now timestamp with time zone, p_limit integer DEFAULT 50, p_dodo_enabled boolean DEFAULT true, p_run_id uuid DEFAULT NULL::uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_now timestamptz; v_result jsonb := '[]'::jsonb; v_limit integer := greatest(1, least(coalesce(p_limit, 50), 100));
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0));
  v_now := clock_timestamp();
  perform commerce.expire_timed_out_reconcile_runs(v_now);
  if p_run_id is not null and not exists (select 1 from commerce.reconcile_cleanup_runs where run_id = p_run_id and state = 'running' and lease_expires_at > v_now) then
    raise exception 'reconcile_run_not_active' using errcode = 'P0001';
  end if;
  with candidates as (
    select payment.legacy_sanity_id, source.payload,
      case when (commerce.exhausted_pending_cleanup_needs_resume(payment.status, source.payload) and commerce.dodo_cleanup_allowed(source.payload, p_now, p_dodo_enabled))
        or (p_dodo_enabled and commerce.exhausted_live_dodo_state_needs_resume(payment.status, source.payload)) then 0 else 1 end as priority_rank,
      coalesce(nullif(source.payload->>'nextRecoveryAt', ''), '') collate "C" as sort_next_recovery_at,
      coalesce(nullif(source.payload->>'updatedAt', ''), '') collate "C" as sort_updated_at,
      coalesce(nullif(source.payload->>'_id', ''), payment.legacy_sanity_id) collate "C" as sort_id
    from commerce.payment_records payment join migration.source_documents source on source.legacy_sanity_id = payment.legacy_sanity_id
    where not source.tombstoned
      and ((not ((source.payload->'reconciliationRecoveryTerminal' = 'true'::jsonb) is true) or commerce.exhausted_late_capture_watch_needs_resume(source.payload)) or (commerce.exhausted_pending_cleanup_needs_resume(payment.status, source.payload) and commerce.dodo_cleanup_allowed(source.payload, p_now, p_dodo_enabled))
        or (p_dodo_enabled and commerce.exhausted_live_dodo_state_needs_resume(payment.status, source.payload))
        or (p_dodo_enabled and commerce.exhausted_cleanup_watch_active(payment.status, source.payload)))
      and not ((source.payload->'providerRecoveryTerminal' = 'true'::jsonb) is true and coalesce(source.payload->>'providerRecoveryTerminalReason', '') in ('payment_currency_mismatch', 'payment_currency_invalid'))
      and (lower(btrim(payment.status)) not in ('email_partial', lower(btrim(p_booked_status))) or payment.refund_requires_booking_sync
        or (commerce.is_cleanup_pending(payment.status, payment.resource_release_pending, source.payload) and (payment.provider != 'dodo' or commerce.dodo_cleanup_allowed(source.payload, p_now, p_dodo_enabled)))
        or (source.payload->'requiresReschedule' = 'true'::jsonb) is true
        or not exists (select 1 from commerce.bookings booking where (booking.id = payment.booking_id or booking.legacy_sanity_id = source.payload->>'bookingId') and commerce.booking_confirmation_is_inactive(booking.id)))
      and (payment.provider != 'dodo' or (p_dodo_enabled and not ((source.payload->'providerRecoveryTerminal' = 'true'::jsonb) is true))
        or payment.refund_requires_booking_sync
        or (commerce.is_cleanup_pending(payment.status, payment.resource_release_pending, source.payload) and commerce.dodo_cleanup_allowed(source.payload, p_now, p_dodo_enabled))
        or (commerce.exhausted_pending_cleanup_needs_resume(payment.status, source.payload) and commerce.dodo_cleanup_allowed(source.payload, p_now, p_dodo_enabled))
        or (p_dodo_enabled and commerce.exhausted_live_dodo_state_needs_resume(payment.status, source.payload))
        or (payment.status = 'email_partial' and (source.payload->'requiresReschedule' = 'true'::jsonb) is true)
        or (payment.status in ('email_partial', lower(p_booked_status)) and payment.email_dispatch_required))
      and (payment.status = any(coalesce(p_statuses, '{}'::text[])) or payment.refund_requires_booking_sync
        or (payment.status = lower(p_booked_status) and payment.email_dispatch_required)
        or (lower(payment.status) in (lower(p_abandoned_status), 'failed')
          and ((commerce.is_cleanup_pending(payment.status, payment.resource_release_pending, source.payload) and (payment.provider != 'dodo' or commerce.dodo_cleanup_allowed(source.payload, p_now, p_dodo_enabled)))
            or commerce.has_active_late_capture_watch(source.payload)))
        or (commerce.exhausted_pending_cleanup_needs_resume(payment.status, source.payload) and commerce.dodo_cleanup_allowed(source.payload, p_now, p_dodo_enabled))
        or (p_dodo_enabled and commerce.exhausted_live_dodo_state_needs_resume(payment.status, source.payload)))
      and ((coalesce(commerce.safe_payload_timestamptz(source.payload, 'nextRecoveryAt'), payment.next_recovery_at) is null or coalesce(commerce.safe_payload_timestamptz(source.payload, 'nextRecoveryAt'), payment.next_recovery_at) <= p_now or commerce.exhausted_late_capture_watch_needs_resume(source.payload)) or (commerce.exhausted_pending_cleanup_needs_resume(payment.status, source.payload) and commerce.dodo_cleanup_allowed(source.payload, p_now, p_dodo_enabled) and commerce.exhausted_resume_is_due(source.payload, payment.next_recovery_at, p_now))
        or (p_dodo_enabled and commerce.exhausted_live_dodo_state_needs_resume(payment.status, source.payload) and commerce.exhausted_resume_is_due(source.payload, payment.next_recovery_at, p_now)))
    order by priority_rank asc, sort_next_recovery_at asc, sort_updated_at asc, sort_id asc limit v_limit
  ),
  registered as (
    insert into commerce.reconcile_hold_cleanup_blocks (payment_record_id, run_id, blocked_at)
    select c.legacy_sanity_id, p_run_id, v_now from candidates c where p_run_id is not null on conflict (payment_record_id, run_id) do nothing returning payment_record_id
  )
  select coalesce(jsonb_agg(c.payload order by c.priority_rank asc, c.sort_next_recovery_at asc, c.sort_updated_at asc, c.sort_id asc), '[]'::jsonb) into v_result from candidates c;
  return v_result;
end;
$$;
CREATE FUNCTION public.roo_fetch_shadow_documents(p_document_types text[] DEFAULT NULL::text[]) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select coalesce(jsonb_agg(payload order by legacy_sanity_id), '[]'::jsonb)
  from migration.source_documents
  where not tombstoned
    and (
      p_document_types is null
      or document_type = any(p_document_types)
    );
$$;
CREATE FUNCTION public.roo_fetch_shadow_documents_targeted(p_document_types text[] DEFAULT NULL::text[], p_ids text[] DEFAULT NULL::text[], p_filters jsonb DEFAULT '[]'::jsonb, p_limit integer DEFAULT 500) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if p_ids is not null then
    return (
      select coalesce(jsonb_agg(selected.payload order by selected.legacy_sanity_id), '[]'::jsonb)
      from (
        select source.legacy_sanity_id, source.payload
        from migration.source_documents source
        where source.legacy_sanity_id = any(p_ids)
          and not source.tombstoned
          and (p_document_types is null or source.document_type = any(p_document_types))
          and jsonb_typeof(coalesce(p_filters, '[]'::jsonb)) = 'array'
          and not exists (
            select 1 from jsonb_array_elements(coalesce(p_filters, '[]'::jsonb)) filter
            where migration.shadow_filter_matches(source.payload, filter) is not true
          )
        order by source.legacy_sanity_id
        limit greatest(1, least(coalesce(p_limit, 500), 1000))
      ) selected
    );
  end if;
  if p_document_types = array['booking']::text[]
    and jsonb_typeof(p_filters) = 'array'
    and jsonb_array_length(p_filters) = 1
    and p_filters #>> '{0,path}' = 'paypalOrderId'
    and p_filters #>> '{0,op}' = 'eq'
    and jsonb_typeof(p_filters #> '{0,value}') = 'string' then
    return (
      select coalesce(jsonb_agg(selected.payload order by selected.legacy_sanity_id), '[]'::jsonb)
      from (
        select source.legacy_sanity_id, source.payload
        from migration.source_documents source
        where source.document_type = 'booking'
          and not source.tombstoned
          and source.payload->'paypalOrderId' = p_filters #> '{0,value}'
        order by source.legacy_sanity_id
        limit greatest(1, least(coalesce(p_limit, 500), 1000))
      ) selected
    );
  end if;
  return (
    select coalesce(jsonb_agg(selected.payload order by selected.legacy_sanity_id), '[]'::jsonb)
    from (
      select source.legacy_sanity_id, source.payload
      from migration.source_documents source
      where not source.tombstoned
        and (p_document_types is null or source.document_type = any(p_document_types))
        and jsonb_typeof(coalesce(p_filters, '[]'::jsonb)) = 'array'
        and not exists (
          select 1 from jsonb_array_elements(coalesce(p_filters, '[]'::jsonb)) filter
          where migration.shadow_filter_matches(source.payload, filter) is not true
        )
      order by source.legacy_sanity_id
      limit greatest(1, least(coalesce(p_limit, 500), 1000))
    ) selected
  );
end;
$$;
CREATE FUNCTION public.roo_finalize_imported_account_metadata(p_user_id uuid, p_source_revision text, p_source_hash text, p_email_verified boolean DEFAULT false) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_email text;
  v_principal_id uuid;
  v_domain text;
begin
  if p_source_hash is null or p_source_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'account source hash is invalid'
      using errcode = '22023';
  end if;
  select primary_email, principal_id
  into v_email, v_principal_id
  from public.profiles
  where user_id = p_user_id;
  if not found then
    raise exception 'account profile not found'
      using errcode = 'P0002';
  end if;
  update accounts.account_roles
  set
    source_revision = p_source_revision,
    source_hash = p_source_hash,
    backend_owner = 'sanity'
  where user_id = p_user_id;
  update accounts.login_aliases
  set
    source_revision = p_source_revision,
    source_hash = p_source_hash,
    backend_owner = 'sanity',
    updated_at = now()
  where user_id = p_user_id;
  update accounts.credential_migrations
  set
    source_revision = p_source_revision,
    source_hash = p_source_hash,
    backend_owner = 'sanity',
    updated_at = now()
  where user_id = p_user_id;
  update accounts.creator_profiles
  set
    backend_owner = 'sanity',
    updated_at = now()
  where user_id = p_user_id;
  update accounts.tourney_accounts
  set
    backend_owner = 'sanity',
    updated_at = now()
  where user_id = p_user_id;
  if v_email is not null then
    -- Derived after the profile updates above so a tourney account established by
    -- roo_import_account_v2 resolves to the 'tourney' domain rather than the
    -- column default 'referral'.
    v_domain := accounts.principal_domain(v_principal_id);
    insert into accounts.identity_links (
      user_id,
      provider,
      provider_subject,
      provider_email,
      email_verified,
      linked_at,
      last_seen_at,
      metadata,
      legacy_sanity_id,
      source_revision,
      source_hash,
      backend_owner,
      domain
    )
    values (
      p_user_id,
      'email',
      'email:' || p_user_id::text,
      v_email,
      p_email_verified,
      now(),
      now(),
      jsonb_build_object('imported', true),
      (
        select legacy_sanity_id
        from public.profiles
        where user_id = p_user_id
      ),
      p_source_revision,
      p_source_hash,
      'sanity',
      v_domain
    )
    on conflict (domain, provider, provider_subject) do update
    set
      provider_email = excluded.provider_email,
      email_verified = accounts.identity_links.email_verified
        or excluded.email_verified,
      last_seen_at = now(),
      source_revision = excluded.source_revision,
      source_hash = excluded.source_hash,
      backend_owner = 'sanity';
  end if;
  return jsonb_build_object(
    'user_id', p_user_id,
    'email_linked', v_email is not null,
    'metadata_finalized', true,
    'identity_link_domain', v_domain
  );
end;
$_$;
CREATE FUNCTION public.roo_finalize_oauth_intent(p_token_hash text, p_user_id uuid, p_provider text, p_guild_id text DEFAULT NULL::text, p_reauth_token_hash text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_result jsonb;
begin
  v_result := public.roo_finalize_oauth_intent_identity_impl(
    p_token_hash,p_user_id,p_provider,null,p_reauth_token_hash
  );
  return v_result || pg_catalog.jsonb_build_object(
    'discord_role',pg_catalog.jsonb_build_object(
      'queued',false,'reason','durable_projection'
    )
  );
end;
$$;
CREATE FUNCTION public.roo_finalize_oauth_intent_identity_impl(p_token_hash text, p_user_id uuid, p_provider text, p_guild_id text DEFAULT NULL::text, p_reauth_token_hash text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_intent accounts.oauth_intents%rowtype;
  v_provider text := lower(btrim(p_provider));
  v_provider_subject text;
  v_principal_id uuid;
  v_grant jsonb;
  v_discord jsonb := jsonb_build_object('queued', false, 'reason', 'not_required');
begin
  select * into v_intent from accounts.oauth_intents intent
  where intent.token_hash = lower(btrim(p_token_hash)) for update;
  if not found then raise exception 'OAuth intent was not found' using errcode = 'P0002'; end if;
  if v_intent.provider <> v_provider then raise exception 'OAuth provider changed' using errcode = '22023'; end if;
  if v_intent.status = 'completed' then
    if v_intent.claimed_user_id <> p_user_id then
      raise exception 'OAuth intent belongs to another user' using errcode = '42501';
    end if;
    return jsonb_build_object(
      'flow', v_intent.flow, 'action', v_intent.action,
      'provider', v_intent.provider, 'user_id', p_user_id,
      'principal_id', v_intent.principal_id, 'return_path', v_intent.return_path,
      'completed', true, 'idempotent', true
    );
  end if;
  if v_intent.status <> 'pending' or v_intent.expires_at <= now() then
    update accounts.oauth_intents set
      status = case when status = 'pending' then 'expired' else status end,
      updated_at = now()
    where id = v_intent.id;
    raise exception 'OAuth intent is no longer active' using errcode = '22023';
  end if;
  if v_intent.target_user_id is not null
     and v_intent.target_user_id <> p_user_id
     and v_intent.action <> 'reauth' then
    raise exception 'OAuth target user changed' using errcode = '42501';
  end if;
  select identity.provider_id into v_provider_subject
  from auth.identities identity
  where identity.user_id = p_user_id and identity.provider = v_provider
  order by identity.last_sign_in_at desc nulls last, identity.created_at desc
  limit 1;
  if v_provider_subject is null then
    raise exception 'OAuth identity was not linked' using errcode = 'P0002';
  end if;
  if (select count(*) from auth.identities identity
      where identity.user_id = p_user_id and identity.provider = v_provider) <> 1 then
    raise exception 'OAuth identity is ambiguous' using errcode = '23505';
  end if;
  v_principal_id := accounts.ensure_principal_for_user(
    p_user_id,
    case when v_intent.action = 'signup' then 'signup' else 'link' end
  );
  if v_intent.principal_id is not null and v_intent.principal_id <> v_principal_id then
    raise exception 'OAuth principal changed' using errcode = '42501';
  end if;
  perform public.roo_reconcile_auth_identity_links(p_user_id);
  if v_intent.action = 'link' and v_intent.reauth_grant_id is not null then
    update accounts.reauth_grants set used_at = now()
    where id = v_intent.reauth_grant_id
      and user_id = p_user_id and principal_id = v_principal_id
      and purpose = 'link_identity' and (provider is null or provider = v_provider)
      and used_at is null and expires_at > now();
    if not found then raise exception 'Recent authentication expired' using errcode = '42501'; end if;
  elsif v_intent.action = 'reauth' then
    if lower(btrim(coalesce(p_reauth_token_hash, ''))) !~ '^[0-9a-f]{64}$' then
      raise exception 'Reauthentication token is invalid' using errcode = '22023';
    end if;
    v_grant := public.roo_create_reauth_grant(
      p_user_id,
      lower(btrim(p_reauth_token_hash)),
      v_intent.reauth_purpose,
      case when v_intent.reauth_purpose = 'unlink_identity'
        then v_provider else null end
    );
  end if;
  update accounts.oauth_intents set
    claimed_user_id = p_user_id,
    principal_id = v_principal_id,
    provider_subject = v_provider_subject,
    status = 'completed', completed_at = now(), updated_at = now()
  where id = v_intent.id;
  if v_provider = 'discord' and p_guild_id ~ '^[0-9]{5,30}$' then
    v_discord := public.roo_refresh_discord_role_assignment(p_user_id, p_guild_id);
  end if;
  return jsonb_build_object(
    'flow', v_intent.flow, 'action', v_intent.action,
    'provider', v_provider, 'user_id', p_user_id,
    'principal_id', v_principal_id, 'provider_subject', v_provider_subject,
    'return_path', v_intent.return_path, 'completed', true,
    'reauth_grant', v_grant, 'discord_role', v_discord
  );
end;
$_$;
CREATE FUNCTION public.roo_finalize_oauth_intent_v2(p_token_hash text, p_user_id uuid, p_provider text, p_reauth_token_hash text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_result jsonb;
begin
  v_result := public.roo_finalize_oauth_intent(
    p_token_hash,
    p_user_id,
    p_provider,
    null,
    p_reauth_token_hash
  );
  return v_result || pg_catalog.jsonb_build_object(
    'discord_role',
    pg_catalog.jsonb_build_object(
      'queued', false,
      'reason', 'durable_projection'
    )
  );
end;
$$;
CREATE FUNCTION public.roo_find_verified_cms_asset(p_kind text, p_sha1 text, p_sha256 text) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $_$
 select coalesce(jsonb_agg(to_jsonb(a)),'[]'::jsonb) from (select * from cms.assets where p_kind in ('image','file') and p_sha1 ~ '^[0-9a-f]{40}$' and p_sha256 ~ '^[0-9a-f]{64}$' and legacy_sanity_asset_id like p_kind||'-'||p_sha1||'-%' and sha256=p_sha256 and migration_status='verified' and verified_at is not null order by legacy_sanity_asset_id limit 20) a;
$_$;
CREATE FUNCTION public.roo_get_cms_upload(p_upload_id uuid) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$ select migration.cms_upload_json(u) from cms.uploads u where upload_id=p_upload_id; $$;
CREATE FUNCTION public.roo_get_credential_operation(p_operation_key text) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select jsonb_build_object(
    'operation_key', operation.operation_key,
    'user_id', operation.user_id,
    'principal_id', operation.principal_id,
    'password_hash', operation.password_hash,
    'status', operation.status,
    'source_revision', operation.source_revision,
    'source_backend', operation.source_backend,
    'source_document_id', operation.source_document_id,
    'source_expected_revision', operation.source_expected_revision,
    'source_preconditions', operation.source_preconditions,
    'source_mutation', operation.source_mutation,
    'source_applied_revision', operation.source_applied_revision,
    'source_applied_at', operation.source_applied_at,
    'sessions_revoked_at', operation.sessions_revoked_at,
    'source_recovery_blocked', operation.source_recovery_blocked,
    'creator_legacy_sanity_id', creator.legacy_sanity_id,
    'attempt_count', operation.attempt_count
  )
  from accounts.credential_operations operation
  left join accounts.creator_profiles creator
    on creator.principal_id = operation.principal_id
  where operation.operation_key = p_operation_key;
$$;
CREATE FUNCTION public.roo_get_credential_operation_v2(p_operation_key text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
 perform migration.release_credential_mirror_wait(p_operation_key);
 return (select jsonb_build_object(
    'operation_key', operation.operation_key,
    'user_id', operation.user_id,
    'principal_id', operation.principal_id,
    'password_hash', operation.password_hash,
    'status', operation.status,
    'source_revision', operation.source_revision,
    'source_backend', case when operation.source_backend in ('sanity','supabase') then 'supabase' else operation.source_backend end,
    'source_document_id', operation.source_document_id,
    'source_expected_revision', operation.source_expected_revision,
    'source_preconditions', operation.source_preconditions,
    'source_mutation', operation.source_mutation,
    'source_applied_revision', operation.source_applied_revision,
    'source_applied_at', operation.source_applied_at,
    'sessions_revoked_at', operation.sessions_revoked_at,
    'source_recovery_blocked', operation.source_recovery_blocked,
    'source_recovery_blocked_at', operation.source_recovery_blocked_at,
    'creator_legacy_sanity_id', creator.legacy_sanity_id,
    'attempt_count', operation.attempt_count,
    'consecutive_error_count', operation.consecutive_error_count,
    'last_error_code', operation.last_error_code,
    'last_error', operation.last_error,
    'last_error_class', operation.last_error_class,
    'next_retry_at', operation.next_retry_at
  )
  from accounts.credential_operations operation
  left join accounts.creator_profiles creator
    on creator.principal_id = operation.principal_id
  where operation.operation_key = p_operation_key);
end;
$$;
CREATE FUNCTION public.roo_grant_account_role(p_user_id uuid, p_role text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_principal_id uuid;
begin
  select principal_id into v_principal_id from accounts.principal_auth_users where user_id=p_user_id;
  if v_principal_id is null then raise exception 'Account principal is missing' using errcode='22023'; end if;
  insert into accounts.account_roles(user_id,principal_id,role,source_backend) values(p_user_id,v_principal_id,p_role,'supabase') on conflict do nothing;
  return public.roo_account_by_user_id(p_user_id);
end;
$$;
CREATE FUNCTION public.roo_import_account(p_account jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_user_id uuid := (p_account->>'user_id')::uuid;
  v_email text := lower(btrim(p_account->>'primary_email'));
  v_role jsonb;
  v_alias jsonb;
  v_existing_user_id uuid;
  v_credential jsonb := p_account->'credential_migration';
  v_creator jsonb := p_account->'creator_profile';
  v_tourney jsonb := p_account->'tourney_account';
begin
  if v_user_id is null or v_email is null or v_email = '' then
    raise exception 'account import requires user_id and primary_email'
      using errcode = '22023';
  end if;
  insert into public.profiles (
    user_id,
    primary_email,
    display_name,
    status,
    legacy_sanity_id,
    source_revision,
    source_hash,
    source_backend,
    updated_at
  )
  values (
    v_user_id,
    v_email,
    coalesce(p_account->>'display_name', ''),
    coalesce(nullif(p_account->>'status', ''), 'active'),
    nullif(p_account->>'legacy_sanity_id', ''),
    nullif(p_account->>'source_revision', ''),
    nullif(p_account->>'source_hash', ''),
    'sanity',
    now()
  )
  on conflict (user_id) do update
  set
    primary_email = excluded.primary_email,
    display_name = excluded.display_name,
    status = excluded.status,
    legacy_sanity_id = coalesce(excluded.legacy_sanity_id, public.profiles.legacy_sanity_id),
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    source_backend = 'sanity',
    updated_at = now();
  for v_role in
    select value from jsonb_array_elements(coalesce(p_account->'roles', '[]'::jsonb))
  loop
    insert into accounts.account_roles (
      user_id,
      role,
      source_backend,
      legacy_sanity_id
    )
    values (
      v_user_id,
      trim(both '"' from v_role::text),
      'sanity',
      nullif(p_account->>'legacy_sanity_id', '')
    )
    on conflict (user_id, role) do nothing;
  end loop;
  for v_alias in
    select value from jsonb_array_elements(coalesce(p_account->'aliases', '[]'::jsonb))
  loop
    select user_id
    into v_existing_user_id
    from accounts.login_aliases
    where alias_type = v_alias->>'type'
      and normalized_value = lower(btrim(v_alias->>'value'));
    if v_existing_user_id is not null and v_existing_user_id <> v_user_id then
      raise exception 'account alias is already assigned'
        using errcode = '23505';
    end if;
    insert into accounts.login_aliases (
      user_id,
      alias_type,
      normalized_value,
      verified,
      legacy_sanity_id,
      updated_at
    )
    values (
      v_user_id,
      v_alias->>'type',
      lower(btrim(v_alias->>'value')),
      coalesce((v_alias->>'verified')::boolean, false),
      nullif(p_account->>'legacy_sanity_id', ''),
      now()
    )
    on conflict (alias_type, normalized_value) do update
    set
      verified = accounts.login_aliases.verified or excluded.verified,
      legacy_sanity_id = coalesce(
        accounts.login_aliases.legacy_sanity_id,
        excluded.legacy_sanity_id
      ),
      updated_at = now();
  end loop;
  if v_credential is not null and jsonb_typeof(v_credential) = 'object' then
    insert into accounts.credential_migrations (
      user_id,
      legacy_sanity_id,
      legacy_source,
      credential_kind,
      status,
      source_revision,
      imported_at,
      upgraded_at,
      updated_at
    )
    values (
      v_user_id,
      nullif(v_credential->>'legacy_sanity_id', ''),
      v_credential->>'legacy_source',
      v_credential->>'credential_kind',
      v_credential->>'status',
      nullif(v_credential->>'source_revision', ''),
      case when v_credential->>'status' = 'imported' then now() else null end,
      case when v_credential->>'status' = 'upgraded' then now() else null end,
      now()
    )
    on conflict (user_id) do update
    set
      legacy_sanity_id = coalesce(
        excluded.legacy_sanity_id,
        accounts.credential_migrations.legacy_sanity_id
      ),
      legacy_source = excluded.legacy_source,
      credential_kind = excluded.credential_kind,
      status = excluded.status,
      source_revision = excluded.source_revision,
      imported_at = coalesce(
        accounts.credential_migrations.imported_at,
        excluded.imported_at
      ),
      upgraded_at = coalesce(
        accounts.credential_migrations.upgraded_at,
        excluded.upgraded_at
      ),
      updated_at = now();
  end if;
  if v_creator is not null and jsonb_typeof(v_creator) = 'object' then
    insert into accounts.creator_profiles (
      user_id,
      referral_code,
      paypal_email,
      contact_discord,
      contact_telegram,
      contact_phone,
      commission_basis_points,
      discount_basis_points,
      successful_referrals,
      payout_details,
      accounting_totals,
      active,
      legacy_sanity_id,
      source_revision,
      source_hash,
      updated_at
    )
    values (
      v_user_id,
      lower(btrim(v_creator->>'referral_code')),
      nullif(lower(btrim(v_creator->>'paypal_email')), ''),
      nullif(v_creator->>'contact_discord', ''),
      nullif(v_creator->>'contact_telegram', ''),
      nullif(v_creator->>'contact_phone', ''),
      coalesce((v_creator->>'commission_basis_points')::integer, 1000),
      coalesce((v_creator->>'discount_basis_points')::integer, 0),
      coalesce((v_creator->>'successful_referrals')::integer, 0),
      coalesce(v_creator->'payout_details', '{}'::jsonb),
      coalesce(v_creator->'accounting_totals', '{}'::jsonb),
      coalesce((v_creator->>'active')::boolean, true),
      nullif(v_creator->>'legacy_sanity_id', ''),
      nullif(v_creator->>'source_revision', ''),
      nullif(v_creator->>'source_hash', ''),
      now()
    )
    on conflict (user_id) do update
    set
      referral_code = excluded.referral_code,
      paypal_email = excluded.paypal_email,
      contact_discord = excluded.contact_discord,
      contact_telegram = excluded.contact_telegram,
      contact_phone = excluded.contact_phone,
      commission_basis_points = excluded.commission_basis_points,
      discount_basis_points = excluded.discount_basis_points,
      successful_referrals = excluded.successful_referrals,
      payout_details = excluded.payout_details,
      accounting_totals = excluded.accounting_totals,
      active = excluded.active,
      legacy_sanity_id = excluded.legacy_sanity_id,
      source_revision = excluded.source_revision,
      source_hash = excluded.source_hash,
      updated_at = now();
  end if;
  if v_tourney is not null and jsonb_typeof(v_tourney) = 'object' then
    insert into accounts.tourney_accounts (
      user_id,
      username,
      role,
      active,
      credential_version,
      legacy_sanity_id,
      source_revision,
      source_hash,
      legacy_payload,
      updated_at
    )
    values (
      v_user_id,
      lower(btrim(v_tourney->>'username')),
      v_tourney->>'role',
      coalesce((v_tourney->>'active')::boolean, true),
      coalesce(nullif(v_tourney->>'credential_version', ''), '1'),
      nullif(v_tourney->>'legacy_sanity_id', ''),
      nullif(v_tourney->>'source_revision', ''),
      nullif(v_tourney->>'source_hash', ''),
      coalesce(v_tourney->'legacy_payload', '{}'::jsonb),
      now()
    )
    on conflict (user_id) do update
    set
      username = excluded.username,
      role = excluded.role,
      active = excluded.active,
      credential_version = excluded.credential_version,
      legacy_sanity_id = excluded.legacy_sanity_id,
      source_revision = excluded.source_revision,
      source_hash = excluded.source_hash,
      legacy_payload = excluded.legacy_payload,
      updated_at = now();
  end if;
  return jsonb_build_object('user_id', v_user_id, 'imported', true);
end;
$$;
CREATE FUNCTION public.roo_import_account_v2(p_account jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_result jsonb; v_user_id uuid := (p_account->>'user_id')::uuid; v_active boolean;
begin
  v_result := public.roo_import_account(p_account);
  if jsonb_typeof(p_account->'tourney_account') = 'object' then
    v_active := coalesce((p_account#>>'{tourney_account,active}')::boolean, true);
    update accounts.tourney_accounts set
      lifecycle_status = case when v_active then 'approved' else 'disabled' end,
      active = v_active, updated_at = now()
    where user_id = v_user_id;
  end if;
  perform public.roo_reconcile_auth_identity_links(v_user_id);
  return v_result;
end;
$$;
CREATE FUNCTION public.roo_import_and_project_commerce_shadow_batch(p_documents jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    SET statement_timeout TO '20s'
    AS $$
declare
  v_import jsonb;
  v_projection jsonb;
begin
  v_import := public.roo_import_commerce_shadow_batch(p_documents);
  v_projection := public.roo_refresh_operational_shadow();
  return jsonb_build_object(
    'import', v_import,
    'projection', v_projection
  );
end;
$$;
CREATE FUNCTION public.roo_import_commerce_shadow_batch(p_documents jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_item jsonb;
  v_payload jsonb;
  v_type text;
begin
  if jsonb_typeof(p_documents) <> 'array' then
    raise exception 'p_documents must be a JSON array'
      using errcode = '22023';
  end if;
  for v_item in select value from jsonb_array_elements(p_documents)
  loop
    v_payload := v_item->'payload';
    v_type := coalesce(v_item->>'document_type', v_payload->>'_type');
    if v_type is null
      or not (v_type = any(migration.commerce_shadow_document_types())) then
      raise exception 'document type is outside the commerce shadow scope: %',
        coalesce(v_type, '') using errcode = '22023';
    end if;
  end loop;
  return public.roo_import_shadow_batch(p_documents);
end;
$$;
CREATE FUNCTION public.roo_import_shadow_batch(p_documents jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_item jsonb;
  v_payload jsonb;
  v_id text;
  v_type text;
  v_hash text;
  v_applied integer;
  v_imported integer := 0;
  v_skipped_stale integer := 0;
begin
  if jsonb_typeof(p_documents) <> 'array' then
    raise exception 'p_documents must be a JSON array'
      using errcode = '22023';
  end if;
  for v_item in
    select value from jsonb_array_elements(p_documents)
  loop
    v_payload := v_item->'payload';
    v_id := coalesce(v_item->>'legacy_sanity_id', v_payload->>'_id');
    v_type := coalesce(v_item->>'document_type', v_payload->>'_type');
    v_hash := v_item->>'source_hash';
    if v_id is null or v_type is null or v_payload is null then
      raise exception 'shadow document is missing id, type, or payload'
        using errcode = '22023';
    end if;
    if v_payload->>'_id' <> v_id or v_payload->>'_type' <> v_type then
      raise exception 'shadow document identity mismatch for %', v_id
        using errcode = '22023';
    end if;
    if v_hash is null or v_hash !~ '^[0-9a-f]{64}$' then
      raise exception 'shadow document hash is invalid for %', v_id
        using errcode = '22023';
    end if;
    insert into migration.source_documents (
      legacy_sanity_id,
      document_type,
      source_revision,
      source_hash,
      payload,
      source_created_at,
      source_updated_at,
      first_seen_at,
      last_seen_at,
      operational_imported,
      cms_imported,
      tombstoned,
      tombstoned_at
    )
    values (
      v_id,
      v_type,
      coalesce(v_item->>'source_revision', v_payload->>'_rev'),
      v_hash,
      v_payload,
      nullif(
        coalesce(v_item->>'source_created_at', v_payload->>'_createdAt'),
        ''
      )::timestamptz,
      nullif(
        coalesce(v_item->>'source_updated_at', v_payload->>'_updatedAt'),
        ''
      )::timestamptz,
      now(),
      now(),
      coalesce((v_item->>'operational_imported')::boolean, false),
      coalesce((v_item->>'cms_imported')::boolean, false),
      false,
      null
    )
    on conflict (legacy_sanity_id) do update
    set
      document_type = excluded.document_type,
      source_revision = excluded.source_revision,
      source_hash = excluded.source_hash,
      payload = excluded.payload,
      source_created_at = excluded.source_created_at,
      source_updated_at = excluded.source_updated_at,
      last_seen_at = now(),
      operational_imported = migration.source_documents.operational_imported
        or excluded.operational_imported,
      cms_imported = migration.source_documents.cms_imported
        or excluded.cms_imported,
      tombstoned = false,
      tombstoned_at = null
    where
      (
        excluded.source_updated_at is null
        and migration.source_documents.source_updated_at is null
        and migration.source_documents.tombstoned_at is null
      )
      or (
        excluded.source_updated_at is not null
        and (
          migration.source_documents.source_updated_at is null
          or excluded.source_updated_at >= migration.source_documents.source_updated_at
        )
        and (
          migration.source_documents.tombstoned_at is null
          or excluded.source_updated_at > migration.source_documents.tombstoned_at
        )
      );
    get diagnostics v_applied = row_count;
    if v_applied = 1 then
      perform cms.sync_document_from_source(v_payload, v_hash);
      v_imported := v_imported + 1;
    else
      v_skipped_stale := v_skipped_stale + 1;
    end if;
  end loop;
  return jsonb_build_object(
    'imported', v_imported,
    'skipped_stale', v_skipped_stale
  );
end;
$_$;
CREATE FUNCTION public.roo_import_tourney_player_account(p_account jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_user_id uuid := (p_account->>'user_id')::uuid;
  v_auth_email text := lower(btrim(p_account->>'auth_email'));
  v_login_email text := lower(btrim(p_account->>'login_email'));
  v_username text := lower(btrim(p_account->>'username'));
  v_player_id text := btrim(p_account->>'player_id');
  v_version text := coalesce(nullif(p_account->>'credential_version', ''), '1');
  v_source_hash text := lower(btrim(p_account->>'source_hash'));
  v_base_username text;
begin
  if v_user_id is null
     or v_auth_email = ''
     or v_login_email = ''
     or v_username = ''
     or v_player_id = ''
     or v_source_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'tourney player account is invalid'
      using errcode = '22023';
  end if;
  -- Only the generated eight-hex-digit suffix is stripped. A username without one
  -- yields itself, so the alias insert below collapses into the same row rather
  -- than duplicating it.
  v_base_username := lower(btrim(regexp_replace(v_username, '-[0-9a-f]{8}$', '')));
  if v_base_username = '' or char_length(v_base_username) > 254 then
    v_base_username := null;
  end if;
  insert into public.profiles (
    user_id,
    primary_email,
    display_name,
    status,
    legacy_sanity_id,
    source_hash,
    source_backend,
    updated_at
  )
  values (
    v_user_id,
    v_auth_email,
    coalesce(nullif(p_account->>'display_name', ''), v_username),
    case when coalesce(p_account->>'status', 'pending') in ('approved', 'pending')
      then 'active' else 'disabled' end,
    v_player_id,
    v_source_hash,
    'sanity',
    now()
  )
  on conflict (user_id) do update
  set
    display_name = excluded.display_name,
    status = excluded.status,
    legacy_sanity_id = excluded.legacy_sanity_id,
    source_hash = excluded.source_hash,
    updated_at = now();
  insert into accounts.account_roles (
    user_id, role, source_backend, legacy_sanity_id, source_hash, backend_owner
  )
  values (v_user_id, 'tourney_player', 'sanity', v_player_id, v_source_hash, 'sanity')
  on conflict (user_id, role) do update
  set source_hash = excluded.source_hash, backend_owner = 'sanity';
  insert into accounts.login_aliases (
    user_id,
    alias_type,
    normalized_value,
    verified,
    legacy_sanity_id,
    source_hash,
    backend_owner,
    updated_at
  )
  values
    (v_user_id, 'tourney_username', v_username, true, v_player_id, v_source_hash, 'sanity', now()),
    (v_user_id, 'tourney_email', v_login_email, true, v_player_id, v_source_hash, 'sanity', now())
  on conflict (alias_type, normalized_value) do update
  set
    verified = true,
    source_hash = excluded.source_hash,
    backend_owner = 'sanity',
    updated_at = now()
  where accounts.login_aliases.user_id = excluded.user_id;
  -- Claimed separately from the pair above so a collision cannot abort the import:
  -- the `where` clause on that ON CONFLICT leaves a row owned by another user
  -- unchanged, and a zero-row update there would be indistinguishable from success.
  -- Here the base alias is genuinely optional, so skipping it must be silent.
  if v_base_username is not null and v_base_username <> v_username then
    insert into accounts.login_aliases (
      user_id,
      alias_type,
      normalized_value,
      verified,
      legacy_sanity_id,
      source_hash,
      backend_owner,
      updated_at
    )
    values (
      v_user_id, 'tourney_username', v_base_username, true,
      v_player_id, v_source_hash, 'sanity', now()
    )
    on conflict (alias_type, normalized_value) do update
    set
      verified = true,
      source_hash = excluded.source_hash,
      backend_owner = 'sanity',
      updated_at = now()
    where accounts.login_aliases.user_id = excluded.user_id;
  end if;
  insert into accounts.credential_migrations (
    user_id,
    legacy_sanity_id,
    legacy_source,
    credential_kind,
    status,
    source_hash,
    backend_owner,
    imported_at,
    updated_at
  )
  values (
    v_user_id,
    v_player_id,
    'tourney',
    'bcrypt',
    'imported',
    v_source_hash,
    'sanity',
    now(),
    now()
  )
  on conflict (user_id) do update
  set
    credential_kind = 'bcrypt',
    status = 'imported',
    source_hash = excluded.source_hash,
    backend_owner = 'sanity',
    imported_at = coalesce(accounts.credential_migrations.imported_at, now()),
    updated_at = now();
  insert into accounts.tourney_accounts (
    user_id,
    username,
    role,
    active,
    credential_version,
    legacy_sanity_id,
    source_hash,
    legacy_payload,
    backend_owner,
    updated_at
  )
  values (
    v_user_id,
    v_username,
    'tourney_player',
    coalesce(p_account->>'status', 'pending') = 'approved',
    v_version,
    v_player_id,
    v_source_hash,
    coalesce(p_account->'legacy_payload', '{}'::jsonb),
    'sanity',
    now()
  )
  on conflict (user_id) do update
  set
    username = excluded.username,
    active = excluded.active,
    credential_version = excluded.credential_version,
    legacy_sanity_id = excluded.legacy_sanity_id,
    source_hash = excluded.source_hash,
    legacy_payload = excluded.legacy_payload,
    backend_owner = 'sanity',
    updated_at = now();
  return jsonb_build_object('user_id', v_user_id, 'imported', true);
end;
$_$;
CREATE FUNCTION public.roo_import_tourney_player_account_v2(p_account jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_result jsonb;
  v_user_id uuid := (p_account->>'user_id')::uuid;
  v_player_id text := btrim(p_account->>'player_id');
  v_status text := lower(coalesce(p_account->>'status', 'pending'));
  v_source_hash text := lower(btrim(p_account->>'source_hash'));
  v_version_text text := coalesce(nullif(p_account->>'credential_version', ''), '1');
  v_version bigint;
  v_existing accounts.tourney_accounts%rowtype;
begin
  if v_player_id = ''
     or coalesce(v_source_hash, '') !~ '^[0-9a-f]{64}$'
     or v_version_text !~ '^[0-9]+$'
     or v_status not in ('pending','approved','denied','withdrawn','removed','disabled') then
    raise exception 'tourney player account version is invalid' using errcode = '22023';
  end if;
  v_version := v_version_text::bigint;
  if v_version < 1 then
    raise exception 'tourney player account version is invalid' using errcode = '22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('tourney-player-import:' || v_player_id, 0)
  );
  select * into v_existing
  from accounts.tourney_accounts account
  where account.user_id = v_user_id
     or account.legacy_sanity_id = v_player_id
  order by (account.user_id = v_user_id) desc
  limit 1
  for update;
  if found then
    if v_existing.credential_version !~ '^[0-9]+$' then
      raise exception 'stored tourney player account version is invalid' using errcode = '22023';
    end if;
    if v_existing.credential_version::bigint > v_version
       or (
         v_existing.credential_version::bigint = v_version
         and (
           v_existing.lifecycle_status <> v_status
           or v_existing.source_hash is distinct from v_source_hash
         )
       ) then
      return jsonb_build_object(
        'user_id', v_existing.user_id,
        'imported', false,
        'stale', true,
        'credential_version', v_existing.credential_version,
        'lifecycle_status', v_existing.lifecycle_status
      );
    end if;
  end if;
  v_result := public.roo_import_tourney_player_account(p_account);
  update accounts.tourney_accounts account
  set lifecycle_status = v_status,
      active = v_status = 'approved',
      updated_at = now()
  where account.user_id = v_user_id
    and account.credential_version = v_version_text;
  perform public.roo_reconcile_auth_identity_links(v_user_id);
  return v_result || jsonb_build_object(
    'stale', false,
    'credential_version', v_version_text,
    'lifecycle_status', v_status
  );
end;
$_$;
CREATE FUNCTION public.roo_link_domain_discord_identity(p_principal_id uuid, p_domain text, p_provider_subject text, p_provider_email text DEFAULT NULL::text, p_metadata jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select public.roo_link_domain_social_identity(
    p_principal_id, p_domain, 'discord', p_provider_subject,
    p_provider_email, p_metadata
  );
$$;
CREATE FUNCTION public.roo_link_domain_social_identity(p_principal_id uuid, p_domain text, p_provider text, p_provider_subject text, p_provider_email text DEFAULT NULL::text, p_metadata jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_domain text := lower(btrim(coalesce(p_domain, '')));
  v_provider text := lower(btrim(coalesce(p_provider, '')));
  v_subject text := btrim(coalesce(p_provider_subject, ''));
  v_email text := nullif(lower(btrim(coalesce(p_provider_email, ''))), '');
  v_user_id uuid;
  v_linked integer := 0;
begin
  if p_principal_id is null
     or v_domain not in ('referral', 'tourney')
     or v_provider not in ('google', 'discord')
     or (v_provider = 'discord' and v_subject !~ '^[0-9]{5,30}$')
     or (v_provider = 'google'
         and (char_length(v_subject) < 1 or char_length(v_subject) > 255
              or v_subject ~ '[[:space:]]')) then
    raise exception 'Social link request is invalid' using errcode = '22023';
  end if;
  if v_domain = 'tourney' then
    select tourney.user_id into v_user_id
    from accounts.tourney_accounts tourney
    where tourney.principal_id = p_principal_id
    limit 1;
  else
    select creator.user_id into v_user_id
    from accounts.creator_profiles creator
    where creator.principal_id = p_principal_id
    limit 1;
  end if;
  if v_user_id is null then
    raise exception 'Account was not found in the % domain', v_domain
      using errcode = 'P0002';
  end if;
  -- Scoped to this provider. A principal holding a Discord link in this domain
  -- must still be able to add a Google one; only a second account of the SAME
  -- provider is refused, which is what identity_links_one_social_provider_per_*
  -- enforces at the index level.
  if exists (
    select 1 from accounts.identity_links link
    where link.principal_id = p_principal_id
      and link.domain = v_domain
      and link.provider = v_provider
      and link.provider_subject <> v_subject
  ) then
    return jsonb_build_object(
      'linked', false,
      'reason', case
        when v_provider = 'google' then 'another_google_already_linked'
        else 'another_discord_already_linked'
      end,
      'domain', v_domain,
      'provider', v_provider
    );
  end if;
  insert into accounts.identity_links (
    user_id, principal_id, provider, provider_subject, provider_email,
    email_verified, linked_at, last_seen_at, metadata, backend_owner, domain
  )
  values (
    v_user_id, p_principal_id, v_provider, v_subject, v_email,
    false, now(), now(), coalesce(p_metadata, '{}'::jsonb),
    v_domain || '_link', v_domain
  )
  on conflict (domain, provider, provider_subject) do update set
    user_id = excluded.user_id,
    provider_email = coalesce(excluded.provider_email, accounts.identity_links.provider_email),
    last_seen_at = now(),
    metadata = excluded.metadata,
    backend_owner = excluded.backend_owner
  where accounts.identity_links.principal_id = excluded.principal_id;
  get diagnostics v_linked = row_count;
  if v_linked = 0 then
    return jsonb_build_object(
      'linked', false,
      'reason', case
        when v_provider = 'google' then 'google_belongs_to_another_account'
        else 'discord_belongs_to_another_account'
      end,
      'domain', v_domain,
      'provider', v_provider
    );
  end if;
  return jsonb_build_object(
    'linked', true,
    'principal_id', p_principal_id,
    'user_id', v_user_id,
    'provider', v_provider,
    'provider_subject', v_subject,
    'domain', v_domain
  );
end;
$_$;
CREATE FUNCTION public.roo_link_tourney_discord_identity(p_principal_id uuid, p_provider_subject text, p_provider_email text DEFAULT NULL::text, p_metadata jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select public.roo_link_domain_social_identity(
    p_principal_id, 'tourney', 'discord', p_provider_subject,
    p_provider_email, p_metadata
  );
$$;
CREATE FUNCTION public.roo_list_credential_recovery(p_limit integer DEFAULT 10) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_result jsonb;
  v_operation_key text;
begin
  for v_operation_key in
    select operation.operation_key
    from accounts.principals principal
    join accounts.credential_operations operation
      on operation.principal_id = principal.id
    left join auth.users auth_user on auth_user.id = operation.user_id
    where (
      operation.status = 'auth_applied'
      and operation.sessions_revoked_at is null
    ) or (
      operation.status = 'prepared'
      and auth_user.encrypted_password = operation.password_hash
    )
    order by operation.created_at
    for update of principal skip locked
    limit greatest(1, least(coalesce(p_limit, 10), 25))
  loop
    perform public.roo_mark_credential_operation(
      v_operation_key,
      'auth_applied',
      null
    );
  end loop;
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'operation_key', operation.operation_key,
        'user_id', operation.user_id,
        'principal_id', operation.principal_id,
        'password_hash', operation.password_hash,
        'status', operation.status,
        'source_revision', operation.source_revision,
        'source_backend', operation.source_backend,
        'source_document_id', operation.source_document_id,
        'source_expected_revision', operation.source_expected_revision,
        'source_preconditions', operation.source_preconditions,
        'source_mutation', operation.source_mutation,
        'source_applied_revision', operation.source_applied_revision,
        'source_applied_at', operation.source_applied_at,
        'sessions_revoked_at', operation.sessions_revoked_at,
        'source_recovery_blocked', operation.source_recovery_blocked,
        'creator_legacy_sanity_id', creator.legacy_sanity_id,
        'attempt_count', operation.attempt_count
      )
      order by operation.created_at
    ),
    '[]'::jsonb
  )
  into v_result
  from (
    select candidate.*
    from accounts.credential_operations candidate
    where candidate.status in ('prepared', 'auth_applied')
      and not candidate.source_recovery_blocked
    order by candidate.created_at
    for update skip locked
    limit greatest(1, least(coalesce(p_limit, 10), 25))
  ) operation
  left join accounts.creator_profiles creator
    on creator.principal_id = operation.principal_id;
  return v_result;
end;
$$;
CREATE FUNCTION public.roo_list_credential_recovery_v2(p_limit integer DEFAULT 10) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_result jsonb;
  v_operation_key text;
begin
  perform migration.release_credential_mirror_wait(null);
  update accounts.credential_operations operation
  set
    source_recovery_blocked = true,
    source_recovery_blocked_at = coalesce(
      operation.source_recovery_blocked_at,
      now()
    ),
    next_retry_at = null,
    last_error_code = coalesce(
      operation.last_error_code,
      'CREDENTIAL_RECOVERY_ATTEMPT_LIMIT'
    ),
    last_error = coalesce(
      operation.last_error,
      'Credential recovery reached the automatic attempt limit.'
    ),
    last_error_class = coalesce(operation.last_error_class, 'transient'),
    updated_at = now()
  where operation.status in ('prepared', 'auth_applied')
    and not operation.source_recovery_blocked
    and operation.attempt_count >= 6;
  for v_operation_key in
    select operation.operation_key
    from accounts.principals principal
    join accounts.credential_operations operation
      on operation.principal_id = principal.id
    left join auth.users auth_user on auth_user.id = operation.user_id
    where not operation.source_recovery_blocked
      and operation.attempt_count < 6
      and (
        operation.next_retry_at is null
        or operation.next_retry_at <= now()
      )
      and (
        (
          operation.status = 'auth_applied'
          and operation.sessions_revoked_at is null
        ) or (
          operation.status = 'prepared'
          and auth_user.encrypted_password = operation.password_hash
        )
      )
    order by operation.created_at
    for update of principal skip locked
    limit greatest(1, least(coalesce(p_limit, 10), 25))
  loop
    perform public.roo_mark_credential_operation_v2(
      v_operation_key,
      'auth_applied',
      null
    );
  end loop;
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'operation_key', operation.operation_key,
        'user_id', operation.user_id,
        'principal_id', operation.principal_id,
        'password_hash', operation.password_hash,
        'status', operation.status,
        'source_revision', operation.source_revision,
        'source_backend', case when operation.source_backend in ('sanity','supabase') then 'supabase' else operation.source_backend end,
        'source_document_id', operation.source_document_id,
        'source_expected_revision', operation.source_expected_revision,
        'source_preconditions', operation.source_preconditions,
        'source_mutation', operation.source_mutation,
        'source_applied_revision', operation.source_applied_revision,
        'source_applied_at', operation.source_applied_at,
        'sessions_revoked_at', operation.sessions_revoked_at,
        'source_recovery_blocked', operation.source_recovery_blocked,
        'source_recovery_blocked_at', operation.source_recovery_blocked_at,
        'creator_legacy_sanity_id', creator.legacy_sanity_id,
        'attempt_count', operation.attempt_count,
        'consecutive_error_count', operation.consecutive_error_count,
        'last_error_code', operation.last_error_code,
        'last_error', operation.last_error,
        'last_error_class', operation.last_error_class,
        'next_retry_at', operation.next_retry_at
      )
      order by operation.created_at
    ),
    '[]'::jsonb
  )
  into v_result
  from (
    select candidate.*
    from accounts.credential_operations candidate
    where candidate.status in ('prepared', 'auth_applied')
      and not candidate.source_recovery_blocked
      and candidate.attempt_count < 6
      and (
        candidate.next_retry_at is null
        or candidate.next_retry_at <= now()
      )
    order by candidate.created_at
    for update skip locked
    limit greatest(1, least(coalesce(p_limit, 10), 25))
  ) operation
  left join accounts.creator_profiles creator
    on creator.principal_id = operation.principal_id;
  return v_result;
end;
$$;
CREATE FUNCTION public.roo_list_email_dispatch_recovery_bookings(p_dispatch_kind text, p_now timestamp with time zone DEFAULT now(), p_limit integer DEFAULT 20) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select coalesce(jsonb_agg(candidate.legacy_sanity_id order by candidate.updated_at), '[]'::jsonb)
  from (
    select distinct on (booking.legacy_sanity_id)
      booking.legacy_sanity_id,
      dispatch.updated_at
    from commerce.email_dispatches dispatch
    join commerce.bookings booking on booking.id = dispatch.booking_id
    join migration.source_documents source
      on source.legacy_sanity_id = booking.legacy_sanity_id
    where dispatch.dispatch_kind = lower(btrim(p_dispatch_kind))
      and not source.tombstoned
      and dispatch.status <> 'historical_unknown'
      and (dispatch.dispatch_kind <> 'booking_confirmation'
        or not commerce.booking_confirmation_is_inactive(booking.id)
        or dispatch.status = 'sent')
      and (
        (
          dispatch.status in ('pending', 'retry')
          and coalesce(dispatch.next_attempt_at, '-infinity'::timestamptz)
            <= coalesce(p_now, now())
        )
        or (
          dispatch.status = 'sending'
          and dispatch.lease_expires_at <= coalesce(p_now, now())
        )
        or (
          dispatch.dispatch_kind = 'booking_confirmation'
          and dispatch.status = 'failed' and dispatch.last_error_code = 'booking_inactive'
        )
        or (
          dispatch.status = 'sent'
          and (
            case dispatch.dispatch_kind
              when 'booking_confirmation' then
                case dispatch.recipient_type
                  when 'customer' then nullif(source.payload->>'emailDispatchClientSentAt', '')
                  else nullif(source.payload->>'emailDispatchOwnerSentAt', '')
                end
              else
                case dispatch.recipient_type
                  when 'customer' then nullif(source.payload->>'recoveryClientNotifiedAt', '')
                  else nullif(source.payload->>'recoveryOwnerNotifiedAt', '')
                end
            end
          ) is null
        )
      )
    order by booking.legacy_sanity_id, dispatch.updated_at
    limit greatest(1, least(coalesce(p_limit, 20), 100))
  ) candidate;
$$;
CREATE FUNCTION public.roo_mark_cms_upload_staging_cleaned(p_upload_id uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v cms.uploads%rowtype;
begin
 update cms.uploads set staging_cleaned_at=coalesce(staging_cleaned_at,now()) where upload_id=p_upload_id and expires_at<now()-interval '1 day' and staging_bucket='cms-upload-staging' and staging_path='uploads/'||upload_id::text returning * into v;
 if not found then raise exception 'CMS_UPLOAD_CLEANUP_NOT_ELIGIBLE' using errcode='55000'; end if;
 return migration.cms_upload_json(v);
end;
$$;
CREATE FUNCTION public.roo_mark_credential_operation(p_operation_key text, p_status text, p_error_code text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_principal_id uuid;
  v_version bigint;
  v_row accounts.credential_operations%rowtype;
begin
  if p_status not in ('auth_applied', 'mirrored', 'failed') then
    raise exception 'Credential status is invalid'
      using errcode = '22023';
  end if;
  select operation.principal_id
  into v_principal_id
  from accounts.credential_operations operation
  where operation.operation_key = p_operation_key;
  if not found then
    raise exception 'Credential operation was not found'
      using errcode = 'P0002';
  end if;
  select principal.session_version
  into v_version
  from accounts.principals principal
  where principal.id = v_principal_id
  for update;
  if not found then
    raise exception 'Credential principal was not found'
      using errcode = 'P0002';
  end if;
  select *
  into v_row
  from accounts.credential_operations operation
  where operation.operation_key = p_operation_key
  for update;
  if v_row.principal_id is distinct from v_principal_id then
    raise exception 'Credential operation principal changed'
      using errcode = 'PT409';
  end if;
  if v_row.status = 'mirrored' then
    return jsonb_build_object(
      'id', v_row.id,
      'status', v_row.status,
      'session_version', v_version,
      'idempotent', true
    );
  end if;
  if v_row.status = 'auth_applied' and p_status = 'auth_applied' then
    if v_row.sessions_revoked_at is null then
      update accounts.principals principal
      set
        session_version = principal.session_version + 1,
        updated_at = now()
      where principal.id = v_principal_id
        and principal.status = 'active'
      returning principal.session_version into v_version;
      if v_version is null then
        raise exception 'Active principal was not found'
          using errcode = 'P0002';
      end if;
      delete from auth.sessions session
      where session.user_id in (
        select mapping.user_id
        from accounts.principal_auth_users mapping
        where mapping.principal_id = v_principal_id
      );
      update accounts.credential_operations operation
      set
        sessions_revoked_at = now(),
        updated_at = now()
      where operation.id = v_row.id
      returning * into v_row;
    end if;
    perform public.roo_complete_credential_migration(v_row.user_id);
    return jsonb_build_object(
      'id', v_row.id,
      'status', v_row.status,
      'session_version', v_version,
      'idempotent', true
    );
  end if;
  if p_status = 'mirrored'
     or (p_status = 'failed' and v_row.status <> 'prepared')
     or v_row.status not in ('prepared', 'auth_applied') then
    raise exception 'Credential status transition is invalid'
      using errcode = '55000';
  end if;
  update accounts.credential_operations operation
  set
    status = p_status,
    attempt_count = operation.attempt_count + 1,
    last_error_code = nullif(left(coalesce(p_error_code, ''), 128), ''),
    auth_applied_at = case
      when p_status = 'auth_applied'
        then coalesce(operation.auth_applied_at, now())
      else operation.auth_applied_at
    end,
    updated_at = now()
  where operation.id = v_row.id
  returning * into v_row;
  if p_status = 'auth_applied' then
    update accounts.principals principal
    set
      session_version = principal.session_version + 1,
      updated_at = now()
    where principal.id = v_principal_id
      and principal.status = 'active'
    returning principal.session_version into v_version;
    if v_version is null then
      raise exception 'Active principal was not found'
        using errcode = 'P0002';
    end if;
    delete from auth.sessions session
    where session.user_id in (
      select mapping.user_id
      from accounts.principal_auth_users mapping
      where mapping.principal_id = v_principal_id
    );
    update accounts.credential_operations operation
    set
      sessions_revoked_at = now(),
      updated_at = now()
    where operation.id = v_row.id
    returning * into v_row;
    perform public.roo_complete_credential_migration(v_row.user_id);
  end if;
  return jsonb_build_object(
    'id', v_row.id,
    'status', v_row.status,
    'session_version', v_version,
    'idempotent', false
  );
end;
$$;
CREATE FUNCTION public.roo_mark_credential_operation_v2(p_operation_key text, p_status text, p_error_code text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_principal_id uuid;
  v_version bigint;
  v_row accounts.credential_operations%rowtype;
begin
  if p_status not in ('auth_applied', 'mirrored', 'failed') then
    raise exception 'Credential status is invalid'
      using errcode = '22023';
  end if;
  select operation.principal_id
  into v_principal_id
  from accounts.credential_operations operation
  where operation.operation_key = p_operation_key;
  if not found then
    raise exception 'Credential operation was not found'
      using errcode = 'P0002';
  end if;
  select principal.session_version
  into v_version
  from accounts.principals principal
  where principal.id = v_principal_id
  for update;
  if not found then
    raise exception 'Credential principal was not found'
      using errcode = 'P0002';
  end if;
  select *
  into v_row
  from accounts.credential_operations operation
  where operation.operation_key = p_operation_key
  for update;
  if v_row.principal_id is distinct from v_principal_id then
    raise exception 'Credential operation principal changed'
      using errcode = '55000';
  end if;
  if v_row.status = 'mirrored' then
    return jsonb_build_object(
      'id', v_row.id,
      'status', v_row.status,
      'session_version', v_version,
      'idempotent', true
    );
  end if;
  if v_row.status = 'auth_applied' and p_status = 'auth_applied' then
    if v_row.sessions_revoked_at is null then
      update accounts.principals principal
      set
        session_version = principal.session_version + 1,
        updated_at = now()
      where principal.id = v_principal_id
        and principal.status = 'active'
      returning principal.session_version into v_version;
      if v_version is null then
        raise exception 'Active principal was not found'
          using errcode = 'P0002';
      end if;
      delete from auth.sessions session
      where session.user_id in (
        select mapping.user_id
        from accounts.principal_auth_users mapping
        where mapping.principal_id = v_principal_id
      );
      update accounts.credential_operations operation
      set
        sessions_revoked_at = now(),
        updated_at = now()
      where operation.id = v_row.id
      returning * into v_row;
    end if;
    perform public.roo_complete_credential_migration(v_row.user_id);
    return jsonb_build_object(
      'id', v_row.id,
      'status', v_row.status,
      'session_version', v_version,
      'idempotent', true
    );
  end if;
  if p_status = 'mirrored'
     or (p_status = 'failed' and v_row.status <> 'prepared')
     or v_row.status not in ('prepared', 'auth_applied') then
    raise exception 'Credential status transition is invalid'
      using errcode = '55000';
  end if;
  update accounts.credential_operations operation
  set
    status = p_status,
    attempt_count = case
      when p_status = 'auth_applied' then 0
      else operation.attempt_count
    end,
    last_error_code = nullif(left(coalesce(p_error_code, ''), 128), ''),
    last_error = null,
    last_error_class = null,
    consecutive_error_count = 0,
    next_retry_at = null,
    source_recovery_blocked = case
      when p_status = 'auth_applied' then false
      else operation.source_recovery_blocked
    end,
    source_recovery_blocked_at = case
      when p_status = 'auth_applied' then null
      else operation.source_recovery_blocked_at
    end,
    auth_applied_at = case
      when p_status = 'auth_applied'
        then coalesce(operation.auth_applied_at, now())
      else operation.auth_applied_at
    end,
    updated_at = now()
  where operation.id = v_row.id
  returning * into v_row;
  if p_status = 'auth_applied' then
    update accounts.principals principal
    set
      session_version = principal.session_version + 1,
      updated_at = now()
    where principal.id = v_principal_id
      and principal.status = 'active'
    returning principal.session_version into v_version;
    if v_version is null then
      raise exception 'Active principal was not found'
        using errcode = 'P0002';
    end if;
    delete from auth.sessions session
    where session.user_id in (
      select mapping.user_id
      from accounts.principal_auth_users mapping
      where mapping.principal_id = v_principal_id
    );
    update accounts.credential_operations operation
    set
      sessions_revoked_at = now(),
      updated_at = now()
    where operation.id = v_row.id
    returning * into v_row;
    perform public.roo_complete_credential_migration(v_row.user_id);
  end if;
  return jsonb_build_object(
    'id', v_row.id,
    'status', v_row.status,
    'session_version', v_version,
    'idempotent', false
  );
end;
$$;
CREATE FUNCTION public.roo_mark_credential_source_applied(p_operation_key text, p_source_revision text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_operation accounts.credential_operations%rowtype;
begin
  if nullif(btrim(p_source_revision), '') is null then
    raise exception 'Credential source revision is invalid'
      using errcode = '22023';
  end if;
  select *
  into v_operation
  from accounts.credential_operations operation
  where operation.operation_key = p_operation_key
  for update;
  if not found then
    raise exception 'Credential operation was not found'
      using errcode = 'P0002';
  end if;
  if v_operation.source_backend <> 'sanity'
     or v_operation.source_recovery_blocked
     or v_operation.status not in ('auth_applied', 'mirrored') then
    raise exception 'Credential source operation is not ready'
      using errcode = '55000';
  end if;
  if v_operation.source_applied_at is not null
     and v_operation.source_applied_revision is distinct from p_source_revision then
    raise exception 'Credential source revision conflicts'
      using errcode = 'PT409';
  end if;
  update accounts.credential_operations operation
  set
    source_applied_revision = coalesce(
      operation.source_applied_revision,
      p_source_revision
    ),
    source_applied_at = coalesce(operation.source_applied_at, now()),
    last_error_code = null,
    updated_at = now()
  where operation.id = v_operation.id;
  return jsonb_build_object(
    'status', 'source_applied',
    'source_document_id', v_operation.source_document_id,
    'source_revision', coalesce(
      v_operation.source_applied_revision,
      p_source_revision
    ),
    'idempotent', v_operation.source_applied_at is not null
  );
end;
$$;
CREATE FUNCTION public.roo_mark_credential_source_applied_v2(p_operation_key text, p_source_revision text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_operation accounts.credential_operations%rowtype;
  v_retry jsonb;
begin
  if nullif(btrim(p_source_revision), '') is null then
    raise exception 'Credential source revision is invalid'
      using errcode = '22023';
  end if;
  select *
  into v_operation
  from accounts.credential_operations operation
  where operation.operation_key = p_operation_key
  for update;
  if not found then
    raise exception 'Credential operation was not found'
      using errcode = 'P0002';
  end if;
  if v_operation.source_recovery_blocked then
    return jsonb_build_object(
      'status', 'parked',
      'retry_status', 'parked',
      'idempotent', true,
      'parked', true,
      'attempt_count', v_operation.attempt_count,
      'error_code', v_operation.last_error_code,
      'last_error', v_operation.last_error,
      'parked_at', v_operation.source_recovery_blocked_at
    );
  end if;
  if v_operation.next_retry_at is not null
     and v_operation.next_retry_at > now() then
    return jsonb_build_object(
      'status', 'backoff',
      'retry_status', 'backoff',
      'idempotent', true,
      'parked', false,
      'attempt_count', v_operation.attempt_count,
      'error_code', v_operation.last_error_code,
      'last_error', v_operation.last_error,
      'next_retry_at', v_operation.next_retry_at
    );
  end if;
  if v_operation.source_backend <> 'sanity'
     or v_operation.status not in ('auth_applied', 'mirrored') then
    return jsonb_build_object(
      'status', 'not_ready',
      'retry_status', 'not_ready',
      'idempotent', true,
      'parked', false,
      'error_code', 'CREDENTIAL_SOURCE_NOT_READY'
    );
  end if;
  if v_operation.source_applied_at is not null
     and v_operation.source_applied_revision is distinct from p_source_revision then
    v_retry := public.roo_record_credential_recovery_failure(
      p_operation_key,
      v_operation.status,
      'SOURCE_REVISION_CONFLICT',
      'Credential source revision conflicts with the stored checkpoint.',
      'deterministic'
    );
    return v_retry;
  end if;
  update accounts.credential_operations operation
  set
    source_applied_revision = coalesce(
      operation.source_applied_revision,
      p_source_revision
    ),
    source_applied_at = coalesce(operation.source_applied_at, now()),
    last_error_code = null,
    last_error = null,
    last_error_class = null,
    consecutive_error_count = 0,
    next_retry_at = null,
    updated_at = now()
  where operation.id = v_operation.id;
  return jsonb_build_object(
    'status', 'source_applied',
    'source_document_id', v_operation.source_document_id,
    'source_revision', coalesce(
      v_operation.source_applied_revision,
      p_source_revision
    ),
    'idempotent', v_operation.source_applied_at is not null
  );
end;
$$;
CREATE FUNCTION public.roo_merge_account_principals(p_primary_grant_hash text, p_secondary_grant_hash text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_primary accounts.reauth_grants%rowtype;
  v_secondary accounts.reauth_grants%rowtype;
begin
  select * into v_primary from accounts.reauth_grants grant_row
  where grant_row.token_hash = lower(btrim(p_primary_grant_hash))
    and grant_row.purpose = 'merge_account'
    and grant_row.used_at is null and grant_row.expires_at > now()
  for update;
  select * into v_secondary from accounts.reauth_grants grant_row
  where grant_row.token_hash = lower(btrim(p_secondary_grant_hash))
    and grant_row.purpose = 'merge_account'
    and grant_row.used_at is null and grant_row.expires_at > now()
  for update;
  if v_primary.id is null or v_secondary.id is null
     or v_primary.principal_id = v_secondary.principal_id then
    raise exception 'Two recent account authentications are required' using errcode = '42501';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(least(v_primary.principal_id, v_secondary.principal_id)::text, 0)
  );
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(greatest(v_primary.principal_id, v_secondary.principal_id)::text, 0)
  );
  if exists (
    select 1 from accounts.creator_profiles left_creator
    join accounts.creator_profiles right_creator on true
    where left_creator.principal_id = v_primary.principal_id
      and right_creator.principal_id = v_secondary.principal_id
      and left_creator.legacy_sanity_id is distinct from right_creator.legacy_sanity_id
  ) or exists (
    select 1 from accounts.tourney_accounts left_tourney
    join accounts.tourney_accounts right_tourney on true
    where left_tourney.principal_id = v_primary.principal_id
      and right_tourney.principal_id = v_secondary.principal_id
      and left_tourney.legacy_sanity_id is distinct from right_tourney.legacy_sanity_id
  ) or exists (
    select 1 from accounts.identity_links left_identity
    join accounts.identity_links right_identity
      on right_identity.provider = left_identity.provider
    where left_identity.principal_id = v_primary.principal_id
      and right_identity.principal_id = v_secondary.principal_id
      and left_identity.provider in ('google', 'discord', 'apple')
      and left_identity.provider_subject <> right_identity.provider_subject
  ) then
    raise exception 'Account domains or providers conflict' using errcode = '23505';
  end if;
  delete from accounts.account_roles secondary_role
  where secondary_role.principal_id = v_secondary.principal_id
    and exists (
      select 1 from accounts.account_roles primary_role
      where primary_role.principal_id = v_primary.principal_id
        and primary_role.role = secondary_role.role
    );
  update accounts.account_roles set principal_id = v_primary.principal_id
    where principal_id = v_secondary.principal_id;
  update public.profiles set principal_id = v_primary.principal_id
    where principal_id = v_secondary.principal_id;
  update accounts.login_aliases set principal_id = v_primary.principal_id
    where principal_id = v_secondary.principal_id;
  update accounts.identity_links set principal_id = v_primary.principal_id
    where principal_id = v_secondary.principal_id;
  update accounts.credential_migrations set principal_id = v_primary.principal_id
    where principal_id = v_secondary.principal_id;
  update accounts.creator_profiles set principal_id = v_primary.principal_id
    where principal_id = v_secondary.principal_id;
  update accounts.tourney_accounts set principal_id = v_primary.principal_id
    where principal_id = v_secondary.principal_id;
  update accounts.discord_role_assignments set principal_id = v_primary.principal_id
    where principal_id = v_secondary.principal_id;
  update licensing.entitlements set principal_id = v_primary.principal_id
    where principal_id = v_secondary.principal_id;
  update accounts.oauth_intents set principal_id = v_primary.principal_id
    where principal_id = v_secondary.principal_id;
  update accounts.principal_auth_users set
    principal_id = v_primary.principal_id, is_primary = false, source = 'merge'
  where principal_id = v_secondary.principal_id;
  update accounts.principals set status = 'deleted', updated_at = now()
    where id = v_secondary.principal_id;
  update accounts.reauth_grants set used_at = now()
    where id in (v_primary.id, v_secondary.id);
  insert into accounts.principal_merge_audit (
    primary_principal_id, secondary_principal_id, initiated_by_user_id, result, details
  ) values (
    v_primary.principal_id, v_secondary.principal_id, v_primary.user_id, 'merged',
    jsonb_build_object('secondary_user_id', v_secondary.user_id)
  );
  perform public.roo_reconcile_auth_identity_links(v_primary.user_id);
  return accounts.principal_account_json(v_primary.principal_id, v_primary.user_id);
end;
$$;
CREATE FUNCTION public.roo_migration_history() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'version', history.version,
    'name', history.name
  ) order by history.version), '[]'::jsonb)
  from supabase_migrations.schema_migrations history;
$$;
CREATE FUNCTION public.roo_prepare_credential_operation(p_operation_key text, p_user_id uuid, p_password_hash text, p_source_revision text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare v_principal_id uuid; v_row accounts.credential_operations%rowtype;
begin
  select principal_id into v_principal_id from accounts.principal_auth_users where user_id = p_user_id;
  if v_principal_id is null or p_password_hash !~ '^[$]2[aby][$][0-9]{2}[$]'
     or nullif(btrim(p_operation_key), '') is null then
    raise exception 'Credential operation is invalid' using errcode = '22023';
  end if;
  insert into accounts.credential_operations (
    operation_key, user_id, principal_id, password_hash, source_revision
  ) values (
    p_operation_key, p_user_id, v_principal_id, p_password_hash, p_source_revision
  ) on conflict (operation_key) do update set updated_at = now()
  where accounts.credential_operations.user_id = excluded.user_id
    and accounts.credential_operations.password_hash = excluded.password_hash
  returning * into v_row;
  if v_row.id is null then raise exception 'Credential operation conflicts' using errcode = '23505'; end if;
  return jsonb_build_object('id', v_row.id, 'status', v_row.status, 'principal_id', v_principal_id);
end;
$_$;
CREATE FUNCTION public.roo_prepare_credential_operation_v2(p_operation_key text, p_user_id uuid, p_password_hash text, p_source_backend text, p_source_document_id text, p_source_expected_revision text, p_source_preconditions jsonb, p_source_mutation jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_principal_id uuid;
  v_existing accounts.credential_operations%rowtype;
  v_row accounts.credential_operations%rowtype;
  v_set jsonb := p_source_mutation->'set';
  v_unset jsonb := p_source_mutation->'unset';
  v_allowed_preconditions constant text[] := array[
    'creatorPassword',
    'credentialVersion',
    'resetTokenHash',
    'resetTokenExpiresAt'
  ];
  v_allowed_set constant text[] := array[
    'creatorPassword',
    'credentialVersion',
    'passwordLoginEnabled',
    'passwordResetRequired',
    'passwordChangedAt'
  ];
  v_allowed_unset constant text[] := array[
    'resetToken',
    'resetTokenHash',
    'resetTokenExpiresAt',
    'resetDeliveryToken'
  ];
begin
  perform migration.release_credential_mirror_wait(p_operation_key);
  select mapping.principal_id
  into v_principal_id
  from accounts.principal_auth_users mapping
  where mapping.user_id = p_user_id;
  if v_principal_id is null
     or p_password_hash !~ '^[$]2[aby][$][0-9]{2}[$]'
     or nullif(btrim(p_operation_key), '') is null
     or p_source_backend not in ('sanity', 'supabase')
     or p_source_document_id is null
     or p_source_document_id !~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
     or position('..' in p_source_document_id) > 0
     or nullif(btrim(p_source_expected_revision), '') is null
     or jsonb_typeof(p_source_preconditions) <> 'object'
     or coalesce(p_source_preconditions, '{}'::jsonb) = '{}'::jsonb
     or jsonb_typeof(p_source_mutation) <> 'object'
     or jsonb_typeof(v_set) <> 'object'
     or jsonb_typeof(v_unset) <> 'array'
     or v_set->>'creatorPassword' is distinct from p_password_hash
     or v_set->'credentialVersion' is distinct from '2'::jsonb
     or v_set->'passwordLoginEnabled' is distinct from 'true'::jsonb
     or v_set->'passwordResetRequired' is distinct from 'false'::jsonb
     or nullif(btrim(v_set->>'passwordChangedAt'), '') is null
     or exists (
       select 1
       from jsonb_object_keys(p_source_preconditions) field
       where not (field = any(v_allowed_preconditions))
     )
     or exists (
       select 1
       from jsonb_object_keys(v_set) field
       where not (field = any(v_allowed_set))
     )
     or exists (
       select 1
       from jsonb_array_elements_text(v_unset) field
       where not (field = any(v_allowed_unset))
     ) then
    raise exception 'Credential source operation is invalid'
      using errcode = '22023';
  end if;
  perform (v_set->>'passwordChangedAt')::timestamptz;
  perform 1
  from accounts.principals principal
  where principal.id = v_principal_id
    and principal.status = 'active'
  for update;
  if not found then
    raise exception 'Active principal was not found'
      using errcode = 'P0002';
  end if;
  select *
  into v_existing
  from accounts.credential_operations operation
  where operation.operation_key = p_operation_key
  for update;
  if found then
    if v_existing.user_id is distinct from p_user_id
       or v_existing.principal_id is distinct from v_principal_id
       or v_existing.password_hash is distinct from p_password_hash
       or (case when v_existing.source_backend in ('sanity','supabase') then 'supabase' else v_existing.source_backend end) is distinct from (case when p_source_backend in ('sanity','supabase') then 'supabase' else p_source_backend end)
       or v_existing.source_document_id is distinct from p_source_document_id
       or v_existing.source_expected_revision is distinct from p_source_expected_revision
       or v_existing.source_preconditions is distinct from p_source_preconditions
       or v_existing.source_mutation is distinct from p_source_mutation
       or v_existing.status = 'failed' then
      raise exception 'Credential operation conflicts'
        using errcode = '23505';
    end if;
    return jsonb_build_object(
      'id', v_existing.id,
      'status', v_existing.status,
      'principal_id', v_existing.principal_id,
      'password_hash', v_existing.password_hash,
      'source_backend', case when v_existing.source_backend in ('sanity','supabase') then 'supabase' else v_existing.source_backend end,
      'source_document_id', v_existing.source_document_id,
      'source_preconditions', v_existing.source_preconditions,
      'source_mutation', v_existing.source_mutation,
      'idempotent', true
    );
  end if;
  if exists (
    select 1
    from accounts.credential_operations operation
    where operation.principal_id = v_principal_id
      and operation.status in ('prepared', 'auth_applied')
  ) then
    raise exception 'Another credential operation is in progress'
      using errcode = '55006';
  end if;
  insert into accounts.credential_operations (
    operation_key,
    user_id,
    principal_id,
    password_hash,
    source_revision,
    source_backend,
    source_document_id,
    source_expected_revision,
    source_preconditions,
    source_mutation
  )
  values (
    p_operation_key,
    p_user_id,
    v_principal_id,
    p_password_hash,
    p_source_expected_revision,
    'supabase',
    p_source_document_id,
    p_source_expected_revision,
    p_source_preconditions,
    p_source_mutation
  )
  on conflict (operation_key) do update
  set updated_at = accounts.credential_operations.updated_at
  where accounts.credential_operations.user_id = excluded.user_id
    and accounts.credential_operations.principal_id = excluded.principal_id
    and accounts.credential_operations.password_hash = excluded.password_hash
    and (case when accounts.credential_operations.source_backend in ('sanity','supabase') then 'supabase' else accounts.credential_operations.source_backend end) = excluded.source_backend
    and accounts.credential_operations.source_document_id = excluded.source_document_id
    and accounts.credential_operations.source_expected_revision = excluded.source_expected_revision
    and accounts.credential_operations.source_preconditions = excluded.source_preconditions
    and accounts.credential_operations.source_mutation = excluded.source_mutation
  returning * into v_row;
  if v_row.id is null then
    raise exception 'Credential operation conflicts'
      using errcode = '23505';
  end if;
  return jsonb_build_object(
    'id', v_row.id,
    'status', v_row.status,
    'principal_id', v_principal_id,
    'password_hash', v_row.password_hash,
    'source_backend', case when v_row.source_backend in ('sanity','supabase') then 'supabase' else v_row.source_backend end,
    'source_document_id', v_row.source_document_id,
    'source_preconditions', v_row.source_preconditions,
    'source_mutation', v_row.source_mutation,
    'idempotent', false
  );
end;
$_$;
CREATE FUNCTION public.roo_project_operational_shadow() RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_counts jsonb;
begin
  insert into commerce.booking_settings (
    id,
    payload,
    legacy_sanity_id,
    source_revision,
    source_hash,
    source_backend,
    source_updated_at,
    imported_at,
    updated_at
  )
  select
    'default',
    source.payload,
    source.legacy_sanity_id,
    source.source_revision,
    source.source_hash,
    'sanity',
    source.source_updated_at,
    now(),
    now()
  from migration.source_documents source
  where source.document_type = 'bookingSettings'
    and not source.tombstoned
  order by source.source_updated_at desc nulls last
  limit 1
  on conflict (id) do update
  set
    payload = excluded.payload,
    legacy_sanity_id = excluded.legacy_sanity_id,
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    source_backend = 'sanity',
    source_updated_at = excluded.source_updated_at,
    imported_at = now(),
    updated_at = now();
  insert into commerce.bookings (
    id,
    legacy_sanity_id,
    source_backend,
    source_revision,
    source_hash,
    status,
    customer_email,
    payer_email,
    customer_name,
    package_legacy_id,
    package_title,
    start_time_utc,
    customer_timezone,
    amount_subunits,
    currency,
    coupon_code,
    requires_reschedule,
    cancelled_at,
    refunded_at,
    completed_at,
    booking_payload,
    source_created_at,
    source_updated_at,
    imported_at,
    updated_at,
    backend_owner
  )
  select
    migration.document_uuid('booking', source.legacy_sanity_id),
    source.legacy_sanity_id,
    'sanity',
    source.source_revision,
    source.source_hash,
    case lower(coalesce(source.payload->>'status', 'pending'))
      when 'canceled' then 'cancelled'
      when 'cancelled' then 'cancelled'
      when 'captured' then 'captured'
      when 'completed' then 'completed'
      when 'failed' then 'failed'
      when 'refunded' then 'refunded'
      else 'pending'
    end,
    nullif(lower(btrim(source.payload->>'email')), ''),
    nullif(lower(btrim(source.payload->>'payerEmail')), ''),
    nullif(btrim(coalesce(
      source.payload->>'customerName',
      source.payload->'bookingPayload'->>'customerName'
    )), ''),
    nullif(source.payload->>'packageId', ''),
    coalesce(
      nullif(source.payload->>'packageTitle', ''),
      nullif(source.payload->'bookingPayload'->>'packageTitle', ''),
      'Unknown package'
    ),
    coalesce(
      migration.try_timestamptz(source.payload->>'startTimeUTC'),
      migration.try_timestamptz(source.payload->>'originalRequestedStartTimeUTC')
    ),
    nullif(coalesce(
      source.payload->>'localTimeZone',
      source.payload->>'customerTimeZone'
    ), ''),
    migration.money_subunits(coalesce(
      source.payload->>'grossAmount',
      source.payload->>'netAmount',
      source.payload->'bookingPayload'->>'netAmount'
    ), migration.booking_currency(source.payload, source.legacy_sanity_id)),
    migration.booking_currency(source.payload, source.legacy_sanity_id),
    nullif(lower(btrim(source.payload->>'couponCode')), ''),
    coalesce(migration.try_boolean(source.payload->>'requiresReschedule'), false),
    case
      when lower(coalesce(source.payload->>'status', '')) in ('cancelled', 'canceled')
        then coalesce(
          migration.try_timestamptz(source.payload->>'cancelledAt'),
          source.source_updated_at
        )
      else null
    end,
    case
      when lower(coalesce(source.payload->>'status', '')) = 'refunded'
        then coalesce(
          migration.try_timestamptz(source.payload->>'refundedAt'),
          source.source_updated_at
        )
      else null
    end,
    case
      when lower(coalesce(source.payload->>'status', '')) = 'completed'
        then coalesce(
          migration.try_timestamptz(source.payload->>'completedAt'),
          source.source_updated_at
        )
      else null
    end,
    source.payload,
    source.source_created_at,
    source.source_updated_at,
    now(),
    now(),
    'sanity'
  from migration.source_documents source
  where source.document_type = 'booking'
    and not source.tombstoned
  on conflict (legacy_sanity_id) do update
  set
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    status = excluded.status,
    customer_email = excluded.customer_email,
    payer_email = excluded.payer_email,
    customer_name = excluded.customer_name,
    package_legacy_id = excluded.package_legacy_id,
    package_title = excluded.package_title,
    start_time_utc = excluded.start_time_utc,
    customer_timezone = excluded.customer_timezone,
    amount_subunits = excluded.amount_subunits,
    currency = excluded.currency,
    coupon_code = excluded.coupon_code,
    requires_reschedule = excluded.requires_reschedule,
    cancelled_at = excluded.cancelled_at,
    refunded_at = excluded.refunded_at,
    completed_at = excluded.completed_at,
    booking_payload = excluded.booking_payload,
    source_created_at = excluded.source_created_at,
    source_updated_at = excluded.source_updated_at,
    imported_at = now(),
    updated_at = now(),
    backend_owner = 'sanity';
  insert into commerce.coupons (
    id,
    legacy_sanity_id,
    code,
    active,
    discount_kind,
    discount_basis_points,
    discount_amount_subunits,
    currency,
    maximum_uses,
    consumed_uses,
    reserved_uses,
    expires_at,
    source_revision,
    source_hash,
    source_backend,
    payload,
    imported_at,
    updated_at,
    backend_owner
  )
  select
    migration.document_uuid('coupon', source.legacy_sanity_id),
    source.legacy_sanity_id,
    lower(btrim(source.payload->>'code')),
    coalesce(migration.try_boolean(source.payload->>'isActive'), false),
    case
      when lower(source.payload->>'discountType') = 'fixed'
        and migration.try_numeric(source.payload->>'discountAmount') is not null
        then 'fixed'
      else 'percent'
    end,
    case
      when lower(source.payload->>'discountType') = 'fixed'
        and migration.try_numeric(source.payload->>'discountAmount') is not null
        then null
      else least(
        10000,
        greatest(
          0,
          coalesce(round(migration.try_numeric(source.payload->>'discountPercent') * 100), 0)::integer
        )
      )
    end,
    case
      when lower(source.payload->>'discountType') = 'fixed'
        and migration.try_numeric(source.payload->>'discountAmount') is not null
        then migration.money_subunits(source.payload->>'discountAmount')
      else null
    end,
    case
      when lower(source.payload->>'discountType') = 'fixed'
        and migration.try_numeric(source.payload->>'discountAmount') is not null
        then migration.currency_code(source.payload->>'currency')
      else null
    end,
    greatest(0, migration.try_numeric(source.payload->>'maxUses')::integer),
    greatest(0, coalesce(migration.try_numeric(source.payload->>'timesUsed')::integer, 0)),
    greatest(0, coalesce(migration.try_numeric(source.payload->>'activeReservations')::integer, 0)),
    migration.try_timestamptz(source.payload->>'validTo'),
    source.source_revision,
    source.source_hash,
    'sanity',
    source.payload,
    now(),
    now(),
    'sanity'
  from migration.source_documents source
  where source.document_type = 'coupon'
    and not source.tombstoned
    and nullif(lower(btrim(source.payload->>'code')), '') is not null
  on conflict (legacy_sanity_id) do update
  set
    code = excluded.code,
    active = excluded.active,
    discount_kind = excluded.discount_kind,
    discount_basis_points = excluded.discount_basis_points,
    discount_amount_subunits = excluded.discount_amount_subunits,
    currency = excluded.currency,
    maximum_uses = excluded.maximum_uses,
    consumed_uses = excluded.consumed_uses,
    reserved_uses = excluded.reserved_uses,
    expires_at = excluded.expires_at,
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    payload = excluded.payload,
    imported_at = now(),
    updated_at = now(),
    backend_owner = 'sanity';
  with payment_sources as (
    select
      source.*,
      lower(coalesce(nullif(source.payload->>'provider', ''), 'free')) as normalized_provider,
      nullif(source.payload->>'providerOrderId', '') as normalized_order_id,
      nullif(source.payload->>'providerPaymentId', '') as normalized_payment_id
    from migration.source_documents source
    where source.document_type = 'paymentRecord'
      and not source.tombstoned
  ), ranked as (
    select
      payment_sources.*,
      row_number() over (
        partition by normalized_provider, normalized_order_id
        order by source_updated_at desc nulls last, legacy_sanity_id
      ) as order_rank,
      row_number() over (
        partition by normalized_provider, normalized_payment_id
        order by source_updated_at desc nulls last, legacy_sanity_id
      ) as payment_rank
    from payment_sources
  )
  insert into commerce.payment_records (
    id,
    legacy_sanity_id,
    source_backend,
    source_revision,
    source_hash,
    provider,
    status,
    session_scope,
    quote_fingerprint,
    pricing_fingerprint,
    provider_idempotency_key,
    provider_order_id,
    provider_payment_id,
    amount_subunits,
    currency,
    booking_id,
    provider_public_data,
    booking_payload,
    pricing_snapshot,
    immutable_snapshot_hash,
    session_expires_at,
    recovery_attempt_count,
    next_recovery_at,
    requires_reschedule,
    refund_state,
    email_dispatch_required,
    source_created_at,
    source_updated_at,
    imported_at,
    updated_at,
    backend_owner
  )
  select
    migration.document_uuid('payment_record', ranked.legacy_sanity_id),
    ranked.legacy_sanity_id,
    'sanity',
    ranked.source_revision,
    ranked.source_hash,
    case ranked.normalized_provider
      when 'paypal' then 'paypal'
      when 'razorpay' then 'razorpay'
      when 'dodo' then 'dodo'
      else 'free'
    end,
    case lower(coalesce(ranked.payload->>'status', 'failed'))
      when 'started' then 'started'
      when 'order_pending' then 'order_pending'
      when 'order_created' then 'order_created'
      when 'captured' then 'captured'
      when 'captured_client' then 'captured'
      when 'captured_webhook' then 'captured'
      when 'verified_server' then 'captured'
      when 'finalizing' then 'finalizing'
      when 'booked' then 'booked'
      when 'needs_recovery' then 'needs_recovery'
      when 'email_partial' then 'email_partial'
      when 'abandoned' then 'abandoned'
      when 'refunded' then 'refunded'
      when 'reversed' then 'reversed'
      else 'failed'
    end,
    coalesce(
      nullif(ranked.payload->>'sessionScope', ''),
      'legacy:' || ranked.legacy_sanity_id
    ),
    coalesce(
      nullif(ranked.payload->>'quoteFingerprint', ''),
      'legacy:' || ranked.source_hash
    ),
    nullif(ranked.payload->>'pricingFingerprint', ''),
    coalesce(
      nullif(ranked.payload->>'providerIdempotencyKey', ''),
      'legacy:' || ranked.legacy_sanity_id
    ),
    case
      when ranked.normalized_order_id is null or ranked.order_rank = 1
        then ranked.normalized_order_id
      else null
    end,
    case
      when ranked.normalized_payment_id is null or ranked.payment_rank = 1
        then ranked.normalized_payment_id
      else null
    end,
    migration.money_subunits(coalesce(
      ranked.payload->'pricingSnapshot'->>'netAmount',
      ranked.payload->'bookingPayload'->>'netAmount',
      ranked.payload->'pricingSnapshot'->>'grossAmount',
      ranked.payload->'bookingPayload'->>'grossAmount'
    ), migration.payment_currency(ranked.payload, to_jsonb(booking.currency))),
    migration.payment_currency(ranked.payload, to_jsonb(booking.currency)),
    booking.id,
    coalesce(ranked.payload->'providerPublicData', '{}'::jsonb),
    coalesce(ranked.payload->'bookingPayload', '{}'::jsonb),
    coalesce(ranked.payload->'pricingSnapshot', '{}'::jsonb),
    coalesce(
      nullif(ranked.payload->>'pricingFingerprint', ''),
      ranked.source_hash
    ),
    coalesce(
      migration.try_timestamptz(ranked.payload->>'sessionExpiresAt'),
      ranked.source_updated_at,
      ranked.source_created_at,
      now()
    ),
    greatest(0, coalesce(
      migration.try_numeric(ranked.payload->>'recoveryAttemptCount')::integer,
      0
    )),
    migration.try_timestamptz(ranked.payload->>'nextRecoveryAt'),
    coalesce(migration.try_boolean(ranked.payload->>'requiresReschedule'), false),
    nullif(ranked.payload->>'refundState', ''),
    coalesce(migration.try_boolean(ranked.payload->>'emailDispatchRequired'), false),
    ranked.source_created_at,
    ranked.source_updated_at,
    now(),
    now(),
    'sanity'
  from ranked
  left join commerce.bookings booking
    on booking.legacy_sanity_id = nullif(ranked.payload->>'bookingId', '')
  on conflict (legacy_sanity_id) do update
  set
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    provider = excluded.provider,
    status = excluded.status,
    session_scope = excluded.session_scope,
    quote_fingerprint = excluded.quote_fingerprint,
    pricing_fingerprint = excluded.pricing_fingerprint,
    provider_idempotency_key = excluded.provider_idempotency_key,
    provider_order_id = excluded.provider_order_id,
    provider_payment_id = excluded.provider_payment_id,
    amount_subunits = excluded.amount_subunits,
    currency = excluded.currency,
    booking_id = excluded.booking_id,
    provider_public_data = excluded.provider_public_data,
    booking_payload = excluded.booking_payload,
    pricing_snapshot = excluded.pricing_snapshot,
    immutable_snapshot_hash = excluded.immutable_snapshot_hash,
    session_expires_at = excluded.session_expires_at,
    recovery_attempt_count = excluded.recovery_attempt_count,
    next_recovery_at = excluded.next_recovery_at,
    requires_reschedule = excluded.requires_reschedule,
    refund_state = excluded.refund_state,
    email_dispatch_required = excluded.email_dispatch_required,
    source_created_at = excluded.source_created_at,
    source_updated_at = excluded.source_updated_at,
    imported_at = now(),
    updated_at = now(),
    backend_owner = 'sanity';
  update commerce.bookings booking
  set
    payment_record_id = payment.id,
    updated_at = now()
  from migration.source_documents source
  join commerce.payment_records payment
    on payment.legacy_sanity_id = nullif(source.payload->>'paymentRecordId', '')
  where source.document_type = 'booking'
    and not source.tombstoned
    and booking.legacy_sanity_id = source.legacy_sanity_id;
  delete from commerce.payment_events where backend_owner = 'sanity';
  insert into commerce.payment_events (
    id,
    payment_record_id,
    event_key,
    status,
    source,
    reason,
    occurred_at,
    payload,
    legacy_sanity_id,
    source_revision,
    source_hash,
    backend_owner
  )
  select
    migration.document_uuid(
      'payment_event',
      source.legacy_sanity_id || ':' || coalesce(event.payload->>'_key', md5(event.payload::text))
    ),
    payment.id,
    coalesce(event.payload->>'_key', md5(event.payload::text)),
    nullif(event.payload->>'status', ''),
    nullif(event.payload->>'source', ''),
    nullif(event.payload->>'reason', ''),
    coalesce(
      migration.try_timestamptz(event.payload->>'at'),
      source.source_updated_at,
      source.source_created_at,
      now()
    ),
    event.payload,
    source.legacy_sanity_id || ':' || coalesce(event.payload->>'_key', md5(event.payload::text)),
    source.source_revision,
    source.source_hash,
    'sanity'
  from migration.source_documents source
  join commerce.payment_records payment
    on payment.legacy_sanity_id = source.legacy_sanity_id
  cross join lateral jsonb_array_elements(
    case
      when jsonb_typeof(source.payload->'events') = 'array'
        then source.payload->'events'
      else '[]'::jsonb
    end
  ) event(payload)
  where source.document_type = 'paymentRecord'
    and not source.tombstoned;
  insert into commerce.payment_start_claims (
    id,
    legacy_sanity_id,
    scope,
    payment_record_id,
    provider,
    quote_fingerprint,
    created_at,
    source_revision,
    source_hash,
    backend_owner
  )
  select
    migration.document_uuid('payment_start_claim', source.legacy_sanity_id),
    source.legacy_sanity_id,
    coalesce(nullif(source.payload->>'scope', ''), 'legacy:' || source.legacy_sanity_id),
    payment.id,
    payment.provider,
    coalesce(
      nullif(source.payload->>'quoteFingerprint', ''),
      payment.quote_fingerprint
    ),
    coalesce(
      migration.try_timestamptz(source.payload->>'createdAt'),
      source.source_created_at,
      now()
    ),
    source.source_revision,
    source.source_hash,
    'sanity'
  from migration.source_documents source
  join commerce.payment_records payment
    on payment.legacy_sanity_id = source.payload->>'paymentRecordId'
  where source.document_type = 'paymentStartClaim'
    and not source.tombstoned
  on conflict (legacy_sanity_id) do update
  set
    scope = excluded.scope,
    payment_record_id = excluded.payment_record_id,
    provider = excluded.provider,
    quote_fingerprint = excluded.quote_fingerprint,
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    backend_owner = 'sanity';
  insert into commerce.payment_proof_claims (
    id,
    legacy_sanity_id,
    payment_record_id,
    provider,
    provider_order_id,
    provider_payment_id,
    booking_id,
    status,
    claimed_at,
    updated_at,
    source_revision,
    source_hash,
    backend_owner
  )
  select
    migration.document_uuid('payment_proof_claim', source.legacy_sanity_id),
    source.legacy_sanity_id,
    payment.id,
    payment.provider,
    nullif(source.payload->>'providerOrderId', ''),
    nullif(source.payload->>'providerPaymentId', ''),
    booking.id,
    case lower(coalesce(source.payload->>'status', 'claimed'))
      when 'booked' then 'booked'
      when 'released' then 'released'
      else 'claimed'
    end,
    coalesce(
      migration.try_timestamptz(source.payload->>'claimedAt'),
      source.source_created_at,
      now()
    ),
    now(),
    source.source_revision,
    source.source_hash,
    'sanity'
  from migration.source_documents source
  join commerce.payment_records payment
    on payment.legacy_sanity_id = source.payload->>'paymentRecordId'
  left join commerce.bookings booking
    on booking.legacy_sanity_id = nullif(source.payload->>'bookingId', '')
  where source.document_type = 'paymentProofClaim'
    and not source.tombstoned
  on conflict (legacy_sanity_id) do update
  set
    payment_record_id = excluded.payment_record_id,
    provider = excluded.provider,
    provider_order_id = excluded.provider_order_id,
    provider_payment_id = excluded.provider_payment_id,
    booking_id = excluded.booking_id,
    status = excluded.status,
    claimed_at = excluded.claimed_at,
    updated_at = now(),
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    backend_owner = 'sanity';
  insert into commerce.payment_upgrade_locks (
    id,
    legacy_sanity_id,
    scope,
    payment_record_id,
    provider,
    quote_fingerprint,
    created_at,
    updated_at,
    source_revision,
    source_hash,
    backend_owner
  )
  select
    migration.document_uuid('payment_upgrade_lock', source.legacy_sanity_id),
    source.legacy_sanity_id,
    coalesce(nullif(source.payload->>'scope', ''), 'legacy:' || source.legacy_sanity_id),
    payment.id,
    payment.provider,
    coalesce(
      nullif(source.payload->>'quoteFingerprint', ''),
      payment.quote_fingerprint
    ),
    coalesce(source.source_created_at, now()),
    now(),
    source.source_revision,
    source.source_hash,
    'sanity'
  from migration.source_documents source
  join commerce.payment_records payment
    on payment.legacy_sanity_id = source.payload->>'paymentRecordId'
  where source.document_type = 'paymentUpgradeLock'
    and not source.tombstoned
  on conflict (legacy_sanity_id) do update
  set
    scope = excluded.scope,
    payment_record_id = excluded.payment_record_id,
    provider = excluded.provider,
    quote_fingerprint = excluded.quote_fingerprint,
    updated_at = now(),
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    backend_owner = 'sanity';
  insert into commerce.webhook_receipts (
    id,
    legacy_sanity_id,
    provider,
    event_id,
    event_type,
    status,
    payment_record_id,
    lease_id,
    lease_expires_at,
    http_status,
    payload_hash,
    received_at,
    processed_at,
    updated_at,
    source_revision,
    source_hash,
    backend_owner
  )
  select
    migration.document_uuid('webhook_receipt', source.legacy_sanity_id),
    source.legacy_sanity_id,
    case lower(source.payload->>'provider')
      when 'razorpay' then 'razorpay'
      when 'dodo' then 'dodo'
      else 'paypal'
    end,
    coalesce(nullif(source.payload->>'eventId', ''), source.legacy_sanity_id),
    coalesce(nullif(source.payload->>'eventType', ''), 'unknown'),
    case lower(coalesce(source.payload->>'status', 'received'))
      when 'processing' then 'processing'
      when 'processed' then 'processed'
      when 'ignored' then 'ignored'
      when 'retry' then 'retry'
      else 'received'
    end,
    payment.id,
    nullif(source.payload->>'leaseId', ''),
    migration.try_timestamptz(source.payload->>'leaseExpiresAt'),
    migration.try_numeric(source.payload->>'httpStatus')::integer,
    source.source_hash,
    coalesce(source.source_created_at, now()),
    migration.try_timestamptz(source.payload->>'processedAt'),
    now(),
    source.source_revision,
    source.source_hash,
    'sanity'
  from migration.source_documents source
  left join commerce.payment_records payment
    on payment.legacy_sanity_id = nullif(source.payload->>'paymentRecordId', '')
  where source.document_type = 'paymentWebhookReceipt'
    and not source.tombstoned
  on conflict (legacy_sanity_id) do update
  set
    provider = excluded.provider,
    event_id = excluded.event_id,
    event_type = excluded.event_type,
    status = excluded.status,
    payment_record_id = excluded.payment_record_id,
    lease_id = excluded.lease_id,
    lease_expires_at = excluded.lease_expires_at,
    http_status = excluded.http_status,
    payload_hash = excluded.payload_hash,
    processed_at = excluded.processed_at,
    updated_at = now(),
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    backend_owner = 'sanity';
  insert into commerce.coupon_redemptions (
    id,
    legacy_sanity_id,
    coupon_id,
    payment_record_id,
    booking_id,
    redemption_key,
    state,
    reservation_expires_at,
    consumed_at,
    released_at,
    restored_at,
    source_revision,
    source_hash,
    payload,
    updated_at,
    backend_owner
  )
  select
    migration.document_uuid('coupon_redemption', source.legacy_sanity_id),
    source.legacy_sanity_id,
    coupon.id,
    payment.id,
    booking.id,
    coalesce(
      nullif(source.payload->>'ownerId', ''),
      source.legacy_sanity_id
    ),
    case lower(coalesce(source.payload->>'status', 'reserved'))
      when 'consumed' then 'consumed'
      when 'released' then 'released'
      when 'refunded' then 'refunded'
      else 'reserved'
    end,
    migration.try_timestamptz(source.payload->>'expiresAt'),
    migration.try_timestamptz(source.payload->>'consumedAt'),
    migration.try_timestamptz(source.payload->>'releasedAt'),
    migration.try_timestamptz(source.payload->>'refundedAt'),
    source.source_revision,
    source.source_hash,
    source.payload,
    now(),
    'sanity'
  from migration.source_documents source
  join commerce.coupons coupon
    on coupon.legacy_sanity_id = source.payload->'coupon'->>'_ref'
  left join commerce.payment_records payment
    on payment.legacy_sanity_id = nullif(source.payload->>'paymentRecordId', '')
  left join commerce.bookings booking
    on booking.legacy_sanity_id = nullif(source.payload->>'bookingId', '')
  where source.document_type = 'couponRedemption'
    and not source.tombstoned
  on conflict (legacy_sanity_id) do update
  set
    coupon_id = excluded.coupon_id,
    payment_record_id = excluded.payment_record_id,
    booking_id = excluded.booking_id,
    redemption_key = excluded.redemption_key,
    state = excluded.state,
    reservation_expires_at = excluded.reservation_expires_at,
    consumed_at = excluded.consumed_at,
    released_at = excluded.released_at,
    restored_at = excluded.restored_at,
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    payload = excluded.payload,
    updated_at = now(),
    backend_owner = 'sanity';
  update commerce.payment_records payment
  set
    coupon_redemption_id = redemption.id,
    updated_at = now()
  from migration.source_documents source
  join commerce.coupon_redemptions redemption
    on redemption.legacy_sanity_id = source.payload->>'couponReservationId'
  where source.document_type = 'paymentRecord'
    and not source.tombstoned
    and payment.legacy_sanity_id = source.legacy_sanity_id;
  insert into commerce.recovery_cases (
    id,
    legacy_sanity_id,
    case_type,
    payment_record_id,
    booking_id,
    status,
    reason,
    requires_reschedule,
    attempt_count,
    next_attempt_at,
    lease_id,
    lease_expires_at,
    payload,
    source_revision,
    source_hash,
    opened_at,
    resolved_at,
    updated_at,
    backend_owner
  )
  select
    migration.document_uuid('recovery_case', source.legacy_sanity_id),
    source.legacy_sanity_id,
    case
      when source.document_type = 'bookingRecoveryCase' then 'booking'
      else 'payment'
    end,
    payment.id,
    booking.id,
    case lower(coalesce(source.payload->>'status', 'open'))
      when 'retrying' then 'retrying'
      when 'resolved' then 'resolved'
      when 'abandoned' then 'abandoned'
      else 'open'
    end,
    coalesce(nullif(source.payload->>'reason', ''), 'Legacy recovery case'),
    coalesce(
      migration.try_boolean(source.payload->>'requiresReschedule'),
      source.document_type = 'bookingRecoveryCase'
    ),
    greatest(0, coalesce(
      migration.try_numeric(source.payload->>'attemptCount')::integer,
      0
    )),
    migration.try_timestamptz(source.payload->>'nextAttemptAt'),
    nullif(source.payload->>'leaseId', ''),
    migration.try_timestamptz(source.payload->>'leaseExpiresAt'),
    source.payload,
    source.source_revision,
    source.source_hash,
    coalesce(
      migration.try_timestamptz(source.payload->>'createdAt'),
      source.source_created_at,
      now()
    ),
    case
      when lower(source.payload->>'status') = 'resolved'
        then coalesce(
          migration.try_timestamptz(source.payload->>'resolvedAt'),
          source.source_updated_at
        )
      else null
    end,
    now(),
    'sanity'
  from migration.source_documents source
  left join commerce.payment_records payment
    on payment.legacy_sanity_id = nullif(source.payload->>'paymentRecordId', '')
  left join commerce.bookings booking
    on booking.legacy_sanity_id = nullif(source.payload->>'bookingId', '')
  where source.document_type in ('paymentRecoveryCase', 'bookingRecoveryCase')
    and not source.tombstoned
  on conflict (legacy_sanity_id) do update
  set
    case_type = excluded.case_type,
    payment_record_id = excluded.payment_record_id,
    booking_id = excluded.booking_id,
    status = excluded.status,
    reason = excluded.reason,
    requires_reschedule = excluded.requires_reschedule,
    attempt_count = excluded.attempt_count,
    next_attempt_at = excluded.next_attempt_at,
    lease_id = excluded.lease_id,
    lease_expires_at = excluded.lease_expires_at,
    payload = excluded.payload,
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    opened_at = excluded.opened_at,
    resolved_at = excluded.resolved_at,
    updated_at = now(),
    backend_owner = 'sanity';
  insert into commerce.slot_holds (
    id,
    legacy_sanity_id,
    source_backend,
    source_revision,
    source_hash,
    start_time_utc,
    package_legacy_id,
    package_title,
    phase,
    expires_at,
    owner_token_hash,
    payment_record_id,
    released_at,
    release_reason,
    payload,
    source_created_at,
    source_updated_at,
    imported_at,
    updated_at,
    backend_owner
  )
  select
    migration.document_uuid('slot_hold', source.legacy_sanity_id),
    source.legacy_sanity_id,
    'sanity',
    source.source_revision,
    source.source_hash,
    migration.try_timestamptz(source.payload->>'startTimeUTC'),
    nullif(source.payload->>'packageId', ''),
    coalesce(nullif(source.payload->>'packageTitle', ''), 'Unknown package'),
    case lower(coalesce(source.payload->>'phase', 'active'))
      when 'holding' then 'active'
      when 'payment_pending' then 'payment'
      when 'payment' then 'payment'
      when 'consumed' then 'consumed'
      when 'released' then 'released'
      when 'expired' then 'expired'
      else 'active'
    end,
    migration.try_timestamptz(source.payload->>'expiresAt'),
    case
      when nullif(source.payload->>'holdNonce', '') is null then null
      else encode(
        extensions.digest(convert_to(source.payload->>'holdNonce', 'UTF8'), 'sha256'),
        'hex'
      )
    end,
    payment.id,
    case
      when lower(source.payload->>'phase') in ('released', 'expired')
        then coalesce(
          migration.try_timestamptz(source.payload->>'releasedAt'),
          migration.try_timestamptz(source.payload->>'expiresAt')
        )
      else null
    end,
    nullif(source.payload->>'releaseReason', ''),
    source.payload - 'holdNonce',
    source.source_created_at,
    source.source_updated_at,
    now(),
    now(),
    'sanity'
  from migration.source_documents source
  left join commerce.payment_records payment
    on payment.legacy_sanity_id = nullif(source.payload->>'paymentRecordId', '')
  where source.document_type = 'slotHold'
    and not source.tombstoned
    and migration.try_timestamptz(source.payload->>'startTimeUTC') is not null
    and migration.try_timestamptz(source.payload->>'expiresAt') is not null
  on conflict (legacy_sanity_id) do update
  set
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    start_time_utc = excluded.start_time_utc,
    package_legacy_id = excluded.package_legacy_id,
    package_title = excluded.package_title,
    phase = excluded.phase,
    expires_at = excluded.expires_at,
    owner_token_hash = excluded.owner_token_hash,
    payment_record_id = excluded.payment_record_id,
    released_at = excluded.released_at,
    release_reason = excluded.release_reason,
    payload = excluded.payload,
    source_created_at = excluded.source_created_at,
    source_updated_at = excluded.source_updated_at,
    imported_at = now(),
    updated_at = now(),
    backend_owner = 'sanity';
  insert into commerce.booking_slots (
    id,
    legacy_sanity_id,
    booking_id,
    start_time_utc,
    status,
    locked_at,
    released_at,
    release_reason,
    source_backend,
    source_revision,
    source_hash,
    imported_at,
    updated_at,
    backend_owner
  )
  select
    migration.document_uuid('booking_slot', source.legacy_sanity_id),
    source.legacy_sanity_id,
    booking.id,
    migration.try_timestamptz(source.payload->>'startTimeUTC'),
    case
      when lower(source.payload->>'status') = 'released' then 'released'
      else 'active'
    end,
    coalesce(
      migration.try_timestamptz(source.payload->>'lockedAt'),
      source.source_created_at,
      now()
    ),
    case
      when lower(source.payload->>'status') = 'released'
        then coalesce(
          migration.try_timestamptz(source.payload->>'releasedAt'),
          source.source_updated_at,
          now()
        )
      else null
    end,
    nullif(source.payload->>'releaseReason', ''),
    'sanity',
    source.source_revision,
    source.source_hash,
    now(),
    now(),
    'sanity'
  from migration.source_documents source
  join commerce.bookings booking
    on booking.legacy_sanity_id = source.payload->>'bookingId'
  where source.document_type = 'bookingSlot'
    and not source.tombstoned
    and migration.try_timestamptz(source.payload->>'startTimeUTC') is not null
  on conflict (legacy_sanity_id) do update
  set
    booking_id = excluded.booking_id,
    start_time_utc = excluded.start_time_utc,
    status = excluded.status,
    locked_at = excluded.locked_at,
    released_at = excluded.released_at,
    release_reason = excluded.release_reason,
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    imported_at = now(),
    updated_at = now(),
    backend_owner = 'sanity';
  insert into commerce.booking_slots (
    id,
    legacy_sanity_id,
    booking_id,
    start_time_utc,
    status,
    locked_at,
    source_backend,
    source_revision,
    source_hash,
    imported_at,
    updated_at,
    backend_owner
  )
  select
    migration.document_uuid('booking_slot_backfill', booking.legacy_sanity_id),
    'bookingSlot.backfill.' || booking.legacy_sanity_id,
    booking.id,
    booking.start_time_utc,
    'active',
    coalesce(booking.source_created_at, now()),
    'sanity',
    booking.source_revision,
    booking.source_hash,
    now(),
    now(),
    'sanity'
  from commerce.bookings booking
  where booking.backend_owner = 'sanity'
    and booking.start_time_utc > now()
    and booking.status in ('pending', 'captured', 'completed')
    and not exists (
      select 1
      from commerce.booking_slots slot
      where slot.start_time_utc = booking.start_time_utc
        and slot.status = 'active'
    )
  on conflict (legacy_sanity_id) do update
  set
    booking_id = excluded.booking_id,
    start_time_utc = excluded.start_time_utc,
    status = 'active',
    released_at = null,
    release_reason = null,
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    imported_at = now(),
    updated_at = now(),
    backend_owner = 'sanity';
  delete from commerce.slot_claims where backend_owner = 'sanity';
  insert into commerce.slot_claims (
    start_time_utc,
    claim_type,
    booking_id,
    claimed_at,
    legacy_sanity_id,
    source_revision,
    source_hash,
    backend_owner
  )
  select
    slot.start_time_utc,
    'booking',
    slot.booking_id,
    slot.locked_at,
    slot.legacy_sanity_id,
    slot.source_revision,
    slot.source_hash,
    'sanity'
  from commerce.booking_slots slot
  where slot.status = 'active'
    and slot.backend_owner = 'sanity'
    and not exists (
      select 1
      from commerce.slot_claims claim
      where claim.start_time_utc = slot.start_time_utc
        and claim.claim_type = 'booking'
        and claim.booking_id = slot.booking_id
        and claim.legacy_sanity_id = slot.legacy_sanity_id
        and claim.backend_owner = 'supabase'
    );
  insert into commerce.slot_claims (
    start_time_utc,
    claim_type,
    hold_id,
    expires_at,
    claimed_at,
    legacy_sanity_id,
    source_revision,
    source_hash,
    backend_owner
  )
  select
    hold.start_time_utc,
    'hold',
    hold.id,
    hold.expires_at,
    coalesce(hold.source_created_at, now()),
    hold.legacy_sanity_id,
    hold.source_revision,
    hold.source_hash,
    'sanity'
  from commerce.slot_holds hold
  where hold.backend_owner = 'sanity'
    and (hold.phase = 'payment' or (hold.phase = 'active'
    and hold.expires_at > now()))
  on conflict (start_time_utc) do nothing;
  insert into commerce.rate_limit_buckets (
    bucket_key_hmac,
    window_started_at,
    count,
    reset_at,
    created_at,
    updated_at,
    legacy_sanity_id,
    source_revision,
    source_hash,
    backend_owner
  )
  select
    lower(source.payload->>'keyHash'),
    coalesce(source.source_created_at, source.source_updated_at, now() - interval '15 minutes'),
    greatest(0, coalesce(migration.try_numeric(source.payload->>'count')::integer, 0)),
    migration.try_timestamptz(source.payload->>'resetAt'),
    coalesce(source.source_created_at, now()),
    now(),
    source.legacy_sanity_id,
    source.source_revision,
    source.source_hash,
    'sanity'
  from migration.source_documents source
  where source.document_type = 'refRateLimitBucket'
    and not source.tombstoned
    and lower(source.payload->>'keyHash') ~ '^[0-9a-f]{64}$'
    and migration.try_timestamptz(source.payload->>'resetAt')
      > coalesce(source.source_created_at, source.source_updated_at, now() - interval '15 minutes')
  on conflict (legacy_sanity_id) do update
  set
    bucket_key_hmac = excluded.bucket_key_hmac,
    window_started_at = excluded.window_started_at,
    count = excluded.count,
    reset_at = excluded.reset_at,
    updated_at = now(),
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    backend_owner = 'sanity';
  update migration.source_documents
  set operational_imported = true
  where document_type in (
    'bookingSettings',
    'booking',
    'slotHold',
    'bookingSlot',
    'paymentRecord',
    'paymentStartClaim',
    'paymentProofClaim',
    'paymentUpgradeLock',
    'paymentWebhookReceipt',
    'paymentRecoveryCase',
    'bookingRecoveryCase',
    'coupon',
    'couponRedemption',
    'refRateLimitBucket'
  )
    and not tombstoned;
  select jsonb_build_object(
    'booking_settings', (select count(*) from commerce.booking_settings),
    'bookings', (select count(*) from commerce.bookings where backend_owner = 'sanity'),
    'slot_holds', (select count(*) from commerce.slot_holds where backend_owner = 'sanity'),
    'booking_slots', (select count(*) from commerce.booking_slots where backend_owner = 'sanity'),
    'slot_claims', (select count(*) from commerce.slot_claims where backend_owner = 'sanity'),
    'payment_records', (select count(*) from commerce.payment_records where backend_owner = 'sanity'),
    'payment_events', (select count(*) from commerce.payment_events where backend_owner = 'sanity'),
    'payment_start_claims', (select count(*) from commerce.payment_start_claims where backend_owner = 'sanity'),
    'payment_proof_claims', (select count(*) from commerce.payment_proof_claims where backend_owner = 'sanity'),
    'webhook_receipts', (select count(*) from commerce.webhook_receipts where backend_owner = 'sanity'),
    'coupons', (select count(*) from commerce.coupons where backend_owner = 'sanity'),
    'coupon_redemptions', (select count(*) from commerce.coupon_redemptions where backend_owner = 'sanity'),
    'recovery_cases', (select count(*) from commerce.recovery_cases where backend_owner = 'sanity'),
    'rate_limit_buckets', (select count(*) from commerce.rate_limit_buckets where backend_owner = 'sanity')
  ) into v_counts;
  perform migration.restore_commerce_owners(null);
  return v_counts;
end;
$_$;
CREATE FUNCTION public.roo_project_referral_account_shadow(p_legacy_sanity_ids text[] DEFAULT NULL::text[]) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_profiles integer := 0;
  v_creators integer := 0;
  v_aliases integer := 0;
  v_identities integer := 0;
begin
  update public.profiles profile
  set
    status = case
      when coalesce(source.payload->>'registrationStatus', 'active') = 'pending_email'
        then 'pending'
      else 'active'
    end,
    source_revision = source.source_revision,
    source_hash = source.source_hash,
    source_backend = source.backend_owner,
    updated_at = now()
  from migration.source_documents source
  where profile.legacy_sanity_id = source.legacy_sanity_id
    and source.document_type = 'referral'
    and not source.tombstoned
    and profile.status not in ('disabled', 'deleted')
    and (
      coalesce(source.payload->>'registrationStatus', 'active') = 'pending_email'
      or (
        profile.status = 'pending'
        and lower(coalesce(source.payload->>'active', 'true')) <> 'false'
      )
    )
    and (
      p_legacy_sanity_ids is null
      or source.legacy_sanity_id = any(p_legacy_sanity_ids)
    );
  get diagnostics v_profiles = row_count;
  update accounts.creator_profiles creator set
    referral_code = coalesce(
      nullif(lower(btrim(source.payload#>>'{slug,current}')), ''), creator.referral_code
    ),
    paypal_email = nullif(lower(btrim(source.payload->>'paypalEmail')), ''),
    contact_discord = nullif(source.payload->>'contactDiscord', ''),
    commission_basis_points = case
      when btrim(coalesce(source.payload->>'currentCommissionPercent', ''))
        ~ '^[0-9]+([.][0-9]+)?$'
      then least(10000, greatest(0,
        round((source.payload->>'currentCommissionPercent')::numeric * 100)::integer
      ))
      else creator.commission_basis_points
    end,
    discount_basis_points = case
      when btrim(coalesce(source.payload->>'currentDiscountPercent', ''))
        ~ '^[0-9]+([.][0-9]+)?$'
      then least(10000, greatest(0,
        round((source.payload->>'currentDiscountPercent')::numeric * 100)::integer
      ))
      else creator.discount_basis_points
    end,
    total_basis_points = greatest(
      case
        when btrim(coalesce(source.payload->>'maxCommissionPercent', ''))
          ~ '^[0-9]+([.][0-9]+)?$'
        then least(10000, greatest(0,
          round((source.payload->>'maxCommissionPercent')::numeric * 100)::integer
        ))
        else creator.total_basis_points
      end,
      case
        when btrim(coalesce(source.payload->>'currentCommissionPercent', ''))
          ~ '^[0-9]+([.][0-9]+)?$'
        then least(10000, greatest(0,
          round((source.payload->>'currentCommissionPercent')::numeric * 100)::integer
        ))
        else creator.commission_basis_points
      end +
      case
        when btrim(coalesce(source.payload->>'currentDiscountPercent', ''))
          ~ '^[0-9]+([.][0-9]+)?$'
        then least(10000, greatest(0,
          round((source.payload->>'currentDiscountPercent')::numeric * 100)::integer
        ))
        else creator.discount_basis_points
      end
    ),
    bypass_referral_requirement = case
      when lower(btrim(coalesce(source.payload->>'bypassUnlock', '')))
        in ('true', 'false')
      then lower(btrim(source.payload->>'bypassUnlock')) = 'true'
      else creator.bypass_referral_requirement
    end,
    successful_referrals = case
      when btrim(coalesce(source.payload->>'successfulReferrals', '')) ~ '^[0-9]+$'
      then least(
        2147483647::numeric,
        (source.payload->>'successfulReferrals')::numeric
      )::integer
      else creator.successful_referrals
    end,
    payout_details = jsonb_build_object(
      'paypal_email', nullif(lower(btrim(source.payload->>'paypalEmail')), '')
    ),
    accounting_totals = coalesce(creator.accounting_totals, '{}'::jsonb)
      || jsonb_strip_nulls(jsonb_build_object(
        'earned_total', source.payload->'earnedTotal',
        'owed_total', source.payload->'owedTotal',
        'paid_total', source.payload->'paidTotal',
        'earned_vertex', source.payload->'earnedVertex',
        'earned_xoc', source.payload->'earnedXoc',
        'owed_vertex', source.payload->'owedVertex',
        'owed_xoc', source.payload->'owedXoc',
        'paid_vertex', source.payload->'paidVertex',
        'paid_xoc', source.payload->'paidXoc'
      )),
    active = not source.tombstoned
      and coalesce(source.payload->>'registrationStatus', 'active') <> 'pending_email'
      and lower(coalesce(source.payload->>'active', 'true')) <> 'false'
      and coalesce((
        select profile.status = 'active'
        from public.profiles profile
        where profile.user_id = creator.user_id
      ), true),
    source_revision = source.source_revision,
    source_hash = source.source_hash,
    backend_owner = source.backend_owner,
    updated_at = now()
  from migration.source_documents source
  where creator.legacy_sanity_id = source.legacy_sanity_id
    and source.document_type = 'referral'
    and (
      p_legacy_sanity_ids is null
      or source.legacy_sanity_id = any(p_legacy_sanity_ids)
    );
  get diagnostics v_creators = row_count;
  update accounts.login_aliases alias set
    verified = true,
    source_revision = source.source_revision,
    source_hash = source.source_hash,
    backend_owner = source.backend_owner,
    updated_at = now()
  from accounts.creator_profiles creator,
       public.profiles profile,
       migration.source_documents source
  where alias.user_id = creator.user_id
    and profile.user_id = creator.user_id
    and source.legacy_sanity_id = creator.legacy_sanity_id
    and source.document_type = 'referral'
    and not source.tombstoned
    and profile.status = 'active'
    and creator.active
    and coalesce(source.payload->>'registrationStatus', 'active') <> 'pending_email'
    and nullif(btrim(source.payload->>'emailVerifiedAt'), '') is not null
    and (
      (
        alias.alias_type = 'email'
        and alias.normalized_value = lower(btrim(source.payload->>'creatorEmail'))
      )
      or (
        alias.alias_type = 'referral_code'
        and alias.normalized_value = lower(btrim(source.payload#>>'{slug,current}'))
      )
    )
    and (
      p_legacy_sanity_ids is null
      or source.legacy_sanity_id = any(p_legacy_sanity_ids)
    );
  get diagnostics v_aliases = row_count;
  update accounts.identity_links identity set
    email_verified = true,
    last_seen_at = now(),
    source_revision = source.source_revision,
    source_hash = source.source_hash,
    backend_owner = source.backend_owner
  from accounts.creator_profiles creator,
       public.profiles profile,
       migration.source_documents source
  where identity.user_id = creator.user_id
    and profile.user_id = creator.user_id
    and source.legacy_sanity_id = creator.legacy_sanity_id
    and source.document_type = 'referral'
    and not source.tombstoned
    and profile.status = 'active'
    and creator.active
    and identity.provider = 'email'
    and lower(btrim(coalesce(identity.provider_email, ''))) =
      lower(btrim(source.payload->>'creatorEmail'))
    and coalesce(source.payload->>'registrationStatus', 'active') <> 'pending_email'
    and nullif(btrim(source.payload->>'emailVerifiedAt'), '') is not null
    and (
      p_legacy_sanity_ids is null
      or source.legacy_sanity_id = any(p_legacy_sanity_ids)
    );
  get diagnostics v_identities = row_count;
  return jsonb_build_object(
    'profiles', v_profiles,
    'creator_profiles', v_creators,
    'login_aliases', v_aliases,
    'identity_links', v_identities
  );
end;
$_$;
CREATE FUNCTION public.roo_read_oauth_intent(p_intent_id uuid, p_token_hash text) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select jsonb_build_object(
    'id', intent.id,
    'action', intent.action,
    'domain_subject', intent.domain_subject,
    'expires_at', intent.expires_at,
    'flow', intent.flow,
    'provider', intent.provider,
    'return_path', intent.return_path,
    'status', intent.status,
    'target_user_id', intent.target_user_id,
    'principal_id', intent.principal_id
  )
  from accounts.oauth_intents intent
  where intent.id = p_intent_id
    and intent.token_hash = lower(btrim(p_token_hash));
$$;
CREATE FUNCTION public.roo_read_public_content_revision() RETURNS bigint
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select count(*)
  from migration.cms_publish_commands
  where status = 'committed';
$$;
CREATE FUNCTION public.roo_read_reauth_grant(p_token_hash text, p_user_id uuid, p_purpose text) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select pg_catalog.jsonb_build_object(
    'id', grant_row.id,
    'purpose', grant_row.purpose,
    'provider', grant_row.provider,
    'expires_at', grant_row.expires_at
  )
  from accounts.reauth_grants grant_row
  join accounts.principal_auth_users mapping
    on mapping.user_id = p_user_id
   and mapping.principal_id = grant_row.principal_id
  where grant_row.token_hash = pg_catalog.lower(pg_catalog.btrim(p_token_hash))
    and grant_row.user_id = p_user_id
    and grant_row.purpose = p_purpose
    and grant_row.used_at is null
    and grant_row.bound_intent_id is null
    and grant_row.expires_at > pg_catalog.now();
$$;
CREATE FUNCTION public.roo_reclaim_referral_orphan_identity(p_token_hash text, p_orphan_user_id uuid, p_provider text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_intent accounts.oauth_intents%rowtype;
  v_grant accounts.reauth_grants%rowtype;
  v_identity auth.identities%rowtype;
  v_provider text := pg_catalog.lower(pg_catalog.btrim(p_provider));
  v_provider_subject text;
  v_source_principal_id uuid;
  v_source_mapping_count integer := 0;
  v_owner_identity_count integer := 0;
  v_target_principal_id uuid;
  v_target_status text;
  v_block_reason text;
  v_block_outcome text;
  v_public_reason text;
  v_target_providers jsonb;
  v_moved_count integer := 0;
begin
  if v_provider not in ('google', 'discord')
     or pg_catalog.lower(pg_catalog.btrim(p_token_hash)) !~ '^[0-9a-f]{64}$'
     or p_orphan_user_id is null then
    raise exception 'Identity recovery input is invalid' using errcode = '22023';
  end if;
  select * into v_intent
  from accounts.oauth_intents intent
  where intent.token_hash = pg_catalog.lower(pg_catalog.btrim(p_token_hash))
  for update;
  if not found
     or v_intent.action <> 'reclaim'
     or v_intent.flow <> 'referral'
     or v_intent.provider <> v_provider
     or v_intent.status <> 'pending'
     or v_intent.expires_at <= pg_catalog.now()
     or v_intent.target_user_id is null
     or v_intent.principal_id is null
     or v_intent.recovery_for_intent_id is null then
    raise exception 'Identity recovery intent is not active' using errcode = '42501';
  end if;
  select * into v_grant
  from accounts.reauth_grants grant_row
  where grant_row.id = v_intent.reauth_grant_id
    and grant_row.bound_intent_id = v_intent.id
    and grant_row.user_id = v_intent.target_user_id
    and grant_row.principal_id = v_intent.principal_id
    and grant_row.purpose = 'link_identity'
    and (grant_row.provider is null or grant_row.provider = v_provider)
    and grant_row.used_at is null
    and grant_row.expires_at > pg_catalog.now()
  for update;
  if not found then
    raise exception 'Recent authentication expired' using errcode = '42501';
  end if;
  select mapping.principal_id, principal.status
  into v_target_principal_id, v_target_status
  from accounts.principal_auth_users mapping
  join accounts.principals principal on principal.id = mapping.principal_id
  where mapping.user_id = v_intent.target_user_id
  for update of mapping, principal;
  perform 1
  from auth.users auth_user
  where auth_user.id = v_intent.target_user_id
  for update;
  perform 1
  from accounts.creator_profiles creator
  where creator.principal_id = v_target_principal_id
  for update;
  perform 1
  from accounts.account_roles role
  where role.principal_id = v_target_principal_id
    and role.role = 'creator'
  for update;
  if v_target_principal_id is null
     or v_target_principal_id <> v_intent.principal_id
     or v_target_status <> 'active'
     or not exists (
       select 1
       from accounts.creator_profiles creator
       where creator.principal_id = v_target_principal_id
         and creator.active
     )
     or not exists (
       select 1
       from accounts.account_roles role
       where role.principal_id = v_target_principal_id
         and role.role = 'creator'
     ) then
    raise exception 'Active creator target was not found' using errcode = '42501';
  end if;
  perform 1
  from auth.users auth_user
  where auth_user.id = p_orphan_user_id
  for update;
  select * into v_identity
  from auth.identities identity
  where identity.user_id = p_orphan_user_id
    and identity.provider = v_provider
  order by identity.last_sign_in_at desc nulls last,
    identity.created_at desc,
    identity.id desc
  limit 1
  for update;
  if found then
    v_provider_subject := v_identity.provider_id;
  end if;
  select pg_catalog.count(*)::integer into v_owner_identity_count
  from auth.identities identity
  where identity.user_id = p_orphan_user_id;
  select mapping.principal_id into v_source_principal_id
  from accounts.principal_auth_users mapping
  where mapping.user_id = p_orphan_user_id
  for update;
  if v_source_principal_id is not null then
    select pg_catalog.count(*)::integer into v_source_mapping_count
    from accounts.principal_auth_users mapping
    where mapping.principal_id = v_source_principal_id;
    perform 1
    from accounts.principals principal
    where principal.id = v_source_principal_id
    for update;
    perform 1
    from accounts.creator_profiles creator
    where creator.principal_id = v_source_principal_id
    for update;
    perform 1
    from accounts.tourney_accounts tourney_account
    where tourney_account.principal_id = v_source_principal_id
    for update;
  end if;
  if v_provider_subject is not null then
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'orphan-reclaim:' || v_provider || ':' || v_provider_subject,
        0
      )
    );
  end if;
  if p_orphan_user_id = v_intent.target_user_id
     and v_provider_subject is not null then
    perform public.roo_reconcile_auth_identity_links(v_intent.target_user_id);
    update accounts.reauth_grants
    set used_at = pg_catalog.now()
    where id = v_grant.id and used_at is null;
    update accounts.oauth_intents
    set
      claimed_user_id = v_intent.target_user_id,
      provider_subject = v_provider_subject,
      status = 'completed',
      completed_at = pg_catalog.now(),
      updated_at = pg_catalog.now()
    where id = v_intent.id;
    insert into accounts.orphan_identity_reclaim_audit (
      oauth_intent_id,
      original_link_intent_id,
      provider,
      provider_subject,
      source_user_id,
      source_principal_id,
      target_user_id,
      target_principal_id,
      outcome,
      reason,
      details
    ) values (
      v_intent.id,
      v_intent.recovery_for_intent_id,
      v_provider,
      v_provider_subject,
      p_orphan_user_id,
      v_target_principal_id,
      v_intent.target_user_id,
      v_target_principal_id,
      'already_linked',
      'identity_already_reached_target',
      pg_catalog.jsonb_build_object('identity_id', v_identity.id)
    );
    return pg_catalog.jsonb_build_object(
      'reclaimed', false,
      'alreadyLinked', true,
      'reason', 'already_linked'
    );
  end if;
  if v_provider_subject is null then
    v_block_reason := 'provider_identity_missing';
    v_block_outcome := 'blocked_not_orphan';
    v_public_reason := 'not_orphan';
  elsif v_source_principal_id is null
     or v_owner_identity_count <> 1
     or v_source_mapping_count <> 1 then
    v_block_reason := 'provider_only_orphan_required';
    v_block_outcome := 'blocked_not_orphan';
    v_public_reason := 'not_orphan';
  elsif v_source_principal_id = v_target_principal_id
     or exists (
       select 1
       from accounts.creator_profiles creator
       where creator.principal_id = v_source_principal_id
         and creator.active
     )
     or exists (
       select 1
       from accounts.tourney_accounts tourney_account
       where tourney_account.principal_id = v_source_principal_id
         and tourney_account.active
     )
     or exists (
       select 1 from accounts.account_roles historical
       where historical.principal_id = v_source_principal_id
         and historical.role = 'tourney_retired'
     ) then
    v_block_reason := 'active_domain_account';
    v_block_outcome := 'blocked_active_account';
    v_public_reason := 'active_account';
  elsif exists (
    select 1
    from accounts.identity_links projected
    where projected.provider = v_provider
      and projected.provider_subject = v_provider_subject
      and (
        projected.user_id <> p_orphan_user_id
        or projected.principal_id <> v_source_principal_id
      )
  ) or exists (
    select 1
    from auth.identities target_identity
    where target_identity.user_id = v_intent.target_user_id
      and target_identity.provider = v_provider
  ) or exists (
    select 1
    from accounts.identity_links target_link
    where target_link.principal_id = v_target_principal_id
      and target_link.provider = v_provider
  ) then
    v_block_reason := 'identity_projection_conflict';
    v_block_outcome := 'blocked_conflict';
    v_public_reason := 'conflict';
  end if;
  if v_block_reason is not null then
    update accounts.reauth_grants
    set used_at = pg_catalog.now()
    where id = v_grant.id and used_at is null;
    update accounts.oauth_intents
    set
      claimed_user_id = p_orphan_user_id,
      provider_subject = v_provider_subject,
      status = 'failed',
      failure_code = v_block_reason,
      completed_at = pg_catalog.now(),
      updated_at = pg_catalog.now()
    where id = v_intent.id;
    insert into accounts.orphan_identity_reclaim_audit (
      oauth_intent_id,
      original_link_intent_id,
      provider,
      provider_subject,
      source_user_id,
      source_principal_id,
      target_user_id,
      target_principal_id,
      outcome,
      reason,
      details
    ) values (
      v_intent.id,
      v_intent.recovery_for_intent_id,
      v_provider,
      v_provider_subject,
      p_orphan_user_id,
      v_source_principal_id,
      v_intent.target_user_id,
      v_target_principal_id,
      v_block_outcome,
      v_block_reason,
      pg_catalog.jsonb_build_object(
        'owner_identity_count', v_owner_identity_count,
        'source_mapping_count', v_source_mapping_count
      )
    );
    return pg_catalog.jsonb_build_object(
      'reclaimed', false,
      'reason', v_public_reason
    );
  end if;
  update auth.identities identity
  set
    user_id = v_intent.target_user_id,
    updated_at = pg_catalog.now()
  where identity.id = v_identity.id
    and identity.user_id = p_orphan_user_id
    and identity.provider = v_provider
    and identity.provider_id = v_provider_subject;
  get diagnostics v_moved_count = row_count;
  if v_moved_count <> 1 then
    raise exception 'Orphan identity move lost its row guard' using errcode = 'PT409';
  end if;
  update accounts.identity_links projected
  set
    user_id = v_intent.target_user_id,
    principal_id = v_target_principal_id,
    last_seen_at = pg_catalog.now(),
    metadata = projected.metadata || pg_catalog.jsonb_build_object(
      'orphan_reclaimed_at', pg_catalog.now(),
      'orphan_reclaim_audit_intent_id', v_intent.id
    )
  where projected.provider = v_provider
    and projected.provider_subject = v_provider_subject
    and projected.user_id = p_orphan_user_id
    and projected.principal_id = v_source_principal_id;
  perform public.roo_reconcile_auth_identity_links(v_intent.target_user_id);
  select coalesce(
    pg_catalog.jsonb_agg(provider_row.provider order by provider_row.provider),
    '[]'::jsonb
  ) into v_target_providers
  from (
    select distinct identity.provider
    from auth.identities identity
    where identity.user_id = v_intent.target_user_id
  ) provider_row;
  update auth.users auth_user
  set
    raw_app_meta_data = pg_catalog.jsonb_set(
      coalesce(auth_user.raw_app_meta_data, '{}'::jsonb),
      '{providers}',
      v_target_providers,
      true
    ),
    updated_at = pg_catalog.now()
  where auth_user.id = v_intent.target_user_id;
  update auth.users auth_user
  set
    raw_app_meta_data = pg_catalog.jsonb_set(
      coalesce(auth_user.raw_app_meta_data, '{}'::jsonb) - 'provider',
      '{providers}',
      '[]'::jsonb,
      true
    ),
    updated_at = pg_catalog.now()
  where auth_user.id = p_orphan_user_id;
  delete from auth.sessions session
  where session.user_id = p_orphan_user_id;
  update accounts.reauth_grants
  set used_at = pg_catalog.now()
  where id = v_grant.id and used_at is null;
  update accounts.oauth_intents
  set
    claimed_user_id = p_orphan_user_id,
    provider_subject = v_provider_subject,
    status = 'completed',
    completed_at = pg_catalog.now(),
    updated_at = pg_catalog.now()
  where id = v_intent.id;
  insert into accounts.orphan_identity_reclaim_audit (
    oauth_intent_id,
    original_link_intent_id,
    provider,
    provider_subject,
    source_user_id,
    source_principal_id,
    target_user_id,
    target_principal_id,
    outcome,
    reason,
    details
  ) values (
    v_intent.id,
    v_intent.recovery_for_intent_id,
    v_provider,
    v_provider_subject,
    p_orphan_user_id,
    v_source_principal_id,
    v_intent.target_user_id,
    v_target_principal_id,
    'reclaimed',
    'provider_only_orphan_released',
    pg_catalog.jsonb_build_object(
      'identity_id', v_identity.id,
      'owner_identity_count', v_owner_identity_count,
      'source_mapping_count', v_source_mapping_count
    )
  );
  return pg_catalog.jsonb_build_object(
    'reclaimed', true,
    'alreadyLinked', false,
    'reason', 'orphan_reclaimed',
    'account', accounts.principal_account_json(
      v_target_principal_id,
      v_intent.target_user_id
    )
  );
end;
$_$;
CREATE FUNCTION public.roo_reconcile_account_security(p_guild_id text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare v_user record; v_reconciled integer := 0; v_failed integer := 0; v_expired integer := 0; v_purged integer := 0;
begin
  update accounts.oauth_intents set status = 'expired', failure_code = 'expired', updated_at = now()
  where status = 'pending' and expires_at <= now();
  get diagnostics v_expired = row_count;
  delete from accounts.oauth_intents
  where status in ('completed', 'failed', 'expired', 'replaced')
    and updated_at < now() - interval '7 days';
  get diagnostics v_purged = row_count;
  for v_user in select auth_user.id from auth.users auth_user order by auth_user.id loop
    begin
      perform accounts.ensure_principal_for_user(v_user.id, 'migration');
      perform public.roo_reconcile_auth_identity_links(v_user.id);
      if p_guild_id ~ '^[0-9]{5,30}$' then
        perform public.roo_refresh_discord_role_assignment(v_user.id, p_guild_id);
      end if;
      v_reconciled := v_reconciled + 1;
    exception when others then
      v_failed := v_failed + 1;
    end;
  end loop;
  return jsonb_build_object(
    'reconciled', v_reconciled, 'failed', v_failed,
    'expired_intents', v_expired, 'purged_intents', v_purged
  );
end;
$_$;
CREATE FUNCTION public.roo_reconcile_and_project_commerce_shadow_sources_since(p_source_ids text[], p_document_types text[], p_snapshot_started_at timestamp with time zone) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    SET statement_timeout TO '20s'
    AS $$
declare
  v_reconciliation jsonb;
  v_projection jsonb;
begin
  v_reconciliation := public.roo_reconcile_commerce_shadow_sources_since(
    p_source_ids,
    p_document_types,
    p_snapshot_started_at
  );
  v_projection := public.roo_refresh_operational_shadow();
  return jsonb_build_object(
    'reconciliation', v_reconciliation,
    'projection', v_projection
  );
end;
$$;
CREATE FUNCTION public.roo_reconcile_auth_identity_links(p_user_id uuid) RETURNS jsonb
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select public.roo_reconcile_auth_identity_links(p_user_id, null::text);
$$;
CREATE FUNCTION public.roo_reconcile_auth_identity_links(p_user_id uuid, p_domain text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_principal_id uuid;
  v_domain text;
  v_count integer := 0;
  v_real_email text;
begin
  v_principal_id := accounts.ensure_principal_for_user(p_user_id, 'migration');
  v_domain := coalesce(
    nullif(lower(btrim(p_domain)), ''),
    accounts.principal_domain(v_principal_id)
  );
  if v_domain not in ('referral', 'tourney') then
    raise exception 'Identity link domain is invalid' using errcode = '22023';
  end if;
  if exists (
    select 1
    from auth.identities identity
    join accounts.identity_links projected
      on projected.provider = identity.provider
     and projected.provider_subject = identity.provider_id
     and projected.domain = v_domain
    where identity.user_id in (
      select mapping.user_id from accounts.principal_auth_users mapping
      where mapping.principal_id = v_principal_id
    ) and projected.principal_id <> v_principal_id
  ) then
    raise exception 'Provider identity belongs to another principal'
      using errcode = '23505';
  end if;
  if exists (
    select identity.provider
    from auth.identities identity
    join accounts.principal_auth_users mapping on mapping.user_id = identity.user_id
    where mapping.principal_id = v_principal_id
      and identity.provider in ('google', 'discord', 'apple')
    group by identity.provider
    having count(distinct identity.provider_id) > 1
  ) then
    raise exception 'Principal has conflicting provider identities'
      using errcode = '23505';
  end if;
  delete from accounts.identity_links projected
  where projected.principal_id = v_principal_id
    and projected.domain = v_domain
    and projected.backend_owner = 'supabase'
    and not exists (
      select 1 from auth.identities identity
      where identity.user_id = projected.user_id
        and identity.provider = projected.provider
        and identity.provider_id = projected.provider_subject
    );
  with desired as (
    select
      identity.user_id,
      identity.provider,
      identity.provider_id as provider_subject,
      nullif(lower(btrim(coalesce(identity.email, identity.identity_data->>'email'))), '') as provider_email,
      case when identity.provider = 'email'
        then auth_user.email_confirmed_at is not null
          and lower(coalesce(identity.email, identity.identity_data->>'email', ''))
            = lower(coalesce(auth_user.email, ''))
        else lower(coalesce(identity.identity_data->>'email_verified', 'false')) = 'true'
      end as email_verified,
      coalesce(identity.created_at, now()) as linked_at,
      identity.last_sign_in_at as last_seen_at,
      coalesce(identity.identity_data, '{}'::jsonb) as metadata
    from auth.identities identity
    join auth.users auth_user on auth_user.id = identity.user_id
    join accounts.principal_auth_users mapping on mapping.user_id = identity.user_id
    where mapping.principal_id = v_principal_id
      and identity.provider in ('email', 'google', 'apple', 'discord')
  ), written as (
    insert into accounts.identity_links (
      user_id, principal_id, provider, provider_subject, provider_email,
      email_verified, linked_at, last_seen_at, metadata, backend_owner, domain
    )
    select
      desired.user_id,
      v_principal_id,
      desired.provider,
      desired.provider_subject,
      desired.provider_email,
      desired.email_verified,
      desired.linked_at,
      desired.last_seen_at,
      desired.metadata,
      'supabase',
      v_domain
    from desired
    where not exists (
      select 1 from accounts.identity_links link
      where link.domain = v_domain
        and link.provider = desired.provider
        and link.provider_subject = desired.provider_subject
        and link.user_id = desired.user_id
        and link.principal_id = v_principal_id
        and link.provider_email is not distinct from desired.provider_email
        and link.email_verified = desired.email_verified
        and link.last_seen_at is not distinct from desired.last_seen_at
        and link.metadata::text = desired.metadata::text
        and link.backend_owner = 'supabase'
    )
    on conflict (domain, provider, provider_subject) do update set
      user_id = excluded.user_id,
      principal_id = excluded.principal_id,
      provider_email = excluded.provider_email,
      email_verified = excluded.email_verified,
      last_seen_at = excluded.last_seen_at,
      metadata = excluded.metadata,
      backend_owner = 'supabase'
  )
  select count(*) into v_count from desired;
  v_real_email := accounts.real_verified_email(v_principal_id);
  update public.profiles profile set
    primary_email = case when mapping.is_primary then v_real_email end,
    updated_at = now()
  from accounts.principal_auth_users mapping
  where mapping.user_id = profile.user_id
    and mapping.principal_id = v_principal_id
    and case
      when not mapping.is_primary then profile.primary_email is not null
      else v_real_email is not null
        and profile.primary_email is distinct from v_real_email
        and not exists (
          select 1
          from public.profiles other
          where other.principal_id <> v_principal_id
            and lower(other.primary_email) = v_real_email
        )
    end;
  return jsonb_build_object(
    'user_id', p_user_id,
    'principal_id', v_principal_id,
    'domain', v_domain,
    'identity_count', v_count
  );
end;
$$;
CREATE FUNCTION public.roo_reconcile_commerce_shadow_sources_since(p_source_ids text[], p_document_types text[], p_snapshot_started_at timestamp with time zone) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_tombstoned integer := 0;
  v_removed_cms integer := 0;
  v_preserved_concurrent integer := 0;
begin
  if p_source_ids is null
    or p_document_types is null
    or p_snapshot_started_at is null then
    raise exception 'source ids, document types, and snapshot start are required'
      using errcode = '22023';
  end if;
  if exists (
    select 1
    from unnest(p_document_types) document_type
    where not (
      document_type = any(migration.commerce_reconcilable_document_types())
    )
  ) then
    raise exception 'reconciliation requested a type outside the safe commerce scope'
      using errcode = '22023';
  end if;
  select count(*)
  into v_preserved_concurrent
  from migration.source_documents source
  where not source.tombstoned
    and source.document_type = any(p_document_types)
    and not (source.legacy_sanity_id = any(p_source_ids))
    and greatest(
      coalesce(source.source_updated_at, '-infinity'::timestamptz),
      source.last_seen_at
    ) > p_snapshot_started_at;
  update migration.source_documents source
  set
    tombstoned = true,
    tombstoned_at = coalesce(source.tombstoned_at, now()),
    last_seen_at = now()
  where not source.tombstoned
    and source.document_type = any(p_document_types)
    and not (source.legacy_sanity_id = any(p_source_ids))
    and greatest(
      coalesce(source.source_updated_at, '-infinity'::timestamptz),
      source.last_seen_at
    ) <= p_snapshot_started_at;
  get diagnostics v_tombstoned = row_count;
  delete from cms.documents document
  using migration.source_documents source
  where document.legacy_sanity_id = source.legacy_sanity_id
    and source.document_type = any(p_document_types)
    and source.tombstoned;
  get diagnostics v_removed_cms = row_count;
  return jsonb_build_object(
    'tombstoned', v_tombstoned,
    'preserved_concurrent', v_preserved_concurrent,
    'removed_cms_documents', v_removed_cms
  );
end;
$$;
CREATE FUNCTION public.roo_record_cms_image_sizes(p_asset_id text, p_sizes jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_width integer;
  v_sizes integer[];
  v_document migration.source_documents%rowtype;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0));
  select asset.width
  into v_width
  from cms.assets asset
  where asset.legacy_sanity_asset_id = p_asset_id
    and asset.legacy_sanity_asset_id like 'image-%'
    and asset.migration_status = 'verified'
    and asset.verified_at is not null;
  if not found then
    raise exception 'CMS_IMAGE_SIZES_ASSET_NOT_VERIFIED' using errcode = '22023';
  end if;
  if p_sizes is null
     or jsonb_typeof(p_sizes) <> 'array'
     or jsonb_array_length(p_sizes) > 5
     or exists (
       select 1 from jsonb_array_elements(p_sizes) size
       where size.value::text !~ '^[1-9][0-9]{0,3}$'
     ) then
    raise exception 'CMS_IMAGE_SIZES_INVALID' using errcode = '22023';
  end if;
  select coalesce(array_agg((size.value::text)::integer order by size.position), '{}'::integer[])
  into v_sizes
  from jsonb_array_elements(p_sizes) with ordinality as size(value, position);
  if v_sizes is distinct from array(select distinct width from unnest(v_sizes) width order by width)
     or v_sizes[cardinality(v_sizes)] > least(coalesce(v_width, 0), 1280) then
    raise exception 'CMS_IMAGE_SIZES_INVALID' using errcode = '22023';
  end if;
  select *
  into v_document
  from migration.source_documents
  where legacy_sanity_id = p_asset_id
  for update;
  if not found or v_document.tombstoned or v_document.document_type <> 'sanity.imageAsset' then
    raise exception 'CMS_IMAGE_SIZES_DOCUMENT_MISSING' using errcode = '22023';
  end if;
  if jsonb_typeof(v_document.payload -> 'metadata') is distinct from 'object' then
    raise exception 'CMS_IMAGE_SIZES_METADATA_INVALID' using errcode = '22023';
  end if;
  if jsonb_typeof(v_document.payload #> '{metadata,sizes}') = 'array' then
    return jsonb_build_object('recorded', false, 'sizes', v_document.payload #> '{metadata,sizes}');
  end if;
  perform public.roo_apply_document_mutations(jsonb_build_array(jsonb_build_object(
    'operation', 'replace',
    'id', p_asset_id,
    'expected_revision', v_document.source_revision,
    'document', jsonb_set(v_document.payload, '{metadata,sizes}', p_sizes)
  )));
  return jsonb_build_object('recorded', true, 'sizes', p_sizes);
end;
$_$;
CREATE FUNCTION public.roo_record_cms_upload_failure(p_upload_id uuid, p_error_code text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare v cms.uploads%rowtype;
begin
 if coalesce(p_error_code,'') !~ '^[A-Z][A-Z0-9_]{1,127}$' then raise exception 'CMS_UPLOAD_ERROR_INVALID' using errcode='22023'; end if;
 select * into v from cms.uploads where upload_id=p_upload_id for update;
 if not found then raise exception 'CMS_UPLOAD_NOT_FOUND' using errcode='P0002'; end if;
 if v.status='issued' then update cms.uploads set attempt_count=least(attempt_count+1,6),last_error_code=p_error_code,status=case when attempt_count+1>=6 then 'refused' else 'issued' end where upload_id=p_upload_id returning * into v; end if;
 return migration.cms_upload_json(v);
end;
$_$;
CREATE FUNCTION public.roo_record_commerce_metric(p_route text, p_backend text, p_cutover_generation integer, p_duration_ms integer, p_status_code integer, p_response_bytes integer DEFAULT 0) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  insert into migration.commerce_request_metrics (
    route, backend, cutover_generation, duration_ms, status_code, response_bytes
  ) values (
    lower(btrim(p_route)),
    lower(btrim(p_backend)),
    greatest(0, coalesce(p_cutover_generation, 0)),
    greatest(0, coalesce(p_duration_ms, 0)),
    p_status_code,
    greatest(0, coalesce(p_response_bytes, 0))
  );
end;
$$;
CREATE FUNCTION public.roo_record_contact_message(p_name text, p_email text, p_message text, p_client_hash text, p_status text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
  declare
    v_id uuid;
  begin
    if p_status is null or p_status not in ('pending', 'spam') then
      raise exception 'contact message status is invalid' using errcode = '22023';
    end if;
    insert into ops.contact_messages (name, email, message, client_hash, status, next_attempt_at)
    values (
      p_name,
      p_email,
      p_message,
      nullif(p_client_hash, ''),
      p_status,
      case when p_status = 'pending' then now() + interval '10 minutes' end
    )
    returning id into v_id;
    return v_id;
  end;
  $$;
CREATE FUNCTION public.roo_record_credential_recovery_error(p_operation_key text, p_expected_status text, p_error_code text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_row accounts.credential_operations%rowtype;
begin
  if p_expected_status not in ('prepared', 'auth_applied')
     or nullif(btrim(p_error_code), '') is null then
    raise exception 'Credential recovery error input is invalid'
      using errcode = '22023';
  end if;
  select *
  into v_row
  from accounts.credential_operations operation
  where operation.operation_key = p_operation_key
  for update;
  if not found then
    raise exception 'Credential operation was not found'
      using errcode = 'P0002';
  end if;
  if v_row.status = 'mirrored' then
    return jsonb_build_object(
      'id', v_row.id,
      'status', v_row.status,
      'idempotent', true
    );
  end if;
  if v_row.status is distinct from p_expected_status then
    raise exception 'Credential operation status changed'
      using errcode = 'PT409';
  end if;
  update accounts.credential_operations operation
  set
    attempt_count = operation.attempt_count + 1,
    last_error_code = left(p_error_code, 128),
    updated_at = now()
  where operation.id = v_row.id
  returning * into v_row;
  return jsonb_build_object(
    'id', v_row.id,
    'status', v_row.status,
    'idempotent', false
  );
end;
$$;
CREATE FUNCTION public.roo_record_credential_recovery_failure(p_operation_key text, p_expected_status text, p_error_code text, p_error_message text DEFAULT NULL::text, p_error_class text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_row accounts.credential_operations%rowtype;
  v_error_code text := upper(left(btrim(coalesce(p_error_code, '')), 128));
  v_error_class text;
  v_error_message text;
  v_attempt_count integer;
  v_consecutive_error_count integer;
  v_park boolean;
  v_next_retry_at timestamptz;
begin
  if p_expected_status not in ('prepared', 'auth_applied')
     or v_error_code = ''
     or (
       p_error_class is not null
       and p_error_class not in ('deterministic', 'transient')
     ) then
    raise exception 'Credential recovery failure input is invalid'
      using errcode = '22023';
  end if;
  v_error_class := coalesce(
    p_error_class,
    case
      when v_error_code in (
        'PT409',
        '55000',
        'P0002',
        'SOURCE_REVISION_CONFLICT',
        'CREDENTIAL_AUTH_PLAINTEXT_REQUIRED',
        'CREDENTIAL_MIRROR_DEAD_LETTER',
        'CREDENTIAL_SOURCE_PRECONDITION_CHANGED',
        'CREDENTIAL_SOURCE_REPAIR_REQUIRED'
      ) then 'deterministic'
      else 'transient'
    end
  );
  v_error_message := left(
    coalesce(
      nullif(btrim(p_error_message), ''),
      case v_error_code
        when 'PT409' then 'Credential source precondition changed.'
        when '55000' then 'Credential source operation is not ready.'
        when 'P0002' then 'Credential source document is unavailable.'
        when 'SOURCE_REVISION_CONFLICT' then 'Credential source revision changed.'
        when 'CREDENTIAL_AUTH_PLAINTEXT_REQUIRED' then
          'Credential recovery requires the original password request.'
        when 'CREDENTIAL_MIRROR_DEAD_LETTER' then
          'Credential fallback mirror requires manual repair.'
        when 'CREDENTIAL_SOURCE_DOCUMENT_UNAVAILABLE' then
          'Credential source document is unavailable.'
        when 'CREDENTIAL_SOURCE_PRECONDITION_CHANGED' then
          'Credential source precondition changed.'
        when 'CREDENTIAL_SOURCE_REPAIR_REQUIRED' then
          'Credential source operation requires audited repair.'
        when 'CREDENTIAL_SOURCE_WRITE_CONFLICT' then
          'Credential source write conflicted with another transaction.'
        else replace(initcap(lower(v_error_code)), '_', ' ') || '.'
      end
    ),
    512
  );
  select *
  into v_row
  from accounts.credential_operations operation
  where operation.operation_key = p_operation_key
  for update;
  if not found then
    raise exception 'Credential operation was not found'
      using errcode = 'P0002';
  end if;
  if v_row.status in ('mirrored', 'failed') then
    return jsonb_build_object(
      'status', v_row.status,
      'retry_status', 'terminal',
      'idempotent', true,
      'parked', v_row.source_recovery_blocked,
      'attempt_count', v_row.attempt_count,
      'error_code', v_row.last_error_code,
      'last_error', v_row.last_error
    );
  end if;
  if v_row.source_recovery_blocked then
    return jsonb_build_object(
      'status', 'parked',
      'retry_status', 'parked',
      'idempotent', true,
      'parked', true,
      'attempt_count', v_row.attempt_count,
      'error_code', v_row.last_error_code,
      'last_error', v_row.last_error,
      'error_class', v_row.last_error_class,
      'parked_at', v_row.source_recovery_blocked_at
    );
  end if;
  if v_row.status is distinct from p_expected_status then
    return jsonb_build_object(
      'status', v_row.status,
      'retry_status', 'stale',
      'idempotent', true,
      'parked', false,
      'attempt_count', v_row.attempt_count
    );
  end if;
  if v_row.next_retry_at is not null and v_row.next_retry_at > now() then
    return jsonb_build_object(
      'status', 'backoff',
      'retry_status', 'backoff',
      'idempotent', true,
      'parked', false,
      'attempt_count', v_row.attempt_count,
      'error_code', v_row.last_error_code,
      'last_error', v_row.last_error,
      'error_class', v_row.last_error_class,
      'next_retry_at', v_row.next_retry_at
    );
  end if;
  v_attempt_count := least(v_row.attempt_count + 1, 6);
  v_consecutive_error_count := case
    when v_row.last_error_code = v_error_code
      and v_row.last_error_class = v_error_class
      then v_row.consecutive_error_count + 1
    else 1
  end;
  v_park := (
    v_error_class = 'deterministic'
    and v_consecutive_error_count >= 2
  ) or v_attempt_count >= 6;
  v_next_retry_at := case
    when v_park then null
    when v_error_class = 'deterministic' then now() + interval '5 minutes'
    else now() + least(
      interval '1 hour',
      interval '1 minute' * power(2, least(v_attempt_count - 1, 6))
    )
  end;
  update accounts.credential_operations operation
  set
    attempt_count = v_attempt_count,
    last_error_code = v_error_code,
    last_error = v_error_message,
    last_error_class = v_error_class,
    consecutive_error_count = v_consecutive_error_count,
    next_retry_at = v_next_retry_at,
    source_recovery_blocked = v_park,
    source_recovery_blocked_at = case
      when v_park then coalesce(operation.source_recovery_blocked_at, now())
      else null
    end,
    updated_at = now()
  where operation.id = v_row.id
  returning * into v_row;
  return jsonb_build_object(
    'status', case when v_park then 'parked' else 'backoff' end,
    'retry_status', case when v_park then 'parked' else 'backoff' end,
    'idempotent', false,
    'parked', v_park,
    'attempt_count', v_row.attempt_count,
    'consecutive_error_count', v_row.consecutive_error_count,
    'error_code', v_row.last_error_code,
    'last_error', v_row.last_error,
    'error_class', v_row.last_error_class,
    'next_retry_at', v_row.next_retry_at,
    'parked_at', v_row.source_recovery_blocked_at
  );
end;
$$;
CREATE FUNCTION public.roo_record_reconciliation_checkpoint(p_counters jsonb DEFAULT '{}'::jsonb, p_parity jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_run_id uuid; v_cursor text := to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
begin
  insert into migration.sync_runs (
    direction, mode, status, started_at, completed_at, source_cursor, counters
  ) values (
    'compare', 'shadow', 'completed', now(), now(), v_cursor,
    coalesce(p_counters, '{}'::jsonb) || jsonb_build_object('parity', coalesce(p_parity, '{}'::jsonb))
  ) returning id into v_run_id;
  insert into migration.sync_cursors (
    stream_name, cursor_value, source_updated_at, last_successful_run_id, updated_at
  ) values (
    'commerce_reconciliation', v_cursor, now(), v_run_id, now()
  ) on conflict (stream_name) do update set
    cursor_value = excluded.cursor_value,
    source_updated_at = excluded.source_updated_at,
    last_successful_run_id = excluded.last_successful_run_id,
    lease_id = null, lease_expires_at = null, last_error_code = null,
    updated_at = now();
  return jsonb_build_object('run_id', v_run_id, 'cursor', v_cursor);
end;
$$;
CREATE FUNCTION public.roo_referral_accounting_loss_candidates() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  with historical as materialized (
    select
      item.value->>'_id' referral_id,
      'global'::text domain,
      event.sequence_no,
      event.event_key::text event_key,
      event.status,
      event.created_at,
      migration.referral_accounting_patch(item.value) accounting,
      (
        select count(*)::integer
        from jsonb_object_keys(
          migration.referral_accounting_patch(item.value)
        )
      ) accounting_key_count
    from migration.document_mutation_mirror_outbox event
    cross join lateral jsonb_array_elements(event.documents) item(value)
    where event.status = 'applied'
      and item.value->>'_type' = 'referral'
    union all
    select
      item.value->>'_id' referral_id,
      'commerce'::text domain,
      event.sequence_no,
      event.event_key,
      event.status,
      event.created_at,
      migration.referral_accounting_patch(item.value) accounting,
      (
        select count(*)::integer
        from jsonb_object_keys(
          migration.referral_accounting_patch(item.value)
        )
      ) accounting_key_count
    from migration.commerce_mirror_outbox event
    cross join lateral jsonb_array_elements(event.documents) item(value)
    where event.status in ('mirrored', 'superseded')
      and item.value->>'_type' = 'referral'
  ), ranked_history as materialized (
    select
      history.*,
      row_number() over (
        partition by history.referral_id
        order by history.accounting_key_count desc,
          history.created_at desc,
          history.sequence_no desc,
          history.domain,
          history.event_key
      ) history_rank
    from historical history
  ), current_referrals as (
    select
      source.legacy_sanity_id referral_id,
      source.source_revision,
      migration.referral_accounting_patch(source.payload) accounting
    from migration.source_documents source
    where source.document_type = 'referral'
      and not source.tombstoned
  ), ranked as (
    select
      current.referral_id,
      current.source_revision,
      current.accounting current_accounting,
      snapshot.domain,
      snapshot.sequence_no,
      snapshot.event_key,
      snapshot.status,
      snapshot.created_at,
      snapshot.accounting snapshot_accounting,
      snapshot.accounting_key_count
    from current_referrals current
    join ranked_history snapshot
      on snapshot.referral_id = current.referral_id
     and snapshot.history_rank = 1
  ), candidates as (
    select
      ranked.referral_id,
      ranked.source_revision,
      ranked.current_accounting,
      ranked.domain,
      ranked.sequence_no,
      ranked.event_key,
      ranked.status,
      ranked.created_at,
      ranked.snapshot_accounting,
      ranked.accounting_key_count,
      missing.missing_keys,
      count(later.sequence_no) filter (
        where exists (
          select 1
          from jsonb_each(later.accounting) field
          where ranked.snapshot_accounting ? field.key
            and field.value is distinct from
              ranked.snapshot_accounting->field.key
        )
      )::integer later_accounting_change_count
    from ranked
    cross join lateral (
      select coalesce(array_agg(key order by key), '{}'::text[]) missing_keys
      from jsonb_object_keys(ranked.snapshot_accounting) key
      where not (ranked.current_accounting ? key)
    ) missing
    left join historical later
      on later.referral_id = ranked.referral_id
     and later.created_at >= ranked.created_at
     and (later.domain, later.sequence_no)
       is distinct from (ranked.domain, ranked.sequence_no)
    group by
      ranked.referral_id,
      ranked.source_revision,
      ranked.current_accounting,
      ranked.domain,
      ranked.sequence_no,
      ranked.event_key,
      ranked.status,
      ranked.created_at,
      ranked.snapshot_accounting,
      ranked.accounting_key_count,
      missing.missing_keys
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'referral_id', candidate.referral_id,
    'current_revision', candidate.source_revision,
    'missing_accounting_keys', to_jsonb(candidate.missing_keys),
    'suggested_domain', candidate.domain,
    'suggested_sequence_no', candidate.sequence_no::text,
    'suggested_event_key', candidate.event_key,
    'suggested_event_status', candidate.status,
    'suggested_event_created_at', candidate.created_at,
    'suggested_accounting_key_count', candidate.accounting_key_count,
    'later_accounting_change_count', candidate.later_accounting_change_count,
    'unambiguous', candidate.later_accounting_change_count = 0,
    'suggested_accounting_digest', encode(
      extensions.digest(candidate.snapshot_accounting::text, 'sha256'),
      'hex'
    )
  ) order by candidate.referral_id), '[]'::jsonb)
  from candidates candidate
  where cardinality(candidate.missing_keys) > 0;
$$;
CREATE FUNCTION public.roo_referral_earnings_summary(p_referral_legacy_id text, p_referral_code text) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $_$
  with terms as (
    select booking.package_title, booking.booking_payload,
      booking.booking_payload->>'commissionCalculationVersion' = '2' as current_calculation,
      case when btrim(coalesce(booking.booking_payload->>'commissionAmount', '')) ~ '^-?[0-9]+([.][0-9]+)?$' then (booking.booking_payload->>'commissionAmount')::numeric end as stored,
      case when btrim(coalesce(booking.booking_payload->>'netAmount', '')) ~ '^-?[0-9]+([.][0-9]+)?$' then (booking.booking_payload->>'netAmount')::numeric end as net,
      case when btrim(coalesce(booking.booking_payload->>'grossAmount', '')) ~ '^-?[0-9]+([.][0-9]+)?$' then (booking.booking_payload->>'grossAmount')::numeric end as gross,
      case when btrim(coalesce(booking.booking_payload->>'commissionPercent', '')) ~ '^-?[0-9]+([.][0-9]+)?$' then (booking.booking_payload->>'commissionPercent')::numeric end as percent,
      case when btrim(coalesce(booking.booking_payload->>'couponDiscountAmount', '')) ~ '^-?[0-9]+([.][0-9]+)?$' then (booking.booking_payload->>'couponDiscountAmount')::numeric end as coupon,
      case when btrim(coalesce(booking.booking_payload->>'commissionBaseAmount', '')) ~ '^-?[0-9]+([.][0-9]+)?$' then (booking.booking_payload->>'commissionBaseAmount')::numeric end as basis
    from commerce.bookings booking
    where booking.status in ('captured', 'completed')
      and (booking.booking_payload#>>'{referral,_ref}' = p_referral_legacy_id
        or (coalesce(p_referral_code, '') <> ''
          and lower(booking.booking_payload->>'referralCode') = lower(p_referral_code))
        or (booking.booking_payload->>'commissionCalculationVersion' is distinct from '2'
          and coalesce(p_referral_code, '') = ''
          and coalesce(booking.booking_payload->>'referralCode', '') = ''))
  ), normalized as (
    select
      regexp_replace(coalesce(package_title, 'Unknown'), '\s*\(upgrade\)\s*$', '', 'i') as package_title,
      case when lower(coalesce(package_title, '')) like any(array[
        '%xoc%', '%extreme overclock%', '%performance vertex max%'
      ]) then 'xoc' else 'vertex' end as package_class,
      case
        when current_calculation then coalesce(round(stored, 2),
          round(greatest(0, coalesce(round(basis, 2), case when gross is not null then round(gross, 2) - round(coalesce(coupon, 0), 2) else round(coalesce(net, 0), 2) end)) * coalesce(percent, 0) / 100, 2))
        when stored is not null and (stored <> 0 or booking_payload ? 'dodoOriginalCommissionAmount') then stored
        else coalesce(nullif(net, 0), gross, 0) * coalesce(percent, 0) / 100
      end as earned
    from terms
  ), package_totals as (
    select package_title, round(sum(earned), 2) amount
    from normalized group by package_title
  )
  select jsonb_build_object(
    'xoc', coalesce(round(sum(earned) filter (where package_class = 'xoc'), 2), 0),
    'vertex', coalesce(round(sum(earned) filter (where package_class = 'vertex'), 2), 0),
    'total', coalesce(round(sum(earned), 2), 0),
    'byPackage', coalesce((select jsonb_object_agg(package_title, amount order by package_title) from package_totals), '{}'::jsonb)
  ) from normalized;
$_$;
CREATE FUNCTION public.roo_referral_email_readiness() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  with metrics as (
    select
      count(*) filter (
        where status in ('pending', 'sending', 'retry')
      )::bigint actionable,
      count(*) filter (
        where status = 'dead_letter'
      )::bigint dead_letters,
      count(*) filter (
        where status in ('pending', 'sending', 'retry')
          and created_at < now() - interval '300 seconds'
      )::bigint stale_actionable,
      count(*) filter (
        where status in ('pending', 'retry')
          and next_attempt_at < now() - interval '300 seconds'
      )::bigint overdue_over_300_seconds,
      count(*) filter (
        where status = 'sending' and lease_expires_at < now()
      )::bigint expired_leases,
      coalesce(floor(extract(epoch from (
        now() - min(created_at) filter (
          where status in ('pending', 'sending', 'retry')
        )
      )))::bigint, 0) oldest_actionable_age_seconds,
      coalesce(floor(extract(epoch from (
        now() - min(next_attempt_at) filter (
          where status in ('pending', 'retry')
            and next_attempt_at < now()
        )
      )))::bigint, 0) oldest_overdue_age_seconds
    from accounts.referral_email_dispatches
  )
  select jsonb_build_object(
    'ready', dead_letters = 0
      and stale_actionable = 0
      and overdue_over_300_seconds = 0
      and expired_leases = 0,
    'healthy', dead_letters = 0
      and stale_actionable = 0
      and overdue_over_300_seconds = 0
      and expired_leases = 0,
    'status_counts', coalesce((
      select jsonb_object_agg(status, dispatch_count)
      from (
        select status, count(*)::bigint dispatch_count
        from accounts.referral_email_dispatches
        group by status
      ) counts
    ), '{}'::jsonb),
    'actionable', actionable,
    'dead_letters', dead_letters,
    'stale_actionable', stale_actionable,
    'overdue_over_300_seconds', overdue_over_300_seconds,
    'expired_leases', expired_leases,
    'oldest_actionable_age_seconds', oldest_actionable_age_seconds,
    'oldest_overdue_age_seconds', oldest_overdue_age_seconds
  )
  from metrics;
$$;
CREATE FUNCTION public.roo_referral_mirror_domain_state(p_referral_ids text[] DEFAULT NULL::text[]) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_ids text[];
  v_result jsonb;
begin
  if p_referral_ids is not null then
    select coalesce(array_agg(distinct btrim(value) order by btrim(value)), '{}')
    into v_ids
    from unnest(p_referral_ids) value
    where btrim(coalesce(value, '')) ~ '^referral[.][A-Za-z0-9_-]{1,120}$';
    if cardinality(v_ids) <> cardinality(p_referral_ids)
      or cardinality(v_ids) > 500 then
      raise exception 'invalid referral mirror state request'
        using errcode = '22023';
    end if;
  else
    select coalesce(array_agg(candidate.referral_id order by candidate.referral_id), '{}')
    into v_ids
    from (
      select source.legacy_sanity_id referral_id
      from migration.source_documents source
      where source.document_type = 'referral'
        and not source.tombstoned
      order by source.legacy_sanity_id
      limit 501
    ) candidate;
    if cardinality(v_ids) > 500 then
      raise exception 'referral mirror state exceeds the 500-document limit'
        using errcode = '54000';
    end if;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'referral_id', source.legacy_sanity_id,
    'source_revision', source.source_revision,
    'source_hash', source.source_hash,
    'global_sequence', coalesce(global_event.sequence_no, 0)::text,
    'commerce_sequence', coalesce(commerce_event.sequence_no, 0)::text
  ) order by source.legacy_sanity_id), '[]'::jsonb)
  into v_result
  from migration.source_documents source
  left join lateral (
    select event.sequence_no
    from migration.document_mutation_mirror_outbox event
    where event.status = 'applied'
      and event.document_ids @> array[source.legacy_sanity_id]
    order by event.sequence_no desc
    limit 1
  ) global_event on true
  left join lateral (
    select event.sequence_no
    from migration.commerce_mirror_outbox event
    where event.status in ('mirrored', 'superseded')
      and event.document_ids @> array[source.legacy_sanity_id]
    order by event.sequence_no desc
    limit 1
  ) commerce_event on true
  where source.document_type = 'referral'
    and not source.tombstoned
    and source.legacy_sanity_id = any(v_ids);
  return v_result;
end;
$_$;
CREATE FUNCTION public.roo_referral_recovery_snapshot(p_referral_id text, p_domain text, p_sequence_no bigint) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_referral_id text := btrim(coalesce(p_referral_id, ''));
  v_domain text := lower(btrim(coalesce(p_domain, '')));
  v_document jsonb;
  v_event_key text;
  v_status text;
  v_created_at timestamptz;
  v_accounting jsonb;
begin
  if v_referral_id !~ '^referral[.][A-Za-z0-9_-]{1,120}$'
    or v_domain not in ('global', 'commerce')
    or coalesce(p_sequence_no, 0) < 1 then
    raise exception 'invalid referral recovery snapshot request'
      using errcode = '22023';
  end if;
  if v_domain = 'global' then
    select
      item.value,
      event.event_key::text,
      event.status,
      event.created_at
    into v_document, v_event_key, v_status, v_created_at
    from migration.document_mutation_mirror_outbox event
    cross join lateral jsonb_array_elements(event.documents) item(value)
    where event.sequence_no = p_sequence_no
      and item.value->>'_id' = v_referral_id
      and item.value->>'_type' = 'referral'
    limit 1;
  else
    select
      item.value,
      event.event_key,
      event.status,
      event.created_at
    into v_document, v_event_key, v_status, v_created_at
    from migration.commerce_mirror_outbox event
    cross join lateral jsonb_array_elements(event.documents) item(value)
    where event.sequence_no = p_sequence_no
      and item.value->>'_id' = v_referral_id
      and item.value->>'_type' = 'referral'
    limit 1;
  end if;
  if v_document is null then
    raise exception 'referral recovery snapshot not found'
      using errcode = 'P0002';
  end if;
  v_accounting := migration.referral_accounting_patch(v_document);
  return jsonb_build_object(
    'referral_id', v_referral_id,
    'domain', v_domain,
    'sequence_no', p_sequence_no::text,
    'event_key', v_event_key,
    'event_status', v_status,
    'event_created_at', v_created_at,
    'source_revision', nullif(v_document->>'_rev', ''),
    'accounting', v_accounting,
    'accounting_keys', coalesce((
      select jsonb_agg(key order by key)
      from jsonb_object_keys(v_accounting) key
    ), '[]'::jsonb),
    'accounting_digest', encode(
      extensions.digest(v_accounting::text, 'sha256'),
      'hex'
    )
  );
end;
$_$;
CREATE FUNCTION public.roo_refresh_discord_role_assignment(p_user_id uuid, p_guild_id text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_principal_id uuid;
  v_discord_user_id text;
  v_tourney accounts.tourney_accounts%rowtype;
  v_desired_role text := 'none';
  v_row accounts.discord_role_assignments%rowtype;
begin
  if p_user_id is null or p_guild_id !~ '^[0-9]{5,30}$' then
    raise exception 'Discord role assignment request is invalid' using errcode = '22023';
  end if;
  select mapping.principal_id into v_principal_id
  from accounts.principal_auth_users mapping where mapping.user_id = p_user_id;
  if v_principal_id is null then
    raise exception 'Account principal was not found' using errcode = 'P0002';
  end if;
  select * into v_tourney from accounts.tourney_accounts account
  where account.principal_id = v_principal_id;
  select identity_link.provider_subject into v_discord_user_id
  from accounts.identity_links identity_link
  where identity_link.principal_id = v_principal_id
    and identity_link.provider = 'discord'
  limit 1;
  if v_tourney.user_id is null then
    return jsonb_build_object('queued', false, 'reason', 'tourney_not_linked');
  end if;
  v_desired_role := case
    when not v_tourney.active or v_tourney.lifecycle_status <> 'approved' then 'none'
    when v_tourney.role = 'tourney_player' then 'participant'
    when v_tourney.role in ('tourney_owner', 'tourney_caster') then 'host'
    else 'none'
  end;
  if v_discord_user_id is null then
    update accounts.discord_role_assignments assignment set
      user_id = v_tourney.user_id,
      player_id = case when v_tourney.role = 'tourney_player'
        then v_tourney.legacy_sanity_id else null end,
      previous_discord_user_id = assignment.discord_user_id,
      desired_role = 'none', tourney_role = v_tourney.role,
      generation = case when assignment.desired_role <> 'none'
        then assignment.generation + 1 else assignment.generation end,
      status = case
        when assignment.desired_role = 'none'
          and assignment.status = 'applied'
          and assignment.applied_role = 'none'
          and assignment.applied_generation = assignment.generation
          then 'applied'
        else 'pending' end,
      attempt_count = case when assignment.desired_role <> 'none'
        then 0 else assignment.attempt_count end,
      lease_id = null, lease_expires_at = null,
      last_error = null, blocked_at = null, updated_at = now()
    where assignment.principal_id = v_principal_id returning * into v_row;
    if not found then
      return jsonb_build_object('queued', false, 'reason', 'discord_not_linked');
    end if;
  else
    insert into accounts.discord_role_assignments (
      user_id, principal_id, player_id, discord_user_id, guild_id, tourney_role,
      desired_role, status
    ) values (
      v_tourney.user_id, v_principal_id,
      case when v_tourney.role = 'tourney_player' then v_tourney.legacy_sanity_id else null end,
      v_discord_user_id, p_guild_id, v_tourney.role, v_desired_role, 'pending'
    ) on conflict (principal_id) do update set
      user_id = excluded.user_id,
      player_id = excluded.player_id,
      stale_discord_user_ids = case
        when accounts.discord_role_assignments.discord_user_id <> excluded.discord_user_id
        then array(
          select distinct stale_id from unnest(
            coalesce(accounts.discord_role_assignments.stale_discord_user_ids, '{}'::text[])
            || array[accounts.discord_role_assignments.discord_user_id]
          ) stale_id
          where stale_id is not null and stale_id <> excluded.discord_user_id
        )
        else accounts.discord_role_assignments.stale_discord_user_ids end,
      previous_discord_user_id = case
        when accounts.discord_role_assignments.discord_user_id <> excluded.discord_user_id
          then accounts.discord_role_assignments.discord_user_id
        else accounts.discord_role_assignments.previous_discord_user_id end,
      discord_user_id = excluded.discord_user_id,
      guild_id = excluded.guild_id,
      tourney_role = excluded.tourney_role,
      desired_role = excluded.desired_role,
      generation = case when
        accounts.discord_role_assignments.discord_user_id <> excluded.discord_user_id
        or accounts.discord_role_assignments.guild_id <> excluded.guild_id
        or accounts.discord_role_assignments.tourney_role is distinct from excluded.tourney_role
        or accounts.discord_role_assignments.desired_role <> excluded.desired_role
        then accounts.discord_role_assignments.generation + 1
        else accounts.discord_role_assignments.generation end,
      status = case
        when accounts.discord_role_assignments.discord_user_id = excluded.discord_user_id
          and accounts.discord_role_assignments.guild_id = excluded.guild_id
          and accounts.discord_role_assignments.tourney_role is not distinct from excluded.tourney_role
          and accounts.discord_role_assignments.desired_role = excluded.desired_role
          and accounts.discord_role_assignments.status in ('blocked','blocked_reauth')
          then 'blocked_reauth'
        when accounts.discord_role_assignments.discord_user_id = excluded.discord_user_id
          and accounts.discord_role_assignments.guild_id = excluded.guild_id
          and accounts.discord_role_assignments.tourney_role is not distinct from excluded.tourney_role
          and accounts.discord_role_assignments.desired_role = excluded.desired_role
          and accounts.discord_role_assignments.status = 'applied'
          and accounts.discord_role_assignments.applied_generation = accounts.discord_role_assignments.generation
          and accounts.discord_role_assignments.applied_role = excluded.desired_role
          then 'applied'
        when accounts.discord_role_assignments.discord_user_id = excluded.discord_user_id
          and accounts.discord_role_assignments.guild_id = excluded.guild_id
          and accounts.discord_role_assignments.tourney_role is not distinct from excluded.tourney_role
          and accounts.discord_role_assignments.desired_role = excluded.desired_role
          then accounts.discord_role_assignments.status
        else 'pending' end,
      attempt_count = case when
        accounts.discord_role_assignments.discord_user_id <> excluded.discord_user_id
        or accounts.discord_role_assignments.guild_id <> excluded.guild_id
        or accounts.discord_role_assignments.tourney_role is distinct from excluded.tourney_role
        or accounts.discord_role_assignments.desired_role <> excluded.desired_role
        then 0 else accounts.discord_role_assignments.attempt_count end,
      lease_id = case
        when accounts.discord_role_assignments.discord_user_id = excluded.discord_user_id
          and accounts.discord_role_assignments.guild_id = excluded.guild_id
          and accounts.discord_role_assignments.tourney_role is not distinct from excluded.tourney_role
          and accounts.discord_role_assignments.desired_role = excluded.desired_role
          and accounts.discord_role_assignments.status = 'processing'
          then accounts.discord_role_assignments.lease_id
        else null end,
      lease_expires_at = case
        when accounts.discord_role_assignments.discord_user_id = excluded.discord_user_id
          and accounts.discord_role_assignments.guild_id = excluded.guild_id
          and accounts.discord_role_assignments.tourney_role is not distinct from excluded.tourney_role
          and accounts.discord_role_assignments.desired_role = excluded.desired_role
          and accounts.discord_role_assignments.status = 'processing'
          then accounts.discord_role_assignments.lease_expires_at
        else null end,
      last_error = case
        when accounts.discord_role_assignments.discord_user_id = excluded.discord_user_id
          and accounts.discord_role_assignments.guild_id = excluded.guild_id
          and accounts.discord_role_assignments.tourney_role is not distinct from excluded.tourney_role
          and accounts.discord_role_assignments.desired_role = excluded.desired_role
          then accounts.discord_role_assignments.last_error
        else null end,
      blocked_at = case
        when accounts.discord_role_assignments.discord_user_id = excluded.discord_user_id
          and accounts.discord_role_assignments.guild_id = excluded.guild_id
          and accounts.discord_role_assignments.tourney_role is not distinct from excluded.tourney_role
          and accounts.discord_role_assignments.desired_role = excluded.desired_role
          and accounts.discord_role_assignments.status in ('blocked','blocked_reauth')
          then coalesce(
            accounts.discord_role_assignments.blocked_at,
            accounts.discord_role_assignments.updated_at
          )
        else null end,
      updated_at = now()
    returning * into v_row;
  end if;
  return jsonb_build_object(
    'queued', true, 'user_id', v_row.user_id,
    'principal_id', v_row.principal_id,
    'player_id', v_row.player_id,
    'discord_user_id', v_row.discord_user_id,
    'previous_discord_user_id', v_row.previous_discord_user_id,
    'stale_discord_user_ids', v_row.stale_discord_user_ids,
    'guild_id', v_row.guild_id, 'tourney_role', v_row.tourney_role,
    'desired_role', v_row.desired_role, 'applied_role', v_row.applied_role,
    'generation', v_row.generation, 'status', v_row.status
  );
end;
$_$;
CREATE FUNCTION public.roo_refresh_operational_shadow() RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_projection jsonb;
  v_extensions jsonb;
  v_cleanup jsonb;
  v_recovery_fields integer;
begin
  v_projection := public.roo_project_operational_shadow();
  v_extensions := migration.project_commerce_extensions(null);
  perform migration.restore_commerce_owners(null);
  v_recovery_fields := migration.project_commerce_recovery_fields(null);
  v_cleanup := public.roo_cleanup_operational_shadow();
  return jsonb_build_object(
    'projection', v_projection,
    'extensions', v_extensions,
    'recovery_fields', v_recovery_fields,
    'cleanup', v_cleanup
  );
end;
$$;
CREATE FUNCTION public.roo_refuse_cms_upload(p_upload_id uuid, p_error_code text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare v cms.uploads%rowtype;
begin
 if coalesce(p_error_code,'') !~ '^[A-Z][A-Z0-9_]{1,127}$' then raise exception 'CMS_UPLOAD_ERROR_INVALID' using errcode='22023'; end if;
 select * into v from cms.uploads where upload_id=p_upload_id for update;
 if not found then raise exception 'CMS_UPLOAD_NOT_FOUND' using errcode='P0002'; end if;
 if v.status='issued' then update cms.uploads set status='refused',last_error_code=p_error_code where upload_id=p_upload_id returning * into v; end if;
 return migration.cms_upload_json(v);
end;
$_$;
CREATE FUNCTION public.roo_register_verified_cms_asset(p_asset jsonb, p_asset_document jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare a cms.assets%rowtype; v_id text:=p_asset->>'legacy_sanity_asset_id';v_sha1 text:=p_asset_document->>'sha1hash';v_kind text; v_extension text:=p_asset_document->>'extension';v_result jsonb;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0));
 if p_asset is null or p_asset_document is null or jsonb_typeof(p_asset)<>'object' or jsonb_typeof(p_asset_document)<>'object' or v_id is null or v_sha1 is null or v_extension is null or v_sha1 !~ '^[0-9a-f]{40}$' or v_extension !~ '^(png|jpg|jpeg|gif|webp|avif|svg|zip|exe)$' or (p_asset->>'sha256') is null or p_asset->>'sha256' !~ '^[0-9a-f]{64}$' or p_asset->>'byte_size' is null or (p_asset->>'byte_size')::bigint<=0 or p_asset_document->>'_id' is distinct from v_id or (p_asset_document->>'size')::bigint is distinct from (p_asset->>'byte_size')::bigint or p_asset_document->>'mimeType' is distinct from p_asset->>'mime_type' then raise exception 'CMS_ASSET_INVALID' using errcode='22023'; end if;
 v_kind:=case when v_id like 'image-%' then 'image' when v_id like 'file-%' then 'file' else null end;
 if v_kind is null or p_asset_document->>'_type' is distinct from 'sanity.'||v_kind||'Asset' or p_asset->>'storage_bucket' is distinct from (case when v_kind='image' then 'site-content-public' else 'optimization-builds-private' end) or p_asset->>'storage_path' is distinct from (case when v_kind='image' then 'images/' else 'builds/' end)||v_sha1||'.'||v_extension then raise exception 'CMS_ASSET_IDENTITY_INVALID' using errcode='22023'; end if;
 if (v_kind='image' and (v_extension not in ('png','jpg','jpeg','gif','webp','avif','svg') or p_asset->>'mime_type' is distinct from (case v_extension when 'png' then 'image/png' when 'jpg' then 'image/jpeg' when 'jpeg' then 'image/jpeg' when 'gif' then 'image/gif' when 'webp' then 'image/webp' when 'avif' then 'image/avif' when 'svg' then 'image/svg+xml' end))) or (v_kind='file' and v_extension not in ('zip','exe')) then raise exception 'CMS_ASSET_TYPE_INVALID' using errcode='22023'; end if;
 if v_kind='image' then
  if (p_asset->>'byte_size')::bigint>20971520 or coalesce((p_asset->>'width')::integer,0)<=0 or coalesce((p_asset->>'height')::integer,0)<=0 or v_id is distinct from 'image-'||v_sha1||'-'||(p_asset->>'width')||'x'||(p_asset->>'height')||'-'||v_extension or p_asset_document#>>'{metadata,dimensions,width}' is distinct from p_asset->>'width' or p_asset_document#>>'{metadata,dimensions,height}' is distinct from p_asset->>'height' or coalesce(p_asset_document->>'url','') !~ '^https?://' or p_asset_document->>'url' is distinct from p_asset->>'source_url' then raise exception 'CMS_IMAGE_INVALID' using errcode='22023'; end if;
 else
  if (p_asset->>'byte_size')::bigint>67108864 or v_id is distinct from 'file-'||v_sha1||'-'||v_extension or (p_asset_document ? 'url' and p_asset_document->'url' <> 'null'::jsonb) or p_asset->>'mime_type' not in ('application/zip','application/x-zip-compressed','application/octet-stream','application/vnd.microsoft.portable-executable','application/x-msdownload') then raise exception 'CMS_FILE_INVALID' using errcode='22023'; end if;
 end if;
 select * into a from cms.assets where legacy_sanity_asset_id=v_id for update;
 if found then
  if (a.storage_bucket,a.storage_path,a.sha256,a.byte_size,a.mime_type,a.width,a.height) is distinct from (p_asset->>'storage_bucket',p_asset->>'storage_path',p_asset->>'sha256',(p_asset->>'byte_size')::bigint,p_asset->>'mime_type',nullif(p_asset->>'width','')::integer,nullif(p_asset->>'height','')::integer) then raise exception 'CMS_ASSET_COLLISION' using errcode='23505'; end if;
  if not exists(select 1 from migration.source_documents where legacy_sanity_id=v_id) then
    perform public.roo_apply_document_mutations(jsonb_build_array(jsonb_build_object('operation','create','document',p_asset_document)));
  elsif not exists(select 1 from migration.source_documents where legacy_sanity_id=v_id and not tombstoned and document_type=p_asset_document->>'_type' and payload->>'sha1hash'=v_sha1 and payload->>'size'=p_asset_document->>'size' and payload->>'mimeType'=p_asset_document->>'mimeType' and payload->>'extension'=v_extension and (v_kind<>'image' or payload#>>'{metadata,dimensions,width}'=p_asset_document#>>'{metadata,dimensions,width}' and payload#>>'{metadata,dimensions,height}'=p_asset_document#>>'{metadata,dimensions,height}')) then
    raise exception 'CMS_ASSET_SOURCE_COLLISION' using errcode='23505';
  end if;
  if a.migration_status<>'verified' or a.verified_at is null then update cms.assets set migration_status='verified',verified_at=now() where id=a.id; end if;
  return jsonb_build_object('asset_id',a.id,'legacy_sanity_asset_id',v_id,'storage_bucket',a.storage_bucket,'verified',true,'replayed',true);
 end if;
 v_result:=public.roo_upsert_asset(p_asset);
 if not exists(select 1 from migration.source_documents where legacy_sanity_id=v_id) then
  perform public.roo_apply_document_mutations(jsonb_build_array(jsonb_build_object('operation','create','document',p_asset_document)));
 elsif not exists(select 1 from migration.source_documents where legacy_sanity_id=v_id and not tombstoned and document_type=p_asset_document->>'_type' and payload->>'sha1hash'=v_sha1 and payload->>'size'=p_asset_document->>'size' and payload->>'mimeType'=p_asset_document->>'mimeType' and payload->>'extension'=v_extension and (v_kind<>'image' or (payload#>>'{metadata,dimensions,width}'=p_asset_document#>>'{metadata,dimensions,width}' and payload#>>'{metadata,dimensions,height}'=p_asset_document#>>'{metadata,dimensions,height}'))) then
  raise exception 'CMS_ASSET_SOURCE_COLLISION' using errcode='23505';
 end if;
 return v_result||jsonb_build_object('replayed',false);
end;
$_$;
CREATE FUNCTION public.roo_requeue_referral_email_dispatch(p_referral_id text, p_dispatch_kind text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_referral_id text := btrim(coalesce(p_referral_id, ''));
  v_kind text := lower(btrim(coalesce(p_dispatch_kind, '')));
  v_dispatch accounts.referral_email_dispatches%rowtype;
  v_blocked_reason text;
  v_source_error text;
begin
  if v_referral_id = ''
    or char_length(v_referral_id) > 256
    or v_kind not in ('registration_verification', 'password_reset') then
    raise exception 'invalid referral email requeue request'
      using errcode = '22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'referral-email:' || v_kind || ':' || v_referral_id,
      0
    )
  );
  select * into v_dispatch
  from accounts.referral_email_dispatches dispatch
  where dispatch.referral_id = v_referral_id
    and dispatch.dispatch_kind = v_kind
  order by dispatch.created_at desc, dispatch.id desc
  limit 1
  for update;
  if not found then
    raise exception 'referral email dispatch not found'
      using errcode = 'P0002';
  end if;
  if v_dispatch.status = 'resolved' then
    return jsonb_build_object(
      'dispatch_id', v_dispatch.id,
      'idempotency_key', v_dispatch.idempotency_key,
      'status', v_dispatch.status,
      'sent', false,
      'dead_letter', false,
      'requeued', false,
      'idempotent', true,
      'recovery_blocked_reason', 'dispatch_resolved'
    );
  end if;
  if v_dispatch.status <> 'dead_letter' then
    return jsonb_build_object(
      'dispatch_id', v_dispatch.id,
      'idempotency_key', v_dispatch.idempotency_key,
      'status', v_dispatch.status,
      'sent', v_dispatch.status = 'sent',
      'dead_letter', false,
      'requeued', false,
      'idempotent', true,
      'recovery_blocked_reason', null
    );
  end if;
  v_source_error := accounts.referral_email_dispatch_source_error(
    v_dispatch.referral_id,
    v_dispatch.dispatch_kind,
    v_dispatch.recipient_hash,
    v_dispatch.token_hash,
    v_dispatch.expires_at
  );
  v_blocked_reason := case
    when v_source_error is not null then v_source_error
    when v_dispatch.expires_at <= now() then 'link_expired'
    when nullif(v_dispatch.delivery_payload->>'token', '') is null
      then 'delivery_token_missing'
    when encode(
      extensions.digest(v_dispatch.delivery_payload->>'token', 'sha256'),
      'hex'
    ) <> v_dispatch.token_hash then 'delivery_token_invalid'
    else null
  end;
  if v_source_error is not null then
    update accounts.referral_email_dispatches
    set last_error_code = 'source_state_changed',
        delivery_payload = delivery_payload - 'token',
        updated_at = now()
    where id = v_dispatch.id;
  end if;
  if v_blocked_reason is not null then
    return jsonb_build_object(
      'dispatch_id', v_dispatch.id,
      'idempotency_key', v_dispatch.idempotency_key,
      'status', v_dispatch.status,
      'sent', false,
      'dead_letter', true,
      'requeued', false,
      'idempotent', true,
      'recovery_blocked_reason', v_blocked_reason
    );
  end if;
  insert into accounts.referral_email_dispatch_actions (
    dispatch_id,
    action,
    previous_status,
    previous_attempt_count,
    actor
  ) values (
    v_dispatch.id,
    'requeue',
    v_dispatch.status,
    v_dispatch.attempt_count,
    'service_role_recovery'
  );
  update accounts.referral_email_dispatches dispatch
  set
    status = 'retry',
    attempt_count = 0,
    next_attempt_at = now(),
    lease_id = null,
    lease_expires_at = null,
    last_error_code = null,
    dead_lettered_at = null,
    updated_at = now()
  where dispatch.id = v_dispatch.id
  returning * into v_dispatch;
  return jsonb_build_object(
    'dispatch_id', v_dispatch.id,
    'idempotency_key', v_dispatch.idempotency_key,
    'status', v_dispatch.status,
    'sent', false,
    'dead_letter', false,
    'requeued', true,
    'idempotent', false,
    'recovery_blocked_reason', null
  );
end;
$$;
CREATE FUNCTION public.roo_resolve_account_alias(p_identifier text) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select accounts.principal_account_json(alias.principal_id, alias.user_id)
    || jsonb_build_object('legacy_sanity_id', creator.legacy_sanity_id)
  from accounts.login_aliases alias
  join accounts.creator_profiles creator
    on creator.principal_id = alias.principal_id
  where alias.normalized_value = lower(btrim(p_identifier))
    and alias.alias_type in ('email', 'referral_code')
  order by case alias.alias_type when 'email' then 0 else 1 end
  limit 1;
$$;
CREATE FUNCTION public.roo_resolve_referral_email_dispatch(p_idempotency_key text, p_resolution_code text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_key text := btrim(coalesce(p_idempotency_key, ''));
  v_resolution_code text := left(
    regexp_replace(
      lower(btrim(coalesce(p_resolution_code, ''))),
      '[^a-z0-9_.:-]',
      '_',
      'g'
    ),
    128
  );
  v_dispatch accounts.referral_email_dispatches%rowtype;
begin
  if v_key !~ '^referral-email-[0-9a-f]{64}$'
    or v_resolution_code = '' then
    raise exception 'invalid referral email resolution request'
      using errcode = '22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('referral-email-resolution:' || v_key, 0)
  );
  select * into v_dispatch
  from accounts.referral_email_dispatches
  where idempotency_key = v_key
  for update;
  if not found then
    raise exception 'referral email dispatch not found'
      using errcode = 'P0002';
  end if;
  if v_dispatch.status = 'resolved' then
    return jsonb_build_object(
      'dispatch_id', v_dispatch.id,
      'status', v_dispatch.status,
      'resolved', true,
      'idempotent', true,
      'resolution_code', v_dispatch.resolution_code
    );
  end if;
  if v_dispatch.status <> 'dead_letter' then
    raise exception 'only a dead-letter referral email dispatch can be resolved'
      using errcode = '55000';
  end if;
  insert into accounts.referral_email_dispatch_actions (
    dispatch_id,
    action,
    previous_status,
    previous_attempt_count,
    actor,
    reason_code
  ) values (
    v_dispatch.id,
    'resolve_without_resend',
    v_dispatch.status,
    v_dispatch.attempt_count,
    'service_role_resolution',
    v_resolution_code
  );
  update accounts.referral_email_dispatches
  set status = 'resolved',
      resolved_at = now(),
      resolution_code = v_resolution_code,
      lease_id = null,
      lease_expires_at = null,
      updated_at = now()
  where id = v_dispatch.id
    and status = 'dead_letter'
  returning * into v_dispatch;
  if not found then
    raise exception 'referral email dispatch resolution conflict'
      using errcode = 'PT409';
  end if;
  return jsonb_build_object(
    'dispatch_id', v_dispatch.id,
    'status', v_dispatch.status,
    'resolved', true,
    'idempotent', false,
    'resolution_code', v_dispatch.resolution_code
  );
end;
$_$;
CREATE FUNCTION public.roo_resolve_tourney_account_alias(p_identifier text) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_needle text := lower(btrim(coalesce(p_identifier, '')));
  v_result jsonb;
  v_player_id text;
  v_matches integer := 0;
begin
  if v_needle = '' or length(v_needle) > 254 then
    return null;
  end if;
  select accounts.principal_account_json(alias.principal_id, alias.user_id)
      || jsonb_build_object('legacy_sanity_id', tourney.legacy_sanity_id)
    into v_result
  from accounts.login_aliases alias
  join accounts.tourney_accounts tourney
    on tourney.principal_id = alias.principal_id
  where alias.normalized_value = v_needle
    and alias.alias_type in ('tourney_username', 'tourney_email', 'email')
  order by case alias.alias_type
    when 'tourney_username' then 0 when 'tourney_email' then 1 else 2
  end
  limit 1;
  if v_result is not null then
    return v_result;
  end if;
  -- The roster table is created by the application (ensureTourneyPlayerSchema),
  -- not by a migration, so tolerate its absence instead of failing the lookup.
  if to_regclass('tourney.tourney_players') is null then
    return null;
  end if;
  -- Withdrawn, denied and removed registrations are excluded so a departed
  -- player's name cannot shadow a live one. Any failure reading the roster
  -- degrades to "the display name did not resolve" rather than propagating: this
  -- runs inside sign-in, where an exception would take out username and email
  -- sign-in too.
  begin
    select count(*), min(player.id)
      into v_matches, v_player_id
    from tourney.tourney_players player
    where lower(btrim(coalesce(player.display_name, ''))) = v_needle
      and player.status in ('approved', 'pending');
  exception when others then
    return null;
  end;
  if v_matches <> 1 or v_player_id is null then
    return null;
  end if;
  -- legacy_sanity_id carries the roster row id through the account import, so it
  -- is the mapping that does not depend on principal_id having been backfilled
  -- onto the player row.
  select accounts.principal_account_json(tourney.principal_id, tourney.user_id)
      || jsonb_build_object('legacy_sanity_id', tourney.legacy_sanity_id)
    into v_result
  from accounts.tourney_accounts tourney
  where tourney.legacy_sanity_id = v_player_id
  limit 1;
  return v_result;
end;
$$;
CREATE FUNCTION public.roo_resume_prepared_credential_operation(p_operation_key text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_operation accounts.credential_operations%rowtype; v_principal uuid; v_auth_hash text; v_checkpoint jsonb;
begin
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity',0));
 select operation.principal_id into v_principal from accounts.credential_operations operation where operation.operation_key=p_operation_key;
 if v_principal is null then return jsonb_build_object('resumed',false); end if;
 perform 1 from accounts.principals principal where principal.id=v_principal and principal.status='active' for update;
 if not found then raise exception 'Active principal was not found' using errcode='P0002'; end if;
 select * into v_operation from accounts.credential_operations operation where operation.operation_key=p_operation_key for update;
 if v_operation.principal_id is distinct from v_principal or v_operation.source_backend not in ('sanity','supabase') or not exists(select 1 from accounts.principal_auth_users identity_link where identity_link.user_id=v_operation.user_id and identity_link.principal_id=v_operation.principal_id) then raise exception 'Credential operation identity changed' using errcode='55000'; end if;
 if v_operation.status<>'prepared' then return jsonb_build_object('resumed',false,'status',v_operation.status); end if;
 if v_operation.source_recovery_blocked and v_operation.last_error_code is distinct from 'CREDENTIAL_AUTH_PLAINTEXT_REQUIRED' then return jsonb_build_object('resumed',false,'status','parked'); end if;
 select encrypted_password into v_auth_hash from auth.users where id=v_operation.user_id;
 if v_operation.password_hash is null or v_auth_hash is null or v_auth_hash is distinct from v_operation.password_hash then return jsonb_build_object('resumed',false,'status','prepared','auth_password_hash',v_auth_hash); end if;
 v_checkpoint:=public.roo_mark_credential_operation_v2(p_operation_key,'auth_applied',null);
 return v_checkpoint||jsonb_build_object('resumed',true);
end;
$$;
CREATE FUNCTION public.roo_revoke_device(p_entitlement_id uuid, p_request_id text, p_reason text, p_actor_user_id uuid DEFAULT NULL::uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if p_actor_user_id is not null then
    perform accounts.require_active_principal_for_user(p_actor_user_id);
  end if;
  return licensing.roo_revoke_device_without_principal_check(
    p_entitlement_id,
    p_request_id,
    p_reason,
    p_actor_user_id
  );
end;
$$;
CREATE FUNCTION public.roo_rotate_principal_sessions(p_principal_id uuid) RETURNS bigint
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_version bigint;
begin
  update accounts.principals set session_version = session_version + 1, updated_at = now()
  where id = p_principal_id and status = 'active'
  returning session_version into v_version;
  if v_version is null then raise exception 'Active principal was not found' using errcode = 'P0002'; end if;
  delete from auth.sessions session
  where session.user_id in (
    select mapping.user_id from accounts.principal_auth_users mapping
    where mapping.principal_id = p_principal_id
  );
  return v_version;
end;
$$;
CREATE FUNCTION public.roo_set_commerce_starts_paused(p_expected_generation integer, p_paused boolean, p_reason text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_previous migration.commerce_control%rowtype;
  v_next migration.commerce_control%rowtype;
begin
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'A commerce-control reason is required' using errcode = '22023';
  end if;
  select * into v_previous from migration.commerce_control
  where singleton for update;
  if not found or v_previous.generation <> p_expected_generation then
    raise exception 'Commerce generation changed' using errcode = 'PT409';
  end if;
  update migration.commerce_control
  set starts_paused = p_paused,
      change_reason = left(btrim(p_reason), 240),
      updated_at = now()
  where singleton
  returning * into v_next;
  insert into migration.commerce_control_events (
    previous_backend, next_backend, previous_generation, next_generation,
    starts_paused, reason
  ) values (
    v_previous.primary_backend, v_next.primary_backend,
    v_previous.generation, v_next.generation,
    v_next.starts_paused, left(btrim(p_reason), 240)
  );
  return public.roo_commerce_control();
end;
$$;
CREATE FUNCTION public.roo_shadow_summary() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select jsonb_build_object(
    'source_documents', (select count(*) from migration.source_documents where not tombstoned),
    'cms_documents', (select count(*) from cms.documents),
    'cms_assets', (select count(*) from cms.assets),
    'auth_users', (select count(*) from auth.users),
    'open_drift_findings', (
      select count(*) from migration.drift_findings where status = 'open'
    ),
    'dead_letters', (
      select count(*) from migration.dead_letters where resolved_at is null
    )
  );
$$;
CREATE FUNCTION public.roo_start_reconcile_cleanup_run(p_lease_seconds integer DEFAULT 180) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_now timestamptz; v_lease timestamptz; v_run_id uuid;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0));
  v_now := clock_timestamp();
  perform commerce.expire_timed_out_reconcile_runs(v_now);
  v_lease := v_now + make_interval(secs => greatest(1, least(coalesce(p_lease_seconds, 180), 900)));
  insert into commerce.reconcile_cleanup_runs (state, lease_expires_at, started_at) values ('running', v_lease, v_now) returning run_id into v_run_id;
  return jsonb_build_object('run_id', v_run_id, 'lease_expires_at', v_lease);
end;
$$;
CREATE FUNCTION public.roo_tombstone_and_project_commerce_shadow_ids(p_ids text[], p_deleted_at timestamp with time zone DEFAULT now()) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    SET statement_timeout TO '20s'
    AS $$
declare
  v_tombstones jsonb;
  v_projection jsonb;
begin
  if p_ids is null
    or cardinality(p_ids) > 500
    or exists (
      select 1 from unnest(p_ids) id
      where nullif(btrim(coalesce(id, '')), '') is null
    )
    or exists (
      select 1
      from migration.source_documents source
      where source.legacy_sanity_id = any(p_ids)
        and not (
          source.document_type = any(
            migration.commerce_reconcilable_document_types()
          )
        )
    ) then
    raise exception 'commerce tombstones contain an invalid source id or type'
      using errcode = '22023';
  end if;
  v_tombstones := public.roo_tombstone_shadow_ids(
    p_ids,
    coalesce(p_deleted_at, now())
  );
  v_projection := public.roo_refresh_operational_shadow();
  return jsonb_build_object(
    'tombstones', v_tombstones,
    'projection', v_projection
  );
end;
$$;
CREATE FUNCTION public.roo_tombstone_shadow_ids(p_ids text[], p_deleted_at timestamp with time zone DEFAULT now()) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_deleted_at timestamptz := coalesce(p_deleted_at, now());
  v_inserted integer := 0;
  v_tombstoned integer := 0;
  v_removed_cms integer := 0;
  v_disabled_profiles integer := 0;
  v_disabled_creators integer := 0;
begin
  if p_ids is null then
    raise exception 'p_ids is required'
      using errcode = '22023';
  end if;
  with normalized_ids as (
    select distinct btrim(value) as legacy_sanity_id
    from unnest(p_ids) as item(value)
    where nullif(btrim(value), '') is not null
  ), placeholders as (
    select
      legacy_sanity_id,
      jsonb_build_object(
        '_id', legacy_sanity_id,
        '_type', '__tombstone__'
      ) as payload
    from normalized_ids
  )
  insert into migration.source_documents (
    legacy_sanity_id,
    document_type,
    source_revision,
    source_hash,
    payload,
    source_created_at,
    source_updated_at,
    first_seen_at,
    last_seen_at,
    operational_imported,
    cms_imported,
    tombstoned,
    tombstoned_at
  )
  select
    legacy_sanity_id,
    '__tombstone__',
    null,
    encode(extensions.digest(payload::text, 'sha256'), 'hex'),
    payload,
    null,
    null,
    now(),
    now(),
    false,
    false,
    true,
    v_deleted_at
  from placeholders
  on conflict (legacy_sanity_id) do nothing;
  get diagnostics v_inserted = row_count;
  update migration.source_documents source
  set
    tombstoned = true,
    tombstoned_at = greatest(
      coalesce(source.tombstoned_at, '-infinity'::timestamptz),
      v_deleted_at
    ),
    last_seen_at = now()
  where source.legacy_sanity_id = any(p_ids)
    and (
      not source.tombstoned
      or source.tombstoned_at is null
      or source.tombstoned_at < v_deleted_at
    );
  get diagnostics v_tombstoned = row_count;
  delete from cms.documents document
  using migration.source_documents source
  where document.legacy_sanity_id = source.legacy_sanity_id
    and source.tombstoned
    and source.legacy_sanity_id = any(p_ids);
  get diagnostics v_removed_cms = row_count;
  update public.profiles profile
  set status = 'disabled', updated_at = now()
  from migration.source_documents source
  where profile.legacy_sanity_id = source.legacy_sanity_id
    and source.document_type = 'referral'
    and source.tombstoned
    and source.legacy_sanity_id = any(p_ids);
  get diagnostics v_disabled_profiles = row_count;
  update accounts.creator_profiles creator
  set active = false, backend_owner = 'sanity', updated_at = now()
  from migration.source_documents source
  where creator.legacy_sanity_id = source.legacy_sanity_id
    and source.document_type = 'referral'
    and source.tombstoned
    and source.legacy_sanity_id = any(p_ids);
  get diagnostics v_disabled_creators = row_count;
  return jsonb_build_object(
    'tombstoned', v_inserted + v_tombstoned,
    'inserted_tombstones', v_inserted,
    'removed_cms_documents', v_removed_cms,
    'disabled_profiles', v_disabled_profiles,
    'disabled_creator_profiles', v_disabled_creators
  );
end;
$$;
CREATE FUNCTION public.roo_upgrade_booking_chain(p_root_legacy_id text, p_after_id text DEFAULT NULL::text, p_limit integer DEFAULT 250) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select coalesce(jsonb_agg(
    booking.booking_payload || jsonb_build_object(
      '_id', booking.legacy_sanity_id,
      'status', booking.status,
      'packageTitle', booking.package_title,
      'netAmount', booking.booking_payload->'netAmount',
      'grossAmount', booking.booking_payload->'grossAmount',
      'packagePrice', booking.booking_payload->'packagePrice'
    ) order by booking.legacy_sanity_id
  ), '[]'::jsonb)
  from (
    select candidate.* from commerce.bookings candidate
    where candidate.status in ('captured', 'completed')
      and candidate.legacy_sanity_id > coalesce(p_after_id, '')
      and (
        candidate.legacy_sanity_id = p_root_legacy_id
        or candidate.booking_payload->>'originalOrderId' = p_root_legacy_id
      )
    order by candidate.legacy_sanity_id
    limit greatest(1, least(coalesce(p_limit, 250), 500))
  ) booking;
$$;
CREATE FUNCTION public.roo_upsert_asset(p_asset jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_id text := btrim(p_asset->>'legacy_sanity_asset_id');
  v_source_url text := btrim(p_asset->>'source_url');
  v_storage_bucket text := lower(btrim(p_asset->>'storage_bucket'));
  v_storage_path text := btrim(p_asset->>'storage_path');
  v_mime_type text := lower(btrim(p_asset->>'mime_type'));
  v_sha256 text := lower(btrim(p_asset->>'sha256'));
  v_asset_id uuid;
begin
  if v_id = '' or v_source_url = '' or v_storage_path = '' then
    raise exception 'asset import is missing identity or path'
      using errcode = '22023';
  end if;
  if v_storage_bucket not in (
    'site-content-public',
    'optimization-builds-private'
  ) then
    raise exception 'asset storage bucket is invalid'
      using errcode = '22023';
  end if;
  if v_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'asset checksum is invalid'
      using errcode = '22023';
  end if;
  if coalesce((p_asset->>'byte_size')::bigint, -1) < 0 then
    raise exception 'asset size is invalid'
      using errcode = '22023';
  end if;
  insert into cms.assets (
    legacy_sanity_asset_id,
    source_url,
    storage_bucket,
    storage_path,
    mime_type,
    byte_size,
    sha256,
    width,
    height,
    hotspot,
    crop,
    metadata,
    migration_status,
    copied_at,
    verified_at,
    updated_at
  )
  values (
    v_id,
    v_source_url,
    v_storage_bucket,
    v_storage_path,
    v_mime_type,
    (p_asset->>'byte_size')::bigint,
    v_sha256,
    nullif(p_asset->>'width', '')::integer,
    nullif(p_asset->>'height', '')::integer,
    p_asset->'hotspot',
    p_asset->'crop',
    coalesce(p_asset->'metadata', '{}'::jsonb),
    'verified',
    now(),
    now(),
    now()
  )
  on conflict (legacy_sanity_asset_id) do update
  set
    source_url = excluded.source_url,
    storage_bucket = excluded.storage_bucket,
    storage_path = excluded.storage_path,
    mime_type = excluded.mime_type,
    byte_size = excluded.byte_size,
    sha256 = excluded.sha256,
    width = excluded.width,
    height = excluded.height,
    hotspot = excluded.hotspot,
    crop = excluded.crop,
    metadata = excluded.metadata,
    migration_status = 'verified',
    copied_at = coalesce(cms.assets.copied_at, now()),
    verified_at = now(),
    updated_at = now()
  returning id into v_asset_id;
  return jsonb_build_object(
    'asset_id', v_asset_id,
    'legacy_sanity_asset_id', v_id,
    'storage_bucket', v_storage_bucket,
    'verified', true
  );
end;
$_$;
CREATE FUNCTION public.roo_upsert_native_creator_account(p_account jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_user_id uuid := (p_account->>'user_id')::uuid;
  v_email text := lower(btrim(p_account->>'primary_email'));
  v_code text := lower(btrim(p_account->>'referral_code'));
  v_legacy_id text := nullif(p_account->>'legacy_sanity_id', '');
  v_source_hash text := nullif(lower(p_account->>'source_hash'), '');
  v_source_revision text := nullif(p_account->>'source_revision', '');
  v_registration_status text := coalesce(
    nullif(lower(btrim(p_account->>'registration_status')), ''),
    'active'
  );
  v_account_active boolean := false;
  v_email_verified boolean := false;
  v_domain text;
  v_source migration.source_documents%rowtype;
begin
  if v_user_id is null
     or v_email is null
     or v_email = ''
     or v_code is null
     or v_code = '' then
    raise exception 'native creator account is incomplete'
      using errcode = '22023';
  end if;
  if v_source_hash is not null and v_source_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'native creator source hash is invalid'
      using errcode = '22023';
  end if;
  if v_registration_status not in ('active', 'pending_email') then
    raise exception 'native creator registration status is invalid'
      using errcode = '22023';
  end if;
  if v_legacy_id is not null and v_source_revision is not null then
    select * into v_source
    from migration.source_documents source
    where source.legacy_sanity_id = v_legacy_id
      and source.document_type = 'referral'
      and not source.tombstoned
    for share;
    if found and (
      v_source.source_revision is distinct from v_source_revision
      or coalesce(v_source.payload->>'registrationStatus', 'active')
        is distinct from v_registration_status
    ) then
      raise exception 'native creator source state changed'
        using errcode = 'PT409';
    end if;
  end if;
  v_account_active := v_registration_status = 'active';
  v_email_verified := v_account_active;
  insert into public.profiles (
    user_id,
    primary_email,
    display_name,
    status,
    legacy_sanity_id,
    source_revision,
    source_hash,
    source_backend,
    updated_at
  )
  values (
    v_user_id,
    v_email,
    coalesce(p_account->>'display_name', v_code),
    case when v_account_active then 'active' else 'pending' end,
    v_legacy_id,
    nullif(p_account->>'source_revision', ''),
    v_source_hash,
    'supabase',
    now()
  )
  on conflict (user_id) do update
  set
    primary_email = excluded.primary_email,
    display_name = excluded.display_name,
    status = case
      when public.profiles.status in ('disabled', 'deleted')
        then public.profiles.status
      else excluded.status
    end,
    legacy_sanity_id = coalesce(excluded.legacy_sanity_id, public.profiles.legacy_sanity_id),
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    source_backend = 'supabase',
    updated_at = now();
  insert into accounts.account_roles (
    user_id,
    role,
    source_backend,
    legacy_sanity_id,
    source_revision,
    source_hash,
    backend_owner
  )
  select
    v_user_id,
    role,
    'supabase',
    v_legacy_id,
    nullif(p_account->>'source_revision', ''),
    v_source_hash,
    'supabase'
  from unnest(array['customer', 'creator']) role
  on conflict (user_id, role) do update
  set
    source_backend = 'supabase',
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    backend_owner = 'supabase';
  insert into accounts.login_aliases (
    user_id,
    alias_type,
    normalized_value,
    verified,
    legacy_sanity_id,
    source_revision,
    source_hash,
    backend_owner,
    updated_at
  )
  values
    (
      v_user_id,
      'email',
      v_email,
      v_email_verified,
      v_legacy_id,
      nullif(p_account->>'source_revision', ''),
      v_source_hash,
      'supabase',
      now()
    ),
    (
      v_user_id,
      'referral_code',
      v_code,
      v_email_verified,
      v_legacy_id,
      nullif(p_account->>'source_revision', ''),
      v_source_hash,
      'supabase',
      now()
    )
  on conflict (alias_type, normalized_value) do update
  set
    verified = accounts.login_aliases.verified or excluded.verified,
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    backend_owner = 'supabase',
    updated_at = now()
  where accounts.login_aliases.user_id = excluded.user_id;
  insert into accounts.credential_migrations (
    user_id,
    legacy_sanity_id,
    legacy_source,
    credential_kind,
    status,
    source_revision,
    source_hash,
    backend_owner,
    imported_at,
    upgraded_at,
    updated_at
  )
  values (
    v_user_id,
    v_legacy_id,
    'none',
    'bcrypt',
    'upgraded',
    nullif(p_account->>'source_revision', ''),
    v_source_hash,
    'supabase',
    now(),
    now(),
    now()
  )
  on conflict (user_id) do update
  set
    legacy_sanity_id = coalesce(excluded.legacy_sanity_id, accounts.credential_migrations.legacy_sanity_id),
    legacy_source = 'none',
    credential_kind = 'bcrypt',
    status = 'upgraded',
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    backend_owner = 'supabase',
    imported_at = coalesce(accounts.credential_migrations.imported_at, now()),
    upgraded_at = coalesce(accounts.credential_migrations.upgraded_at, now()),
    failure_reason = null,
    updated_at = now();
  insert into accounts.creator_profiles (
    user_id,
    referral_code,
    paypal_email,
    contact_discord,
    active,
    legacy_sanity_id,
    source_revision,
    source_hash,
    backend_owner,
    updated_at
  )
  values (
    v_user_id,
    v_code,
    nullif(lower(btrim(p_account->>'paypal_email')), ''),
    nullif(p_account->>'contact_discord', ''),
    v_account_active,
    v_legacy_id,
    nullif(p_account->>'source_revision', ''),
    v_source_hash,
    'supabase',
    now()
  )
  on conflict (user_id) do update
  set
    referral_code = excluded.referral_code,
    paypal_email = excluded.paypal_email,
    contact_discord = excluded.contact_discord,
    active = excluded.active and not exists (
      select 1
      from public.profiles profile
      where profile.user_id = excluded.user_id
        and profile.status in ('disabled', 'deleted')
    ),
    legacy_sanity_id = coalesce(excluded.legacy_sanity_id, accounts.creator_profiles.legacy_sanity_id),
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    backend_owner = 'supabase',
    updated_at = now();
  -- Resolved after accounts.creator_profiles is written above, so a brand-new
  -- creator resolves to 'referral' rather than relying on the column default.
  select accounts.principal_domain(profile.principal_id)
  into v_domain
  from public.profiles profile
  where profile.user_id = v_user_id;
  insert into accounts.identity_links (
    user_id,
    provider,
    provider_subject,
    provider_email,
    email_verified,
    linked_at,
    last_seen_at,
    metadata,
    legacy_sanity_id,
    source_revision,
    source_hash,
    backend_owner,
    domain
  )
  values (
    v_user_id,
    'email',
    'email:' || v_user_id::text,
    v_email,
    v_email_verified,
    now(),
    now(),
    jsonb_build_object('native', true),
    v_legacy_id,
    nullif(p_account->>'source_revision', ''),
    v_source_hash,
    'supabase',
    coalesce(v_domain, 'referral')
  )
  on conflict (domain, provider, provider_subject) do update
  set
    provider_email = excluded.provider_email,
    email_verified = accounts.identity_links.email_verified
      or excluded.email_verified,
    last_seen_at = now(),
    source_revision = excluded.source_revision,
    source_hash = excluded.source_hash,
    backend_owner = 'supabase';
  return jsonb_build_object('user_id', v_user_id, 'upserted', true);
end;
$_$;
CREATE FUNCTION public.roo_validate_referral_session(p_creator_legacy_id text, p_session_version bigint DEFAULT 1) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select accounts.principal_account_json(creator.principal_id, creator.user_id)
  from accounts.creator_profiles creator
  join accounts.principals principal on principal.id = creator.principal_id
  where creator.legacy_sanity_id = p_creator_legacy_id
    and creator.active
    and principal.status = 'active'
    and principal.session_version = coalesce(p_session_version, 1);
$$;
CREATE TABLE accounts.account_roles (
    user_id uuid NOT NULL,
    role text NOT NULL,
    granted_at timestamp with time zone DEFAULT now() NOT NULL,
    granted_by uuid,
    source_backend text DEFAULT 'supabase'::text NOT NULL,
    legacy_sanity_id text,
    source_revision text,
    source_hash text,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    principal_id uuid NOT NULL,
    CONSTRAINT account_roles_role_check CHECK ((role = ANY (ARRAY['customer'::text, 'creator'::text, 'tourney_player'::text, 'tourney_viewer'::text, 'tourney_caster'::text, 'tourney_owner'::text, 'administrator'::text, 'tourney_retired'::text]))),
    CONSTRAINT account_roles_source_backend_check CHECK ((source_backend = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT accounts_account_roles_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text])))
);
CREATE TABLE accounts.creator_fallback_authorities (
    legacy_creator_id text NOT NULL,
    document_id text GENERATED ALWAYS AS (('referralAuthAuthority.'::text || substr(encode(extensions.digest(legacy_creator_id, 'sha256'::text), 'hex'::text), 1, 64))) STORED,
    principal_id uuid NOT NULL,
    referral_code text NOT NULL,
    principal_session_version bigint NOT NULL,
    principal_status text NOT NULL,
    creator_active boolean NOT NULL,
    creator_role_present boolean NOT NULL,
    credential_version bigint NOT NULL,
    credential_changed_at timestamp with time zone NOT NULL,
    current_record boolean DEFAULT true NOT NULL,
    authority_version bigint DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT creator_fallback_authorities_authority_version_check CHECK ((authority_version > 0)),
    CONSTRAINT creator_fallback_authorities_credential_version_check CHECK ((credential_version > 0)),
    CONSTRAINT creator_fallback_authorities_legacy_creator_id_check CHECK (((legacy_creator_id ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'::text) AND (POSITION(('..'::text) IN (legacy_creator_id)) = 0))),
    CONSTRAINT creator_fallback_authorities_principal_session_version_check CHECK ((principal_session_version > 0)),
    CONSTRAINT creator_fallback_authorities_principal_status_check CHECK ((principal_status = ANY (ARRAY['active'::text, 'disabled'::text, 'deleted'::text]))),
    CONSTRAINT creator_fallback_authorities_referral_code_check CHECK (((referral_code = lower(btrim(referral_code))) AND ((char_length(referral_code) >= 2) AND (char_length(referral_code) <= 50))))
);
CREATE TABLE accounts.creator_profiles (
    user_id uuid NOT NULL,
    referral_code text NOT NULL,
    paypal_email text,
    contact_discord text,
    contact_telegram text,
    contact_phone text,
    commission_basis_points integer DEFAULT 1000 NOT NULL,
    discount_basis_points integer DEFAULT 0 NOT NULL,
    successful_referrals integer DEFAULT 0 NOT NULL,
    payout_details jsonb DEFAULT '{}'::jsonb NOT NULL,
    accounting_totals jsonb DEFAULT '{}'::jsonb NOT NULL,
    active boolean DEFAULT true NOT NULL,
    legacy_sanity_id text,
    source_revision text,
    source_hash text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    principal_id uuid NOT NULL,
    total_basis_points integer DEFAULT 1500 NOT NULL,
    bypass_referral_requirement boolean DEFAULT false NOT NULL,
    terms_version bigint DEFAULT 1 NOT NULL,
    CONSTRAINT accounts_creator_profiles_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT creator_profiles_commission_basis_points_check CHECK (((commission_basis_points >= 0) AND (commission_basis_points <= 10000))),
    CONSTRAINT creator_profiles_discount_basis_points_check CHECK (((discount_basis_points >= 0) AND (discount_basis_points <= 10000))),
    CONSTRAINT creator_profiles_paypal_email_check CHECK (((paypal_email IS NULL) OR (paypal_email = lower(btrim(paypal_email))))),
    CONSTRAINT creator_profiles_referral_code_check CHECK (((referral_code = lower(btrim(referral_code))) AND ((char_length(referral_code) >= 2) AND (char_length(referral_code) <= 50)))),
    CONSTRAINT creator_profiles_successful_referrals_check CHECK ((successful_referrals >= 0)),
    CONSTRAINT creator_profiles_terms_allocation_check CHECK (((commission_basis_points + discount_basis_points) <= total_basis_points)),
    CONSTRAINT creator_profiles_terms_version_check CHECK ((terms_version > 0)),
    CONSTRAINT creator_profiles_total_basis_points_check CHECK (((total_basis_points >= 0) AND (total_basis_points <= 10000)))
);
CREATE TABLE accounts.creator_terms_audit (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    command_id text NOT NULL,
    creator_user_id uuid NOT NULL,
    actor text NOT NULL,
    reason text NOT NULL,
    request_hash text NOT NULL,
    old_terms jsonb NOT NULL,
    new_terms jsonb NOT NULL,
    source_revision text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT creator_terms_audit_actor_check CHECK ((actor = 'ref_admin_key'::text)),
    CONSTRAINT creator_terms_audit_new_terms_check CHECK ((jsonb_typeof(new_terms) = 'object'::text)),
    CONSTRAINT creator_terms_audit_old_terms_check CHECK ((jsonb_typeof(old_terms) = 'object'::text)),
    CONSTRAINT creator_terms_audit_reason_check CHECK (((char_length(reason) >= 3) AND (char_length(reason) <= 500))),
    CONSTRAINT creator_terms_audit_request_hash_check CHECK ((request_hash ~ '^[a-f0-9]{64}$'::text))
);
CREATE TABLE accounts.credential_migrations (
    user_id uuid NOT NULL,
    legacy_sanity_id text,
    legacy_source text NOT NULL,
    credential_kind text NOT NULL,
    status text NOT NULL,
    source_revision text,
    imported_at timestamp with time zone,
    upgraded_at timestamp with time zone,
    last_attempt_at timestamp with time zone,
    attempt_count integer DEFAULT 0 NOT NULL,
    failure_reason text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    source_hash text,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    principal_id uuid NOT NULL,
    CONSTRAINT accounts_credential_migrations_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT credential_migrations_attempt_count_check CHECK ((attempt_count >= 0)),
    CONSTRAINT credential_migrations_credential_kind_check CHECK ((credential_kind = ANY (ARRAY['bcrypt'::text, 'legacy_plaintext'::text, 'none'::text]))),
    CONSTRAINT credential_migrations_legacy_source_check CHECK ((legacy_source = ANY (ARRAY['referral'::text, 'tourney'::text, 'none'::text]))),
    CONSTRAINT credential_migrations_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'imported'::text, 'upgraded'::text, 'blocked'::text])))
);
CREATE TABLE accounts.credential_operations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    operation_key text NOT NULL,
    user_id uuid NOT NULL,
    principal_id uuid NOT NULL,
    password_hash text NOT NULL,
    status text DEFAULT 'prepared'::text NOT NULL,
    source_revision text,
    attempt_count integer DEFAULT 0 NOT NULL,
    last_error_code text,
    auth_applied_at timestamp with time zone,
    mirrored_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    source_backend text,
    source_document_id text,
    source_expected_revision text,
    source_preconditions jsonb,
    source_mutation jsonb,
    source_applied_revision text,
    source_applied_at timestamp with time zone,
    sessions_revoked_at timestamp with time zone,
    source_recovery_blocked boolean DEFAULT false NOT NULL,
    last_error text,
    last_error_class text,
    consecutive_error_count integer DEFAULT 0 NOT NULL,
    next_retry_at timestamp with time zone,
    source_recovery_blocked_at timestamp with time zone,
    CONSTRAINT credential_operations_attempt_count_check CHECK ((attempt_count >= 0)),
    CONSTRAINT credential_operations_consecutive_error_count_check CHECK ((consecutive_error_count >= 0)),
    CONSTRAINT credential_operations_last_error_class_check CHECK (((last_error_class IS NULL) OR (last_error_class = ANY (ARRAY['deterministic'::text, 'transient'::text])))),
    CONSTRAINT credential_operations_password_hash_check CHECK ((password_hash ~ '^\$2[aby]\$[0-9]{2}\$'::text)),
    CONSTRAINT credential_operations_source_applied_check CHECK ((((source_applied_at IS NULL) AND (source_applied_revision IS NULL)) OR ((source_applied_at IS NOT NULL) AND (source_applied_revision IS NOT NULL)))),
    CONSTRAINT credential_operations_source_backend_check CHECK ((source_backend = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT credential_operations_source_document_id_check CHECK (((source_document_id IS NULL) OR ((source_document_id ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'::text) AND (POSITION(('..'::text) IN (source_document_id)) = 0)))),
    CONSTRAINT credential_operations_source_mutation_check CHECK (((source_mutation IS NULL) OR (jsonb_typeof(source_mutation) = 'object'::text))),
    CONSTRAINT credential_operations_source_preconditions_check CHECK (((source_preconditions IS NULL) OR (jsonb_typeof(source_preconditions) = 'object'::text))),
    CONSTRAINT credential_operations_status_check CHECK ((status = ANY (ARRAY['prepared'::text, 'auth_applied'::text, 'mirrored'::text, 'failed'::text])))
);
CREATE TABLE accounts.discord_role_assignments (
    user_id uuid NOT NULL,
    discord_user_id text NOT NULL,
    previous_discord_user_id text,
    guild_id text NOT NULL,
    tourney_role text,
    desired_role text DEFAULT 'none'::text NOT NULL,
    applied_role text DEFAULT 'none'::text NOT NULL,
    generation bigint DEFAULT 1 NOT NULL,
    applied_generation bigint DEFAULT 0 NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempt_count integer DEFAULT 0 NOT NULL,
    last_error text,
    joined_at timestamp with time zone,
    applied_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    principal_id uuid NOT NULL,
    player_id text,
    stale_discord_user_ids text[] DEFAULT '{}'::text[] NOT NULL,
    lease_id uuid,
    lease_expires_at timestamp with time zone,
    max_attempts integer DEFAULT 12 NOT NULL,
    blocked_at timestamp with time zone,
    pending_since timestamp with time zone,
    CONSTRAINT discord_role_assignments_applied_generation_check CHECK ((applied_generation >= 0)),
    CONSTRAINT discord_role_assignments_applied_role_check CHECK ((applied_role = ANY (ARRAY['none'::text, 'participant'::text, 'host'::text]))),
    CONSTRAINT discord_role_assignments_attempt_count_check CHECK ((attempt_count >= 0)),
    CONSTRAINT discord_role_assignments_desired_role_check CHECK ((desired_role = ANY (ARRAY['none'::text, 'participant'::text, 'host'::text]))),
    CONSTRAINT discord_role_assignments_discord_user_id_check CHECK ((discord_user_id ~ '^[0-9]{5,30}$'::text)),
    CONSTRAINT discord_role_assignments_generation_check CHECK ((generation > 0)),
    CONSTRAINT discord_role_assignments_guild_id_check CHECK ((guild_id ~ '^[0-9]{5,30}$'::text)),
    CONSTRAINT discord_role_assignments_previous_discord_user_id_check CHECK (((previous_discord_user_id IS NULL) OR (previous_discord_user_id ~ '^[0-9]{5,30}$'::text))),
    CONSTRAINT discord_role_assignments_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'processing'::text, 'applied'::text, 'retry'::text, 'blocked'::text, 'blocked_reauth'::text, 'dead_letter'::text]))),
    CONSTRAINT discord_role_assignments_tourney_role_check CHECK (((tourney_role IS NULL) OR (tourney_role = ANY (ARRAY['tourney_player'::text, 'tourney_viewer'::text, 'tourney_caster'::text, 'tourney_owner'::text]))))
);
CREATE TABLE accounts.identity_links (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    provider text NOT NULL,
    provider_subject text NOT NULL,
    provider_email text,
    email_verified boolean DEFAULT false NOT NULL,
    linked_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    legacy_sanity_id text,
    source_revision text,
    source_hash text,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    principal_id uuid NOT NULL,
    domain text DEFAULT 'referral'::text NOT NULL,
    CONSTRAINT accounts_identity_links_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text, 'tourney_link'::text, 'referral_link'::text]))),
    CONSTRAINT identity_links_domain_check CHECK ((domain = ANY (ARRAY['referral'::text, 'tourney'::text]))),
    CONSTRAINT identity_links_provider_check CHECK ((provider = ANY (ARRAY['email'::text, 'google'::text, 'apple'::text, 'discord'::text]))),
    CONSTRAINT identity_links_provider_email_check CHECK (((provider_email IS NULL) OR (provider_email = lower(btrim(provider_email)))))
);
CREATE TABLE accounts.login_aliases (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    alias_type text NOT NULL,
    normalized_value text NOT NULL,
    verified boolean DEFAULT false NOT NULL,
    legacy_sanity_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    source_revision text,
    source_hash text,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    principal_id uuid NOT NULL,
    CONSTRAINT accounts_login_aliases_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT login_aliases_alias_type_check CHECK ((alias_type = ANY (ARRAY['email'::text, 'referral_code'::text, 'tourney_username'::text, 'tourney_email'::text]))),
    CONSTRAINT login_aliases_normalized_value_check CHECK (((normalized_value = lower(btrim(normalized_value))) AND ((char_length(normalized_value) >= 1) AND (char_length(normalized_value) <= 254))))
);
CREATE TABLE accounts.oauth_intents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    token_hash text NOT NULL,
    flow text NOT NULL,
    action text NOT NULL,
    provider text NOT NULL,
    target_user_id uuid,
    claimed_user_id uuid,
    domain_subject text,
    return_path text NOT NULL,
    provider_subject text,
    status text DEFAULT 'pending'::text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    completed_at timestamp with time zone,
    failure_code text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    principal_id uuid,
    reauth_grant_id uuid,
    reauth_purpose text,
    recovery_for_intent_id uuid,
    CONSTRAINT oauth_intents_action_check CHECK ((action = ANY (ARRAY['signin'::text, 'signup'::text, 'link'::text, 'reauth'::text, 'merge'::text, 'reclaim'::text]))),
    CONSTRAINT oauth_intents_domain_subject_check CHECK (((domain_subject IS NULL) OR (char_length(domain_subject) <= 300))),
    CONSTRAINT oauth_intents_flow_check CHECK ((flow = ANY (ARRAY['referral'::text, 'tourney'::text]))),
    CONSTRAINT oauth_intents_provider_check CHECK ((provider = ANY (ARRAY['google'::text, 'discord'::text]))),
    CONSTRAINT oauth_intents_provider_subject_check CHECK (((provider_subject IS NULL) OR (char_length(provider_subject) <= 300))),
    CONSTRAINT oauth_intents_reauth_purpose_check CHECK ((((action = 'reauth'::text) = (reauth_purpose IS NOT NULL)) AND ((reauth_purpose IS NULL) OR (reauth_purpose = ANY (ARRAY['link_identity'::text, 'unlink_identity'::text, 'merge_account'::text, 'change_password'::text]))))),
    CONSTRAINT oauth_intents_reclaim_source_check CHECK (((action = 'reclaim'::text) = (recovery_for_intent_id IS NOT NULL))),
    CONSTRAINT oauth_intents_return_path_check CHECK ((("left"(return_path, 1) = '/'::text) AND ("left"(return_path, 2) <> '//'::text) AND (return_path !~ '[[:cntrl:]\\]'::text) AND (char_length(return_path) <= 500))),
    CONSTRAINT oauth_intents_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'completed'::text, 'failed'::text, 'expired'::text, 'replaced'::text]))),
    CONSTRAINT oauth_intents_target_action_check CHECK (((action = ANY (ARRAY['link'::text, 'reauth'::text, 'merge'::text, 'reclaim'::text])) = (target_user_id IS NOT NULL))),
    CONSTRAINT oauth_intents_token_hash_check CHECK ((token_hash ~ '^[0-9a-f]{64}$'::text))
);
CREATE TABLE accounts.orphan_identity_reclaim_audit (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    oauth_intent_id uuid NOT NULL,
    original_link_intent_id uuid,
    provider text NOT NULL,
    provider_subject text,
    source_user_id uuid,
    source_principal_id uuid,
    target_user_id uuid NOT NULL,
    target_principal_id uuid NOT NULL,
    outcome text NOT NULL,
    reason text NOT NULL,
    details jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT orphan_identity_reclaim_audit_outcome_check CHECK ((outcome = ANY (ARRAY['reclaimed'::text, 'already_linked'::text, 'blocked_active_account'::text, 'blocked_not_orphan'::text, 'blocked_conflict'::text]))),
    CONSTRAINT orphan_identity_reclaim_audit_provider_check CHECK ((provider = ANY (ARRAY['google'::text, 'discord'::text]))),
    CONSTRAINT orphan_identity_reclaim_audit_provider_subject_check CHECK (((provider_subject IS NULL) OR (char_length(provider_subject) <= 300)))
);
CREATE TABLE accounts.principal_auth_users (
    principal_id uuid NOT NULL,
    user_id uuid NOT NULL,
    is_primary boolean DEFAULT false NOT NULL,
    linked_at timestamp with time zone DEFAULT now() NOT NULL,
    verified_at timestamp with time zone,
    source text DEFAULT 'migration'::text NOT NULL,
    CONSTRAINT principal_auth_users_source_check CHECK ((source = ANY (ARRAY['migration'::text, 'signup'::text, 'link'::text, 'merge'::text])))
);
CREATE TABLE accounts.principal_merge_audit (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    primary_principal_id uuid NOT NULL,
    secondary_principal_id uuid NOT NULL,
    initiated_by_user_id uuid NOT NULL,
    result text NOT NULL,
    details jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT principal_merge_audit_result_check CHECK ((result = ANY (ARRAY['merged'::text, 'idempotent'::text])))
);
CREATE TABLE accounts.principals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    session_version bigint DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT principals_session_version_check CHECK ((session_version > 0)),
    CONSTRAINT principals_status_check CHECK ((status = ANY (ARRAY['active'::text, 'disabled'::text, 'deleted'::text])))
);
CREATE TABLE accounts.reauth_grants (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    token_hash text NOT NULL,
    user_id uuid NOT NULL,
    principal_id uuid NOT NULL,
    purpose text NOT NULL,
    provider text,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    bound_intent_id uuid,
    bound_at timestamp with time zone,
    CONSTRAINT reauth_grants_bound_intent_check CHECK (((bound_intent_id IS NULL) = (bound_at IS NULL))),
    CONSTRAINT reauth_grants_check CHECK ((expires_at > created_at)),
    CONSTRAINT reauth_grants_provider_check CHECK (((provider IS NULL) OR (provider = ANY (ARRAY['google'::text, 'discord'::text])))),
    CONSTRAINT reauth_grants_purpose_check CHECK ((purpose = ANY (ARRAY['link_identity'::text, 'unlink_identity'::text, 'merge_account'::text, 'change_password'::text]))),
    CONSTRAINT reauth_grants_token_hash_check CHECK ((token_hash ~ '^[0-9a-f]{64}$'::text))
);
CREATE TABLE accounts.referral_email_dispatch_actions (
    id bigint NOT NULL,
    dispatch_id uuid NOT NULL,
    action text NOT NULL,
    previous_status text NOT NULL,
    previous_attempt_count integer NOT NULL,
    actor text NOT NULL,
    acted_at timestamp with time zone DEFAULT now() NOT NULL,
    reason_code text,
    CONSTRAINT referral_email_dispatch_actions_action_check CHECK ((action = ANY (ARRAY['requeue'::text, 'resolve_without_resend'::text]))),
    CONSTRAINT referral_email_dispatch_actions_actor_check CHECK ((actor = ANY (ARRAY['service_role_recovery'::text, 'service_role_resolution'::text]))),
    CONSTRAINT referral_email_dispatch_actions_previous_attempt_count_check CHECK ((previous_attempt_count >= 0)),
    CONSTRAINT referral_email_dispatch_actions_previous_status_check CHECK ((previous_status = 'dead_letter'::text)),
    CONSTRAINT referral_email_dispatch_actions_reason_check CHECK ((((action = 'requeue'::text) AND (reason_code IS NULL)) OR ((action = 'resolve_without_resend'::text) AND (reason_code IS NOT NULL))))
);
ALTER TABLE accounts.referral_email_dispatch_actions ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME accounts.referral_email_dispatch_actions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE accounts.referral_email_dispatches (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    command_id text NOT NULL,
    idempotency_key text NOT NULL,
    referral_id text NOT NULL,
    dispatch_kind text NOT NULL,
    recipient_email text NOT NULL,
    recipient_hash text NOT NULL,
    token_hash text NOT NULL,
    delivery_payload jsonb NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempt_count integer DEFAULT 0 NOT NULL,
    max_attempts integer DEFAULT 12 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
    lease_id uuid,
    lease_expires_at timestamp with time zone,
    provider_message_id text,
    sent_at timestamp with time zone,
    last_error_code text,
    expires_at timestamp with time zone NOT NULL,
    dead_lettered_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    resolved_at timestamp with time zone,
    resolution_code text,
    CONSTRAINT referral_email_dispatches_attempt_count_check CHECK ((attempt_count >= 0)),
    CONSTRAINT referral_email_dispatches_check CHECK ((expires_at > created_at)),
    CONSTRAINT referral_email_dispatches_check1 CHECK ((((status = 'sending'::text) AND (lease_id IS NOT NULL) AND (lease_expires_at IS NOT NULL)) OR ((status <> 'sending'::text) AND (lease_id IS NULL) AND (lease_expires_at IS NULL)))),
    CONSTRAINT referral_email_dispatches_check2 CHECK ((((status = 'sent'::text) AND (sent_at IS NOT NULL)) OR (status <> 'sent'::text))),
    CONSTRAINT referral_email_dispatches_check3 CHECK ((((status = 'dead_letter'::text) AND (dead_lettered_at IS NOT NULL)) OR (status <> 'dead_letter'::text))),
    CONSTRAINT referral_email_dispatches_delivery_payload_check CHECK (((jsonb_typeof(delivery_payload) = 'object'::text) AND (octet_length((delivery_payload)::text) <= 8192))),
    CONSTRAINT referral_email_dispatches_dispatch_kind_check CHECK ((dispatch_kind = ANY (ARRAY['registration_verification'::text, 'password_reset'::text]))),
    CONSTRAINT referral_email_dispatches_max_attempts_check CHECK (((max_attempts >= 1) AND (max_attempts <= 100))),
    CONSTRAINT referral_email_dispatches_recipient_email_check CHECK ((recipient_email = lower(btrim(recipient_email)))),
    CONSTRAINT referral_email_dispatches_recipient_email_check1 CHECK (((char_length(recipient_email) >= 3) AND (char_length(recipient_email) <= 254))),
    CONSTRAINT referral_email_dispatches_recipient_hash_check CHECK ((recipient_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT referral_email_dispatches_resolution_check CHECK ((((status = 'resolved'::text) AND (resolved_at IS NOT NULL) AND (resolution_code IS NOT NULL)) OR ((status <> 'resolved'::text) AND (resolved_at IS NULL) AND (resolution_code IS NULL)))),
    CONSTRAINT referral_email_dispatches_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'sending'::text, 'retry'::text, 'sent'::text, 'dead_letter'::text, 'resolved'::text]))),
    CONSTRAINT referral_email_dispatches_token_hash_check CHECK ((token_hash ~ '^[0-9a-f]{64}$'::text))
);
CREATE TABLE accounts.tourney_accounts (
    user_id uuid NOT NULL,
    username text NOT NULL,
    role text NOT NULL,
    active boolean DEFAULT true NOT NULL,
    credential_version text DEFAULT '1'::text NOT NULL,
    legacy_sanity_id text,
    source_revision text,
    source_hash text,
    legacy_payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    lifecycle_status text DEFAULT 'approved'::text NOT NULL,
    principal_id uuid NOT NULL,
    CONSTRAINT accounts_tourney_accounts_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT tourney_accounts_lifecycle_status_check CHECK ((lifecycle_status = ANY (ARRAY['pending'::text, 'approved'::text, 'denied'::text, 'withdrawn'::text, 'removed'::text, 'disabled'::text]))),
    CONSTRAINT tourney_accounts_role_check CHECK ((role = ANY (ARRAY['tourney_player'::text, 'tourney_viewer'::text, 'tourney_caster'::text, 'tourney_owner'::text]))),
    CONSTRAINT tourney_accounts_username_check CHECK (((username = lower(btrim(username))) AND ((char_length(username) >= 1) AND (char_length(username) <= 80))))
);
CREATE TABLE cms.assets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    legacy_sanity_asset_id text NOT NULL,
    source_url text NOT NULL,
    storage_bucket text DEFAULT 'site-content-public'::text NOT NULL,
    storage_path text NOT NULL,
    mime_type text NOT NULL,
    byte_size bigint NOT NULL,
    sha256 text NOT NULL,
    width integer,
    height integer,
    hotspot jsonb,
    crop jsonb,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    migration_status text DEFAULT 'pending'::text NOT NULL,
    copied_at timestamp with time zone,
    verified_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT assets_byte_size_check CHECK ((byte_size >= 0)),
    CONSTRAINT assets_height_check CHECK (((height IS NULL) OR (height > 0))),
    CONSTRAINT assets_migration_status_check CHECK ((migration_status = ANY (ARRAY['pending'::text, 'copied'::text, 'verified'::text, 'failed'::text]))),
    CONSTRAINT assets_sha256_check CHECK ((sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT assets_width_check CHECK (((width IS NULL) OR (width > 0)))
);
CREATE TABLE cms.document_assets (
    document_id uuid NOT NULL,
    asset_id uuid NOT NULL,
    field_path text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE cms.document_revisions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    document_id text NOT NULL,
    document_type text NOT NULL,
    revision text,
    document jsonb NOT NULL,
    actor text NOT NULL,
    command_id text NOT NULL,
    operation text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT document_revisions_operation_check CHECK ((operation = ANY (ARRAY['replace'::text, 'delete'::text])))
);
CREATE TABLE cms.documents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    legacy_sanity_id text NOT NULL,
    document_type text NOT NULL,
    slug text,
    title text,
    publication_status text DEFAULT 'published'::text NOT NULL,
    payload jsonb NOT NULL,
    content_hash text NOT NULL,
    source_revision text,
    source_created_at timestamp with time zone,
    source_updated_at timestamp with time zone,
    imported_at timestamp with time zone DEFAULT now() NOT NULL,
    published_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT documents_content_hash_check CHECK ((content_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT documents_publication_status_check CHECK ((publication_status = ANY (ARRAY['draft'::text, 'published'::text, 'archived'::text])))
);
CREATE TABLE commerce.booking_settings (
    id text DEFAULT 'default'::text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    legacy_sanity_id text,
    source_revision text,
    source_hash text,
    source_backend text DEFAULT 'supabase'::text NOT NULL,
    source_updated_at timestamp with time zone,
    imported_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT booking_settings_id_check CHECK ((id = 'default'::text)),
    CONSTRAINT booking_settings_source_backend_check CHECK ((source_backend = ANY (ARRAY['sanity'::text, 'supabase'::text])))
);
CREATE TABLE commerce.booking_slots (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    legacy_sanity_id text,
    booking_id uuid NOT NULL,
    start_time_utc timestamp with time zone NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    locked_at timestamp with time zone DEFAULT now() NOT NULL,
    released_at timestamp with time zone,
    release_reason text,
    source_backend text DEFAULT 'supabase'::text NOT NULL,
    source_revision text,
    source_hash text,
    imported_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    cutover_generation integer DEFAULT 0 NOT NULL,
    CONSTRAINT booking_slots_check CHECK ((((status = 'active'::text) AND (released_at IS NULL)) OR ((status = 'released'::text) AND (released_at IS NOT NULL)))),
    CONSTRAINT booking_slots_source_backend_check CHECK ((source_backend = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT booking_slots_status_check CHECK ((status = ANY (ARRAY['active'::text, 'released'::text]))),
    CONSTRAINT commerce_booking_slots_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text])))
);
CREATE TABLE commerce.bookings (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    legacy_sanity_id text,
    source_backend text DEFAULT 'supabase'::text NOT NULL,
    source_revision text,
    source_hash text,
    status text NOT NULL,
    customer_email text,
    payer_email text,
    customer_name text,
    package_legacy_id text,
    package_title text NOT NULL,
    start_time_utc timestamp with time zone,
    customer_timezone text,
    amount_subunits bigint DEFAULT 0 NOT NULL,
    currency text DEFAULT 'USD'::text NOT NULL,
    payment_record_id uuid,
    referral_user_id uuid,
    coupon_code text,
    requires_reschedule boolean DEFAULT false NOT NULL,
    cancelled_at timestamp with time zone,
    refunded_at timestamp with time zone,
    completed_at timestamp with time zone,
    booking_payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    source_created_at timestamp with time zone,
    source_updated_at timestamp with time zone,
    imported_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    cutover_generation integer DEFAULT 0 NOT NULL,
    sales_attribution jsonb GENERATED ALWAYS AS ((booking_payload -> 'salesAttribution'::text)) STORED,
    CONSTRAINT bookings_amount_subunits_check CHECK ((amount_subunits >= 0)),
    CONSTRAINT bookings_currency_check CHECK ((currency ~ '^[A-Z]{3}$'::text)),
    CONSTRAINT bookings_customer_email_check CHECK (((customer_email IS NULL) OR (customer_email = lower(btrim(customer_email))))),
    CONSTRAINT bookings_payer_email_check CHECK (((payer_email IS NULL) OR (payer_email = lower(btrim(payer_email))))),
    CONSTRAINT bookings_source_backend_check CHECK ((source_backend = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT bookings_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'captured'::text, 'completed'::text, 'failed'::text, 'refunded'::text, 'cancelled'::text]))),
    CONSTRAINT commerce_bookings_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text])))
);
CREATE TABLE commerce.coupon_redemptions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    legacy_sanity_id text,
    coupon_id uuid NOT NULL,
    payment_record_id uuid,
    booking_id uuid,
    redemption_key text NOT NULL,
    state text NOT NULL,
    reservation_expires_at timestamp with time zone,
    consumed_at timestamp with time zone,
    released_at timestamp with time zone,
    restored_at timestamp with time zone,
    source_revision text,
    source_hash text,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    cutover_generation integer DEFAULT 0 NOT NULL,
    CONSTRAINT commerce_coupon_redemptions_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT coupon_redemptions_state_check CHECK ((state = ANY (ARRAY['reserved'::text, 'consumed'::text, 'released'::text, 'refunded'::text])))
);
CREATE TABLE commerce.coupons (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    legacy_sanity_id text,
    code text NOT NULL,
    active boolean DEFAULT true NOT NULL,
    discount_kind text NOT NULL,
    discount_basis_points integer,
    discount_amount_subunits bigint,
    currency text,
    maximum_uses integer,
    consumed_uses integer DEFAULT 0 NOT NULL,
    reserved_uses integer DEFAULT 0 NOT NULL,
    expires_at timestamp with time zone,
    source_revision text,
    source_hash text,
    source_backend text DEFAULT 'supabase'::text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    imported_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    cutover_generation integer DEFAULT 0 NOT NULL,
    CONSTRAINT commerce_coupons_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT coupons_check CHECK ((((discount_kind = 'percent'::text) AND (discount_basis_points IS NOT NULL)) OR ((discount_kind = 'fixed'::text) AND (discount_amount_subunits IS NOT NULL) AND (currency IS NOT NULL)))),
    CONSTRAINT coupons_code_check CHECK (((code = lower(btrim(code))) AND ((char_length(code) >= 1) AND (char_length(code) <= 80)))),
    CONSTRAINT coupons_consumed_uses_check CHECK ((consumed_uses >= 0)),
    CONSTRAINT coupons_currency_check CHECK (((currency IS NULL) OR (currency ~ '^[A-Z]{3}$'::text))),
    CONSTRAINT coupons_discount_amount_subunits_check CHECK (((discount_amount_subunits IS NULL) OR (discount_amount_subunits >= 0))),
    CONSTRAINT coupons_discount_basis_points_check CHECK (((discount_basis_points IS NULL) OR ((discount_basis_points >= 0) AND (discount_basis_points <= 10000)))),
    CONSTRAINT coupons_discount_kind_check CHECK ((discount_kind = ANY (ARRAY['percent'::text, 'fixed'::text]))),
    CONSTRAINT coupons_maximum_uses_check CHECK (((maximum_uses IS NULL) OR (maximum_uses >= 0))),
    CONSTRAINT coupons_reserved_uses_check CHECK ((reserved_uses >= 0)),
    CONSTRAINT coupons_source_backend_check CHECK ((source_backend = ANY (ARRAY['sanity'::text, 'supabase'::text])))
);
CREATE TABLE commerce.email_dispatches (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    booking_id uuid,
    recovery_case_id uuid,
    recipient_type text NOT NULL,
    recipient_email_hash text NOT NULL,
    idempotency_key text NOT NULL,
    status text NOT NULL,
    lease_id text,
    lease_expires_at timestamp with time zone,
    provider_message_id text,
    attempt_count integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone,
    sent_at timestamp with time zone,
    last_error_code text,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    legacy_sanity_id text,
    source_revision text,
    source_hash text,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    dispatch_kind text DEFAULT 'booking_confirmation'::text NOT NULL,
    cutover_generation integer DEFAULT 0 NOT NULL,
    CONSTRAINT commerce_email_dispatches_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT email_dispatches_attempt_count_check CHECK ((attempt_count >= 0)),
    CONSTRAINT email_dispatches_check CHECK (((booking_id IS NOT NULL) OR (recovery_case_id IS NOT NULL))),
    CONSTRAINT email_dispatches_dispatch_kind_check CHECK ((dispatch_kind = ANY (ARRAY['booking_confirmation'::text, 'reschedule'::text]))),
    CONSTRAINT email_dispatches_recipient_type_check CHECK ((recipient_type = ANY (ARRAY['customer'::text, 'owner'::text]))),
    CONSTRAINT email_dispatches_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'sending'::text, 'sent'::text, 'retry'::text, 'failed'::text, 'historical_unknown'::text])))
);
CREATE TABLE commerce.payment_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    payment_record_id uuid NOT NULL,
    event_key text NOT NULL,
    status text,
    source text,
    reason text,
    occurred_at timestamp with time zone NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    legacy_sanity_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    source_revision text,
    source_hash text,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    CONSTRAINT commerce_payment_events_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text])))
);
CREATE TABLE commerce.payment_proof_claims (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    legacy_sanity_id text,
    payment_record_id uuid NOT NULL,
    provider text NOT NULL,
    provider_order_id text,
    provider_payment_id text,
    booking_id uuid,
    status text NOT NULL,
    claimed_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    source_revision text,
    source_hash text,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    released_at timestamp with time zone,
    release_reason text,
    CONSTRAINT commerce_payment_proof_claims_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT payment_proof_claims_provider_check CHECK ((provider = ANY (ARRAY['paypal'::text, 'razorpay'::text, 'free'::text, 'dodo'::text]))),
    CONSTRAINT payment_proof_claims_status_check CHECK ((status = ANY (ARRAY['claimed'::text, 'booked'::text, 'released'::text])))
);
CREATE TABLE commerce.payment_records (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    legacy_sanity_id text,
    source_backend text DEFAULT 'supabase'::text NOT NULL,
    source_revision text,
    source_hash text,
    provider text NOT NULL,
    status text NOT NULL,
    session_scope text NOT NULL,
    quote_fingerprint text NOT NULL,
    pricing_fingerprint text,
    provider_idempotency_key text NOT NULL,
    provider_order_id text,
    provider_payment_id text,
    amount_subunits bigint NOT NULL,
    currency text NOT NULL,
    booking_id uuid,
    slot_hold_id uuid,
    coupon_redemption_id uuid,
    provider_public_data jsonb DEFAULT '{}'::jsonb NOT NULL,
    booking_payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    pricing_snapshot jsonb DEFAULT '{}'::jsonb NOT NULL,
    immutable_snapshot_hash text,
    session_expires_at timestamp with time zone NOT NULL,
    finalization_lease_id text,
    finalization_lease_expires_at timestamp with time zone,
    recovery_attempt_count integer DEFAULT 0 NOT NULL,
    next_recovery_at timestamp with time zone,
    requires_reschedule boolean DEFAULT false NOT NULL,
    refund_state text,
    email_dispatch_required boolean DEFAULT false NOT NULL,
    source_created_at timestamp with time zone,
    source_updated_at timestamp with time zone,
    imported_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    cutover_generation integer DEFAULT 0 NOT NULL,
    refund_requires_booking_sync boolean DEFAULT false NOT NULL,
    resource_release_pending boolean DEFAULT false NOT NULL,
    late_capture_watch_until timestamp with time zone,
    duplicate_payment_record boolean DEFAULT false NOT NULL,
    canonical_payment_record_id uuid,
    CONSTRAINT commerce_payment_records_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT payment_records_amount_subunits_check CHECK ((amount_subunits >= 0)),
    CONSTRAINT payment_records_canonical_not_self_check CHECK (((canonical_payment_record_id IS NULL) OR (canonical_payment_record_id <> id))),
    CONSTRAINT payment_records_currency_check CHECK ((currency ~ '^[A-Z]{3}$'::text)),
    CONSTRAINT payment_records_provider_check CHECK ((provider = ANY (ARRAY['paypal'::text, 'razorpay'::text, 'free'::text, 'dodo'::text]))),
    CONSTRAINT payment_records_recovery_attempt_count_check CHECK ((recovery_attempt_count >= 0)),
    CONSTRAINT payment_records_source_backend_check CHECK ((source_backend = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT payment_records_status_check CHECK ((status = ANY (ARRAY['started'::text, 'order_pending'::text, 'order_created'::text, 'captured'::text, 'finalizing'::text, 'booked'::text, 'needs_recovery'::text, 'email_partial'::text, 'abandoned'::text, 'failed'::text, 'refunded'::text, 'reversed'::text])))
);
CREATE TABLE commerce.payment_start_claims (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    legacy_sanity_id text,
    scope text NOT NULL,
    payment_record_id uuid NOT NULL,
    provider text NOT NULL,
    quote_fingerprint text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    source_revision text,
    source_hash text,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    CONSTRAINT commerce_payment_start_claims_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT payment_start_claims_provider_check CHECK ((provider = ANY (ARRAY['paypal'::text, 'razorpay'::text, 'free'::text, 'dodo'::text])))
);
CREATE TABLE commerce.payment_upgrade_locks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    legacy_sanity_id text,
    scope text NOT NULL,
    payment_record_id uuid NOT NULL,
    provider text NOT NULL,
    quote_fingerprint text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    source_revision text,
    source_hash text,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    CONSTRAINT commerce_payment_upgrade_locks_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT payment_upgrade_locks_provider_check CHECK ((provider = ANY (ARRAY['paypal'::text, 'razorpay'::text, 'free'::text, 'dodo'::text])))
);
CREATE TABLE commerce.rate_limit_buckets (
    bucket_key_hmac text NOT NULL,
    window_started_at timestamp with time zone NOT NULL,
    count integer DEFAULT 0 NOT NULL,
    reset_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    legacy_sanity_id text,
    source_revision text,
    source_hash text,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    CONSTRAINT commerce_rate_limit_buckets_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT rate_limit_buckets_bucket_key_hmac_check CHECK ((bucket_key_hmac ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT rate_limit_buckets_check CHECK ((reset_at > window_started_at)),
    CONSTRAINT rate_limit_buckets_count_check CHECK ((count >= 0))
);
CREATE TABLE commerce.reconcile_cleanup_runs (
    run_id uuid DEFAULT gen_random_uuid() NOT NULL,
    state text NOT NULL,
    lease_expires_at timestamp with time zone NOT NULL,
    started_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    finished_at timestamp with time zone,
    fenced_seq bigint,
    CONSTRAINT reconcile_cleanup_runs_state_check CHECK ((state = ANY (ARRAY['running'::text, 'completed'::text, 'failed'::text, 'timed_out'::text])))
);
CREATE SEQUENCE commerce.reconcile_fence_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
CREATE TABLE commerce.reconcile_hold_cleanup_blocks (
    payment_record_id text NOT NULL,
    run_id uuid NOT NULL,
    blocked_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    inspection_started_seq bigint
);
CREATE TABLE commerce.recovery_cases (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    legacy_sanity_id text,
    case_type text NOT NULL,
    payment_record_id uuid,
    booking_id uuid,
    status text NOT NULL,
    reason text NOT NULL,
    requires_reschedule boolean DEFAULT false NOT NULL,
    attempt_count integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone,
    lease_id text,
    lease_expires_at timestamp with time zone,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    source_revision text,
    source_hash text,
    opened_at timestamp with time zone DEFAULT now() NOT NULL,
    resolved_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    cutover_generation integer DEFAULT 0 NOT NULL,
    CONSTRAINT commerce_recovery_cases_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT recovery_cases_attempt_count_check CHECK ((attempt_count >= 0)),
    CONSTRAINT recovery_cases_case_type_check CHECK ((case_type = ANY (ARRAY['payment'::text, 'booking'::text, 'email'::text]))),
    CONSTRAINT recovery_cases_status_check CHECK ((status = ANY (ARRAY['open'::text, 'retrying'::text, 'resolved'::text, 'abandoned'::text])))
);
CREATE TABLE commerce.referral_ledger (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    creator_user_id uuid,
    booking_id uuid,
    payment_record_id uuid,
    entry_type text NOT NULL,
    amount_subunits bigint NOT NULL,
    currency text NOT NULL,
    idempotency_key text NOT NULL,
    legacy_sanity_id text,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    source_revision text,
    source_hash text,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    cutover_generation integer DEFAULT 0 NOT NULL,
    CONSTRAINT commerce_referral_ledger_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT referral_ledger_currency_check CHECK ((currency ~ '^[A-Z]{3}$'::text)),
    CONSTRAINT referral_ledger_entry_type_check CHECK ((entry_type = ANY (ARRAY['commission'::text, 'reversal'::text, 'restoration'::text, 'payout'::text, 'adjustment'::text])))
);
CREATE TABLE commerce.refunds (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    payment_record_id uuid NOT NULL,
    booking_id uuid,
    provider text NOT NULL,
    provider_refund_id text NOT NULL,
    event_type text NOT NULL,
    status text NOT NULL,
    amount_subunits bigint NOT NULL,
    currency text NOT NULL,
    full_refund boolean DEFAULT false NOT NULL,
    accounting_reversed boolean DEFAULT false NOT NULL,
    slot_released boolean DEFAULT false NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    legacy_sanity_id text,
    occurred_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    source_revision text,
    source_hash text,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    cutover_generation integer DEFAULT 0 NOT NULL,
    CONSTRAINT commerce_refunds_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT refunds_amount_subunits_check CHECK ((amount_subunits >= 0)),
    CONSTRAINT refunds_currency_check CHECK ((currency ~ '^[A-Z]{3}$'::text)),
    CONSTRAINT refunds_provider_check CHECK ((provider = ANY (ARRAY['paypal'::text, 'razorpay'::text, 'dodo'::text]))),
    CONSTRAINT refunds_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'completed'::text, 'failed'::text, 'reversed'::text])))
);
CREATE TABLE commerce.slot_claims (
    start_time_utc timestamp with time zone NOT NULL,
    claim_type text NOT NULL,
    hold_id uuid,
    booking_id uuid,
    expires_at timestamp with time zone,
    claimed_at timestamp with time zone DEFAULT now() NOT NULL,
    legacy_sanity_id text,
    source_revision text,
    source_hash text,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    CONSTRAINT commerce_slot_claims_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT slot_claims_check CHECK ((((claim_type = 'hold'::text) AND (hold_id IS NOT NULL) AND (booking_id IS NULL) AND (expires_at IS NOT NULL)) OR ((claim_type = 'booking'::text) AND (booking_id IS NOT NULL) AND (hold_id IS NULL) AND (expires_at IS NULL)))),
    CONSTRAINT slot_claims_claim_type_check CHECK ((claim_type = ANY (ARRAY['hold'::text, 'booking'::text])))
);
CREATE TABLE commerce.slot_holds (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    legacy_sanity_id text,
    source_backend text DEFAULT 'supabase'::text NOT NULL,
    source_revision text,
    source_hash text,
    start_time_utc timestamp with time zone NOT NULL,
    package_legacy_id text,
    package_title text NOT NULL,
    phase text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    owner_token_hash text,
    payment_record_id uuid,
    released_at timestamp with time zone,
    release_reason text,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    source_created_at timestamp with time zone,
    source_updated_at timestamp with time zone,
    imported_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    cutover_generation integer DEFAULT 0 NOT NULL,
    CONSTRAINT commerce_slot_holds_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT slot_holds_check CHECK (((phase <> ALL (ARRAY['released'::text, 'expired'::text])) OR (released_at IS NOT NULL))),
    CONSTRAINT slot_holds_phase_check CHECK ((phase = ANY (ARRAY['active'::text, 'payment'::text, 'consumed'::text, 'released'::text, 'expired'::text]))),
    CONSTRAINT slot_holds_source_backend_check CHECK ((source_backend = ANY (ARRAY['sanity'::text, 'supabase'::text])))
);
CREATE TABLE commerce.webhook_receipts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    legacy_sanity_id text,
    provider text NOT NULL,
    event_id text NOT NULL,
    event_type text NOT NULL,
    status text NOT NULL,
    payment_record_id uuid,
    lease_id text,
    lease_expires_at timestamp with time zone,
    http_status integer,
    payload_hash text,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    processed_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    source_revision text,
    source_hash text,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    CONSTRAINT commerce_webhook_receipts_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT webhook_receipts_provider_check CHECK ((provider = ANY (ARRAY['paypal'::text, 'razorpay'::text, 'dodo'::text]))),
    CONSTRAINT webhook_receipts_status_check CHECK ((status = ANY (ARRAY['received'::text, 'processing'::text, 'processed'::text, 'ignored'::text, 'retry'::text])))
);
CREATE TABLE licensing.activation_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    entitlement_id uuid NOT NULL,
    activation_id uuid,
    action text NOT NULL,
    request_id text NOT NULL,
    actor_user_id uuid,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT activation_events_action_check CHECK ((action = ANY (ARRAY['claim'::text, 'activate'::text, 'heartbeat'::text, 'reject'::text, 'revoke'::text, 'reactivate'::text])))
);
CREATE TABLE licensing.device_activations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    entitlement_id uuid NOT NULL,
    device_fingerprint_hmac text NOT NULL,
    device_label text,
    app_version text,
    status text DEFAULT 'active'::text NOT NULL,
    activated_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone,
    revoked_at timestamp with time zone,
    revoked_by uuid,
    revocation_reason text,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT device_activations_check CHECK ((((status = 'active'::text) AND (revoked_at IS NULL)) OR ((status = 'revoked'::text) AND (revoked_at IS NOT NULL)))),
    CONSTRAINT device_activations_device_fingerprint_hmac_check CHECK ((device_fingerprint_hmac ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT device_activations_status_check CHECK ((status = ANY (ARRAY['active'::text, 'revoked'::text])))
);
CREATE TABLE licensing.entitlements (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    product_id uuid NOT NULL,
    user_id uuid,
    buyer_email text NOT NULL,
    purchase_backend text NOT NULL,
    purchase_reference text NOT NULL,
    status text DEFAULT 'unclaimed'::text NOT NULL,
    max_devices smallint DEFAULT 1 NOT NULL,
    claimed_at timestamp with time zone,
    expires_at timestamp with time zone,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    legacy_sanity_id text,
    source_revision text,
    source_hash text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    principal_id uuid,
    CONSTRAINT entitlements_buyer_email_check CHECK (((buyer_email = lower(btrim(buyer_email))) AND ((char_length(buyer_email) >= 3) AND (char_length(buyer_email) <= 254)))),
    CONSTRAINT entitlements_max_devices_check CHECK ((max_devices = 1)),
    CONSTRAINT entitlements_purchase_backend_check CHECK ((purchase_backend = ANY (ARRAY['sanity'::text, 'supabase'::text, 'manual'::text]))),
    CONSTRAINT entitlements_status_check CHECK ((status = ANY (ARRAY['unclaimed'::text, 'active'::text, 'suspended'::text, 'revoked'::text, 'refunded'::text]))),
    CONSTRAINT licensing_entitlements_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text])))
);
CREATE TABLE licensing.products (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    sku text NOT NULL,
    name text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    default_max_devices smallint DEFAULT 1 NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT products_default_max_devices_check CHECK ((default_max_devices = 1)),
    CONSTRAINT products_sku_check CHECK (((sku = lower(btrim(sku))) AND (sku ~ '^[a-z0-9][a-z0-9._-]{1,63}$'::text))),
    CONSTRAINT products_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'active'::text, 'retired'::text])))
);
CREATE TABLE migration.cms_publish_commands (
    command_id text NOT NULL,
    request_hash text NOT NULL,
    actor text NOT NULL,
    operation text NOT NULL,
    status text NOT NULL,
    result jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    committed_at timestamp with time zone,
    CONSTRAINT cms_publish_commands_actor_check CHECK ((actor ~ '^(sanity|admin):[A-Za-z0-9._@/-]{1,120}$'::text)),
    CONSTRAINT cms_publish_commands_check CHECK ((((status = 'processing'::text) AND (result IS NULL) AND (committed_at IS NULL)) OR ((status = 'committed'::text) AND (result IS NOT NULL) AND (committed_at IS NOT NULL)))),
    CONSTRAINT cms_publish_commands_command_id_check CHECK ((command_id ~ '^cms:[0-9a-f]{64}$'::text)),
    CONSTRAINT cms_publish_commands_operation_check CHECK ((operation = ANY (ARRAY['create'::text, 'replace'::text, 'delete'::text]))),
    CONSTRAINT cms_publish_commands_request_hash_check CHECK ((request_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT cms_publish_commands_status_check CHECK ((status = ANY (ARRAY['processing'::text, 'committed'::text])))
);
CREATE TABLE migration.commerce_commands (
    command_id text NOT NULL,
    request_hash text NOT NULL,
    cutover_generation integer NOT NULL,
    result jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    operation text DEFAULT 'document_mutation'::text NOT NULL,
    completed_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT commerce_commands_command_id_check CHECK ((command_id ~ '^[A-Za-z0-9._:-]{8,160}$'::text)),
    CONSTRAINT commerce_commands_request_hash_check CHECK ((request_hash ~ '^[0-9a-f]{64}$'::text))
);
CREATE TABLE migration.commerce_control (
    singleton boolean DEFAULT true NOT NULL,
    primary_backend text NOT NULL,
    generation integer NOT NULL,
    starts_paused boolean DEFAULT true NOT NULL,
    change_reason text DEFAULT 'migration_bootstrap'::text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT commerce_control_generation_check CHECK ((generation >= 0)),
    CONSTRAINT commerce_control_primary_backend_check CHECK ((primary_backend = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT commerce_control_singleton_check CHECK (singleton)
);
CREATE TABLE migration.commerce_control_events (
    id bigint NOT NULL,
    previous_backend text,
    next_backend text NOT NULL,
    previous_generation integer,
    next_generation integer NOT NULL,
    starts_paused boolean NOT NULL,
    reason text NOT NULL,
    changed_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT commerce_control_events_next_backend_check CHECK ((next_backend = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT commerce_control_events_next_generation_check CHECK ((next_generation >= 0))
);
ALTER TABLE migration.commerce_control_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME migration.commerce_control_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE migration.commerce_mirror_actions (
    id bigint NOT NULL,
    event_key text NOT NULL,
    action text NOT NULL,
    expected_attempt_count integer,
    replacement_event_key text,
    reason text NOT NULL,
    acted_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT commerce_mirror_actions_action_check CHECK ((action = ANY (ARRAY['requeue'::text, 'supersede'::text])))
);
ALTER TABLE migration.commerce_mirror_actions ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME migration.commerce_mirror_actions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE migration.commerce_mirror_checkpoints (
    id bigint NOT NULL,
    event_key text NOT NULL,
    canonical_hash text NOT NULL,
    cutover_generation integer NOT NULL,
    document_count integer NOT NULL,
    mirrored_at timestamp with time zone DEFAULT now() NOT NULL,
    sequence_no bigint,
    CONSTRAINT commerce_mirror_checkpoints_canonical_hash_check CHECK ((canonical_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT commerce_mirror_checkpoints_document_count_check CHECK ((document_count >= 0))
);
ALTER TABLE migration.commerce_mirror_checkpoints ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME migration.commerce_mirror_checkpoints_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE migration.commerce_mirror_outbox (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    command_id text NOT NULL,
    event_key text NOT NULL,
    document_ids text[] NOT NULL,
    documents jsonb DEFAULT '[]'::jsonb NOT NULL,
    deleted_ids text[] DEFAULT '{}'::text[] NOT NULL,
    canonical_hash text NOT NULL,
    cutover_generation integer NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempt_count integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone,
    lease_id text,
    lease_expires_at timestamp with time zone,
    last_error_code text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    mirrored_at timestamp with time zone,
    delete_guards jsonb DEFAULT '{}'::jsonb NOT NULL,
    sequence_no bigint NOT NULL,
    requeue_count integer DEFAULT 0 NOT NULL,
    last_requeued_at timestamp with time zone,
    resolved_by_event_key text,
    resolved_at timestamp with time zone,
    resolution_reason text,
    retired_at timestamp with time zone,
    retirement_reason text,
    CONSTRAINT commerce_mirror_outbox_attempt_count_check CHECK ((attempt_count >= 0)),
    CONSTRAINT commerce_mirror_outbox_canonical_hash_check CHECK ((canonical_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT commerce_mirror_outbox_delete_guards_object CHECK ((jsonb_typeof(delete_guards) = 'object'::text)),
    CONSTRAINT commerce_mirror_outbox_status_check CHECK ((status = ANY (ARRAY['retired'::text, 'pending'::text, 'processing'::text, 'retry'::text, 'mirrored'::text, 'dead_letter'::text, 'superseded'::text])))
);
ALTER TABLE migration.commerce_mirror_outbox ALTER COLUMN sequence_no ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME migration.commerce_mirror_outbox_sequence_no_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE migration.commerce_mirror_state (
    singleton boolean DEFAULT true NOT NULL,
    checkpoint_sequence_no bigint DEFAULT 0 NOT NULL,
    checkpoint_event_key text,
    checkpoint_hash text,
    checkpoint_generation integer DEFAULT 0 NOT NULL,
    mirrored_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT commerce_mirror_state_checkpoint_generation_check CHECK ((checkpoint_generation >= 0)),
    CONSTRAINT commerce_mirror_state_checkpoint_sequence_no_check CHECK ((checkpoint_sequence_no >= 0)),
    CONSTRAINT commerce_mirror_state_singleton_check CHECK (singleton)
);
CREATE TABLE migration.commerce_request_metrics (
    id bigint NOT NULL,
    route text NOT NULL,
    backend text NOT NULL,
    cutover_generation integer NOT NULL,
    duration_ms integer NOT NULL,
    status_code integer NOT NULL,
    response_bytes integer DEFAULT 0 NOT NULL,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT commerce_request_metrics_backend_check CHECK ((backend = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT commerce_request_metrics_duration_ms_check CHECK ((duration_ms >= 0)),
    CONSTRAINT commerce_request_metrics_response_bytes_check CHECK ((response_bytes >= 0)),
    CONSTRAINT commerce_request_metrics_route_check CHECK ((route ~ '^[a-z0-9_:/-]{1,120}$'::text)),
    CONSTRAINT commerce_request_metrics_status_code_check CHECK (((status_code >= 100) AND (status_code <= 599)))
);
ALTER TABLE migration.commerce_request_metrics ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME migration.commerce_request_metrics_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE migration.dead_letters (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_key text NOT NULL,
    legacy_sanity_id text,
    document_type text,
    operation text NOT NULL,
    payload jsonb,
    attempt_count integer DEFAULT 0 NOT NULL,
    last_error_code text,
    last_error_message text,
    first_failed_at timestamp with time zone DEFAULT now() NOT NULL,
    last_failed_at timestamp with time zone DEFAULT now() NOT NULL,
    resolved_at timestamp with time zone,
    CONSTRAINT dead_letters_attempt_count_check CHECK ((attempt_count >= 0))
);
CREATE TABLE migration.document_mutation_mirror_actions (
    id bigint NOT NULL,
    event_key uuid NOT NULL,
    action text NOT NULL,
    previous_attempt_count integer NOT NULL,
    actor text NOT NULL,
    reason text NOT NULL,
    acted_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT document_mutation_mirror_actions_action_check CHECK ((action = ANY (ARRAY['requeue'::text, 'supersede'::text]))),
    CONSTRAINT document_mutation_mirror_actions_actor_check CHECK ((actor ~ '^[A-Za-z0-9][A-Za-z0-9._:@/-]{2,79}$'::text)),
    CONSTRAINT document_mutation_mirror_actions_previous_attempt_count_check CHECK ((previous_attempt_count >= 0)),
    CONSTRAINT document_mutation_mirror_actions_reason_check CHECK (((char_length(reason) >= 8) AND (char_length(reason) <= 240)))
);
ALTER TABLE migration.document_mutation_mirror_actions ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME migration.document_mutation_mirror_actions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE migration.document_mutation_mirror_outbox (
    sequence_no bigint NOT NULL,
    event_key uuid DEFAULT gen_random_uuid() NOT NULL,
    document_ids text[] NOT NULL,
    documents jsonb DEFAULT '[]'::jsonb NOT NULL,
    deleted_documents jsonb DEFAULT '[]'::jsonb NOT NULL,
    canonical_hash text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempt_count integer DEFAULT 0 NOT NULL,
    max_attempts integer DEFAULT 8 NOT NULL,
    requeue_count integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT now(),
    lease_id uuid,
    lease_expires_at timestamp with time zone,
    last_error_code text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    applied_at timestamp with time zone,
    dead_lettered_at timestamp with time zone,
    retired_at timestamp with time zone,
    retirement_reason text,
    CONSTRAINT document_mutation_mirror_outbox_attempt_count_check CHECK ((attempt_count >= 0)),
    CONSTRAINT document_mutation_mirror_outbox_canonical_hash_check CHECK ((canonical_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT document_mutation_mirror_outbox_check CHECK ((((status = 'processing'::text) AND (lease_id IS NOT NULL) AND (lease_expires_at IS NOT NULL)) OR ((status <> 'processing'::text) AND (lease_id IS NULL) AND (lease_expires_at IS NULL)))),
    CONSTRAINT document_mutation_mirror_outbox_check1 CHECK (((status = 'applied'::text) = (applied_at IS NOT NULL))),
    CONSTRAINT document_mutation_mirror_outbox_check2 CHECK (((status = 'dead_letter'::text) = (dead_lettered_at IS NOT NULL))),
    CONSTRAINT document_mutation_mirror_outbox_deleted_documents_check CHECK ((jsonb_typeof(deleted_documents) = 'array'::text)),
    CONSTRAINT document_mutation_mirror_outbox_document_ids_check CHECK ((cardinality(document_ids) > 0)),
    CONSTRAINT document_mutation_mirror_outbox_documents_check CHECK ((jsonb_typeof(documents) = 'array'::text)),
    CONSTRAINT document_mutation_mirror_outbox_max_attempts_check CHECK (((max_attempts >= 1) AND (max_attempts <= 20))),
    CONSTRAINT document_mutation_mirror_outbox_requeue_count_check CHECK ((requeue_count >= 0)),
    CONSTRAINT document_mutation_mirror_outbox_status_check CHECK ((status = ANY (ARRAY['retired'::text, 'pending'::text, 'processing'::text, 'retry'::text, 'applied'::text, 'dead_letter'::text])))
);
ALTER TABLE migration.document_mutation_mirror_outbox ALTER COLUMN sequence_no ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME migration.document_mutation_mirror_outbox_sequence_no_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE migration.drift_findings (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    sync_run_id uuid NOT NULL,
    category text NOT NULL,
    severity text NOT NULL,
    legacy_sanity_id text,
    document_type text,
    field_path text,
    source_value_hash text,
    target_value_hash text,
    details jsonb DEFAULT '{}'::jsonb NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    detected_at timestamp with time zone DEFAULT now() NOT NULL,
    resolved_at timestamp with time zone,
    CONSTRAINT drift_findings_category_check CHECK ((category = ANY (ARRAY['missing_source'::text, 'missing_target'::text, 'field_mismatch'::text, 'relationship_mismatch'::text, 'asset_mismatch'::text, 'count_mismatch'::text, 'invariant_failure'::text]))),
    CONSTRAINT drift_findings_severity_check CHECK ((severity = ANY (ARRAY['info'::text, 'warning'::text, 'error'::text]))),
    CONSTRAINT drift_findings_status_check CHECK ((status = ANY (ARRAY['open'::text, 'resolved'::text, 'ignored'::text])))
);
CREATE TABLE migration.sanity_outbox_retirement (
    outbox text NOT NULL,
    event_key text NOT NULL,
    previous_state jsonb NOT NULL,
    retired_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE migration.shadow_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source_event_id text NOT NULL,
    legacy_sanity_id text NOT NULL,
    document_type text NOT NULL,
    operation text NOT NULL,
    source_revision text,
    source_hash text,
    payload jsonb,
    status text DEFAULT 'pending'::text NOT NULL,
    attempt_count integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone,
    lease_id text,
    lease_expires_at timestamp with time zone,
    last_error_code text,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    applied_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT shadow_events_attempt_count_check CHECK ((attempt_count >= 0)),
    CONSTRAINT shadow_events_operation_check CHECK ((operation = ANY (ARRAY['create'::text, 'update'::text, 'delete'::text]))),
    CONSTRAINT shadow_events_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'processing'::text, 'applied'::text, 'retry'::text, 'dead_letter'::text])))
);
CREATE TABLE migration.source_documents (
    legacy_sanity_id text NOT NULL,
    document_type text NOT NULL,
    source_revision text,
    source_hash text NOT NULL,
    payload jsonb NOT NULL,
    source_created_at timestamp with time zone,
    source_updated_at timestamp with time zone,
    first_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    operational_imported boolean DEFAULT false NOT NULL,
    cms_imported boolean DEFAULT false NOT NULL,
    tombstoned boolean DEFAULT false NOT NULL,
    tombstoned_at timestamp with time zone,
    backend_owner text DEFAULT 'supabase'::text NOT NULL,
    cutover_generation integer DEFAULT 0 NOT NULL,
    CONSTRAINT source_documents_backend_owner_check CHECK ((backend_owner = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT source_documents_source_hash_check CHECK ((source_hash ~ '^[0-9a-f]{64}$'::text))
);
CREATE TABLE migration.sync_cursors (
    stream_name text NOT NULL,
    cursor_value text,
    source_updated_at timestamp with time zone,
    last_successful_run_id uuid,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    lease_id text,
    lease_expires_at timestamp with time zone,
    last_error_code text,
    CONSTRAINT sync_cursors_lease_pair_check CHECK ((((lease_id IS NULL) AND (lease_expires_at IS NULL)) OR ((lease_id IS NOT NULL) AND (lease_expires_at IS NOT NULL))))
);
CREATE TABLE migration.sync_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    direction text NOT NULL,
    mode text NOT NULL,
    status text NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    source_cursor text,
    counters jsonb DEFAULT '{}'::jsonb NOT NULL,
    error_summary text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sync_runs_check CHECK ((((status = 'running'::text) AND (completed_at IS NULL)) OR ((status <> 'running'::text) AND (completed_at IS NOT NULL)))),
    CONSTRAINT sync_runs_direction_check CHECK ((direction = ANY (ARRAY['sanity_to_supabase'::text, 'supabase_to_sanity'::text, 'compare'::text]))),
    CONSTRAINT sync_runs_mode_check CHECK ((mode = ANY (ARRAY['dry_run'::text, 'apply'::text, 'shadow'::text]))),
    CONSTRAINT sync_runs_status_check CHECK ((status = ANY (ARRAY['running'::text, 'completed'::text, 'failed'::text, 'cancelled'::text])))
);
CREATE TABLE migration.tourney_import_preflights (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source_hash text NOT NULL,
    target_hash text NOT NULL,
    status text NOT NULL,
    collision_count integer DEFAULT 0 NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    allow_tombstones boolean DEFAULT false NOT NULL,
    CONSTRAINT tourney_import_preflights_collision_count_check CHECK ((collision_count >= 0)),
    CONSTRAINT tourney_import_preflights_source_hash_check CHECK ((source_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT tourney_import_preflights_status_check CHECK ((status = ANY (ARRAY['preflight'::text, 'quarantined'::text, 'applied'::text, 'failed'::text]))),
    CONSTRAINT tourney_import_preflights_target_hash_check CHECK ((target_hash ~ '^[0-9a-f]{64}$'::text))
);
CREATE TABLE migration.tourney_import_quarantine (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source_hash text NOT NULL,
    logical_table text NOT NULL,
    collision_kind text NOT NULL,
    record_key jsonb NOT NULL,
    safe_details jsonb DEFAULT '{}'::jsonb NOT NULL,
    resolved_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tourney_import_quarantine_source_hash_check CHECK ((source_hash ~ '^[0-9a-f]{64}$'::text))
);
CREATE TABLE migration.tourney_pre_cutover_snapshots (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    key_secret_id uuid NOT NULL,
    payload_sha256 text NOT NULL,
    ciphertext bytea NOT NULL,
    table_counts jsonb NOT NULL,
    captured_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tourney_pre_cutover_snapshots_payload_sha256_check CHECK ((payload_sha256 ~ '^[0-9a-f]{64}$'::text))
);
CREATE TABLE migration.tourney_sync_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source_hash text NOT NULL,
    source_counts jsonb NOT NULL,
    imported_counts jsonb NOT NULL,
    status text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tourney_sync_runs_source_hash_check CHECK ((source_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT tourney_sync_runs_status_check CHECK ((status = ANY (ARRAY['completed'::text, 'failed'::text])))
);
CREATE TABLE ops.booking_paid_events (
    event_id text NOT NULL,
    booking_id uuid NOT NULL,
    payment_record_ref text NOT NULL,
    provider text,
    value numeric(12,2),
    currency text,
    package_title text,
    attribution jsonb,
    status text DEFAULT 'pending'::text NOT NULL,
    claimed_until timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    reported_at timestamp with time zone,
    CONSTRAINT booking_paid_events_check CHECK (((status = 'claimed'::text) = (claimed_until IS NOT NULL))),
    CONSTRAINT booking_paid_events_event_id_check CHECK ((event_id ~ '^[a-f0-9]{40}$'::text)),
    CONSTRAINT booking_paid_events_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'claimed'::text, 'reported'::text, 'baseline'::text])))
);
CREATE TABLE ops.contact_messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    email text NOT NULL,
    message text NOT NULL,
    client_hash text,
    status text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    last_error_code text,
    provider_message_id text,
    next_attempt_at timestamp with time zone,
    lease_until timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    sent_at timestamp with time zone,
    CONSTRAINT contact_messages_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT contact_messages_client_hash_check CHECK (((client_hash IS NULL) OR (client_hash ~ '^[a-f0-9]{64}$'::text))),
    CONSTRAINT contact_messages_email_check CHECK (((char_length(email) >= 3) AND (char_length(email) <= 254))),
    CONSTRAINT contact_messages_last_error_code_check CHECK (((last_error_code IS NULL) OR (char_length(last_error_code) <= 80))),
    CONSTRAINT contact_messages_message_check CHECK (((char_length(message) >= 10) AND (char_length(message) <= 5000))),
    CONSTRAINT contact_messages_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 100))),
    CONSTRAINT contact_messages_provider_message_id_check CHECK (((provider_message_id IS NULL) OR (char_length(provider_message_id) <= 200))),
    CONSTRAINT contact_messages_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'sent'::text, 'failed'::text, 'dead'::text, 'spam'::text])))
);
CREATE VIEW ops.credential_failures WITH (security_invoker='true') AS
 SELECT operation_key AS "operationKey",
    user_id AS "userId",
    principal_id AS "principalId",
    status,
    source_backend AS "sourceBackend",
    source_document_id AS "sourceDocumentId",
    attempt_count AS "attemptCount",
    consecutive_error_count AS "consecutiveErrorCount",
    last_error_code AS "lastErrorCode",
    COALESCE(last_error, last_error_code, 'no failure reason recorded'::text) AS "lastError",
    last_error_class AS "errorClass",
        CASE
            WHEN source_recovery_blocked THEN 'parked'::text
            WHEN (attempt_count >= 6) THEN 'attempt limit reached'::text
            WHEN (next_retry_at > now()) THEN 'retry scheduled'::text
            WHEN (next_retry_at IS NOT NULL) THEN 'retry due'::text
            ELSE 'needs attention'::text
        END AS verdict,
    next_retry_at AS "nextRetryUTC",
        CASE
            WHEN (next_retry_at IS NOT NULL) THEN (to_char((next_retry_at AT TIME ZONE 'Asia/Kolkata'::text), 'DD Mon YYYY, HH12:MI AM'::text) || ' IST'::text)
            ELSE NULL::text
        END AS "nextRetryIST",
    source_recovery_blocked AS parked,
    source_recovery_blocked_at AS "parkedUTC",
        CASE
            WHEN (source_recovery_blocked_at IS NOT NULL) THEN (to_char((source_recovery_blocked_at AT TIME ZONE 'Asia/Kolkata'::text), 'DD Mon YYYY, HH12:MI AM'::text) || ' IST'::text)
            ELSE NULL::text
        END AS "parkedIST",
    created_at AS "createdUTC",
    updated_at AS "updatedUTC"
   FROM accounts.credential_operations operation
  WHERE (source_recovery_blocked OR ((status = ANY (ARRAY['prepared'::text, 'auth_applied'::text])) AND ((last_error_code IS NOT NULL) OR (next_retry_at IS NOT NULL) OR (attempt_count >= 6))))
  ORDER BY source_recovery_blocked DESC, updated_at DESC, created_at DESC;
CREATE VIEW ops.email_failures WITH (security_invoker='true') AS
 SELECT email,
    "orderId",
    "bookingId",
    "emailDispatchId",
    "emailType",
    "recipientType",
    "emailStatus",
    "emailFailureReason",
    "emailAttempts",
    "providerMessageId",
    "recoveryCaseId",
    verdict,
    "nextAttemptUTC",
    "nextAttemptIST",
    "leaseExpiresUTC",
    "leaseExpiresIST",
    "sentUTC",
    "sentIST",
    "createdUTC",
    "createdIST",
    "updatedUTC",
    "updatedIST"
   FROM ( SELECT booking.customer_email AS email,
            COALESCE(booking.legacy_sanity_id, recovery.legacy_sanity_id, (booking.id)::text) AS "orderId",
            booking.id AS "bookingId",
            dispatch.id AS "emailDispatchId",
            dispatch.dispatch_kind AS "emailType",
            dispatch.recipient_type AS "recipientType",
            dispatch.status AS "emailStatus",
            COALESCE(dispatch.last_error_code,
                CASE
                    WHEN (dispatch.status = 'historical_unknown'::text) THEN 'historical delivery state was not recorded; entry is terminal and is not retried'::text
                    ELSE NULL::text
                END, 'no failure reason recorded'::text) AS "emailFailureReason",
            dispatch.attempt_count AS "emailAttempts",
            dispatch.provider_message_id AS "providerMessageId",
            dispatch.recovery_case_id AS "recoveryCaseId",
                CASE
                    WHEN (dispatch.status = 'failed'::text) THEN 'failed'::text
                    WHEN ((dispatch.status = 'retry'::text) AND (dispatch.next_attempt_at <= now())) THEN 'retry due'::text
                    WHEN (dispatch.status = 'retry'::text) THEN 'retry scheduled'::text
                    WHEN ((dispatch.status = 'sending'::text) AND (dispatch.lease_expires_at <= now())) THEN 'sending lease expired'::text
                    WHEN (dispatch.status = 'sending'::text) THEN 'sending'::text
                    WHEN (dispatch.status = 'pending'::text) THEN 'pending'::text
                    WHEN (dispatch.status = 'historical_unknown'::text) THEN 'historical unknown'::text
                    ELSE dispatch.status
                END AS verdict,
            dispatch.next_attempt_at AS "nextAttemptUTC",
                CASE
                    WHEN (dispatch.next_attempt_at IS NOT NULL) THEN (to_char((dispatch.next_attempt_at AT TIME ZONE 'Asia/Kolkata'::text), 'DD Mon YYYY, HH12:MI AM'::text) || ' IST'::text)
                    ELSE NULL::text
                END AS "nextAttemptIST",
            dispatch.lease_expires_at AS "leaseExpiresUTC",
                CASE
                    WHEN (dispatch.lease_expires_at IS NOT NULL) THEN (to_char((dispatch.lease_expires_at AT TIME ZONE 'Asia/Kolkata'::text), 'DD Mon YYYY, HH12:MI AM'::text) || ' IST'::text)
                    ELSE NULL::text
                END AS "leaseExpiresIST",
            dispatch.sent_at AS "sentUTC",
                CASE
                    WHEN (dispatch.sent_at IS NOT NULL) THEN (to_char((dispatch.sent_at AT TIME ZONE 'Asia/Kolkata'::text), 'DD Mon YYYY, HH12:MI AM'::text) || ' IST'::text)
                    ELSE NULL::text
                END AS "sentIST",
            dispatch.created_at AS "createdUTC",
            (to_char((dispatch.created_at AT TIME ZONE 'Asia/Kolkata'::text), 'DD Mon YYYY, HH12:MI AM'::text) || ' IST'::text) AS "createdIST",
            dispatch.updated_at AS "updatedUTC",
            (to_char((dispatch.updated_at AT TIME ZONE 'Asia/Kolkata'::text), 'DD Mon YYYY, HH12:MI AM'::text) || ' IST'::text) AS "updatedIST"
           FROM ((commerce.email_dispatches dispatch
             LEFT JOIN commerce.recovery_cases recovery ON ((recovery.id = dispatch.recovery_case_id)))
             LEFT JOIN commerce.bookings booking ON ((booking.id = COALESCE(dispatch.booking_id, recovery.booking_id))))
          WHERE (dispatch.status <> 'sent'::text)
        UNION ALL
         SELECT referral_email_failure_rows.email,
            referral_email_failure_rows."orderId",
            referral_email_failure_rows."bookingId",
            referral_email_failure_rows."emailDispatchId",
            referral_email_failure_rows."emailType",
            referral_email_failure_rows."recipientType",
            referral_email_failure_rows."emailStatus",
            referral_email_failure_rows."emailFailureReason",
            referral_email_failure_rows."emailAttempts",
            referral_email_failure_rows."providerMessageId",
            referral_email_failure_rows."recoveryCaseId",
            referral_email_failure_rows.verdict,
            referral_email_failure_rows."nextAttemptUTC",
            referral_email_failure_rows."nextAttemptIST",
            referral_email_failure_rows."leaseExpiresUTC",
            referral_email_failure_rows."leaseExpiresIST",
            referral_email_failure_rows."sentUTC",
            referral_email_failure_rows."sentIST",
            referral_email_failure_rows."createdUTC",
            referral_email_failure_rows."createdIST",
            referral_email_failure_rows."updatedUTC",
            referral_email_failure_rows."updatedIST"
           FROM ops.referral_email_failure_rows() referral_email_failure_rows(email, "orderId", "bookingId", "emailDispatchId", "emailType", "recipientType", "emailStatus", "emailFailureReason", "emailAttempts", "providerMessageId", "recoveryCaseId", verdict, "nextAttemptUTC", "nextAttemptIST", "leaseExpiresUTC", "leaseExpiresIST", "sentUTC", "sentIST", "createdUTC", "createdIST", "updatedUTC", "updatedIST")) failures
  ORDER BY "updatedUTC" DESC, "createdUTC" DESC, "emailDispatchId" DESC;
CREATE TABLE public.profiles (
    user_id uuid NOT NULL,
    primary_email text,
    display_name text DEFAULT ''::text NOT NULL,
    avatar_url text,
    timezone text,
    status text DEFAULT 'active'::text NOT NULL,
    legacy_sanity_id text,
    source_revision text,
    source_hash text,
    source_backend text DEFAULT 'supabase'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    principal_id uuid NOT NULL,
    CONSTRAINT profiles_primary_email_check CHECK (((primary_email IS NULL) OR ((primary_email = lower(btrim(primary_email))) AND ((char_length(primary_email) >= 3) AND (char_length(primary_email) <= 254))))),
    CONSTRAINT profiles_source_backend_check CHECK ((source_backend = ANY (ARRAY['sanity'::text, 'supabase'::text]))),
    CONSTRAINT profiles_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'active'::text, 'disabled'::text, 'deleted'::text])))
);
ALTER TABLE ONLY accounts.account_roles
    ADD CONSTRAINT account_roles_pkey PRIMARY KEY (user_id, role);
ALTER TABLE ONLY accounts.creator_fallback_authorities
    ADD CONSTRAINT creator_fallback_authorities_document_id_key UNIQUE (document_id);
ALTER TABLE ONLY accounts.creator_fallback_authorities
    ADD CONSTRAINT creator_fallback_authorities_pkey PRIMARY KEY (legacy_creator_id);
ALTER TABLE ONLY accounts.creator_profiles
    ADD CONSTRAINT creator_profiles_legacy_sanity_id_key UNIQUE (legacy_sanity_id);
ALTER TABLE ONLY accounts.creator_profiles
    ADD CONSTRAINT creator_profiles_pkey PRIMARY KEY (user_id);
ALTER TABLE ONLY accounts.creator_profiles
    ADD CONSTRAINT creator_profiles_referral_code_key UNIQUE (referral_code);
ALTER TABLE ONLY accounts.creator_terms_audit
    ADD CONSTRAINT creator_terms_audit_command_id_key UNIQUE (command_id);
ALTER TABLE ONLY accounts.creator_terms_audit
    ADD CONSTRAINT creator_terms_audit_pkey PRIMARY KEY (id);
ALTER TABLE ONLY accounts.credential_migrations
    ADD CONSTRAINT credential_migrations_legacy_sanity_id_key UNIQUE (legacy_sanity_id);
ALTER TABLE ONLY accounts.credential_migrations
    ADD CONSTRAINT credential_migrations_pkey PRIMARY KEY (user_id);
ALTER TABLE ONLY accounts.credential_operations
    ADD CONSTRAINT credential_operations_operation_key_key UNIQUE (operation_key);
ALTER TABLE ONLY accounts.credential_operations
    ADD CONSTRAINT credential_operations_pkey PRIMARY KEY (id);
ALTER TABLE ONLY accounts.discord_role_assignments
    ADD CONSTRAINT discord_role_assignments_discord_user_id_key UNIQUE (discord_user_id);
ALTER TABLE ONLY accounts.discord_role_assignments
    ADD CONSTRAINT discord_role_assignments_pkey PRIMARY KEY (user_id);
ALTER TABLE ONLY accounts.identity_links
    ADD CONSTRAINT identity_links_pkey PRIMARY KEY (id);
ALTER TABLE ONLY accounts.login_aliases
    ADD CONSTRAINT login_aliases_alias_type_normalized_value_key UNIQUE (alias_type, normalized_value);
ALTER TABLE ONLY accounts.login_aliases
    ADD CONSTRAINT login_aliases_pkey PRIMARY KEY (id);
ALTER TABLE ONLY accounts.oauth_intents
    ADD CONSTRAINT oauth_intents_pkey PRIMARY KEY (id);
ALTER TABLE ONLY accounts.oauth_intents
    ADD CONSTRAINT oauth_intents_token_hash_key UNIQUE (token_hash);
ALTER TABLE ONLY accounts.orphan_identity_reclaim_audit
    ADD CONSTRAINT orphan_identity_reclaim_audit_pkey PRIMARY KEY (id);
ALTER TABLE ONLY accounts.principal_auth_users
    ADD CONSTRAINT principal_auth_users_pkey PRIMARY KEY (principal_id, user_id);
ALTER TABLE ONLY accounts.principal_auth_users
    ADD CONSTRAINT principal_auth_users_user_id_key UNIQUE (user_id);
ALTER TABLE ONLY accounts.principal_merge_audit
    ADD CONSTRAINT principal_merge_audit_pkey PRIMARY KEY (id);
ALTER TABLE ONLY accounts.principals
    ADD CONSTRAINT principals_pkey PRIMARY KEY (id);
ALTER TABLE ONLY accounts.reauth_grants
    ADD CONSTRAINT reauth_grants_pkey PRIMARY KEY (id);
ALTER TABLE ONLY accounts.reauth_grants
    ADD CONSTRAINT reauth_grants_token_hash_key UNIQUE (token_hash);
ALTER TABLE ONLY accounts.referral_email_dispatch_actions
    ADD CONSTRAINT referral_email_dispatch_actions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY accounts.referral_email_dispatches
    ADD CONSTRAINT referral_email_dispatches_command_id_key UNIQUE (command_id);
ALTER TABLE ONLY accounts.referral_email_dispatches
    ADD CONSTRAINT referral_email_dispatches_idempotency_key_key UNIQUE (idempotency_key);
ALTER TABLE ONLY accounts.referral_email_dispatches
    ADD CONSTRAINT referral_email_dispatches_pkey PRIMARY KEY (id);
ALTER TABLE ONLY accounts.tourney_accounts
    ADD CONSTRAINT tourney_accounts_pkey PRIMARY KEY (user_id);
ALTER TABLE ONLY accounts.tourney_accounts
    ADD CONSTRAINT tourney_accounts_username_key UNIQUE (username);
ALTER TABLE ONLY cms.assets
    ADD CONSTRAINT assets_legacy_sanity_asset_id_key UNIQUE (legacy_sanity_asset_id);
ALTER TABLE ONLY cms.assets
    ADD CONSTRAINT assets_pkey PRIMARY KEY (id);
ALTER TABLE ONLY cms.assets
    ADD CONSTRAINT assets_storage_path_key UNIQUE (storage_path);
ALTER TABLE ONLY cms.document_assets
    ADD CONSTRAINT document_assets_pkey PRIMARY KEY (document_id, asset_id, field_path);
ALTER TABLE ONLY cms.document_revisions
    ADD CONSTRAINT document_revisions_command_id_document_id_key UNIQUE (command_id, document_id);
ALTER TABLE ONLY cms.document_revisions
    ADD CONSTRAINT document_revisions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY cms.documents
    ADD CONSTRAINT documents_legacy_sanity_id_key UNIQUE (legacy_sanity_id);
ALTER TABLE ONLY cms.documents
    ADD CONSTRAINT documents_pkey PRIMARY KEY (id);
ALTER TABLE ONLY cms.uploads
    ADD CONSTRAINT uploads_pkey PRIMARY KEY (upload_id);
ALTER TABLE ONLY cms.uploads
    ADD CONSTRAINT uploads_staging_path_key UNIQUE (staging_path);
ALTER TABLE ONLY commerce.booking_settings
    ADD CONSTRAINT booking_settings_legacy_sanity_id_key UNIQUE (legacy_sanity_id);
ALTER TABLE ONLY commerce.booking_settings
    ADD CONSTRAINT booking_settings_pkey PRIMARY KEY (id);
ALTER TABLE ONLY commerce.booking_slots
    ADD CONSTRAINT booking_slots_legacy_sanity_id_key UNIQUE (legacy_sanity_id);
ALTER TABLE ONLY commerce.booking_slots
    ADD CONSTRAINT booking_slots_pkey PRIMARY KEY (id);
ALTER TABLE ONLY commerce.bookings
    ADD CONSTRAINT bookings_legacy_sanity_id_key UNIQUE (legacy_sanity_id);
ALTER TABLE ONLY commerce.bookings
    ADD CONSTRAINT bookings_pkey PRIMARY KEY (id);
ALTER TABLE ONLY commerce.coupon_redemptions
    ADD CONSTRAINT coupon_redemptions_legacy_sanity_id_key UNIQUE (legacy_sanity_id);
ALTER TABLE ONLY commerce.coupon_redemptions
    ADD CONSTRAINT coupon_redemptions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY commerce.coupon_redemptions
    ADD CONSTRAINT coupon_redemptions_redemption_key_key UNIQUE (redemption_key);
ALTER TABLE ONLY commerce.coupons
    ADD CONSTRAINT coupons_code_key UNIQUE (code);
ALTER TABLE ONLY commerce.coupons
    ADD CONSTRAINT coupons_legacy_sanity_id_key UNIQUE (legacy_sanity_id);
ALTER TABLE ONLY commerce.coupons
    ADD CONSTRAINT coupons_pkey PRIMARY KEY (id);
ALTER TABLE ONLY commerce.email_dispatches
    ADD CONSTRAINT email_dispatches_idempotency_key_key UNIQUE (idempotency_key);
ALTER TABLE ONLY commerce.email_dispatches
    ADD CONSTRAINT email_dispatches_pkey PRIMARY KEY (id);
ALTER TABLE ONLY commerce.payment_events
    ADD CONSTRAINT payment_events_payment_record_id_event_key_key UNIQUE (payment_record_id, event_key);
ALTER TABLE ONLY commerce.payment_events
    ADD CONSTRAINT payment_events_pkey PRIMARY KEY (id);
ALTER TABLE ONLY commerce.payment_proof_claims
    ADD CONSTRAINT payment_proof_claims_legacy_sanity_id_key UNIQUE (legacy_sanity_id);
ALTER TABLE ONLY commerce.payment_proof_claims
    ADD CONSTRAINT payment_proof_claims_pkey PRIMARY KEY (id);
ALTER TABLE ONLY commerce.payment_records
    ADD CONSTRAINT payment_records_legacy_sanity_id_key UNIQUE (legacy_sanity_id);
ALTER TABLE ONLY commerce.payment_records
    ADD CONSTRAINT payment_records_pkey PRIMARY KEY (id);
ALTER TABLE ONLY commerce.payment_records
    ADD CONSTRAINT payment_records_provider_idempotency_key_key UNIQUE (provider_idempotency_key);
ALTER TABLE ONLY commerce.payment_records
    ADD CONSTRAINT payment_records_session_scope_key UNIQUE (session_scope);
ALTER TABLE ONLY commerce.payment_start_claims
    ADD CONSTRAINT payment_start_claims_legacy_sanity_id_key UNIQUE (legacy_sanity_id);
ALTER TABLE ONLY commerce.payment_start_claims
    ADD CONSTRAINT payment_start_claims_payment_record_id_key UNIQUE (payment_record_id);
ALTER TABLE ONLY commerce.payment_start_claims
    ADD CONSTRAINT payment_start_claims_pkey PRIMARY KEY (id);
ALTER TABLE ONLY commerce.payment_start_claims
    ADD CONSTRAINT payment_start_claims_scope_key UNIQUE (scope);
ALTER TABLE ONLY commerce.payment_upgrade_locks
    ADD CONSTRAINT payment_upgrade_locks_legacy_sanity_id_key UNIQUE (legacy_sanity_id);
ALTER TABLE ONLY commerce.payment_upgrade_locks
    ADD CONSTRAINT payment_upgrade_locks_pkey PRIMARY KEY (id);
ALTER TABLE ONLY commerce.payment_upgrade_locks
    ADD CONSTRAINT payment_upgrade_locks_scope_key UNIQUE (scope);
ALTER TABLE ONLY commerce.rate_limit_buckets
    ADD CONSTRAINT rate_limit_buckets_pkey PRIMARY KEY (bucket_key_hmac, window_started_at);
ALTER TABLE ONLY commerce.reconcile_cleanup_runs
    ADD CONSTRAINT reconcile_cleanup_runs_pkey PRIMARY KEY (run_id);
ALTER TABLE ONLY commerce.reconcile_hold_cleanup_blocks
    ADD CONSTRAINT reconcile_hold_cleanup_blocks_pkey PRIMARY KEY (payment_record_id, run_id);
ALTER TABLE ONLY commerce.recovery_cases
    ADD CONSTRAINT recovery_cases_legacy_sanity_id_key UNIQUE (legacy_sanity_id);
ALTER TABLE ONLY commerce.recovery_cases
    ADD CONSTRAINT recovery_cases_pkey PRIMARY KEY (id);
ALTER TABLE ONLY commerce.referral_ledger
    ADD CONSTRAINT referral_ledger_idempotency_key_key UNIQUE (idempotency_key);
ALTER TABLE ONLY commerce.referral_ledger
    ADD CONSTRAINT referral_ledger_pkey PRIMARY KEY (id);
ALTER TABLE ONLY commerce.refunds
    ADD CONSTRAINT refunds_pkey PRIMARY KEY (id);
ALTER TABLE ONLY commerce.refunds
    ADD CONSTRAINT refunds_provider_provider_refund_id_key UNIQUE (provider, provider_refund_id);
ALTER TABLE ONLY commerce.slot_claims
    ADD CONSTRAINT slot_claims_pkey PRIMARY KEY (start_time_utc);
ALTER TABLE ONLY commerce.slot_holds
    ADD CONSTRAINT slot_holds_legacy_sanity_id_key UNIQUE (legacy_sanity_id);
ALTER TABLE ONLY commerce.slot_holds
    ADD CONSTRAINT slot_holds_pkey PRIMARY KEY (id);
ALTER TABLE ONLY commerce.webhook_receipts
    ADD CONSTRAINT webhook_receipts_legacy_sanity_id_key UNIQUE (legacy_sanity_id);
ALTER TABLE ONLY commerce.webhook_receipts
    ADD CONSTRAINT webhook_receipts_pkey PRIMARY KEY (id);
ALTER TABLE ONLY commerce.webhook_receipts
    ADD CONSTRAINT webhook_receipts_provider_event_id_key UNIQUE (provider, event_id);
ALTER TABLE ONLY licensing.activation_events
    ADD CONSTRAINT activation_events_pkey PRIMARY KEY (id);
ALTER TABLE ONLY licensing.activation_events
    ADD CONSTRAINT activation_events_request_id_key UNIQUE (request_id);
ALTER TABLE ONLY licensing.device_activations
    ADD CONSTRAINT device_activations_entitlement_id_device_fingerprint_hmac_key UNIQUE (entitlement_id, device_fingerprint_hmac);
ALTER TABLE ONLY licensing.device_activations
    ADD CONSTRAINT device_activations_pkey PRIMARY KEY (id);
ALTER TABLE ONLY licensing.entitlements
    ADD CONSTRAINT entitlements_legacy_sanity_id_key UNIQUE (legacy_sanity_id);
ALTER TABLE ONLY licensing.entitlements
    ADD CONSTRAINT entitlements_pkey PRIMARY KEY (id);
ALTER TABLE ONLY licensing.entitlements
    ADD CONSTRAINT entitlements_product_id_purchase_backend_purchase_reference_key UNIQUE (product_id, purchase_backend, purchase_reference);
ALTER TABLE ONLY licensing.products
    ADD CONSTRAINT products_pkey PRIMARY KEY (id);
ALTER TABLE ONLY licensing.products
    ADD CONSTRAINT products_sku_key UNIQUE (sku);
ALTER TABLE ONLY migration.cms_publish_commands
    ADD CONSTRAINT cms_publish_commands_pkey PRIMARY KEY (command_id);
ALTER TABLE ONLY migration.commerce_commands
    ADD CONSTRAINT commerce_commands_pkey PRIMARY KEY (command_id);
ALTER TABLE ONLY migration.commerce_control_events
    ADD CONSTRAINT commerce_control_events_pkey PRIMARY KEY (id);
ALTER TABLE ONLY migration.commerce_control
    ADD CONSTRAINT commerce_control_pkey PRIMARY KEY (singleton);
ALTER TABLE ONLY migration.commerce_mirror_actions
    ADD CONSTRAINT commerce_mirror_actions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY migration.commerce_mirror_checkpoints
    ADD CONSTRAINT commerce_mirror_checkpoints_event_key_key UNIQUE (event_key);
ALTER TABLE ONLY migration.commerce_mirror_checkpoints
    ADD CONSTRAINT commerce_mirror_checkpoints_pkey PRIMARY KEY (id);
ALTER TABLE ONLY migration.commerce_mirror_outbox
    ADD CONSTRAINT commerce_mirror_outbox_event_key_key UNIQUE (event_key);
ALTER TABLE ONLY migration.commerce_mirror_outbox
    ADD CONSTRAINT commerce_mirror_outbox_pkey PRIMARY KEY (id);
ALTER TABLE ONLY migration.commerce_mirror_state
    ADD CONSTRAINT commerce_mirror_state_pkey PRIMARY KEY (singleton);
ALTER TABLE ONLY migration.commerce_request_metrics
    ADD CONSTRAINT commerce_request_metrics_pkey PRIMARY KEY (id);
ALTER TABLE ONLY migration.dead_letters
    ADD CONSTRAINT dead_letters_event_key_key UNIQUE (event_key);
ALTER TABLE ONLY migration.dead_letters
    ADD CONSTRAINT dead_letters_pkey PRIMARY KEY (id);
ALTER TABLE ONLY migration.document_mutation_mirror_actions
    ADD CONSTRAINT document_mutation_mirror_actions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY migration.document_mutation_mirror_outbox
    ADD CONSTRAINT document_mutation_mirror_outbox_event_key_key UNIQUE (event_key);
ALTER TABLE ONLY migration.document_mutation_mirror_outbox
    ADD CONSTRAINT document_mutation_mirror_outbox_pkey PRIMARY KEY (sequence_no);
ALTER TABLE ONLY migration.drift_findings
    ADD CONSTRAINT drift_findings_pkey PRIMARY KEY (id);
ALTER TABLE ONLY migration.sanity_outbox_retirement
    ADD CONSTRAINT sanity_outbox_retirement_pkey PRIMARY KEY (outbox, event_key);
ALTER TABLE ONLY migration.shadow_events
    ADD CONSTRAINT shadow_events_pkey PRIMARY KEY (id);
ALTER TABLE ONLY migration.shadow_events
    ADD CONSTRAINT shadow_events_source_event_id_key UNIQUE (source_event_id);
ALTER TABLE ONLY migration.source_documents
    ADD CONSTRAINT source_documents_pkey PRIMARY KEY (legacy_sanity_id);
ALTER TABLE ONLY migration.sync_cursors
    ADD CONSTRAINT sync_cursors_pkey PRIMARY KEY (stream_name);
ALTER TABLE ONLY migration.sync_runs
    ADD CONSTRAINT sync_runs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY migration.tourney_import_preflights
    ADD CONSTRAINT tourney_import_preflights_pkey PRIMARY KEY (id);
ALTER TABLE ONLY migration.tourney_import_quarantine
    ADD CONSTRAINT tourney_import_quarantine_pkey PRIMARY KEY (id);
ALTER TABLE ONLY migration.tourney_pre_cutover_snapshots
    ADD CONSTRAINT tourney_pre_cutover_snapshots_pkey PRIMARY KEY (id);
ALTER TABLE ONLY migration.tourney_sync_runs
    ADD CONSTRAINT tourney_sync_runs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ops.booking_paid_events
    ADD CONSTRAINT booking_paid_events_payment_record_ref_key UNIQUE (payment_record_ref);
ALTER TABLE ONLY ops.booking_paid_events
    ADD CONSTRAINT booking_paid_events_pkey PRIMARY KEY (event_id);
ALTER TABLE ONLY ops.contact_messages
    ADD CONSTRAINT contact_messages_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_legacy_sanity_id_key UNIQUE (legacy_sanity_id);
ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_pkey PRIMARY KEY (user_id);
CREATE INDEX account_roles_granted_by_idx ON accounts.account_roles USING btree (granted_by);
CREATE UNIQUE INDEX account_roles_principal_role_key ON accounts.account_roles USING btree (principal_id, role);
CREATE INDEX creator_fallback_authorities_principal_idx ON accounts.creator_fallback_authorities USING btree (principal_id, current_record);
CREATE INDEX creator_fallback_authorities_readiness_idx ON accounts.creator_fallback_authorities USING btree (principal_status, creator_active, creator_role_present, updated_at);
CREATE UNIQUE INDEX creator_profiles_principal_key ON accounts.creator_profiles USING btree (principal_id);
CREATE INDEX creator_terms_audit_creator_created_idx ON accounts.creator_terms_audit USING btree (creator_user_id, created_at DESC);
CREATE INDEX credential_migrations_principal_id_idx ON accounts.credential_migrations USING btree (principal_id);
CREATE UNIQUE INDEX credential_operations_one_active_principal_idx ON accounts.credential_operations USING btree (principal_id) WHERE (status = ANY (ARRAY['prepared'::text, 'auth_applied'::text]));
CREATE INDEX credential_operations_pending_idx ON accounts.credential_operations USING btree (status, updated_at) WHERE (status = ANY (ARRAY['prepared'::text, 'auth_applied'::text]));
CREATE INDEX credential_operations_principal_id_idx ON accounts.credential_operations USING btree (principal_id);
CREATE INDEX credential_operations_retry_ready_idx ON accounts.credential_operations USING btree (COALESCE(next_retry_at, '-infinity'::timestamp with time zone), created_at) WHERE ((status = ANY (ARRAY['prepared'::text, 'auth_applied'::text])) AND (NOT source_recovery_blocked));
CREATE INDEX credential_operations_source_recovery_idx ON accounts.credential_operations USING btree (source_backend, source_document_id, updated_at) WHERE (status = ANY (ARRAY['prepared'::text, 'auth_applied'::text]));
CREATE INDEX credential_operations_user_id_idx ON accounts.credential_operations USING btree (user_id);
CREATE INDEX discord_role_assignments_claim_v4_idx ON accounts.discord_role_assignments USING btree (status, updated_at, principal_id) WHERE (status = ANY (ARRAY['pending'::text, 'retry'::text, 'processing'::text]));
CREATE INDEX discord_role_assignments_pending_age_v4_idx ON accounts.discord_role_assignments USING btree (pending_since, principal_id) WHERE (status = ANY (ARRAY['pending'::text, 'retry'::text, 'processing'::text]));
CREATE UNIQUE INDEX discord_role_assignments_principal_key ON accounts.discord_role_assignments USING btree (principal_id);
CREATE INDEX discord_role_assignments_retry_idx ON accounts.discord_role_assignments USING btree (status, updated_at) WHERE (status = ANY (ARRAY['pending'::text, 'retry'::text]));
CREATE UNIQUE INDEX identity_links_domain_provider_subject_key ON accounts.identity_links USING btree (domain, provider, provider_subject);
CREATE UNIQUE INDEX identity_links_one_social_provider_per_principal ON accounts.identity_links USING btree (principal_id, domain, provider) WHERE (provider = ANY (ARRAY['google'::text, 'discord'::text, 'apple'::text]));
CREATE UNIQUE INDEX identity_links_one_social_provider_per_user ON accounts.identity_links USING btree (user_id, domain, provider) WHERE (provider = ANY (ARRAY['google'::text, 'discord'::text, 'apple'::text]));
CREATE INDEX identity_links_user_id_idx ON accounts.identity_links USING btree (user_id);
CREATE INDEX login_aliases_principal_id_idx ON accounts.login_aliases USING btree (principal_id);
CREATE INDEX login_aliases_user_id_idx ON accounts.login_aliases USING btree (user_id);
CREATE INDEX oauth_intents_claimed_user_id_idx ON accounts.oauth_intents USING btree (claimed_user_id);
CREATE INDEX oauth_intents_expiry_idx ON accounts.oauth_intents USING btree (status, expires_at);
CREATE UNIQUE INDEX oauth_intents_one_active_sensitive_action_idx ON accounts.oauth_intents USING btree (target_user_id, provider, action) WHERE ((action = ANY (ARRAY['link'::text, 'reauth'::text, 'merge'::text, 'reclaim'::text])) AND (status = 'pending'::text));
CREATE INDEX oauth_intents_principal_id_idx ON accounts.oauth_intents USING btree (principal_id);
CREATE INDEX oauth_intents_reauth_grant_id_idx ON accounts.oauth_intents USING btree (reauth_grant_id) WHERE (reauth_grant_id IS NOT NULL);
CREATE INDEX oauth_intents_recovery_source_idx ON accounts.oauth_intents USING btree (recovery_for_intent_id) WHERE (recovery_for_intent_id IS NOT NULL);
CREATE INDEX orphan_identity_reclaim_audit_subject_idx ON accounts.orphan_identity_reclaim_audit USING btree (provider, provider_subject, created_at DESC);
CREATE INDEX orphan_identity_reclaim_audit_target_idx ON accounts.orphan_identity_reclaim_audit USING btree (target_principal_id, created_at DESC);
CREATE UNIQUE INDEX principal_auth_users_one_primary_idx ON accounts.principal_auth_users USING btree (principal_id) WHERE is_primary;
CREATE INDEX principal_merge_audit_initiated_by_user_id_idx ON accounts.principal_merge_audit USING btree (initiated_by_user_id);
CREATE INDEX reauth_grants_active_idx ON accounts.reauth_grants USING btree (user_id, purpose, expires_at) WHERE (used_at IS NULL);
CREATE UNIQUE INDEX reauth_grants_bound_intent_key ON accounts.reauth_grants USING btree (bound_intent_id) WHERE (bound_intent_id IS NOT NULL);
CREATE INDEX reauth_grants_principal_id_idx ON accounts.reauth_grants USING btree (principal_id);
CREATE INDEX referral_email_dispatch_actions_dispatch_idx ON accounts.referral_email_dispatch_actions USING btree (dispatch_id, acted_at DESC);
CREATE INDEX referral_email_dispatches_claim_idx ON accounts.referral_email_dispatches USING btree (next_attempt_at, created_at, id) WHERE (status = ANY (ARRAY['pending'::text, 'retry'::text, 'sending'::text]));
CREATE INDEX referral_email_dispatches_dead_letter_idx ON accounts.referral_email_dispatches USING btree (dead_lettered_at DESC, id) WHERE (status = 'dead_letter'::text);
CREATE INDEX referral_email_dispatches_expired_lease_idx ON accounts.referral_email_dispatches USING btree (lease_expires_at, id) WHERE (status = 'sending'::text);
CREATE INDEX referral_email_dispatches_referral_kind_idx ON accounts.referral_email_dispatches USING btree (referral_id, dispatch_kind, created_at DESC);
CREATE UNIQUE INDEX tourney_accounts_legacy_id_unique ON accounts.tourney_accounts USING btree (legacy_sanity_id) WHERE (legacy_sanity_id IS NOT NULL);
CREATE UNIQUE INDEX tourney_accounts_principal_key ON accounts.tourney_accounts USING btree (principal_id);
CREATE INDEX cms_document_revisions_document_created ON cms.document_revisions USING btree (document_id, created_at DESC);
CREATE UNIQUE INDEX cms_documents_type_slug_key ON cms.documents USING btree (document_type, slug) WHERE (slug IS NOT NULL);
CREATE INDEX cms_documents_type_status_idx ON cms.documents USING btree (document_type, publication_status);
CREATE INDEX document_assets_asset_id_idx ON cms.document_assets USING btree (asset_id);
CREATE INDEX booking_slots_booking_id_idx ON commerce.booking_slots USING btree (booking_id);
CREATE UNIQUE INDEX booking_slots_one_active_per_time ON commerce.booking_slots USING btree (start_time_utc) WHERE (status = 'active'::text);
CREATE UNIQUE INDEX bookings_payment_record_id_key ON commerce.bookings USING btree (payment_record_id) WHERE (payment_record_id IS NOT NULL);
CREATE INDEX bookings_referral_user_id_idx ON commerce.bookings USING btree (referral_user_id);
CREATE INDEX coupon_redemptions_booking_id_idx ON commerce.coupon_redemptions USING btree (booking_id);
CREATE INDEX coupon_redemptions_coupon_id_idx ON commerce.coupon_redemptions USING btree (coupon_id);
CREATE INDEX coupon_redemptions_payment_record_id_idx ON commerce.coupon_redemptions USING btree (payment_record_id);
CREATE INDEX email_dispatches_booking_id_idx ON commerce.email_dispatches USING btree (booking_id);
CREATE INDEX email_dispatches_booking_kind_recipient_idx ON commerce.email_dispatches USING btree (booking_id, dispatch_kind, recipient_type);
CREATE UNIQUE INDEX email_dispatches_legacy_sanity_id_key ON commerce.email_dispatches USING btree (legacy_sanity_id);
CREATE INDEX email_dispatches_recovery_case_id_idx ON commerce.email_dispatches USING btree (recovery_case_id);
CREATE INDEX idx_reconcile_cleanup_runs_running_lease ON commerce.reconcile_cleanup_runs USING btree (lease_expires_at) WHERE (state = 'running'::text);
CREATE INDEX idx_reconcile_hold_cleanup_blocks_run_id ON commerce.reconcile_hold_cleanup_blocks USING btree (run_id);
CREATE UNIQUE INDEX payment_events_legacy_sanity_id_key ON commerce.payment_events USING btree (legacy_sanity_id);
CREATE INDEX payment_proof_claims_booking_id_idx ON commerce.payment_proof_claims USING btree (booking_id);
CREATE UNIQUE INDEX payment_proof_claims_order_key ON commerce.payment_proof_claims USING btree (provider, provider_order_id) WHERE (provider_order_id IS NOT NULL);
CREATE UNIQUE INDEX payment_proof_claims_payment_key ON commerce.payment_proof_claims USING btree (provider, provider_payment_id) WHERE (provider_payment_id IS NOT NULL);
CREATE INDEX payment_proof_claims_payment_record_id_idx ON commerce.payment_proof_claims USING btree (payment_record_id);
CREATE INDEX payment_records_booking_id_idx ON commerce.payment_records USING btree (booking_id);
CREATE INDEX payment_records_canonical_payment_record_id_idx ON commerce.payment_records USING btree (canonical_payment_record_id) WHERE (canonical_payment_record_id IS NOT NULL);
CREATE INDEX payment_records_coupon_redemption_id_idx ON commerce.payment_records USING btree (coupon_redemption_id);
CREATE UNIQUE INDEX payment_records_provider_order_key ON commerce.payment_records USING btree (provider, provider_order_id) WHERE (provider_order_id IS NOT NULL);
CREATE UNIQUE INDEX payment_records_provider_payment_key ON commerce.payment_records USING btree (provider, provider_payment_id) WHERE (provider_payment_id IS NOT NULL);
CREATE INDEX payment_records_recovery_due_idx ON commerce.payment_records USING btree (backend_owner, COALESCE(next_recovery_at, '-infinity'::timestamp with time zone), updated_at, id) WHERE (status = ANY (ARRAY['started'::text, 'captured'::text, 'finalizing'::text, 'needs_recovery'::text, 'email_partial'::text, 'refunded'::text, 'booked'::text, 'abandoned'::text]));
CREATE INDEX payment_records_slot_hold_id_idx ON commerce.payment_records USING btree (slot_hold_id);
CREATE INDEX payment_upgrade_locks_payment_record_id_idx ON commerce.payment_upgrade_locks USING btree (payment_record_id);
CREATE UNIQUE INDEX rate_limit_buckets_legacy_sanity_id_key ON commerce.rate_limit_buckets USING btree (legacy_sanity_id);
CREATE INDEX recovery_cases_booking_id_idx ON commerce.recovery_cases USING btree (booking_id);
CREATE INDEX recovery_cases_payment_record_id_idx ON commerce.recovery_cases USING btree (payment_record_id);
CREATE INDEX referral_ledger_booking_id_idx ON commerce.referral_ledger USING btree (booking_id);
CREATE INDEX referral_ledger_creator_user_id_idx ON commerce.referral_ledger USING btree (creator_user_id);
CREATE UNIQUE INDEX referral_ledger_legacy_sanity_id_key ON commerce.referral_ledger USING btree (legacy_sanity_id);
CREATE INDEX referral_ledger_payment_record_id_idx ON commerce.referral_ledger USING btree (payment_record_id);
CREATE INDEX refunds_booking_id_idx ON commerce.refunds USING btree (booking_id);
CREATE UNIQUE INDEX refunds_legacy_sanity_id_key ON commerce.refunds USING btree (legacy_sanity_id);
CREATE INDEX refunds_payment_record_id_idx ON commerce.refunds USING btree (payment_record_id);
CREATE INDEX slot_claims_booking_id_idx ON commerce.slot_claims USING btree (booking_id);
CREATE INDEX slot_claims_hold_id_idx ON commerce.slot_claims USING btree (hold_id);
CREATE INDEX slot_holds_payment_record_id_idx ON commerce.slot_holds USING btree (payment_record_id);
CREATE INDEX webhook_receipts_payment_record_id_idx ON commerce.webhook_receipts USING btree (payment_record_id);
CREATE INDEX activation_events_activation_id_idx ON licensing.activation_events USING btree (activation_id);
CREATE INDEX activation_events_actor_user_id_idx ON licensing.activation_events USING btree (actor_user_id);
CREATE INDEX activation_events_entitlement_id_idx ON licensing.activation_events USING btree (entitlement_id);
CREATE UNIQUE INDEX device_activations_one_active_per_entitlement ON licensing.device_activations USING btree (entitlement_id) WHERE (status = 'active'::text);
CREATE INDEX device_activations_revoked_by_idx ON licensing.device_activations USING btree (revoked_by);
CREATE INDEX entitlements_principal_id_idx ON licensing.entitlements USING btree (principal_id);
CREATE INDEX entitlements_user_id_idx ON licensing.entitlements USING btree (user_id);
CREATE INDEX cms_publish_commands_actor_created_idx ON migration.cms_publish_commands USING btree (actor, created_at DESC);
CREATE INDEX cms_publish_commands_processing_idx ON migration.cms_publish_commands USING btree (created_at) WHERE (status = 'processing'::text);
CREATE INDEX commerce_mirror_actions_event_key_idx ON migration.commerce_mirror_actions USING btree (event_key, acted_at DESC);
CREATE UNIQUE INDEX commerce_mirror_checkpoints_sequence_no_key ON migration.commerce_mirror_checkpoints USING btree (sequence_no) WHERE (sequence_no IS NOT NULL);
CREATE INDEX commerce_mirror_outbox_command_id_idx ON migration.commerce_mirror_outbox USING btree (command_id);
CREATE INDEX commerce_mirror_outbox_document_ids_gin ON migration.commerce_mirror_outbox USING gin (document_ids);
CREATE INDEX commerce_mirror_outbox_pending_idx ON migration.commerce_mirror_outbox USING btree (status, next_attempt_at, created_at) WHERE (status = ANY (ARRAY['pending'::text, 'retry'::text, 'processing'::text]));
CREATE UNIQUE INDEX commerce_mirror_outbox_sequence_no_key ON migration.commerce_mirror_outbox USING btree (sequence_no);
CREATE INDEX commerce_request_metrics_recent_idx ON migration.commerce_request_metrics USING btree (recorded_at DESC);
CREATE INDEX document_mutation_mirror_actions_event_idx ON migration.document_mutation_mirror_actions USING btree (event_key, acted_at DESC);
CREATE INDEX document_mutation_mirror_claim_idx ON migration.document_mutation_mirror_outbox USING btree (next_attempt_at, sequence_no) WHERE (status = ANY (ARRAY['pending'::text, 'retry'::text]));
CREATE INDEX document_mutation_mirror_dead_letter_idx ON migration.document_mutation_mirror_outbox USING btree (dead_lettered_at DESC, sequence_no) WHERE (status = 'dead_letter'::text);
CREATE INDEX document_mutation_mirror_document_ids_idx ON migration.document_mutation_mirror_outbox USING gin (document_ids) WHERE (status = ANY (ARRAY['pending'::text, 'processing'::text, 'retry'::text, 'dead_letter'::text]));
CREATE INDEX document_mutation_mirror_expired_lease_idx ON migration.document_mutation_mirror_outbox USING btree (lease_expires_at, sequence_no) WHERE (status = 'processing'::text);
CREATE INDEX drift_findings_open_idx ON migration.drift_findings USING btree (status, severity, category);
CREATE INDEX drift_findings_sync_run_id_idx ON migration.drift_findings USING btree (sync_run_id);
CREATE INDEX shadow_events_recovery_idx ON migration.shadow_events USING btree (status, next_attempt_at);
CREATE INDEX source_documents_booking_paypal_order_idx ON migration.source_documents USING btree (((payload -> 'paypalOrderId'::text)), legacy_sanity_id) WHERE ((document_type = 'booking'::text) AND (NOT tombstoned));
CREATE INDEX source_documents_type_idx ON migration.source_documents USING btree (document_type);
CREATE INDEX sync_cursors_last_successful_run_id_idx ON migration.sync_cursors USING btree (last_successful_run_id);
CREATE INDEX tourney_import_preflights_source_v4_idx ON migration.tourney_import_preflights USING btree (source_hash, started_at DESC);
CREATE INDEX tourney_import_quarantine_open_v4_idx ON migration.tourney_import_quarantine USING btree (source_hash, logical_table, created_at) WHERE (resolved_at IS NULL);
CREATE INDEX booking_paid_events_unreported_idx ON ops.booking_paid_events USING btree (created_at, event_id) WHERE (status = ANY (ARRAY['pending'::text, 'claimed'::text]));
CREATE INDEX contact_messages_purge_idx ON ops.contact_messages USING btree (created_at) WHERE (status = ANY (ARRAY['sent'::text, 'spam'::text]));
CREATE INDEX contact_messages_retry_idx ON ops.contact_messages USING btree (next_attempt_at) WHERE (status = ANY (ARRAY['pending'::text, 'failed'::text]));
CREATE UNIQUE INDEX profiles_primary_email_key ON public.profiles USING btree (lower(primary_email)) WHERE (primary_email IS NOT NULL);
CREATE INDEX profiles_principal_id_idx ON public.profiles USING btree (principal_id);
CREATE TRIGGER account_roles_assign_principal BEFORE INSERT OR UPDATE OF user_id ON accounts.account_roles FOR EACH ROW EXECUTE FUNCTION accounts.assign_principal_id();
CREATE TRIGGER creator_profiles_assign_principal BEFORE INSERT OR UPDATE OF user_id ON accounts.creator_profiles FOR EACH ROW EXECUTE FUNCTION accounts.assign_principal_id();
CREATE TRIGGER creator_profiles_normalize_inserted_terms BEFORE INSERT ON accounts.creator_profiles FOR EACH ROW EXECUTE FUNCTION migration.normalize_new_creator_terms_total();
CREATE TRIGGER creator_terms_audit_immutable BEFORE DELETE OR UPDATE ON accounts.creator_terms_audit FOR EACH ROW EXECUTE FUNCTION migration.reject_creator_terms_audit_mutation();
CREATE TRIGGER credential_migrations_assign_principal BEFORE INSERT OR UPDATE OF user_id ON accounts.credential_migrations FOR EACH ROW EXECUTE FUNCTION accounts.assign_principal_id();
CREATE TRIGGER discord_role_assignments_assign_principal BEFORE INSERT OR UPDATE OF user_id ON accounts.discord_role_assignments FOR EACH ROW EXECUTE FUNCTION accounts.assign_principal_id();
CREATE TRIGGER guard_referral_email_dispatch_terminal_state BEFORE UPDATE ON accounts.referral_email_dispatches FOR EACH ROW EXECUTE FUNCTION accounts.guard_referral_email_dispatch_terminal_state();
CREATE TRIGGER identity_links_assign_principal BEFORE INSERT OR UPDATE OF user_id ON accounts.identity_links FOR EACH ROW EXECUTE FUNCTION accounts.assign_principal_id();
CREATE TRIGGER login_aliases_assign_principal BEFORE INSERT OR UPDATE OF user_id ON accounts.login_aliases FOR EACH ROW EXECUTE FUNCTION accounts.assign_principal_id();
CREATE TRIGGER orphan_identity_reclaim_audit_immutable BEFORE DELETE OR UPDATE ON accounts.orphan_identity_reclaim_audit FOR EACH ROW EXECUTE FUNCTION accounts.reject_orphan_identity_reclaim_audit_mutation();
CREATE TRIGGER principals_revoke_sessions_on_delete BEFORE DELETE ON accounts.principals FOR EACH ROW EXECUTE FUNCTION accounts.revoke_inactive_principal_sessions();
CREATE TRIGGER principals_revoke_sessions_on_inactive BEFORE UPDATE OF status ON accounts.principals FOR EACH ROW EXECUTE FUNCTION accounts.revoke_inactive_principal_sessions();
CREATE TRIGGER set_discord_assignment_pending_since BEFORE INSERT OR UPDATE ON accounts.discord_role_assignments FOR EACH ROW EXECUTE FUNCTION accounts.set_discord_assignment_pending_since();
CREATE TRIGGER tourney_accounts_assign_principal BEFORE INSERT OR UPDATE OF user_id ON accounts.tourney_accounts FOR EACH ROW EXECUTE FUNCTION accounts.assign_principal_id();
CREATE CONSTRAINT TRIGGER assets_require_record AFTER INSERT OR UPDATE ON cms.assets DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((new.migration_status = 'verified'::text)) EXECUTE FUNCTION migration.require_asset_record();
CREATE TRIGGER cms_documents_mark_source_imported AFTER INSERT OR UPDATE OF content_hash ON cms.documents FOR EACH ROW EXECUTE FUNCTION migration.mark_cms_source_imported();
CREATE CONSTRAINT TRIGGER booking_slots_claim_integrity AFTER INSERT OR DELETE OR UPDATE ON commerce.booking_slots DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION migration.check_slot_claim_integrity_trigger();
CREATE TRIGGER commerce_booking_settings_skip_unchanged_projection BEFORE UPDATE ON commerce.booking_settings FOR EACH ROW EXECUTE FUNCTION migration.skip_unchanged_commerce_projection();
CREATE TRIGGER commerce_booking_slots_skip_unchanged_projection BEFORE UPDATE ON commerce.booking_slots FOR EACH ROW EXECUTE FUNCTION migration.skip_unchanged_commerce_projection();
CREATE TRIGGER commerce_bookings_record_booking_paid_event AFTER INSERT ON commerce.bookings FOR EACH ROW EXECUTE FUNCTION migration.record_booking_paid_event();
CREATE TRIGGER commerce_bookings_skip_unchanged_projection BEFORE UPDATE ON commerce.bookings FOR EACH ROW EXECUTE FUNCTION migration.skip_unchanged_commerce_projection();
CREATE TRIGGER commerce_coupon_redemptions_skip_unchanged_projection BEFORE UPDATE ON commerce.coupon_redemptions FOR EACH ROW EXECUTE FUNCTION migration.skip_unchanged_commerce_projection();
CREATE TRIGGER commerce_coupons_skip_unchanged_projection BEFORE UPDATE ON commerce.coupons FOR EACH ROW EXECUTE FUNCTION migration.skip_unchanged_commerce_projection();
CREATE TRIGGER commerce_payment_events_skip_unchanged_projection BEFORE UPDATE ON commerce.payment_events FOR EACH ROW EXECUTE FUNCTION migration.skip_unchanged_commerce_projection();
CREATE TRIGGER commerce_payment_proof_claims_skip_unchanged_projection BEFORE UPDATE ON commerce.payment_proof_claims FOR EACH ROW EXECUTE FUNCTION migration.skip_unchanged_commerce_projection();
CREATE TRIGGER commerce_payment_records_skip_unchanged_projection BEFORE UPDATE ON commerce.payment_records FOR EACH ROW EXECUTE FUNCTION migration.skip_unchanged_commerce_projection();
CREATE TRIGGER commerce_payment_start_claims_skip_unchanged_projection BEFORE UPDATE ON commerce.payment_start_claims FOR EACH ROW EXECUTE FUNCTION migration.skip_unchanged_commerce_projection();
CREATE TRIGGER commerce_payment_upgrade_locks_skip_unchanged_projection BEFORE UPDATE ON commerce.payment_upgrade_locks FOR EACH ROW EXECUTE FUNCTION migration.skip_unchanged_commerce_projection();
CREATE TRIGGER commerce_recovery_cases_skip_unchanged_projection BEFORE UPDATE ON commerce.recovery_cases FOR EACH ROW EXECUTE FUNCTION migration.skip_unchanged_commerce_projection();
CREATE TRIGGER commerce_slot_holds_skip_unchanged_projection BEFORE UPDATE ON commerce.slot_holds FOR EACH ROW EXECUTE FUNCTION migration.skip_unchanged_commerce_projection();
CREATE TRIGGER commerce_webhook_receipts_skip_unchanged_projection BEFORE UPDATE ON commerce.webhook_receipts FOR EACH ROW EXECUTE FUNCTION migration.skip_unchanged_commerce_projection();
CREATE TRIGGER preserve_refund_payment_binding BEFORE INSERT OR UPDATE ON commerce.refunds FOR EACH ROW EXECUTE FUNCTION commerce.preserve_refund_payment_binding();
CREATE TRIGGER preserve_terminal_email_dispatch BEFORE INSERT OR UPDATE ON commerce.email_dispatches FOR EACH ROW EXECUTE FUNCTION commerce.preserve_terminal_email_dispatch();
CREATE CONSTRAINT TRIGGER slot_claims_integrity AFTER INSERT OR DELETE OR UPDATE ON commerce.slot_claims DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION migration.check_slot_claim_integrity_trigger();
CREATE CONSTRAINT TRIGGER slot_holds_claim_integrity AFTER INSERT OR DELETE OR UPDATE ON commerce.slot_holds DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION migration.check_slot_claim_integrity_trigger();
CREATE TRIGGER slot_holds_require_payment_claim BEFORE INSERT OR UPDATE ON commerce.slot_holds FOR EACH ROW EXECUTE FUNCTION migration.require_payment_hold_claim();
CREATE TRIGGER entitlements_assign_principal BEFORE INSERT OR UPDATE OF user_id ON licensing.entitlements FOR EACH ROW EXECUTE FUNCTION accounts.assign_principal_id();
CREATE TRIGGER commerce_mirror_outbox_delete_guards BEFORE INSERT OR UPDATE OF deleted_ids ON migration.commerce_mirror_outbox FOR EACH ROW EXECUTE FUNCTION migration.populate_commerce_mirror_delete_guards();
CREATE TRIGGER guard_booking_confirmation_source BEFORE INSERT OR UPDATE OF payload ON migration.source_documents FOR EACH ROW EXECUTE FUNCTION commerce.guard_booking_confirmation_source();
CREATE TRIGGER source_documents_project_referral AFTER INSERT OR UPDATE OF payload, source_hash, tombstoned ON migration.source_documents FOR EACH ROW EXECUTE FUNCTION migration.project_referral_source_change();
CREATE TRIGGER source_documents_require_commerce_lock_for_payment_hold_delete BEFORE DELETE ON migration.source_documents FOR EACH ROW WHEN (migration.is_payment_hold_document(old.document_type, old.tombstoned, old.payload)) EXECUTE FUNCTION migration.require_commerce_lock_for_payment_hold_document();
CREATE TRIGGER source_documents_require_commerce_lock_for_payment_hold_insert BEFORE INSERT ON migration.source_documents FOR EACH ROW WHEN (migration.is_payment_hold_document(new.document_type, new.tombstoned, new.payload)) EXECUTE FUNCTION migration.require_commerce_lock_for_payment_hold_document();
CREATE TRIGGER source_documents_require_commerce_lock_for_payment_hold_update BEFORE UPDATE ON migration.source_documents FOR EACH ROW WHEN ((migration.is_payment_hold_document(old.document_type, old.tombstoned, old.payload) OR migration.is_payment_hold_document(new.document_type, new.tombstoned, new.payload))) EXECUTE FUNCTION migration.require_commerce_lock_for_payment_hold_document();
CREATE TRIGGER suppress_retired_sanity_outbox_insert BEFORE INSERT ON migration.commerce_mirror_outbox FOR EACH ROW EXECUTE FUNCTION migration.suppress_retired_sanity_outbox_insert();
CREATE TRIGGER suppress_retired_sanity_outbox_insert BEFORE INSERT ON migration.document_mutation_mirror_outbox FOR EACH ROW EXECUTE FUNCTION migration.suppress_retired_sanity_outbox_insert();
CREATE TRIGGER trg_sync_source_document_payload_revision BEFORE INSERT OR UPDATE ON migration.source_documents FOR EACH ROW EXECUTE FUNCTION migration.sync_source_document_payload_revision();
CREATE TRIGGER profiles_assign_principal BEFORE INSERT OR UPDATE OF user_id ON public.profiles FOR EACH ROW EXECUTE FUNCTION accounts.assign_principal_id();
ALTER TABLE ONLY accounts.account_roles
    ADD CONSTRAINT account_roles_granted_by_fkey FOREIGN KEY (granted_by) REFERENCES auth.users(id) ON DELETE SET NULL;
ALTER TABLE ONLY accounts.account_roles
    ADD CONSTRAINT account_roles_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES accounts.principals(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.account_roles
    ADD CONSTRAINT account_roles_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.creator_profiles
    ADD CONSTRAINT creator_profiles_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES accounts.principals(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.creator_profiles
    ADD CONSTRAINT creator_profiles_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.creator_terms_audit
    ADD CONSTRAINT creator_terms_audit_creator_user_id_fkey FOREIGN KEY (creator_user_id) REFERENCES accounts.creator_profiles(user_id);
ALTER TABLE ONLY accounts.credential_migrations
    ADD CONSTRAINT credential_migrations_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES accounts.principals(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.credential_migrations
    ADD CONSTRAINT credential_migrations_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.credential_operations
    ADD CONSTRAINT credential_operations_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES accounts.principals(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.credential_operations
    ADD CONSTRAINT credential_operations_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.discord_role_assignments
    ADD CONSTRAINT discord_role_assignments_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES accounts.principals(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.discord_role_assignments
    ADD CONSTRAINT discord_role_assignments_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.identity_links
    ADD CONSTRAINT identity_links_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES accounts.principals(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.identity_links
    ADD CONSTRAINT identity_links_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.login_aliases
    ADD CONSTRAINT login_aliases_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES accounts.principals(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.login_aliases
    ADD CONSTRAINT login_aliases_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.oauth_intents
    ADD CONSTRAINT oauth_intents_claimed_user_id_fkey FOREIGN KEY (claimed_user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.oauth_intents
    ADD CONSTRAINT oauth_intents_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES accounts.principals(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.oauth_intents
    ADD CONSTRAINT oauth_intents_reauth_grant_id_fkey FOREIGN KEY (reauth_grant_id) REFERENCES accounts.reauth_grants(id) ON DELETE SET NULL;
ALTER TABLE ONLY accounts.oauth_intents
    ADD CONSTRAINT oauth_intents_recovery_for_intent_id_fkey FOREIGN KEY (recovery_for_intent_id) REFERENCES accounts.oauth_intents(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.oauth_intents
    ADD CONSTRAINT oauth_intents_target_user_id_fkey FOREIGN KEY (target_user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.principal_auth_users
    ADD CONSTRAINT principal_auth_users_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES accounts.principals(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.principal_auth_users
    ADD CONSTRAINT principal_auth_users_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.principal_merge_audit
    ADD CONSTRAINT principal_merge_audit_initiated_by_user_id_fkey FOREIGN KEY (initiated_by_user_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE ONLY accounts.reauth_grants
    ADD CONSTRAINT reauth_grants_bound_intent_id_fkey FOREIGN KEY (bound_intent_id) REFERENCES accounts.oauth_intents(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.reauth_grants
    ADD CONSTRAINT reauth_grants_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES accounts.principals(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.reauth_grants
    ADD CONSTRAINT reauth_grants_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.referral_email_dispatch_actions
    ADD CONSTRAINT referral_email_dispatch_actions_dispatch_id_fkey FOREIGN KEY (dispatch_id) REFERENCES accounts.referral_email_dispatches(id) ON DELETE RESTRICT;
ALTER TABLE ONLY accounts.tourney_accounts
    ADD CONSTRAINT tourney_accounts_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES accounts.principals(id) ON DELETE CASCADE;
ALTER TABLE ONLY accounts.tourney_accounts
    ADD CONSTRAINT tourney_accounts_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY cms.document_assets
    ADD CONSTRAINT document_assets_asset_id_fkey FOREIGN KEY (asset_id) REFERENCES cms.assets(id) ON DELETE RESTRICT;
ALTER TABLE ONLY cms.document_assets
    ADD CONSTRAINT document_assets_document_id_fkey FOREIGN KEY (document_id) REFERENCES cms.documents(id) ON DELETE CASCADE;
ALTER TABLE ONLY commerce.booking_slots
    ADD CONSTRAINT booking_slots_booking_id_fkey FOREIGN KEY (booking_id) REFERENCES commerce.bookings(id) ON DELETE RESTRICT;
ALTER TABLE ONLY commerce.bookings
    ADD CONSTRAINT bookings_payment_record_fkey FOREIGN KEY (payment_record_id) REFERENCES commerce.payment_records(id) ON DELETE SET NULL;
ALTER TABLE ONLY commerce.bookings
    ADD CONSTRAINT bookings_referral_user_id_fkey FOREIGN KEY (referral_user_id) REFERENCES auth.users(id) ON DELETE SET NULL;
ALTER TABLE ONLY commerce.coupon_redemptions
    ADD CONSTRAINT coupon_redemptions_booking_id_fkey FOREIGN KEY (booking_id) REFERENCES commerce.bookings(id) ON DELETE SET NULL;
ALTER TABLE ONLY commerce.coupon_redemptions
    ADD CONSTRAINT coupon_redemptions_coupon_id_fkey FOREIGN KEY (coupon_id) REFERENCES commerce.coupons(id) ON DELETE RESTRICT;
ALTER TABLE ONLY commerce.coupon_redemptions
    ADD CONSTRAINT coupon_redemptions_payment_record_id_fkey FOREIGN KEY (payment_record_id) REFERENCES commerce.payment_records(id) ON DELETE SET NULL;
ALTER TABLE ONLY commerce.email_dispatches
    ADD CONSTRAINT email_dispatches_booking_id_fkey FOREIGN KEY (booking_id) REFERENCES commerce.bookings(id) ON DELETE CASCADE;
ALTER TABLE ONLY commerce.email_dispatches
    ADD CONSTRAINT email_dispatches_recovery_case_id_fkey FOREIGN KEY (recovery_case_id) REFERENCES commerce.recovery_cases(id) ON DELETE CASCADE;
ALTER TABLE ONLY commerce.payment_events
    ADD CONSTRAINT payment_events_payment_record_id_fkey FOREIGN KEY (payment_record_id) REFERENCES commerce.payment_records(id) ON DELETE CASCADE;
ALTER TABLE ONLY commerce.payment_proof_claims
    ADD CONSTRAINT payment_proof_claims_booking_id_fkey FOREIGN KEY (booking_id) REFERENCES commerce.bookings(id) ON DELETE SET NULL;
ALTER TABLE ONLY commerce.payment_proof_claims
    ADD CONSTRAINT payment_proof_claims_payment_record_id_fkey FOREIGN KEY (payment_record_id) REFERENCES commerce.payment_records(id) ON DELETE CASCADE;
ALTER TABLE ONLY commerce.payment_records
    ADD CONSTRAINT payment_records_booking_id_fkey FOREIGN KEY (booking_id) REFERENCES commerce.bookings(id) ON DELETE SET NULL;
ALTER TABLE ONLY commerce.payment_records
    ADD CONSTRAINT payment_records_canonical_payment_record_fkey FOREIGN KEY (canonical_payment_record_id) REFERENCES commerce.payment_records(id) ON DELETE SET NULL;
ALTER TABLE ONLY commerce.payment_records
    ADD CONSTRAINT payment_records_coupon_redemption_fkey FOREIGN KEY (coupon_redemption_id) REFERENCES commerce.coupon_redemptions(id) ON DELETE SET NULL;
ALTER TABLE ONLY commerce.payment_records
    ADD CONSTRAINT payment_records_slot_hold_id_fkey FOREIGN KEY (slot_hold_id) REFERENCES commerce.slot_holds(id) ON DELETE SET NULL;
ALTER TABLE ONLY commerce.payment_start_claims
    ADD CONSTRAINT payment_start_claims_payment_record_id_fkey FOREIGN KEY (payment_record_id) REFERENCES commerce.payment_records(id) ON DELETE CASCADE;
ALTER TABLE ONLY commerce.payment_upgrade_locks
    ADD CONSTRAINT payment_upgrade_locks_payment_record_id_fkey FOREIGN KEY (payment_record_id) REFERENCES commerce.payment_records(id) ON DELETE CASCADE;
ALTER TABLE ONLY commerce.reconcile_hold_cleanup_blocks
    ADD CONSTRAINT reconcile_hold_cleanup_blocks_run_id_fkey FOREIGN KEY (run_id) REFERENCES commerce.reconcile_cleanup_runs(run_id) ON DELETE CASCADE;
ALTER TABLE ONLY commerce.recovery_cases
    ADD CONSTRAINT recovery_cases_booking_id_fkey FOREIGN KEY (booking_id) REFERENCES commerce.bookings(id) ON DELETE SET NULL;
ALTER TABLE ONLY commerce.recovery_cases
    ADD CONSTRAINT recovery_cases_payment_record_id_fkey FOREIGN KEY (payment_record_id) REFERENCES commerce.payment_records(id) ON DELETE SET NULL;
ALTER TABLE ONLY commerce.referral_ledger
    ADD CONSTRAINT referral_ledger_booking_id_fkey FOREIGN KEY (booking_id) REFERENCES commerce.bookings(id) ON DELETE SET NULL;
ALTER TABLE ONLY commerce.referral_ledger
    ADD CONSTRAINT referral_ledger_creator_user_id_fkey FOREIGN KEY (creator_user_id) REFERENCES auth.users(id) ON DELETE SET NULL;
ALTER TABLE ONLY commerce.referral_ledger
    ADD CONSTRAINT referral_ledger_payment_record_id_fkey FOREIGN KEY (payment_record_id) REFERENCES commerce.payment_records(id) ON DELETE SET NULL;
ALTER TABLE ONLY commerce.refunds
    ADD CONSTRAINT refunds_booking_id_fkey FOREIGN KEY (booking_id) REFERENCES commerce.bookings(id) ON DELETE SET NULL;
ALTER TABLE ONLY commerce.refunds
    ADD CONSTRAINT refunds_payment_record_id_fkey FOREIGN KEY (payment_record_id) REFERENCES commerce.payment_records(id) ON DELETE CASCADE;
ALTER TABLE ONLY commerce.slot_claims
    ADD CONSTRAINT slot_claims_booking_id_fkey FOREIGN KEY (booking_id) REFERENCES commerce.bookings(id) ON DELETE RESTRICT;
ALTER TABLE ONLY commerce.slot_claims
    ADD CONSTRAINT slot_claims_hold_id_fkey FOREIGN KEY (hold_id) REFERENCES commerce.slot_holds(id) ON DELETE RESTRICT;
ALTER TABLE ONLY commerce.slot_holds
    ADD CONSTRAINT slot_holds_payment_record_fkey FOREIGN KEY (payment_record_id) REFERENCES commerce.payment_records(id) ON DELETE SET NULL;
ALTER TABLE ONLY commerce.webhook_receipts
    ADD CONSTRAINT webhook_receipts_payment_record_id_fkey FOREIGN KEY (payment_record_id) REFERENCES commerce.payment_records(id) ON DELETE SET NULL;
ALTER TABLE ONLY licensing.activation_events
    ADD CONSTRAINT activation_events_activation_id_fkey FOREIGN KEY (activation_id) REFERENCES licensing.device_activations(id) ON DELETE SET NULL;
ALTER TABLE ONLY licensing.activation_events
    ADD CONSTRAINT activation_events_actor_user_id_fkey FOREIGN KEY (actor_user_id) REFERENCES auth.users(id) ON DELETE SET NULL;
ALTER TABLE ONLY licensing.activation_events
    ADD CONSTRAINT activation_events_entitlement_id_fkey FOREIGN KEY (entitlement_id) REFERENCES licensing.entitlements(id) ON DELETE CASCADE;
ALTER TABLE ONLY licensing.device_activations
    ADD CONSTRAINT device_activations_entitlement_id_fkey FOREIGN KEY (entitlement_id) REFERENCES licensing.entitlements(id) ON DELETE CASCADE;
ALTER TABLE ONLY licensing.device_activations
    ADD CONSTRAINT device_activations_revoked_by_fkey FOREIGN KEY (revoked_by) REFERENCES auth.users(id) ON DELETE SET NULL;
ALTER TABLE ONLY licensing.entitlements
    ADD CONSTRAINT entitlements_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES accounts.principals(id) ON DELETE SET NULL;
ALTER TABLE ONLY licensing.entitlements
    ADD CONSTRAINT entitlements_product_id_fkey FOREIGN KEY (product_id) REFERENCES licensing.products(id) ON DELETE RESTRICT;
ALTER TABLE ONLY licensing.entitlements
    ADD CONSTRAINT entitlements_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL;
ALTER TABLE ONLY migration.commerce_mirror_outbox
    ADD CONSTRAINT commerce_mirror_outbox_command_id_fkey FOREIGN KEY (command_id) REFERENCES migration.commerce_commands(command_id) ON DELETE RESTRICT;
ALTER TABLE ONLY migration.document_mutation_mirror_actions
    ADD CONSTRAINT document_mutation_mirror_actions_event_key_fkey FOREIGN KEY (event_key) REFERENCES migration.document_mutation_mirror_outbox(event_key) ON DELETE RESTRICT;
ALTER TABLE ONLY migration.drift_findings
    ADD CONSTRAINT drift_findings_sync_run_id_fkey FOREIGN KEY (sync_run_id) REFERENCES migration.sync_runs(id) ON DELETE CASCADE;
ALTER TABLE ONLY migration.sync_cursors
    ADD CONSTRAINT sync_cursors_last_successful_run_id_fkey FOREIGN KEY (last_successful_run_id) REFERENCES migration.sync_runs(id) ON DELETE SET NULL;
ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES accounts.principals(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE accounts.account_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.creator_fallback_authorities ENABLE ROW LEVEL SECURITY;
CREATE POLICY creator_fallback_authorities_deny_browser ON accounts.creator_fallback_authorities TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE accounts.creator_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.creator_terms_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.credential_migrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.credential_operations ENABLE ROW LEVEL SECURITY;
CREATE POLICY credential_operations_deny_browser ON accounts.credential_operations AS RESTRICTIVE TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON accounts.account_roles TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON accounts.creator_profiles TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON accounts.credential_migrations TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON accounts.identity_links TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON accounts.login_aliases TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON accounts.tourney_accounts TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE accounts.discord_role_assignments ENABLE ROW LEVEL SECURITY;
CREATE POLICY discord_role_assignments_service_role_only ON accounts.discord_role_assignments TO service_role USING (true) WITH CHECK (true);
ALTER TABLE accounts.identity_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.login_aliases ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.oauth_intents ENABLE ROW LEVEL SECURITY;
CREATE POLICY oauth_intents_service_role_only ON accounts.oauth_intents TO service_role USING (true) WITH CHECK (true);
ALTER TABLE accounts.orphan_identity_reclaim_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.principal_auth_users ENABLE ROW LEVEL SECURITY;
CREATE POLICY principal_auth_users_deny_browser ON accounts.principal_auth_users AS RESTRICTIVE TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE accounts.principal_merge_audit ENABLE ROW LEVEL SECURITY;
CREATE POLICY principal_merge_audit_deny_browser ON accounts.principal_merge_audit AS RESTRICTIVE TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE accounts.principals ENABLE ROW LEVEL SECURITY;
CREATE POLICY principals_deny_browser ON accounts.principals AS RESTRICTIVE TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE accounts.reauth_grants ENABLE ROW LEVEL SECURITY;
CREATE POLICY reauth_grants_deny_browser ON accounts.reauth_grants AS RESTRICTIVE TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE accounts.referral_email_dispatch_actions ENABLE ROW LEVEL SECURITY;
CREATE POLICY referral_email_dispatch_actions_deny_browser ON accounts.referral_email_dispatch_actions TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE accounts.referral_email_dispatches ENABLE ROW LEVEL SECURITY;
CREATE POLICY referral_email_dispatches_deny_browser ON accounts.referral_email_dispatches TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE accounts.tourney_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE cms.assets ENABLE ROW LEVEL SECURITY;
CREATE POLICY deny_browser_access ON cms.assets TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON cms.document_assets TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON cms.documents TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE cms.document_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE cms.document_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE cms.documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE cms.uploads ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.booking_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.booking_slots ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.bookings ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.coupon_redemptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.coupons ENABLE ROW LEVEL SECURITY;
CREATE POLICY deny_browser_access ON commerce.booking_settings TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON commerce.booking_slots TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON commerce.bookings TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON commerce.coupon_redemptions TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON commerce.coupons TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON commerce.email_dispatches TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON commerce.payment_events TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON commerce.payment_proof_claims TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON commerce.payment_records TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON commerce.payment_start_claims TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON commerce.payment_upgrade_locks TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON commerce.rate_limit_buckets TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON commerce.recovery_cases TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON commerce.referral_ledger TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON commerce.refunds TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON commerce.slot_claims TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON commerce.slot_holds TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON commerce.webhook_receipts TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE commerce.email_dispatches ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.payment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.payment_proof_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.payment_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.payment_start_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.payment_upgrade_locks ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.rate_limit_buckets ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.recovery_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.referral_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.slot_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.slot_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.webhook_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE licensing.activation_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY deny_browser_access ON licensing.activation_events TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON licensing.device_activations TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON licensing.entitlements TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON licensing.products TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE licensing.device_activations ENABLE ROW LEVEL SECURITY;
ALTER TABLE licensing.entitlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE licensing.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE migration.cms_publish_commands ENABLE ROW LEVEL SECURITY;
CREATE POLICY cms_publish_commands_deny_browser ON migration.cms_publish_commands TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE migration.commerce_commands ENABLE ROW LEVEL SECURITY;
CREATE POLICY commerce_commands_deny_browser ON migration.commerce_commands TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE migration.commerce_control ENABLE ROW LEVEL SECURITY;
CREATE POLICY commerce_control_deny_browser ON migration.commerce_control TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE migration.commerce_control_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY commerce_control_events_deny_browser ON migration.commerce_control_events TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE migration.commerce_mirror_actions ENABLE ROW LEVEL SECURITY;
CREATE POLICY commerce_mirror_actions_deny_browser ON migration.commerce_mirror_actions TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE migration.commerce_mirror_checkpoints ENABLE ROW LEVEL SECURITY;
CREATE POLICY commerce_mirror_checkpoints_deny_browser ON migration.commerce_mirror_checkpoints TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE migration.commerce_mirror_outbox ENABLE ROW LEVEL SECURITY;
CREATE POLICY commerce_mirror_outbox_deny_browser ON migration.commerce_mirror_outbox TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE migration.commerce_mirror_state ENABLE ROW LEVEL SECURITY;
CREATE POLICY commerce_mirror_state_deny_browser ON migration.commerce_mirror_state TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE migration.commerce_request_metrics ENABLE ROW LEVEL SECURITY;
CREATE POLICY commerce_request_metrics_deny_browser ON migration.commerce_request_metrics TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE migration.dead_letters ENABLE ROW LEVEL SECURITY;
CREATE POLICY deny_browser_access ON migration.dead_letters TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON migration.drift_findings TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON migration.shadow_events TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON migration.source_documents TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON migration.sync_cursors TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON migration.sync_runs TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON migration.tourney_pre_cutover_snapshots TO anon, authenticated USING (false) WITH CHECK (false);
CREATE POLICY deny_browser_access ON migration.tourney_sync_runs TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE migration.document_mutation_mirror_actions ENABLE ROW LEVEL SECURITY;
CREATE POLICY document_mutation_mirror_actions_deny_browser ON migration.document_mutation_mirror_actions TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE migration.document_mutation_mirror_outbox ENABLE ROW LEVEL SECURITY;
CREATE POLICY document_mutation_mirror_outbox_deny_browser ON migration.document_mutation_mirror_outbox TO anon, authenticated USING (false) WITH CHECK (false);
ALTER TABLE migration.drift_findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE migration.sanity_outbox_retirement ENABLE ROW LEVEL SECURITY;
ALTER TABLE migration.shadow_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE migration.source_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE migration.sync_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE migration.sync_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE migration.tourney_import_preflights ENABLE ROW LEVEL SECURITY;
ALTER TABLE migration.tourney_import_quarantine ENABLE ROW LEVEL SECURITY;
ALTER TABLE migration.tourney_pre_cutover_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE migration.tourney_sync_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ops.booking_paid_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE ops.contact_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY profiles_select_own ON public.profiles FOR SELECT TO authenticated USING ((( SELECT auth.uid() AS uid) = user_id));
CREATE POLICY profiles_update_own ON public.profiles FOR UPDATE TO authenticated USING ((( SELECT auth.uid() AS uid) = user_id)) WITH CHECK ((( SELECT auth.uid() AS uid) = user_id));
GRANT USAGE ON SCHEMA accounts TO service_role;
GRANT USAGE ON SCHEMA cms TO service_role;
GRANT USAGE ON SCHEMA commerce TO service_role;
GRANT USAGE ON SCHEMA licensing TO service_role;
GRANT USAGE ON SCHEMA migration TO service_role;
GRANT USAGE ON SCHEMA ops TO service_role;
GRANT USAGE ON SCHEMA public TO service_role;
REVOKE ALL ON FUNCTION accounts.assign_principal_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.ensure_principal_for_user(p_user_id uuid, p_source text) FROM PUBLIC;
GRANT ALL ON FUNCTION accounts.ensure_principal_for_user(p_user_id uuid, p_source text) TO service_role;
REVOKE ALL ON FUNCTION accounts.guard_referral_email_dispatch_terminal_state() FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.principal_account_json(p_principal_id uuid, p_login_user_id uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.principal_domain(p_principal_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION accounts.principal_domain(p_principal_id uuid) TO service_role;
REVOKE ALL ON FUNCTION accounts.real_verified_email(p_principal_id uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.referral_email_dispatch_source_error(p_referral_id text, p_dispatch_kind text, p_recipient_hash text, p_token_hash text, p_expires_at timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.reject_orphan_identity_reclaim_audit_mutation() FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.require_active_principal_for_user(p_user_id uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.revoke_inactive_principal_sessions() FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.set_discord_assignment_pending_since() FROM PUBLIC;
REVOKE ALL ON FUNCTION commerce.booking_confirmation_is_inactive(p_booking_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION commerce.booking_confirmation_is_inactive(p_booking_id uuid) TO service_role;
REVOKE ALL ON FUNCTION commerce.dodo_cleanup_allowed(p_payload jsonb, p_now timestamp with time zone, p_dodo_enabled boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION commerce.dodo_cleanup_allowed(p_payload jsonb, p_now timestamp with time zone, p_dodo_enabled boolean) TO service_role;
REVOKE ALL ON FUNCTION commerce.exhausted_cleanup_watch_active(p_status text, p_payload jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION commerce.exhausted_cleanup_watch_active(p_status text, p_payload jsonb) TO service_role;
REVOKE ALL ON FUNCTION commerce.exhausted_late_capture_watch_needs_resume(payload jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION commerce.exhausted_late_capture_watch_needs_resume(payload jsonb) TO service_role;
REVOKE ALL ON FUNCTION commerce.exhausted_live_dodo_state_needs_resume(p_status text, p_payload jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION commerce.exhausted_live_dodo_state_needs_resume(p_status text, p_payload jsonb) TO service_role;
REVOKE ALL ON FUNCTION commerce.exhausted_pending_cleanup_needs_resume(p_status text, p_payload jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION commerce.exhausted_pending_cleanup_needs_resume(p_status text, p_payload jsonb) TO service_role;
REVOKE ALL ON FUNCTION commerce.exhausted_resume_is_due(p_payload jsonb, p_next_recovery_at timestamp with time zone, p_now timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION commerce.exhausted_resume_is_due(p_payload jsonb, p_next_recovery_at timestamp with time zone, p_now timestamp with time zone) TO service_role;
REVOKE ALL ON FUNCTION commerce.expire_timed_out_reconcile_runs(p_now timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION commerce.expire_timed_out_reconcile_runs(p_now timestamp with time zone) TO service_role;
REVOKE ALL ON FUNCTION commerce.guard_booking_confirmation_source() FROM PUBLIC;
REVOKE ALL ON FUNCTION commerce.has_active_late_capture_watch(p_payload jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION commerce.has_active_late_capture_watch(p_payload jsonb) TO service_role;
REVOKE ALL ON FUNCTION commerce.has_explicit_owner_review(p_status text, p_payload jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION commerce.has_explicit_owner_review(p_status text, p_payload jsonb) TO service_role;
REVOKE ALL ON FUNCTION commerce.has_preserved_owner_review(p_status text, p_payload jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION commerce.has_preserved_owner_review(p_status text, p_payload jsonb) TO service_role;
REVOKE ALL ON FUNCTION commerce.has_verified_reversal(p_payload jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION commerce.has_verified_reversal(p_payload jsonb) TO service_role;
REVOKE ALL ON FUNCTION commerce.is_cleanup_pending(p_status text, p_resource_release_pending boolean, p_payload jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION commerce.is_cleanup_pending(p_status text, p_resource_release_pending boolean, p_payload jsonb) TO service_role;
REVOKE ALL ON FUNCTION commerce.is_pending_or_partial_dodo_state(p_state text) FROM PUBLIC;
GRANT ALL ON FUNCTION commerce.is_pending_or_partial_dodo_state(p_state text) TO service_role;
REVOKE ALL ON FUNCTION commerce.normalize_booking_confirmation_source(p_previous jsonb, p_document jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION commerce.normalize_booking_confirmation_source(p_previous jsonb, p_document jsonb) TO service_role;
REVOKE ALL ON FUNCTION commerce.payment_protects_expired_hold(p_status text, p_payload jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION commerce.payment_protects_expired_hold(p_status text, p_payload jsonb) TO service_role;
REVOKE ALL ON FUNCTION commerce.preserve_refund_payment_binding() FROM PUBLIC;
REVOKE ALL ON FUNCTION commerce.preserve_terminal_email_dispatch() FROM PUBLIC;
REVOKE ALL ON FUNCTION commerce.safe_payload_timestamptz(p_payload jsonb, p_key text) FROM PUBLIC;
GRANT ALL ON FUNCTION commerce.safe_payload_timestamptz(p_payload jsonb, p_key text) TO service_role;
REVOKE ALL ON FUNCTION licensing.roo_activate_device_without_principal_check(p_user_id uuid, p_entitlement_id uuid, p_device_fingerprint_hmac text, p_request_id text, p_device_label text, p_app_version text) FROM PUBLIC;
REVOKE ALL ON FUNCTION licensing.roo_claim_entitlement_without_principal_check(p_user_id uuid, p_verified_email text, p_purchase_reference text) FROM PUBLIC;
REVOKE ALL ON FUNCTION licensing.roo_entitlement_status_without_principal_check(p_user_id uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION licensing.roo_revoke_device_without_principal_check(p_entitlement_id uuid, p_request_id text, p_reason text, p_actor_user_id uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.apply_cms_commerce_mutation(p_command_id text, p_mutation jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.assert_commerce_start_fence(p_generation integer) FROM PUBLIC;
GRANT ALL ON FUNCTION migration.assert_commerce_start_fence(p_generation integer) TO service_role;
REVOKE ALL ON FUNCTION migration.assert_commerce_write_fence(p_generation integer) FROM PUBLIC;
GRANT ALL ON FUNCTION migration.assert_commerce_write_fence(p_generation integer) TO service_role;
REVOKE ALL ON FUNCTION migration.assert_referral_coupon_namespace(p_mutations jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.assert_slot_claim_integrity(p_start_time timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.block_legacy_discord_reauth(p_apply boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.booking_currency(p_payload jsonb, p_legacy_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION migration.booking_currency(p_payload jsonb, p_legacy_id text) TO service_role;
REVOKE ALL ON FUNCTION migration.booking_paid_event_fields(p_payload jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.booking_paid_event_id(p_payment_record_ref text) FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.canonical_business_document(p_payload jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION migration.canonical_business_document(p_payload jsonb) TO service_role;
REVOKE ALL ON FUNCTION migration.check_slot_claim_integrity_trigger() FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.cleanup_commerce_document_ids(p_document_ids text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION migration.cleanup_commerce_document_ids(p_document_ids text[]) TO service_role;
REVOKE ALL ON FUNCTION migration.cms_nested_refs(p_document jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.cms_package_namespace(p_title text) FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.cms_upload_json(p_upload cms.uploads) FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.cms_usable_price(p_price text) FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.commerce_command_hash(p_operation text, p_payload jsonb, p_generation integer) FROM PUBLIC;
GRANT ALL ON FUNCTION migration.commerce_command_hash(p_operation text, p_payload jsonb, p_generation integer) TO service_role;
REVOKE ALL ON FUNCTION migration.commerce_document_start_times(p_document_ids text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.commerce_reconcilable_document_types() FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.commerce_shadow_document_types() FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.finalize_inactive_noop_discord_assignments(p_apply boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.money_subunits(p_value text, p_currency text) FROM PUBLIC;
GRANT ALL ON FUNCTION migration.money_subunits(p_value text, p_currency text) TO service_role;
REVOKE ALL ON FUNCTION migration.normalize_new_creator_terms_total() FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.payment_currency(p_payload jsonb, p_currency jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION migration.payment_currency(p_payload jsonb, p_currency jsonb) TO service_role;
REVOKE ALL ON FUNCTION migration.populate_commerce_mirror_delete_guards() FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.project_commerce_document_ids(p_document_ids text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.project_commerce_document_ids_unserialized(p_document_ids text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.project_commerce_recovery_fields(p_document_ids text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION migration.project_commerce_recovery_fields(p_document_ids text[]) TO service_role;
REVOKE ALL ON FUNCTION migration.reconcile_slot_claims_for_times(p_start_times timestamp with time zone[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.record_booking_paid_event() FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.referral_accounting_patch(p_payload jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.reject_creator_terms_audit_mutation() FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.release_credential_mirror_wait(p_operation_key text) FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.require_asset_record() FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.require_commerce_lock_for_payment_hold_document() FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.require_payment_hold_claim() FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.resolve_currency(p_values jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION migration.resolve_currency(p_values jsonb) TO service_role;
REVOKE ALL ON FUNCTION migration.roo_apply_commerce_document_mutations_unbounded(p_command_id text, p_mutations jsonb, p_cutover_generation integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.skip_unchanged_commerce_projection() FROM PUBLIC;
GRANT ALL ON FUNCTION migration.skip_unchanged_commerce_projection() TO service_role;
REVOKE ALL ON FUNCTION migration.suppress_retired_sanity_outbox_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION migration.sync_source_document_payload_revision() FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.referral_email_failure_rows() FROM PUBLIC;
GRANT ALL ON FUNCTION ops.referral_email_failure_rows() TO service_role;
REVOKE ALL ON FUNCTION public.roo_account_by_user_id(p_user_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_account_by_user_id(p_user_id uuid) TO service_role;
REVOKE ALL ON FUNCTION public.roo_ack_booking_paid_events(p_event_ids text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_ack_booking_paid_events(p_event_ids text[]) TO service_role;
REVOKE ALL ON FUNCTION public.roo_activate_device(p_user_id uuid, p_entitlement_id uuid, p_device_fingerprint_hmac text, p_request_id text, p_device_label text, p_app_version text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_activate_device(p_user_id uuid, p_entitlement_id uuid, p_device_fingerprint_hmac text, p_request_id text, p_device_label text, p_app_version text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_admin_creator_terms_history(p_creator_id uuid, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_admin_creator_terms_history(p_creator_id uuid, p_limit integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_admin_list_creator_terms(p_search text, p_limit integer, p_offset integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_admin_list_creator_terms(p_search text, p_limit integer, p_offset integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_admin_update_creator_terms(p_command_id text, p_creator_id uuid, p_expected_version bigint, p_total_basis_points integer, p_commission_basis_points integer, p_discount_basis_points integer, p_bypass_referral_requirement boolean, p_reason text, p_cutover_generation integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_admin_update_creator_terms(p_command_id text, p_creator_id uuid, p_expected_version bigint, p_total_basis_points integer, p_commission_basis_points integer, p_discount_basis_points integer, p_bypass_referral_requirement boolean, p_reason text, p_cutover_generation integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_advance_commerce_generation(p_expected_generation integer, p_primary_backend text, p_starts_paused boolean, p_reason text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_advance_commerce_generation(p_expected_generation integer, p_primary_backend text, p_starts_paused boolean, p_reason text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_apply_cms_publish_command(p_command_id text, p_request_hash text, p_actor text, p_mutations jsonb, p_assets jsonb, p_asset_links jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_apply_cms_publish_command(p_command_id text, p_request_hash text, p_actor text, p_mutations jsonb, p_assets jsonb, p_asset_links jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_apply_commerce_document_mutations(p_command_id text, p_mutations jsonb, p_cutover_generation integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_apply_commerce_document_mutations(p_command_id text, p_mutations jsonb, p_cutover_generation integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_apply_credential_source_operation(p_operation_key text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_apply_credential_source_operation(p_operation_key text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_apply_credential_source_operation_v2(p_operation_key text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_apply_credential_source_operation_v2(p_operation_key text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_apply_document_mutations(p_mutations jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_apply_document_mutations(p_mutations jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_apply_referral_registration_mutations(p_mutations jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_apply_referral_registration_mutations(p_mutations jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_asset_manifest() FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_asset_manifest() TO service_role;
REVOKE ALL ON FUNCTION public.roo_asset_manifest_for_refs(p_asset_ids text[], p_source_urls text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_asset_manifest_for_refs(p_asset_ids text[], p_source_urls text[]) TO service_role;
REVOKE ALL ON FUNCTION public.roo_begin_reconcile_record_inspection(p_run_id uuid, p_payment_record_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_begin_reconcile_record_inspection(p_run_id uuid, p_payment_record_id text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_bootstrap_native_account(p_user_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_bootstrap_native_account(p_user_id uuid) TO service_role;
REVOKE ALL ON FUNCTION public.roo_claim_booking_email_dispatch(p_booking_legacy_id text, p_dispatch_kind text, p_recipient_type text, p_lease_id text, p_lease_seconds integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_claim_booking_email_dispatch(p_booking_legacy_id text, p_dispatch_kind text, p_recipient_type text, p_lease_id text, p_lease_seconds integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_claim_booking_paid_events(p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_claim_booking_paid_events(p_limit integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_claim_contact_retries(p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_claim_contact_retries(p_limit integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_claim_document_mutation_mirror_events(p_lease_id uuid, p_limit integer, p_lease_seconds integer, p_preferred_document_ids text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_claim_document_mutation_mirror_events(p_lease_id uuid, p_limit integer, p_lease_seconds integer, p_preferred_document_ids text[]) TO service_role;
REVOKE ALL ON FUNCTION public.roo_claim_entitlement(p_user_id uuid, p_verified_email text, p_purchase_reference text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_claim_entitlement(p_user_id uuid, p_verified_email text, p_purchase_reference text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_claim_referral_email_dispatch(p_idempotency_key text, p_lease_id uuid, p_lease_seconds integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_claim_referral_email_dispatch(p_idempotency_key text, p_lease_id uuid, p_lease_seconds integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_claim_referral_email_dispatches(p_lease_id uuid, p_limit integer, p_lease_seconds integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_claim_referral_email_dispatches(p_lease_id uuid, p_limit integer, p_lease_seconds integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_cleanup_commerce_metrics(p_before timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_cleanup_commerce_metrics(p_before timestamp with time zone) TO service_role;
REVOKE ALL ON FUNCTION public.roo_cleanup_commerce_rate_limits(p_now timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_cleanup_commerce_rate_limits(p_now timestamp with time zone) TO service_role;
REVOKE ALL ON FUNCTION public.roo_cleanup_expired_supabase_holds(p_cutover_generation integer, p_limit integer, p_include_payment_holds boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_cleanup_expired_supabase_holds(p_cutover_generation integer, p_limit integer, p_include_payment_holds boolean) TO service_role;
REVOKE ALL ON FUNCTION public.roo_cleanup_operational_shadow() FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_cleanup_operational_shadow() TO service_role;
REVOKE ALL ON FUNCTION public.roo_clear_reconcile_cleanup_block(p_run_id uuid, p_payment_record_id text, p_conclusive_provider_evidence boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_clear_reconcile_cleanup_block(p_run_id uuid, p_payment_record_id text, p_conclusive_provider_evidence boolean) TO service_role;
REVOKE ALL ON FUNCTION public.roo_cms_document_revision(p_revision_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_cms_document_revision(p_revision_id uuid) TO service_role;
REVOKE ALL ON FUNCTION public.roo_cms_document_revisions(p_document_id text, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_cms_document_revisions(p_document_id text, p_limit integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_cms_image_size_records(p_after text, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_cms_image_size_records(p_after text, p_limit integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_cms_publish_command_result(p_command_id text, p_request_hash text, p_actor text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_cms_publish_command_result(p_command_id text, p_request_hash text, p_actor text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_commerce_canonical_manifest() FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_commerce_canonical_manifest() TO service_role;
REVOKE ALL ON FUNCTION public.roo_commerce_canonical_manifest_for_types(p_document_types text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_commerce_canonical_manifest_for_types(p_document_types text[]) TO service_role;
REVOKE ALL ON FUNCTION public.roo_commerce_control() FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_commerce_control() TO service_role;
REVOKE ALL ON FUNCTION public.roo_commerce_derived_count(p_kind text, p_value text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_commerce_derived_count(p_kind text, p_value text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_commerce_typed_gap_summary() FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_commerce_typed_gap_summary() TO service_role;
REVOKE ALL ON FUNCTION public.roo_complete_booking_email_dispatch(p_idempotency_key text, p_lease_id text, p_success boolean, p_provider_message_id text, p_error_code text, p_sent_at timestamp with time zone, p_next_attempt_at timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_complete_booking_email_dispatch(p_idempotency_key text, p_lease_id text, p_success boolean, p_provider_message_id text, p_error_code text, p_sent_at timestamp with time zone, p_next_attempt_at timestamp with time zone) TO service_role;
REVOKE ALL ON FUNCTION public.roo_complete_cms_upload(p_upload_id uuid, p_result jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_complete_cms_upload(p_upload_id uuid, p_result jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_complete_contact_message(p_id uuid, p_sent boolean, p_provider_message_id text, p_error_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_complete_contact_message(p_id uuid, p_sent boolean, p_provider_message_id text, p_error_code text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_complete_credential_migration(p_user_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_complete_credential_migration(p_user_id uuid) TO service_role;
REVOKE ALL ON FUNCTION public.roo_complete_credential_operation(p_operation_key text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_complete_credential_operation(p_operation_key text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_complete_credential_operation_v2(p_operation_key text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_complete_credential_operation_v2(p_operation_key text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_complete_discord_role_assignment(p_user_id uuid, p_generation bigint, p_applied_role text, p_status text, p_error text, p_joined boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_complete_discord_role_assignment(p_user_id uuid, p_generation bigint, p_applied_role text, p_status text, p_error text, p_joined boolean) TO service_role;
REVOKE ALL ON FUNCTION public.roo_complete_document_mutation_mirror_event(p_event_key uuid, p_lease_id uuid, p_success boolean, p_error_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_complete_document_mutation_mirror_event(p_event_key uuid, p_lease_id uuid, p_success boolean, p_error_code text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_complete_incremental_commerce_sync(p_stream_name text, p_lease_id text, p_run_id uuid, p_cursor_value text, p_source_updated_at timestamp with time zone, p_counters jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_complete_incremental_commerce_sync(p_stream_name text, p_lease_id text, p_run_id uuid, p_cursor_value text, p_source_updated_at timestamp with time zone, p_counters jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_complete_reconcile_cleanup_run(p_run_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_complete_reconcile_cleanup_run(p_run_id uuid) TO service_role;
REVOKE ALL ON FUNCTION public.roo_complete_referral_email_dispatch(p_idempotency_key text, p_lease_id uuid, p_success boolean, p_provider_message_id text, p_error_code text, p_retry_delay_seconds integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_complete_referral_email_dispatch(p_idempotency_key text, p_lease_id uuid, p_success boolean, p_provider_message_id text, p_error_code text, p_retry_delay_seconds integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_consume_quote_rate_limit_and_get_pricing(p_bucket_key_hmac text, p_window_started_at timestamp with time zone, p_reset_at timestamp with time zone, p_max integer, p_package_titles text[], p_referral_id text, p_referral_code text, p_coupon_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_consume_quote_rate_limit_and_get_pricing(p_bucket_key_hmac text, p_window_started_at timestamp with time zone, p_reset_at timestamp with time zone, p_max integer, p_package_titles text[], p_referral_id text, p_referral_code text, p_coupon_code text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_consume_rate_limit(p_bucket_key_hmac text, p_window_started_at timestamp with time zone, p_reset_at timestamp with time zone, p_max integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_consume_rate_limit(p_bucket_key_hmac text, p_window_started_at timestamp with time zone, p_reset_at timestamp with time zone, p_max integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_consume_reauth_grant(p_token_hash text, p_user_id uuid, p_purpose text, p_provider text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_consume_reauth_grant(p_token_hash text, p_user_id uuid, p_purpose text, p_provider text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_create_cms_upload(p_upload jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_create_cms_upload(p_upload jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_create_oauth_intent(p_intent jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_create_oauth_intent(p_intent jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_create_reauth_grant(p_user_id uuid, p_token_hash text, p_purpose text, p_provider text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_create_reauth_grant(p_user_id uuid, p_token_hash text, p_purpose text, p_provider text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_creator_registration_conflicts(p_email text, p_referral_code text, p_user_id uuid, p_legacy_sanity_ids text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_creator_registration_conflicts(p_email text, p_referral_code text, p_user_id uuid, p_legacy_sanity_ids text[]) TO service_role;
REVOKE ALL ON FUNCTION public.roo_document_mutation_mirror_backlog() FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_document_mutation_mirror_backlog() TO service_role;
REVOKE ALL ON FUNCTION public.roo_document_mutation_mirror_status_for_ids(p_document_ids text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_document_mutation_mirror_status_for_ids(p_document_ids text[]) TO service_role;
REVOKE ALL ON FUNCTION public.roo_enqueue_referral_email_mutation(p_mutations jsonb, p_referral_id text, p_dispatch_kind text, p_recipient_email text, p_recipient_hash text, p_token_hash text, p_delivery_payload jsonb, p_expires_at timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_enqueue_referral_email_mutation(p_mutations jsonb, p_referral_id text, p_dispatch_kind text, p_recipient_email text, p_recipient_hash text, p_token_hash text, p_delivery_payload jsonb, p_expires_at timestamp with time zone) TO service_role;
REVOKE ALL ON FUNCTION public.roo_entitlement_status(p_user_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_entitlement_status(p_user_id uuid) TO service_role;
REVOKE ALL ON FUNCTION public.roo_expired_cms_uploads(p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_expired_cms_uploads(p_limit integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_fail_oauth_intent(p_intent_id uuid, p_token_hash text, p_failure_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_fail_oauth_intent(p_intent_id uuid, p_token_hash text, p_failure_code text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_fail_reconcile_cleanup_run(p_run_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_fail_reconcile_cleanup_run(p_run_id uuid) TO service_role;
REVOKE ALL ON FUNCTION public.roo_fetch_commerce_availability() FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_fetch_commerce_availability() TO service_role;
REVOKE ALL ON FUNCTION public.roo_fetch_owner_review_dodo_documents(p_run_id uuid, p_now timestamp with time zone, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_fetch_owner_review_dodo_documents(p_run_id uuid, p_now timestamp with time zone, p_limit integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_fetch_public_content_documents(p_document_types text[], p_ids text[], p_filters jsonb, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_fetch_public_content_documents(p_document_types text[], p_ids text[], p_filters jsonb, p_limit integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_fetch_recovery_payment_documents(p_backend text, p_statuses text[], p_refunded_status text, p_booked_status text, p_abandoned_status text, p_now timestamp with time zone, p_limit integer, p_dodo_enabled boolean, p_run_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_fetch_recovery_payment_documents(p_backend text, p_statuses text[], p_refunded_status text, p_booked_status text, p_abandoned_status text, p_now timestamp with time zone, p_limit integer, p_dodo_enabled boolean, p_run_id uuid) TO service_role;
REVOKE ALL ON FUNCTION public.roo_fetch_shadow_documents(p_document_types text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_fetch_shadow_documents(p_document_types text[]) TO service_role;
REVOKE ALL ON FUNCTION public.roo_fetch_shadow_documents_targeted(p_document_types text[], p_ids text[], p_filters jsonb, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_fetch_shadow_documents_targeted(p_document_types text[], p_ids text[], p_filters jsonb, p_limit integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_finalize_imported_account_metadata(p_user_id uuid, p_source_revision text, p_source_hash text, p_email_verified boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_finalize_imported_account_metadata(p_user_id uuid, p_source_revision text, p_source_hash text, p_email_verified boolean) TO service_role;
REVOKE ALL ON FUNCTION public.roo_finalize_oauth_intent(p_token_hash text, p_user_id uuid, p_provider text, p_guild_id text, p_reauth_token_hash text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_finalize_oauth_intent(p_token_hash text, p_user_id uuid, p_provider text, p_guild_id text, p_reauth_token_hash text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_finalize_oauth_intent_identity_impl(p_token_hash text, p_user_id uuid, p_provider text, p_guild_id text, p_reauth_token_hash text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.roo_finalize_oauth_intent_v2(p_token_hash text, p_user_id uuid, p_provider text, p_reauth_token_hash text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_finalize_oauth_intent_v2(p_token_hash text, p_user_id uuid, p_provider text, p_reauth_token_hash text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_find_verified_cms_asset(p_kind text, p_sha1 text, p_sha256 text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_find_verified_cms_asset(p_kind text, p_sha1 text, p_sha256 text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_get_cms_upload(p_upload_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_get_cms_upload(p_upload_id uuid) TO service_role;
REVOKE ALL ON FUNCTION public.roo_get_credential_operation(p_operation_key text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_get_credential_operation(p_operation_key text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_get_credential_operation_v2(p_operation_key text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_get_credential_operation_v2(p_operation_key text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_grant_account_role(p_user_id uuid, p_role text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_grant_account_role(p_user_id uuid, p_role text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_import_account(p_account jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_import_account(p_account jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_import_account_v2(p_account jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_import_account_v2(p_account jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_import_and_project_commerce_shadow_batch(p_documents jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_import_and_project_commerce_shadow_batch(p_documents jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_import_commerce_shadow_batch(p_documents jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_import_commerce_shadow_batch(p_documents jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_import_shadow_batch(p_documents jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_import_shadow_batch(p_documents jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_import_tourney_player_account(p_account jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.roo_import_tourney_player_account_v2(p_account jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_import_tourney_player_account_v2(p_account jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_link_domain_discord_identity(p_principal_id uuid, p_domain text, p_provider_subject text, p_provider_email text, p_metadata jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_link_domain_discord_identity(p_principal_id uuid, p_domain text, p_provider_subject text, p_provider_email text, p_metadata jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_link_domain_social_identity(p_principal_id uuid, p_domain text, p_provider text, p_provider_subject text, p_provider_email text, p_metadata jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_link_domain_social_identity(p_principal_id uuid, p_domain text, p_provider text, p_provider_subject text, p_provider_email text, p_metadata jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_link_tourney_discord_identity(p_principal_id uuid, p_provider_subject text, p_provider_email text, p_metadata jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_link_tourney_discord_identity(p_principal_id uuid, p_provider_subject text, p_provider_email text, p_metadata jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_list_credential_recovery(p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_list_credential_recovery(p_limit integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_list_credential_recovery_v2(p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_list_credential_recovery_v2(p_limit integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_list_email_dispatch_recovery_bookings(p_dispatch_kind text, p_now timestamp with time zone, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_list_email_dispatch_recovery_bookings(p_dispatch_kind text, p_now timestamp with time zone, p_limit integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_mark_cms_upload_staging_cleaned(p_upload_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_mark_cms_upload_staging_cleaned(p_upload_id uuid) TO service_role;
REVOKE ALL ON FUNCTION public.roo_mark_credential_operation(p_operation_key text, p_status text, p_error_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_mark_credential_operation(p_operation_key text, p_status text, p_error_code text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_mark_credential_operation_v2(p_operation_key text, p_status text, p_error_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_mark_credential_operation_v2(p_operation_key text, p_status text, p_error_code text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_mark_credential_source_applied(p_operation_key text, p_source_revision text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_mark_credential_source_applied(p_operation_key text, p_source_revision text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_mark_credential_source_applied_v2(p_operation_key text, p_source_revision text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_mark_credential_source_applied_v2(p_operation_key text, p_source_revision text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_merge_account_principals(p_primary_grant_hash text, p_secondary_grant_hash text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_merge_account_principals(p_primary_grant_hash text, p_secondary_grant_hash text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_migration_history() FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_migration_history() TO service_role;
REVOKE ALL ON FUNCTION public.roo_prepare_credential_operation(p_operation_key text, p_user_id uuid, p_password_hash text, p_source_revision text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_prepare_credential_operation(p_operation_key text, p_user_id uuid, p_password_hash text, p_source_revision text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_prepare_credential_operation_v2(p_operation_key text, p_user_id uuid, p_password_hash text, p_source_backend text, p_source_document_id text, p_source_expected_revision text, p_source_preconditions jsonb, p_source_mutation jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_prepare_credential_operation_v2(p_operation_key text, p_user_id uuid, p_password_hash text, p_source_backend text, p_source_document_id text, p_source_expected_revision text, p_source_preconditions jsonb, p_source_mutation jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_project_operational_shadow() FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_project_operational_shadow() TO service_role;
REVOKE ALL ON FUNCTION public.roo_project_referral_account_shadow(p_legacy_sanity_ids text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_project_referral_account_shadow(p_legacy_sanity_ids text[]) TO service_role;
REVOKE ALL ON FUNCTION public.roo_read_oauth_intent(p_intent_id uuid, p_token_hash text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_read_oauth_intent(p_intent_id uuid, p_token_hash text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_read_public_content_revision() FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_read_public_content_revision() TO service_role;
REVOKE ALL ON FUNCTION public.roo_read_reauth_grant(p_token_hash text, p_user_id uuid, p_purpose text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_read_reauth_grant(p_token_hash text, p_user_id uuid, p_purpose text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_reclaim_referral_orphan_identity(p_token_hash text, p_orphan_user_id uuid, p_provider text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_reclaim_referral_orphan_identity(p_token_hash text, p_orphan_user_id uuid, p_provider text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_reconcile_account_security(p_guild_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_reconcile_account_security(p_guild_id text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_reconcile_and_project_commerce_shadow_sources_since(p_source_ids text[], p_document_types text[], p_snapshot_started_at timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_reconcile_and_project_commerce_shadow_sources_since(p_source_ids text[], p_document_types text[], p_snapshot_started_at timestamp with time zone) TO service_role;
REVOKE ALL ON FUNCTION public.roo_reconcile_auth_identity_links(p_user_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_reconcile_auth_identity_links(p_user_id uuid) TO service_role;
REVOKE ALL ON FUNCTION public.roo_reconcile_auth_identity_links(p_user_id uuid, p_domain text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_reconcile_auth_identity_links(p_user_id uuid, p_domain text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_reconcile_commerce_shadow_sources_since(p_source_ids text[], p_document_types text[], p_snapshot_started_at timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_reconcile_commerce_shadow_sources_since(p_source_ids text[], p_document_types text[], p_snapshot_started_at timestamp with time zone) TO service_role;
REVOKE ALL ON FUNCTION public.roo_record_cms_image_sizes(p_asset_id text, p_sizes jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_record_cms_image_sizes(p_asset_id text, p_sizes jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_record_cms_upload_failure(p_upload_id uuid, p_error_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_record_cms_upload_failure(p_upload_id uuid, p_error_code text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_record_commerce_metric(p_route text, p_backend text, p_cutover_generation integer, p_duration_ms integer, p_status_code integer, p_response_bytes integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_record_commerce_metric(p_route text, p_backend text, p_cutover_generation integer, p_duration_ms integer, p_status_code integer, p_response_bytes integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_record_contact_message(p_name text, p_email text, p_message text, p_client_hash text, p_status text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_record_contact_message(p_name text, p_email text, p_message text, p_client_hash text, p_status text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_record_credential_recovery_error(p_operation_key text, p_expected_status text, p_error_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_record_credential_recovery_error(p_operation_key text, p_expected_status text, p_error_code text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_record_credential_recovery_failure(p_operation_key text, p_expected_status text, p_error_code text, p_error_message text, p_error_class text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_record_credential_recovery_failure(p_operation_key text, p_expected_status text, p_error_code text, p_error_message text, p_error_class text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_record_reconciliation_checkpoint(p_counters jsonb, p_parity jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_record_reconciliation_checkpoint(p_counters jsonb, p_parity jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_referral_accounting_loss_candidates() FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_referral_accounting_loss_candidates() TO service_role;
REVOKE ALL ON FUNCTION public.roo_referral_earnings_summary(p_referral_legacy_id text, p_referral_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_referral_earnings_summary(p_referral_legacy_id text, p_referral_code text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_referral_email_readiness() FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_referral_email_readiness() TO service_role;
REVOKE ALL ON FUNCTION public.roo_referral_mirror_domain_state(p_referral_ids text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_referral_mirror_domain_state(p_referral_ids text[]) TO service_role;
REVOKE ALL ON FUNCTION public.roo_referral_recovery_snapshot(p_referral_id text, p_domain text, p_sequence_no bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_referral_recovery_snapshot(p_referral_id text, p_domain text, p_sequence_no bigint) TO service_role;
REVOKE ALL ON FUNCTION public.roo_refresh_discord_role_assignment(p_user_id uuid, p_guild_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_refresh_discord_role_assignment(p_user_id uuid, p_guild_id text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_refresh_operational_shadow() FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_refresh_operational_shadow() TO service_role;
REVOKE ALL ON FUNCTION public.roo_refuse_cms_upload(p_upload_id uuid, p_error_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_refuse_cms_upload(p_upload_id uuid, p_error_code text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_register_verified_cms_asset(p_asset jsonb, p_asset_document jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_register_verified_cms_asset(p_asset jsonb, p_asset_document jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_requeue_referral_email_dispatch(p_referral_id text, p_dispatch_kind text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_requeue_referral_email_dispatch(p_referral_id text, p_dispatch_kind text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_resolve_account_alias(p_identifier text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_resolve_account_alias(p_identifier text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_resolve_referral_email_dispatch(p_idempotency_key text, p_resolution_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_resolve_referral_email_dispatch(p_idempotency_key text, p_resolution_code text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_resolve_tourney_account_alias(p_identifier text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_resolve_tourney_account_alias(p_identifier text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_resume_prepared_credential_operation(p_operation_key text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_resume_prepared_credential_operation(p_operation_key text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_revoke_device(p_entitlement_id uuid, p_request_id text, p_reason text, p_actor_user_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_revoke_device(p_entitlement_id uuid, p_request_id text, p_reason text, p_actor_user_id uuid) TO service_role;
REVOKE ALL ON FUNCTION public.roo_rotate_principal_sessions(p_principal_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_rotate_principal_sessions(p_principal_id uuid) TO service_role;
REVOKE ALL ON FUNCTION public.roo_set_commerce_starts_paused(p_expected_generation integer, p_paused boolean, p_reason text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_set_commerce_starts_paused(p_expected_generation integer, p_paused boolean, p_reason text) TO service_role;
REVOKE ALL ON FUNCTION public.roo_shadow_summary() FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_shadow_summary() TO service_role;
REVOKE ALL ON FUNCTION public.roo_start_reconcile_cleanup_run(p_lease_seconds integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_start_reconcile_cleanup_run(p_lease_seconds integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_tombstone_and_project_commerce_shadow_ids(p_ids text[], p_deleted_at timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_tombstone_and_project_commerce_shadow_ids(p_ids text[], p_deleted_at timestamp with time zone) TO service_role;
REVOKE ALL ON FUNCTION public.roo_tombstone_shadow_ids(p_ids text[], p_deleted_at timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_tombstone_shadow_ids(p_ids text[], p_deleted_at timestamp with time zone) TO service_role;
REVOKE ALL ON FUNCTION public.roo_upgrade_booking_chain(p_root_legacy_id text, p_after_id text, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_upgrade_booking_chain(p_root_legacy_id text, p_after_id text, p_limit integer) TO service_role;
REVOKE ALL ON FUNCTION public.roo_upsert_asset(p_asset jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.roo_upsert_native_creator_account(p_account jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_upsert_native_creator_account(p_account jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.roo_validate_referral_session(p_creator_legacy_id text, p_session_version bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION public.roo_validate_referral_session(p_creator_legacy_id text, p_session_version bigint) TO service_role;
GRANT ALL ON TABLE accounts.account_roles TO service_role;
GRANT ALL ON TABLE accounts.creator_profiles TO service_role;
GRANT ALL ON TABLE accounts.credential_migrations TO service_role;
GRANT ALL ON TABLE accounts.credential_operations TO service_role;
GRANT ALL ON TABLE accounts.discord_role_assignments TO service_role;
GRANT ALL ON TABLE accounts.identity_links TO service_role;
GRANT ALL ON TABLE accounts.login_aliases TO service_role;
GRANT ALL ON TABLE accounts.oauth_intents TO service_role;
GRANT SELECT,INSERT ON TABLE accounts.orphan_identity_reclaim_audit TO service_role;
GRANT ALL ON TABLE accounts.principal_auth_users TO service_role;
GRANT ALL ON TABLE accounts.principal_merge_audit TO service_role;
GRANT ALL ON TABLE accounts.principals TO service_role;
GRANT ALL ON TABLE accounts.reauth_grants TO service_role;
GRANT ALL ON TABLE accounts.tourney_accounts TO service_role;
GRANT ALL ON TABLE cms.assets TO service_role;
GRANT ALL ON TABLE cms.document_assets TO service_role;
GRANT ALL ON TABLE cms.documents TO service_role;
GRANT ALL ON TABLE commerce.booking_settings TO service_role;
GRANT ALL ON TABLE commerce.booking_slots TO service_role;
GRANT ALL ON TABLE commerce.bookings TO service_role;
GRANT ALL ON TABLE commerce.coupon_redemptions TO service_role;
GRANT ALL ON TABLE commerce.coupons TO service_role;
GRANT ALL ON TABLE commerce.email_dispatches TO service_role;
GRANT ALL ON TABLE commerce.payment_events TO service_role;
GRANT ALL ON TABLE commerce.payment_proof_claims TO service_role;
GRANT ALL ON TABLE commerce.payment_records TO service_role;
GRANT ALL ON TABLE commerce.payment_start_claims TO service_role;
GRANT ALL ON TABLE commerce.payment_upgrade_locks TO service_role;
GRANT ALL ON TABLE commerce.rate_limit_buckets TO service_role;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE commerce.reconcile_cleanup_runs TO service_role;
GRANT SELECT,USAGE ON SEQUENCE commerce.reconcile_fence_seq TO service_role;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE commerce.reconcile_hold_cleanup_blocks TO service_role;
GRANT ALL ON TABLE commerce.recovery_cases TO service_role;
GRANT ALL ON TABLE commerce.referral_ledger TO service_role;
GRANT ALL ON TABLE commerce.refunds TO service_role;
GRANT ALL ON TABLE commerce.slot_claims TO service_role;
GRANT ALL ON TABLE commerce.slot_holds TO service_role;
GRANT ALL ON TABLE commerce.webhook_receipts TO service_role;
GRANT ALL ON TABLE licensing.activation_events TO service_role;
GRANT ALL ON TABLE licensing.device_activations TO service_role;
GRANT ALL ON TABLE licensing.entitlements TO service_role;
GRANT ALL ON TABLE licensing.products TO service_role;
GRANT ALL ON TABLE migration.commerce_commands TO service_role;
GRANT SELECT ON TABLE migration.commerce_control TO service_role;
GRANT SELECT,INSERT ON TABLE migration.commerce_control_events TO service_role;
GRANT SELECT,USAGE ON SEQUENCE migration.commerce_control_events_id_seq TO service_role;
GRANT SELECT,INSERT ON TABLE migration.commerce_mirror_actions TO service_role;
GRANT SELECT,USAGE ON SEQUENCE migration.commerce_mirror_actions_id_seq TO service_role;
GRANT ALL ON TABLE migration.commerce_mirror_checkpoints TO service_role;
GRANT SELECT,USAGE ON SEQUENCE migration.commerce_mirror_checkpoints_id_seq TO service_role;
GRANT ALL ON TABLE migration.commerce_mirror_outbox TO service_role;
GRANT SELECT,USAGE ON SEQUENCE migration.commerce_mirror_outbox_sequence_no_seq TO service_role;
GRANT SELECT ON TABLE migration.commerce_mirror_state TO service_role;
GRANT ALL ON TABLE migration.commerce_request_metrics TO service_role;
GRANT SELECT,USAGE ON SEQUENCE migration.commerce_request_metrics_id_seq TO service_role;
GRANT ALL ON TABLE migration.dead_letters TO service_role;
GRANT ALL ON TABLE migration.drift_findings TO service_role;
GRANT ALL ON TABLE migration.shadow_events TO service_role;
GRANT ALL ON TABLE migration.source_documents TO service_role;
GRANT ALL ON TABLE migration.sync_cursors TO service_role;
GRANT ALL ON TABLE migration.sync_runs TO service_role;
GRANT ALL ON TABLE migration.tourney_import_preflights TO service_role;
GRANT ALL ON TABLE migration.tourney_import_quarantine TO service_role;
GRANT ALL ON TABLE migration.tourney_pre_cutover_snapshots TO service_role;
GRANT ALL ON TABLE migration.tourney_sync_runs TO service_role;
GRANT SELECT ON TABLE ops.credential_failures TO service_role;
GRANT SELECT ON TABLE ops.email_failures TO service_role;
GRANT SELECT ON TABLE public.profiles TO authenticated;
GRANT ALL ON TABLE public.profiles TO service_role;
GRANT UPDATE(display_name) ON TABLE public.profiles TO authenticated;
GRANT UPDATE(avatar_url) ON TABLE public.profiles TO authenticated;
GRANT UPDATE(timezone) ON TABLE public.profiles TO authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA accounts GRANT SELECT,USAGE ON SEQUENCES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA accounts GRANT ALL ON FUNCTIONS TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA accounts GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA cms GRANT SELECT,USAGE ON SEQUENCES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA cms GRANT ALL ON FUNCTIONS TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA cms GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA commerce GRANT SELECT,USAGE ON SEQUENCES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA commerce GRANT ALL ON FUNCTIONS TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA commerce GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA licensing GRANT SELECT,USAGE ON SEQUENCES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA licensing GRANT ALL ON FUNCTIONS TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA licensing GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA migration GRANT SELECT,USAGE ON SEQUENCES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA migration GRANT ALL ON FUNCTIONS TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA migration GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON FUNCTIONS TO service_role;
set check_function_bodies = true;
REVOKE ALL ON TABLE accounts.creator_fallback_authorities FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE accounts.creator_terms_audit FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE accounts.referral_email_dispatch_actions FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON SEQUENCE accounts.referral_email_dispatch_actions_id_seq FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE accounts.referral_email_dispatches FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE cms.document_revisions FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE cms.uploads FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE migration.cms_publish_commands FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE migration.document_mutation_mirror_actions FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON SEQUENCE migration.document_mutation_mirror_actions_id_seq FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE migration.document_mutation_mirror_outbox FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON SEQUENCE migration.document_mutation_mirror_outbox_sequence_no_seq FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE migration.sanity_outbox_retirement FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE ops.booking_paid_events FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE ops.contact_messages FROM PUBLIC, anon, authenticated, service_role;
alter default privileges for role postgres revoke execute on functions from public, anon, authenticated;
insert into licensing.products (sku, name, status, default_max_devices, metadata) values ('optimization-app', 'Roo Industries Optimization App', 'active', 1, '{"reset_policy": "manual-administrator-reset", "licensing_policy": "one-active-pc-per-purchase"}'::jsonb) on conflict (sku) do nothing;
insert into migration.commerce_control (singleton, primary_backend, generation, starts_paused, change_reason) values (true, 'supabase', 0, true, 'integrity_repair_rollout') on conflict (singleton) do nothing;
insert into migration.commerce_mirror_state (singleton) values (true) on conflict (singleton) do nothing;
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values ('site-content-public', 'site-content-public', true, 20971520, array['image/png', 'image/jpeg', 'image/webp', 'image/avif', 'image/gif', 'image/svg+xml']), ('cms-upload-staging', 'cms-upload-staging', false, 67108864, array['image/png', 'image/jpeg', 'image/webp', 'image/avif', 'image/gif', 'image/svg+xml', 'application/zip', 'application/x-zip-compressed', 'application/octet-stream', 'application/vnd.microsoft.portable-executable', 'application/x-msdownload']), ('optimization-builds-private', 'optimization-builds-private', false, 2147483648, array['application/zip', 'application/x-zip-compressed', 'application/octet-stream', 'application/vnd.microsoft.portable-executable', 'application/x-msdownload']) on conflict (id) do update set public = excluded.public, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;
notify pgrst, 'reload schema';
