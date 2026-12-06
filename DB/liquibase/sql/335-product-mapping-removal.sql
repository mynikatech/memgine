-- W335: missing POS mapping removal and descriptive synchronization helper name.
-- Forward-only migration; no changes to transaction writers, tables or indexes.
CREATE OR REPLACE FUNCTION "${schemaName}".deactivate_commerce_product_mapping(
    p_organization_id varchar, p_commerce_product_mapping_id varchar, p_actor_user_id varchar
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,"${schemaName}"
AS $function$
DECLARE
    v_actor varchar(64);
    v_mapping commerce_product_mappings%ROWTYPE;
    v_version integer;
    v_previews varchar[];
    v_removed_at timestamptz;
BEGIN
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


-- Rename the already deployed shared helper; PostgreSQL preserves its body,
-- ownership and grants. Do not create another versioned runtime function.
ALTER FUNCTION "${schemaName}".commerce_apply_catalog_sync_preview_internal_333(varchar,varchar,varchar,varchar)
  RENAME TO commerce_apply_catalog_sync_preview_internal;
REVOKE ALL ON FUNCTION "${schemaName}".commerce_apply_catalog_sync_preview_internal(varchar,varchar,varchar,varchar) FROM PUBLIC, "${appRole}";

-- W333 public wrappers: same logic and signatures, descriptive helper reference only.
CREATE OR REPLACE FUNCTION "${schemaName}".commerce_apply_catalog_sync_preview(
 p_organization_id varchar,p_preview_id varchar,p_idempotency_key varchar,p_actor_user_id varchar
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,"${schemaName}" AS $f$
DECLARE v_preview commerce_catalog_sync_previews%ROWTYPE;
BEGIN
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
END;$f$;
REVOKE ALL ON FUNCTION "${schemaName}".commerce_apply_catalog_sync_preview(varchar,varchar,varchar,varchar) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "${schemaName}".commerce_apply_catalog_sync_preview(varchar,varchar,varchar,varchar) TO "${appRole}";

CREATE OR REPLACE FUNCTION "${schemaName}".commerce_reviewed_partial_apply_catalog_sync_preview(
    p_organization_id varchar, p_preview_id varchar, p_idempotency_key varchar,
    p_row_numbers jsonb, p_create_rows jsonb, p_actor_user_id varchar
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,"${schemaName}"
AS $function$
DECLARE
    v_preview commerce_catalog_sync_previews%ROWTYPE;
    v_count integer;
    v_result jsonb;
    v_prior jsonb;
    v_new_count integer;
BEGIN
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
REVOKE ALL ON FUNCTION "${schemaName}".commerce_reviewed_partial_apply_catalog_sync_preview(varchar,varchar,varchar,jsonb,jsonb,varchar) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "${schemaName}".commerce_reviewed_partial_apply_catalog_sync_preview(varchar,varchar,varchar,jsonb,jsonb,varchar) TO "${appRole}";

-- W334's read-only dashboard, plus retained soft-deletion history.
CREATE OR REPLACE FUNCTION "${schemaName}".commerce_product_details_read(
    p_org varchar, p_product varchar, p_actor varchar
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, "${schemaName}", pg_temp
AS $fn$
DECLARE result jsonb;
BEGIN
    IF NOT coalesce(can_administer_organization(p_org, p_actor), false) THEN
        RAISE EXCEPTION 'Organization administration is not permitted' USING ERRCODE='42501';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM product WHERE organization_id=p_org AND product_id=p_product AND NOT is_deleted) THEN
        RAISE EXCEPTION 'Product not found' USING ERRCODE='P0002';
    END IF;
    WITH benefit_ids AS (
        SELECT b.benefit_id FROM benefits b WHERE b.organization_id=p_org AND NOT b.is_deleted
          AND (b.product_id=p_product OR EXISTS (SELECT 1 FROM benefit_product bp WHERE bp.organization_id=p_org AND bp.benefit_id=b.benefit_id AND bp.product_id=p_product AND bp.is_active AND NOT bp.is_deleted))
    ), order_rows AS (
        SELECT DISTINCT f.fulfillment_id, f.fulfillment_number, f.created_at, fs.status_code
        FROM fulfillments f JOIN fulfillment_items i ON i.fulfillment_id=f.fulfillment_id
        JOIN statuses st ON st.status_id=f.fulfillment_type_status_id AND st.status_code='ORDER'
        JOIN statuses fs ON fs.status_id=f.fulfillment_status_id
        WHERE f.organization_id=p_org AND i.product_id=p_product
    ), redemption_rows AS (
        SELECT DISTINCT r.redemption_transaction_id, r.redemption_transaction_number, r.created_at, r.status
        FROM redemption_transaction r JOIN redemption_transaction_item i USING (redemption_transaction_id)
        WHERE r.organization_id=p_org AND i.selected_product_id=p_product AND r.status='SUCCESS'
    ), transaction_rows AS (
        -- Do not infer historical product identity from a mapping that can be relinked later.
        SELECT DISTINCT t.commerce_transaction_id, t.created_at, t.status
        FROM commerce_transactions t WHERE t.organization_id=p_org AND NOT t.is_deleted AND (
          EXISTS (SELECT 1 FROM commerce_transaction_lines l WHERE l.commerce_transaction_id=t.commerce_transaction_id AND NOT l.is_deleted AND l.metadata_json->>'canonicalProductId'=p_product)
          OR EXISTS (SELECT 1 FROM fulfillments f JOIN fulfillment_items i ON i.fulfillment_id=f.fulfillment_id WHERE f.organization_id=p_org AND f.commerce_transaction_id=t.commerce_transaction_id AND i.product_id=p_product)
          OR EXISTS (SELECT 1 FROM commerce_transaction_redemptions tr JOIN redemption_transaction r ON r.redemption_transaction_id=tr.redemption_transaction_id JOIN redemption_transaction_item i ON i.redemption_transaction_id=r.redemption_transaction_id WHERE tr.commerce_transaction_id=t.commerce_transaction_id AND NOT tr.is_deleted AND r.organization_id=p_org AND i.selected_product_id=p_product)
        )
    ), records AS (
        SELECT 'Benefits'::text AS kind, b.benefit_id::text AS id, b.benefit_name::text AS label, NULL::text AS detail
        FROM benefits b JOIN benefit_ids bi USING(benefit_id) WHERE b.organization_id=p_org
        UNION ALL
        SELECT 'Offers', o.offer_id::text, o.offer_name::text, NULL::text
        FROM offer o WHERE o.organization_id=p_org AND NOT o.is_deleted AND EXISTS (SELECT 1 FROM offer_product op WHERE op.organization_id=p_org AND op.offer_id=o.offer_id AND op.product_id=p_product AND op.is_active AND NOT op.is_deleted)
        UNION ALL
        SELECT 'Memberships', m.membership_product_id::text, m.membership_product_name::text, NULL::text
        FROM membership_products m WHERE m.organization_id=p_org AND NOT m.is_deleted AND EXISTS (SELECT 1 FROM get_organization_membership_benefit_ids(p_org,m.membership_product_id) b JOIN benefit_ids bi ON bi.benefit_id=b."benefitId")
        UNION ALL
        SELECT 'Orders', fulfillment_id::text, fulfillment_number::text || ' · ' || replace(initcap(status_code),'_',' '), to_char(created_at,'YYYY-MM-DD HH24:MI') || ' UTC' FROM order_rows
        UNION ALL
        SELECT 'Redemptions', redemption_transaction_id::text, redemption_transaction_number::text, to_char(created_at,'YYYY-MM-DD HH24:MI') FROM redemption_rows
        UNION ALL
        SELECT 'Transactions', commerce_transaction_id::text, 'Transaction · '||replace(initcap(status),'_',' '), to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI')||' UTC' FROM transaction_rows
    ), numbered AS (
        SELECT *, row_number() OVER (PARTITION BY kind ORDER BY detail DESC NULLS LAST,label,id) AS rn FROM records
    ), usage AS (
        SELECT k.kind, count(n.id) AS total, coalesce(jsonb_agg(jsonb_build_object('id',n.id,'label',n.label,'detail',n.detail) ORDER BY n.rn) FILTER (WHERE n.rn<=100),'[]'::jsonb) AS items
        FROM (VALUES ('Benefits'),('Offers'),('Memberships'),('Orders'),('Redemptions'),('Transactions')) k(kind)
        LEFT JOIN numbered n ON n.kind=k.kind GROUP BY k.kind
    ), audit AS (
        SELECT a.relink_audit_id, a.store_id, a.created_at, a.old_product_id, a.new_product_id,
               coalesce(op.product_name,'Previous product') AS old_name, coalesce(np.product_name,'New product') AS new_name
        FROM commerce_product_mapping_relink_audit a
        LEFT JOIN product op ON op.product_id=a.old_product_id AND op.organization_id=p_org
        LEFT JOIN product np ON np.product_id=a.new_product_id AND np.organization_id=p_org
        WHERE a.organization_id=p_org AND (a.old_product_id=p_product OR a.new_product_id=p_product)
    ), history_events AS (
        SELECT a.relink_audit_id::text AS id, 'RELINK'::text AS kind, a.store_id::text AS store_id, a.created_at AS sort_at,
               to_char(a.created_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI')||' UTC' AS at, a.old_name::text AS old_name, a.new_name::text AS new_name FROM audit a
        UNION ALL
        SELECT 'created:'||p.product_id, 'CREATED', NULL::text, p.created_at AT TIME ZONE 'UTC',
               to_char(p.created_at,'YYYY-MM-DD HH24:MI'), NULL::text, p.product_name::text
        FROM product p WHERE p.organization_id=p_org AND p.product_id=p_product AND NOT p.is_deleted
        UNION ALL
        SELECT 'removed:'||m.commerce_product_mapping_id, 'REMOVED', m.store_id::text, m.updated_at,
               to_char(m.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI')||' UTC', NULL::text, p.product_name::text
        FROM commerce_product_mappings m JOIN product p ON p.product_id=m.product_id AND p.organization_id=m.organization_id
        WHERE m.organization_id=p_org AND m.product_id=p_product AND m.is_deleted AND NOT m.is_active
    ), related AS (
        -- UNION deduplicates counterpart IDs even if the same mapping was reversed.
        SELECT old_product_id AS id FROM audit WHERE new_product_id=p_product
        UNION
        SELECT new_product_id AS id FROM audit WHERE old_product_id=p_product
    ), related_products AS (
        SELECT p.product_id, p.product_name, p.sku, c.catalog_name, p.status_id
        FROM related r JOIN product p ON p.product_id=r.id AND p.organization_id=p_org AND NOT p.is_deleted
        LEFT JOIN product_catalog c ON c.product_catalog_id=p.product_catalog_id AND c.organization_id=p_org AND NOT c.is_deleted
        WHERE p.product_id<>p_product
    )
    SELECT jsonb_build_object(
        'usage', (SELECT jsonb_object_agg(kind,jsonb_build_object('count',total,'items',items)) FROM usage),
        'historyCount', (SELECT count(*) FROM history_events),
        'history', coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.id,'kind',a.kind,'storeId',a.store_id,'at',a.at,'oldName',a.old_name,'newName',a.new_name) ORDER BY a.sort_at DESC,a.id DESC) FROM (SELECT * FROM history_events ORDER BY sort_at DESC,id DESC LIMIT 100) a),'[]'::jsonb),
        'previousCount', (SELECT count(*) FROM related_products),
        'previous', coalesce((SELECT jsonb_agg(jsonb_build_object('id',p.product_id,'name',p.product_name,'sku',p.sku,'catalog',p.catalog_name,'active',p.status_id='entity-status-product-active') ORDER BY p.product_name,p.product_id) FROM (SELECT * FROM related_products ORDER BY product_name,product_id LIMIT 100) p),'[]'::jsonb)
    ) INTO result;
    RETURN result;
END;
$fn$;
