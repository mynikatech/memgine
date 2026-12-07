-- W341: Catalog lifecycle permissions only (after W338, W339 and W340).
-- Preserve original PROD application EXECUTE permissions for existing signatures.
-- No function bodies, schema definitions or business data are changed.
-- The YAML precondition checks equivalent base-table access and no base-table RLS.

-- Confirmed missing SELECT: get_advertised_savings is SECURITY INVOKER.
GRANT SELECT ON "${schemaName}".commerce_active_store_catalog_sources TO "${appRole}";

-- Existing internal function and audit table permissions are left unchanged.

-- Existing altered tables retain their original ACLs. New columns inherit
-- table-level privileges. Indexes and constraints do not have separate ACLs.
-- Do not grant additional rights on commerce_product_mappings,
-- commerce_product_snapshots or commerce_store_catalog_sources.

-- Application-facing signatures: original PROD grants plus W338/W339/W340 APIs.
REVOKE ALL ON FUNCTION
    "${schemaName}".commerce_preview_catalog_lifecycle(varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_get_catalog_lifecycle_history(varchar,varchar,timestamptz,uuid,integer,varchar),
    "${schemaName}".commerce_get_operational_catalog_mappings(varchar,varchar,varchar),
    "${schemaName}".commerce_save_store_catalog_source(varchar,varchar,varchar,integer,varchar),
    "${schemaName}".save_organization_product_catalog(varchar,varchar,varchar,varchar,varchar,varchar,boolean,integer,varchar),
    "${schemaName}".accept_customer_fulfillment(varchar,varchar,varchar,varchar,varchar,varchar,varchar[],varchar[],jsonb,jsonb,timestamptz,timestamptz,varchar),
    "${schemaName}".commerce_prepare_counter_redemption_transaction(varchar,varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_apply_catalog_sync_preview(varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_bulk_resolve_catalog_sync_preview_rows(varchar,varchar,jsonb,varchar),
    "${schemaName}".commerce_create_catalog_sync_preview(varchar,varchar,varchar,varchar,varchar,jsonb,varchar),
    "${schemaName}".commerce_resolve_catalog_sync_preview_row(varchar,varchar,integer,varchar,integer,varchar),
    "${schemaName}".commerce_reviewed_partial_apply_catalog_sync_preview(varchar,varchar,varchar,jsonb,jsonb,varchar),
    "${schemaName}".deactivate_commerce_product_mapping(varchar,varchar,varchar),
    "${schemaName}".organization_save_poynt_terminal_binding(varchar,varchar,varchar,varchar,varchar,varchar,varchar,boolean,varchar,boolean),
    "${schemaName}".commerce_confirm_bulk_product_relink(varchar,varchar,varchar,varchar,varchar,jsonb,varchar,varchar,varchar),
    "${schemaName}".commerce_confirm_manual_product_relink(varchar,varchar,varchar,integer,integer,varchar,varchar),
    "${schemaName}".commit_organization_product_import(varchar,varchar,varchar,jsonb,varchar),
    "${schemaName}".save_commerce_product_mapping(varchar,varchar,varchar,varchar,varchar,varchar,boolean,varchar),
    "${schemaName}".save_commerce_product_mapping(varchar,varchar,varchar,varchar,varchar,varchar,varchar,varchar,boolean,varchar),
    "${schemaName}".save_commerce_product_snapshot(varchar,varchar,varchar,varchar,varchar,varchar,varchar,varchar,varchar,varchar,varchar,bigint,boolean,timestamptz,varchar),
    "${schemaName}".save_organization_product(varchar,varchar,varchar,varchar,varchar,varchar,varchar,varchar,varchar,varchar,bigint,varchar,boolean,varchar,integer,varchar),
    "${schemaName}".select_counter_redemption_item_product_mapping(varchar,varchar,varchar,varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_add_external_product_line(varchar,varchar,integer,varchar,varchar),
    "${schemaName}".organization_save_poynt_store_terminal_assignment(varchar,varchar,varchar,varchar,varchar,varchar,varchar,varchar,varchar,jsonb),
    "${schemaName}".organization_deactivate_poynt_terminal_binding(varchar,varchar,varchar,varchar),
    "${schemaName}".platform_deactivate_poynt_terminal_binding(varchar,varchar,varchar),
    "${schemaName}".commerce_begin_remote_terminal_payment(varchar,varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_begin_counter_remote_terminal_payment(varchar,varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_begin_counter_redemption_remote_terminal_payment(varchar,varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_get_store_catalog_source(varchar,varchar,varchar),
    "${schemaName}".commerce_get_store_eligible_poynt_mappings(varchar,varchar,varchar),
    "${schemaName}".commerce_preview_manual_product_relink(varchar,varchar,varchar,varchar),
    "${schemaName}".get_advertised_savings(varchar,varchar),
    "${schemaName}".get_fulfillment_workflow_rules(varchar,varchar,varchar,varchar),
    "${schemaName}".redemption_product_choices(varchar,varchar,varchar,varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_preview_catalog_lifecycle_products(varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_apply_catalog_lifecycle_reviewed(varchar,varchar,varchar,varchar,text,jsonb,jsonb,varchar)
FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
    "${schemaName}".commerce_preview_catalog_lifecycle(varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_get_catalog_lifecycle_history(varchar,varchar,timestamptz,uuid,integer,varchar),
    "${schemaName}".commerce_get_operational_catalog_mappings(varchar,varchar,varchar),
    "${schemaName}".commerce_save_store_catalog_source(varchar,varchar,varchar,integer,varchar),
    "${schemaName}".save_organization_product_catalog(varchar,varchar,varchar,varchar,varchar,varchar,boolean,integer,varchar),
    "${schemaName}".accept_customer_fulfillment(varchar,varchar,varchar,varchar,varchar,varchar,varchar[],varchar[],jsonb,jsonb,timestamptz,timestamptz,varchar),
    "${schemaName}".commerce_prepare_counter_redemption_transaction(varchar,varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_apply_catalog_sync_preview(varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_bulk_resolve_catalog_sync_preview_rows(varchar,varchar,jsonb,varchar),
    "${schemaName}".commerce_create_catalog_sync_preview(varchar,varchar,varchar,varchar,varchar,jsonb,varchar),
    "${schemaName}".commerce_resolve_catalog_sync_preview_row(varchar,varchar,integer,varchar,integer,varchar),
    "${schemaName}".commerce_reviewed_partial_apply_catalog_sync_preview(varchar,varchar,varchar,jsonb,jsonb,varchar),
    "${schemaName}".deactivate_commerce_product_mapping(varchar,varchar,varchar),
    "${schemaName}".organization_save_poynt_terminal_binding(varchar,varchar,varchar,varchar,varchar,varchar,varchar,boolean,varchar,boolean),
    "${schemaName}".commerce_confirm_bulk_product_relink(varchar,varchar,varchar,varchar,varchar,jsonb,varchar,varchar,varchar),
    "${schemaName}".commerce_confirm_manual_product_relink(varchar,varchar,varchar,integer,integer,varchar,varchar),
    "${schemaName}".commit_organization_product_import(varchar,varchar,varchar,jsonb,varchar),
    "${schemaName}".save_commerce_product_mapping(varchar,varchar,varchar,varchar,varchar,varchar,boolean,varchar),
    "${schemaName}".save_commerce_product_mapping(varchar,varchar,varchar,varchar,varchar,varchar,varchar,varchar,boolean,varchar),
    "${schemaName}".save_commerce_product_snapshot(varchar,varchar,varchar,varchar,varchar,varchar,varchar,varchar,varchar,varchar,varchar,bigint,boolean,timestamptz,varchar),
    "${schemaName}".save_organization_product(varchar,varchar,varchar,varchar,varchar,varchar,varchar,varchar,varchar,varchar,bigint,varchar,boolean,varchar,integer,varchar),
    "${schemaName}".select_counter_redemption_item_product_mapping(varchar,varchar,varchar,varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_add_external_product_line(varchar,varchar,integer,varchar,varchar),
    "${schemaName}".organization_save_poynt_store_terminal_assignment(varchar,varchar,varchar,varchar,varchar,varchar,varchar,varchar,varchar,jsonb),
    "${schemaName}".organization_deactivate_poynt_terminal_binding(varchar,varchar,varchar,varchar),
    "${schemaName}".platform_deactivate_poynt_terminal_binding(varchar,varchar,varchar),
    "${schemaName}".commerce_begin_remote_terminal_payment(varchar,varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_begin_counter_remote_terminal_payment(varchar,varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_begin_counter_redemption_remote_terminal_payment(varchar,varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_get_store_catalog_source(varchar,varchar,varchar),
    "${schemaName}".commerce_get_store_eligible_poynt_mappings(varchar,varchar,varchar),
    "${schemaName}".commerce_preview_manual_product_relink(varchar,varchar,varchar,varchar),
    "${schemaName}".get_advertised_savings(varchar,varchar),
    "${schemaName}".get_fulfillment_workflow_rules(varchar,varchar,varchar,varchar),
    "${schemaName}".redemption_product_choices(varchar,varchar,varchar,varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_preview_catalog_lifecycle_products(varchar,varchar,varchar,varchar),
    "${schemaName}".commerce_apply_catalog_lifecycle_reviewed(varchar,varchar,varchar,varchar,text,jsonb,jsonb,varchar)
TO "${appRole}";
