CREATE TABLE "${schemaName}".commerce_catalog_lifecycle_history (
    lifecycle_action_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id varchar(64) NOT NULL REFERENCES "${schemaName}".organization(organization_id),
    product_catalog_id varchar(64) NOT NULL REFERENCES "${schemaName}".product_catalog(product_catalog_id),
    previous_product_catalog_id varchar(64) REFERENCES "${schemaName}".product_catalog(product_catalog_id),
    store_id varchar(64) REFERENCES "${schemaName}".stores(store_id),
    action_code varchar(16) NOT NULL CHECK (action_code IN ('LINK','UNLINK','REPLACE','ACTIVATE','DEACTIVATE','RESTORE')),
    actor_id varchar(64) NOT NULL REFERENCES "${schemaName}".organization_user(organization_user_id),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    review jsonb NOT NULL,
    outcome jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX ix_catalog_lifecycle_org_catalog_recorded ON "${schemaName}".commerce_catalog_lifecycle_history (organization_id,product_catalog_id,recorded_at DESC);
CREATE INDEX ix_catalog_lifecycle_org_store_recorded ON "${schemaName}".commerce_catalog_lifecycle_history (organization_id,store_id,recorded_at DESC);
REVOKE ALL ON TABLE "${schemaName}".commerce_catalog_lifecycle_history FROM PUBLIC, "${appRole}";

ALTER TABLE "${schemaName}".commerce_product_mappings
    ADD COLUMN catalog_retirement_action_id uuid REFERENCES "${schemaName}".commerce_catalog_lifecycle_history(lifecycle_action_id),
    ADD CONSTRAINT ck_commerce_mapping_catalog_retirement CHECK (catalog_retirement_action_id IS NULL OR NOT is_active);
ALTER TABLE "${schemaName}".commerce_product_snapshots
    ADD COLUMN catalog_retirement_action_id uuid REFERENCES "${schemaName}".commerce_catalog_lifecycle_history(lifecycle_action_id),
    ADD CONSTRAINT ck_commerce_snapshot_catalog_retirement CHECK (catalog_retirement_action_id IS NULL OR NOT is_active);

-- Preserve the source row and its version across unlink / restore.
ALTER TABLE "${schemaName}".commerce_store_catalog_sources
    ADD COLUMN is_active boolean NOT NULL DEFAULT true,
    ADD COLUMN is_deleted boolean NOT NULL DEFAULT false,
    ADD CONSTRAINT ck_store_catalog_source_soft_delete CHECK (NOT is_deleted OR NOT is_active);

CREATE VIEW "${schemaName}".commerce_active_store_catalog_sources AS
    SELECT * FROM "${schemaName}".commerce_store_catalog_sources
    WHERE is_active AND NOT is_deleted;
REVOKE ALL ON "${schemaName}".commerce_active_store_catalog_sources FROM PUBLIC, "${appRole}";

-- Catalogue lifecycle concurrency: organization-scoped transaction locks only.
-- Ordinary writers share the fence. Lifecycle changes exclusively own that same
-- organization's fence, then lock the affected rows and recompute the review.
-- Both modes fail fast to avoid lock-order inversions in nested stored functions.
-- No provider network call may run while a lifecycle transaction holds this fence.
CREATE FUNCTION "${schemaName}".commerce_catalog_lifecycle_lock(
    p_organization_id varchar, p_exclusive boolean
) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,"${schemaName}",pg_temp
AS $function$
DECLARE
    v_key bigint;
    v_acquired boolean;
BEGIN
    IF nullif(btrim(p_organization_id),'') IS NULL OR p_exclusive IS NULL THEN
        RAISE EXCEPTION 'Organization and catalogue lock mode are required' USING ERRCODE='22023';
    END IF;
    -- Lifecycle must see a fresh snapshot after obtaining its fence.
    IF p_exclusive AND current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') THEN
        RAISE EXCEPTION 'Catalogue lifecycle requires READ COMMITTED isolation' USING ERRCODE='25001';
    END IF;
    v_key := hashtextextended('memgine:catalog-lifecycle:${schemaName}:'||p_organization_id,0);
    IF p_exclusive THEN
        v_acquired := pg_try_advisory_xact_lock(v_key);
    ELSE
        v_acquired := pg_try_advisory_xact_lock_shared(v_key);
    END IF;
    IF NOT v_acquired THEN
        RAISE EXCEPTION 'Catalogue or transaction work is in progress for this organization; retry the operation'
            USING ERRCODE='55P03';
    END IF;
END;
$function$;
REVOKE ALL ON FUNCTION "${schemaName}".commerce_catalog_lifecycle_lock(varchar,boolean)
    FROM PUBLIC, "${appRole}";

-- Lock only the target/previous catalogue and affected Store/mapping rows.
-- All mutation entrypoints use the organization fence before taking these locks.
-- A separate row-level lock protects existing records even against code that has
-- already selected a row. NOWAIT avoids waiting on a legacy lock holder.
CREATE FUNCTION "${schemaName}".commerce_catalog_lifecycle_lock_rows(
    p_organization_id varchar,p_catalog_id varchar,p_store_id varchar
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,"${schemaName}",pg_temp
AS $function$
DECLARE
    v_catalog product_catalog%ROWTYPE;
    v_previous varchar;
    v_catalogs varchar[];
    v_stores varchar[];
    v_mapping_ids varchar[];
BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,true);
    SELECT * INTO STRICT v_catalog FROM product_catalog
     WHERE organization_id=p_organization_id AND product_catalog_id=p_catalog_id AND NOT is_deleted
     FOR NO KEY UPDATE NOWAIT;
    IF p_store_id IS NOT NULL THEN
        v_stores := ARRAY[p_store_id];
        SELECT c.product_catalog_id INTO v_previous
          FROM commerce_active_store_catalog_sources src
          JOIN poynt_store_catalog_configurations cfg USING (organization_id,integration_configuration_id,store_id)
          JOIN product_catalog c ON c.organization_id=src.organization_id
             AND c.integration_configuration_id=src.integration_configuration_id
             AND c.external_catalog_id=cfg.effective_catalog_id AND NOT c.is_deleted
         WHERE src.organization_id=p_organization_id AND src.store_id=p_store_id;
    ELSE
        SELECT ARRAY(SELECT src.store_id FROM commerce_active_store_catalog_sources src
           JOIN poynt_store_catalog_configurations cfg USING (organization_id,integration_configuration_id,store_id)
           WHERE src.organization_id=p_organization_id
             AND src.integration_configuration_id=v_catalog.integration_configuration_id
             AND cfg.effective_catalog_id=v_catalog.external_catalog_id ORDER BY src.store_id)
          INTO v_stores;
    END IF;
    v_catalogs := CASE WHEN v_previous IS NULL OR v_previous=p_catalog_id THEN ARRAY[p_catalog_id]
                       ELSE ARRAY[p_catalog_id,v_previous] END;
    PERFORM 1 FROM product_catalog c WHERE c.organization_id=p_organization_id
      AND c.product_catalog_id=ANY(v_catalogs) ORDER BY c.product_catalog_id FOR NO KEY UPDATE NOWAIT;
    PERFORM 1 FROM stores s WHERE s.organization_id=p_organization_id
      AND s.store_id=ANY(v_stores) ORDER BY s.store_id FOR NO KEY UPDATE NOWAIT;
    PERFORM 1 FROM commerce_store_catalog_sources src WHERE src.organization_id=p_organization_id
      AND src.store_id=ANY(v_stores) ORDER BY src.store_id FOR NO KEY UPDATE NOWAIT;
    PERFORM 1 FROM poynt_store_catalog_configurations cfg WHERE cfg.organization_id=p_organization_id
      AND cfg.store_id=ANY(v_stores) ORDER BY cfg.id FOR NO KEY UPDATE NOWAIT;
    PERFORM 1 FROM poynt_terminal_bindings b JOIN pos_devices d USING (pos_device_id)
      WHERE b.organization_id=p_organization_id AND d.organization_id=p_organization_id
        AND b.store_id=ANY(v_stores) AND NOT b.is_deleted AND NOT d.is_deleted
      ORDER BY b.poynt_terminal_binding_id FOR NO KEY UPDATE OF b,d NOWAIT;
    SELECT ARRAY(SELECT m.commerce_product_mapping_id
      FROM commerce_product_mappings m JOIN product_catalog c
        ON c.organization_id=m.organization_id AND c.integration_configuration_id=m.integration_configuration_id
        AND c.external_catalog_id=m.external_catalog_id
      WHERE m.organization_id=p_organization_id AND c.product_catalog_id=ANY(v_catalogs)
        AND (p_store_id IS NULL OR m.store_id IS NULL OR m.store_id=p_store_id)
        AND NOT m.is_deleted ORDER BY m.commerce_product_mapping_id) INTO v_mapping_ids;
    PERFORM 1 FROM commerce_product_mappings m WHERE m.organization_id=p_organization_id
      AND m.commerce_product_mapping_id=ANY(v_mapping_ids)
      ORDER BY m.commerce_product_mapping_id FOR NO KEY UPDATE NOWAIT;
    PERFORM 1 FROM commerce_product_snapshots s WHERE s.organization_id=p_organization_id
      AND s.commerce_product_mapping_id=ANY(v_mapping_ids) AND NOT s.is_deleted
      ORDER BY s.commerce_product_snapshot_id FOR NO KEY UPDATE NOWAIT;
    PERFORM 1 FROM product p WHERE p.organization_id=p_organization_id AND EXISTS (
      SELECT 1 FROM commerce_product_mappings m WHERE m.organization_id=p_organization_id
        AND m.commerce_product_mapping_id=ANY(v_mapping_ids) AND m.product_id=p.product_id)
      ORDER BY p.product_id FOR NO KEY UPDATE NOWAIT;
END;
$function$;
REVOKE ALL ON FUNCTION "${schemaName}".commerce_catalog_lifecycle_lock_rows(varchar,varchar,varchar)
    FROM PUBLIC, "${appRole}";

CREATE FUNCTION "${schemaName}".commerce_preview_catalog_lifecycle(
    p_organization_id varchar, p_catalog_id varchar, p_store_id varchar, p_actor_user_id varchar
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, "${schemaName}", pg_temp
AS $function$
DECLARE
    target_catalog product_catalog%ROWTYPE;
    review jsonb;
    affected_stores varchar[];
    selected_catalog varchar;
    pending jsonb;
BEGIN
    IF can_administer_organization(p_organization_id,p_actor_user_id) IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Organization catalogue management is not permitted' USING ERRCODE='42501';
    END IF;
    SELECT * INTO STRICT target_catalog FROM product_catalog
     WHERE organization_id=p_organization_id AND product_catalog_id=p_catalog_id AND NOT is_deleted;
    IF p_store_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM stores WHERE organization_id=p_organization_id AND store_id=p_store_id AND NOT is_deleted
    ) THEN
        RAISE EXCEPTION 'Store is unavailable in this organization' USING ERRCODE='23503';
    END IF;

    IF p_store_id IS NOT NULL THEN
        affected_stores := ARRAY[p_store_id];
        SELECT catalog.product_catalog_id INTO selected_catalog
          FROM commerce_active_store_catalog_sources source
          JOIN poynt_store_catalog_configurations configuration USING (organization_id,integration_configuration_id,store_id)
          JOIN product_catalog catalog USING (organization_id,integration_configuration_id)
         WHERE source.organization_id=p_organization_id AND source.store_id=p_store_id
           AND catalog.external_catalog_id=configuration.effective_catalog_id AND NOT catalog.is_deleted;
    ELSE
        SELECT ARRAY(SELECT source.store_id FROM commerce_active_store_catalog_sources source
            JOIN poynt_store_catalog_configurations configuration USING (organization_id,integration_configuration_id,store_id)
            WHERE source.organization_id=p_organization_id AND source.integration_configuration_id=target_catalog.integration_configuration_id
              AND configuration.effective_catalog_id=target_catalog.external_catalog_id ORDER BY source.store_id)
          INTO affected_stores;
    END IF;

    WITH affected_mappings AS MATERIALIZED (
        SELECT mapping.commerce_product_mapping_id, mapping.store_id
          FROM commerce_product_mappings mapping
          JOIN product_catalog catalog
            ON catalog.organization_id=mapping.organization_id
           AND catalog.integration_configuration_id=mapping.integration_configuration_id
           AND catalog.external_catalog_id=mapping.external_catalog_id
         WHERE mapping.organization_id=p_organization_id AND NOT mapping.is_deleted
           AND catalog.product_catalog_id IN (p_catalog_id,selected_catalog)
           AND (p_store_id IS NULL OR mapping.store_id IS NULL OR mapping.store_id=p_store_id)
    ), affected_commerce AS MATERIALIZED (
        SELECT commerce.commerce_transaction_id,commerce.status
          FROM commerce_transactions commerce
         WHERE commerce.organization_id=p_organization_id AND NOT commerce.is_deleted
           AND (commerce.store_id=ANY(affected_stores)
             OR EXISTS (SELECT 1 FROM commerce_transaction_lines line
                         JOIN affected_mappings mapping USING (commerce_product_mapping_id)
                        WHERE line.commerce_transaction_id=commerce.commerce_transaction_id AND NOT line.is_deleted
                          AND (p_store_id IS NULL OR commerce.store_id IS NULL)))
    ), affected_intents AS MATERIALIZED (
        SELECT intent.payment_intent_id,intent.status,intent.commerce_transaction_id,
               intent.fulfillment_checkout,commerce.status AS commerce_status
          FROM payment_intents intent
          LEFT JOIN affected_commerce commerce USING (commerce_transaction_id)
         WHERE intent.organization_id=p_organization_id
           AND (intent.store_id=ANY(affected_stores) OR commerce.commerce_transaction_id IS NOT NULL
             OR ((p_store_id IS NULL OR intent.store_id IS NULL) AND EXISTS (
                 SELECT 1 FROM affected_mappings mapping
                  WHERE (intent.fulfillment_checkout #> '{quote,lines}') @>
                    jsonb_build_array(jsonb_build_object('mappingId',mapping.commerce_product_mapping_id)))))
    )
    SELECT jsonb_build_object(
        'commerce', (SELECT count(*) FROM affected_commerce WHERE status NOT IN ('COMPLETED','CANCELLED','PROVIDER_FAILED')),
        'redemptions', (SELECT count(*) FROM redemption_transaction redemption
            WHERE redemption.organization_id=p_organization_id
              AND (redemption.status='RESERVED' OR (redemption.status='PENDING'
                   AND (redemption.expires_at IS NULL OR redemption.expires_at > CURRENT_TIMESTAMP AT TIME ZONE 'UTC')))
              AND (redemption.store_id=ANY(affected_stores) OR EXISTS (
                  SELECT 1 FROM redemption_transaction_item item
                   WHERE item.redemption_transaction_id=redemption.redemption_transaction_id
                     AND (p_store_id IS NULL OR redemption.store_id IS NULL)
                     AND (EXISTS (SELECT 1 FROM affected_mappings mapping
                         WHERE mapping.commerce_product_mapping_id=item.commerce_product_mapping_id)
                       OR (redemption.store_id IS NULL AND cardinality(affected_stores)>0 AND EXISTS (
                           SELECT 1 FROM affected_mappings mapping
                           JOIN commerce_product_mappings product_mapping USING (commerce_product_mapping_id)
                           WHERE product_mapping.product_id=item.selected_product_id
                              OR (item.selected_product_id IS NULL AND (
                                  EXISTS (SELECT 1 FROM benefit_product benefit
                                    WHERE benefit.organization_id=p_organization_id AND benefit.benefit_id=item.benefit_id
                                      AND benefit.product_id=product_mapping.product_id AND benefit.is_active AND NOT benefit.is_deleted)
                                  OR EXISTS (SELECT 1 FROM offer_product offer_link
                                    WHERE offer_link.organization_id=p_organization_id AND offer_link.offer_id=item.offer_id
                                      AND offer_link.product_id=product_mapping.product_id AND offer_link.is_active AND NOT offer_link.is_deleted)
                              )))))))),
        'fulfillments', (SELECT count(*) FROM fulfillments fulfillment
            JOIN statuses state ON state.status_id=fulfillment.fulfillment_status_id
            WHERE fulfillment.organization_id=p_organization_id AND state.status_code NOT IN ('FULFILLED','CANCELLED')
              AND (fulfillment.store_id=ANY(affected_stores) OR (p_store_id IS NULL AND EXISTS (
                  SELECT 1 FROM fulfillment_items item JOIN affected_mappings mapping USING (commerce_product_mapping_id)
                   WHERE item.fulfillment_id=fulfillment.fulfillment_id)))),
        'intents', (SELECT count(*) FROM affected_intents intent
            WHERE intent.status IN ('PENDING','PROCESSING')
               OR (intent.status='SUCCEEDED' AND intent.fulfillment_checkout IS NOT NULL
                   AND coalesce(intent.commerce_status,'DRAFT') NOT IN ('COMPLETED','CANCELLED')
                   AND NOT EXISTS (SELECT 1 FROM fulfillments fulfillment
                        WHERE fulfillment.commerce_transaction_id=intent.commerce_transaction_id))),
        'attempts', (SELECT count(*) FROM affected_commerce commerce
            JOIN commerce_provider_payment_attempts attempt USING (commerce_transaction_id)
            WHERE attempt.provider_status IS NULL
               OR attempt.provider_status IN ('DISPATCHING','DISPATCHED','RECEIVED','STARTED','PENDING','PROCESSING','UNKNOWN')
               OR (attempt.provider_status='SUCCEEDED' AND commerce.status IS DISTINCT FROM 'COMPLETED')),
        'paymentAttempts', (SELECT count(*) FROM affected_intents intent JOIN payment_attempts attempt USING (payment_intent_id)
            WHERE attempt.status IN ('PENDING','PROCESSING','UNKNOWN','INITIATED')),
        'financialExceptions', (SELECT count(*) FROM poynt_collect_financial_exceptions exception
            WHERE exception.organization_id=p_organization_id AND exception.case_status IN ('OPEN','UNDER_REVIEW')
              AND (EXISTS (SELECT 1 FROM affected_commerce commerce
                            WHERE commerce.commerce_transaction_id=exception.commerce_transaction_id)
                   OR EXISTS (SELECT 1 FROM affected_intents intent WHERE intent.payment_intent_id
                            IN (exception.payment_intent_id,exception.related_payment_intent_id)))))
      INTO pending;

    WITH operational AS MATERIALIZED (
        SELECT DISTINCT eligible.mapping_id
          FROM product_catalog catalog
          CROSS JOIN LATERAL commerce_get_operational_catalog_mappings(
              p_organization_id,catalog.integration_configuration_id,p_actor_user_id) eligible
         WHERE catalog.product_catalog_id IN (p_catalog_id,selected_catalog)
    )
    SELECT jsonb_build_object(
        'organizationId',p_organization_id,'catalogId',p_catalog_id,'active',target_catalog.is_active,
        'catalogVersion',target_catalog.version_no,'storeId',p_store_id,'selectedCatalogId',selected_catalog,
        'selectedCatalogVersion',(SELECT version_no FROM product_catalog WHERE product_catalog_id=selected_catalog),
        'providerVersions',coalesce((SELECT jsonb_agg(jsonb_build_array(provider.integration_configuration_id,
                    provider.version_no,integration.version_no) ORDER BY provider.integration_configuration_id)
              FROM commerce_provider_catalog_configurations provider
              JOIN integration_configurations integration USING (organization_id,integration_configuration_id)
             WHERE provider.organization_id=p_organization_id AND provider.integration_configuration_id IN
               (target_catalog.integration_configuration_id,
                (SELECT integration_configuration_id FROM product_catalog WHERE product_catalog_id=selected_catalog))),'[]'),
        'stores',affected_stores,'pending',pending,
        'priorAction', (SELECT lifecycle_action_id FROM commerce_catalog_lifecycle_history history
            WHERE history.organization_id=p_organization_id AND
              (history.product_catalog_id IN (p_catalog_id,selected_catalog)
               OR (p_store_id IS NOT NULL AND history.store_id=p_store_id))
            ORDER BY recorded_at DESC,lifecycle_action_id DESC LIMIT 1),
        'sources', coalesce((SELECT jsonb_agg(jsonb_build_array(source.store_id,
                    source.integration_configuration_id,source.version_no,source.is_active,source.is_deleted) ORDER BY source.store_id)
              FROM commerce_active_store_catalog_sources source WHERE source.organization_id=p_organization_id
                 AND source.store_id=ANY(affected_stores)),'[]'),
        'configurations', coalesce((SELECT jsonb_agg(jsonb_build_array(configuration.id,configuration.store_id,
                    configuration.effective_catalog_id,configuration.version_no) ORDER BY configuration.id)
              FROM poynt_store_catalog_configurations configuration WHERE configuration.organization_id=p_organization_id
                 AND configuration.store_id=ANY(affected_stores)),'[]'),
        'terminals', coalesce((SELECT jsonb_agg(jsonb_build_array(binding.poynt_terminal_binding_id,
                    binding.pos_device_id,binding.poynt_terminal_id,binding.poynt_store_id,binding.poynt_business_id,
                    binding.integration_configuration_id,device.version_no)
                    ORDER BY binding.poynt_terminal_binding_id)
              FROM poynt_terminal_bindings binding JOIN pos_devices device USING (pos_device_id)
             WHERE binding.organization_id=p_organization_id AND binding.store_id=ANY(affected_stores)
               AND NOT binding.is_deleted AND NOT device.is_deleted AND device.revoked_at IS NULL),'[]'),
        'mappings', coalesce((SELECT jsonb_agg(jsonb_build_object(
                    'id',mapping.commerce_product_mapping_id,'version',mapping.version_no,'productId',mapping.product_id,
                    'storeId',mapping.store_id,'externalCatalogId',mapping.external_catalog_id,'active',mapping.is_active,
                    'retiredBy',mapping.catalog_retirement_action_id,'removed',mapping.is_deleted,
                    'snapshots',coalesce((SELECT jsonb_agg(jsonb_build_object(
                            'id',snapshot.commerce_product_snapshot_id,'version',snapshot.version_no,
                            'priceMinor',snapshot.unit_price_minor_snapshot,'currency',snapshot.currency_code,
                            'active',snapshot.is_active,'retiredBy',snapshot.catalog_retirement_action_id)
                            ORDER BY snapshot.commerce_product_snapshot_id)
                         FROM commerce_product_snapshots snapshot WHERE NOT snapshot.is_deleted
                           AND snapshot.commerce_product_mapping_id=mapping.commerce_product_mapping_id),'[]'),
                    'operational',EXISTS (SELECT 1 FROM operational
                                           WHERE operational.mapping_id=mapping.commerce_product_mapping_id))
                    ORDER BY mapping.commerce_product_mapping_id)
             FROM commerce_product_mappings mapping
             JOIN product_catalog catalog ON catalog.organization_id=mapping.organization_id
                AND catalog.integration_configuration_id=mapping.integration_configuration_id
                AND catalog.external_catalog_id=mapping.external_catalog_id
             WHERE mapping.organization_id=p_organization_id AND catalog.product_catalog_id IN (p_catalog_id,selected_catalog)
               AND (p_store_id IS NULL OR mapping.store_id IS NULL OR mapping.store_id=p_store_id)),'[]'))
      INTO review;
    RETURN review || jsonb_build_object('reviewToken',encode(sha256(convert_to(review::text,'UTF8')),'hex'));
END;
$function$;

CREATE FUNCTION "${schemaName}".commerce_apply_catalog_lifecycle(
    p_organization_id varchar, p_catalog_id varchar, p_store_id varchar, p_action varchar,
    p_review_token text, p_provider_verification jsonb, p_mapping_decisions jsonb, p_actor_user_id varchar
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, "${schemaName}", pg_temp
AS $function$
DECLARE
    actor varchar;
    action_id uuid;
    target_catalog product_catalog%ROWTYPE;
    previous_catalog product_catalog%ROWTYPE;
    selected_source commerce_store_catalog_sources%ROWTYPE;
    review jsonb;
    result jsonb;
    provider_business varchar;
    provider_store varchar;
    current_terminals jsonb;
    verified_terminals jsonb;
    mapping_decisions jsonb := coalesce(p_mapping_decisions,'[]');
    approved_mappings varchar[];
    retired_mappings varchar[];
    expired_count integer;
BEGIN
    IF can_administer_organization(p_organization_id,p_actor_user_id) IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Organization catalogue management is not permitted' USING ERRCODE='42501';
    END IF;
    actor := commerce_actor_organization_user(p_organization_id,p_actor_user_id);
    IF p_action IS NULL OR p_action NOT IN ('LINK','UNLINK','REPLACE','ACTIVATE','DEACTIVATE','RESTORE')
       OR ((p_store_id IS NULL) IS DISTINCT FROM (p_action IN ('ACTIVATE','DEACTIVATE')))
       OR jsonb_typeof(mapping_decisions) <> 'array'
       OR (p_action IN ('REPLACE','RESTORE') AND p_mapping_decisions IS NULL) THEN
        RAISE EXCEPTION 'Invalid catalogue lifecycle operation' USING ERRCODE='22023';
    END IF;
    IF jsonb_array_length(mapping_decisions)>2000 OR
       (p_action NOT IN ('REPLACE','RESTORE') AND mapping_decisions<>'[]') THEN
        RAISE EXCEPTION 'Mapping decisions are accepted only for replacement or restoration' USING ERRCODE='22023';
    END IF;

    -- Own only this organization's fence and the affected rows before revalidation.
    PERFORM commerce_catalog_lifecycle_lock_rows(p_organization_id,p_catalog_id,p_store_id);

    review := commerce_preview_catalog_lifecycle(p_organization_id,p_catalog_id,p_store_id,p_actor_user_id);
    IF p_review_token IS DISTINCT FROM review->>'reviewToken' THEN
        RAISE EXCEPTION 'Catalogue impact changed; review a fresh preview' USING ERRCODE='40001';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_each_text(review->'pending') AS blocker WHERE blocker.value::bigint > 0) THEN
        RAISE EXCEPTION 'Resolve pending transactions, redemptions, orders and payments before changing this catalogue'
            USING ERRCODE='23514', DETAIL=(review->'pending')::text;
    END IF;
    SELECT * INTO STRICT target_catalog FROM product_catalog
     WHERE organization_id=p_organization_id AND product_catalog_id=p_catalog_id AND NOT is_deleted
     FOR NO KEY UPDATE NOWAIT;
    IF target_catalog.integration_configuration_id IS NULL OR target_catalog.external_catalog_id IS NULL THEN
        RAISE EXCEPTION 'Lifecycle operations apply to provider-backed catalogues' USING ERRCODE='22023';
    END IF;
    SELECT * INTO selected_source FROM commerce_store_catalog_sources
     WHERE organization_id=p_organization_id AND store_id=p_store_id AND is_active AND NOT is_deleted FOR UPDATE NOWAIT;
    SELECT * INTO previous_catalog FROM product_catalog WHERE product_catalog_id=review->>'selectedCatalogId';

    IF (p_action='LINK' AND selected_source.store_id IS NOT NULL)
       OR (p_action='REPLACE' AND (previous_catalog.product_catalog_id IS NULL OR previous_catalog.product_catalog_id=p_catalog_id))
       OR (p_action='UNLINK' AND previous_catalog.product_catalog_id IS DISTINCT FROM p_catalog_id)
       OR (p_action='ACTIVATE' AND target_catalog.is_active)
       OR (p_action='DEACTIVATE' AND NOT target_catalog.is_active)
       OR (p_action='RESTORE' AND selected_source.store_id IS NOT NULL
                              AND previous_catalog.product_catalog_id IS DISTINCT FROM p_catalog_id) THEN
        RAISE EXCEPTION 'Operation is incompatible with the current catalogue state' USING ERRCODE='22023';
    END IF;
    IF p_action='RESTORE' AND (NOT target_catalog.is_active OR NOT EXISTS (
        SELECT 1 FROM commerce_catalog_lifecycle_history history
        WHERE history.organization_id=p_organization_id AND
          ((history.store_id=p_store_id AND
            ((history.action_code='UNLINK' AND history.product_catalog_id=p_catalog_id) OR
             (history.action_code='REPLACE' AND history.previous_product_catalog_id=p_catalog_id)))
            OR (history.action_code='DEACTIVATE' AND history.product_catalog_id=p_catalog_id
                AND history.review->'stores' ? p_store_id))
    )) THEN
        RAISE EXCEPTION 'Restoration requires an active catalogue previously removed from operation at this Store'
            USING ERRCODE='22023';
    END IF;
    IF p_action='LINK' AND EXISTS (
        SELECT 1 FROM commerce_catalog_lifecycle_history history
        WHERE history.organization_id=p_organization_id AND history.store_id=p_store_id AND
          ((history.action_code='UNLINK' AND history.product_catalog_id=p_catalog_id) OR
           (history.action_code='REPLACE' AND history.previous_product_catalog_id=p_catalog_id))
    ) THEN
        RAISE EXCEPTION 'Use reviewed restoration for a previously linked catalogue' USING ERRCODE='22023';
    END IF;

    IF p_action IN ('LINK','REPLACE','RESTORE') THEN
        SELECT provider.provider_business_id INTO provider_business
          FROM integration_configurations integration
          JOIN entity_status integration_status ON integration_status.entity_status_id=integration.integration_status_id AND integration_status.is_active
          JOIN statuses integration_state ON integration_state.status_id=integration_status.status_id AND integration_state.status_code='ACTIVE'
          JOIN commerce_provider_catalog_configurations provider
            ON provider.organization_id=integration.organization_id
           AND provider.integration_configuration_id=integration.integration_configuration_id
          JOIN stores store_record ON store_record.organization_id=integration.organization_id AND store_record.store_id=p_store_id
          JOIN entity_status store_status ON store_status.entity_status_id=store_record.store_status_id AND store_status.is_active
          JOIN statuses store_state ON store_state.status_id=store_status.status_id AND store_state.status_code='ACTIVE'
         WHERE integration.organization_id=p_organization_id
           AND integration.integration_configuration_id=target_catalog.integration_configuration_id
           AND upper(integration.provider)='POYNT' AND NOT integration.is_deleted AND NOT store_record.is_deleted
           AND NOT provider.is_deleted AND provider.connection_status='VERIFIED';
        provider_store := NULLIF(btrim(p_provider_verification->>'poyntStoreId'),'');
        IF NULLIF(btrim(provider_business),'') IS NULL OR provider_store IS NULL
           OR length(provider_store)>128 OR length(target_catalog.external_catalog_id)>128
           OR provider_business IS DISTINCT FROM p_provider_verification->>'poyntBusinessId'
           OR target_catalog.external_catalog_id IS DISTINCT FROM p_provider_verification->>'catalogId'
           OR jsonb_typeof(p_provider_verification->'terminals') IS DISTINCT FROM 'array'
           OR NOT target_catalog.is_active AND p_action IN ('REPLACE','RESTORE') THEN
            RAISE EXCEPTION 'An active verified integration, Store, and matching provider catalogue evidence are required'
                USING ERRCODE='22023';
        END IF;

        SELECT jsonb_agg(jsonb_build_object('bindingId',binding.poynt_terminal_binding_id,
               'posDeviceId',binding.pos_device_id,'terminalId',binding.poynt_terminal_id,
               'poyntBusinessId',binding.poynt_business_id,'poyntStoreId',binding.poynt_store_id,
               'catalogId',target_catalog.external_catalog_id,'active',true) ORDER BY binding.poynt_terminal_binding_id)
          INTO current_terminals
          FROM poynt_terminal_bindings binding JOIN pos_devices device USING (pos_device_id)
         WHERE binding.organization_id=p_organization_id AND binding.store_id=p_store_id
           AND binding.integration_configuration_id=target_catalog.integration_configuration_id
           AND binding.poynt_business_id=provider_business AND binding.poynt_store_id=provider_store
           AND device.organization_id=binding.organization_id AND device.store_id=binding.store_id
           AND NOT binding.is_deleted AND NOT device.is_deleted AND device.revoked_at IS NULL;
        SELECT jsonb_agg(terminal.value ORDER BY terminal.value->>'bindingId') INTO verified_terminals
          FROM jsonb_array_elements(p_provider_verification->'terminals') AS terminal;
        IF current_terminals IS NULL OR current_terminals IS DISTINCT FROM verified_terminals
           OR jsonb_array_length(current_terminals) <> jsonb_array_length(review->'terminals')
           OR EXISTS (SELECT 1 FROM poynt_store_catalog_configurations configuration
                       WHERE configuration.organization_id=p_organization_id AND configuration.store_id=p_store_id
                         AND configuration.integration_configuration_id=target_catalog.integration_configuration_id
                         AND configuration.poynt_store_id IS DISTINCT FROM provider_store) THEN
            RAISE EXCEPTION 'Active terminal bindings are incompatible or changed since provider verification'
                USING ERRCODE='40001';
        END IF;
    END IF;

    -- A decision may keep a destination mapping with its existing Memgine identity
    -- and explicitly verified price. Omitted destination mappings remain retired.
    SELECT ARRAY(SELECT decision.value->>'mappingId' FROM jsonb_array_elements(mapping_decisions) decision)
      INTO approved_mappings;
    IF cardinality(approved_mappings) <> (SELECT count(DISTINCT identifier) FROM unnest(approved_mappings) identifier)
       OR EXISTS (
            SELECT 1 FROM jsonb_array_elements(mapping_decisions) decision
            WHERE NOT EXISTS (
                SELECT 1 FROM commerce_product_mappings mapping
                JOIN product product_record ON product_record.product_id=mapping.product_id
                   AND product_record.organization_id=mapping.organization_id AND NOT product_record.is_deleted
                   AND product_record.status_id='entity-status-product-active'
                JOIN commerce_product_snapshots snapshot USING (commerce_product_mapping_id)
                WHERE mapping.organization_id=p_organization_id AND mapping.store_id=p_store_id
                  AND mapping.integration_configuration_id=target_catalog.integration_configuration_id
                  AND mapping.external_catalog_id=target_catalog.external_catalog_id
                  AND mapping.commerce_product_mapping_id=decision.value->>'mappingId'
                  AND NOT mapping.is_deleted AND (mapping.is_active OR mapping.catalog_retirement_action_id IS NOT NULL)
                  AND mapping.version_no::text=decision.value->>'mappingVersion'
                  AND mapping.product_id=decision.value->>'productId'
                  AND mapping.external_product_id=decision.value->>'externalProductId'
                  AND mapping.external_variant_id IS NOT DISTINCT FROM decision.value->>'externalVariantId'
                  AND snapshot.organization_id=mapping.organization_id AND snapshot.store_id=mapping.store_id
                  AND snapshot.integration_configuration_id=mapping.integration_configuration_id
                  AND snapshot.external_catalog_id=mapping.external_catalog_id
                  AND snapshot.external_product_id=mapping.external_product_id
                  AND snapshot.external_variant_id IS NOT DISTINCT FROM mapping.external_variant_id
                  AND NOT snapshot.is_deleted AND (snapshot.is_active OR snapshot.catalog_retirement_action_id=mapping.catalog_retirement_action_id)
                  AND snapshot.commerce_product_snapshot_id=decision.value->>'snapshotId'
                  AND snapshot.version_no::text=decision.value->>'snapshotVersion'
                  AND snapshot.unit_price_minor_snapshot::text=decision.value->>'verifiedPriceMinor'
                  AND snapshot.currency_code=decision.value->>'verifiedCurrency'
           )
       ) THEN
        RAISE EXCEPTION 'Mapping decision is stale, removed, or does not match the reviewed product and price'
            USING ERRCODE='40001';
    END IF;

    INSERT INTO commerce_catalog_lifecycle_history(organization_id,product_catalog_id,previous_product_catalog_id,
        store_id,action_code,actor_id,review)
    VALUES (p_organization_id,p_catalog_id,previous_catalog.product_catalog_id,p_store_id,p_action,actor,
            review || jsonb_build_object('mappingDecisions',mapping_decisions))
    RETURNING lifecycle_action_id INTO action_id;

    IF p_action IN ('ACTIVATE','DEACTIVATE') THEN
        UPDATE product_catalog SET is_active=(p_action='ACTIVATE'),updated_at=clock_timestamp(),
               updated_by=actor,version_no=version_no+1
         WHERE product_catalog_id=p_catalog_id;
    ELSIF p_action='UNLINK' THEN
        UPDATE commerce_store_catalog_sources SET is_active=false,is_deleted=true,
               updated_at=CURRENT_TIMESTAMP AT TIME ZONE 'UTC',updated_by=actor,version_no=version_no+1
         WHERE organization_id=p_organization_id AND store_id=p_store_id AND is_active AND NOT is_deleted;
    ELSE
        INSERT INTO poynt_store_catalog_configurations(organization_id,integration_configuration_id,store_id,
               poynt_store_id,effective_catalog_id,effective_catalog_name,created_by,updated_by)
        VALUES (p_organization_id,target_catalog.integration_configuration_id,p_store_id,provider_store,
                target_catalog.external_catalog_id,target_catalog.catalog_name,actor,actor)
        ON CONFLICT (organization_id,integration_configuration_id,store_id) DO UPDATE
          SET effective_catalog_id=EXCLUDED.effective_catalog_id,effective_catalog_name=EXCLUDED.effective_catalog_name,
              version_no=poynt_store_catalog_configurations.version_no+1,updated_at=clock_timestamp(),updated_by=actor;
        INSERT INTO commerce_store_catalog_sources(organization_id,store_id,integration_configuration_id,created_by,updated_by)
        VALUES (p_organization_id,p_store_id,target_catalog.integration_configuration_id,actor,actor)
        ON CONFLICT (organization_id,store_id) DO UPDATE SET integration_configuration_id=EXCLUDED.integration_configuration_id,
              is_active=true,is_deleted=false,
              version_no=commerce_store_catalog_sources.version_no+1,updated_at=clock_timestamp(),updated_by=actor;
    END IF;

    WITH retired AS (
        UPDATE commerce_product_mappings mapping SET is_active=false,catalog_retirement_action_id=action_id,
               updated_at=clock_timestamp(),updated_by=actor,version_no=mapping.version_no+1
          FROM product_catalog catalog
         WHERE mapping.organization_id=p_organization_id AND mapping.organization_id=catalog.organization_id
           AND mapping.integration_configuration_id=catalog.integration_configuration_id
           AND mapping.external_catalog_id=catalog.external_catalog_id
           AND mapping.is_active AND NOT mapping.is_deleted
           AND (mapping.store_id=p_store_id OR (p_store_id IS NULL AND p_action='DEACTIVATE'))
           AND (((p_action IN ('UNLINK','DEACTIVATE','REPLACE') OR
                  (p_action='RESTORE' AND selected_source.store_id IS NULL)) AND catalog.product_catalog_id=p_catalog_id)
             OR (p_action='REPLACE' AND catalog.product_catalog_id=previous_catalog.product_catalog_id))
           AND NOT (mapping.commerce_product_mapping_id=ANY(approved_mappings))
        RETURNING mapping.commerce_product_mapping_id
    ) SELECT coalesce(array_agg(commerce_product_mapping_id ORDER BY commerce_product_mapping_id),ARRAY[]::varchar[])
        INTO retired_mappings FROM retired;
    UPDATE commerce_product_snapshots SET is_active=false,catalog_retirement_action_id=action_id,
           updated_at=clock_timestamp(),updated_by=actor,version_no=version_no+1
     WHERE organization_id=p_organization_id AND commerce_product_mapping_id=ANY(retired_mappings)
       AND is_active AND NOT is_deleted;

    UPDATE commerce_product_snapshots snapshot SET is_active=true,catalog_retirement_action_id=NULL,
           updated_at=clock_timestamp(),updated_by=actor,version_no=snapshot.version_no+1
      FROM commerce_product_mappings mapping
     WHERE snapshot.organization_id=p_organization_id AND snapshot.commerce_product_mapping_id=mapping.commerce_product_mapping_id
       AND mapping.commerce_product_mapping_id=ANY(approved_mappings)
       AND snapshot.catalog_retirement_action_id=mapping.catalog_retirement_action_id AND NOT snapshot.is_deleted
       AND snapshot.commerce_product_snapshot_id IN (
           SELECT decision.value->>'snapshotId' FROM jsonb_array_elements(mapping_decisions) decision);
    UPDATE commerce_product_mappings SET is_active=true,catalog_retirement_action_id=NULL,
           updated_at=clock_timestamp(),updated_by=actor,version_no=version_no+1
     WHERE organization_id=p_organization_id AND commerce_product_mapping_id=ANY(approved_mappings)
       AND catalog_retirement_action_id IS NOT NULL;
    IF cardinality(approved_mappings)>0 AND EXISTS (
        SELECT unnest(approved_mappings)
        EXCEPT SELECT mapping_id FROM commerce_get_operational_catalog_mappings(
            p_organization_id,target_catalog.integration_configuration_id,p_actor_user_id)
    ) THEN
        RAISE EXCEPTION 'Reviewed mappings are not operational in the destination catalogue' USING ERRCODE='23514';
    END IF;

    UPDATE commerce_catalog_sync_previews SET status='EXPIRED',expires_at=least(expires_at,clock_timestamp()),version_no=version_no+1
     WHERE organization_id=p_organization_id AND status IN ('READY','APPLYING')
       AND ((p_store_id IS NULL AND (product_catalog_id=p_catalog_id OR
             (integration_configuration_id=target_catalog.integration_configuration_id
              AND external_catalog_id=target_catalog.external_catalog_id)))
         OR (p_store_id IS NOT NULL AND (store_id=p_store_id OR
             (store_id IS NULL AND product_catalog_id IN (p_catalog_id,previous_catalog.product_catalog_id)))));
    GET DIAGNOSTICS expired_count = ROW_COUNT;
    result := jsonb_build_object('actionId',action_id,'action',p_action,'retiredMappings',retired_mappings,
                                  'approvedMappings',approved_mappings,'expiredPreviews',expired_count);
    UPDATE commerce_catalog_lifecycle_history SET outcome=result WHERE lifecycle_action_id=action_id;
    RETURN result;
END;
$function$;

CREATE FUNCTION "${schemaName}".commerce_get_catalog_lifecycle_history(
    p_organization_id varchar, p_catalog_id varchar, p_before timestamptz, p_before_id uuid,
    p_limit integer, p_actor_user_id varchar
) RETURNS SETOF "${schemaName}".commerce_catalog_lifecycle_history
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, "${schemaName}", pg_temp
AS $function$
BEGIN
    IF can_administer_organization(p_organization_id,p_actor_user_id) IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Organization catalogue history is not permitted' USING ERRCODE='42501';
    END IF;
    IF (p_before IS NULL) IS DISTINCT FROM (p_before_id IS NULL) THEN
        RAISE EXCEPTION 'Both history cursor fields are required' USING ERRCODE='22023';
    END IF;
    RETURN QUERY SELECT history.* FROM commerce_catalog_lifecycle_history history
     WHERE history.organization_id=p_organization_id AND (p_catalog_id IS NULL OR
           p_catalog_id IN (history.product_catalog_id,history.previous_product_catalog_id))
       AND (p_before IS NULL OR (history.recorded_at,history.lifecycle_action_id)<(p_before,p_before_id))
     ORDER BY history.recorded_at DESC,history.lifecycle_action_id DESC
     LIMIT greatest(1,least(coalesce(p_limit,50),200));
END;
$function$;

REVOKE ALL ON FUNCTION "${schemaName}".commerce_preview_catalog_lifecycle(varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_apply_catalog_lifecycle(varchar,varchar,varchar,varchar,text,jsonb,jsonb,varchar),
    "${schemaName}".commerce_get_catalog_lifecycle_history(varchar,varchar,timestamptz,uuid,integer,varchar) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "${schemaName}".commerce_preview_catalog_lifecycle(varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_apply_catalog_lifecycle(varchar,varchar,varchar,varchar,text,jsonb,jsonb,varchar),
    "${schemaName}".commerce_get_catalog_lifecycle_history(varchar,varchar,timestamptz,uuid,integer,varchar) TO "${appRole}";

-- Keep the selection predicate shared by W338, synchronization and checkout.
CREATE FUNCTION "${schemaName}".commerce_store_catalog_is_operational(
    p_organization_id varchar,p_store_id varchar,p_integration_id varchar,p_external_catalog_id varchar
) RETURNS boolean LANGUAGE sql STABLE
SET search_path=pg_catalog,"${schemaName}",pg_temp
AS $function$
    SELECT EXISTS (
        SELECT 1 FROM commerce_active_store_catalog_sources source
        JOIN integration_configurations integration USING (organization_id,integration_configuration_id)
        JOIN entity_status integration_status ON integration_status.entity_status_id=integration.integration_status_id
            AND integration_status.is_active
        JOIN statuses integration_state ON integration_state.status_id=integration_status.status_id
            AND integration_state.status_code='ACTIVE'
        JOIN commerce_provider_catalog_configurations provider ON provider.organization_id=source.organization_id
            AND provider.integration_configuration_id=source.integration_configuration_id
            AND NOT provider.is_deleted AND provider.connection_status='VERIFIED'
        JOIN stores store_record ON store_record.store_id=source.store_id AND store_record.organization_id=source.organization_id
            AND NOT store_record.is_deleted
        JOIN entity_status store_status ON store_status.entity_status_id=store_record.store_status_id AND store_status.is_active
        JOIN statuses store_state ON store_state.status_id=store_status.status_id AND store_state.status_code='ACTIVE'
        JOIN poynt_store_catalog_configurations configuration ON configuration.organization_id=source.organization_id
            AND configuration.store_id=source.store_id AND configuration.integration_configuration_id=source.integration_configuration_id
        JOIN product_catalog catalog ON catalog.organization_id=source.organization_id
            AND catalog.integration_configuration_id=source.integration_configuration_id
            AND catalog.external_catalog_id=configuration.effective_catalog_id AND catalog.is_active AND NOT catalog.is_deleted
        JOIN poynt_terminal_bindings binding ON binding.organization_id=source.organization_id AND binding.store_id=source.store_id
            AND binding.integration_configuration_id=source.integration_configuration_id AND NOT binding.is_deleted
            AND binding.poynt_store_id=configuration.poynt_store_id AND binding.poynt_business_id=provider.provider_business_id
        JOIN pos_devices device ON device.pos_device_id=binding.pos_device_id AND device.organization_id=source.organization_id
            AND device.store_id=source.store_id AND NOT device.is_deleted AND device.revoked_at IS NULL
        WHERE source.organization_id=p_organization_id AND (p_store_id IS NULL OR source.store_id=p_store_id)
          AND source.integration_configuration_id=p_integration_id AND configuration.effective_catalog_id=p_external_catalog_id
          AND upper(integration.provider)='POYNT' AND NOT integration.is_deleted
    );
$function$;
REVOKE ALL ON FUNCTION "${schemaName}".commerce_store_catalog_is_operational(varchar,varchar,varchar,varchar)
    FROM PUBLIC, "${appRole}";

CREATE OR REPLACE FUNCTION "${schemaName}".commerce_get_operational_catalog_mappings(
    p_organization_id varchar,p_integration_id varchar,p_actor_user_id varchar
) RETURNS TABLE(mapping_id varchar) LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path=pg_catalog,"${schemaName}",pg_temp
AS $function$
BEGIN
    IF can_administer_organization(p_organization_id,p_actor_user_id) IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Organization administration is not permitted' USING ERRCODE='42501';
    END IF;
    RETURN QUERY WITH operational AS MATERIALIZED (
        SELECT configuration.store_id,configuration.effective_catalog_id
          FROM poynt_store_catalog_configurations configuration
         WHERE configuration.organization_id=p_organization_id AND configuration.integration_configuration_id=p_integration_id
           AND commerce_store_catalog_is_operational(p_organization_id,configuration.store_id,
                    p_integration_id,configuration.effective_catalog_id)
    )
    SELECT mapping.commerce_product_mapping_id FROM commerce_product_mappings mapping
     JOIN operational ON operational.store_id=mapping.store_id AND operational.effective_catalog_id=mapping.external_catalog_id
     JOIN product product_record ON product_record.product_id=mapping.product_id
         AND product_record.organization_id=mapping.organization_id AND NOT product_record.is_deleted
         AND product_record.status_id='entity-status-product-active'
     WHERE mapping.organization_id=p_organization_id AND mapping.integration_configuration_id=p_integration_id
       AND mapping.is_active AND NOT mapping.is_deleted;
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".commerce_validate_mapping_catalog_identity(
    p_organization_id varchar,p_integration_configuration_id varchar,p_store_id varchar,p_external_catalog_id varchar
) RETURNS varchar LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,"${schemaName}",pg_temp
AS $function$
DECLARE
    provider_code varchar;
    catalog_id varchar := NULLIF(btrim(p_external_catalog_id),'');
BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
    SELECT upper(integration.provider) INTO provider_code
      FROM integration_configurations integration
     WHERE integration.organization_id=p_organization_id
       AND integration.integration_configuration_id=p_integration_configuration_id AND NOT integration.is_deleted;
    IF provider_code IS NULL THEN
        RAISE EXCEPTION 'Commerce integration is not configured for organization' USING ERRCODE='23503';
    END IF;
    IF length(catalog_id)>160 OR (provider_code='POYNT' AND catalog_id IS NULL) THEN
        RAISE EXCEPTION 'External catalogue identity is invalid or missing' USING ERRCODE='22023';
    END IF;
    IF provider_code='POYNT' AND NOT commerce_store_catalog_is_operational(
        p_organization_id,p_store_id,p_integration_configuration_id,catalog_id) THEN
        RAISE EXCEPTION 'Poynt catalogue is not operational for the selected Store' USING ERRCODE='23503';
    END IF;
    RETURN catalog_id;
END;
$function$;

-- Fence legacy source changes before checking whether this Store has lifecycle
-- history. Existing initial source selection and same-source saves still work.
ALTER FUNCTION "${schemaName}".commerce_save_store_catalog_source(varchar,varchar,varchar,integer,varchar)
    RENAME TO commerce_save_store_catalog_source_configuration;
CREATE FUNCTION "${schemaName}".commerce_save_store_catalog_source(
    p_organization_id varchar,p_store_id varchar,p_integration_configuration_id varchar,
    p_version_no integer,p_actor_user_id varchar
) RETURNS varchar LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,"${schemaName}",pg_temp
AS $function$
BEGIN
    IF can_administer_organization(p_organization_id,p_actor_user_id) IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Organization catalogue management is not permitted' USING ERRCODE='42501';
    END IF;
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
    PERFORM pg_advisory_xact_lock(hashtextextended('commerce-store-catalog-source:'||p_organization_id||':'||p_store_id,0));
    IF NOT EXISTS (SELECT 1 FROM commerce_active_store_catalog_sources source WHERE source.organization_id=p_organization_id
         AND source.store_id=p_store_id AND source.integration_configuration_id=p_integration_configuration_id)
       AND (EXISTS (SELECT 1 FROM commerce_store_catalog_sources source
              WHERE source.organization_id=p_organization_id AND source.store_id=p_store_id)
            OR EXISTS (SELECT 1 FROM commerce_catalog_lifecycle_history history
              WHERE history.organization_id=p_organization_id AND history.store_id=p_store_id)) THEN
        RAISE EXCEPTION 'Use reviewed catalogue lifecycle operations to change the Store source' USING ERRCODE='22023';
    END IF;
    RETURN commerce_save_store_catalog_source_configuration(
        p_organization_id,p_store_id,p_integration_configuration_id,p_version_no,p_actor_user_id);
END;
$function$;

ALTER FUNCTION "${schemaName}".save_organization_product_catalog(varchar,varchar,varchar,varchar,varchar,varchar,boolean,integer,varchar)
    RENAME TO save_organization_product_catalog_metadata;
CREATE FUNCTION "${schemaName}".save_organization_product_catalog(
    p_organization_id varchar,p_product_catalog_id varchar,p_integration_configuration_id varchar,
    p_catalog_name varchar,p_description varchar,p_external_catalog_id varchar,p_active boolean,
    p_expected_version_no integer,p_actor_user_id varchar
) RETURNS varchar LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,"${schemaName}",pg_temp
AS $function$
BEGIN
    PERFORM organization_product_actor(p_organization_id,p_actor_user_id);
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
    IF EXISTS (
        SELECT 1 FROM product_catalog catalog WHERE catalog.organization_id=p_organization_id
          AND catalog.product_catalog_id=NULLIF(btrim(p_product_catalog_id),'') AND NOT catalog.is_deleted
          AND (catalog.is_active IS DISTINCT FROM coalesce(p_active,true)
               OR catalog.integration_configuration_id IS DISTINCT FROM p_integration_configuration_id
               OR catalog.external_catalog_id IS DISTINCT FROM NULLIF(btrim(p_external_catalog_id),''))
          AND EXISTS (SELECT 1 FROM integration_configurations integration
              WHERE integration.organization_id=p_organization_id AND upper(integration.provider)='POYNT'
                AND integration.integration_configuration_id IN (catalog.integration_configuration_id,p_integration_configuration_id))
    ) THEN
        RAISE EXCEPTION 'Use reviewed catalogue lifecycle operations to change externally backed catalogue state'
            USING ERRCODE='22023';
    END IF;
    RETURN save_organization_product_catalog_metadata(p_organization_id,p_product_catalog_id,p_integration_configuration_id,
        p_catalog_name,p_description,p_external_catalog_id,p_active,p_expected_version_no,p_actor_user_id);
END;
$function$;

REVOKE ALL ON FUNCTION "${schemaName}".commerce_save_store_catalog_source_configuration(varchar,varchar,varchar,integer,varchar),
    "${schemaName}".save_organization_product_catalog_metadata(varchar,varchar,varchar,varchar,varchar,varchar,boolean,integer,varchar)
    FROM PUBLIC, "${appRole}";
REVOKE ALL ON FUNCTION "${schemaName}".commerce_save_store_catalog_source(varchar,varchar,varchar,integer,varchar),
    "${schemaName}".save_organization_product_catalog(varchar,varchar,varchar,varchar,varchar,varchar,boolean,integer,varchar)
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "${schemaName}".commerce_save_store_catalog_source(varchar,varchar,varchar,integer,varchar),
    "${schemaName}".save_organization_product_catalog(varchar,varchar,varchar,varchar,varchar,varchar,boolean,integer,varchar)
    TO "${appRole}";

-- Acquire the lifecycle fence before resolving products or writing pending work.
-- Keep the authoritative checkout implementations and their authorization intact.
ALTER FUNCTION "${schemaName}".accept_customer_fulfillment(
    varchar,varchar,varchar,varchar,varchar,varchar,varchar[],varchar[],jsonb,jsonb,timestamptz,timestamptz,varchar)
    RENAME TO accept_customer_fulfillment_checkout;
CREATE FUNCTION "${schemaName}".accept_customer_fulfillment(
    p_org varchar,p_store varchar,p_subscription varchar,p_actor varchar,p_key varchar,p_hash varchar,
    p_benefits varchar[],p_offers varchar[],p_products jsonb,p_quote jsonb,
    p_expected_completion timestamptz,p_expected_collection timestamptz,p_intent varchar DEFAULT NULL
) RETURNS varchar LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,"${schemaName}",pg_temp
AS $function$
BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_org,false);
    RETURN accept_customer_fulfillment_checkout(p_org,p_store,p_subscription,p_actor,p_key,p_hash,
        p_benefits,p_offers,p_products,p_quote,p_expected_completion,p_expected_collection,p_intent);
END;
$function$;

ALTER FUNCTION "${schemaName}".commerce_prepare_counter_redemption_transaction(varchar,varchar,varchar,varchar,varchar)
    RENAME TO commerce_prepare_counter_redemption_checkout_transaction;
CREATE FUNCTION "${schemaName}".commerce_prepare_counter_redemption_transaction(
    p_transaction_id varchar,p_organization_id varchar,p_store_id varchar,p_staff_id varchar,p_actor_user_id varchar
) RETURNS TABLE("commerceTransactionId" varchar,"providerCode" varchar,"integrationConfigurationId" varchar,status varchar)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,"${schemaName}",pg_temp
AS $function$
DECLARE
    prepared record;
BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
    FOR prepared IN SELECT * FROM commerce_prepare_counter_redemption_checkout_transaction(
        p_transaction_id,p_organization_id,p_store_id,p_staff_id,p_actor_user_id)
    LOOP
        IF prepared.status IN ('DRAFT','READY_FOR_PROVIDER') AND prepared."providerCode"='POYNT' AND EXISTS (
            SELECT 1 FROM commerce_transaction_lines line
            JOIN commerce_product_mappings mapping USING (commerce_product_mapping_id)
            WHERE line.commerce_transaction_id=prepared."commerceTransactionId" AND NOT line.is_deleted
              AND (mapping.external_catalog_id IS NOT NULL OR EXISTS (
                   SELECT 1 FROM commerce_catalog_lifecycle_history history
                   WHERE history.organization_id=p_organization_id
                     AND (history.store_id=p_store_id OR history.review->'stores' ? p_store_id)))
              AND NOT commerce_store_catalog_is_operational(
                  p_organization_id,p_store_id,mapping.integration_configuration_id,mapping.external_catalog_id)
        ) THEN
            RAISE EXCEPTION 'The redemption contains a product outside the current operational Store catalogue'
                USING ERRCODE='23503';
        END IF;
        RETURN QUERY SELECT prepared."commerceTransactionId",prepared."providerCode",
            prepared."integrationConfigurationId",prepared.status;
    END LOOP;
END;
$function$;

REVOKE ALL ON FUNCTION "${schemaName}".accept_customer_fulfillment_checkout(
    varchar,varchar,varchar,varchar,varchar,varchar,varchar[],varchar[],jsonb,jsonb,timestamptz,timestamptz,varchar),
    "${schemaName}".commerce_prepare_counter_redemption_checkout_transaction(varchar,varchar,varchar,varchar,varchar)
    FROM PUBLIC, "${appRole}";
REVOKE ALL ON FUNCTION "${schemaName}".accept_customer_fulfillment(
    varchar,varchar,varchar,varchar,varchar,varchar,varchar[],varchar[],jsonb,jsonb,timestamptz,timestamptz,varchar),
    "${schemaName}".commerce_prepare_counter_redemption_transaction(varchar,varchar,varchar,varchar,varchar)
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "${schemaName}".accept_customer_fulfillment(
    varchar,varchar,varchar,varchar,varchar,varchar,varchar[],varchar[],jsonb,jsonb,timestamptz,timestamptz,varchar),
    "${schemaName}".commerce_prepare_counter_redemption_transaction(varchar,varchar,varchar,varchar,varchar)
    TO "${appRole}";

CREATE OR REPLACE FUNCTION "${schemaName}".fulfillment_store_pricing_source(p_org varchar,p_store varchar)
RETURNS TABLE(provider_code varchar,integration_id varchar,catalog_id varchar)
LANGUAGE sql STABLE SET search_path=pg_catalog,"${schemaName}",pg_temp AS $fn$
    SELECT upper(i.provider)::varchar,i.integration_configuration_id,c.effective_catalog_id
    FROM commerce_active_store_catalog_sources src
    JOIN integration_configurations i ON i.integration_configuration_id=src.integration_configuration_id
      AND i.organization_id=src.organization_id AND NOT i.is_deleted
    JOIN entity_status es ON es.entity_status_id=i.integration_status_id AND es.is_active
    JOIN statuses st ON st.status_id=es.status_id AND st.status_code='ACTIVE' AND st.is_active
    -- Poynt is the registered external adapter. Its Store binding verifies catalog identity.
    JOIN poynt_store_catalog_configurations c ON upper(i.provider)='POYNT'
      AND c.organization_id=src.organization_id AND c.store_id=src.store_id
      AND c.integration_configuration_id=src.integration_configuration_id
      AND nullif(btrim(c.effective_catalog_id),'') IS NOT NULL
    JOIN commerce_provider_catalog_configurations verified ON verified.organization_id=src.organization_id
      AND verified.integration_configuration_id=i.integration_configuration_id AND NOT verified.is_deleted
      AND verified.connection_status='VERIFIED'
      AND nullif(btrim(verified.provider_business_id),'') IS NOT NULL
      AND nullif(btrim(verified.credential_secret_reference),'') IS NOT NULL
    WHERE src.organization_id=p_org AND src.store_id=p_store
      AND commerce_store_catalog_is_operational(p_org,p_store,i.integration_configuration_id,c.effective_catalog_id)
    UNION ALL
    SELECT 'MEMGINE'::varchar,NULL::varchar,NULL::varchar
    WHERE EXISTS (SELECT 1 FROM fulfillment_counter_quote_route(p_org,p_store) r
                  WHERE r.provider_code='TEST' AND r.integration_configuration_id IS NULL)
      AND NOT EXISTS (SELECT 1 FROM commerce_store_catalog_sources src
                      WHERE src.organization_id=p_org AND src.store_id=p_store)
      AND NOT EXISTS (SELECT 1 FROM poynt_store_catalog_configurations c
                      JOIN integration_configurations i ON i.integration_configuration_id=c.integration_configuration_id
                        AND i.organization_id=c.organization_id AND NOT i.is_deleted
                      JOIN entity_status es ON es.entity_status_id=i.integration_status_id AND es.is_active
                      JOIN statuses st ON st.status_id=es.status_id AND st.status_code='ACTIVE' AND st.is_active
                      WHERE c.organization_id=p_org AND c.store_id=p_store
                        AND nullif(btrim(c.effective_catalog_id),'') IS NOT NULL);
$fn$;

CREATE OR REPLACE FUNCTION "${schemaName}".create_redemption_transaction_internal(
 p_organization_id varchar,p_store_id varchar,p_staff_id varchar,p_subscription_id varchar,p_benefit_ids varchar[],p_offer_ids varchar[],p_redemption_method varchar,p_actor_user_id varchar
) RETURNS TABLE("transactionId" varchar,"transactionNumber" varchar,status varchar,"expiresAt" text) LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, "${schemaName}" AS $function$
DECLARE
 v_id varchar(64); v_number varchar(64); v_item varchar(64); v_benefit varchar; v_offer varchar; v_reason text; v_seq bigint;
 v_now timestamp without time zone := CURRENT_TIMESTAMP AT TIME ZONE 'UTC';
 v_expires_at timestamp without time zone;
 v_expiry_minutes integer;
BEGIN
 -- Serialize mapping selection and pending redemption writes with reviewed catalogue changes.
 PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
 IF COALESCE(cardinality(p_benefit_ids),0)+COALESCE(cardinality(p_offer_ids),0)=0 THEN RAISE EXCEPTION 'Select one or more benefits or offers' USING ERRCODE='22023'; END IF;
 IF (p_benefit_ids IS NOT NULL AND cardinality(p_benefit_ids)<> (SELECT count(DISTINCT x) FROM unnest(p_benefit_ids)x)) OR (p_offer_ids IS NOT NULL AND cardinality(p_offer_ids)<> (SELECT count(DISTINCT x) FROM unnest(p_offer_ids)x)) THEN RAISE EXCEPTION 'Select distinct redemption items' USING ERRCODE='22023'; END IF;
 PERFORM 1 FROM subscriptions s JOIN organization_user ou ON ou.organization_user_id=s.organization_user_id WHERE s.subscription_id=p_subscription_id AND ou.organization_id=p_organization_id AND NOT s.is_deleted AND NOT ou.is_deleted FOR UPDATE OF s; IF NOT FOUND THEN RAISE EXCEPTION 'Subscription not found' USING ERRCODE='P0002'; END IF;
 FOREACH v_benefit IN ARRAY COALESCE(p_benefit_ids,ARRAY[]::varchar[]) LOOP v_reason:=counter_benefit_rejection(p_organization_id,p_subscription_id,v_benefit,p_store_id); IF v_reason IS NOT NULL THEN RAISE EXCEPTION '%',v_reason USING ERRCODE='23505'; END IF; END LOOP;
 FOREACH v_offer IN ARRAY COALESCE(p_offer_ids,ARRAY[]::varchar[]) LOOP v_reason:=counter_offer_rejection(p_organization_id,p_subscription_id,v_offer,p_store_id); IF v_reason IS NOT NULL THEN RAISE EXCEPTION '%',v_reason USING ERRCODE='23505'; END IF; END LOOP;
 v_id:=generate_runtime_id('RTX'); v_seq:=next_business_sequence('REDEMPTION_TRANSACTION',p_organization_id);
 v_number:=('RTX_'||lpad(v_seq::text,greatest(8,length(v_seq::text)),'0'))::varchar(64);
 v_expiry_minutes := get_organization_redemption_qr_expiry_minutes(p_organization_id);
 v_expires_at := v_now + make_interval(mins => v_expiry_minutes);
 INSERT INTO redemption_transaction(redemption_transaction_id,redemption_transaction_number,organization_id,subscription_id,store_id,staff_id,redemption_method,status,expires_at,created_by,updated_by) VALUES(v_id,v_number,p_organization_id,p_subscription_id,p_store_id,p_staff_id,p_redemption_method,'PENDING',v_expires_at,p_actor_user_id,p_actor_user_id);
 FOREACH v_benefit IN ARRAY COALESCE(p_benefit_ids,ARRAY[]::varchar[]) LOOP v_item:=generate_runtime_id('RTI'); INSERT INTO redemption_transaction_item(redemption_transaction_item_id,redemption_transaction_id,item_type,benefit_id,created_by,updated_by) VALUES(v_item,v_id,'BENEFIT',v_benefit,p_actor_user_id,p_actor_user_id); END LOOP;
 FOREACH v_offer IN ARRAY COALESCE(p_offer_ids,ARRAY[]::varchar[]) LOOP v_item:=generate_runtime_id('RTI'); INSERT INTO redemption_transaction_item(redemption_transaction_item_id,redemption_transaction_id,item_type,offer_id,created_by,updated_by) VALUES(v_item,v_id,'OFFER',v_offer,p_actor_user_id,p_actor_user_id); END LOOP;
 RETURN QUERY SELECT v_id,v_number,'PENDING'::varchar,v_expires_at::text;
END; $function$;

-- Preserve the current DEV implementations while taking the shared fence before
-- preview locks, mapping selection, synchronization, or mapping removal. This
-- also prevents a lock-order inversion with the reviewed lifecycle wrapper.

CREATE OR REPLACE FUNCTION "${schemaName}".commerce_apply_catalog_sync_preview(p_organization_id character varying, p_preview_id character varying, p_idempotency_key character varying, p_actor_user_id character varying)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}", 'pg_temp'
AS $function$
DECLARE v_preview commerce_catalog_sync_previews%ROWTYPE;
BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
 PERFORM commerce_actor_organization_user(p_organization_id,p_actor_user_id);
 SELECT * INTO v_preview FROM commerce_catalog_sync_previews
 WHERE organization_id=p_organization_id AND catalog_sync_preview_id=p_preview_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Preview not found' USING ERRCODE='23503'; END IF;
 IF v_preview.status <> 'APPLIED' AND EXISTS (
 SELECT 1 FROM commerce_catalog_sync_preview_rows WHERE catalog_sync_preview_id=p_preview_id
 AND eligible_for_apply AND active AND proposed_action='NEW') THEN
 RAISE EXCEPTION 'Review new products first: explicitly choose Link existing or Create new' USING ERRCODE='22023';
 END IF;
 RETURN commerce_apply_catalog_sync_preview_internal(p_organization_id,p_preview_id,p_idempotency_key,p_actor_user_id);
END;$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".commerce_apply_catalog_sync_preview_internal(p_organization_id character varying, p_preview_id character varying, p_idempotency_key character varying, p_actor_user_id character varying)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}", 'pg_temp'
AS $function$
DECLARE
    v_actor varchar(64);
    v_preview commerce_catalog_sync_previews%ROWTYPE;
    v_provider varchar(64);
    r commerce_catalog_sync_preview_rows%ROWTYPE;
    v_product varchar(64);
    v_mapping varchar(64);
    v_count integer := 0;
    v_created integer := 0;
    v_mapped integer := 0;
BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
    v_actor := commerce_actor_organization_user(p_organization_id, p_actor_user_id);
    IF NULLIF(btrim(p_idempotency_key), '') IS NULL OR length(p_idempotency_key) > 160 THEN
        RAISE EXCEPTION 'A valid idempotency key is required' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_preview FROM commerce_catalog_sync_previews
     WHERE catalog_sync_preview_id = p_preview_id AND organization_id = p_organization_id
     FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Catalog preview was not found' USING ERRCODE = '23503'; END IF;
    IF v_preview.status = 'APPLIED' THEN
        IF v_preview.apply_idempotency_key = p_idempotency_key THEN RETURN v_preview.apply_result; END IF;
        RAISE EXCEPTION 'Catalog preview was already applied' USING ERRCODE = '23505';
    END IF;
    IF v_preview.expires_at <= CURRENT_TIMESTAMP THEN
        RAISE EXCEPTION 'Catalog preview has expired; generate a new preview' USING ERRCODE = '22023';
    END IF;
    IF v_preview.status <> 'READY' THEN RAISE EXCEPTION 'Catalog preview is unavailable' USING ERRCODE = '40001'; END IF;
    SELECT upper(provider)::varchar INTO v_provider
      FROM integration_configurations
     WHERE integration_configuration_id = v_preview.integration_configuration_id
       AND organization_id = p_organization_id
       AND NOT is_deleted
     FOR UPDATE;
    IF v_provider IS NULL THEN RAISE EXCEPTION 'Catalog or integration changed since preview; regenerate preview' USING ERRCODE = '40001'; END IF;
    IF v_provider = 'POYNT' THEN
        PERFORM commerce_validate_mapping_catalog_identity(p_organization_id,
            v_preview.integration_configuration_id,v_preview.store_id,v_preview.external_catalog_id);
        IF v_preview.store_id IS NULL OR NULLIF(btrim(v_preview.external_catalog_id), '') IS NULL THEN
            RAISE EXCEPTION 'Poynt preview lacks verified catalog identity; regenerate preview' USING ERRCODE = '40001';
        END IF;
        PERFORM 1
          FROM commerce_active_store_catalog_sources source
          JOIN poynt_store_catalog_configurations configuration
            ON configuration.organization_id = source.organization_id
           AND configuration.store_id = source.store_id
           AND configuration.integration_configuration_id = source.integration_configuration_id
         WHERE source.organization_id = p_organization_id
           AND source.store_id = v_preview.store_id
           AND source.integration_configuration_id = v_preview.integration_configuration_id
           AND configuration.effective_catalog_id = v_preview.external_catalog_id
         FOR UPDATE OF source, configuration;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Verified Store catalog changed since preview; regenerate preview' USING ERRCODE = '40001';
        END IF;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM product_catalog catalog
         WHERE catalog.product_catalog_id = v_preview.product_catalog_id
           AND catalog.organization_id = p_organization_id
           AND catalog.is_active AND NOT catalog.is_deleted
           AND (catalog.integration_configuration_id IS NULL
                OR catalog.integration_configuration_id = v_preview.integration_configuration_id)
    ) THEN RAISE EXCEPTION 'Catalog changed since preview; regenerate preview' USING ERRCODE = '40001'; END IF;
    IF v_preview.store_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM stores
         WHERE store_id = v_preview.store_id
           AND organization_id = p_organization_id AND NOT is_deleted
    ) THEN RAISE EXCEPTION 'Store changed since preview; regenerate preview' USING ERRCODE = '40001'; END IF;
    IF EXISTS (
        SELECT 1 FROM commerce_catalog_sync_preview_rows
         WHERE catalog_sync_preview_id = p_preview_id
           AND proposed_action IN ('CONFLICT', 'INVALID')
    ) THEN RAISE EXCEPTION 'Catalog preview has unresolved conflicts or invalid records' USING ERRCODE = '23505'; END IF;

    FOR r IN SELECT * FROM commerce_catalog_sync_preview_rows
               WHERE catalog_sync_preview_id = p_preview_id AND eligible_for_apply
               ORDER BY row_number FOR UPDATE
    LOOP
        IF r.proposed_action NOT IN ('NEW', 'MATCHED', 'UPDATE', 'UNCHANGED') OR NOT r.active THEN CONTINUE; END IF;
        IF EXISTS (
            SELECT 1 FROM commerce_product_mappings m
             WHERE m.organization_id=p_organization_id
               AND m.integration_configuration_id=v_preview.integration_configuration_id
               AND m.store_id IS NOT DISTINCT FROM v_preview.store_id
               AND m.external_catalog_id IS NOT DISTINCT FROM v_preview.external_catalog_id
               AND m.external_product_id=r.external_product_id
               AND m.external_variant_id IS NOT DISTINCT FROM r.external_variant_id
               AND NOT m.is_deleted AND m.catalog_retirement_action_id IS NOT NULL
        ) OR EXISTS (
            SELECT 1 FROM commerce_product_snapshots s
             WHERE s.organization_id=p_organization_id
               AND s.integration_configuration_id=v_preview.integration_configuration_id
               AND s.store_id IS NOT DISTINCT FROM v_preview.store_id
               AND s.external_catalog_id IS NOT DISTINCT FROM v_preview.external_catalog_id
               AND s.external_product_id=r.external_product_id
               AND s.external_variant_id IS NOT DISTINCT FROM r.external_variant_id
               AND NOT s.is_deleted AND s.catalog_retirement_action_id IS NOT NULL
        ) THEN
            RAISE EXCEPTION 'Catalogue-retired product requires reviewed restoration before ordinary synchronization'
                USING ERRCODE='23514';
        END IF;
        IF r.canonical_product_id IS NOT NULL THEN
            SELECT product_id INTO v_product FROM product
             WHERE product_id = r.canonical_product_id AND organization_id = p_organization_id AND NOT is_deleted
             FOR UPDATE;
            IF NOT FOUND OR (r.canonical_product_version_no IS NOT NULL
                AND (SELECT version_no FROM product WHERE product_id = v_product) <> r.canonical_product_version_no) THEN
                RAISE EXCEPTION 'Canonical product changed since preview; regenerate preview' USING ERRCODE = '40001';
            END IF;
        ELSE
            IF r.proposed_action <> 'NEW' THEN RAISE EXCEPTION 'Preview contains an unsafe product mapping' USING ERRCODE = '23505'; END IF;
            v_product := generate_runtime_id('PRD');
            -- W230-C: canonical identity retains a human-readable fallback name,
            -- but POS-owned attributes live only on each mapping-specific snapshot.
            -- Nullable product attributes are deliberately omitted on creation.
            INSERT INTO product(product_id, organization_id, product_code, product_name, status_id,
                product_catalog_id, created_by, updated_by)
            VALUES(v_product, p_organization_id,
                'POS-' || upper(substr(md5(v_preview.integration_configuration_id || ':' ||
                    coalesce(v_preview.external_catalog_id, '') || ':' || r.external_product_id || ':' ||
                    coalesce(r.external_variant_id, '')), 1, 24)),
                r.product_name, 'entity-status-product-active', v_preview.product_catalog_id,
                p_actor_user_id, p_actor_user_id);
            v_created := v_created + 1;
        END IF;
        IF r.commerce_product_mapping_id IS NOT NULL THEN
            SELECT commerce_product_mapping_id INTO v_mapping FROM commerce_product_mappings
             WHERE commerce_product_mapping_id = r.commerce_product_mapping_id
               AND organization_id = p_organization_id
               AND integration_configuration_id = v_preview.integration_configuration_id
               AND store_id IS NOT DISTINCT FROM v_preview.store_id
               AND external_catalog_id IS NOT DISTINCT FROM v_preview.external_catalog_id
               AND external_product_id = r.external_product_id
               AND external_variant_id IS NOT DISTINCT FROM r.external_variant_id
               AND NOT is_deleted FOR UPDATE;
            IF NOT FOUND OR r.mapping_version_no IS NULL
               OR (SELECT product_id FROM commerce_product_mappings WHERE commerce_product_mapping_id = v_mapping) IS DISTINCT FROM v_product
               OR (SELECT version_no FROM commerce_product_mappings WHERE commerce_product_mapping_id = v_mapping) <> r.mapping_version_no THEN
                RAISE EXCEPTION 'Commerce mapping changed since preview; regenerate preview' USING ERRCODE = '40001';
            END IF;
            UPDATE commerce_product_mappings
               SET external_sku = r.external_sku, is_active = true, updated_at = CURRENT_TIMESTAMP,
                   updated_by = v_actor, version_no = version_no + 1
             WHERE commerce_product_mapping_id = v_mapping
               AND (external_sku IS DISTINCT FROM r.external_sku OR NOT is_active);
        ELSE
            SELECT commerce_product_mapping_id INTO v_mapping FROM commerce_product_mappings
             WHERE organization_id = p_organization_id
               AND integration_configuration_id = v_preview.integration_configuration_id
               AND store_id IS NOT DISTINCT FROM v_preview.store_id
               AND external_catalog_id IS NOT DISTINCT FROM v_preview.external_catalog_id
               AND external_product_id = r.external_product_id
               AND external_variant_id IS NOT DISTINCT FROM r.external_variant_id
               AND NOT is_deleted FOR UPDATE;
            IF FOUND THEN RAISE EXCEPTION 'Commerce mapping changed since preview; regenerate preview' USING ERRCODE = '40001'; END IF;
            v_mapping := generate_runtime_id('CPM');
            INSERT INTO commerce_product_mappings(commerce_product_mapping_id, organization_id, product_id,
                integration_configuration_id, store_id, external_catalog_id, external_product_id,
                external_variant_id, external_sku, is_active, created_by, updated_by)
            VALUES(v_mapping, p_organization_id, v_product, v_preview.integration_configuration_id,
                v_preview.store_id, v_preview.external_catalog_id, r.external_product_id,
                r.external_variant_id, r.external_sku, true, v_actor, v_actor);
        END IF;
        INSERT INTO commerce_product_snapshots(commerce_product_snapshot_id, organization_id,
            integration_configuration_id, store_id, external_catalog_id, commerce_product_mapping_id,
            external_product_id, external_variant_id, external_sku, product_name, description,
            currency_code, unit_price_minor_snapshot, is_active, source_updated_at,
            external_categories, category_metadata_available, created_by, updated_by)
        VALUES(generate_runtime_id('CPS'), p_organization_id, v_preview.integration_configuration_id,
            v_preview.store_id, v_preview.external_catalog_id, v_mapping, r.external_product_id,
            r.external_variant_id, r.external_sku, r.product_name, r.description, r.currency_code,
            r.unit_price_minor, r.active, r.source_updated_at,
            CASE WHEN r.category_metadata_available THEN COALESCE(r.external_categories, '[]'::jsonb) ELSE NULL END,
            r.category_metadata_available, v_actor, v_actor)
        ON CONFLICT (organization_id, integration_configuration_id, (COALESCE(store_id, '')),
            (COALESCE(external_catalog_id, '')), external_product_id,
            (COALESCE(external_variant_id, ''))) WHERE NOT is_deleted DO UPDATE
        SET commerce_product_mapping_id = v_mapping, external_sku = EXCLUDED.external_sku,
            product_name = EXCLUDED.product_name, description = EXCLUDED.description,
            currency_code = EXCLUDED.currency_code, unit_price_minor_snapshot = EXCLUDED.unit_price_minor_snapshot,
            is_active = EXCLUDED.is_active, source_updated_at = EXCLUDED.source_updated_at,
            external_categories = CASE WHEN EXCLUDED.category_metadata_available
                THEN EXCLUDED.external_categories ELSE commerce_product_snapshots.external_categories END,
            category_metadata_available = commerce_product_snapshots.category_metadata_available
                OR EXCLUDED.category_metadata_available,
            last_synced_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP,
            updated_by = v_actor, version_no = commerce_product_snapshots.version_no + 1
        WHERE commerce_product_snapshots.commerce_product_mapping_id IS DISTINCT FROM v_mapping
           OR commerce_product_snapshots.external_sku IS DISTINCT FROM EXCLUDED.external_sku
           OR commerce_product_snapshots.product_name IS DISTINCT FROM EXCLUDED.product_name
           OR commerce_product_snapshots.description IS DISTINCT FROM EXCLUDED.description
           OR commerce_product_snapshots.currency_code IS DISTINCT FROM EXCLUDED.currency_code
           OR commerce_product_snapshots.unit_price_minor_snapshot IS DISTINCT FROM EXCLUDED.unit_price_minor_snapshot
           OR commerce_product_snapshots.is_active IS DISTINCT FROM EXCLUDED.is_active
           OR (EXCLUDED.category_metadata_available AND (
                NOT commerce_product_snapshots.category_metadata_available
                OR NOT (
                    COALESCE(commerce_product_snapshots.external_categories, '[]'::jsonb)
                        @> COALESCE(EXCLUDED.external_categories, '[]'::jsonb)
                    AND COALESCE(EXCLUDED.external_categories, '[]'::jsonb)
                        @> COALESCE(commerce_product_snapshots.external_categories, '[]'::jsonb)
                )
           ));
        v_mapped := v_mapped + 1;
        v_count := v_count + 1;
    END LOOP;
    UPDATE commerce_catalog_sync_previews
       SET status = 'APPLIED', applied_at = CURRENT_TIMESTAMP, applied_by = v_actor,
           apply_idempotency_key = p_idempotency_key,
           apply_result = jsonb_build_object('previewId', p_preview_id, 'createdCount', v_created,
               'appliedCount', v_count, 'mappedCount', v_mapped),
           version_no = version_no + 1
     WHERE catalog_sync_preview_id = p_preview_id;
    RETURN (SELECT apply_result FROM commerce_catalog_sync_previews WHERE catalog_sync_preview_id = p_preview_id);
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".commerce_bulk_resolve_catalog_sync_preview_rows(p_organization_id character varying, p_preview_id character varying, p_selections jsonb, p_actor_user_id character varying)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}", 'pg_temp'
AS $function$
DECLARE
    v_preview commerce_catalog_sync_previews%ROWTYPE;
    v_item jsonb;
    v_number integer;
    v_product varchar(64);
    v_version integer;
    v_count integer := 0;
    v_total integer;
BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
    IF NOT can_administer_organization(p_organization_id, p_actor_user_id) THEN
        RAISE EXCEPTION 'Organization administration is not permitted' USING ERRCODE='42501';
    END IF;
    IF p_selections IS NULL OR jsonb_typeof(p_selections) <> 'array' THEN
        RAISE EXCEPTION 'Bulk selection must be an array' USING ERRCODE='22023';
    END IF;
    v_total := jsonb_array_length(p_selections);
    IF v_total < 1 OR v_total > 500 THEN
        RAISE EXCEPTION 'Bulk selection must contain 1 to 500 rows' USING ERRCODE='22023';
    END IF;
    SELECT * INTO v_preview FROM commerce_catalog_sync_previews
      WHERE catalog_sync_preview_id=p_preview_id AND organization_id=p_organization_id
      FOR UPDATE;
    IF NOT FOUND OR v_preview.status <> 'READY' OR v_preview.expires_at <= CURRENT_TIMESTAMP THEN
        RAISE EXCEPTION 'Catalog preview is unavailable; regenerate it' USING ERRCODE='40001';
    END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_selections) item
      WHERE jsonb_typeof(item) <> 'object'
         OR (item->>'rowNumber') !~ '^[0-9]+$'
         OR length(coalesce(item->>'productId','')) NOT BETWEEN 1 AND 64
         OR (item->>'expectedVersion') !~ '^[0-9]+$'
    ) THEN
        RAISE EXCEPTION 'Invalid bulk Product selection' USING ERRCODE='22023';
    END IF;
    IF (SELECT count(DISTINCT item->>'rowNumber') FROM jsonb_array_elements(p_selections) item) <> v_total THEN
        RAISE EXCEPTION 'Duplicate preview row in bulk selection' USING ERRCODE='22023';
    END IF;
    -- Every call is in this PostgreSQL function's transaction: any failure rolls back all selections.
    FOR v_item IN SELECT value FROM jsonb_array_elements(p_selections) LOOP
        v_number := (v_item->>'rowNumber')::integer;
        v_product := v_item->>'productId';
        v_version := (v_item->>'expectedVersion')::integer;
        IF NOT EXISTS (
           SELECT 1 FROM commerce_catalog_sync_preview_rows r
           WHERE r.catalog_sync_preview_id=p_preview_id AND r.row_number=v_number
             AND r.proposed_action='NEW' AND r.eligible_for_apply AND r.active
        ) THEN
           RAISE EXCEPTION 'Bulk selection includes a row that is not eligible for linking' USING ERRCODE='40001';
        END IF;
        IF NOT commerce_resolve_catalog_sync_preview_row(
          p_organization_id,p_preview_id,v_number,v_product,v_version,p_actor_user_id
        ) THEN
           RAISE EXCEPTION 'Bulk selection failed' USING ERRCODE='40001';
        END IF;
        v_count := v_count + 1;
    END LOOP;
    RETURN jsonb_build_object('resolvedCount',v_count);
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".commerce_create_catalog_sync_preview(p_organization_id character varying, p_integration_configuration_id character varying, p_product_catalog_id character varying, p_store_id character varying, p_external_catalog_id character varying, p_rows jsonb, p_actor_user_id character varying)
 RETURNS character varying
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}", 'pg_temp'
AS $function$
DECLARE
    v_actor varchar(64);
    v_preview varchar(64);
    v_catalog_id varchar(160);
    v_provider varchar(64);
    r record;
BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
    v_actor := commerce_actor_organization_user(p_organization_id, p_actor_user_id);
    IF jsonb_typeof(COALESCE(p_rows, '[]'::jsonb)) <> 'array'
       OR jsonb_array_length(COALESCE(p_rows, '[]'::jsonb)) > 2000 THEN
        RAISE EXCEPTION 'Catalog preview is invalid or exceeds the maximum size' USING ERRCODE = '22023';
    END IF;
    SELECT upper(provider)::varchar INTO v_provider
      FROM integration_configurations
     WHERE integration_configuration_id = p_integration_configuration_id
       AND organization_id = p_organization_id
       AND NOT is_deleted;
    IF v_provider IS NULL THEN RAISE EXCEPTION 'Commerce integration is unavailable' USING ERRCODE = '23503'; END IF;
    IF NOT EXISTS (
        SELECT 1 FROM product_catalog
         WHERE product_catalog_id = p_product_catalog_id
           AND organization_id = p_organization_id
           AND NOT is_deleted AND is_active
           AND (integration_configuration_id IS NULL OR integration_configuration_id = p_integration_configuration_id)
    ) THEN RAISE EXCEPTION 'Product catalog is unavailable for this integration' USING ERRCODE = '23503'; END IF;
    IF p_store_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM stores
         WHERE store_id = p_store_id AND organization_id = p_organization_id AND NOT is_deleted
    ) THEN RAISE EXCEPTION 'Store is not in organization' USING ERRCODE = '23503'; END IF;
    IF v_provider = 'POYNT' AND p_store_id IS NULL THEN
        RAISE EXCEPTION 'A Store-scoped verified Poynt catalog is required for synchronization'
            USING ERRCODE = '22023';
    END IF;
    v_catalog_id := commerce_validate_mapping_catalog_identity(
        p_organization_id, p_integration_configuration_id, p_store_id, p_external_catalog_id
    );
    v_preview := generate_runtime_id('CSP');
    INSERT INTO commerce_catalog_sync_previews(
        catalog_sync_preview_id, organization_id, integration_configuration_id,
        product_catalog_id, store_id, external_catalog_id, expires_at, created_by
    ) VALUES (
        v_preview, p_organization_id, p_integration_configuration_id,
        p_product_catalog_id, p_store_id, v_catalog_id,
        CURRENT_TIMESTAMP + interval '30 minutes', v_actor
    );
    FOR r IN SELECT * FROM jsonb_to_recordset(p_rows) AS x(
        "rowNumber" integer, "externalProductId" varchar, "externalVariantId" varchar,
        "externalSku" varchar, "productName" varchar, description varchar,
        "currencyCode" varchar, "unitPriceMinor" bigint, active boolean,
        "sourceUpdatedAt" timestamptz, "canonicalProductId" varchar,
        "canonicalProductVersionNo" integer, "mappingId" varchar,
        "mappingVersionNo" integer, action varchar, reason varchar,
        "hasDependentBusinessRules" boolean, "eligibleForApply" boolean,
        "previousAttributes" jsonb, "proposedAttributes" jsonb,
        "externalCategories" jsonb, "categoryMetadataAvailable" boolean
    ) LOOP
        INSERT INTO commerce_catalog_sync_preview_rows(
            catalog_sync_preview_row_id, catalog_sync_preview_id, row_number,
            external_product_id, external_variant_id, external_sku, product_name,
            description, currency_code, unit_price_minor, active, source_updated_at,
            canonical_product_id, canonical_product_version_no,
            commerce_product_mapping_id, mapping_version_no, proposed_action, reason,
            has_dependent_business_rules, eligible_for_apply, previous_attributes,
            proposed_attributes, external_categories, category_metadata_available
        ) VALUES (
            generate_runtime_id('CSR'), v_preview, r."rowNumber",
            btrim(r."externalProductId"), NULLIF(btrim(r."externalVariantId"), ''),
            NULLIF(btrim(r."externalSku"), ''), btrim(r."productName"),
            NULLIF(btrim(r.description), ''), upper(btrim(r."currencyCode")),
            r."unitPriceMinor", COALESCE(r.active, true), r."sourceUpdatedAt",
            NULLIF(btrim(r."canonicalProductId"), ''), r."canonicalProductVersionNo",
            NULLIF(btrim(r."mappingId"), ''), r."mappingVersionNo", upper(btrim(r.action)),
            NULLIF(btrim(r.reason), ''), COALESCE(r."hasDependentBusinessRules", false),
            COALESCE(r."eligibleForApply", false), r."previousAttributes",
            r."proposedAttributes", COALESCE(r."externalCategories", '[]'::jsonb),
            COALESCE(r."categoryMetadataAvailable", false)
        );
    END LOOP;
    RETURN v_preview;
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".commerce_resolve_catalog_sync_preview_row(p_organization_id character varying, p_preview_id character varying, p_row_number integer, p_product_id character varying, p_expected_product_version_no integer, p_actor_user_id character varying)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}", 'pg_temp'
AS $function$
DECLARE
    v_actor varchar(64);
    v_preview commerce_catalog_sync_previews%ROWTYPE;
    v_row commerce_catalog_sync_preview_rows%ROWTYPE;
    v_product product%ROWTYPE;
BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
    v_actor := commerce_actor_organization_user(p_organization_id, p_actor_user_id);
    SELECT * INTO v_preview
      FROM commerce_catalog_sync_previews
     WHERE catalog_sync_preview_id = p_preview_id
       AND organization_id = p_organization_id
     FOR UPDATE;
    IF NOT FOUND OR v_preview.status <> 'READY' OR v_preview.expires_at <= CURRENT_TIMESTAMP THEN
        RAISE EXCEPTION 'Catalog preview is unavailable; generate a fresh preview' USING ERRCODE = '40001';
    END IF;

    SELECT * INTO v_row
      FROM commerce_catalog_sync_preview_rows
     WHERE catalog_sync_preview_id = v_preview.catalog_sync_preview_id
       AND row_number = p_row_number
     FOR UPDATE;
    IF NOT FOUND OR v_row.proposed_action NOT IN ('NEW','CONFLICT')
       OR NOT v_row.eligible_for_apply AND v_row.proposed_action = 'NEW' THEN
        RAISE EXCEPTION 'Preview row is not eligible for existing Product linking' USING ERRCODE = '22023';
    END IF;
    IF v_row.external_product_id IS NULL OR NULLIF(btrim(v_row.product_name), '') IS NULL
       OR NOT v_row.active THEN
        RAISE EXCEPTION 'Invalid or inactive external Product cannot be linked' USING ERRCODE = '22023';
    END IF;
    IF v_row.proposed_action = 'NEW'
       AND (v_row.commerce_product_mapping_id IS NOT NULL OR v_row.canonical_product_id IS NOT NULL) THEN
        RAISE EXCEPTION 'Preview already has a Product identity; generate a fresh preview' USING ERRCODE = '40001';
    END IF;

    SELECT * INTO v_product FROM product
     WHERE organization_id = p_organization_id AND product_id = p_product_id
       AND NOT is_deleted AND status_id = 'entity-status-product-active'
     FOR UPDATE;
    IF NOT FOUND OR p_expected_product_version_no IS NULL
       OR v_product.version_no <> p_expected_product_version_no THEN
        RAISE EXCEPTION 'Existing Memgine Product changed since selection; retry' USING ERRCODE = '40001';
    END IF;

    -- Catalog-qualified Store identity. Reject if an external Product is already mapped.
    IF EXISTS (
        SELECT 1 FROM commerce_product_mappings m
         WHERE m.organization_id = p_organization_id
           AND m.integration_configuration_id = v_preview.integration_configuration_id
           AND m.store_id IS NOT DISTINCT FROM v_preview.store_id
           AND m.external_catalog_id IS NOT DISTINCT FROM v_preview.external_catalog_id
           AND m.external_product_id = v_row.external_product_id
           AND m.external_variant_id IS NOT DISTINCT FROM v_row.external_variant_id
           AND NOT m.is_deleted
           AND (v_row.commerce_product_mapping_id IS NULL OR
                m.commerce_product_mapping_id <> v_row.commerce_product_mapping_id)
    ) THEN
        RAISE EXCEPTION 'External Product identity is already mapped; regenerate preview' USING ERRCODE = '23505';
    END IF;

    -- Preserve all external attributes in the preview; only resolve canonical identity.
    UPDATE commerce_catalog_sync_preview_rows
       SET canonical_product_id = v_product.product_id,
           canonical_product_version_no = v_product.version_no,
           resolved_canonical_product_id = v_product.product_id,
           resolved_canonical_product_version_no = v_product.version_no,
           resolved_at = CURRENT_TIMESTAMP,
           resolved_by = v_actor,
           proposed_action = 'MATCHED',
           eligible_for_apply = true,
           reason = 'Administrator explicitly linked existing Memgine Product'
     WHERE catalog_sync_preview_row_id = v_row.catalog_sync_preview_row_id;
    RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".commerce_reviewed_partial_apply_catalog_sync_preview(p_organization_id character varying, p_preview_id character varying, p_idempotency_key character varying, p_row_numbers jsonb, p_create_rows jsonb, p_actor_user_id character varying)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}", 'pg_temp'
AS $function$
DECLARE
    v_preview commerce_catalog_sync_previews%ROWTYPE;
    v_count integer;
    v_result jsonb;
    v_prior jsonb;
    v_new_count integer;
BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
    -- Uses the same authorization as the full apply function.
    PERFORM commerce_actor_organization_user(p_organization_id,p_actor_user_id);
    IF NULLIF(btrim(p_idempotency_key),'') IS NULL OR length(p_idempotency_key)>160 THEN
      RAISE EXCEPTION 'A valid idempotency key is required' USING ERRCODE='22023';
    END IF;
    SELECT * INTO v_preview FROM commerce_catalog_sync_previews
     WHERE catalog_sync_preview_id=p_preview_id AND organization_id=p_organization_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Preview not found' USING ERRCODE='23503'; END IF;
    IF v_preview.status='APPLIED' THEN
      IF v_preview.apply_idempotency_key=p_idempotency_key THEN RETURN v_preview.apply_result; END IF;
      RAISE EXCEPTION 'Preview was already applied' USING ERRCODE='23505';
    END IF;
    IF v_preview.status <> 'READY' OR v_preview.expires_at <= CURRENT_TIMESTAMP THEN
      RAISE EXCEPTION 'Preview is not ready or has expired; fetch a fresh preview' USING ERRCODE='40001';
    END IF;
    IF p_row_numbers IS NULL OR jsonb_typeof(p_row_numbers)<>'array' THEN
      RAISE EXCEPTION 'Selected rows must be an array' USING ERRCODE='22023';
    END IF;
    v_count:=jsonb_array_length(p_row_numbers);
    IF v_count<1 OR v_count>500 THEN
      RAISE EXCEPTION 'Select 1-500 rows' USING ERRCODE='22023';
    END IF;
    IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_row_numbers) e
       WHERE jsonb_typeof(e.value)<>'number' OR (e.value#>>'{}') !~ '^[1-9][0-9]*$'
          OR length(e.value#>>'{}')>9) THEN
      RAISE EXCEPTION 'Invalid selected row number' USING ERRCODE='22023';
    END IF;
    IF (SELECT count(DISTINCT e.value) FROM jsonb_array_elements(p_row_numbers) e)<>v_count THEN
      RAISE EXCEPTION 'Duplicate selected row number' USING ERRCODE='22023';
    END IF;
    -- Require each selected row to be an eligible, active, new external identity.
    -- NEW creates a canonical Product; MATCHED uses the reviewed canonical identity.
    IF (SELECT count(*) FROM commerce_catalog_sync_preview_rows r
        WHERE r.catalog_sync_preview_id=p_preview_id
          AND r.row_number IN (SELECT (e.value#>>'{}')::integer FROM jsonb_array_elements(p_row_numbers) e)
          AND r.proposed_action IN ('NEW','MATCHED') AND r.eligible_for_apply
          AND r.commerce_product_mapping_id IS NULL AND r.active
          AND ((r.proposed_action='NEW' AND r.canonical_product_id IS NULL)
            OR (r.proposed_action='MATCHED' AND r.canonical_product_id IS NOT NULL)))<>v_count THEN
      RAISE EXCEPTION 'Selected rows must be eligible NEW or newly MATCHED Products' USING ERRCODE='40001';
    END IF;
    SELECT count(*) INTO v_new_count FROM commerce_catalog_sync_preview_rows r
      WHERE r.catalog_sync_preview_id=p_preview_id AND r.proposed_action='NEW'
        AND r.row_number IN (SELECT (e.value#>>'{}')::integer FROM jsonb_array_elements(p_row_numbers) e);
    -- Exact explicit creation decisions, not merely generic approval.
    IF jsonb_typeof(p_create_rows) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'Explicit new product decisions are required' USING ERRCODE='22023';
    END IF;
    IF jsonb_array_length(p_create_rows) <> v_new_count OR
      (SELECT COALESCE(jsonb_agg(to_jsonb(r.row_number) ORDER BY r.row_number),'[]'::jsonb)
       FROM commerce_catalog_sync_preview_rows r
       WHERE r.catalog_sync_preview_id=p_preview_id AND r.proposed_action='NEW'
         AND r.row_number IN (SELECT (e.value#>>'{}')::integer FROM jsonb_array_elements(p_row_numbers) e))
      IS DISTINCT FROM (SELECT COALESCE(jsonb_agg(e.value ORDER BY e.value),'[]'::jsonb) FROM jsonb_array_elements(p_create_rows) e) THEN
      RAISE EXCEPTION 'Review and explicitly approve each new product before synchronization' USING ERRCODE='22023';
    END IF;
    -- Capture *all* original flags before restricting this preview to this batch.
    SELECT COALESCE(jsonb_agg(jsonb_build_object('n',r.row_number,'eligible',r.eligible_for_apply)),'[]'::jsonb)
      INTO v_prior FROM commerce_catalog_sync_preview_rows r WHERE r.catalog_sync_preview_id=p_preview_id;
    -- No unselected NEW, MATCHED, UPDATE, UNCHANGED, or other row may be applied.
    UPDATE commerce_catalog_sync_preview_rows r SET eligible_for_apply=false
      WHERE r.catalog_sync_preview_id=p_preview_id
        AND r.row_number NOT IN (SELECT (e.value#>>'{}')::integer FROM jsonb_array_elements(p_row_numbers) e);
    -- IMPORTANT: current full apply may reject unrelated CONFLICT/INVALID rows.
    -- This deliberately errs closed rather than modifying their action semantics.
    v_result:=commerce_apply_catalog_sync_preview_internal(p_organization_id,p_preview_id,p_idempotency_key,p_actor_user_id);
    IF COALESCE((v_result->>'createdCount')::integer,-1)<>v_new_count
        OR COALESCE((v_result->>'mappedCount')::integer,0)<>v_count THEN
      RAISE EXCEPTION 'Partial synchronization created or mapped an unexpected number of Products; rolled back' USING ERRCODE='40001';
    END IF;
    -- Restore original row eligibility for auditing the applied preview.
    UPDATE commerce_catalog_sync_preview_rows r
       SET eligible_for_apply=(j.value->>'eligible')::boolean
      FROM jsonb_array_elements(v_prior) j
      WHERE r.catalog_sync_preview_id=p_preview_id AND r.row_number=(j.value->>'n')::integer;
    RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".deactivate_commerce_product_mapping(p_organization_id character varying, p_commerce_product_mapping_id character varying, p_actor_user_id character varying)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}", 'pg_temp'
AS $function$
DECLARE
    v_actor varchar(64);
    v_mapping commerce_product_mappings%ROWTYPE;
    v_version integer;
    v_previews varchar[];
    v_removed_at timestamptz;
BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
    v_actor := organization_product_actor(p_organization_id,p_actor_user_id);
    SELECT * INTO v_mapping FROM commerce_product_mappings
    WHERE organization_id=p_organization_id AND commerce_product_mapping_id=p_commerce_product_mapping_id
      AND NOT is_deleted;
    IF NOT FOUND THEN RAISE EXCEPTION 'Commerce product mapping not found' USING ERRCODE='23503'; END IF;
    v_version := v_mapping.version_no;

    -- Apply locks previews before mapping rows. Use the same lock order.
    -- Only previews containing this exact external identity are affected.
    SELECT coalesce(array_agg(x.catalog_sync_preview_id),ARRAY[]::varchar[]) INTO v_previews
    FROM (
        SELECT p.catalog_sync_preview_id FROM commerce_catalog_sync_previews p
        WHERE p.organization_id=p_organization_id AND p.status='READY'
          AND p.expires_at>CURRENT_TIMESTAMP
          AND p.integration_configuration_id=v_mapping.integration_configuration_id
          AND p.store_id IS NOT DISTINCT FROM v_mapping.store_id
          AND p.external_catalog_id IS NOT DISTINCT FROM v_mapping.external_catalog_id
          AND EXISTS (SELECT 1 FROM commerce_catalog_sync_preview_rows r
            WHERE r.catalog_sync_preview_id=p.catalog_sync_preview_id
              AND r.external_product_id=v_mapping.external_product_id
              AND r.external_variant_id IS NOT DISTINCT FROM v_mapping.external_variant_id)
        ORDER BY p.catalog_sync_preview_id FOR UPDATE OF p
    ) x;
    SELECT * INTO v_mapping FROM commerce_product_mappings
    WHERE organization_id=p_organization_id AND commerce_product_mapping_id=p_commerce_product_mapping_id
      AND NOT is_deleted FOR UPDATE;
    IF NOT FOUND OR v_mapping.version_no<>v_version THEN
        RAISE EXCEPTION 'Mapping changed; refresh and retry' USING ERRCODE='40001';
    END IF;

    -- Check committed pending work while holding the mapping row lock.
    -- Concurrent transaction creation requires separate DEV verification.
    IF EXISTS (
        SELECT 1 FROM redemption_transaction_item i JOIN redemption_transaction r USING(redemption_transaction_id)
        WHERE r.organization_id=p_organization_id AND i.commerce_product_mapping_id=p_commerce_product_mapping_id
          AND (r.status='RESERVED' OR (r.status='PENDING' AND
              (r.expires_at IS NULL OR r.expires_at>CURRENT_TIMESTAMP AT TIME ZONE 'UTC')))
    ) OR EXISTS (
        SELECT 1 FROM commerce_transaction_lines l JOIN commerce_transactions t USING(commerce_transaction_id)
        WHERE t.organization_id=p_organization_id AND l.commerce_product_mapping_id=p_commerce_product_mapping_id
          AND NOT l.is_deleted AND NOT t.is_deleted
          AND t.status NOT IN ('COMPLETED','CANCELLED','PROVIDER_FAILED')
    ) OR EXISTS (
        SELECT 1 FROM fulfillment_items i JOIN fulfillments f USING(fulfillment_id)
        JOIN statuses s ON s.status_id=f.fulfillment_status_id
        WHERE f.organization_id=p_organization_id AND i.commerce_product_mapping_id=p_commerce_product_mapping_id
          AND s.status_code NOT IN ('FULFILLED','CANCELLED')
    ) OR EXISTS (
        SELECT 1 FROM payment_intents p
        LEFT JOIN commerce_transactions t ON t.commerce_transaction_id=p.commerce_transaction_id
          AND t.organization_id=p.organization_id
        WHERE p.organization_id=p_organization_id
          AND (coalesce((p.fulfillment_checkout #> '{quote,lines}') @>
                       jsonb_build_array(jsonb_build_object('mappingId',p_commerce_product_mapping_id)),false)
               OR EXISTS (SELECT 1 FROM commerce_transaction_lines l
                 WHERE l.commerce_transaction_id=p.commerce_transaction_id AND NOT l.is_deleted
                   AND l.commerce_product_mapping_id=p_commerce_product_mapping_id))
          AND (p.status IN ('PENDING','PROCESSING')
            OR (p.status='SUCCEEDED' AND p.fulfillment_checkout IS NOT NULL
                AND coalesce(t.status,'DRAFT') NOT IN ('COMPLETED','CANCELLED')
                AND NOT EXISTS (SELECT 1 FROM fulfillments f
                    WHERE f.organization_id=p.organization_id AND f.commerce_transaction_id=p.commerce_transaction_id))
            OR EXISTS (SELECT 1 FROM poynt_collect_financial_exceptions e
                WHERE e.organization_id=p.organization_id AND e.case_status IN ('OPEN','UNDER_REVIEW')
                  AND (e.payment_intent_id=p.payment_intent_id OR e.related_payment_intent_id=p.payment_intent_id)))
    ) THEN
        RAISE EXCEPTION 'Product mapping has pending transactions, payments or active orders' USING ERRCODE='P3351';
    END IF;

    v_removed_at := clock_timestamp();
    UPDATE commerce_product_mappings SET is_active=false,is_deleted=true,
        updated_at=v_removed_at,updated_by=v_actor,version_no=version_no+1
    WHERE organization_id=p_organization_id AND commerce_product_mapping_id=p_commerce_product_mapping_id;
    -- Retain last-known price and identity, but do not advertise this snapshot as active.
    UPDATE commerce_product_snapshots SET is_active=false,updated_at=v_removed_at,
        updated_by=v_actor,version_no=version_no+1
    WHERE organization_id=p_organization_id AND commerce_product_mapping_id=p_commerce_product_mapping_id
      AND is_active AND NOT is_deleted;
    UPDATE commerce_catalog_sync_previews SET status='EXPIRED',expires_at=least(expires_at,v_removed_at),version_no=version_no+1
    WHERE organization_id=p_organization_id AND catalog_sync_preview_id=ANY(v_previews) AND status='READY';
    RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".organization_save_poynt_terminal_binding(p_organization_id character varying, p_integration_id character varying, p_binding_id character varying, p_store_id character varying, p_device_name character varying, p_poynt_store_id character varying, p_poynt_terminal_id character varying, p_active boolean, p_actor_user_id character varying, p_create boolean)
 RETURNS character varying
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}", 'pg_temp'
AS $function$

DECLARE
    v_binding poynt_terminal_bindings%ROWTYPE;
    v_device pos_devices%ROWTYPE;
    v_business_id varchar;
    v_config_store_id varchar;
    v_catalog_id varchar;
    v_actor varchar;

BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);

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

-- Other current catalogue and selected-product write entrypoints.

CREATE OR REPLACE FUNCTION "${schemaName}".commerce_confirm_bulk_product_relink(p_org character varying, p_store character varying, p_integration character varying, p_catalog character varying, p_target_catalog character varying, p_entries jsonb, p_reason character varying, p_key character varying, p_actor character varying)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}", 'pg_temp'
AS $function$
DECLARE e jsonb; v jsonb; fresh jsonb; r jsonb; prior commerce_product_relink_batches%ROWTYPE;
  batch varchar(64); payload jsonb; result_rows jsonb := '[]'::jsonb; result jsonb;
BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_org,false);
  IF NOT can_administer_organization(p_org,p_actor) THEN
    RAISE EXCEPTION 'Organization administration is not permitted' USING ERRCODE='42501';
  END IF;
  IF NULLIF(btrim(p_reason),'') IS NULL OR length(p_reason)>500 OR NULLIF(btrim(p_key),'') IS NULL OR length(p_key)>160 THEN
    RAISE EXCEPTION 'Reason and approval key are required' USING ERRCODE='22023';
  END IF;
  IF jsonb_typeof(p_entries) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Invalid selection' USING ERRCODE='22023'; END IF;
  IF jsonb_array_length(p_entries) NOT BETWEEN 1 AND 500 THEN RAISE EXCEPTION 'Invalid selection size' USING ERRCODE='22023'; END IF;
  SELECT jsonb_build_object('store',p_store,'integration',p_integration,'catalog',p_catalog,'targetCatalog',p_target_catalog,
    'entries',jsonb_agg(x ORDER BY x->>'mappingId'),'reason',btrim(p_reason)) INTO payload FROM jsonb_array_elements(p_entries) x;
  PERFORM pg_advisory_xact_lock(hashtextextended('bulk-relink:'||p_org||':'||p_key,0));
  SELECT * INTO prior FROM commerce_product_relink_batches WHERE organization_id=p_org AND idempotency_key=p_key;
  IF FOUND THEN
    IF prior.actor_user_id<>p_actor OR prior.request_payload IS DISTINCT FROM payload THEN
      RAISE EXCEPTION 'Approval key already used for a different request' USING ERRCODE='22023';
    END IF;
    RETURN prior.result_payload;
  END IF;
  -- Deterministic locks; existing single relink function also validates versions.
  PERFORM 1 FROM commerce_product_mappings m WHERE m.organization_id=p_org
    AND m.commerce_product_mapping_id IN (SELECT x->>'mappingId' FROM jsonb_array_elements(p_entries) x)
    ORDER BY m.commerce_product_mapping_id FOR UPDATE;
  PERFORM 1 FROM product p WHERE p.organization_id=p_org
    AND p.product_id IN (SELECT x->>'targetProductId' FROM jsonb_array_elements(p_entries) x)
    ORDER BY p.product_id FOR UPDATE;
  fresh := commerce_preview_bulk_product_relink(p_org,p_store,p_integration,p_catalog,p_target_catalog,p_entries,p_actor);
  FOR e IN SELECT value FROM jsonb_array_elements(p_entries) LOOP
    SELECT x INTO v FROM jsonb_array_elements(fresh->'rows') x WHERE x->>'mappingId'=e->>'mappingId';
    IF (e->>'expectedMappingVersionNo')::integer IS DISTINCT FROM (v->>'expectedMappingVersionNo')::integer
      OR (e->>'expectedTargetProductVersionNo')::integer IS DISTINCT FROM (v->>'targetProductVersionNo')::integer
      OR (e->>'benefitCount')::integer IS DISTINCT FROM (v->>'benefitCount')::integer
      OR (e->>'offerCount')::integer IS DISTINCT FROM (v->>'offerCount')::integer THEN
      RAISE EXCEPTION 'Product links or configuration changed. Review again.' USING ERRCODE='40001';
    END IF;
  END LOOP;
  batch := generate_runtime_id('CPB');
  INSERT INTO commerce_product_relink_batches VALUES(batch,p_org,p_actor,p_key,payload,'{}'::jsonb,CURRENT_TIMESTAMP);
  FOR e IN SELECT value FROM jsonb_array_elements(p_entries) ORDER BY value->>'mappingId' LOOP
    r := commerce_confirm_manual_product_relink(p_org,(e->>'mappingId')::varchar,(e->>'targetProductId')::varchar,
      (e->>'expectedMappingVersionNo')::integer,(e->>'expectedTargetProductVersionNo')::integer,p_reason,p_actor);
    IF (r->>'changed')::boolean IS DISTINCT FROM true THEN RAISE EXCEPTION 'Link changed; review again' USING ERRCODE='40001'; END IF;
    UPDATE commerce_product_mapping_relink_audit SET batch_id=batch WHERE relink_audit_id=r->>'auditId' AND organization_id=p_org;
    IF NOT FOUND THEN RAISE EXCEPTION 'Mapping audit missing'; END IF;
    result_rows := result_rows || jsonb_build_array(r);
  END LOOP;
  result := jsonb_build_object('batchId',batch,'changedCount',jsonb_array_length(result_rows),'rows',result_rows);
  UPDATE commerce_product_relink_batches SET result_payload=result WHERE batch_id=batch;
  RETURN result;
END;$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".commerce_confirm_manual_product_relink(p_organization_id character varying, p_mapping_id character varying, p_target_product_id character varying, p_expected_mapping_version_no integer, p_expected_target_product_version_no integer, p_reason character varying, p_actor_user_id character varying)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}", 'pg_temp'
AS $function$
DECLARE
  m commerce_product_mappings%ROWTYPE;
  t product%ROWTYPE;
  v_actor varchar(64);
  v_preview jsonb;
  v_audit_id varchar(64);
BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
  IF NULLIF(btrim(p_reason),'') IS NULL OR length(p_reason)>500 THEN
    RAISE EXCEPTION 'A reconciliation reason (1-500 characters) is required' USING ERRCODE='22023';
  END IF;
  IF p_expected_mapping_version_no IS NULL OR p_expected_target_product_version_no IS NULL THEN
    RAISE EXCEPTION 'Expected versions are required' USING ERRCODE='22023';
  END IF;
  v_actor := commerce_actor_organization_user(p_organization_id,p_actor_user_id);
  SELECT * INTO m FROM commerce_product_mappings WHERE organization_id=p_organization_id
    AND commerce_product_mapping_id=p_mapping_id FOR UPDATE;
  IF NOT FOUND OR m.is_deleted OR NOT m.is_active THEN
    RAISE EXCEPTION 'Active mapping not found' USING ERRCODE='23503';
  END IF;
  SELECT * INTO t FROM product WHERE organization_id=p_organization_id
    AND product_id=p_target_product_id FOR UPDATE;
  IF NOT FOUND OR t.is_deleted OR t.status_id<>'entity-status-product-active' THEN
    RAISE EXCEPTION 'Target must be an active Product in this organization' USING ERRCODE='23503';
  END IF;
  IF m.version_no<>p_expected_mapping_version_no OR t.version_no<>p_expected_target_product_version_no THEN
    RAISE EXCEPTION 'Mapping or target Product changed; preview again' USING ERRCODE='40001';
  END IF;
  -- Recheck all catalog and duplicate-identity requirements while holding mapping lock.
  v_preview := commerce_preview_manual_product_relink(p_organization_id,p_mapping_id,p_target_product_id,p_actor_user_id);
  IF m.product_id=p_target_product_id THEN
    RETURN jsonb_build_object('changed',false,'mappingId',p_mapping_id,
      'productId',p_target_product_id,'versionNo',m.version_no);
  END IF;
  UPDATE commerce_product_mappings SET product_id=p_target_product_id,
    updated_at=CURRENT_TIMESTAMP,updated_by=v_actor,version_no=version_no+1
   WHERE commerce_product_mapping_id=m.commerce_product_mapping_id;
  v_audit_id:=generate_runtime_id('CPR');
  INSERT INTO commerce_product_mapping_relink_audit (
    relink_audit_id,organization_id,commerce_product_mapping_id,
    integration_configuration_id,store_id,external_catalog_id,external_product_id,
    external_variant_id,old_product_id,new_product_id,old_mapping_version_no,
    new_mapping_version_no,actor_user_id,actor_organization_user_id,reason)
  VALUES(v_audit_id,p_organization_id,m.commerce_product_mapping_id,
    m.integration_configuration_id,m.store_id,m.external_catalog_id,m.external_product_id,
    m.external_variant_id,m.product_id,p_target_product_id,m.version_no,
    m.version_no+1,p_actor_user_id,v_actor,btrim(p_reason));
  -- All pending previews referencing the prior mapping version become stale.
  -- Pending previews are NOT modified. Their existing version/product assertions
  -- make stale apply fail, requiring administrator to generate a new preview.
  RETURN jsonb_build_object('changed',true,'mappingId',p_mapping_id,
    'previousProductId',m.product_id,'productId',p_target_product_id,
    'versionNo',m.version_no+1,'auditId',v_audit_id);
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".commit_organization_product_import(p_organization_id character varying, p_product_catalog_id character varying, p_file_name character varying, p_rows jsonb, p_actor_user_id character varying)
 RETURNS TABLE("batchId" character varying, "newCount" integer, "updateCount" integer, "unchangedCount" integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}", 'pg_temp'
AS $function$
DECLARE r record; p record; v_actor varchar(64); v_new integer:=0; v_update integer:=0; v_unchanged integer:=0;
        v_batch varchar(64); v_category varchar(64); v_product varchar(64); v_integration varchar(64);
BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
    v_actor := organization_product_actor(p_organization_id, p_actor_user_id);
    IF NULLIF(btrim(p_file_name),'') IS NULL OR jsonb_typeof(COALESCE(p_rows,'[]'::jsonb)) <> 'array' THEN
       RAISE EXCEPTION 'Invalid product import' USING ERRCODE='22023';
    END IF;
    IF EXISTS (SELECT 1 FROM preview_organization_product_import(p_organization_id,p_product_catalog_id,p_rows,p_actor_user_id) WHERE classification='ERROR') THEN
       RAISE EXCEPTION 'Product import contains invalid rows' USING ERRCODE='22023';
    END IF;
    SELECT integration_configuration_id INTO v_integration
      FROM product_catalog
     WHERE product_catalog_id=p_product_catalog_id AND organization_id=p_organization_id AND NOT is_deleted;
    IF NOT FOUND THEN RAISE EXCEPTION 'Catalog not found' USING ERRCODE='23503'; END IF;
    FOR r IN SELECT * FROM jsonb_to_recordset(p_rows) AS x("rowNumber" integer, "productId" varchar, "externalProductId" varchar, "productCode" varchar, "productName" varchar, sku varchar, upc varchar, description varchar, "categoryExternalId" varchar, "categoryName" varchar, "basePriceMinor" bigint, "currencyCode" varchar, active boolean)
    LOOP
      SELECT * INTO p FROM preview_organization_product_import(p_organization_id,p_product_catalog_id,jsonb_build_array(jsonb_build_object(
        'rowNumber',r."rowNumber",'productId',r."productId",'externalProductId',r."externalProductId",'productCode',r."productCode",'productName',r."productName",'sku',r.sku,'upc',r.upc,'description',r.description,'categoryExternalId',r."categoryExternalId",'categoryName',r."categoryName",'basePriceMinor',r."basePriceMinor",'currencyCode',r."currencyCode",'active',r.active
      )),p_actor_user_id);
      v_category := NULL;
      IF NULLIF(btrim(r."categoryExternalId"),'') IS NOT NULL OR NULLIF(btrim(r."categoryName"),'') IS NOT NULL THEN
        SELECT product_catalog_category_id INTO v_category FROM product_catalog_category
         WHERE product_catalog_id=p_product_catalog_id AND organization_id=p_organization_id AND NOT is_deleted
           AND ((NULLIF(btrim(r."categoryExternalId"),'') IS NOT NULL AND external_category_id=btrim(r."categoryExternalId"))
                OR (NULLIF(btrim(r."categoryExternalId"),'') IS NULL AND category_name=btrim(r."categoryName"))) LIMIT 1 FOR UPDATE;
        IF v_category IS NULL THEN
          v_category:=generate_runtime_id('PCC');
          INSERT INTO product_catalog_category(product_catalog_category_id,organization_id,product_catalog_id,external_category_id,category_name,created_by,updated_by)
          VALUES(v_category,p_organization_id,p_product_catalog_id,NULLIF(btrim(r."categoryExternalId"),''),COALESCE(NULLIF(btrim(r."categoryName"),''),'Uncategorized'),v_actor,v_actor);
        END IF;
      END IF;
      IF p.classification IN ('NEW','UPDATE') THEN
        v_product := save_organization_product(p_organization_id,p."productId",p_product_catalog_id,v_category,r."productCode",r."productName",r.description,NULL,r.sku,r.upc,r."basePriceMinor",r."currencyCode",COALESCE(r.active,true),r."externalProductId",
          CASE WHEN p."productId" IS NULL THEN NULL ELSE (SELECT version_no FROM product WHERE product_id=p."productId") END,p_actor_user_id);
        IF p.classification='NEW' THEN v_new:=v_new+1; ELSE v_update:=v_update+1; END IF;
      ELSE
        -- Do not touch the Product or increment its version when all Product
        -- attributes match. An imported external identity may still need its
        -- first canonical Commerce mapping.
        v_product := p."productId";
        IF v_integration IS NOT NULL
           AND COALESCE(NULLIF(btrim(r."externalProductId"),''), NULLIF(btrim(r.sku),'')) IS NOT NULL
           AND NOT EXISTS (
          SELECT 1 FROM commerce_product_mappings m
           WHERE m.organization_id=p_organization_id AND m.integration_configuration_id=v_integration
             AND m.store_id IS NULL
             AND (
                 m.external_product_id=COALESCE(NULLIF(btrim(r."externalProductId"),''), NULLIF(btrim(r.sku),''))
                 OR (NULLIF(btrim(r."externalProductId"),'') IS NULL AND m.external_sku=btrim(r.sku))
             )
             AND NOT m.is_deleted
        ) THEN
          PERFORM save_commerce_product_mapping(p_organization_id,v_product,v_integration,NULL,
            COALESCE(NULLIF(btrim(r."externalProductId"),''), NULLIF(btrim(r.sku),'')),NULL,
            NULLIF(btrim(r.sku),''),COALESCE(r.active,true),p_actor_user_id);
        END IF;
        v_unchanged:=v_unchanged+1;
      END IF;
    END LOOP;
    v_batch:=generate_runtime_id('PIB');
    INSERT INTO product_import_batch(product_import_batch_id,organization_id,product_catalog_id,file_name,row_count,new_count,update_count,unchanged_count,status,created_by)
    VALUES(v_batch,p_organization_id,p_product_catalog_id,btrim(p_file_name),jsonb_array_length(p_rows),v_new,v_update,v_unchanged,'COMPLETED',v_actor);
    "batchId":=v_batch; "newCount":=v_new; "updateCount":=v_update; "unchangedCount":=v_unchanged; RETURN NEXT;
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".save_commerce_applicability_internal(p_entity_type character varying, p_organization_id character varying, p_entity_id character varying, p_adjustment_type character varying, p_percentage numeric, p_amount_minor bigint, p_currency_code character varying, p_active boolean, p_mapping_ids character varying[], p_actor_user_id character varying)
 RETURNS character varying
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}", 'pg_temp'
AS $function$
DECLARE
    v_actor_organization_user_id varchar(64);
    v_adjustment_id varchar(64);
    v_mapping_id varchar(64);
    v_requires_product boolean := p_adjustment_type IN (
        'PRODUCT_FREE',
        'PRODUCT_PERCENT_OFF',
        'PRODUCT_FIXED_OFF',
        'PRODUCT_SPECIAL_PRICE'
    );
BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
    IF NOT can_administer_organization(p_organization_id, p_actor_user_id) THEN
        RAISE EXCEPTION 'Organization administration is not permitted'
            USING ERRCODE = '42501';
    END IF;

    SELECT organization_user_id
      INTO v_actor_organization_user_id
      FROM organization_user
     WHERE organization_id = p_organization_id
       AND user_id = p_actor_user_id
       AND NOT is_deleted
     LIMIT 1;

    IF v_actor_organization_user_id IS NULL THEN
        RAISE EXCEPTION 'Organization membership not found'
            USING ERRCODE = '42501';
    END IF;

    IF p_entity_type = 'BENEFIT' THEN
        IF NOT EXISTS (
            SELECT 1 FROM benefits
             WHERE benefit_id = p_entity_id
               AND organization_id = p_organization_id
               AND NOT is_deleted
        ) THEN
            RAISE EXCEPTION 'Benefit is not in organization' USING ERRCODE = '23503';
        END IF;
        SELECT link.commerce_adjustment_id
          INTO v_adjustment_id
          FROM benefit_commerce_adjustments link
         WHERE link.organization_id = p_organization_id
           AND link.benefit_id = p_entity_id
           AND NOT link.is_deleted
         FOR UPDATE;
    ELSIF p_entity_type = 'OFFER' THEN
        IF NOT EXISTS (
            SELECT 1 FROM offer
             WHERE offer_id = p_entity_id
               AND organization_id = p_organization_id
               AND NOT is_deleted
        ) THEN
            RAISE EXCEPTION 'Offer is not in organization' USING ERRCODE = '23503';
        END IF;
        SELECT link.commerce_adjustment_id
          INTO v_adjustment_id
          FROM offer_commerce_adjustments link
         WHERE link.organization_id = p_organization_id
           AND link.offer_id = p_entity_id
           AND NOT link.is_deleted
         FOR UPDATE;
    ELSE
        RAISE EXCEPTION 'Invalid commerce applicability entity' USING ERRCODE = '22023';
    END IF;

    IF p_adjustment_type NOT IN (
        'PRODUCT_FREE',
        'PRODUCT_PERCENT_OFF',
        'PRODUCT_FIXED_OFF',
        'PRODUCT_SPECIAL_PRICE',
        'ORDER_PERCENT_OFF',
        'ORDER_FIXED_OFF'
    )
       OR (NOT v_requires_product AND COALESCE(cardinality(p_mapping_ids), 0) <> 0) THEN
        RAISE EXCEPTION 'Invalid commerce adjustment mapping' USING ERRCODE = '22023';
    END IF;

    IF (p_adjustment_type IN ('PRODUCT_PERCENT_OFF', 'ORDER_PERCENT_OFF')
            AND (p_percentage IS NULL OR p_percentage <= 0 OR p_percentage > 100
                 OR p_amount_minor IS NOT NULL OR p_currency_code IS NOT NULL))
       OR (p_adjustment_type IN ('PRODUCT_FIXED_OFF', 'PRODUCT_SPECIAL_PRICE', 'ORDER_FIXED_OFF')
            AND (p_percentage IS NOT NULL OR p_amount_minor IS NULL OR p_amount_minor < 0
                 OR p_currency_code !~ '^[A-Z]{3}$'))
       OR (p_adjustment_type = 'PRODUCT_FREE'
            AND (p_percentage IS NOT NULL OR p_amount_minor IS NOT NULL OR p_currency_code IS NOT NULL)) THEN
        RAISE EXCEPTION 'Invalid commerce adjustment value' USING ERRCODE = '22023';
    END IF;

    IF p_mapping_ids IS NOT NULL AND (
        cardinality(p_mapping_ids) <> (
            SELECT count(DISTINCT selected_mapping.mapping_id)
              FROM unnest(p_mapping_ids) AS selected_mapping(mapping_id)
        )
        OR EXISTS (
            SELECT 1
              FROM unnest(p_mapping_ids) AS selected_mapping(mapping_id)
              LEFT JOIN commerce_product_mappings mapping
                ON mapping.commerce_product_mapping_id = selected_mapping.mapping_id
               AND mapping.organization_id = p_organization_id
               AND mapping.is_active
               AND NOT mapping.is_deleted
              LEFT JOIN product
                ON product.product_id = mapping.product_id
               AND product.organization_id = p_organization_id
               AND NOT product.is_deleted
             WHERE mapping.commerce_product_mapping_id IS NULL
                OR mapping.product_id IS NULL
                OR product.product_id IS NULL
        )
    ) THEN
        RAISE EXCEPTION 'Commerce product mapping is not an active canonical Product mapping'
            USING ERRCODE = '23503';
    END IF;

    IF v_requires_product
       AND COALESCE(p_active, true)
       AND COALESCE(cardinality(p_mapping_ids), 0) = 0
       AND NOT EXISTS (
            SELECT 1
              FROM (
                    SELECT bp.product_id
                      FROM benefit_product bp
                     WHERE p_entity_type = 'BENEFIT'
                       AND bp.benefit_id = p_entity_id
                       AND bp.organization_id = p_organization_id
                       AND bp.is_active
                       AND NOT bp.is_deleted
                    UNION ALL
                    SELECT op.product_id
                      FROM offer_product op
                     WHERE p_entity_type = 'OFFER'
                       AND op.offer_id = p_entity_id
                       AND op.organization_id = p_organization_id
                       AND op.is_active
                       AND NOT op.is_deleted
                   ) canonical_products
       ) THEN
        RAISE EXCEPTION 'Active product adjustment requires canonical Product eligibility'
            USING ERRCODE = '23503';
    END IF;

    IF v_requires_product
       AND COALESCE(cardinality(p_mapping_ids), 0) > 0
       AND EXISTS (
            SELECT 1
              FROM unnest(p_mapping_ids) selected_mapping(mapping_id)
              JOIN commerce_product_mappings mapping
                ON mapping.commerce_product_mapping_id = selected_mapping.mapping_id
             WHERE NOT (
                (p_entity_type = 'BENEFIT' AND EXISTS (
                    SELECT 1 FROM benefit_product bp
                     WHERE bp.benefit_id = p_entity_id
                       AND bp.organization_id = p_organization_id
                       AND bp.product_id = mapping.product_id
                       AND bp.is_active AND NOT bp.is_deleted
                )) OR
                (p_entity_type = 'OFFER' AND EXISTS (
                    SELECT 1 FROM offer_product op
                     WHERE op.offer_id = p_entity_id
                       AND op.organization_id = p_organization_id
                       AND op.product_id = mapping.product_id
                       AND op.is_active AND NOT op.is_deleted
                ))
             )
       ) THEN
        RAISE EXCEPTION 'Commerce product mapping is not eligible for the canonical Product association'
            USING ERRCODE = '23503';
    END IF;

    IF v_adjustment_id IS NULL THEN
        v_adjustment_id := generate_runtime_id('CMA');
        INSERT INTO commerce_adjustments (
            commerce_adjustment_id,
            organization_id,
            adjustment_type,
            percentage,
            amount_minor,
            currency_code,
            is_active,
            created_by,
            updated_by
        ) VALUES (
            v_adjustment_id,
            p_organization_id,
            p_adjustment_type,
            p_percentage,
            p_amount_minor,
            upper(p_currency_code),
            COALESCE(p_active, true),
            v_actor_organization_user_id,
            v_actor_organization_user_id
        );

        IF p_entity_type = 'BENEFIT' THEN
            INSERT INTO benefit_commerce_adjustments (
                benefit_commerce_adjustment_id,
                organization_id,
                benefit_id,
                commerce_adjustment_id,
                created_by,
                updated_by
            ) VALUES (
                generate_runtime_id('BCA'),
                p_organization_id,
                p_entity_id,
                v_adjustment_id,
                v_actor_organization_user_id,
                v_actor_organization_user_id
            );
        ELSE
            INSERT INTO offer_commerce_adjustments (
                offer_commerce_adjustment_id,
                organization_id,
                offer_id,
                commerce_adjustment_id,
                created_by,
                updated_by
            ) VALUES (
                generate_runtime_id('OCA'),
                p_organization_id,
                p_entity_id,
                v_adjustment_id,
                v_actor_organization_user_id,
                v_actor_organization_user_id
            );
        END IF;
    ELSE
        UPDATE commerce_adjustments
           SET adjustment_type = p_adjustment_type,
               percentage = p_percentage,
               amount_minor = p_amount_minor,
               currency_code = upper(p_currency_code),
               is_active = COALESCE(p_active, true),
               updated_at = CURRENT_TIMESTAMP,
               updated_by = v_actor_organization_user_id,
               version_no = version_no + 1
         WHERE commerce_adjustment_id = v_adjustment_id;

        UPDATE commerce_adjustment_product_mappings
           SET is_deleted = true,
               updated_at = CURRENT_TIMESTAMP,
               updated_by = v_actor_organization_user_id,
               version_no = version_no + 1
         WHERE commerce_adjustment_id = v_adjustment_id
           AND NOT is_deleted;
    END IF;

    FOREACH v_mapping_id IN ARRAY COALESCE(p_mapping_ids, ARRAY[]::varchar[])
    LOOP
        INSERT INTO commerce_adjustment_product_mappings (
            commerce_adjustment_product_mapping_id,
            commerce_adjustment_id,
            commerce_product_mapping_id,
            created_by,
            updated_by
        ) VALUES (
            generate_runtime_id('CAP'),
            v_adjustment_id,
            v_mapping_id,
            v_actor_organization_user_id,
            v_actor_organization_user_id
        );
    END LOOP;

    RETURN v_adjustment_id;
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".save_commerce_product_mapping(p_organization_id character varying, p_integration_configuration_id character varying, p_store_id character varying, p_external_product_id character varying, p_external_variant_id character varying, p_external_sku character varying, p_active boolean, p_actor_user_id character varying)
 RETURNS character varying
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}", 'pg_temp'
AS $function$
DECLARE
    v_product_id varchar(64);
BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
    -- Reject Poynt before using historical SKU resolution.
    PERFORM commerce_validate_mapping_catalog_identity(
        p_organization_id, p_integration_configuration_id, p_store_id, NULL
    );

    SELECT mapping.product_id
      INTO v_product_id
      FROM commerce_product_mappings mapping
     WHERE mapping.organization_id = p_organization_id
       AND mapping.integration_configuration_id = p_integration_configuration_id
       AND mapping.store_id IS NOT DISTINCT FROM p_store_id
       AND mapping.external_catalog_id IS NULL
       AND mapping.external_product_id = p_external_product_id
       AND mapping.external_variant_id IS NOT DISTINCT FROM p_external_variant_id
       AND mapping.product_id IS NOT NULL
       AND NOT mapping.is_deleted;

    IF v_product_id IS NULL THEN
        SELECT min(product.product_id)
          INTO v_product_id
          FROM product
         WHERE product.organization_id = p_organization_id
           AND product.product_code = p_external_sku
           AND NOT product.is_deleted
        HAVING count(*) = 1;
    END IF;

    IF v_product_id IS NULL THEN
        RAISE EXCEPTION 'A canonical Product is required for a commerce product mapping'
            USING ERRCODE = '23503';
    END IF;

    RETURN save_commerce_product_mapping(
        p_organization_id, v_product_id, p_integration_configuration_id, p_store_id,
        NULL::varchar, p_external_product_id, p_external_variant_id, p_external_sku,
        p_active, p_actor_user_id
    );
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".save_commerce_product_mapping(p_organization_id character varying, p_product_id character varying, p_integration_configuration_id character varying, p_store_id character varying, p_external_catalog_id character varying, p_external_product_id character varying, p_external_variant_id character varying, p_external_sku character varying, p_active boolean, p_actor_user_id character varying)
 RETURNS character varying
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}", 'pg_temp'
AS $function$
DECLARE
    v_actor_organization_user_id varchar(64);
    v_catalog_id varchar(160);
    v_id varchar(64);
    v_existing_product_id varchar(64);
BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
    IF NOT can_administer_organization(p_organization_id, p_actor_user_id) THEN
        RAISE EXCEPTION 'Organization administration is not permitted' USING ERRCODE = '42501';
    END IF;

    SELECT organization_user_id
      INTO v_actor_organization_user_id
      FROM organization_user
     WHERE organization_id = p_organization_id
       AND user_id = p_actor_user_id
       AND NOT is_deleted
     LIMIT 1;
    IF v_actor_organization_user_id IS NULL THEN
        RAISE EXCEPTION 'Organization membership not found' USING ERRCODE = '42501';
    END IF;

    IF NULLIF(btrim(p_product_id), '') IS NULL
       OR NULLIF(btrim(p_external_product_id), '') IS NULL
       OR length(p_product_id) > 64
       OR length(p_external_product_id) > 160
       OR COALESCE(length(p_external_variant_id), 0) > 160
       OR COALESCE(length(p_external_sku), 0) > 160 THEN
        RAISE EXCEPTION 'Invalid commerce product mapping' USING ERRCODE = '22023';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM product
         WHERE product_id = p_product_id
           AND organization_id = p_organization_id
           AND NOT is_deleted
    ) THEN
        RAISE EXCEPTION 'Product is not active in organization' USING ERRCODE = '23503';
    END IF;

    IF NOT EXISTS (
        SELECT 1
          FROM integration_configurations configuration
          JOIN integration_types type
            ON type.integration_type_id = configuration.integration_type_id
         WHERE configuration.integration_configuration_id = p_integration_configuration_id
           AND configuration.organization_id = p_organization_id
           AND NOT configuration.is_deleted
           AND NOT type.is_deleted
           AND type.integration_type_code IN ('POS', 'ECOMMERCE')
    ) THEN
        RAISE EXCEPTION 'Commerce integration is not configured for organization'
            USING ERRCODE = '23503';
    END IF;

    IF p_store_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM stores
         WHERE store_id = p_store_id
           AND organization_id = p_organization_id
           AND NOT is_deleted
    ) THEN
        RAISE EXCEPTION 'Store is not in organization' USING ERRCODE = '23503';
    END IF;

    v_catalog_id := commerce_validate_mapping_catalog_identity(
        p_organization_id,
        p_integration_configuration_id,
        p_store_id,
        p_external_catalog_id
    );
    IF coalesce(p_active,true) AND EXISTS (
        SELECT 1 FROM commerce_product_mappings retired
         WHERE retired.organization_id=p_organization_id
           AND retired.integration_configuration_id=p_integration_configuration_id
           AND retired.store_id IS NOT DISTINCT FROM p_store_id
           AND retired.external_catalog_id IS NOT DISTINCT FROM v_catalog_id
           AND retired.external_product_id=btrim(p_external_product_id)
           AND retired.external_variant_id IS NOT DISTINCT FROM nullif(btrim(p_external_variant_id),'')
           AND NOT retired.is_deleted AND retired.catalog_retirement_action_id IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'Catalogue-retired product requires reviewed restoration' USING ERRCODE='23514';
    END IF;

    SELECT commerce_product_mapping_id, product_id
      INTO v_id, v_existing_product_id
      FROM commerce_product_mappings
     WHERE organization_id = p_organization_id
       AND integration_configuration_id = p_integration_configuration_id
       AND store_id IS NOT DISTINCT FROM p_store_id
       AND external_catalog_id IS NOT DISTINCT FROM v_catalog_id
       AND external_product_id = btrim(p_external_product_id)
       AND external_variant_id IS NOT DISTINCT FROM NULLIF(btrim(p_external_variant_id), '')
       AND NOT is_deleted
     FOR UPDATE;

    IF v_id IS NULL THEN
        v_id := generate_runtime_id('CPM');
        INSERT INTO commerce_product_mappings (
            commerce_product_mapping_id, organization_id, product_id,
            integration_configuration_id, store_id, external_catalog_id,
            external_product_id, external_variant_id, external_sku, is_active,
            created_by, updated_by
        ) VALUES (
            v_id, p_organization_id, p_product_id,
            p_integration_configuration_id, p_store_id, v_catalog_id,
            btrim(p_external_product_id), NULLIF(btrim(p_external_variant_id), ''),
            NULLIF(btrim(p_external_sku), ''), COALESCE(p_active, true),
            v_actor_organization_user_id, v_actor_organization_user_id
        );
    ELSIF v_existing_product_id IS DISTINCT FROM p_product_id THEN
        RAISE EXCEPTION 'External catalog product identity is already mapped to another canonical Product'
            USING ERRCODE = '23505';
    ELSE
        UPDATE commerce_product_mappings
           SET external_sku = NULLIF(btrim(p_external_sku), ''),
               is_active = COALESCE(p_active, true),
               updated_at = CURRENT_TIMESTAMP,
               updated_by = v_actor_organization_user_id,
               version_no = version_no + 1
         WHERE commerce_product_mapping_id = v_id;
    END IF;

    RETURN v_id;
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".save_commerce_product_snapshot(p_organization_id character varying, p_integration_configuration_id character varying, p_store_id character varying, p_external_catalog_id character varying, p_commerce_product_mapping_id character varying, p_external_product_id character varying, p_external_variant_id character varying, p_external_sku character varying, p_product_name character varying, p_description character varying, p_currency_code character varying, p_unit_price_minor_snapshot bigint, p_active boolean, p_source_updated_at timestamp with time zone, p_actor_user_id character varying)
 RETURNS character varying
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}", 'pg_temp'
AS $function$
DECLARE
    v_actor varchar(64);
    v_catalog_id varchar(160);
    v_id varchar(64);
    v_mapping_id varchar(64);
    v_existing_snapshot_mapping_id varchar(64);
BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
    IF NOT can_administer_organization(p_organization_id, p_actor_user_id) THEN
        RAISE EXCEPTION 'Organization administration is not permitted' USING ERRCODE = '42501';
    END IF;
    SELECT organization_user_id INTO v_actor
      FROM organization_user
     WHERE organization_id = p_organization_id AND user_id = p_actor_user_id AND NOT is_deleted
     LIMIT 1;
    IF v_actor IS NULL THEN
        RAISE EXCEPTION 'Organization membership not found' USING ERRCODE = '42501';
    END IF;
    IF NULLIF(btrim(p_external_product_id), '') IS NULL
       OR NULLIF(btrim(p_product_name), '') IS NULL
       OR length(p_external_product_id) > 160
       OR COALESCE(length(p_external_variant_id), 0) > 160
       OR COALESCE(length(p_external_sku), 0) > 160
       OR length(p_product_name) > 200
       OR COALESCE(length(p_description), 0) > 2000
       OR p_currency_code !~ '^[A-Z]{3}$'
       OR p_unit_price_minor_snapshot < 0 THEN
        RAISE EXCEPTION 'Invalid commerce product snapshot' USING ERRCODE = '22023';
    END IF;

    IF NOT EXISTS (
        SELECT 1
          FROM integration_configurations configuration
          JOIN integration_types type
            ON type.integration_type_id = configuration.integration_type_id
         WHERE configuration.integration_configuration_id = p_integration_configuration_id
           AND configuration.organization_id = p_organization_id
           AND NOT configuration.is_deleted
           AND NOT type.is_deleted
           AND type.integration_type_code IN ('POS', 'ECOMMERCE')
    ) THEN
        RAISE EXCEPTION 'Commerce integration is not configured for organization'
            USING ERRCODE = '23503';
    END IF;

    IF p_store_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM stores
         WHERE store_id = p_store_id
           AND organization_id = p_organization_id
           AND NOT is_deleted
    ) THEN
        RAISE EXCEPTION 'Store is not in organization' USING ERRCODE = '23503';
    END IF;

    v_catalog_id := commerce_validate_mapping_catalog_identity(
        p_organization_id, p_integration_configuration_id, p_store_id, p_external_catalog_id
    );
    IF coalesce(p_active,true) AND EXISTS (
        SELECT 1 FROM commerce_product_snapshots retired
         WHERE retired.organization_id=p_organization_id
           AND retired.integration_configuration_id=p_integration_configuration_id
           AND retired.store_id IS NOT DISTINCT FROM p_store_id
           AND retired.external_catalog_id IS NOT DISTINCT FROM v_catalog_id
           AND retired.external_product_id=btrim(p_external_product_id)
           AND retired.external_variant_id IS NOT DISTINCT FROM nullif(btrim(p_external_variant_id),'')
           AND NOT retired.is_deleted AND retired.catalog_retirement_action_id IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'Catalogue-retired product requires reviewed restoration' USING ERRCODE='23514';
    END IF;
    v_mapping_id := p_commerce_product_mapping_id;
    IF v_mapping_id IS NULL THEN
        SELECT mapping.commerce_product_mapping_id INTO v_mapping_id
          FROM commerce_product_mappings mapping
         WHERE mapping.organization_id = p_organization_id
           AND mapping.integration_configuration_id = p_integration_configuration_id
           AND mapping.store_id IS NOT DISTINCT FROM p_store_id
           AND mapping.external_catalog_id IS NOT DISTINCT FROM v_catalog_id
           AND mapping.external_product_id = btrim(p_external_product_id)
           AND mapping.external_variant_id IS NOT DISTINCT FROM NULLIF(btrim(p_external_variant_id), '')
           AND mapping.is_active AND NOT mapping.is_deleted;
    END IF;
    IF v_mapping_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM commerce_product_mappings mapping
         WHERE mapping.commerce_product_mapping_id = v_mapping_id
           AND mapping.organization_id = p_organization_id
           AND mapping.integration_configuration_id = p_integration_configuration_id
           AND mapping.store_id IS NOT DISTINCT FROM p_store_id
           AND mapping.external_catalog_id IS NOT DISTINCT FROM v_catalog_id
           AND mapping.external_product_id = btrim(p_external_product_id)
           AND mapping.external_variant_id IS NOT DISTINCT FROM NULLIF(btrim(p_external_variant_id), '')
           AND mapping.is_active AND NOT mapping.is_deleted
    ) THEN
        RAISE EXCEPTION 'Commerce product mapping does not match snapshot identity'
            USING ERRCODE = '23503';
    END IF;

    SELECT commerce_product_snapshot_id, commerce_product_mapping_id
      INTO v_id, v_existing_snapshot_mapping_id
      FROM commerce_product_snapshots
     WHERE organization_id = p_organization_id
       AND integration_configuration_id = p_integration_configuration_id
       AND store_id IS NOT DISTINCT FROM p_store_id
       AND external_catalog_id IS NOT DISTINCT FROM v_catalog_id
       AND external_product_id = btrim(p_external_product_id)
       AND external_variant_id IS NOT DISTINCT FROM NULLIF(btrim(p_external_variant_id), '')
       AND NOT is_deleted
     FOR UPDATE;

    IF v_id IS NOT NULL
       AND v_mapping_id IS NULL
       AND v_existing_snapshot_mapping_id IS NOT NULL
       AND NOT EXISTS (
           SELECT 1
             FROM commerce_product_mappings mapping
            WHERE mapping.commerce_product_mapping_id = v_existing_snapshot_mapping_id
              AND mapping.organization_id = p_organization_id
              AND mapping.integration_configuration_id = p_integration_configuration_id
              AND mapping.store_id IS NOT DISTINCT FROM p_store_id
              AND mapping.external_catalog_id IS NOT DISTINCT FROM v_catalog_id
              AND mapping.external_product_id = btrim(p_external_product_id)
              AND mapping.external_variant_id IS NOT DISTINCT FROM NULLIF(btrim(p_external_variant_id), '')
              AND mapping.is_active
              AND NOT mapping.is_deleted
       ) THEN
        RAISE EXCEPTION 'Existing snapshot has an incompatible commerce product mapping'
            USING ERRCODE = '40001';
    END IF;

    IF v_id IS NULL THEN
        v_id := generate_runtime_id('CPS');
        INSERT INTO commerce_product_snapshots(
            commerce_product_snapshot_id, organization_id, integration_configuration_id,
            store_id, external_catalog_id, commerce_product_mapping_id,
            external_product_id, external_variant_id, external_sku, product_name,
            description, currency_code, unit_price_minor_snapshot, is_active,
            source_updated_at, last_synced_at, created_by, updated_by
        ) VALUES (
            v_id, p_organization_id, p_integration_configuration_id,
            p_store_id, v_catalog_id, v_mapping_id,
            btrim(p_external_product_id), NULLIF(btrim(p_external_variant_id), ''),
            NULLIF(btrim(p_external_sku), ''), btrim(p_product_name),
            NULLIF(btrim(p_description), ''), upper(p_currency_code),
            p_unit_price_minor_snapshot, COALESCE(p_active, true), p_source_updated_at,
            CURRENT_TIMESTAMP, v_actor, v_actor
        );
    ELSE
        UPDATE commerce_product_snapshots
           SET commerce_product_mapping_id = COALESCE(v_mapping_id, commerce_product_mapping_id),
               external_sku = NULLIF(btrim(p_external_sku), ''),
               product_name = btrim(p_product_name), description = NULLIF(btrim(p_description), ''),
               currency_code = upper(p_currency_code),
               unit_price_minor_snapshot = p_unit_price_minor_snapshot,
               is_active = COALESCE(p_active, true), source_updated_at = p_source_updated_at,
               last_synced_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP,
               updated_by = v_actor, version_no = version_no + 1
         WHERE commerce_product_snapshot_id = v_id;
    END IF;
    RETURN v_id;
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".save_organization_product(p_organization_id character varying, p_product_id character varying, p_product_catalog_id character varying, p_product_catalog_category_id character varying, p_product_code character varying, p_product_name character varying, p_description character varying, p_short_code character varying, p_sku character varying, p_upc character varying, p_base_price_minor bigint, p_currency_code character varying, p_active boolean, p_external_product_id character varying, p_expected_version_no integer, p_actor_user_id character varying)
 RETURNS character varying
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}", 'pg_temp'
AS $function$
DECLARE
    v_organization_user_id varchar(64);
    v_id varchar(64);
    v_version integer;
    v_integration varchar(64);
    v_mapping varchar(64);
    v_effective_external_product_id varchar(160);
    v_existing_mapping_product_id varchar(64);
    v_existing_mapping_external_id varchar(160);
    v_sku_mapping_count integer;
BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
    -- Product audit columns reference global user.user_id. Catalog, category and
    -- import audit columns reference organization_user.organization_user_id.
    v_organization_user_id := organization_product_actor(p_organization_id, p_actor_user_id);
    IF NULLIF(btrim(p_product_code), '') IS NULL OR NULLIF(btrim(p_product_name), '') IS NULL
       OR p_base_price_minor IS NULL OR p_base_price_minor < 0 OR COALESCE(length(NULLIF(btrim(p_currency_code), '')), 0) <> 3 THEN
        RAISE EXCEPTION 'Invalid product fields' USING ERRCODE = '22023';
    END IF;
    SELECT integration_configuration_id INTO v_integration FROM product_catalog
     WHERE product_catalog_id = p_product_catalog_id AND organization_id = p_organization_id AND NOT is_deleted;
    IF NOT FOUND THEN RAISE EXCEPTION 'Catalog not found' USING ERRCODE = '23503'; END IF;
    IF p_product_catalog_category_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM product_catalog_category WHERE product_catalog_category_id = p_product_catalog_category_id
          AND product_catalog_id = p_product_catalog_id AND organization_id = p_organization_id AND NOT is_deleted
    ) THEN RAISE EXCEPTION 'Category is not in catalog' USING ERRCODE = '23503'; END IF;
    v_id := NULLIF(btrim(p_product_id), '');
    IF EXISTS(SELECT 1 FROM product WHERE organization_id = p_organization_id AND product_code = btrim(p_product_code)
                AND product_id IS DISTINCT FROM v_id AND NOT is_deleted) THEN
        RAISE EXCEPTION 'Product code already exists' USING ERRCODE = '23505';
    END IF;
    IF v_id IS NULL THEN
        v_id := generate_runtime_id('PRD');
        INSERT INTO product(product_id, organization_id, product_code, product_name, description, status_id, product_catalog_id,
          product_catalog_category_id, short_code, sku, upc, base_price_minor, currency_code, created_by, updated_by)
        VALUES(v_id, p_organization_id, btrim(p_product_code), btrim(p_product_name), NULLIF(btrim(p_description), ''),
          CASE WHEN COALESCE(p_active,true) THEN 'entity-status-product-active' ELSE 'entity-status-product-inactive' END, p_product_catalog_id,
          p_product_catalog_category_id, NULLIF(btrim(p_short_code), ''), NULLIF(btrim(p_sku), ''), NULLIF(btrim(p_upc), ''),
          p_base_price_minor, upper(btrim(p_currency_code)), p_actor_user_id, p_actor_user_id);
    ELSE
        SELECT version_no INTO v_version FROM product WHERE product_id = v_id AND organization_id = p_organization_id AND NOT is_deleted FOR UPDATE;
        IF v_version IS NULL THEN RAISE EXCEPTION 'Product not found' USING ERRCODE = '23503'; END IF;
        IF p_expected_version_no IS NULL OR v_version <> p_expected_version_no THEN RAISE EXCEPTION 'Product has changed since load' USING ERRCODE = '40001'; END IF;
        UPDATE product SET product_catalog_id=p_product_catalog_id, product_catalog_category_id=p_product_catalog_category_id,
          product_code=btrim(p_product_code), product_name=btrim(p_product_name), description=NULLIF(btrim(p_description), ''),
          status_id=CASE WHEN COALESCE(p_active,true) THEN 'entity-status-product-active' ELSE 'entity-status-product-inactive' END,
          short_code=NULLIF(btrim(p_short_code), ''), sku=NULLIF(btrim(p_sku), ''), upc=NULLIF(btrim(p_upc), ''),
          base_price_minor=p_base_price_minor, currency_code=upper(btrim(p_currency_code)), updated_at=CURRENT_TIMESTAMP,
          updated_by=p_actor_user_id, version_no=version_no+1 WHERE product_id=v_id;
    END IF;
    v_effective_external_product_id := COALESCE(
        NULLIF(btrim(p_external_product_id), ''),
        NULLIF(btrim(p_sku), '')
    );
    IF v_integration IS NOT NULL AND v_effective_external_product_id IS NOT NULL THEN
       IF NULLIF(btrim(p_external_product_id), '') IS NULL
          AND NULLIF(btrim(p_sku), '') IS NOT NULL THEN
           SELECT count(*), min(product_id), min(external_product_id)
             INTO v_sku_mapping_count, v_existing_mapping_product_id, v_existing_mapping_external_id
             FROM commerce_product_mappings
            WHERE organization_id = p_organization_id
              AND integration_configuration_id = v_integration
              AND store_id IS NULL
              AND external_sku = btrim(p_sku)
              AND NOT is_deleted;
           IF v_sku_mapping_count > 1 THEN
               RAISE EXCEPTION 'POS SKU is ambiguous' USING ERRCODE = '23505';
           END IF;
           IF v_sku_mapping_count = 1 THEN
               IF v_existing_mapping_product_id IS DISTINCT FROM v_id THEN
                   RAISE EXCEPTION 'POS SKU is already mapped to another product'
                     USING ERRCODE = '23505';
               END IF;
               -- Preserve the existing mapping identity when the caller only
               -- supplies SKU; this makes repeated manual saves idempotent.
               v_effective_external_product_id := v_existing_mapping_external_id;
           END IF;
       END IF;
       SELECT product_id INTO v_existing_mapping_product_id
         FROM commerce_product_mappings
        WHERE organization_id = p_organization_id
          AND integration_configuration_id = v_integration
          AND store_id IS NULL
          AND external_product_id = v_effective_external_product_id
          AND NOT is_deleted
        FOR UPDATE;
       IF v_existing_mapping_product_id IS NOT NULL
          AND v_existing_mapping_product_id IS DISTINCT FROM v_id THEN
           RAISE EXCEPTION 'External Product ID is already mapped to another product'
             USING ERRCODE = '23505';
       END IF;
       IF NULLIF(btrim(p_sku), '') IS NOT NULL AND EXISTS (
           SELECT 1 FROM commerce_product_mappings
            WHERE organization_id = p_organization_id
              AND integration_configuration_id = v_integration
              AND store_id IS NULL
              AND external_sku = btrim(p_sku)
              AND product_id IS DISTINCT FROM v_id
              AND NOT is_deleted
       ) THEN
           RAISE EXCEPTION 'POS SKU is already mapped to another product'
             USING ERRCODE = '23505';
       END IF;
       v_mapping := save_commerce_product_mapping(p_organization_id, v_id, v_integration, NULL, v_effective_external_product_id, NULL,
          NULLIF(btrim(p_sku), ''), COALESCE(p_active,true), p_actor_user_id);
    END IF;
    RETURN v_id;
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".select_counter_redemption_item_product_mapping(p_transaction_id character varying, p_organization_id character varying, p_store_id character varying, p_staff_id character varying, p_item_id character varying, p_mapping_id character varying, p_actor_user_id character varying)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}", 'pg_temp'
AS $function$
DECLARE
    v_item redemption_transaction_item%ROWTYPE;
BEGIN
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
    IF NOT counter_can_operate(p_organization_id, p_store_id, p_staff_id, p_actor_user_id) THEN
        RAISE EXCEPTION 'Counter store or staff context is not permitted' USING ERRCODE = '42501';
    END IF;

    SELECT item.*
      INTO v_item
      FROM redemption_transaction_item item
      JOIN redemption_transaction transaction_row
        ON transaction_row.redemption_transaction_id = item.redemption_transaction_id
     WHERE item.redemption_transaction_item_id = p_item_id
       AND item.redemption_transaction_id = p_transaction_id
       AND transaction_row.organization_id = p_organization_id
       AND transaction_row.status = 'PENDING'
       AND (transaction_row.store_id IS NULL OR transaction_row.store_id = p_store_id)
       -- Same-Store current staff authorization is checked above.
     FOR UPDATE OF item, transaction_row;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Pending redemption item is unavailable' USING ERRCODE = '23503';
    END IF;

    IF NOT EXISTS (
        SELECT 1
          FROM commerce_product_mappings mapping
         WHERE mapping.commerce_product_mapping_id = p_mapping_id
           AND mapping.organization_id = p_organization_id
           AND mapping.is_active
           AND NOT mapping.is_deleted
           AND (mapping.store_id = p_store_id OR mapping.store_id IS NULL)
           AND ((v_item.item_type = 'BENEFIT' AND EXISTS (
                SELECT 1 FROM benefit_product bp
                 WHERE bp.benefit_id = v_item.benefit_id
                   AND bp.organization_id = p_organization_id
                   AND bp.product_id = mapping.product_id
                   AND bp.is_active AND NOT bp.is_deleted
           )) OR (v_item.item_type = 'OFFER' AND EXISTS (
                SELECT 1 FROM offer_product op
                 WHERE op.offer_id = v_item.offer_id
                   AND op.organization_id = p_organization_id
                   AND op.product_id = mapping.product_id
                   AND op.is_active AND NOT op.is_deleted
           )))
    ) THEN
        RAISE EXCEPTION 'Selected POS product does not apply to redemption item' USING ERRCODE = '23503';
    END IF;

    UPDATE redemption_transaction_item
       SET commerce_product_mapping_id = p_mapping_id,
           updated_at = CURRENT_TIMESTAMP,
           updated_by = p_actor_user_id,
           version_no = version_no + 1
     WHERE redemption_transaction_item_id = p_item_id;

    RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION "${schemaName}".commerce_add_external_product_line(p_transaction_id character varying, p_mapping_id character varying, p_quantity integer, p_description character varying, p_actor_user_id character varying)
 RETURNS character varying
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}", 'pg_temp'
AS $function$
DECLARE t commerce_transactions%ROWTYPE; m commerce_product_mappings%ROWTYPE; v_actor varchar(64); v_id varchar(64); s record;
BEGIN
 SELECT * INTO t FROM commerce_transactions WHERE commerce_transaction_id=p_transaction_id AND NOT is_deleted FOR UPDATE; IF NOT FOUND THEN RAISE EXCEPTION 'Commerce transaction not found' USING ERRCODE='P0002'; END IF;
 v_actor:=commerce_actor_organization_user(t.organization_id,p_actor_user_id);
 PERFORM commerce_catalog_lifecycle_lock(t.organization_id,false); IF t.status<>'DRAFT' THEN RAISE EXCEPTION 'Commerce transaction is not editable' USING ERRCODE='23505'; END IF;
 IF p_quantity IS NULL OR p_quantity<1 OR NULLIF(btrim(p_description),'') IS NULL OR length(p_description)>500 THEN RAISE EXCEPTION 'Invalid commerce line' USING ERRCODE='22023'; END IF;
 SELECT * INTO m FROM commerce_product_mappings WHERE commerce_product_mapping_id=p_mapping_id AND organization_id=t.organization_id AND is_active AND NOT is_deleted; IF NOT FOUND THEN RAISE EXCEPTION 'Commerce product mapping is unavailable' USING ERRCODE='23503'; END IF;
 IF EXISTS (SELECT 1 FROM integration_configurations i WHERE i.organization_id=t.organization_id
       AND i.integration_configuration_id=m.integration_configuration_id AND upper(i.provider)='POYNT')
    AND (m.store_id IS DISTINCT FROM t.store_id OR NOT commerce_store_catalog_is_operational(t.organization_id,t.store_id,m.integration_configuration_id,m.external_catalog_id)) THEN
     RAISE EXCEPTION 'Poynt mapping is outside the current operational Store catalogue' USING ERRCODE='23503';
 END IF;
 SELECT product_name,currency_code,unit_price_minor_snapshot INTO s FROM commerce_product_snapshots WHERE organization_id=t.organization_id AND commerce_product_mapping_id=m.commerce_product_mapping_id AND external_catalog_id IS NOT DISTINCT FROM m.external_catalog_id AND integration_configuration_id=m.integration_configuration_id AND COALESCE(store_id,'')=COALESCE(m.store_id,'') AND external_product_id=m.external_product_id AND COALESCE(external_variant_id,'')=COALESCE(m.external_variant_id,'') AND is_active AND NOT is_deleted ORDER BY last_synced_at DESC LIMIT 1;
 v_id:=generate_runtime_id('CTL');
 INSERT INTO commerce_transaction_lines(commerce_transaction_line_id,commerce_transaction_id,line_type,commerce_product_mapping_id,external_product_id,external_variant_id,description,quantity,unit_price_minor_snapshot,currency_code,price_source,created_by,updated_by)
 VALUES(v_id,t.commerce_transaction_id,'EXTERNAL_PRODUCT',m.commerce_product_mapping_id,m.external_product_id,m.external_variant_id,COALESCE(NULLIF(btrim(p_description),''),s.product_name),p_quantity,s.unit_price_minor_snapshot,s.currency_code,CASE WHEN s.unit_price_minor_snapshot IS NULL THEN 'UNRESOLVED' ELSE 'EXTERNAL_SNAPSHOT' END,v_actor,v_actor);
 RETURN v_id;
END;
$function$;

-- Keep W337 terminal/reassignment/payment safeguards intact. These replacements
-- add the shared organization fence before checking bindings and payments.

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
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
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
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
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

    PERFORM commerce_catalog_lifecycle_lock(i.organization_id,false)
      FROM integration_configurations i WHERE i.integration_configuration_id=p_integration_id AND NOT i.is_deleted;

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
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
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
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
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
    PERFORM commerce_catalog_lifecycle_lock(p_organization_id,false);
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

-- Preserve existing read contract while excluding soft-deleted source rows.
CREATE OR REPLACE FUNCTION "${schemaName}".commerce_get_store_catalog_source(p_organization_id character varying, p_store_id character varying, p_actor_user_id character varying)
 RETURNS TABLE("organizationId" character varying, "storeId" character varying, "integrationConfigurationId" character varying, "integrationName" character varying, "providerCode" character varying, "catalogId" character varying, "catalogName" character varying, "versionNo" integer)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}"
AS $function$
BEGIN
    IF NOT can_administer_organization(p_organization_id, p_actor_user_id) THEN
        RAISE EXCEPTION 'Organization catalog-source management is not permitted'
            USING ERRCODE = '42501';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM stores s
        WHERE s.organization_id = p_organization_id
          AND s.store_id = p_store_id
          AND NOT s.is_deleted
    ) THEN
        RAISE EXCEPTION 'Memgine store does not belong to the organization'
            USING ERRCODE = '22023';
    END IF;

    RETURN QUERY
    SELECT source.organization_id,
           source.store_id,
           source.integration_configuration_id,
           integration.integration_name,
           upper(integration.provider)::varchar,
           configuration.effective_catalog_id,
           configuration.effective_catalog_name,
           source.version_no
    FROM commerce_active_store_catalog_sources source
    JOIN integration_configurations integration
      ON integration.integration_configuration_id = source.integration_configuration_id
     AND integration.organization_id = source.organization_id
     AND NOT integration.is_deleted
    LEFT JOIN poynt_store_catalog_configurations configuration
      ON configuration.organization_id = source.organization_id
     AND configuration.store_id = source.store_id
     AND configuration.integration_configuration_id = source.integration_configuration_id
    WHERE source.organization_id = p_organization_id
      AND source.store_id = p_store_id;
END;
$function$;

-- Preserve existing read contract while excluding soft-deleted source rows.
CREATE OR REPLACE FUNCTION "${schemaName}".commerce_get_store_eligible_poynt_mappings(p_organization_id character varying, p_store_id character varying, p_actor_user_id character varying)
 RETURNS TABLE(mapping_id character varying, organization_id character varying, product_id character varying, integration_configuration_id character varying, store_id character varying, external_catalog_id character varying, external_product_id character varying, external_variant_id character varying, external_sku character varying, active boolean, version_no integer)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}"
AS $function$
BEGIN
    IF NOT can_administer_organization(p_organization_id, p_actor_user_id) THEN
        RAISE EXCEPTION 'Organization administration is not permitted' USING ERRCODE = '42501';
    END IF;
    IF NULLIF(btrim(p_store_id), '') IS NULL THEN
        RAISE EXCEPTION 'Store is required for Product eligibility' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY
    SELECT m.commerce_product_mapping_id::varchar, m.organization_id::varchar,
           m.product_id::varchar, m.integration_configuration_id::varchar,
           m.store_id::varchar, m.external_catalog_id::varchar,
           m.external_product_id::varchar, m.external_variant_id::varchar,
           m.external_sku::varchar, m.is_active, m.version_no::integer
      FROM commerce_active_store_catalog_sources source
      JOIN poynt_store_catalog_configurations configuration
        ON configuration.organization_id = source.organization_id
       AND configuration.store_id = source.store_id
       AND configuration.integration_configuration_id = source.integration_configuration_id
      JOIN integration_configurations integration
        ON integration.organization_id = source.organization_id
       AND integration.integration_configuration_id = source.integration_configuration_id
       AND upper(integration.provider) = 'POYNT'
       AND NOT integration.is_deleted
      JOIN commerce_product_mappings m
        ON m.organization_id = source.organization_id
       AND m.store_id = source.store_id
       AND m.integration_configuration_id = source.integration_configuration_id
       AND m.external_catalog_id = configuration.effective_catalog_id
       AND NOT m.is_deleted AND m.is_active AND m.product_id IS NOT NULL
      JOIN product p
        ON p.product_id = m.product_id
       AND p.organization_id = source.organization_id
       AND NOT p.is_deleted
     WHERE source.organization_id = p_organization_id
       AND source.store_id = btrim(p_store_id)
       AND NULLIF(btrim(configuration.effective_catalog_id), '') IS NOT NULL;
END;
$function$;

-- Preserve existing read contract while excluding soft-deleted source rows.
CREATE OR REPLACE FUNCTION "${schemaName}".commerce_preview_manual_product_relink(p_organization_id character varying, p_mapping_id character varying, p_target_product_id character varying, p_actor_user_id character varying)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}"
AS $function$
DECLARE
  m commerce_product_mappings%ROWTYPE;
  t product%ROWTYPE;
  o product%ROWTYPE;
  v_pending integer;
BEGIN
  IF NOT can_administer_organization(p_organization_id, p_actor_user_id) THEN
    RAISE EXCEPTION 'Organization administration is not permitted' USING ERRCODE='42501';
  END IF;
  SELECT * INTO m FROM commerce_product_mappings
   WHERE organization_id=p_organization_id AND commerce_product_mapping_id=p_mapping_id
     AND is_active AND NOT is_deleted;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active mapping not found' USING ERRCODE='23503'; END IF;
  IF m.store_id IS NULL OR NULLIF(btrim(m.external_catalog_id),'') IS NULL THEN
    RAISE EXCEPTION 'Legacy or unqualified mappings cannot be manually relinked' USING ERRCODE='22023';
  END IF;
  SELECT * INTO t FROM product WHERE product_id=p_target_product_id
    AND organization_id=p_organization_id AND NOT is_deleted
    AND status_id='entity-status-product-active';
  IF NOT FOUND THEN RAISE EXCEPTION 'Target must be an active Product in this organization' USING ERRCODE='23503'; END IF;
  SELECT * INTO o FROM product WHERE product_id=m.product_id
    AND organization_id=p_organization_id AND NOT is_deleted;
  IF NOT FOUND THEN RAISE EXCEPTION 'Current canonical Product is missing' USING ERRCODE='23503'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM commerce_active_store_catalog_sources s
    JOIN poynt_store_catalog_configurations c
      ON c.organization_id=s.organization_id AND c.store_id=s.store_id
     AND c.integration_configuration_id=s.integration_configuration_id
    WHERE s.organization_id=p_organization_id AND s.store_id=m.store_id
      AND s.integration_configuration_id=m.integration_configuration_id
      AND c.effective_catalog_id=m.external_catalog_id
  ) THEN
    RAISE EXCEPTION 'Store effective catalog does not match mapping; refresh configuration' USING ERRCODE='40001';
  END IF;
  IF EXISTS (
    SELECT 1 FROM commerce_product_mappings duplicate
    WHERE duplicate.organization_id=m.organization_id
      AND duplicate.integration_configuration_id=m.integration_configuration_id
      AND duplicate.store_id IS NOT DISTINCT FROM m.store_id
      AND duplicate.external_catalog_id IS NOT DISTINCT FROM m.external_catalog_id
      AND duplicate.external_product_id=m.external_product_id
      AND duplicate.external_variant_id IS NOT DISTINCT FROM m.external_variant_id
      AND duplicate.commerce_product_mapping_id<>m.commerce_product_mapping_id
      AND duplicate.is_active AND NOT duplicate.is_deleted
  ) THEN
    RAISE EXCEPTION 'Ambiguous external product identity' USING ERRCODE='23505';
  END IF;
  SELECT count(*) INTO v_pending FROM commerce_catalog_sync_preview_rows r
    JOIN commerce_catalog_sync_previews p ON p.catalog_sync_preview_id=r.catalog_sync_preview_id
    WHERE r.commerce_product_mapping_id=m.commerce_product_mapping_id
      AND p.organization_id=p_organization_id AND p.status='READY'
      AND p.expires_at>CURRENT_TIMESTAMP;
  RETURN jsonb_build_object(
    'mappingId',m.commerce_product_mapping_id,
    'organizationId',m.organization_id,
    'storeId',m.store_id,
    'integrationConfigurationId',m.integration_configuration_id,
    'externalCatalogId',m.external_catalog_id,
    'externalProductId',m.external_product_id,
    'externalVariantId',m.external_variant_id,
    'externalSku',m.external_sku,
    'expectedMappingVersionNo',m.version_no,
    'currentProductId',m.product_id,
    'currentProductName',o.product_name,
    'targetProductId',t.product_id,
    'targetProductName',t.product_name,
    'targetProductVersionNo',t.version_no,
    'alreadyLinked',m.product_id=t.product_id,
    'pendingCatalogPreviewCount',v_pending,
    'warning','Existing Benefits and Offers referencing the old Product are not migrated'
  );
END;
$function$;

-- Preserve existing read contract while excluding soft-deleted source rows.
CREATE OR REPLACE FUNCTION "${schemaName}".fulfillment_quote_poynt_catalog(p_organization_id character varying, p_store_id character varying, p_integration_configuration_id character varying)
 RETURNS TABLE("integrationConfigurationId" character varying, "organizationId" character varying, "applicationId" character varying, "businessId" character varying, "providerStoreId" character varying, "secretReference" character varying, "merchantCurrencyCode" character varying, "storeId" character varying, "lastFullSyncAt" text, "lastIncrementalSyncAt" text)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog', "${schemaName}"
AS $function$
BEGIN
    RETURN QUERY
    SELECT configuration.integration_configuration_id, configuration.organization_id, configuration.application_id,
           configuration.provider_business_id, configuration.provider_store_id, configuration.credential_secret_reference,
           configuration.merchant_currency_code, sync.store_id, sync.last_full_sync_at::text, sync.last_incremental_sync_at::text
      FROM commerce_active_store_catalog_sources source
      JOIN poynt_store_catalog_configurations store_catalog
        ON store_catalog.organization_id = source.organization_id AND store_catalog.store_id = source.store_id
       AND store_catalog.integration_configuration_id = source.integration_configuration_id
      JOIN commerce_provider_catalog_configurations configuration
        ON configuration.organization_id = source.organization_id AND configuration.integration_configuration_id = source.integration_configuration_id
       AND NOT configuration.is_deleted
      JOIN integration_configurations integration
        ON integration.organization_id = source.organization_id AND integration.integration_configuration_id = source.integration_configuration_id
       AND upper(integration.provider) = 'POYNT' AND NOT integration.is_deleted
      JOIN entity_status integration_status
        ON integration_status.entity_status_id = integration.integration_status_id
       AND integration_status.is_active
      JOIN statuses integration_state
        ON integration_state.status_id = integration_status.status_id
       AND integration_state.status_code = 'ACTIVE'
      LEFT JOIN LATERAL (
          SELECT sync_state.store_id,
                 sync_state.last_full_sync_at,
                 sync_state.last_incremental_sync_at
            FROM commerce_catalog_sync_states sync_state
           WHERE sync_state.integration_configuration_id = configuration.integration_configuration_id
             AND sync_state.store_id = p_store_id
           ORDER BY sync_state.integration_configuration_id
           LIMIT 1
      ) sync ON true
     WHERE source.organization_id = p_organization_id AND source.store_id = p_store_id
       AND source.integration_configuration_id = p_integration_configuration_id
       AND configuration.connection_status = 'VERIFIED'
       AND NULLIF(btrim(configuration.provider_business_id), '') IS NOT NULL
       AND NULLIF(btrim(configuration.credential_secret_reference), '') IS NOT NULL
       AND NULLIF(btrim(store_catalog.effective_catalog_id), '') IS NOT NULL
       AND p_integration_configuration_id = (
           SELECT r.integration_id
             FROM fulfillment_store_pricing_source(p_organization_id,p_store_id) r
       );
END;
$function$;

-- Preserve existing read contract while excluding soft-deleted source rows.
CREATE OR REPLACE FUNCTION "${schemaName}".fulfillment_store_product_pos_categories(p_organization_id character varying, p_store_id character varying, p_product_id character varying, p_mapping_id character varying DEFAULT NULL::character varying)
 RETURNS TABLE(target_id character varying, external_category_id character varying, category_name character varying, integration_configuration_id character varying, external_catalog_id character varying, mapping_id character varying)
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', "${schemaName}"
AS $function$
 SELECT DISTINCT
   "${schemaName}".fulfillment_pos_category_key(m.integration_configuration_id,
     m.external_catalog_id, cat.value->>'externalCategoryId'),
   (cat.value->>'externalCategoryId')::varchar,
   NULLIF(btrim(cat.value->>'categoryName'),'')::varchar,
   m.integration_configuration_id, m.external_catalog_id,
   m.commerce_product_mapping_id
 FROM "${schemaName}".commerce_product_mappings m
 JOIN "${schemaName}".commerce_product_snapshots snap
   ON snap.commerce_product_mapping_id=m.commerce_product_mapping_id
  AND snap.organization_id=m.organization_id
  AND snap.store_id=m.store_id
  AND snap.integration_configuration_id=m.integration_configuration_id
  AND snap.external_catalog_id IS NOT DISTINCT FROM m.external_catalog_id
  AND snap.is_active AND NOT snap.is_deleted
 JOIN "${schemaName}".integration_configurations i
   ON i.integration_configuration_id=m.integration_configuration_id
  AND i.organization_id=m.organization_id AND NOT i.is_deleted
 CROSS JOIN LATERAL jsonb_array_elements(
   CASE WHEN jsonb_typeof(snap.external_categories)='array'
     THEN snap.external_categories ELSE '[]'::jsonb END
 ) cat(value)
 WHERE m.organization_id=p_organization_id
   AND m.store_id=p_store_id AND m.product_id=p_product_id
   AND (p_mapping_id IS NULL OR m.commerce_product_mapping_id=p_mapping_id)
   AND m.is_active AND NOT m.is_deleted
   AND snap.category_metadata_available
   AND NULLIF(btrim(cat.value->>'externalCategoryId'),'') IS NOT NULL
   AND NULLIF(btrim(m.external_catalog_id),'') IS NOT NULL
   AND (upper(i.provider) <> 'POYNT' OR EXISTS (
       SELECT 1 FROM "${schemaName}".commerce_active_store_catalog_sources source
       JOIN "${schemaName}".poynt_store_catalog_configurations config
         ON config.organization_id=source.organization_id
        AND config.store_id=source.store_id
        AND config.integration_configuration_id=source.integration_configuration_id
       WHERE source.organization_id=m.organization_id AND source.store_id=m.store_id
         AND source.integration_configuration_id=m.integration_configuration_id
         AND config.effective_catalog_id=m.external_catalog_id
   ));
$function$;

-- Preserve existing read contract while excluding soft-deleted source rows.
CREATE OR REPLACE FUNCTION "${schemaName}".get_advertised_savings(p_organization_id character varying, p_kind character varying)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', "${schemaName}"
AS $function$
WITH items AS (
    SELECT b.benefit_id AS id, b.advertised_savings_override_minor AS override_minor,
           b.advertised_savings_override_currency AS override_currency, a.availability_mode
      FROM benefits b LEFT JOIN benefit_store_availability a USING (benefit_id, organization_id)
     WHERE p_kind = 'BENEFIT' AND b.organization_id = p_organization_id AND NOT b.is_deleted
    UNION ALL
    SELECT o.offer_id, o.advertised_savings_override_minor, o.advertised_savings_override_currency, a.availability_mode
      FROM offer o LEFT JOIN offer_store_availability a USING (offer_id, organization_id)
     WHERE p_kind = 'OFFER' AND o.organization_id = p_organization_id AND NOT o.is_deleted
), products AS (
    SELECT benefit_id AS id, product_id FROM benefit_product
     WHERE p_kind = 'BENEFIT' AND organization_id = p_organization_id AND is_active AND NOT is_deleted
    UNION
    SELECT offer_id, product_id FROM offer_product
     WHERE p_kind = 'OFFER' AND organization_id = p_organization_id AND is_active AND NOT is_deleted
), adjustment_links AS (
    SELECT benefit_id AS id, commerce_adjustment_id FROM benefit_commerce_adjustments
     WHERE p_kind = 'BENEFIT' AND organization_id = p_organization_id AND NOT is_deleted
    UNION
    SELECT offer_id, commerce_adjustment_id FROM offer_commerce_adjustments
     WHERE p_kind = 'OFFER' AND organization_id = p_organization_id AND NOT is_deleted
), adjustments AS (
    SELECT l.id, min(a.adjustment_type) AS kind, min(a.percentage) AS percentage,
           min(a.amount_minor) AS amount_minor, min(a.currency_code) AS currency
      FROM adjustment_links l JOIN commerce_adjustments a USING (commerce_adjustment_id)
     WHERE a.organization_id = p_organization_id AND a.is_active AND NOT a.is_deleted
     GROUP BY l.id HAVING count(*) = 1
), prices AS (
    SELECT DISTINCT i.id, s.currency_code, s.unit_price_minor_snapshot AS price
      FROM items i JOIN products p USING (id)
      JOIN product cp ON cp.product_id = p.product_id AND cp.organization_id = p_organization_id AND NOT cp.is_deleted
      JOIN entity_status pe ON pe.entity_status_id = cp.status_id AND pe.is_active
      JOIN statuses ps ON ps.status_id = pe.status_id AND ps.status_code = 'ACTIVE'
      JOIN commerce_active_store_catalog_sources src ON src.organization_id = p_organization_id
      JOIN stores st ON st.store_id = src.store_id AND st.organization_id = src.organization_id AND NOT st.is_deleted
      JOIN entity_status se ON se.entity_status_id = st.store_status_id AND se.is_active
      JOIN statuses ss ON ss.status_id = se.status_id AND ss.status_code = 'ACTIVE'
      JOIN poynt_store_catalog_configurations cfg ON cfg.organization_id = src.organization_id
           AND cfg.store_id = src.store_id AND cfg.integration_configuration_id = src.integration_configuration_id
      JOIN product_catalog catalog
            ON catalog.organization_id = src.organization_id
            AND catalog.integration_configuration_id = src.integration_configuration_id
            AND catalog.external_catalog_id = cfg.effective_catalog_id
            AND catalog.is_active
            AND NOT catalog.is_deleted
      JOIN integration_configurations ic ON ic.integration_configuration_id = src.integration_configuration_id
           AND ic.organization_id = src.organization_id AND NOT ic.is_deleted AND upper(ic.provider) = 'POYNT'
      JOIN entity_status ie ON ie.entity_status_id = ic.integration_status_id AND ie.is_active
      JOIN statuses ist ON ist.status_id = ie.status_id AND ist.status_code = 'ACTIVE'
      JOIN commerce_product_mappings m ON m.organization_id = src.organization_id
           AND m.integration_configuration_id = src.integration_configuration_id
           AND m.external_catalog_id = cfg.effective_catalog_id AND m.product_id = cp.product_id
           AND m.is_active AND NOT m.is_deleted
           AND (m.store_id = src.store_id OR (m.store_id IS NULL AND NOT EXISTS (
               SELECT 1 FROM commerce_product_mappings exact
                WHERE exact.organization_id = m.organization_id AND exact.product_id = m.product_id
                  AND exact.integration_configuration_id = m.integration_configuration_id
                  AND exact.external_catalog_id = m.external_catalog_id AND exact.store_id = src.store_id
                  AND exact.is_active AND NOT exact.is_deleted
           )))
      JOIN LATERAL (
          SELECT snap.currency_code, snap.unit_price_minor_snapshot
            FROM commerce_product_snapshots snap
           WHERE snap.organization_id = m.organization_id AND snap.commerce_product_mapping_id = m.commerce_product_mapping_id
             AND snap.integration_configuration_id = m.integration_configuration_id
             AND snap.external_catalog_id = m.external_catalog_id
             AND snap.store_id IS NOT DISTINCT FROM m.store_id
             AND snap.external_product_id = m.external_product_id
             AND snap.external_variant_id IS NOT DISTINCT FROM m.external_variant_id
             AND snap.is_active AND NOT snap.is_deleted
           ORDER BY snap.last_synced_at DESC, snap.commerce_product_snapshot_id
           LIMIT 1
      ) s ON true
     WHERE i.availability_mode = 'ALL_STORES' OR (
         i.availability_mode = 'SELECTED_STORES' AND (
             (p_kind = 'BENEFIT' AND EXISTS (SELECT 1 FROM benefit_store_availability_store bs
                 WHERE bs.organization_id = src.organization_id AND bs.benefit_id = i.id AND bs.store_id = src.store_id))
             OR (p_kind = 'OFFER' AND EXISTS (SELECT 1 FROM offer_store_availability_store os
                 WHERE os.organization_id = src.organization_id AND os.offer_id = i.id AND os.store_id = src.store_id))
         )
     )
), computed AS (
    SELECT p.id, p.currency_code, CASE a.kind
        WHEN 'PRODUCT_FREE' THEN p.price
        WHEN 'PRODUCT_PERCENT_OFF' THEN
            CASE WHEN a.percentage BETWEEN 0 AND 100 THEN trunc(p.price::numeric * a.percentage / 100) END
        WHEN 'PRODUCT_FIXED_OFF' THEN
            CASE WHEN a.currency = p.currency_code AND a.amount_minor >= 0 THEN least(p.price, a.amount_minor) END
        WHEN 'PRODUCT_SPECIAL_PRICE' THEN
            CASE WHEN a.currency = p.currency_code AND a.amount_minor >= 0 THEN greatest(0, p.price - a.amount_minor) END
        END AS minor
      FROM prices p JOIN adjustments a USING (id)
), maxima AS (
    SELECT id, min(currency_code) AS currency, max(minor) AS minor
      FROM computed GROUP BY id HAVING count(DISTINCT currency_code) = 1
), values_by_item AS (
    SELECT i.id,
           CASE WHEN m.minor BETWEEN 0 AND 9007199254740991 AND mc.is_active THEN
               jsonb_build_object('amountMinor', m.minor::bigint, 'currency', m.currency, 'decimalPlaces', mc.decimal_places)
           END AS calculated,
           CASE WHEN i.override_minor IS NOT NULL AND oc.is_active THEN
               jsonb_build_object('amountMinor', i.override_minor, 'currency', i.override_currency, 'decimalPlaces', oc.decimal_places)
           END AS override_value
      FROM items i LEFT JOIN maxima m USING (id)
      LEFT JOIN currencies mc ON mc.currency_code = m.currency
      LEFT JOIN currencies oc ON oc.currency_code = i.override_currency
)
SELECT COALESCE(jsonb_object_agg(id, jsonb_strip_nulls(jsonb_build_object(
    'calculated', calculated, 'override', override_value,
    'effective', coalesce(override_value, calculated),
    'source', CASE WHEN override_value IS NOT NULL THEN 'OVERRIDE' WHEN calculated IS NOT NULL THEN 'CALCULATED' END,
    'basis', CASE WHEN calculated IS NOT NULL THEN 'Highest saving per use across applicable catalog snapshots' END
))), '{}'::jsonb)
FROM values_by_item;
$function$;

-- Preserve existing read contract while excluding soft-deleted source rows.
CREATE OR REPLACE FUNCTION "${schemaName}".get_fulfillment_workflow_rules(p_organization_id character varying, p_store_id character varying, p_search character varying, p_actor_user_id character varying)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}"
AS $function$
DECLARE v_categories jsonb; v_products jsonb; v_rules jsonb; v_store_id varchar(64);
BEGIN
 IF NOT "${schemaName}".can_administer_organization(p_organization_id,p_actor_user_id) THEN
   RAISE EXCEPTION 'Fulfillment rules access denied' USING ERRCODE='42501'; END IF;
 v_store_id:=NULLIF(btrim(p_store_id),'');
 IF v_store_id IS NOT NULL AND NOT EXISTS (
   SELECT 1 FROM "${schemaName}".stores s WHERE s.store_id=v_store_id
      AND s.organization_id=p_organization_id AND NOT s.is_deleted
 ) THEN RAISE EXCEPTION 'Store not found' USING ERRCODE='P0002'; END IF;

 -- Preserve canonical catalog categories, including manual catalogs.
 -- Store scope narrows categories to products linked to that Store; if a manual
 -- product has no mapping, Organization scope can still hold its category rule.
 WITH canonical AS (
   SELECT cat.product_catalog_category_id AS category_id,cat.category_name,
     cat.product_catalog_id AS catalog_id,pc.catalog_name,
     COUNT(DISTINCT p.product_id)::integer AS product_count
   FROM "${schemaName}".product_catalog_category cat
   JOIN "${schemaName}".product_catalog pc ON pc.product_catalog_id=cat.product_catalog_id
     AND pc.organization_id=p_organization_id AND NOT pc.is_deleted
   LEFT JOIN "${schemaName}".product p ON p.product_catalog_category_id=cat.product_catalog_category_id
     AND p.organization_id=p_organization_id AND NOT p.is_deleted
   WHERE cat.organization_id=p_organization_id AND NOT cat.is_deleted
     AND (v_store_id IS NULL OR EXISTS (
       SELECT 1 FROM "${schemaName}".commerce_product_mappings m
       WHERE m.organization_id=p_organization_id AND m.store_id=v_store_id
         AND m.product_id=p.product_id AND m.is_active AND NOT m.is_deleted
     ))
   GROUP BY cat.product_catalog_category_id,cat.category_name,cat.product_catalog_id,pc.catalog_name
 ), pos AS (
   SELECT c.target_id AS category_id,
          COALESCE(MIN(c.category_name),MIN(c.external_category_id)) AS category_name,
          (c.integration_configuration_id || '|' || c.external_catalog_id)::varchar AS catalog_id,
          COALESCE(cfg.effective_catalog_name,c.external_catalog_id)::varchar AS catalog_name,
          COUNT(DISTINCT m.product_id)::integer AS product_count
   FROM "${schemaName}".commerce_product_mappings m
   JOIN "${schemaName}".product p ON p.product_id=m.product_id
    AND p.organization_id=p_organization_id AND NOT p.is_deleted
   CROSS JOIN LATERAL "${schemaName}".fulfillment_store_product_pos_categories(
        p_organization_id,v_store_id,m.product_id,m.commerce_product_mapping_id) c
   LEFT JOIN "${schemaName}".poynt_store_catalog_configurations cfg
     ON cfg.organization_id=p_organization_id AND cfg.store_id=v_store_id
    AND cfg.integration_configuration_id=c.integration_configuration_id
    AND cfg.effective_catalog_id=c.external_catalog_id
   WHERE v_store_id IS NOT NULL AND m.organization_id=p_organization_id
     AND m.store_id=v_store_id AND m.is_active AND NOT m.is_deleted
   GROUP BY c.target_id,c.integration_configuration_id,
     c.external_catalog_id,cfg.effective_catalog_name
 ), combined AS (
   SELECT 'CATEGORY'::varchar AS kind,canonical.category_id,canonical.category_name,
     canonical.catalog_id,canonical.catalog_name,canonical.product_count FROM canonical
   UNION ALL
   SELECT 'POS_CATEGORY'::varchar,pos.category_id,pos.category_name,
     pos.catalog_id,pos.catalog_name,pos.product_count FROM pos
 )
 SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'targetKind',kind,'categoryId',category_id,'categoryName',category_name,
    'catalogId',catalog_id,'catalogName',catalog_name,'productCount',product_count)
    ORDER BY catalog_name,category_name,category_id),'[]'::jsonb)
 INTO v_categories FROM combined;

 WITH store_products AS (
   SELECT DISTINCT ON (p.product_id)
      p.product_id, COALESCE(NULLIF(btrim(snap.product_name),''),p.product_name) AS product_name,
      CASE WHEN snap.category_metadata_available THEN (
        SELECT string_agg(COALESCE(NULLIF(catref.value->>'categoryName',''),catref.value->>'externalCategoryId'),', ')
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(snap.external_categories)='array'
          THEN snap.external_categories ELSE '[]'::jsonb END) catref(value)
      ) ELSE cat.category_name END AS category_name,
      p.product_catalog_category_id,
      COALESCE(cfg.effective_catalog_name,m.external_catalog_id,pc.catalog_name) AS catalog_name,
      p.product_code,p.sku,m.external_sku
   FROM "${schemaName}".commerce_product_mappings m
   JOIN "${schemaName}".product p ON p.product_id=m.product_id
     AND p.organization_id=p_organization_id AND NOT p.is_deleted
   JOIN "${schemaName}".integration_configurations i
     ON i.integration_configuration_id=m.integration_configuration_id
    AND i.organization_id=p_organization_id AND NOT i.is_deleted
   LEFT JOIN "${schemaName}".product_catalog pc ON pc.product_catalog_id=p.product_catalog_id
     AND pc.organization_id=p_organization_id AND NOT pc.is_deleted
   LEFT JOIN "${schemaName}".product_catalog_category cat
     ON cat.product_catalog_category_id=p.product_catalog_category_id AND NOT cat.is_deleted
   LEFT JOIN "${schemaName}".commerce_product_snapshots snap
     ON snap.commerce_product_mapping_id=m.commerce_product_mapping_id
       AND snap.organization_id=m.organization_id AND snap.store_id=m.store_id
       AND snap.integration_configuration_id=m.integration_configuration_id
       AND snap.external_catalog_id IS NOT DISTINCT FROM m.external_catalog_id
       AND NOT snap.is_deleted
   LEFT JOIN "${schemaName}".poynt_store_catalog_configurations cfg
     ON cfg.organization_id=m.organization_id AND cfg.store_id=m.store_id
       AND cfg.integration_configuration_id=m.integration_configuration_id
       AND cfg.effective_catalog_id=m.external_catalog_id
   WHERE v_store_id IS NOT NULL AND m.organization_id=p_organization_id
     AND m.store_id=v_store_id AND m.is_active AND NOT m.is_deleted
     AND (upper(i.provider)<>'POYNT' OR EXISTS (
       SELECT 1 FROM "${schemaName}".commerce_active_store_catalog_sources src
       JOIN "${schemaName}".poynt_store_catalog_configurations cfg_current
         ON cfg_current.organization_id=src.organization_id
        AND cfg_current.store_id=src.store_id
        AND cfg_current.integration_configuration_id=src.integration_configuration_id
       WHERE src.organization_id=m.organization_id AND src.store_id=m.store_id
         AND src.integration_configuration_id=m.integration_configuration_id
         AND cfg_current.effective_catalog_id=m.external_catalog_id
     ))
     AND (NULLIF(btrim(p_search),'') IS NULL
       OR COALESCE(snap.product_name,p.product_name) ILIKE '%'||btrim(p_search)||'%'
       OR p.product_name ILIKE '%'||btrim(p_search)||'%'
       OR p.product_code ILIKE '%'||btrim(p_search)||'%'
       OR COALESCE(p.sku,'') ILIKE '%'||btrim(p_search)||'%'
       OR COALESCE(m.external_sku,'') ILIKE '%'||btrim(p_search)||'%')
   ORDER BY p.product_id,snap.updated_at DESC NULLS LAST,m.commerce_product_mapping_id
 ), chosen AS (
   SELECT p.product_id,p.product_name,cat.category_name,
          p.product_catalog_category_id,pc.catalog_name,
          p.product_code,p.sku,NULL::varchar AS external_sku
   FROM "${schemaName}".product p
   JOIN "${schemaName}".product_catalog pc ON pc.product_catalog_id=p.product_catalog_id
       AND pc.organization_id=p_organization_id AND NOT pc.is_deleted
   LEFT JOIN "${schemaName}".product_catalog_category cat
      ON cat.product_catalog_category_id=p.product_catalog_category_id AND NOT cat.is_deleted
   WHERE v_store_id IS NULL AND p.organization_id=p_organization_id AND NOT p.is_deleted
     AND (NULLIF(btrim(p_search),'') IS NULL
       OR p.product_name ILIKE '%'||btrim(p_search)||'%'
       OR p.product_code ILIKE '%'||btrim(p_search)||'%'
       OR COALESCE(p.sku,'') ILIKE '%'||btrim(p_search)||'%')
   UNION ALL
   SELECT product_id,product_name,category_name,product_catalog_category_id,
     catalog_name,product_code,sku,external_sku FROM store_products
 ), limited AS (
   SELECT product_id,product_name,product_catalog_category_id AS category_id,
       category_name,catalog_name FROM chosen
   ORDER BY product_name,product_id LIMIT 100
 )
 SELECT COALESCE(jsonb_agg(jsonb_build_object(
     'productId',product_id,'productName',product_name,'categoryId',category_id,
     'categoryName',category_name,'catalogName',catalog_name)
     ORDER BY product_name,product_id),'[]'::jsonb)
 INTO v_products FROM limited;

 SELECT COALESCE(jsonb_agg(jsonb_build_object(
   'targetKind',r.target_kind,'targetId',r.target_id,'storeId',r.store_id,
   'workflow',r.workflow_code,'versionNo',r.version_no)
   ORDER BY r.target_kind,r.target_id,r.store_id),'[]'::jsonb)
 INTO v_rules FROM "${schemaName}".fulfillment_workflow_rules r
 WHERE r.organization_id=p_organization_id AND NOT r.is_deleted
   AND (r.store_id IS NULL OR r.store_id=v_store_id);
 RETURN jsonb_build_object('categories',v_categories,'products',v_products,'rules',v_rules);
END;
$function$;

-- Preserve existing read contract while excluding soft-deleted source rows.
CREATE OR REPLACE FUNCTION "${schemaName}".redemption_product_choices(p_organization_id character varying, p_subscription_id character varying, p_item_type character varying, p_item_id character varying, p_actor_user_id character varying, p_store_id character varying DEFAULT NULL::character varying, p_staff_id character varying DEFAULT NULL::character varying)
 RETURNS TABLE("productId" character varying, "productName" character varying, "productCode" character varying)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', "${schemaName}"
AS $function$
BEGIN
    -- Preserve the W219 ownership and Counter authorization contract.
    IF NOT EXISTS (
        SELECT 1
        FROM subscriptions s
        JOIN organization_user ou
          ON ou.organization_user_id = s.organization_user_id
        WHERE s.subscription_id = p_subscription_id
          AND ou.organization_id = p_organization_id
          AND NOT s.is_deleted
          AND NOT ou.is_deleted
          AND (
              ou.user_id = p_actor_user_id
              OR (
                  p_store_id IS NOT NULL
                  AND p_staff_id IS NOT NULL
                  AND counter_can_operate(
                      p_organization_id, p_store_id,
                      p_staff_id, p_actor_user_id
                  )
              )
          )
    ) THEN
        RAISE EXCEPTION 'Subscription product selection is not permitted'
            USING ERRCODE = '42501';
    END IF;

    IF p_item_type NOT IN ('BENEFIT', 'OFFER') THEN
        RAISE EXCEPTION 'Invalid redemption item type'
            USING ERRCODE = '22023';
    END IF;

    -- Store context cannot be partially supplied (no accidental unscoped fallback).
    IF (p_store_id IS NULL) <> (p_staff_id IS NULL) THEN
        RAISE EXCEPTION 'Store and staff must be supplied together'
            USING ERRCODE = '22023';
    END IF;

    -- Authorization above deliberately preserves W219 behavior for customers.
    -- Product eligibility is determined by Product ID + the authoritative Store
    -- integration and external catalog. Canonical Product home catalog is irrelevant.
    RETURN QUERY
    SELECT p.product_id, p.product_name, p.product_code
    FROM product p
    WHERE p.organization_id = p_organization_id
      AND NOT p.is_deleted
      AND (
          (p_item_type = 'BENEFIT' AND EXISTS (
              SELECT 1 FROM benefit_product bp
              WHERE bp.organization_id = p_organization_id
                AND bp.benefit_id = p_item_id
                AND bp.product_id = p.product_id
                AND bp.is_active AND NOT bp.is_deleted
          ))
          OR
          (p_item_type = 'OFFER' AND EXISTS (
              SELECT 1 FROM offer_product op
              WHERE op.organization_id = p_organization_id
                AND op.offer_id = p_item_id
                AND op.product_id = p.product_id
                AND op.is_active AND NOT op.is_deleted
          ))
      )
      AND EXISTS (
          SELECT 1
          FROM commerce_product_mappings m
          JOIN commerce_active_store_catalog_sources source
            ON source.organization_id = m.organization_id
           AND source.store_id = m.store_id
           AND source.integration_configuration_id = m.integration_configuration_id
          JOIN poynt_store_catalog_configurations cfg
            ON cfg.organization_id = source.organization_id
           AND cfg.store_id = source.store_id
           AND cfg.integration_configuration_id = source.integration_configuration_id
          JOIN stores st
            ON st.organization_id = source.organization_id
           AND st.store_id = source.store_id
           AND NOT st.is_deleted
          JOIN integration_configurations integration
            ON integration.organization_id = source.organization_id
           AND integration.integration_configuration_id = source.integration_configuration_id
           AND NOT integration.is_deleted
           AND upper(integration.provider) = 'POYNT'
          WHERE m.organization_id = p_organization_id
            AND m.product_id = p.product_id
            AND m.is_active AND NOT m.is_deleted
            AND m.store_id IS NOT NULL
            AND m.external_catalog_id = cfg.effective_catalog_id
            AND NULLIF(btrim(cfg.effective_catalog_id), '') IS NOT NULL
            AND (p_store_id IS NULL OR m.store_id = p_store_id)
      )
    ORDER BY p.product_name, p.product_id;
END;
$function$;
