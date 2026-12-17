-- W346: Calendar-based redemption usage limits.
-- Baseline: effective DEV and PROD definitions supplied on 2026-12-09.
-- Exactly one new function; three existing definitions replaced in place.
-- No business data changes. No dependency on W342, W343 or W343a.
-- Run transactionally as the existing function owner (verify preflight).
-- Recurring windows are half-open [start, end), aligned to the rule's local
-- calendar. Multi-period windows align to the subscription start's calendar
-- boundary. ONE_TIME covers the inclusive subscription date range.
-- UTC-naive ledger timestamps are compared to explicit UTC window bounds.
-- Timezone precedence: published usage rule, published business configuration, UTC.

CREATE FUNCTION "${schemaName}".get_calendar_usage_window(
    p_at timestamp with time zone,
    p_timezone text,
    p_frequency_type text,
    p_frequency_interval integer,
    p_anchor_date date,
    p_end_date date
)
RETURNS TABLE(window_start timestamp with time zone, window_end timestamp with time zone)
LANGUAGE plpgsql STABLE
SET search_path TO 'pg_catalog'
AS $function$
DECLARE
    v_frequency text := upper(btrim(p_frequency_type));
    v_local timestamp;
    v_anchor timestamp;
    v_current timestamp;
    v_start timestamp;
    v_end timestamp;
    v_unit interval;
    v_steps integer;
BEGIN
    IF p_at IS NULL OR NOT isfinite(p_at)
       OR p_timezone IS NULL OR btrim(p_timezone) = ''
       OR p_frequency_interval IS NULL OR p_frequency_interval < 1
       OR v_frequency IS NULL
       OR v_frequency NOT IN ('DAILY','WEEKLY','MONTHLY','YEARLY','ONE_TIME') THEN
        RAISE EXCEPTION 'Invalid calendar usage window parameters' USING ERRCODE = '22023';
    END IF;
    -- Validate the time zone even for ONE_TIME. PostgreSQL applies historical
    -- zone/DST rules; no fixed offsets or session time zone assumptions.
    v_local := p_at AT TIME ZONE p_timezone;

    IF v_frequency = 'ONE_TIME' THEN
        IF p_anchor_date IS NULL OR p_end_date IS NULL
           OR NOT isfinite(p_anchor_date) OR NOT isfinite(p_end_date)
           OR p_end_date < p_anchor_date THEN
            RAISE EXCEPTION 'Invalid one-time usage window dates' USING ERRCODE = '22023';
        END IF;
        v_start := p_anchor_date::timestamp;
        v_end := (p_end_date + 1)::timestamp;
    ELSE
        -- For a single period the current calendar boundary is sufficient.
        -- For N periods, use a stable anchor, never the last redemption time.
        IF p_frequency_interval > 1 AND (p_anchor_date IS NULL OR NOT isfinite(p_anchor_date)) THEN
            RAISE EXCEPTION 'A calendar anchor is required for a multi-period usage window'
                USING ERRCODE = '22023';
        END IF;
        CASE v_frequency
            WHEN 'DAILY' THEN
                v_unit := interval '1 day';
                v_current := date_trunc('day', v_local);
                v_anchor := date_trunc('day', (CASE WHEN p_frequency_interval = 1 THEN v_local::date ELSE p_anchor_date END)::timestamp);
                v_steps := v_current::date - v_anchor::date;
            WHEN 'WEEKLY' THEN
                v_unit := interval '1 week';
                v_current := date_trunc('week', v_local);
                v_anchor := date_trunc('week', (CASE WHEN p_frequency_interval = 1 THEN v_local::date ELSE p_anchor_date END)::timestamp);
                v_steps := (v_current::date - v_anchor::date) / 7;
            WHEN 'MONTHLY' THEN
                v_unit := interval '1 month';
                v_current := date_trunc('month', v_local);
                v_anchor := date_trunc('month', (CASE WHEN p_frequency_interval = 1 THEN v_local::date ELSE p_anchor_date END)::timestamp);
                v_steps := (extract(year FROM v_current)::integer - extract(year FROM v_anchor)::integer) * 12
                         + extract(month FROM v_current)::integer - extract(month FROM v_anchor)::integer;
            WHEN 'YEARLY' THEN
                v_unit := interval '1 year';
                v_current := date_trunc('year', v_local);
                v_anchor := date_trunc('year', (CASE WHEN p_frequency_interval = 1 THEN v_local::date ELSE p_anchor_date END)::timestamp);
                v_steps := extract(year FROM v_current)::integer - extract(year FROM v_anchor)::integer;
        END CASE;
        IF p_frequency_interval = 1 THEN
            v_start := v_current;
        ELSE
            -- floor (not integer truncation) also works for dates before the anchor.
            v_start := v_anchor + v_unit * (floor(v_steps::numeric / p_frequency_interval)
                                            * p_frequency_interval)::double precision;
        END IF;
        v_end := v_start + v_unit * p_frequency_interval;
    END IF;

    window_start := v_start AT TIME ZONE p_timezone;
    window_end := v_end AT TIME ZONE p_timezone;
    RETURN NEXT;
END;
$function$;

-- Internal helper, executed by the existing owner-only eligibility functions.
REVOKE ALL ON FUNCTION "${schemaName}".get_calendar_usage_window(
    timestamp with time zone, text, text, integer, date, date
) FROM PUBLIC;

CREATE OR REPLACE FUNCTION "${schemaName}".fulfillment_reservation_blocks_use(p_org character varying, p_sub character varying, p_kind character varying, p_item character varying, p_at timestamp without time zone, p_start timestamp without time zone, p_period interval, p_limit integer, p_zone text)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', '${schemaName}', 'pg_temp'
AS $function$
-- p_at remains in the signature for compatibility. The caller supplies the
-- calendar window start and local duration calculated by get_calendar_usage_window.
-- Outstanding overdue holds retain fulfillment_open_hold_slots' existing policy.
WITH bounds AS (
    SELECT p_start AS local_start, p_start + p_period AS local_end,
           (p_start AT TIME ZONE p_zone) AT TIME ZONE 'UTC' AS utc_start,
           ((p_start + p_period) AT TIME ZONE p_zone) AT TIME ZONE 'UTC' AS utc_end
), held AS (
    SELECT COALESCE(sum(h.quantity), 0) AS quantity
    FROM fulfillment_open_hold_slots(p_org,p_sub,p_kind,p_item,p_zone) h
    CROSS JOIN bounds b
    WHERE h.scheduled_at >= b.local_start
      AND (b.local_end IS NULL OR h.scheduled_at < b.local_end)
), usage AS (
    SELECT r.quantity
    FROM redemptions r
    JOIN entity_status es ON es.entity_status_id=r.redemption_status_id
    JOIN statuses st ON st.status_id=es.status_id AND st.status_code='SUCCESS'
    CROSS JOIN bounds b
    WHERE p_kind='BENEFIT' AND r.subscription_id=p_sub AND r.benefit_id=p_item
      AND r.redemption_datetime >= b.utc_start
      AND (b.utc_end IS NULL OR r.redemption_datetime < b.utc_end)
      AND EXISTS (SELECT 1 FROM held WHERE quantity > 0)
    UNION ALL
    SELECT r.quantity
    FROM offer_redemptions r
    CROSS JOIN bounds b
    WHERE p_kind='OFFER' AND r.organization_id=p_org AND r.subscription_id=p_sub
      AND r.offer_id=p_item AND r.status='SUCCESS'
      AND r.redeemed_at >= b.utc_start
      AND (b.utc_end IS NULL OR r.redeemed_at < b.utc_end)
      AND EXISTS (SELECT 1 FROM held WHERE quantity > 0)
)
SELECT h.quantity > 0 AND h.quantity + COALESCE((SELECT sum(quantity) FROM usage),0) >= p_limit
FROM held h;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".fulfillment_benefit_rejection_at(p_organization_id character varying, p_subscription_id character varying, p_benefit_id character varying, p_at timestamp with time zone)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '${schemaName}'
AS $function$
DECLARE
    v_sub record;
    v_snapshot jsonb;
    v_product jsonb;
    v_benefit jsonb;
    v_rule record;
    v_local_now timestamp;
    v_window_start timestamp;
    v_calendar_start timestamptz;
    v_calendar_end timestamptz;
    v_count integer;
    v_zone text;
    v_period interval;
BEGIN
    SELECT s.start_date, s.end_date, sp.membership_product_id, st.status_code
      INTO v_sub
      FROM subscriptions s
      JOIN organization_user ou ON ou.organization_user_id = s.organization_user_id
      JOIN organization_user_types ot ON ot.organization_user_type_id = ou.organization_user_type_id
      JOIN "user" u ON u.user_id = ou.user_id
      JOIN entity_status ues ON ues.entity_status_id = u.user_status_id
      JOIN statuses ust ON ust.status_id = ues.status_id
      JOIN entity_status oes ON oes.entity_status_id = ou.organization_user_status_id
      JOIN statuses ost ON ost.status_id = oes.status_id
      JOIN subscription_plans sp ON sp.subscription_plan_id = s.subscription_plan_id
      JOIN membership_products mp ON mp.membership_product_id = sp.membership_product_id
      JOIN entity_status es ON es.entity_status_id = s.subscription_status_id
      JOIN statuses st ON st.status_id = es.status_id
     WHERE s.subscription_id = p_subscription_id AND NOT s.is_deleted
       AND ou.organization_id = p_organization_id AND NOT ou.is_deleted
       AND ot.organization_user_type_code = 'CUSTOMER' AND ost.status_code = 'ACTIVE'
       AND NOT u.is_deleted AND ust.status_code = 'ACTIVE'
       AND mp.organization_id = p_organization_id AND NOT mp.is_deleted;
    IF NOT FOUND THEN RETURN 'Subscription is not available for this organization'; END IF;
    IF v_sub.status_code <> 'ACTIVE' OR p_at::date < v_sub.start_date
       OR p_at::date > v_sub.end_date THEN
        RETURN 'Subscription is not active today';
    END IF;

    SELECT r.snapshot_data INTO v_snapshot
      FROM organization o
      JOIN customer_experience_release r
        ON r.customer_experience_release_id = o.published_customer_experience_release_id
      JOIN entity_status es ON es.entity_status_id = r.release_status_id
      JOIN statuses st ON st.status_id = es.status_id
     WHERE o.organization_id = p_organization_id AND NOT o.is_deleted
       AND NOT r.is_deleted AND st.status_code = 'PUBLISHED';
    IF v_snapshot IS NULL THEN RETURN 'Published Customer Experience is unavailable'; END IF;

    SELECT item INTO v_product
      FROM jsonb_array_elements(COALESCE(v_snapshot->'membershipProducts', '[]'::jsonb)) item
     WHERE item->>'id' = v_sub.membership_product_id LIMIT 1;
    SELECT item INTO v_benefit
      FROM jsonb_array_elements(COALESCE(v_snapshot->'benefits', '[]'::jsonb)) item
     WHERE item->>'id' = p_benefit_id LIMIT 1;
    IF v_product IS NULL OR v_benefit IS NULL OR NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(
            COALESCE(v_product->'benefitIds', '[]'::jsonb)
        ) benefit_id WHERE benefit_id = p_benefit_id
    ) THEN
        RETURN 'Benefit is not active for this membership';
    END IF;

    -- Preserve effective-dating checks using frozen fields, not editable rows.
    IF (v_benefit->>'effectiveDate') IS NOT NULL
       AND p_at::date < (v_benefit->>'effectiveDate')::date THEN
        RETURN 'Benefit is not active for this membership';
    END IF;
    IF (v_benefit->>'expiryDate') IS NOT NULL
       AND p_at::date > (v_benefit->>'expiryDate')::date THEN
        RETURN 'Benefit is not active for this membership';
    END IF;

    FOR v_rule IN
        SELECT
            item->>'frequencyType' AS frequency_type,
            (item->>'frequencyInterval')::integer AS frequency_interval,
            (item->>'usageLimit')::integer AS usage_limit,
            item->>'timeZone' AS time_zone,
            (item->>'effectiveDate')::date AS effective_date,
            (item->>'expiryDate')::date AS expiry_date,
            (item->>'windowStartTime')::time AS window_start_time,
            (item->>'windowEndTime')::time AS window_end_time,
            item->'applicableDays' AS applicable_days
        FROM jsonb_array_elements(COALESCE(v_snapshot->'benefitUsageRules', '[]'::jsonb)) item
        WHERE item->>'benefitId' = p_benefit_id
          AND COALESCE((item->>'isDeleted')::boolean, false) = false
    LOOP
        v_zone := COALESCE(
            NULLIF(btrim(v_rule.time_zone), ''),
            NULLIF(btrim(v_snapshot #>> '{configuration,localization,timezone}'), ''),
            'UTC'
        );
        BEGIN
            v_local_now := p_at AT TIME ZONE v_zone;
        EXCEPTION WHEN invalid_parameter_value THEN
            RETURN 'Benefit usage rule has an invalid time zone';
        END;
        IF (v_rule.effective_date IS NOT NULL AND v_local_now::date < v_rule.effective_date)
           OR (v_rule.expiry_date IS NOT NULL AND v_local_now::date > v_rule.expiry_date) THEN
            RETURN 'Benefit usage rule is outside its valid period';
        END IF;
        IF v_rule.window_start_time IS NOT NULL AND v_rule.window_end_time IS NOT NULL THEN
            IF (v_rule.window_start_time <= v_rule.window_end_time AND
                (v_local_now::time < v_rule.window_start_time OR v_local_now::time > v_rule.window_end_time)) OR
               (v_rule.window_start_time > v_rule.window_end_time AND
                (v_local_now::time < v_rule.window_start_time AND v_local_now::time > v_rule.window_end_time)) THEN
                RETURN 'Benefit usage rule is outside its valid period';
            END IF;
        ELSIF (v_rule.window_start_time IS NOT NULL AND v_local_now::time < v_rule.window_start_time) OR
              (v_rule.window_end_time IS NOT NULL AND v_local_now::time > v_rule.window_end_time) THEN
            RETURN 'Benefit usage rule is outside its valid period';
        END IF;
        IF v_rule.applicable_days IS NOT NULL
           AND jsonb_typeof(v_rule.applicable_days) = 'array'
           AND jsonb_array_length(v_rule.applicable_days) > 0
           AND NOT EXISTS (
               SELECT 1 FROM jsonb_array_elements_text(v_rule.applicable_days) day
               WHERE upper(day) IN (
                   upper(trim(to_char(v_local_now, 'DAY'))),
                   upper(trim(to_char(v_local_now, 'DY')))
               )
           ) THEN RETURN 'Benefit is not available today'; END IF;
        IF v_rule.frequency_interval IS NULL OR v_rule.frequency_interval < 1
           OR v_rule.usage_limit IS NULL OR v_rule.usage_limit < 1
           OR v_rule.frequency_type IS NULL
           OR upper(btrim(v_rule.frequency_type)) NOT IN ('DAILY','WEEKLY','MONTHLY','YEARLY','ONE_TIME') THEN
            RETURN 'Benefit usage rule is invalid';
        END IF;
        SELECT w.window_start, w.window_end INTO v_calendar_start, v_calendar_end
          FROM "${schemaName}".get_calendar_usage_window(
              p_at, v_zone, v_rule.frequency_type, v_rule.frequency_interval,
              v_sub.start_date, v_sub.end_date
          ) w;
        -- Reservation helper retains its existing local-timestamp signature.
        v_window_start := v_calendar_start AT TIME ZONE v_zone;
        v_period := (v_calendar_end AT TIME ZONE v_zone) - v_window_start;
        SELECT COALESCE(sum(r.quantity), 0)::integer INTO v_count
          FROM redemptions r
          JOIN entity_status es ON es.entity_status_id = r.redemption_status_id
          JOIN statuses st ON st.status_id = es.status_id
         WHERE r.subscription_id = p_subscription_id AND r.benefit_id = p_benefit_id
           AND r.redemption_datetime >= (v_calendar_start AT TIME ZONE 'UTC')
           AND r.redemption_datetime < (v_calendar_end AT TIME ZONE 'UTC')
           AND st.status_code = 'SUCCESS';
        IF v_count >= v_rule.usage_limit THEN RETURN 'Benefit usage limit has been reached'; END IF;
        IF fulfillment_reservation_blocks_use(p_organization_id,p_subscription_id,'BENEFIT',p_benefit_id,v_local_now,v_window_start,v_period,v_rule.usage_limit,v_zone) THEN RETURN 'Reserved entitlement usage limit has been reached'; END IF;
    END LOOP;
    RETURN NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".fulfillment_offer_rejection_at(p_organization_id character varying, p_subscription_id character varying, p_offer_id character varying, p_store_id character varying, p_at timestamp with time zone)
 RETURNS text
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', '${schemaName}'
AS $function$
DECLARE
    v_sub record;
    v_snapshot jsonb;
    v_offer jsonb;
    v_rule record;
    v_now timestamp;
    v_window timestamp;
    v_calendar_start timestamptz;
    v_calendar_end timestamptz;
    v_count integer;
    v_zone text;
    v_period interval;
    v_store_mode text;
BEGIN
    SELECT s.start_date, s.end_date, sp.membership_product_id, ss.status_code
      INTO v_sub FROM subscriptions s
      JOIN organization_user ou ON ou.organization_user_id=s.organization_user_id AND NOT ou.is_deleted
      JOIN organization_user_types ot ON ot.organization_user_type_id=ou.organization_user_type_id
      JOIN "user" u ON u.user_id=ou.user_id AND NOT u.is_deleted
      JOIN entity_status us ON us.entity_status_id=u.user_status_id JOIN statuses ust ON ust.status_id=us.status_id
      JOIN entity_status ous ON ous.entity_status_id=ou.organization_user_status_id JOIN statuses ost ON ost.status_id=ous.status_id
      JOIN subscription_plans sp ON sp.subscription_plan_id=s.subscription_plan_id
      JOIN membership_products mp ON mp.membership_product_id=sp.membership_product_id
           AND mp.organization_id=p_organization_id AND NOT mp.is_deleted
      JOIN entity_status ses ON ses.entity_status_id=s.subscription_status_id JOIN statuses ss ON ss.status_id=ses.status_id
     WHERE s.subscription_id=p_subscription_id AND NOT s.is_deleted AND ou.organization_id=p_organization_id
       AND ot.organization_user_type_code='CUSTOMER' AND ust.status_code='ACTIVE' AND ost.status_code='ACTIVE';
    IF NOT FOUND THEN RETURN 'Subscription is not available for this organization'; END IF;
    IF v_sub.status_code <> 'ACTIVE' OR p_at::date NOT BETWEEN v_sub.start_date AND v_sub.end_date THEN
        RETURN 'Subscription is not active today';
    END IF;

    SELECT r.snapshot_data INTO v_snapshot
      FROM organization o JOIN customer_experience_release r
        ON r.customer_experience_release_id = o.published_customer_experience_release_id
      JOIN entity_status es ON es.entity_status_id = r.release_status_id
      JOIN statuses st ON st.status_id = es.status_id
     WHERE o.organization_id = p_organization_id AND NOT o.is_deleted
       AND NOT r.is_deleted AND st.status_code = 'PUBLISHED';
    IF v_snapshot IS NULL THEN RETURN 'Published Customer Experience is unavailable'; END IF;
    SELECT item INTO v_offer
      FROM jsonb_array_elements(COALESCE(v_snapshot->'offers', '[]'::jsonb)) item
     WHERE item->>'id' = p_offer_id LIMIT 1;
    IF v_offer IS NULL
       OR ((v_offer->>'effectiveDate') IS NOT NULL AND p_at::date < (v_offer->>'effectiveDate')::date)
       OR ((v_offer->>'expiryDate') IS NOT NULL AND p_at::date > (v_offer->>'expiryDate')::date)
       OR (NULLIF(v_offer->>'membershipProductId','') IS NOT NULL
           AND v_offer->>'membershipProductId' <> v_sub.membership_product_id) THEN
        RETURN 'Offer is not active for this membership';
    END IF;
    IF p_store_id IS NOT NULL THEN
        v_store_mode := v_offer->'storeAvailability'->>'mode';
        IF v_store_mode = 'SELECTED_STORES' THEN
            IF NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements_text(
                    COALESCE(v_offer->'storeAvailability'->'storeIds','[]'::jsonb)
                ) id WHERE id = p_store_id
            ) THEN RETURN 'Offer is not available at this store'; END IF;
        ELSIF v_store_mode IS NULL AND NULLIF(v_offer->>'storeId','') IS NOT NULL
              AND v_offer->>'storeId' <> p_store_id THEN
            RETURN 'Offer is not available at this store';
        END IF;
    END IF;

    FOR v_rule IN
        SELECT item->>'frequencyType' AS frequency_type,
               (item->>'frequencyInterval')::integer AS frequency_interval,
               (item->>'usageLimit')::integer AS usage_limit,
               item->>'timeZone' AS time_zone,
               (item->>'effectiveDate')::date AS effective_date,
               (item->>'expiryDate')::date AS expiry_date,
               (item->>'windowStartTime')::time AS window_start_time,
               (item->>'windowEndTime')::time AS window_end_time,
               item->'applicableDays' AS applicable_days
          FROM jsonb_array_elements(COALESCE(v_snapshot->'offerUsageRules','[]'::jsonb)) item
         WHERE item->>'offerId' = p_offer_id
           AND COALESCE((item->>'isDeleted')::boolean,false) = false
    LOOP
        v_zone := COALESCE(
            NULLIF(btrim(v_rule.time_zone), ''),
            NULLIF(btrim(v_snapshot #>> '{configuration,localization,timezone}'), ''),
            'UTC'
        );
        BEGIN v_now := p_at AT TIME ZONE v_zone;
        EXCEPTION WHEN invalid_parameter_value THEN RETURN 'Offer usage rule has an invalid time zone'; END;
        IF (v_rule.effective_date IS NOT NULL AND v_now::date < v_rule.effective_date)
           OR (v_rule.expiry_date IS NOT NULL AND v_now::date > v_rule.expiry_date) THEN
            RETURN 'Offer usage rule is outside its valid period';
        END IF;
        IF v_rule.applicable_days IS NOT NULL AND jsonb_typeof(v_rule.applicable_days) = 'array'
           AND jsonb_array_length(v_rule.applicable_days) > 0
           AND NOT EXISTS (
               SELECT 1 FROM jsonb_array_elements_text(v_rule.applicable_days) d
               WHERE upper(d) IN (upper(trim(to_char(v_now,'DAY'))),upper(trim(to_char(v_now,'DY'))))
           ) THEN RETURN 'Offer is not available today'; END IF;
        IF v_rule.window_start_time IS NOT NULL AND v_rule.window_end_time IS NOT NULL AND
           ((v_rule.window_start_time <= v_rule.window_end_time AND
             (v_now::time < v_rule.window_start_time OR v_now::time > v_rule.window_end_time)) OR
            (v_rule.window_start_time > v_rule.window_end_time AND
             v_now::time < v_rule.window_start_time AND v_now::time > v_rule.window_end_time)) THEN
            RETURN 'Offer usage rule is outside its valid period';
        END IF;
        IF v_rule.window_start_time IS NOT NULL AND v_rule.window_end_time IS NULL
           AND v_now::time < v_rule.window_start_time THEN
            RETURN 'Offer usage rule is outside its valid period';
        END IF;
        IF v_rule.window_end_time IS NOT NULL AND v_rule.window_start_time IS NULL
           AND v_now::time > v_rule.window_end_time THEN
            RETURN 'Offer usage rule is outside its valid period';
        END IF;
        IF v_rule.frequency_interval IS NULL OR v_rule.frequency_interval < 1
           OR v_rule.usage_limit IS NULL OR v_rule.usage_limit < 1
           OR v_rule.frequency_type IS NULL
           OR upper(btrim(v_rule.frequency_type)) NOT IN ('DAILY','WEEKLY','MONTHLY','YEARLY','ONE_TIME') THEN
            RETURN 'Offer usage rule is invalid';
        END IF;
        SELECT w.window_start, w.window_end INTO v_calendar_start, v_calendar_end
          FROM "${schemaName}".get_calendar_usage_window(
              p_at, v_zone, v_rule.frequency_type, v_rule.frequency_interval,
              v_sub.start_date, v_sub.end_date
          ) w;
        -- Reservation helper retains its existing local-timestamp signature.
        v_window := v_calendar_start AT TIME ZONE v_zone;
        v_period := (v_calendar_end AT TIME ZONE v_zone) - v_window;
        SELECT COALESCE(sum(quantity),0)::integer INTO v_count
          FROM offer_redemptions
         WHERE subscription_id=p_subscription_id AND offer_id=p_offer_id AND status='SUCCESS'
           AND redeemed_at >= (v_calendar_start AT TIME ZONE 'UTC')
           AND redeemed_at < (v_calendar_end AT TIME ZONE 'UTC');
        IF v_count >= v_rule.usage_limit THEN RETURN 'Offer usage limit has been reached'; END IF;
        IF fulfillment_reservation_blocks_use(p_organization_id,p_subscription_id,'OFFER',p_offer_id,v_now,v_window,v_period,v_rule.usage_limit,v_zone) THEN RETURN 'Reserved entitlement usage limit has been reached'; END IF;
    END LOOP;
    RETURN NULL;
END;
$function$;
