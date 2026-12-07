CREATE OR REPLACE FUNCTION "${schemaName}".commerce_get_operational_catalog_mappings(
    p_organization_id varchar,
    p_integration_id varchar,
    p_actor_user_id varchar
)
RETURNS TABLE(mapping_id varchar)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, "${schemaName}", pg_temp
AS $function$
BEGIN
    IF can_administer_organization(p_organization_id, p_actor_user_id) IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Organization administration is not permitted' USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    SELECT mapping.commerce_product_mapping_id
      FROM commerce_store_catalog_sources source
      JOIN integration_configurations integration
        ON integration.organization_id = source.organization_id
       AND integration.integration_configuration_id = source.integration_configuration_id
       AND upper(integration.provider) = 'POYNT' AND NOT integration.is_deleted
      JOIN entity_status integration_status ON integration_status.entity_status_id = integration.integration_status_id
       AND integration_status.is_active
      JOIN statuses integration_state ON integration_state.status_id = integration_status.status_id
       AND integration_state.status_code = 'ACTIVE'
      JOIN commerce_provider_catalog_configurations provider
        ON provider.organization_id = source.organization_id
       AND provider.integration_configuration_id = source.integration_configuration_id
       AND NOT provider.is_deleted AND provider.connection_status = 'VERIFIED'
      JOIN stores store_record ON store_record.store_id = source.store_id
       AND store_record.organization_id = source.organization_id AND NOT store_record.is_deleted
      JOIN entity_status store_status ON store_status.entity_status_id = store_record.store_status_id
       AND store_status.is_active
      JOIN statuses store_state ON store_state.status_id = store_status.status_id AND store_state.status_code = 'ACTIVE'
      JOIN poynt_store_catalog_configurations configuration
        ON configuration.organization_id = source.organization_id AND configuration.store_id = source.store_id
       AND configuration.integration_configuration_id = source.integration_configuration_id
      JOIN commerce_product_mappings mapping
        ON mapping.organization_id = source.organization_id AND mapping.store_id = source.store_id
       AND mapping.integration_configuration_id = source.integration_configuration_id
       AND mapping.external_catalog_id = configuration.effective_catalog_id AND mapping.is_active AND NOT mapping.is_deleted
      JOIN product product_record ON product_record.product_id = mapping.product_id
       AND product_record.organization_id = source.organization_id AND NOT product_record.is_deleted
       AND product_record.status_id = 'entity-status-product-active'
     WHERE source.organization_id = p_organization_id AND source.integration_configuration_id = p_integration_id
       AND EXISTS (
           SELECT 1 FROM product_catalog catalog
            WHERE catalog.organization_id = source.organization_id
              AND catalog.integration_configuration_id = source.integration_configuration_id
              AND catalog.external_catalog_id = configuration.effective_catalog_id
              AND catalog.is_active AND NOT catalog.is_deleted
       )
       AND EXISTS (
           SELECT 1 FROM poynt_terminal_bindings binding
           JOIN pos_devices device ON device.pos_device_id = binding.pos_device_id
            AND device.organization_id = source.organization_id AND device.store_id = source.store_id
            AND NOT device.is_deleted AND device.revoked_at IS NULL
           WHERE binding.organization_id = source.organization_id AND binding.store_id = source.store_id
             AND binding.integration_configuration_id = source.integration_configuration_id
             AND binding.poynt_store_id = configuration.poynt_store_id
             AND binding.poynt_business_id = provider.provider_business_id
             AND NOT binding.is_deleted
       );
END;
$function$;

REVOKE ALL ON FUNCTION "${schemaName}".commerce_get_operational_catalog_mappings(varchar,varchar,varchar) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "${schemaName}".commerce_get_operational_catalog_mappings(varchar,varchar,varchar) TO "${appRole}";
