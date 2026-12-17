-- W342: Restore W085 database-owned immutable membership and plan codes.
-- Based on effective DEV definitions supplied 2026-12-08 (W121/W298).
-- Existing signatures, ownership, grants, validation and savings fields retained.
-- No new functions, tables, triggers, wrappers or changes to historical rows.
-- p_code remains in both signatures solely for caller compatibility.

-- One-time counter reconciliation; do not rewrite business codes.
-- Block concurrent writes to these two tables while reconciling and replacing
-- the functions. Run as the migration owner in a single Liquibase transaction.
LOCK TABLE "${schemaName}".membership_products, "${schemaName}".subscription_plans
    IN SHARE ROW EXCLUSIVE MODE;

INSERT INTO "${schemaName}".business_code_sequence AS seq
    (sequence_type, scope_key, current_value, updated_at)
SELECT 'MEMBERSHIP_PRODUCT', mp.organization_id,
       MAX(substring(upper(mp.membership_product_code)
           FROM '(?:-MEMBERSHIP-|_MPR_[A-Z0-9]{4}_)([0-9]+)(?:-ARCHIVED)?$')::bigint),
       CURRENT_TIMESTAMP
FROM "${schemaName}".membership_products mp
GROUP BY mp.organization_id
HAVING MAX(substring(upper(mp.membership_product_code)
           FROM '(?:-MEMBERSHIP-|_MPR_[A-Z0-9]{4}_)([0-9]+)(?:-ARCHIVED)?$')) IS NOT NULL
ON CONFLICT (sequence_type, scope_key) DO UPDATE
SET current_value = GREATEST(seq.current_value, EXCLUDED.current_value),
    updated_at = CURRENT_TIMESTAMP
WHERE seq.current_value < EXCLUDED.current_value;

INSERT INTO "${schemaName}".business_code_sequence AS seq
    (sequence_type, scope_key, current_value, updated_at)
SELECT 'SUBSCRIPTION_PLAN', sp.membership_product_id,
       MAX(substring(upper(sp.subscription_plan_code)
           FROM '(?:-PLAN-|_SPL_[A-Z0-9]{4}_)([0-9]+)(?:-ARCHIVED)?$')::bigint),
       CURRENT_TIMESTAMP
FROM "${schemaName}".subscription_plans sp
GROUP BY sp.membership_product_id
HAVING MAX(substring(upper(sp.subscription_plan_code)
           FROM '(?:-PLAN-|_SPL_[A-Z0-9]{4}_)([0-9]+)(?:-ARCHIVED)?$')) IS NOT NULL
ON CONFLICT (sequence_type, scope_key) DO UPDATE
SET current_value = GREATEST(seq.current_value, EXCLUDED.current_value),
    updated_at = CURRENT_TIMESTAMP
WHERE seq.current_value < EXCLUDED.current_value;

CREATE OR REPLACE FUNCTION "${schemaName}".save_organization_membership_product(p_organization_id character varying, p_id character varying, p_code character varying, p_name character varying, p_display_name character varying, p_category_id character varying, p_type_id character varying, p_tier character varying, p_tier_sequence integer, p_description character varying, p_status_id character varying, p_effective_date date, p_expiry_date date, p_version_no integer, p_actor_user_id character varying, p_create boolean)
 RETURNS boolean
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_org_code varchar(64);
    v_code text;
    v_seq bigint;
    v_attempt integer := 0;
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
            p_display_name,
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
            display_name = p_display_name,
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
BEGIN
    IF NOT "${schemaName}".can_administer_organization(
        p_organization_id,
        p_actor_user_id
    ) THEN
        RAISE EXCEPTION 'Actor cannot administer organization'
            USING ERRCODE = '42501';
    END IF;

    SELECT mp.membership_product_code INTO v_membership_code
    FROM "${schemaName}".membership_products mp
    WHERE mp.membership_product_id = p_membership_product_id
      AND mp.organization_id = p_organization_id
      AND mp.is_deleted = false;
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
          AND version_no = p_version_no;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Subscription plan not found or changed since load'
                USING ERRCODE = '40001';
        END IF;
    END IF;

    RETURN true;
END;
$function$;
