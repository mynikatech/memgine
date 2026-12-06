-- Forward-only read-function replacement; no data changes.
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
               a.integration_configuration_id, a.external_catalog_id,
               coalesce(op.product_name,'Previous product') AS old_name, coalesce(np.product_name,'New product') AS new_name
        FROM commerce_product_mapping_relink_audit a
        LEFT JOIN product op ON op.product_id=a.old_product_id AND op.organization_id=p_org
        LEFT JOIN product np ON np.product_id=a.new_product_id AND np.organization_id=p_org
        WHERE a.organization_id=p_org AND (a.old_product_id=p_product OR a.new_product_id=p_product)
    ), mapping_origins AS (
        -- Find the original product using the earliest audit for this mapping,
        -- including audits not involving the requested product.
        SELECT m.*, coalesce(first_relink.old_product_id,m.product_id) AS original_product_id
        FROM commerce_product_mappings m
        LEFT JOIN LATERAL (
            SELECT a.old_product_id
            FROM commerce_product_mapping_relink_audit a
            WHERE a.organization_id=m.organization_id
              AND a.commerce_product_mapping_id=m.commerce_product_mapping_id
            ORDER BY a.old_mapping_version_no,a.created_at,a.relink_audit_id
            LIMIT 1
        ) first_relink ON true
        WHERE m.organization_id=p_org AND (
            m.product_id=p_product OR EXISTS (
                SELECT 1 FROM commerce_product_mapping_relink_audit a
                WHERE a.organization_id=m.organization_id
                  AND a.commerce_product_mapping_id=m.commerce_product_mapping_id
                  AND a.old_product_id=p_product
            )
        )
    ), history_events AS (
        SELECT a.relink_audit_id::text AS id, 'RELINK'::text AS kind,
               a.store_id::text AS store_id, a.created_at AS sort_at,
               a.old_name::text AS old_name, a.new_name::text AS new_name,
               a.integration_configuration_id, a.external_catalog_id,
               2 AS event_order
        FROM audit a
        UNION ALL
        SELECT 'created:'||p.product_id, 'CREATED', NULL::text,
               p.created_at AT TIME ZONE 'UTC', NULL::text, p.product_name::text,
               NULL::varchar, NULL::varchar, 0
        FROM product p WHERE p.organization_id=p_org AND p.product_id=p_product AND NOT p.is_deleted
        UNION ALL
        SELECT 'linked:'||m.commerce_product_mapping_id, 'LINKED', m.store_id::text,
               m.created_at, NULL::text, p.product_name::text,
               m.integration_configuration_id, m.external_catalog_id, 1
        FROM mapping_origins m JOIN product p ON p.product_id=m.original_product_id AND p.organization_id=m.organization_id
        WHERE m.original_product_id=p_product
        UNION ALL
        SELECT 'removed:'||m.commerce_product_mapping_id, 'REMOVED', m.store_id::text,
               m.updated_at, NULL::text, p.product_name::text,
               m.integration_configuration_id, m.external_catalog_id, 3
        FROM commerce_product_mappings m JOIN product p ON p.product_id=m.product_id AND p.organization_id=m.organization_id
        WHERE m.organization_id=p_org AND m.product_id=p_product AND m.is_deleted AND NOT m.is_active
    ), history_named AS (
        SELECT h.*, to_char(h.sort_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI')||' UTC' AS at,
               c.catalog_name
        FROM history_events h
        LEFT JOIN LATERAL (
            -- A name is resolved only when the catalog identity is unambiguous.
            SELECT CASE WHEN count(DISTINCT pc.catalog_name)=1 THEN min(pc.catalog_name) END AS catalog_name
            FROM product_catalog pc
            WHERE pc.organization_id=p_org
              AND pc.integration_configuration_id=h.integration_configuration_id
              AND pc.external_catalog_id=h.external_catalog_id
        ) c ON true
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
        'history', coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.id,'kind',a.kind,'storeId',a.store_id,'at',a.at,'oldName',a.old_name,'newName',a.new_name,'catalogName',a.catalog_name) ORDER BY a.sort_at DESC,a.event_order DESC,a.id DESC) FROM (SELECT * FROM history_named ORDER BY sort_at DESC,event_order DESC,id DESC LIMIT 100) a),'[]'::jsonb),
        'previousCount', (SELECT count(*) FROM related_products),
        'previous', coalesce((SELECT jsonb_agg(jsonb_build_object('id',p.product_id,'name',p.product_name,'sku',p.sku,'catalog',p.catalog_name,'active',p.status_id='entity-status-product-active') ORDER BY p.product_name,p.product_id) FROM (SELECT * FROM related_products ORDER BY product_name,product_id LIMIT 100) p),'[]'::jsonb)
    ) INTO result;
    RETURN result;
END;
$fn$;
