-- PSYNC-08: atomic, explicitly scoped relinking. No product deletion or data repair.
CREATE TABLE "${schemaName}".commerce_product_relink_batches (
  batch_id varchar(64) PRIMARY KEY,
  organization_id varchar(64) NOT NULL,
  actor_user_id varchar(64) NOT NULL,
  idempotency_key varchar(160) NOT NULL,
  request_payload jsonb NOT NULL,
  result_payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (organization_id, idempotency_key)
);
ALTER TABLE "${schemaName}".commerce_product_mapping_relink_audit
  ADD COLUMN batch_id varchar(64) REFERENCES "${schemaName}".commerce_product_relink_batches(batch_id);
CREATE INDEX ix_commerce_relink_audit_batch ON "${schemaName}".commerce_product_mapping_relink_audit(batch_id);
REVOKE ALL ON "${schemaName}".commerce_product_relink_batches FROM PUBLIC;

CREATE FUNCTION "${schemaName}".commerce_preview_bulk_product_relink(
  p_org varchar, p_store varchar, p_integration varchar, p_catalog varchar,
  p_target_catalog varchar, p_entries jsonb, p_actor varchar
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, "${schemaName}" AS $f$
DECLARE e jsonb; v jsonb; result_rows jsonb := '[]'::jsonb; old_id varchar;
  benefit_count integer; offer_count integer;
BEGIN
  IF NOT can_administer_organization(p_org,p_actor) THEN
    RAISE EXCEPTION 'Organization administration is not permitted' USING ERRCODE='42501';
  END IF;
  IF jsonb_typeof(p_entries) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Select products to relink' USING ERRCODE='22023';
  END IF;
  IF jsonb_array_length(p_entries) NOT BETWEEN 1 AND 500 OR
    (SELECT count(DISTINCT x->>'mappingId') FROM jsonb_array_elements(p_entries) x) <> jsonb_array_length(p_entries) THEN
    RAISE EXCEPTION 'Select 1 to 500 distinct product links' USING ERRCODE='22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM integration_configurations i
    JOIN entity_status es ON es.entity_status_id=i.integration_status_id
    JOIN statuses st ON st.status_id=es.status_id
    WHERE i.organization_id=p_org AND i.integration_configuration_id=p_integration
      AND NOT i.is_deleted AND es.is_active AND st.status_code='ACTIVE') THEN
    RAISE EXCEPTION 'Store integration is not active' USING ERRCODE='22023';
  END IF;
  FOR e IN SELECT value FROM jsonb_array_elements(p_entries) ORDER BY value->>'mappingId' LOOP
    IF NULLIF(btrim(e->>'mappingId'),'') IS NULL OR NULLIF(btrim(e->>'targetProductId'),'') IS NULL THEN
      RAISE EXCEPTION 'Select a product for every link' USING ERRCODE='22023';
    END IF;
    v := commerce_preview_manual_product_relink(p_org,(e->>'mappingId')::varchar,(e->>'targetProductId')::varchar,p_actor);
    IF v->>'storeId' IS DISTINCT FROM p_store OR v->>'integrationConfigurationId' IS DISTINCT FROM p_integration
      OR v->>'externalCatalogId' IS DISTINCT FROM p_catalog OR (v->>'alreadyLinked')::boolean THEN
      RAISE EXCEPTION 'Link is unchanged or outside the selected store catalog' USING ERRCODE='22023';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM product p JOIN product_catalog c
      ON c.product_catalog_id=p.product_catalog_id AND c.organization_id=p.organization_id
      WHERE p.organization_id=p_org AND p.product_id=e->>'targetProductId'
        AND c.product_catalog_id=p_target_catalog AND c.integration_configuration_id=p_integration
        AND c.is_active AND NOT c.is_deleted) THEN
      RAISE EXCEPTION 'Target product is outside the selected catalog' USING ERRCODE='22023';
    END IF;
    old_id := v->>'currentProductId';
    SELECT count(*) INTO benefit_count FROM (
      SELECT benefit_id FROM benefit_product WHERE organization_id=p_org AND product_id=old_id AND is_active AND NOT is_deleted
      UNION
      SELECT benefit_id FROM benefits WHERE organization_id=p_org AND product_id=old_id AND NOT is_deleted
    ) refs;
    SELECT count(DISTINCT offer_id) INTO offer_count FROM offer_product
      WHERE organization_id=p_org AND product_id=old_id AND is_active AND NOT is_deleted;
    result_rows := result_rows || jsonb_build_array(v || jsonb_build_object('benefitCount',benefit_count,'offerCount',offer_count));
  END LOOP;
  RETURN jsonb_build_object('rows',result_rows,'count',jsonb_array_length(result_rows));
END;$f$;

CREATE FUNCTION "${schemaName}".commerce_confirm_bulk_product_relink(
  p_org varchar, p_store varchar, p_integration varchar, p_catalog varchar,
  p_target_catalog varchar, p_entries jsonb, p_reason varchar, p_key varchar, p_actor varchar
) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, "${schemaName}" AS $f$
DECLARE e jsonb; v jsonb; fresh jsonb; r jsonb; prior commerce_product_relink_batches%ROWTYPE;
  batch varchar(64); payload jsonb; result_rows jsonb := '[]'::jsonb; result jsonb;
BEGIN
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
END;$f$;
REVOKE ALL ON FUNCTION "${schemaName}".commerce_preview_bulk_product_relink(varchar,varchar,varchar,varchar,varchar,jsonb,varchar) FROM PUBLIC;
REVOKE ALL ON FUNCTION "${schemaName}".commerce_confirm_bulk_product_relink(varchar,varchar,varchar,varchar,varchar,jsonb,varchar,varchar,varchar) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "${schemaName}".commerce_preview_bulk_product_relink(varchar,varchar,varchar,varchar,varchar,jsonb,varchar) TO "${appRole}";
GRANT EXECUTE ON FUNCTION "${schemaName}".commerce_confirm_bulk_product_relink(varchar,varchar,varchar,varchar,varchar,jsonb,varchar,varchar,varchar) TO "${appRole}";
