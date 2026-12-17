-- W343: Membership lifecycle consistency and configuration updates.
-- Prerequisite: W342 already applied; do not edit the deployed W342 changeset.
-- Run as migration owner, with membership admin writes quiesced.
-- This reconciliation changes status/audit version only (and blank display names
-- for non-deleted products). No transaction, receipt, subscription, benefit,
-- technical identifier, business code or sequence row is modified.
SET LOCAL lock_timeout = '5s';
LOCK TABLE "${schemaName}".membership_products, "${schemaName}".subscription_plans IN EXCLUSIVE MODE;

DO $reconcile$
DECLARE
    v_inactive_membership_status varchar;
    v_inactive_plan_status varchar;
    v_memberships integer;
    v_plans integer;
BEGIN
    SELECT es.entity_status_id INTO STRICT v_inactive_membership_status
    FROM "${schemaName}".entity_status es
    JOIN "${schemaName}".entity_type et ON et.entity_type_id = es.entity_type_id
    JOIN "${schemaName}".statuses st ON st.status_id = es.status_id
    WHERE et.entity_type_code = 'MEMBERSHIP_PRODUCT' AND st.status_code = 'INACTIVE'
      AND es.is_active = true;
    SELECT es.entity_status_id INTO STRICT v_inactive_plan_status
    FROM "${schemaName}".entity_status es
    JOIN "${schemaName}".entity_type et ON et.entity_type_id = es.entity_type_id
    JOIN "${schemaName}".statuses st ON st.status_id = es.status_id
    WHERE et.entity_type_code = 'SUBSCRIPTION_PLAN' AND st.status_code = 'INACTIVE'
      AND es.is_active = true;

    -- Preserve updated_by: migration is not a new user-driven action.
    UPDATE "${schemaName}".membership_products mp
    SET product_status_id = CASE WHEN mp.is_deleted THEN v_inactive_membership_status ELSE mp.product_status_id END,
        display_name = CASE WHEN NOT mp.is_deleted AND NULLIF(btrim(mp.display_name), '') IS NULL
                            THEN btrim(mp.membership_product_name) ELSE mp.display_name END,
        updated_at = CURRENT_TIMESTAMP,
        version_no = mp.version_no + 1
    WHERE (mp.is_deleted AND mp.product_status_id IS DISTINCT FROM v_inactive_membership_status)
       OR (NOT mp.is_deleted AND NULLIF(btrim(mp.display_name), '') IS NULL);
    GET DIAGNOSTICS v_memberships = ROW_COUNT;

    UPDATE "${schemaName}".subscription_plans sp
    SET subscription_plan_status_id = v_inactive_plan_status,
        is_deleted = sp.is_deleted OR mp.is_deleted,
        updated_at = CURRENT_TIMESTAMP,
        version_no = sp.version_no + 1
    FROM "${schemaName}".membership_products mp
    WHERE mp.membership_product_id = sp.membership_product_id
      AND (mp.is_deleted OR sp.is_deleted OR mp.product_status_id = v_inactive_membership_status)
      AND (sp.subscription_plan_status_id IS DISTINCT FROM v_inactive_plan_status
           OR (mp.is_deleted AND NOT sp.is_deleted));
    GET DIAGNOSTICS v_plans = ROW_COUNT;
    RAISE NOTICE 'W343 reconciled % membership products and % subscription plans', v_memberships, v_plans;
END;
$reconcile$;


CREATE OR REPLACE FUNCTION "${schemaName}".save_organization_membership_product(p_organization_id character varying, p_id character varying, p_code character varying, p_name character varying, p_display_name character varying, p_category_id character varying, p_type_id character varying, p_tier character varying, p_tier_sequence integer, p_description character varying, p_status_id character varying, p_effective_date date, p_expiry_date date, p_version_no integer, p_actor_user_id character varying, p_create boolean)
 RETURNS boolean
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_org_code varchar(64);
    v_code text;
    v_seq bigint;
    v_attempt integer := 0;
    v_inactive_plan_status varchar;
    v_parent_status_code varchar;
BEGIN
    IF NOT "${schemaName}".can_administer_organization(
        p_organization_id,
        p_actor_user_id
    ) THEN
        RAISE EXCEPTION 'Actor cannot administer organization'
            USING ERRCODE = '42501';
    END IF;

    IF nullif(trim(p_id), '') IS NULL
       OR length(p_id) > 64
       OR nullif(trim(p_name), '') IS NULL
       OR length(p_name) > 100
       OR p_effective_date IS NULL
       OR p_expiry_date < p_effective_date
       OR p_tier_sequence < 1 THEN
        RAISE EXCEPTION 'Invalid membership product fields'
            USING ERRCODE = '22023';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM "${schemaName}".product_categories
        WHERE product_category_id = p_category_id
          AND is_active = true
    )
    OR NOT EXISTS (
        SELECT 1
        FROM "${schemaName}".product_types
        WHERE product_type_id = p_type_id
          AND is_active = true
    )
    OR NOT EXISTS (
        SELECT 1
        FROM "${schemaName}".entity_status es
        JOIN "${schemaName}".entity_type et
          ON et.entity_type_id = es.entity_type_id
        WHERE es.entity_status_id = p_status_id
          AND et.entity_type_code = 'MEMBERSHIP_PRODUCT'
          AND es.is_active = true
    ) THEN
        RAISE EXCEPTION 'Invalid membership category, type or status'
            USING ERRCODE = '22023';
    END IF;

    IF p_create THEN
        SELECT o.organization_code INTO v_org_code
        FROM "${schemaName}".organization o
        WHERE o.organization_id = p_organization_id
          AND NOT o.is_deleted;
        IF NOT FOUND OR NULLIF(trim(v_org_code), '') IS NULL THEN
            RAISE EXCEPTION 'Organization not found' USING ERRCODE = 'P0002';
        END IF;

        LOOP
            v_attempt := v_attempt + 1;
            IF v_attempt > 100 THEN
                RAISE EXCEPTION 'Unable to allocate a unique membership code'
                    USING ERRCODE = '23505';
            END IF;
            v_seq := "${schemaName}".next_business_sequence('MEMBERSHIP_PRODUCT', p_organization_id);
            v_code := v_org_code || '_MPR_' || "${schemaName}".business_name_fragment(p_name)
                || '_' || lpad(v_seq::text, greatest(3, length(v_seq::text)), '0');
            IF length(v_code) > 64 THEN
                RAISE EXCEPTION 'Generated membership code exceeds 64 characters' USING ERRCODE = '22023';
            END IF;
            EXIT WHEN NOT EXISTS (
                SELECT 1 FROM "${schemaName}".membership_products
                WHERE membership_product_code = v_code
            );
        END LOOP;

        INSERT INTO "${schemaName}".membership_products (
            membership_product_id,
            organization_id,
            membership_product_code,
            membership_product_name,
            display_name,
            product_category_id,
            product_type_id,
            tier,
            tier_sequence,
            description,
            product_status_id,
            effective_date,
            expiry_date,
            created_by,
            updated_by
        )
        VALUES (
            p_id,
            p_organization_id,
            v_code,
            p_name,
            COALESCE(NULLIF(btrim(p_display_name), ''), btrim(p_name)),
            p_category_id,
            p_type_id,
            p_tier,
            p_tier_sequence,
            p_description,
            p_status_id,
            p_effective_date,
            p_expiry_date,
            p_actor_user_id,
            p_actor_user_id
        );
    ELSE
        UPDATE "${schemaName}".membership_products
        SET
            membership_product_name = p_name,
            display_name = COALESCE(NULLIF(btrim(p_display_name), ''), btrim(p_name)),
            product_category_id = p_category_id,
            product_type_id = p_type_id,
            tier = p_tier,
            tier_sequence = p_tier_sequence,
            description = p_description,
            product_status_id = p_status_id,
            effective_date = p_effective_date,
            expiry_date = p_expiry_date,
            updated_at = CURRENT_TIMESTAMP,
            updated_by = p_actor_user_id,
            version_no = version_no + 1
        WHERE membership_product_id = p_id
          AND organization_id = p_organization_id
          AND is_deleted = false
          AND version_no = p_version_no;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Membership product not found or changed since load'
                USING ERRCODE = '40001';
        END IF;
    END IF;

    -- Explicit deactivation cascades to all non-deleted plans. No implicit reactivation.
    SELECT st.status_code INTO STRICT v_parent_status_code
    FROM "${schemaName}".entity_status es
    JOIN "${schemaName}".statuses st ON st.status_id = es.status_id
    WHERE es.entity_status_id = p_status_id;

    IF v_parent_status_code = 'INACTIVE' THEN
        SELECT es.entity_status_id INTO STRICT v_inactive_plan_status
        FROM "${schemaName}".entity_status es
        JOIN "${schemaName}".entity_type et ON et.entity_type_id = es.entity_type_id
        JOIN "${schemaName}".statuses st ON st.status_id = es.status_id
        WHERE et.entity_type_code = 'SUBSCRIPTION_PLAN' AND st.status_code = 'INACTIVE'
          AND es.is_active = true;
        UPDATE "${schemaName}".subscription_plans
        SET subscription_plan_status_id = v_inactive_plan_status,
            updated_at = CURRENT_TIMESTAMP,
            updated_by = p_actor_user_id,
            version_no = version_no + 1
        WHERE membership_product_id = p_id
          AND NOT is_deleted
          AND subscription_plan_status_id IS DISTINCT FROM v_inactive_plan_status;
    END IF;

    RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".save_organization_subscription_plan(p_organization_id character varying, p_membership_product_id character varying, p_id character varying, p_code character varying, p_name character varying, p_description character varying, p_period integer, p_period_unit character varying, p_price numeric, p_currency_id character varying, p_status_id character varying, p_effective_date date, p_expiry_date date, p_version_no integer, p_actor_user_id character varying, p_create boolean, p_override_minor bigint, p_override_currency character varying, p_override_decimal_places integer)
 RETURNS boolean
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_membership_code varchar(64);
    v_code text;
    v_seq bigint;
    v_attempt integer := 0;
    v_parent_status_code varchar;
    v_requested_status_code varchar;
BEGIN
    IF NOT "${schemaName}".can_administer_organization(
        p_organization_id,
        p_actor_user_id
    ) THEN
        RAISE EXCEPTION 'Actor cannot administer organization'
            USING ERRCODE = '42501';
    END IF;

    -- Serialize plan writes against parent status changes and deletion.
    SELECT mp.membership_product_code, st.status_code
        INTO v_membership_code, v_parent_status_code
    FROM "${schemaName}".membership_products mp
    JOIN "${schemaName}".entity_status es ON es.entity_status_id = mp.product_status_id
    JOIN "${schemaName}".statuses st ON st.status_id = es.status_id
    WHERE mp.membership_product_id = p_membership_product_id
      AND mp.organization_id = p_organization_id
      AND mp.is_deleted = false
    FOR UPDATE OF mp;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Membership product not found in organization'
            USING ERRCODE = 'P0002';
    END IF;

    IF nullif(trim(p_id), '') IS NULL
       OR length(p_id) > 64
       OR nullif(trim(p_name), '') IS NULL
       OR length(p_name) > 100
       OR p_period IS NULL
       OR p_period < 1
       OR nullif(trim(p_period_unit), '') IS NULL
       OR p_price IS NULL
       OR p_price < 0
       OR p_effective_date IS NULL
       OR p_expiry_date < p_effective_date THEN
        RAISE EXCEPTION 'Invalid subscription plan fields'
            USING ERRCODE = '22023';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM "${schemaName}".currencies
        WHERE currency_id = p_currency_id
          AND is_active = true
    )
    OR NOT EXISTS (
        SELECT 1
        FROM "${schemaName}".entity_status es
        JOIN "${schemaName}".entity_type et
          ON et.entity_type_id = es.entity_type_id
        WHERE es.entity_status_id = p_status_id
          AND et.entity_type_code = 'SUBSCRIPTION_PLAN'
          AND es.is_active = true
    ) THEN
        RAISE EXCEPTION 'Invalid subscription plan currency or status'
            USING ERRCODE = '22023';
    END IF;

    SELECT st.status_code INTO STRICT v_requested_status_code
    FROM "${schemaName}".entity_status es
    JOIN "${schemaName}".statuses st ON st.status_id = es.status_id
    WHERE es.entity_status_id = p_status_id;
    -- An active subscription plan requires an active parent membership.
    IF v_parent_status_code IS DISTINCT FROM 'ACTIVE'
    AND v_requested_status_code = 'ACTIVE' THEN
        RAISE EXCEPTION
            'Subscription plan cannot be activated unless its membership is active'
            USING ERRCODE = '22023';
    END IF;

    -- An explicitly inactive membership must have only inactive plans.
    IF v_parent_status_code = 'INACTIVE'
    AND v_requested_status_code <> 'INACTIVE' THEN
        RAISE EXCEPTION
            'Subscription plans must be inactive while their membership is inactive'
            USING ERRCODE = '22023';
    END IF;

    IF p_override_minor IS NULL THEN
        IF p_override_currency IS NOT NULL OR p_override_decimal_places IS NOT NULL THEN
            RAISE EXCEPTION 'An override requires an amount' USING ERRCODE = '22023';
        END IF;
    ELSIF p_override_minor NOT BETWEEN 0 AND 9007199254740991 OR NOT EXISTS (
        SELECT 1 FROM "${schemaName}".currencies c
         WHERE c.currency_id = p_currency_id AND c.is_active
           AND c.currency_code = p_override_currency AND c.decimal_places = p_override_decimal_places
    ) THEN
        RAISE EXCEPTION 'Savings override must use the plan currency and precision' USING ERRCODE = '22023';
    END IF;

    IF p_create THEN
        -- Allocate using the persisted parent code, not the caller's draft.
        LOOP
            v_attempt := v_attempt + 1;
            IF v_attempt > 100 THEN
                RAISE EXCEPTION 'Unable to allocate a unique subscription plan code'
                    USING ERRCODE = '23505';
            END IF;
            v_seq := "${schemaName}".next_business_sequence('SUBSCRIPTION_PLAN', p_membership_product_id);
            v_code := v_membership_code || '_SPL_' || "${schemaName}".business_name_fragment(p_name)
                || '_' || lpad(v_seq::text, greatest(3, length(v_seq::text)), '0');
            IF length(v_code) > 64 THEN
                RAISE EXCEPTION 'Generated subscription plan code exceeds 64 characters' USING ERRCODE = '22023';
            END IF;
            EXIT WHEN NOT EXISTS (
                SELECT 1 FROM "${schemaName}".subscription_plans
                WHERE subscription_plan_code = v_code
            );
        END LOOP;

        INSERT INTO "${schemaName}".subscription_plans (
            subscription_plan_id,
            membership_product_id,
            subscription_plan_code,
            subscription_plan_name,
            description,
            subscription_period,
            subscription_period_unit,
            price,
            currency_id,
            subscription_plan_status_id,
            effective_date,
            expiry_date,
            potential_savings_override_minor,
            created_by,
            updated_by
        )
        VALUES (
            p_id,
            p_membership_product_id,
            v_code,
            p_name,
            p_description,
            p_period,
            p_period_unit,
            p_price,
            p_currency_id,
            p_status_id,
            p_effective_date,
            p_expiry_date,
            p_override_minor,
            p_actor_user_id,
            p_actor_user_id
        );
    ELSE
        -- A no-op must still enforce identity, lifecycle and optimistic version checks.
        PERFORM 1 FROM "${schemaName}".subscription_plans
        WHERE subscription_plan_id = p_id
          AND membership_product_id = p_membership_product_id
          AND NOT is_deleted AND version_no = p_version_no
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Subscription plan not found or changed since load'
                USING ERRCODE = '40001';
        END IF;

        UPDATE "${schemaName}".subscription_plans
        SET
            subscription_plan_name = p_name,
            description = p_description,
            subscription_period = p_period,
            subscription_period_unit = p_period_unit,
            price = p_price,
            currency_id = p_currency_id,
            subscription_plan_status_id = p_status_id,
            effective_date = p_effective_date,
            expiry_date = p_expiry_date,
            potential_savings_override_minor = p_override_minor,
            updated_at = CURRENT_TIMESTAMP,
            updated_by = p_actor_user_id,
            version_no = version_no + 1
        WHERE subscription_plan_id = p_id
          AND membership_product_id = p_membership_product_id
          AND is_deleted = false
          AND version_no = p_version_no
          AND ROW(subscription_plan_name, description, subscription_period,
                  subscription_period_unit, price, currency_id,
                  subscription_plan_status_id, effective_date, expiry_date,
                  potential_savings_override_minor)
              IS DISTINCT FROM
              ROW(p_name, p_description, p_period, p_period_unit,
                  p_price::numeric(12,2), p_currency_id, p_status_id,
                  p_effective_date, p_expiry_date, p_override_minor);
        -- Unchanged plans retain their original audit metadata and version.
    END IF;

    RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".delete_organization_membership_product(
    p_organization_id varchar, p_membership_product_id varchar,
    p_actor_user_id varchar
)
RETURNS boolean LANGUAGE plpgsql AS $function$
DECLARE
    v_inactive_membership_status varchar;
    v_inactive_plan_status varchar;
BEGIN
    IF NOT "${schemaName}".can_administer_organization(p_organization_id, p_actor_user_id) THEN
        RAISE EXCEPTION 'Actor cannot administer organization' USING ERRCODE = '42501';
    END IF;
    SELECT es.entity_status_id INTO STRICT v_inactive_membership_status
    FROM "${schemaName}".entity_status es
    JOIN "${schemaName}".entity_type et ON et.entity_type_id = es.entity_type_id
    JOIN "${schemaName}".statuses st ON st.status_id = es.status_id
    WHERE et.entity_type_code = 'MEMBERSHIP_PRODUCT' AND st.status_code = 'INACTIVE'
      AND es.is_active = true;
    SELECT es.entity_status_id INTO STRICT v_inactive_plan_status
    FROM "${schemaName}".entity_status es
    JOIN "${schemaName}".entity_type et ON et.entity_type_id = es.entity_type_id
    JOIN "${schemaName}".statuses st ON st.status_id = es.status_id
    WHERE et.entity_type_code = 'SUBSCRIPTION_PLAN' AND st.status_code = 'INACTIVE'
      AND es.is_active = true;
    UPDATE "${schemaName}".membership_products SET
        product_status_id = v_inactive_membership_status,
        is_deleted = true, updated_at = CURRENT_TIMESTAMP,
        updated_by = p_actor_user_id, version_no = version_no + 1
    WHERE membership_product_id = p_membership_product_id
      AND organization_id = p_organization_id AND is_deleted = false;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Membership product not found in organization' USING ERRCODE = 'P0002';
    END IF;
    -- Parent row is locked by the preceding UPDATE; all changes are atomic.
    UPDATE "${schemaName}".subscription_plans SET
        subscription_plan_status_id = v_inactive_plan_status,
        is_deleted = true, updated_at = CURRENT_TIMESTAMP,
        updated_by = p_actor_user_id, version_no = version_no + 1
    WHERE membership_product_id = p_membership_product_id
      AND (NOT is_deleted OR subscription_plan_status_id IS DISTINCT FROM v_inactive_plan_status);
    RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".delete_organization_subscription_plan(
    p_organization_id varchar, p_membership_product_id varchar,
    p_plan_id varchar, p_actor_user_id varchar
)
RETURNS boolean LANGUAGE plpgsql AS $function$
DECLARE
    v_inactive_plan_status varchar;
BEGIN
    IF NOT "${schemaName}".can_administer_organization(p_organization_id, p_actor_user_id) THEN
        RAISE EXCEPTION 'Actor cannot administer organization' USING ERRCODE = '42501';
    END IF;
    PERFORM 1 FROM "${schemaName}".membership_products
    WHERE membership_product_id = p_membership_product_id
      AND organization_id = p_organization_id AND NOT is_deleted
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Membership product not found in organization' USING ERRCODE = 'P0002';
    END IF;
    SELECT es.entity_status_id INTO STRICT v_inactive_plan_status
    FROM "${schemaName}".entity_status es
    JOIN "${schemaName}".entity_type et ON et.entity_type_id = es.entity_type_id
    JOIN "${schemaName}".statuses st ON st.status_id = es.status_id
    WHERE et.entity_type_code = 'SUBSCRIPTION_PLAN' AND st.status_code = 'INACTIVE'
      AND es.is_active = true;
    UPDATE "${schemaName}".subscription_plans sp SET
        subscription_plan_status_id = v_inactive_plan_status,
        is_deleted = true, updated_at = CURRENT_TIMESTAMP,
        updated_by = p_actor_user_id, version_no = sp.version_no + 1
    WHERE sp.subscription_plan_id = p_plan_id
      AND sp.membership_product_id = p_membership_product_id
      AND sp.is_deleted = false;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Subscription plan not found in organization' USING ERRCODE = 'P0002';
    END IF;
    RETURN true;
END;
$function$;

-- W343 revised: current membership + plan eligibility, without a customer app
-- update. Reuse existing functions; preserve signatures, return types and grants.
-- Source baseline: W057 get_customer_join_plan_ids; W325F discovery projection.
-- The current purchase quote already enforces these lifecycle predicates (W091).
CREATE OR REPLACE FUNCTION "${schemaName}".get_customer_join_plan_ids(p_organization_id varchar)
RETURNS TABLE (id varchar) LANGUAGE sql STABLE AS $function$
    SELECT sp.subscription_plan_id
    FROM "${schemaName}".subscription_plans sp
    JOIN "${schemaName}".membership_products mp ON mp.membership_product_id = sp.membership_product_id
    JOIN "${schemaName}".entity_status es ON es.entity_status_id = sp.subscription_plan_status_id
    JOIN "${schemaName}".statuses st ON st.status_id = es.status_id
    JOIN "${schemaName}".entity_status mes ON mes.entity_status_id = mp.product_status_id
    JOIN "${schemaName}".statuses mst ON mst.status_id = mes.status_id
    WHERE mp.organization_id = p_organization_id
      AND NOT sp.is_deleted AND NOT mp.is_deleted
      AND es.is_active AND mes.is_active
      AND st.status_code = 'ACTIVE' AND mst.status_code = 'ACTIVE'
      AND sp.effective_date <= CURRENT_DATE
      AND (sp.expiry_date IS NULL OR sp.expiry_date >= CURRENT_DATE)
      AND mp.effective_date <= CURRENT_DATE
      AND (mp.expiry_date IS NULL OR mp.expiry_date >= CURRENT_DATE)
    ORDER BY sp.subscription_plan_id;
$function$;

-- Keep product eligibility in sync with the authoritative joinable-plan list.
-- This also ensures no product without an eligible plan is returned to join APIs.
CREATE OR REPLACE FUNCTION "${schemaName}".get_customer_join_membership_ids(p_organization_id varchar)
RETURNS TABLE (id varchar) LANGUAGE sql STABLE AS $function$
    SELECT mp.membership_product_id
    FROM "${schemaName}".membership_products mp
    WHERE mp.organization_id = p_organization_id
      AND EXISTS (
          SELECT 1
          FROM "${schemaName}".get_customer_join_plan_ids(p_organization_id) eligible
          JOIN "${schemaName}".subscription_plans sp ON sp.subscription_plan_id = eligible.id
          WHERE sp.membership_product_id = mp.membership_product_id
      )
    ORDER BY mp.tier_sequence NULLS LAST, mp.membership_product_name;
$function$;

-- Keep the public catalog contract, content, branding and savings projection
-- from W325F. Only membership/plan availability is intersected with live data.
-- The immutable published release is not rewritten by lifecycle operations.
CREATE OR REPLACE FUNCTION "${schemaName}".get_customer_discoverable_organization(p_organization_id character varying)
 RETURNS TABLE("organizationId" character varying, "detailJson" text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}"
AS $function$
WITH candidate AS (
    SELECT o.organization_id, cer.snapshot_data
      FROM "${schemaName}".organization o
      JOIN "${schemaName}".entity_status oes
        ON oes.entity_status_id = o.organization_status_id
      JOIN "${schemaName}".statuses os ON os.status_id = oes.status_id
      JOIN "${schemaName}".customer_experience_release cer
        ON cer.customer_experience_release_id = o.published_customer_experience_release_id
       AND cer.is_deleted = false
      JOIN "${schemaName}".entity_status ces
        ON ces.entity_status_id = cer.release_status_id
      JOIN "${schemaName}".statuses cs ON cs.status_id = ces.status_id
     WHERE o.organization_id = p_organization_id
       AND o.is_deleted = false
       AND os.status_code = 'ACTIVE'
       AND cs.status_code = 'PUBLISHED'
),
-- Match the plan to its actual parent as well as to the current organization.
-- A previously published but now inactive/deleted/expired plan is not joinable.
live_eligible_plans AS MATERIALIZED (
    SELECT sp.subscription_plan_id, sp.membership_product_id
      FROM candidate c
      CROSS JOIN LATERAL "${schemaName}".get_customer_join_plan_ids(c.organization_id) eligible
      JOIN "${schemaName}".subscription_plans sp
        ON sp.subscription_plan_id = eligible.id
),
eligible_products AS (
    SELECT c.organization_id, c.snapshot_data, product
      FROM candidate c
      CROSS JOIN LATERAL jsonb_array_elements(
          COALESCE(c.snapshot_data -> 'membershipProducts', '[]'::jsonb)
      ) product
      JOIN "${schemaName}".statuses mps
        ON mps.status_id = product ->> 'productStatusId'
     WHERE mps.status_code = 'ACTIVE'
       AND NOT COALESCE((product ->> 'isDeleted')::boolean, false)
       AND COALESCE(NULLIF(product ->> 'effectiveDate', '')::date, CURRENT_DATE) <= CURRENT_DATE
       AND COALESCE(NULLIF(product ->> 'expiryDate', '')::date, CURRENT_DATE) >= CURRENT_DATE
       AND EXISTS (
           SELECT 1
             FROM jsonb_array_elements(COALESCE(product -> 'plans', '[]'::jsonb)) plan
             JOIN "${schemaName}".statuses sps
               ON sps.status_id = plan ->> 'subscriptionPlanStatusId'
             JOIN live_eligible_plans live
               ON live.subscription_plan_id = plan ->> 'id'
              AND live.membership_product_id = product ->> 'id'
            WHERE sps.status_code = 'ACTIVE'
              AND NOT COALESCE((plan ->> 'isDeleted')::boolean, false)
              AND COALESCE(NULLIF(plan ->> 'effectiveDate', '')::date, CURRENT_DATE) <= CURRENT_DATE
              AND COALESCE(NULLIF(plan ->> 'expiryDate', '')::date, CURRENT_DATE) >= CURRENT_DATE
       )
)
SELECT c.organization_id,
       jsonb_build_object(
           'organization', jsonb_build_object(
               'id', c.snapshot_data #> '{organization,id}',
               'name', c.snapshot_data #> '{organization,name}',
               'displayName', c.snapshot_data #> '{organization,displayName}',
               'website', c.snapshot_data #> '{organization,website}',
               'primaryEmail', c.snapshot_data #> '{organization,primaryEmail}',
               'primaryPhone', c.snapshot_data #> '{organization,primaryPhone}'
           ),
           'publishedExperience', jsonb_build_object(
               'configuration', jsonb_build_object(
                   'templateId', c.snapshot_data #> '{configuration,templateId}',
                   'identity', c.snapshot_data #> '{configuration,identity}',
                   'branding', c.snapshot_data #> '{configuration,branding}',
                   'customerExperience', c.snapshot_data #> '{configuration,customerExperience}',
                   'localization', c.snapshot_data #> '{configuration,localization}'
               ),
               'template', jsonb_build_object(
                   'id', c.snapshot_data #> '{template,id}',
                   'sections', c.snapshot_data #> '{template,sections}',
                   'supportedCardStyles', c.snapshot_data #> '{template,supportedCardStyles}'
               ),
               'definition', c.snapshot_data #> '{customerExperience,experienceDefinition}',
               'organizationBranding', jsonb_build_object(
                   'logoUrl', c.snapshot_data #> '{organizationBranding,logoUrl}',
                   'darkThemeLogoUrl', c.snapshot_data #> '{organizationBranding,darkThemeLogoUrl}',
                   'faviconUrl', c.snapshot_data #> '{organizationBranding,faviconUrl}',
                   'splashScreenImageUrl', c.snapshot_data #> '{organizationBranding,splashScreenImageUrl}',
                   'tagline', c.snapshot_data #> '{organizationBranding,tagline}',
                   'heroImageUrl', c.snapshot_data #> '{organizationBranding,heroImageUrl}',
                   'primaryColor', c.snapshot_data #> '{organizationBranding,primaryColor}',
                   'secondaryColor', c.snapshot_data #> '{organizationBranding,secondaryColor}',
                   'accentColor', c.snapshot_data #> '{organizationBranding,accentColor}',
                   'backgroundColor', c.snapshot_data #> '{organizationBranding,backgroundColor}',
                   'textColor', c.snapshot_data #> '{organizationBranding,textColor}',
                    'announcementEnabled', c.snapshot_data #> '{organizationBranding,announcementEnabled}',
                    'announcementMessage', c.snapshot_data #> '{organizationBranding,announcementMessage}',
                    'announcementStyle', c.snapshot_data #> '{organizationBranding,announcementStyle}',
                    'announcementBackgroundColor', c.snapshot_data #> '{organizationBranding,announcementBackgroundColor}',
                    'announcementTextColor', c.snapshot_data #> '{organizationBranding,announcementTextColor}',
                    'announcementLinkUrl', c.snapshot_data #> '{organizationBranding,announcementLinkUrl}',
                    'announcementStartsAt', c.snapshot_data #> '{organizationBranding,announcementStartsAt}',
                    'announcementEndsAt', c.snapshot_data #> '{organizationBranding,announcementEndsAt}',
                    'announcementConfiguration', c.snapshot_data #> '{organizationBranding,announcementConfiguration}',
                    'themeExperience', c.snapshot_data #> '{organizationBranding,themeExperience}'
               ),
               'organizationDetails', jsonb_build_object(
                   'aboutOrganization', c.snapshot_data #> '{organizationDetails,aboutOrganization}',
                   'supportEmail', c.snapshot_data #> '{organizationDetails,supportEmail}',
                   'supportPhone', c.snapshot_data #> '{organizationDetails,supportPhone}'
               )
           ),
           'membershipProducts', COALESCE((
               SELECT jsonb_agg(jsonb_build_object(
                   'id', product -> 'id',
                   'membershipProductName', product -> 'membershipProductName',
                   'displayName', product -> 'displayName',
                   'tier', product -> 'tier',
                   'tierSequence', product -> 'tierSequence',
                   'description', product -> 'description',
                   'benefitIds', COALESCE(product -> 'benefitIds', '[]'::jsonb),
                   'plans', COALESCE((
                       SELECT jsonb_agg(jsonb_build_object(
                           'id', plan -> 'id',
                           'subscriptionPlanName', plan -> 'subscriptionPlanName',
                           'subscriptionPlanCode', plan -> 'subscriptionPlanCode',
                           'description', plan -> 'description',
                           'subscriptionPeriod', plan -> 'subscriptionPeriod',
                           'subscriptionPeriodUnit', plan -> 'subscriptionPeriodUnit',
                           'price', plan -> 'price',
                           'potentialSavings', plan -> 'potentialSavings'
                       ) ORDER BY plan ->> 'subscriptionPlanName')
                       FROM jsonb_array_elements(COALESCE(product -> 'plans', '[]'::jsonb)) plan
                       JOIN "${schemaName}".statuses sps
                         ON sps.status_id = plan ->> 'subscriptionPlanStatusId'
                       JOIN live_eligible_plans live
                         ON live.subscription_plan_id = plan ->> 'id'
                        AND live.membership_product_id = product ->> 'id'
                      WHERE sps.status_code = 'ACTIVE'
                        AND NOT COALESCE((plan ->> 'isDeleted')::boolean, false)
                        AND COALESCE(NULLIF(plan ->> 'effectiveDate', '')::date, CURRENT_DATE) <= CURRENT_DATE
                        AND COALESCE(NULLIF(plan ->> 'expiryDate', '')::date, CURRENT_DATE) >= CURRENT_DATE
                   ), '[]'::jsonb)
               ) ORDER BY NULLIF(product ->> 'tierSequence', '')::integer NULLS LAST,
                            product ->> 'membershipProductName')
                 FROM eligible_products ep
                WHERE ep.organization_id = c.organization_id
           ), '[]'::jsonb),
           'benefits', COALESCE((
               SELECT jsonb_agg(jsonb_build_object(
                   'id', benefit -> 'id', 'benefitName', benefit -> 'benefitName',
                   'advertisedSavings', benefit -> 'advertisedSavings',
                   'displayName', benefit -> 'displayName', 'description', benefit -> 'description',
                   'disclaimerText', benefit -> 'disclaimerText', 'benefitTypeId', benefit -> 'benefitTypeId',
                   'imageUrl', benefit -> 'imageUrl',
                   'products', COALESCE(benefit -> 'products', '[]'::jsonb)
               ) ORDER BY benefit ->> 'benefitName')
                 FROM jsonb_array_elements(COALESCE(c.snapshot_data -> 'benefits', '[]'::jsonb)) benefit
           ), '[]'::jsonb),
           'benefitUsageRules', COALESCE((
               SELECT jsonb_agg(jsonb_build_object(
                   'id', rule -> 'id', 'benefitId', rule -> 'benefitId',
                   'ruleName', rule -> 'ruleName', 'frequencyType', rule -> 'frequencyType',
                   'frequencyInterval', rule -> 'frequencyInterval', 'usageLimit', rule -> 'usageLimit',
                   'windowStartTime', rule -> 'windowStartTime', 'windowEndTime', rule -> 'windowEndTime',
                   'applicableDays', COALESCE(rule -> 'applicableDays', '[]'::jsonb), 'timeZone', rule -> 'timeZone'
               ) ORDER BY rule ->> 'ruleName')
                 FROM jsonb_array_elements(COALESCE(c.snapshot_data -> 'benefitUsageRules', '[]'::jsonb)) rule
           ), '[]'::jsonb),
           'offers', COALESCE((
               SELECT jsonb_agg(jsonb_build_object(
                   'advertisedSavings', offer -> 'advertisedSavings',
                   'id', offer -> 'id', 'offerName', offer -> 'offerName',
                   'description', offer -> 'description', 'promotionImageUrl', offer -> 'promotionImageUrl',
                   'badgeText', offer -> 'badgeText', 'availabilityText', offer -> 'availabilityText',
                   'disclaimerText', offer -> 'disclaimerText', 'membershipProductId', offer -> 'membershipProductId',
                   'products', COALESCE(offer -> 'products', '[]'::jsonb),
                   'discountPercentage', offer -> 'discountPercentage', 'ctaLabel', offer -> 'ctaLabel'
               ) ORDER BY offer ->> 'offerName')
                 FROM jsonb_array_elements(COALESCE(c.snapshot_data -> 'offers', '[]'::jsonb)) offer
           ), '[]'::jsonb),
           'offerUsageRules', COALESCE((
               SELECT jsonb_agg(jsonb_build_object(
                   'id', rule -> 'id', 'offerId', rule -> 'offerId',
                   'ruleName', rule -> 'ruleName', 'frequencyType', rule -> 'frequencyType',
                   'frequencyInterval', rule -> 'frequencyInterval', 'usageLimit', rule -> 'usageLimit',
                   'windowStartTime', rule -> 'windowStartTime', 'windowEndTime', rule -> 'windowEndTime',
                   'applicableDays', COALESCE(rule -> 'applicableDays', '[]'::jsonb), 'timeZone', rule -> 'timeZone'
               ) ORDER BY rule ->> 'ruleName')
                 FROM jsonb_array_elements(COALESCE(c.snapshot_data -> 'offerUsageRules', '[]'::jsonb)) rule
           ), '[]'::jsonb),
           'stores', COALESCE((
               SELECT jsonb_agg(jsonb_build_object(
                   'id', store -> 'id', 'name', store -> 'name',
                   'address', jsonb_build_object(
                       'line1', store #> '{address,line1}',
                       'city', store #> '{address,city}'
                   )
               ) ORDER BY store ->> 'name')
                 FROM jsonb_array_elements(COALESCE(c.snapshot_data -> 'stores', '[]'::jsonb)) store
           ), '[]'::jsonb)
       )::text
  FROM candidate c;
$function$;
