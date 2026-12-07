-- Extend the scoped catalogue lifecycle. Provider evidence is assembled by
-- the authenticated application service, never accepted directly from clients.
CREATE FUNCTION "${schemaName}".commerce_preview_catalog_lifecycle_products(
    p_organization_id varchar, p_catalog_id varchar, p_store_id varchar, p_actor_user_id varchar
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path=pg_catalog,"${schemaName}",pg_temp
AS $function$
DECLARE
    impact jsonb;
    target product_catalog%ROWTYPE;
    review jsonb;
BEGIN
    impact := commerce_preview_catalog_lifecycle(p_organization_id,p_catalog_id,p_store_id,p_actor_user_id);
    SELECT * INTO STRICT target FROM product_catalog WHERE organization_id=p_organization_id
      AND product_catalog_id=p_catalog_id AND NOT is_deleted;
    IF p_store_id IS NULL OR target.integration_configuration_id IS NULL OR target.external_catalog_id IS NULL THEN
        RAISE EXCEPTION 'A Store and provider-backed catalogue are required' USING ERRCODE='22023';
    END IF;
    SELECT jsonb_build_object('impact',impact,'integrationId',target.integration_configuration_id,
        'externalCatalogId',target.external_catalog_id,'catalogName',target.catalog_name,
        'destinationMappings',coalesce((SELECT jsonb_agg(jsonb_build_object(
          'mappingId',m.commerce_product_mapping_id,'mappingVersion',m.version_no,
          'productId',m.product_id,'productVersion',p.version_no,'productName',p.product_name,
          'productActive',coalesce(NOT p.is_deleted AND p.status_id='entity-status-product-active',false),
          'externalProductId',m.external_product_id,'externalVariantId',m.external_variant_id,
          'active',m.is_active,'retiredBy',m.catalog_retirement_action_id,
          'snapshots',coalesce((SELECT jsonb_agg(jsonb_build_object(
              'snapshotId',s.commerce_product_snapshot_id,'snapshotVersion',s.version_no,
              'priceMinor',s.unit_price_minor_snapshot,'currency',s.currency_code,
              'active',s.is_active,'retiredBy',s.catalog_retirement_action_id)
              ORDER BY s.commerce_product_snapshot_id)
              FROM commerce_product_snapshots s WHERE s.organization_id=m.organization_id
                AND s.commerce_product_mapping_id=m.commerce_product_mapping_id AND NOT s.is_deleted
                AND s.store_id IS NOT DISTINCT FROM m.store_id
                AND s.integration_configuration_id=m.integration_configuration_id
                AND s.external_catalog_id IS NOT DISTINCT FROM m.external_catalog_id
                AND s.external_product_id=m.external_product_id
                AND s.external_variant_id IS NOT DISTINCT FROM m.external_variant_id),'[]'::jsonb))
          ORDER BY m.commerce_product_mapping_id)
          FROM commerce_product_mappings m LEFT JOIN product p ON p.product_id=m.product_id AND p.organization_id=m.organization_id
          WHERE m.organization_id=p_organization_id AND m.store_id=p_store_id AND NOT m.is_deleted
            AND m.integration_configuration_id=target.integration_configuration_id
            AND m.external_catalog_id=target.external_catalog_id),'[]'::jsonb),
        'affectedProducts',coalesce((SELECT jsonb_agg(jsonb_build_object(
            'productId',p.product_id,'productName',p.product_name,'productVersion',p.version_no,
            'benefitCount',(SELECT count(DISTINCT b.benefit_id) FROM benefits b
              WHERE b.organization_id=p_organization_id AND NOT b.is_deleted AND (b.product_id=p.product_id OR EXISTS (
                SELECT 1 FROM benefit_product bp WHERE bp.organization_id=p_organization_id
                  AND bp.benefit_id=b.benefit_id AND bp.product_id=p.product_id AND bp.is_active AND NOT bp.is_deleted))),
            'offerCount',(SELECT count(DISTINCT o.offer_id) FROM offer_product o WHERE o.organization_id=p_organization_id
              AND o.product_id=p.product_id AND o.is_active AND NOT o.is_deleted)) ORDER BY p.product_id)
          FROM product p WHERE p.organization_id=p_organization_id AND NOT p.is_deleted AND EXISTS (
              SELECT 1 FROM jsonb_array_elements(impact->'mappings') m WHERE m.value->>'productId'=p.product_id
                AND m.value->>'storeId'=p_store_id AND (m.value->>'active')::boolean AND NOT (m.value->>'removed')::boolean)), '[]'::jsonb))
      INTO review;
    RETURN review || jsonb_build_object('catalogReviewToken',encode(sha256(convert_to(review::text,'UTF8')),'hex'));
END;
$function$;

CREATE FUNCTION "${schemaName}".commerce_apply_catalog_lifecycle_reviewed(
    p_organization_id varchar,p_catalog_id varchar,p_store_id varchar,p_action varchar,
    p_review_token text,p_provider_verification jsonb,p_rows jsonb,p_actor_user_id varchar
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,"${schemaName}",pg_temp
AS $function$
DECLARE
    lifecycle_review jsonb;
    target product_catalog%ROWTYPE;
    decisions jsonb := '[]'::jsonb;
    stage jsonb := '[]'::jsonb;
    item jsonb;
    m commerce_product_mappings%ROWTYPE;
    s commerce_product_snapshots%ROWTYPE;
    product_record product%ROWTYPE;
    mapping_exists boolean;
    item_action varchar;
    n integer := 0;
    expected_created integer := 0;
    lifecycle_result jsonb;
    sync_result jsonb;
    preview_id varchar;
    action_id uuid;
    extra_retired varchar[] := ARRAY[]::varchar[];
BEGIN
    IF can_administer_organization(p_organization_id,p_actor_user_id) IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Organization catalogue management is not permitted' USING ERRCODE='42501';
    END IF;
    IF p_action IN ('UNLINK','ACTIVATE','DEACTIVATE') THEN
        IF p_provider_verification IS NOT NULL OR p_rows IS NOT NULL THEN
            RAISE EXCEPTION 'Provider products are not accepted for this operation' USING ERRCODE='22023';
        END IF;
        RETURN commerce_apply_catalog_lifecycle(p_organization_id,p_catalog_id,p_store_id,p_action,
            p_review_token,NULL,NULL,p_actor_user_id);
    END IF;
    IF p_action IS NULL OR p_action NOT IN ('LINK','REPLACE','RESTORE') OR p_store_id IS NULL
       OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_typeof(p_provider_verification) IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION 'A verified, reviewed provider catalogue is required' USING ERRCODE='22023';
    END IF;
    IF jsonb_array_length(p_rows)>2000 OR jsonb_array_length(p_rows)=0 THEN
        RAISE EXCEPTION 'Review between 1 and 2000 active POS product identities' USING ERRCODE='22023';
    END IF;
    -- Use the same organization fence and affected-row order as lifecycle apply.
    -- Provider IO has already completed before entering this transaction.
    PERFORM commerce_catalog_lifecycle_lock_rows(p_organization_id,p_catalog_id,p_store_id);
    lifecycle_review := commerce_preview_catalog_lifecycle_products(p_organization_id,p_catalog_id,p_store_id,p_actor_user_id);
    IF p_review_token IS DISTINCT FROM lifecycle_review->>'catalogReviewToken' THEN
        RAISE EXCEPTION 'Catalogue impact changed; review a fresh preview' USING ERRCODE='40001';
    END IF;
    SELECT * INTO STRICT target FROM product_catalog WHERE organization_id=p_organization_id
      AND product_catalog_id=p_catalog_id AND NOT is_deleted AND is_active;
    IF target.external_catalog_id IS DISTINCT FROM p_provider_verification->>'catalogId' THEN
        RAISE EXCEPTION 'Provider catalogue identity changed' USING ERRCODE='40001';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_rows) r WHERE jsonb_typeof(r.value) IS DISTINCT FROM 'object'
        OR nullif(btrim(r.value->>'externalProductId'),'') IS NULL
        OR nullif(btrim(r.value->>'productName'),'') IS NULL
        OR (r.value->>'decision') IS NULL OR (r.value->>'decision') NOT IN ('CREATE','LINK','KEEP')
        OR jsonb_typeof(r.value->'unitPriceMinor') IS DISTINCT FROM 'number'
        OR (r.value->>'unitPriceMinor') !~ '^[0-9]{1,16}$'
        OR (r.value->>'currencyCode') IS NULL OR (r.value->>'currencyCode') !~ '^[A-Z]{3}$'
        OR jsonb_typeof(r.value->'externalCategories') IS DISTINCT FROM 'array')
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_rows) r GROUP BY r.value->>'externalProductId',coalesce(r.value->>'externalVariantId','') HAVING count(*)>1) THEN
        RAISE EXCEPTION 'Invalid or duplicate reviewed POS product rows' USING ERRCODE='22023';
    END IF;
    -- Validate exact destination identity and previous snapshot before the source is switched.
    FOR item IN SELECT value FROM jsonb_array_elements(p_rows) LOOP
        SELECT * INTO m FROM commerce_product_mappings WHERE organization_id=p_organization_id
          AND store_id=p_store_id AND integration_configuration_id=target.integration_configuration_id
          AND external_catalog_id=target.external_catalog_id AND external_product_id=item->>'externalProductId'
          AND external_variant_id IS NOT DISTINCT FROM item->>'externalVariantId' AND NOT is_deleted FOR NO KEY UPDATE NOWAIT;
        mapping_exists := FOUND;
        IF mapping_exists THEN
            IF item->>'decision' IS DISTINCT FROM 'KEEP' OR item->>'mappingId' IS DISTINCT FROM m.commerce_product_mapping_id
               OR item->>'mappingVersion' IS DISTINCT FROM m.version_no::text OR item->>'productId' IS DISTINCT FROM m.product_id
               OR (NOT m.is_active AND m.catalog_retirement_action_id IS NULL)
               OR (p_action='LINK' AND NOT m.is_active) THEN
                RAISE EXCEPTION 'Existing mapping requires the matching reviewed restoration or keep decision' USING ERRCODE='40001';
            END IF;
            SELECT * INTO s FROM commerce_product_snapshots WHERE organization_id=p_organization_id
              AND commerce_product_mapping_id=m.commerce_product_mapping_id AND NOT is_deleted
              AND store_id=p_store_id AND integration_configuration_id=m.integration_configuration_id
              AND external_catalog_id=m.external_catalog_id AND external_product_id=m.external_product_id
              AND external_variant_id IS NOT DISTINCT FROM m.external_variant_id
              AND commerce_product_snapshot_id=item->>'snapshotId' AND version_no::text=item->>'snapshotVersion'
              AND (is_active OR (catalog_retirement_action_id IS NOT NULL AND catalog_retirement_action_id=m.catalog_retirement_action_id)) FOR NO KEY UPDATE NOWAIT;
            IF NOT FOUND THEN RAISE EXCEPTION 'Reviewed price snapshot changed' USING ERRCODE='40001'; END IF;
            IF p_action IN ('REPLACE','RESTORE') THEN
                -- W339 checks the prior snapshot. The freshly verified price is
                -- applied by the ordinary sync engine in the SAME transaction below.
                decisions := decisions || jsonb_build_array(jsonb_build_object('mappingId',m.commerce_product_mapping_id,
                    'mappingVersion',m.version_no,'productId',m.product_id,'externalProductId',m.external_product_id,
                    'externalVariantId',m.external_variant_id,'snapshotId',s.commerce_product_snapshot_id,
                    'snapshotVersion',s.version_no,'verifiedPriceMinor',s.unit_price_minor_snapshot,'verifiedCurrency',s.currency_code));
            END IF;
        ELSIF item->>'decision' NOT IN ('CREATE','LINK') OR item->>'mappingId' IS NOT NULL THEN
            RAISE EXCEPTION 'Destination mapping changed or was removed' USING ERRCODE='40001';
        END IF;
        IF item->>'decision'='CREATE' THEN
            IF item->>'productId' IS NOT NULL OR item->>'productVersion' IS NOT NULL THEN
                RAISE EXCEPTION 'Create decision must not select a Memgine product' USING ERRCODE='22023';
            END IF;
            expected_created := expected_created+1;
        ELSE
            SELECT * INTO product_record FROM product WHERE organization_id=p_organization_id
              AND product_id=item->>'productId' AND NOT is_deleted AND status_id='entity-status-product-active'
              AND version_no::text=item->>'productVersion' FOR NO KEY UPDATE NOWAIT;
            IF NOT FOUND THEN RAISE EXCEPTION 'Reviewed Memgine product changed or is inactive' USING ERRCODE='40001'; END IF;
        END IF;
    END LOOP;
    lifecycle_result := commerce_apply_catalog_lifecycle(p_organization_id,p_catalog_id,p_store_id,p_action,
        lifecycle_review->'impact'->>'reviewToken',p_provider_verification,
        CASE WHEN p_action='LINK' THEN NULL ELSE decisions END,p_actor_user_id);
    action_id := (lifecycle_result->>'actionId')::uuid;
    -- LINK and RESTORE may have retained active rows absent from the current provider catalogue.
    -- Retire only the destination Store's missing identities, never W335-deleted rows.
    WITH retired AS (
        UPDATE commerce_product_mappings retiring SET is_active=false,catalog_retirement_action_id=action_id,
            updated_at=clock_timestamp(),updated_by=commerce_actor_organization_user(p_organization_id,p_actor_user_id),version_no=version_no+1
        WHERE retiring.organization_id=p_organization_id AND retiring.store_id=p_store_id
          AND retiring.integration_configuration_id=target.integration_configuration_id AND retiring.external_catalog_id=target.external_catalog_id
          AND retiring.is_active AND NOT retiring.is_deleted AND NOT EXISTS (
             SELECT 1 FROM jsonb_array_elements(p_rows) r WHERE r.value->>'externalProductId'=retiring.external_product_id
               AND (r.value->>'externalVariantId') IS NOT DISTINCT FROM retiring.external_variant_id)
        RETURNING retiring.commerce_product_mapping_id
    ) SELECT coalesce(array_agg(commerce_product_mapping_id),ARRAY[]::varchar[]) INTO extra_retired FROM retired;
    UPDATE commerce_product_snapshots SET is_active=false,catalog_retirement_action_id=action_id,
        updated_at=clock_timestamp(),updated_by=commerce_actor_organization_user(p_organization_id,p_actor_user_id),version_no=version_no+1
     WHERE organization_id=p_organization_id AND commerce_product_mapping_id=ANY(extra_retired) AND is_active AND NOT is_deleted;
    -- Read mapping versions after W339 has restored reviewed destination mappings.
    FOR item IN SELECT value FROM jsonb_array_elements(p_rows) LOOP
        n:=n+1;
        item_action := CASE item->>'decision' WHEN 'CREATE' THEN 'NEW' WHEN 'LINK' THEN 'MATCHED' ELSE 'UPDATE' END;
        SELECT * INTO m FROM commerce_product_mappings WHERE organization_id=p_organization_id
          AND store_id=p_store_id AND integration_configuration_id=target.integration_configuration_id
          AND external_catalog_id=target.external_catalog_id AND external_product_id=item->>'externalProductId'
          AND external_variant_id IS NOT DISTINCT FROM item->>'externalVariantId' AND NOT is_deleted;
        IF item->>'decision'='KEEP' AND (NOT FOUND OR NOT m.is_active OR m.catalog_retirement_action_id IS NOT NULL) THEN
            RAISE EXCEPTION 'Reviewed mapping did not restore' USING ERRCODE='40001';
        END IF;
        stage:=stage||jsonb_build_array(item || jsonb_build_object('rowNumber',n,'active',true,'eligibleForApply',true,
            'action',item_action,'canonicalProductId',item->>'productId','canonicalProductVersionNo',(item->>'productVersion')::integer,
            'mappingId',CASE WHEN item->>'decision'='KEEP' THEN m.commerce_product_mapping_id ELSE NULL END,
            'mappingVersionNo',CASE WHEN item->>'decision'='KEEP' THEN m.version_no ELSE NULL END,
            'categoryMetadataAvailable',true,'hasDependentBusinessRules',false,'reason','Explicitly reviewed catalogue lifecycle product'));
    END LOOP;
    preview_id:=commerce_create_catalog_sync_preview(p_organization_id,target.integration_configuration_id,
       p_catalog_id,p_store_id,target.external_catalog_id,stage,p_actor_user_id);
    sync_result:=commerce_apply_catalog_sync_preview_internal(p_organization_id,preview_id,'catalog-lifecycle-'||action_id::text,p_actor_user_id);
    IF (sync_result->>'mappedCount')::integer IS DISTINCT FROM n OR (sync_result->>'createdCount')::integer IS DISTINCT FROM expected_created THEN
        RAISE EXCEPTION 'Catalogue product synchronization did not match the approved decisions' USING ERRCODE='40001';
    END IF;
    -- The committed history contains both the old snapshot and the new approved prices.
    lifecycle_result:=lifecycle_result||jsonb_build_object('syncResult',sync_result,
        'retiredMappings',coalesce(lifecycle_result->'retiredMappings','[]'::jsonb)||to_jsonb(extra_retired));
    UPDATE commerce_catalog_lifecycle_history SET review=commerce_catalog_lifecycle_history.review||jsonb_build_object(
        'reviewedProviderProducts',p_rows,'affectedProducts',lifecycle_review->'affectedProducts'),outcome=lifecycle_result
      WHERE lifecycle_action_id=action_id;
    RETURN lifecycle_result;
END;
$function$;

REVOKE ALL ON FUNCTION "${schemaName}".commerce_preview_catalog_lifecycle_products(varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_apply_catalog_lifecycle_reviewed(varchar,varchar,varchar,varchar,text,jsonb,jsonb,varchar) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "${schemaName}".commerce_preview_catalog_lifecycle_products(varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_apply_catalog_lifecycle_reviewed(varchar,varchar,varchar,varchar,text,jsonb,jsonb,varchar) TO "${appRole}";
-- Force the application through the reviewed wrapper for provider changes.
REVOKE ALL ON FUNCTION "${schemaName}".commerce_apply_catalog_lifecycle(varchar,varchar,varchar,varchar,text,jsonb,jsonb,varchar) FROM "${appRole}",PUBLIC;
