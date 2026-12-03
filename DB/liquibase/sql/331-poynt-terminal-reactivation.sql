CREATE OR REPLACE FUNCTION
"${schemaName}".organization_save_poynt_terminal_binding(
    p_organization_id varchar,
    p_integration_id varchar,
    p_binding_id varchar,
    p_store_id varchar,
    p_device_name varchar,
    p_poynt_store_id varchar,
    p_poynt_terminal_id varchar,
    p_active boolean,
    p_actor_user_id varchar,
    p_create boolean
)
RETURNS varchar
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, "${schemaName}"
AS $function$

DECLARE
    v_binding poynt_terminal_bindings%ROWTYPE;
    v_device pos_devices%ROWTYPE;
    v_business_id varchar;
    v_config_store_id varchar;
    v_catalog_id varchar;
    v_actor varchar;

BEGIN

    -- 1. Validate organization administration permission.

    IF NOT can_administer_organization(
        p_organization_id,
        p_actor_user_id
    ) THEN
        RAISE EXCEPTION
            'Organization terminal binding management is not permitted'
            USING ERRCODE = '42501';
    END IF;


    -- 2. Preserve existing deactivation functionality.

    IF p_create IS FALSE
       AND p_active IS FALSE
       AND p_binding_id IS NOT NULL THEN

        PERFORM organization_deactivate_poynt_terminal_binding(
            p_organization_id,
            p_integration_id,
            p_binding_id,
            p_actor_user_id
        );

        RETURN p_binding_id;

    END IF;


    -- 3. Continue blocking new or unvalidated assignments.

    IF p_create IS DISTINCT FROM FALSE
       OR p_active IS DISTINCT FROM TRUE
       OR NULLIF(btrim(p_binding_id), '') IS NULL THEN

        RAISE EXCEPTION
            'Use validated Poynt terminal discovery before saving a terminal assignment'
            USING ERRCODE = '22023';

    END IF;


    -- 4. Obtain the organization audit identity.

    v_actor := commerce_actor_organization_user(
        p_organization_id,
        p_actor_user_id
    );


    -- 5. Serialize changes to the store terminal configuration.

    PERFORM pg_advisory_xact_lock(
        hashtextextended(
            'poynt-store-catalog:'
            || p_organization_id || ':'
            || p_integration_id || ':'
            || p_store_id,
            0
        )
    );


    -- 6. Validate and lock the integration configuration.

    SELECT
        c.provider_business_id
    INTO
        v_business_id
    FROM integration_configurations i
    JOIN commerce_provider_catalog_configurations c
      ON c.integration_configuration_id =
         i.integration_configuration_id
     AND c.organization_id = i.organization_id
     AND NOT c.is_deleted
    JOIN entity_status es
      ON es.entity_status_id = i.integration_status_id
    JOIN statuses st
      ON st.status_id = es.status_id
    WHERE i.organization_id = p_organization_id
      AND i.integration_configuration_id = p_integration_id
      AND upper(i.provider) = 'POYNT'
      AND NOT i.is_deleted
      AND st.status_code = 'ACTIVE'
      AND c.connection_status = 'VERIFIED'
      AND c.credential_status = 'CONFIGURED'
      AND NULLIF(btrim(c.provider_business_id), '') IS NOT NULL
    FOR UPDATE OF i, c;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'An active and verified Poynt integration is required for terminal reactivation'
            USING ERRCODE = '22023';
    END IF;


    -- 7. Validate the original Memgine Store.

    PERFORM 1
    FROM stores s
    JOIN entity_status es
      ON es.entity_status_id = s.store_status_id
    JOIN statuses st
      ON st.status_id = es.status_id
    WHERE s.store_id = p_store_id
      AND s.organization_id = p_organization_id
      AND NOT s.is_deleted
      AND st.status_code = 'ACTIVE'
    FOR UPDATE OF s;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'An active Memgine Store is required'
            USING ERRCODE = '22023';
    END IF;


    -- 8. Load and lock the original binding.

    SELECT b.*
    INTO v_binding
    FROM poynt_terminal_bindings b
    WHERE b.poynt_terminal_binding_id = p_binding_id
      AND b.organization_id = p_organization_id
      AND b.integration_configuration_id = p_integration_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'Original Poynt terminal binding not found'
            USING ERRCODE = 'P0002';
    END IF;


    -- 9. Load and lock the associated POS device.

    SELECT d.*
    INTO v_device
    FROM pos_devices d
    WHERE d.pos_device_id = v_binding.pos_device_id
      AND d.organization_id = p_organization_id
    FOR UPDATE;

    IF NOT FOUND OR v_device.is_deleted THEN
        RAISE EXCEPTION
            'Original POS device is unavailable'
            USING ERRCODE = '22023';
    END IF;


    -- 10. Reactivation cannot change the original assignment.

    IF v_binding.store_id IS DISTINCT FROM p_store_id
       OR v_device.store_id IS DISTINCT FROM p_store_id
       OR v_binding.poynt_business_id
          IS DISTINCT FROM v_business_id
       OR v_binding.poynt_store_id
          IS DISTINCT FROM btrim(p_poynt_store_id)
       OR v_binding.poynt_terminal_id
          IS DISTINCT FROM btrim(p_poynt_terminal_id)
       OR v_device.device_name
          IS DISTINCT FROM btrim(p_device_name) THEN

        RAISE EXCEPTION
            'Terminal assignment has changed. Use validated Poynt terminal discovery'
            USING ERRCODE = '22023';

    END IF;


    -- 11. Verify the persisted store/catalogue association.

    SELECT
        sc.poynt_store_id,
        sc.effective_catalog_id
    INTO
        v_config_store_id,
        v_catalog_id
    FROM poynt_store_catalog_configurations sc
    WHERE sc.organization_id = p_organization_id
      AND sc.integration_configuration_id = p_integration_id
      AND sc.store_id = p_store_id
    FOR UPDATE;

    IF NOT FOUND
       OR NULLIF(btrim(v_catalog_id), '') IS NULL
       OR v_config_store_id
          IS DISTINCT FROM v_binding.poynt_store_id THEN

        RAISE EXCEPTION
            'Original verified Poynt Store catalogue configuration is unavailable or inconsistent'
            USING ERRCODE = '22023';

    END IF;


    -- 12. Prevent conflicting active bindings
    -- within the same integration.

    IF EXISTS (
        SELECT 1
        FROM poynt_terminal_bindings b
        WHERE b.integration_configuration_id = p_integration_id
          AND b.poynt_terminal_id = v_binding.poynt_terminal_id
          AND b.poynt_terminal_binding_id <> p_binding_id
          AND NOT b.is_deleted
    ) THEN

        RAISE EXCEPTION
            'Poynt terminal already has another registered binding in this integration'
            USING ERRCODE = '23505';

    END IF;


    -- 13. Prevent conflicting POS device bindings.

    IF EXISTS (
        SELECT 1
        FROM poynt_terminal_bindings b
        WHERE b.pos_device_id = v_device.pos_device_id
          AND b.poynt_terminal_binding_id <> p_binding_id
          AND NOT b.is_deleted
    ) THEN

        RAISE EXCEPTION
            'POS device already has another active binding'
            USING ERRCODE = '23505';

    END IF;


    -- 14. Reject inconsistent nondeleted bindings
    -- within the same store configuration.

    IF EXISTS (
        SELECT 1
        FROM poynt_terminal_bindings b
        WHERE b.organization_id = p_organization_id
          AND b.integration_configuration_id = p_integration_id
          AND b.store_id = p_store_id
          AND b.poynt_terminal_binding_id <> p_binding_id
          AND NOT b.is_deleted
          AND (
              b.poynt_business_id
                  IS DISTINCT FROM v_business_id
              OR b.poynt_store_id
                  IS DISTINCT FROM v_config_store_id
          )
    ) THEN

        RAISE EXCEPTION
            'Existing terminal bindings conflict with the verified store configuration'
            USING ERRCODE = '22023';

    END IF;


    -- 15. Idempotent response if already active.

    IF NOT v_binding.is_deleted
       AND v_device.revoked_at IS NULL THEN

        RETURN p_binding_id;

    END IF;


    -- 16. Restore the original POS device.

    UPDATE pos_devices
    SET revoked_at = NULL,
        updated_at = CURRENT_TIMESTAMP,
        updated_by = v_actor,
        version_no = version_no + 1
    WHERE pos_device_id = v_device.pos_device_id
      AND organization_id = p_organization_id
      AND NOT is_deleted;


    -- 17. Restore the original terminal binding.

    UPDATE poynt_terminal_bindings
    SET is_deleted = FALSE
    WHERE poynt_terminal_binding_id = p_binding_id
      AND organization_id = p_organization_id
      AND integration_configuration_id = p_integration_id;


    RETURN p_binding_id;

END;

$function$;