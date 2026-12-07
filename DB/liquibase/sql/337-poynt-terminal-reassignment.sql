-- W337-B: released Poynt terminal reassignment and remote payment safeguards.
-- Based on the current DEV function definitions. Forward only.

CREATE OR REPLACE FUNCTION "${schemaName}".organization_save_poynt_store_terminal_assignment(p_organization_id character varying, p_integration_id character varying, p_store_id character varying, p_poynt_store_id character varying, p_catalog_id character varying, p_catalog_name character varying, p_terminal_id character varying, p_device_name character varying, p_actor_user_id character varying, p_verified_bindings jsonb)
 RETURNS character varying
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}"
AS $function$
DECLARE
    v_business_id varchar(128);
    v_actor varchar(64);
    v_binding_id varchar(64);
    v_pos_device_id varchar(64);
    v_token_hash char(64);
    v_device_revoked_at timestamptz;
    v_existing_binding_found boolean := false;
    v_existing_config poynt_store_catalog_configurations%ROWTYPE;
BEGIN
    IF NOT can_administer_organization(p_organization_id, p_actor_user_id) THEN
        RAISE EXCEPTION 'Organization terminal binding management is not permitted' USING ERRCODE = '42501';
    END IF;
    IF p_verified_bindings IS NULL OR jsonb_typeof(p_verified_bindings) <> 'array' THEN
        RAISE EXCEPTION 'Verified terminal binding snapshot is required' USING ERRCODE = '22023';
    END IF;
    v_actor := commerce_actor_organization_user(p_organization_id, p_actor_user_id);
    PERFORM pg_advisory_xact_lock(
        hashtextextended(
            'poynt-store-catalog:' || p_organization_id || ':' || p_integration_id || ':' || p_store_id,
            0
        )
    );
    PERFORM 1 FROM integration_configurations i
      JOIN commerce_provider_catalog_configurations c ON c.integration_configuration_id=i.integration_configuration_id AND c.organization_id=i.organization_id AND NOT c.is_deleted
     WHERE i.organization_id=p_organization_id AND i.integration_configuration_id=p_integration_id
       AND upper(i.provider)='POYNT' AND NOT i.is_deleted AND c.connection_status='VERIFIED'
       AND NULLIF(btrim(c.provider_business_id),'') IS NOT NULL
     FOR UPDATE OF i;
    IF NOT FOUND THEN RAISE EXCEPTION 'Verified Poynt integration is required' USING ERRCODE='23503'; END IF;
    SELECT provider_business_id INTO v_business_id FROM commerce_provider_catalog_configurations WHERE integration_configuration_id=p_integration_id AND organization_id=p_organization_id AND NOT is_deleted FOR UPDATE;
    IF NULLIF(btrim(p_store_id),'') IS NULL OR NULLIF(btrim(p_poynt_store_id),'') IS NULL OR NULLIF(btrim(p_catalog_id),'') IS NULL OR NULLIF(btrim(p_terminal_id),'') IS NULL OR NULLIF(btrim(p_device_name),'') IS NULL THEN
        RAISE EXCEPTION 'Validated Poynt store, catalog and terminal are required' USING ERRCODE='22023';
    END IF;
    PERFORM 1 FROM stores s
      JOIN entity_status es ON es.entity_status_id=s.store_status_id
      JOIN statuses st ON st.status_id=es.status_id
      WHERE s.store_id=p_store_id AND s.organization_id=p_organization_id AND NOT s.is_deleted
        AND st.status_code='ACTIVE' FOR UPDATE OF s;
    IF NOT FOUND THEN RAISE EXCEPTION 'Memgine store does not belong to the organization' USING ERRCODE='22023'; END IF;
    PERFORM 1
      FROM poynt_terminal_bindings b
      JOIN pos_devices d ON d.pos_device_id = b.pos_device_id
     WHERE b.organization_id = p_organization_id
       AND b.integration_configuration_id = p_integration_id
       AND b.store_id = p_store_id
       AND NOT b.is_deleted
     ORDER BY b.poynt_terminal_binding_id
     FOR UPDATE OF b, d;
    -- The provider verification occurs before this transaction. Treat its binding
    -- list as an exact set: duplicates, omissions, and additions are all stale.
    IF EXISTS (
        WITH verified AS (
            SELECT *
            FROM jsonb_to_recordset(p_verified_bindings) AS snapshot(
                "bindingId" varchar,
                "posDeviceId" varchar,
                "terminalId" varchar,
                "poyntBusinessId" varchar,
                "poyntStoreId" varchar,
                "catalogId" varchar,
                active boolean
            )
        )
        SELECT 1
        FROM verified
        WHERE NULLIF(btrim("bindingId"), '') IS NULL
        UNION ALL
        SELECT 1
        FROM verified
        GROUP BY "bindingId"
        HAVING count(*) <> 1
    ) THEN
        RAISE EXCEPTION 'Terminal bindings changed during provider verification' USING ERRCODE = '40001';
    END IF;

    -- Every current nondeleted binding must have exactly one verified snapshot row.
    IF EXISTS (
        WITH verified AS (
            SELECT *
            FROM jsonb_to_recordset(p_verified_bindings) AS snapshot(
                "bindingId" varchar,
                "posDeviceId" varchar,
                "terminalId" varchar,
                "poyntBusinessId" varchar,
                "poyntStoreId" varchar,
                "catalogId" varchar,
                active boolean
            )
        ), current_bindings AS (
            SELECT b.poynt_terminal_binding_id
            FROM poynt_terminal_bindings b
            WHERE b.organization_id = p_organization_id
              AND b.integration_configuration_id = p_integration_id
              AND b.store_id = p_store_id
              AND NOT b.is_deleted
        )
        SELECT 1
        FROM current_bindings current_binding
        LEFT JOIN verified
          ON verified."bindingId" = current_binding.poynt_terminal_binding_id
        GROUP BY current_binding.poynt_terminal_binding_id
        HAVING count(verified."bindingId") <> 1
    ) THEN
        RAISE EXCEPTION 'Terminal bindings changed during provider verification' USING ERRCODE = '40001';
    END IF;

    -- Every snapshot row must identify one current binding in this exact scope.
    IF EXISTS (
        WITH verified AS (
            SELECT *
            FROM jsonb_to_recordset(p_verified_bindings) AS snapshot(
                "bindingId" varchar,
                "posDeviceId" varchar,
                "terminalId" varchar,
                "poyntBusinessId" varchar,
                "poyntStoreId" varchar,
                "catalogId" varchar,
                active boolean
            )
        )
        SELECT 1
        FROM verified
        LEFT JOIN poynt_terminal_bindings b
          ON b.poynt_terminal_binding_id = verified."bindingId"
         AND b.organization_id = p_organization_id
         AND b.integration_configuration_id = p_integration_id
         AND b.store_id = p_store_id
         AND NOT b.is_deleted
        WHERE b.poynt_terminal_binding_id IS NULL
    ) THEN
        RAISE EXCEPTION 'Terminal bindings changed during provider verification' USING ERRCODE = '40001';
    END IF;

    IF EXISTS (
        WITH verified AS (
            SELECT *
            FROM jsonb_to_recordset(p_verified_bindings) AS snapshot(
                "bindingId" varchar,
                "posDeviceId" varchar,
                "terminalId" varchar,
                "poyntBusinessId" varchar,
                "poyntStoreId" varchar,
                "catalogId" varchar,
                active boolean
            )
        )
        SELECT 1
        FROM verified
        JOIN poynt_terminal_bindings b
          ON b.poynt_terminal_binding_id = verified."bindingId"
         AND b.organization_id = p_organization_id
         AND b.integration_configuration_id = p_integration_id
         AND b.store_id = p_store_id
         AND NOT b.is_deleted
        JOIN pos_devices d ON d.pos_device_id = b.pos_device_id
        WHERE verified.active IS DISTINCT FROM (
                  NOT b.is_deleted
              AND NOT d.is_deleted
              AND d.revoked_at IS NULL
              )
           OR verified."catalogId" IS DISTINCT FROM btrim(p_catalog_id)
           OR b.pos_device_id IS DISTINCT FROM verified."posDeviceId"
           OR b.poynt_terminal_id IS DISTINCT FROM verified."terminalId"
           OR b.poynt_business_id IS DISTINCT FROM verified."poyntBusinessId"
           OR b.poynt_store_id IS DISTINCT FROM verified."poyntStoreId"
           OR b.is_deleted
           OR d.is_deleted
           OR d.revoked_at IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'Terminal bindings changed during provider verification' USING ERRCODE = '40001';
    END IF;
    SELECT * INTO v_existing_config FROM poynt_store_catalog_configurations
     WHERE organization_id=p_organization_id AND integration_configuration_id=p_integration_id AND store_id=p_store_id FOR UPDATE;
    IF v_existing_config.id IS NOT NULL
       AND (v_existing_config.poynt_store_id IS DISTINCT FROM btrim(p_poynt_store_id)
            OR v_existing_config.effective_catalog_id IS DISTINCT FROM btrim(p_catalog_id)) THEN
        RAISE EXCEPTION 'Memgine store already has a different verified Poynt store or catalog' USING ERRCODE='23505';
    END IF;
    IF EXISTS (
        SELECT 1
        FROM poynt_terminal_bindings b
        WHERE b.organization_id = p_organization_id
          AND b.integration_configuration_id = p_integration_id
          AND b.store_id = p_store_id
          AND NOT b.is_deleted
          AND (
              btrim(b.poynt_business_id) IS DISTINCT FROM btrim(v_business_id)
              OR btrim(b.poynt_store_id) IS DISTINCT FROM btrim(p_poynt_store_id)
          )
    ) THEN
        RAISE EXCEPTION 'Existing terminal bindings are inconsistent with the verified Poynt Store configuration' USING ERRCODE='22023';
    END IF;
    IF EXISTS (SELECT 1 FROM poynt_terminal_bindings b WHERE b.integration_configuration_id=p_integration_id AND b.poynt_terminal_id=btrim(p_terminal_id) AND NOT b.is_deleted AND b.store_id<>p_store_id) THEN
        RAISE EXCEPTION 'Poynt terminal is already bound to another Memgine store' USING ERRCODE='23505';
    END IF;
    SELECT b.poynt_terminal_binding_id, b.pos_device_id, d.revoked_at
      INTO v_binding_id, v_pos_device_id, v_device_revoked_at
      FROM poynt_terminal_bindings b
      JOIN pos_devices d ON d.pos_device_id = b.pos_device_id
     WHERE b.integration_configuration_id = p_integration_id
       AND b.poynt_terminal_id = btrim(p_terminal_id)
       AND NOT b.is_deleted
     FOR UPDATE OF b, d;
    v_existing_binding_found := FOUND;

    IF v_existing_binding_found AND (
        v_device_revoked_at IS NOT NULL
        OR EXISTS (
            SELECT 1
            FROM poynt_terminal_bindings b
            WHERE b.poynt_terminal_binding_id = v_binding_id
              AND (b.organization_id <> p_organization_id OR b.store_id <> p_store_id)
        )
    ) THEN
        RAISE EXCEPTION 'Existing Poynt terminal binding requires explicit reconciliation or activation' USING ERRCODE='22023';
    END IF;
    IF NOT v_existing_binding_found THEN
        -- The integration row lock serializes assignment and explicit reactivation.
        -- Historical bindings and devices remain unchanged.
        PERFORM 1 FROM poynt_terminal_bindings b
         WHERE b.integration_configuration_id = p_integration_id
           AND b.poynt_terminal_id = btrim(p_terminal_id)
         ORDER BY b.poynt_terminal_binding_id FOR UPDATE OF b;
        PERFORM 1 FROM pos_devices d
         WHERE EXISTS (SELECT 1 FROM poynt_terminal_bindings b
             WHERE b.integration_configuration_id = p_integration_id
               AND b.poynt_terminal_id = btrim(p_terminal_id)
               AND b.pos_device_id = d.pos_device_id)
         ORDER BY d.pos_device_id FOR UPDATE OF d;

        IF EXISTS (
            SELECT 1 FROM poynt_terminal_bindings b
            LEFT JOIN pos_devices d ON d.pos_device_id = b.pos_device_id
            WHERE b.integration_configuration_id = p_integration_id
              AND b.poynt_terminal_id = btrim(p_terminal_id)
              AND (b.is_deleted IS DISTINCT FROM TRUE
                   OR b.organization_id IS DISTINCT FROM p_organization_id
                   OR b.poynt_business_id IS DISTINCT FROM btrim(v_business_id)
                   OR d.pos_device_id IS NULL
                   OR d.organization_id IS DISTINCT FROM b.organization_id
                   OR d.store_id IS DISTINCT FROM b.store_id
                   OR d.revoked_at IS NULL)
        ) THEN
            RAISE EXCEPTION 'Existing Poynt terminal binding requires explicit reconciliation or activation' USING ERRCODE='22023';
        END IF;
        -- Same-store restoration is an explicit reactivation, not a new device.
        IF EXISTS (
            SELECT 1 FROM poynt_terminal_bindings b
            WHERE b.integration_configuration_id = p_integration_id
              AND b.poynt_terminal_id = btrim(p_terminal_id)
              AND b.store_id = p_store_id
        ) THEN
            RAISE EXCEPTION 'Existing Poynt terminal binding requires explicit reconciliation or activation' USING ERRCODE='22023';
        END IF;
        IF EXISTS (
            SELECT 1 FROM commerce_provider_payment_attempts a
            JOIN commerce_transactions t ON t.commerce_transaction_id = a.commerce_transaction_id
            WHERE t.organization_id = p_organization_id
              AND (EXISTS (SELECT 1 FROM poynt_terminal_bindings b
                      WHERE b.integration_configuration_id = p_integration_id
                        AND b.poynt_terminal_id = btrim(p_terminal_id)
                        AND b.pos_device_id = a.target_pos_device_id)
                   OR (t.integration_configuration_id = p_integration_id
                       AND a.provider_business_id = v_business_id
                       AND a.provider_device_id = btrim(p_terminal_id)))
              AND (a.provider_status IS NULL
                   OR a.provider_status IN ('DISPATCHING','DISPATCHED','RECEIVED','STARTED')
                   OR (a.provider_status = 'SUCCEEDED' AND t.status IS DISTINCT FROM 'COMPLETED')
                   OR t.status IN ('PROVIDER_IN_PROGRESS','PROVIDER_SUCCEEDED'))
        ) THEN
            RAISE EXCEPTION 'This terminal has an unresolved payment. Complete or reconcile it before reassigning.' USING ERRCODE='23505';
        END IF;
    END IF;

    INSERT INTO poynt_store_catalog_configurations(
        organization_id, integration_configuration_id, store_id, poynt_store_id,
        effective_catalog_id, effective_catalog_name, created_by, updated_by
    ) VALUES(
        p_organization_id, p_integration_id, p_store_id, btrim(p_poynt_store_id),
        btrim(p_catalog_id), NULLIF(btrim(p_catalog_name), ''), v_actor, v_actor
    ) ON CONFLICT (organization_id, integration_configuration_id, store_id) DO UPDATE
        SET effective_catalog_name = EXCLUDED.effective_catalog_name,
            updated_at = CURRENT_TIMESTAMP,
            updated_by = v_actor,
            version_no = poynt_store_catalog_configurations.version_no + 1
      WHERE EXCLUDED.effective_catalog_name IS NOT NULL
        AND poynt_store_catalog_configurations.effective_catalog_name
            IS DISTINCT FROM EXCLUDED.effective_catalog_name;
    IF v_binding_id IS NOT NULL THEN
        RETURN v_binding_id;
    END IF;
    v_binding_id:=generate_runtime_id('PTB'); v_pos_device_id:=generate_runtime_id('POS');
    v_token_hash:=(md5(gen_random_uuid()::text || random()::text)||md5(clock_timestamp()::text || gen_random_uuid()::text))::char(64);
    INSERT INTO pos_devices(pos_device_id,organization_id,store_id,device_name,device_token_hash,created_by,updated_by) VALUES(v_pos_device_id,p_organization_id,p_store_id,btrim(p_device_name),v_token_hash,v_actor,v_actor);
    INSERT INTO poynt_terminal_bindings(poynt_terminal_binding_id,pos_device_id,organization_id,store_id,poynt_business_id,poynt_store_id,poynt_terminal_id,integration_configuration_id,created_by)
    VALUES(v_binding_id,v_pos_device_id,p_organization_id,p_store_id,btrim(v_business_id),btrim(p_poynt_store_id),btrim(p_terminal_id),p_integration_id,v_actor);
    RETURN v_binding_id;
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".organization_deactivate_poynt_terminal_binding(p_organization_id character varying, p_integration_id character varying, p_binding_id character varying, p_actor_user_id character varying)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}"
AS $function$
DECLARE v_pos_device_id varchar(64);
BEGIN
    IF NOT can_administer_organization(p_organization_id, p_actor_user_id) THEN
        RAISE EXCEPTION 'Organization terminal binding management is not permitted' USING ERRCODE = '42501';
    END IF;
    SELECT b.pos_device_id INTO v_pos_device_id FROM poynt_terminal_bindings b
    JOIN integration_configurations i ON i.integration_configuration_id = b.integration_configuration_id
      AND i.organization_id = b.organization_id AND upper(i.provider) = 'POYNT' AND NOT i.is_deleted
    WHERE b.poynt_terminal_binding_id = p_binding_id AND b.organization_id = p_organization_id
      AND b.integration_configuration_id = p_integration_id FOR UPDATE OF b;
    IF NOT FOUND THEN RAISE EXCEPTION 'Poynt terminal binding not found' USING ERRCODE = 'P0002'; END IF;
    -- Binding row is already locked; lock the device before checking attempts.
    PERFORM 1 FROM pos_devices d WHERE d.pos_device_id = v_pos_device_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Original POS device is unavailable' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (
        SELECT 1 FROM commerce_provider_payment_attempts a
        JOIN commerce_transactions t ON t.commerce_transaction_id = a.commerce_transaction_id
        WHERE a.target_pos_device_id = v_pos_device_id
          AND (a.provider_status IS NULL
               OR a.provider_status IN ('DISPATCHING','DISPATCHED','RECEIVED','STARTED')
               OR (a.provider_status = 'SUCCEEDED' AND t.status IS DISTINCT FROM 'COMPLETED')
               OR t.status IN ('PROVIDER_IN_PROGRESS','PROVIDER_SUCCEEDED'))
    ) THEN
        RAISE EXCEPTION 'This terminal has an unresolved payment. Complete or reconcile it before releasing the terminal.' USING ERRCODE = '23505';
    END IF;
    UPDATE poynt_terminal_bindings SET is_deleted = true WHERE poynt_terminal_binding_id = p_binding_id
      AND organization_id = p_organization_id AND integration_configuration_id = p_integration_id;
    UPDATE pos_devices SET revoked_at = COALESCE(revoked_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP,
        updated_by = p_actor_user_id, version_no = version_no + 1 WHERE pos_device_id = v_pos_device_id;
    RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".platform_deactivate_poynt_terminal_binding(p_integration_id character varying, p_binding_id character varying, p_actor_user_id character varying)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}"
AS $function$
DECLARE
    v_pos_device_id varchar(64);
BEGIN
    IF NOT rbac_has_capability(p_actor_user_id, NULL, 'PLATFORM_ADMIN_ACCESS') THEN
        RAISE EXCEPTION 'Platform terminal binding management is not permitted' USING ERRCODE = '42501';
    END IF;

    SELECT b.pos_device_id
    INTO v_pos_device_id
    FROM poynt_terminal_bindings b
    JOIN integration_configurations i
      ON i.integration_configuration_id = b.integration_configuration_id
     AND i.organization_id = b.organization_id
     AND upper(i.provider) = 'POYNT'
     AND NOT i.is_deleted
    WHERE b.poynt_terminal_binding_id = p_binding_id
      AND b.integration_configuration_id = p_integration_id
    FOR UPDATE OF b;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Poynt terminal binding not found' USING ERRCODE = 'P0002';
    END IF;

    -- Binding row is already locked; lock the device before checking attempts.
    PERFORM 1 FROM pos_devices d WHERE d.pos_device_id = v_pos_device_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Original POS device is unavailable' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (
        SELECT 1 FROM commerce_provider_payment_attempts a
        JOIN commerce_transactions t ON t.commerce_transaction_id = a.commerce_transaction_id
        WHERE a.target_pos_device_id = v_pos_device_id
          AND (a.provider_status IS NULL
               OR a.provider_status IN ('DISPATCHING','DISPATCHED','RECEIVED','STARTED')
               OR (a.provider_status = 'SUCCEEDED' AND t.status IS DISTINCT FROM 'COMPLETED')
               OR t.status IN ('PROVIDER_IN_PROGRESS','PROVIDER_SUCCEEDED'))
    ) THEN
        RAISE EXCEPTION 'This terminal has an unresolved payment. Complete or reconcile it before releasing the terminal.' USING ERRCODE = '23505';
    END IF;
    UPDATE poynt_terminal_bindings
    SET is_deleted = true
    WHERE poynt_terminal_binding_id = p_binding_id
      AND integration_configuration_id = p_integration_id;

    UPDATE pos_devices
    SET revoked_at = COALESCE(revoked_at, CURRENT_TIMESTAMP),
        updated_at = CURRENT_TIMESTAMP,
        updated_by = p_actor_user_id,
        version_no = version_no + 1
    WHERE pos_device_id = v_pos_device_id;

    RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".commerce_begin_remote_terminal_payment(p_organization_id character varying, p_transaction_id character varying, p_pos_device_id character varying, p_reference_id character varying, p_actor_user_id character varying)
 RETURNS TABLE("alreadyDispatched" boolean, "integrationConfigurationId" character varying, "providerOrderId" character varying, "amountMinor" bigint, "currencyCode" character varying, "providerBusinessId" character varying, "providerStoreId" character varying, "providerDeviceId" character varying, "providerReferenceId" character varying)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}"
AS $function$
DECLARE
    t commerce_transactions%ROWTYPE;
    v_actor varchar(64);
    a commerce_provider_payment_attempts%ROWTYPE;
BEGIN
    IF NULLIF(btrim(p_organization_id), '') IS NULL
       OR NULLIF(btrim(p_transaction_id), '') IS NULL
       OR NULLIF(btrim(p_pos_device_id), '') IS NULL
       OR NULLIF(btrim(p_reference_id), '') IS NULL
       OR NULLIF(btrim(p_actor_user_id), '') IS NULL
    THEN
        RAISE EXCEPTION 'Invalid remote payment request'
            USING ERRCODE = '22023';
    END IF;

    IF length(p_reference_id) > 160 THEN
        RAISE EXCEPTION 'Remote payment reference is too long'
            USING ERRCODE = '22023';
    END IF;

    SELECT *
    INTO t
    FROM commerce_transactions
    WHERE commerce_transaction_id = p_transaction_id
      AND NOT is_deleted
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Commerce transaction not found'
            USING ERRCODE = 'P0002';
    END IF;

    IF t.organization_id IS DISTINCT FROM p_organization_id THEN
        RAISE EXCEPTION 'Commerce transaction does not belong to organization'
            USING ERRCODE = '22023';
    END IF;

    v_actor :=
        commerce_actor_organization_user(
            t.organization_id,
            p_actor_user_id
        );

    /*
     * An existing active remote attempt suppresses duplicate dispatch.
     *
     * The Commerce transaction must still be PROVIDER_IN_PROGRESS.
     * Otherwise the persisted attempt and transaction are inconsistent
     * and should not silently block a legitimate future retry.
     */
    SELECT *
    INTO a
    FROM commerce_provider_payment_attempts
    WHERE commerce_transaction_id = t.commerce_transaction_id
      AND payment_channel = 'REMOTE_TERMINAL'
      AND provider_status IN (
          'DISPATCHING',
          'DISPATCHED',
          'RECEIVED',
          'STARTED'
      )
    ORDER BY created_at DESC
    LIMIT 1
    FOR UPDATE;

    IF FOUND THEN
        IF t.status IS DISTINCT FROM 'PROVIDER_IN_PROGRESS' THEN
            RAISE EXCEPTION
                'Active remote payment attempt conflicts with transaction state'
                USING ERRCODE = '23505';
        END IF;

        RETURN QUERY
        SELECT
            true,
            t.integration_configuration_id,
            t.provider_order_id,
            t.total_minor,
            t.currency_code,
            a.provider_business_id,
            a.provider_store_id,
            a.provider_device_id,
            a.provider_reference_id;

        RETURN;
    END IF;

    /*
     * Explicit NULL-safe readiness validation.
     */
    IF t.status IS DISTINCT FROM 'ORDER_CREATED'
       OR NULLIF(btrim(t.provider_order_id), '') IS NULL
       OR t.total_minor IS NULL
       OR t.total_minor <= 0
       OR t.currency_code IS NULL
       OR t.currency_code !~ '^[A-Z]{3}$'
       OR NULLIF(btrim(t.integration_configuration_id), '') IS NULL
    THEN
        RAISE EXCEPTION
            'Commerce transaction is not ready for remote payment'
            USING ERRCODE = '23505';
    END IF;

    /*
     * Resolve the actual registered terminal server-side.
     *
     * Never trust the browser for provider business/store/device IDs.
     */
    SELECT
        b.poynt_business_id,
        b.poynt_store_id,
        b.poynt_terminal_id
    INTO
        a.provider_business_id,
        a.provider_store_id,
        a.provider_device_id
    FROM poynt_terminal_bindings b
    JOIN pos_devices d
      ON d.pos_device_id = b.pos_device_id
    WHERE b.pos_device_id = p_pos_device_id
      AND b.organization_id = t.organization_id
      AND b.store_id IS NOT DISTINCT FROM t.store_id
      AND NOT b.is_deleted
      AND NOT d.is_deleted
      AND b.integration_configuration_id = t.integration_configuration_id
      AND d.organization_id = t.organization_id
      AND d.store_id IS NOT DISTINCT FROM t.store_id
      AND d.revoked_at IS NULL
      FOR UPDATE OF b;

    -- Serialize with terminal release, and recheck the device after the binding lock.
    IF FOUND THEN
        PERFORM 1 FROM pos_devices d
         WHERE d.pos_device_id = p_pos_device_id
           AND d.organization_id = t.organization_id
           AND d.store_id IS NOT DISTINCT FROM t.store_id
           AND NOT d.is_deleted AND d.revoked_at IS NULL
         FOR UPDATE OF d;
    END IF;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Registered Poynt terminal is unavailable'
            USING ERRCODE = '22023';
    END IF;

    /*
     * businessId and deviceId are mandatory for the targeted
     * Payment Bridge request.
     *
     * storeId is intentionally allowed to remain NULL because
     * Payment Bridge can operate without it.
     */
    IF NULLIF(btrim(a.provider_business_id), '') IS NULL
       OR NULLIF(btrim(a.provider_device_id), '') IS NULL
    THEN
        RAISE EXCEPTION
            'Registered Poynt terminal configuration is incomplete'
            USING ERRCODE = '22023';
    END IF;

    INSERT INTO commerce_provider_payment_attempts(
        commerce_provider_payment_attempt_id,
        commerce_transaction_id,
        provider_status,
        amount_minor,
        currency_code,
        created_by,
        payment_channel,
        provider_reference_id,
        target_pos_device_id,
        provider_business_id,
        provider_store_id,
        provider_device_id
    )
    VALUES(
        generate_runtime_id('CPA'),
        t.commerce_transaction_id,
        'DISPATCHING',
        t.total_minor,
        t.currency_code,
        v_actor,
        'REMOTE_TERMINAL',
        p_reference_id,
        p_pos_device_id,
        a.provider_business_id,
        a.provider_store_id,
        a.provider_device_id
    );

    UPDATE commerce_transactions
    SET
        status = 'PROVIDER_IN_PROGRESS',
        failure_code = NULL,
        failure_message = NULL,
        updated_at = CURRENT_TIMESTAMP,
        updated_by = v_actor,
        version_no = version_no + 1
    WHERE commerce_transaction_id = t.commerce_transaction_id;

    RETURN QUERY
    SELECT
        false,
        t.integration_configuration_id,
        t.provider_order_id,
        t.total_minor,
        t.currency_code,
        a.provider_business_id,
        a.provider_store_id,
        a.provider_device_id,
        p_reference_id;
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".commerce_begin_counter_remote_terminal_payment(p_organization_id character varying, p_transaction_id character varying, p_pos_device_id character varying, p_reference_id character varying, p_actor_user_id character varying)
 RETURNS TABLE("alreadyDispatched" boolean, "integrationConfigurationId" character varying, "providerOrderId" character varying, "amountMinor" bigint, "currencyCode" character varying, "providerBusinessId" character varying, "providerStoreId" character varying, "providerDeviceId" character varying, "providerReferenceId" character varying)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}"
AS $function$
DECLARE
    t commerce_transactions%ROWTYPE;
    v_actor varchar(64);
    a commerce_provider_payment_attempts%ROWTYPE;
    v_payment_intent_id varchar(64);
    v_payment_attempt_id varchar(64);
BEGIN
    SELECT * INTO t
      FROM commerce_transactions
     WHERE commerce_transaction_id=p_transaction_id
       AND organization_id=p_organization_id
       AND source_channel='COUNTER'
       AND NOT is_deleted
     FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Counter Commerce transaction not found'
            USING ERRCODE='P0002';
    END IF;

    v_actor := commerce_counter_actor_organization_user(
        p_transaction_id,
        p_actor_user_id
    );

    SELECT * INTO a
      FROM commerce_provider_payment_attempts
     WHERE commerce_transaction_id=t.commerce_transaction_id
       AND payment_channel='REMOTE_TERMINAL'
       AND provider_status IN ('DISPATCHING','DISPATCHED','RECEIVED','STARTED')
     ORDER BY created_at DESC
     LIMIT 1
     FOR UPDATE;

    IF FOUND THEN
        IF t.status IS DISTINCT FROM 'PROVIDER_IN_PROGRESS' THEN
            RAISE EXCEPTION 'Active remote payment attempt conflicts with transaction state'
                USING ERRCODE='23505';
        END IF;

        RETURN QUERY
        SELECT true,
               t.integration_configuration_id,
               t.provider_order_id,
               t.total_minor,
               t.currency_code,
               a.provider_business_id,
               a.provider_store_id,
               a.provider_device_id,
               a.provider_reference_id;
        RETURN;
    END IF;

    IF t.status IS DISTINCT FROM 'ORDER_CREATED'
       OR t.integration_configuration_id IS NULL
       OR NULLIF(btrim(t.provider_order_id),'') IS NULL
       OR t.total_minor IS NULL
       OR t.total_minor<=0
       OR t.currency_code !~ '^[A-Z]{3}$' THEN
        RAISE EXCEPTION 'Counter Commerce transaction is not ready for remote payment'
            USING ERRCODE='23505';
    END IF;

    SELECT b.poynt_business_id,
           b.poynt_store_id,
           b.poynt_terminal_id
      INTO a.provider_business_id,
           a.provider_store_id,
           a.provider_device_id
      FROM poynt_terminal_bindings b
      JOIN pos_devices d
        ON d.pos_device_id=b.pos_device_id
     WHERE b.pos_device_id=p_pos_device_id
       AND b.organization_id=t.organization_id
       AND b.store_id IS NOT DISTINCT FROM t.store_id
       AND NOT b.is_deleted
       AND NOT d.is_deleted
       AND b.integration_configuration_id = t.integration_configuration_id
       AND d.organization_id = t.organization_id
       AND d.store_id IS NOT DISTINCT FROM t.store_id
       AND d.revoked_at IS NULL
       FOR UPDATE OF b;

    -- Serialize with terminal release, and recheck the device after the binding lock.
    IF FOUND THEN
        PERFORM 1 FROM pos_devices d
         WHERE d.pos_device_id = p_pos_device_id
           AND d.organization_id = t.organization_id
           AND d.store_id IS NOT DISTINCT FROM t.store_id
           AND NOT d.is_deleted AND d.revoked_at IS NULL
         FOR UPDATE OF d;
    END IF;

    IF NOT FOUND
       OR NULLIF(btrim(a.provider_business_id),'') IS NULL
       OR NULLIF(btrim(a.provider_device_id),'') IS NULL THEN
        RAISE EXCEPTION 'Registered Poynt terminal is unavailable'
            USING ERRCODE='22023';
    END IF;

    SELECT p.payment_intent_id
      INTO v_payment_intent_id
      FROM payment_intents p
     WHERE p.commerce_transaction_id = t.commerce_transaction_id
       AND p.organization_id = t.organization_id
       AND p.finalized_subscription_id IS NULL
     ORDER BY p.created_at DESC
     LIMIT 1
     FOR UPDATE;

    IF v_payment_intent_id IS NULL THEN
        RAISE EXCEPTION 'Correlated membership payment intent is unavailable'
            USING ERRCODE='23505';
    END IF;

    UPDATE payment_intents
       SET status = 'PROCESSING',
           failure_code = NULL,
           failure_message = NULL,
           cancelled_at = NULL,
           updated_at = CURRENT_TIMESTAMP,
           updated_by = p_actor_user_id
     WHERE payment_intent_id = v_payment_intent_id
       AND status IN ('PENDING', 'PROCESSING', 'FAILED', 'CANCELED');

    SELECT payment_attempt_id
      INTO v_payment_attempt_id
      FROM payment_attempts
     WHERE payment_intent_id = v_payment_intent_id
     ORDER BY created_at DESC
     LIMIT 1
     FOR UPDATE;

    IF v_payment_attempt_id IS NULL THEN
        RAISE EXCEPTION 'Correlated payment attempt is unavailable'
            USING ERRCODE='23505';
    END IF;

    UPDATE payment_attempts
       SET status = 'PROCESSING',
           failure_code = NULL,
           failure_message = NULL,
           processed_at = NULL
     WHERE payment_attempt_id = v_payment_attempt_id
       AND status IN ('PENDING', 'PROCESSING', 'FAILED', 'CANCELED');

    INSERT INTO commerce_provider_payment_attempts(
        commerce_provider_payment_attempt_id,
        commerce_transaction_id,
        provider_status,
        amount_minor,
        currency_code,
        created_by,
        payment_channel,
        provider_reference_id,
        target_pos_device_id,
        provider_business_id,
        provider_store_id,
        provider_device_id
    ) VALUES (
        generate_runtime_id('CPA'),
        t.commerce_transaction_id,
        'DISPATCHING',
        t.total_minor,
        t.currency_code,
        v_actor,
        'REMOTE_TERMINAL',
        p_reference_id,
        p_pos_device_id,
        a.provider_business_id,
        a.provider_store_id,
        a.provider_device_id
    );

    UPDATE commerce_transactions
       SET status='PROVIDER_IN_PROGRESS',
           failure_code=NULL,
           failure_message=NULL,
           updated_at=CURRENT_TIMESTAMP,
           updated_by=v_actor,
           version_no=version_no+1
     WHERE commerce_transaction_id=t.commerce_transaction_id;

    RETURN QUERY
    SELECT false,
           t.integration_configuration_id,
           t.provider_order_id,
           t.total_minor,
           t.currency_code,
           a.provider_business_id,
           a.provider_store_id,
           a.provider_device_id,
           p_reference_id;
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".commerce_begin_counter_redemption_remote_terminal_payment(p_organization_id character varying, p_transaction_id character varying, p_pos_device_id character varying, p_reference_id character varying, p_actor_user_id character varying)
 RETURNS TABLE("alreadyDispatched" boolean, "integrationConfigurationId" character varying, "providerOrderId" character varying, "amountMinor" bigint, "currencyCode" character varying, "providerBusinessId" character varying, "providerStoreId" character varying, "providerDeviceId" character varying, "providerReferenceId" character varying)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}"
AS $function$
DECLARE
    c commerce_transactions%ROWTYPE;
    v_actor varchar(64);
    a commerce_provider_payment_attempts%ROWTYPE;
    f fulfillments%ROWTYPE;
BEGIN
    IF NULLIF(btrim(p_reference_id), '') IS NULL
       OR length(p_reference_id) > 160 THEN
        RAISE EXCEPTION 'Invalid remote payment reference'
            USING ERRCODE = '22023';
    END IF;

    SELECT * INTO f FROM fulfillments WHERE commerce_transaction_id=p_transaction_id
        AND organization_id=p_organization_id FOR UPDATE;
    SELECT *
      INTO c
      FROM commerce_transactions
     WHERE commerce_transaction_id = p_transaction_id
       AND organization_id = p_organization_id
       AND source_channel IN ('COUNTER_REDEMPTION','CUSTOMER_FULFILLMENT')
       AND NOT is_deleted
     FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Counter redemption Commerce transaction not found'
            USING ERRCODE = 'P0002';
    END IF;

    v_actor := commerce_counter_checkout_actor_organization_user(
        p_transaction_id,
        p_actor_user_id
    );

    IF c.source_channel='COUNTER_REDEMPTION'
       AND EXISTS (
         SELECT 1 FROM commerce_transaction_redemptions x
         JOIN redemption_transaction rt USING(redemption_transaction_id)
         WHERE x.commerce_transaction_id=c.commerce_transaction_id AND NOT x.is_deleted
           AND rt.counter_verification IS NOT NULL
       ) AND f.fulfillment_id IS NULL
    THEN
       RAISE EXCEPTION 'Verified Counter order must be placed before terminal payment' USING ERRCODE='23505';
    END IF;

    IF f.fulfillment_id IS NOT NULL AND (f.cancelled_at IS NOT NULL OR f.cancellation_requested_at IS NOT NULL
      OR f.fulfilled_at IS NOT NULL OR f.store_id IS DISTINCT FROM c.store_id
          OR f.customer_user_id IS DISTINCT FROM c.customer_user_id
      OR NOT EXISTS (SELECT 1 FROM statuses s WHERE s.status_id=f.payment_timing_status_id
          AND s.status_code='PAY_AT_COUNTER')
      OR EXISTS(SELECT 1 FROM fulfillment_actions fa JOIN customer_support_requests sr ON sr.support_request_id=fa.support_reference_id
        WHERE fa.fulfillment_id=f.fulfillment_id AND sr.status NOT IN ('RESOLVED','CLOSED')))
      THEN RAISE EXCEPTION 'Terminal payment is unavailable for this order' USING ERRCODE='23505'; END IF;
    IF c.source_channel='CUSTOMER_FULFILLMENT' AND (f.fulfillment_id IS NULL
        OR c.currency_code IS DISTINCT FROM 'CAD'
      OR f.effective_policy_snapshot->>'counterPaymentProvider' IS DISTINCT FROM 'POYNT'
      OR f.effective_policy_snapshot->>'counterPaymentIntegrationId' IS DISTINCT FROM c.integration_configuration_id
      OR NOT EXISTS (SELECT 1 FROM fulfillment_actions fa JOIN statuses s ON s.status_id=fa.action_type_status_id
        WHERE fa.fulfillment_id=f.fulfillment_id AND s.status_code='COLLECTION_AUTHORIZED'
          AND fa.action_details->>'storeId'=c.store_id AND fa.action_details->>'customerId'=c.customer_user_id
          AND fa.action_at+interval '15 minutes'>clock_timestamp() AT TIME ZONE 'UTC'
          AND counter_order_operator(c.organization_id,c.store_id,(fa.action_details->>'staffId')::varchar,
              fa.actor_user_id) IS NOT NULL))
      THEN RAISE EXCEPTION 'Verify the customer before terminal payment' USING ERRCODE='23505'; END IF;
    IF f.fulfillment_id IS NULL AND EXISTS (SELECT 1 FROM fulfillments WHERE commerce_transaction_id=p_transaction_id)
      THEN RAISE EXCEPTION 'The order changed. Refresh before taking payment' USING ERRCODE='23505'; END IF;

    SELECT *
      INTO a
      FROM commerce_provider_payment_attempts
     WHERE commerce_transaction_id = c.commerce_transaction_id
       AND payment_channel = 'REMOTE_TERMINAL'
       AND provider_status IN (
           'DISPATCHING',
           'DISPATCHED',
           'RECEIVED',
           'STARTED'
       )
     ORDER BY created_at DESC
     LIMIT 1
     FOR UPDATE;

    IF FOUND THEN
        IF c.status IS DISTINCT FROM 'PROVIDER_IN_PROGRESS' THEN
            RAISE EXCEPTION 'Active remote payment attempt conflicts with transaction state'
                USING ERRCODE = '23505';
        END IF;

        RETURN QUERY
        SELECT
            true,
            c.integration_configuration_id,
            c.provider_order_id,
            c.total_minor,
            c.currency_code,
            a.provider_business_id,
            a.provider_store_id,
            a.provider_device_id,
            a.provider_reference_id;
        RETURN;
    END IF;

    IF f.fulfillment_id IS NOT NULL AND counter_order_collection_payment(
      c.organization_id,c.store_id,c.customer_user_id,c.commerce_transaction_id,
          'PAY_AT_COUNTER') IS DISTINCT FROM 'PAYMENT_REQUIRED'
      THEN RAISE EXCEPTION 'Order payment requires reconciliation' USING ERRCODE='23505'; END IF;

    IF c.status IS DISTINCT FROM 'ORDER_CREATED'
       OR c.integration_configuration_id IS NULL
       OR NULLIF(btrim(c.provider_order_id), '') IS NULL
       OR c.total_minor IS NULL
       OR c.total_minor <= 0
       OR c.currency_code IS NULL
       OR c.currency_code !~ '^[A-Z]{3}$' THEN
        RAISE EXCEPTION 'Counter redemption Commerce transaction is not ready for remote payment'
            USING ERRCODE = '23505';
    END IF;

    SELECT
        b.poynt_business_id,
        b.poynt_store_id,
        b.poynt_terminal_id
      INTO
        a.provider_business_id,
        a.provider_store_id,
        a.provider_device_id
      FROM poynt_terminal_bindings b
      JOIN pos_devices d
        ON d.pos_device_id = b.pos_device_id
     WHERE b.pos_device_id = p_pos_device_id
       AND b.organization_id = c.organization_id
       AND b.store_id IS NOT DISTINCT FROM c.store_id
       AND NOT b.is_deleted
       AND NOT d.is_deleted
       AND b.integration_configuration_id = c.integration_configuration_id
       AND d.organization_id = c.organization_id
       AND d.store_id IS NOT DISTINCT FROM c.store_id
       AND d.revoked_at IS NULL
       FOR UPDATE OF b;

    -- Serialize with terminal release, and recheck the device after the binding lock.
    IF FOUND THEN
        PERFORM 1 FROM pos_devices d
         WHERE d.pos_device_id = p_pos_device_id
           AND d.organization_id = c.organization_id
           AND d.store_id IS NOT DISTINCT FROM c.store_id
           AND NOT d.is_deleted AND d.revoked_at IS NULL
         FOR UPDATE OF d;
    END IF;

    IF NOT FOUND
       OR NULLIF(btrim(a.provider_business_id), '') IS NULL
       OR NULLIF(btrim(a.provider_device_id), '') IS NULL THEN
        RAISE EXCEPTION 'Registered Poynt terminal is unavailable'
            USING ERRCODE = '22023';
    END IF;

    INSERT INTO commerce_provider_payment_attempts(
        commerce_provider_payment_attempt_id,
        commerce_transaction_id,
        provider_status,
        amount_minor,
        currency_code,
        created_by,
        payment_channel,
        provider_reference_id,
        target_pos_device_id,
        provider_business_id,
        provider_store_id,
        provider_device_id
    ) VALUES (
        generate_runtime_id('CPA'),
        c.commerce_transaction_id,
        'DISPATCHING',
        c.total_minor,
        c.currency_code,
        v_actor,
        'REMOTE_TERMINAL',
        p_reference_id,
        p_pos_device_id,
        a.provider_business_id,
        a.provider_store_id,
        a.provider_device_id
    );

    UPDATE commerce_transactions
       SET status = 'PROVIDER_IN_PROGRESS',
           failure_code = NULL,
           failure_message = NULL,
           updated_at = CURRENT_TIMESTAMP,
           updated_by = v_actor,
           version_no = version_no + 1
     WHERE commerce_transaction_id = c.commerce_transaction_id;

    RETURN QUERY
    SELECT
        false,
        c.integration_configuration_id,
        c.provider_order_id,
        c.total_minor,
        c.currency_code,
        a.provider_business_id,
        a.provider_store_id,
        a.provider_device_id,
        p_reference_id;
END;
$function$;
