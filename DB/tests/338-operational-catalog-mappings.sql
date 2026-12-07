-- Run against a fresh disposable PostgreSQL database. Set migration_file to a
-- local copy of the migration with schemaName=operational_catalog_test and appRole=current test role.
\set ON_ERROR_STOP on
BEGIN;
CREATE SCHEMA operational_catalog_test;
SET LOCAL search_path=operational_catalog_test,pg_catalog;
CREATE TABLE commerce_store_catalog_sources(organization_id varchar,store_id varchar,integration_configuration_id varchar);
CREATE TABLE integration_configurations(organization_id varchar,integration_configuration_id varchar,provider varchar,is_deleted boolean,integration_status_id varchar);
CREATE TABLE entity_status(entity_status_id varchar,status_id varchar,is_active boolean);
CREATE TABLE statuses(status_id varchar,status_code varchar);
CREATE TABLE commerce_provider_catalog_configurations(organization_id varchar,integration_configuration_id varchar,is_deleted boolean,connection_status varchar,provider_business_id varchar);
CREATE TABLE stores(store_id varchar,organization_id varchar,is_deleted boolean,store_status_id varchar);
CREATE TABLE poynt_store_catalog_configurations(organization_id varchar,store_id varchar,integration_configuration_id varchar,effective_catalog_id varchar,poynt_store_id varchar);
CREATE TABLE commerce_product_mappings(commerce_product_mapping_id varchar,organization_id varchar,store_id varchar,integration_configuration_id varchar,external_catalog_id varchar,is_active boolean,is_deleted boolean,product_id varchar);
CREATE TABLE product(product_id varchar,organization_id varchar,is_deleted boolean,status_id varchar);
CREATE TABLE product_catalog(organization_id varchar,integration_configuration_id varchar,external_catalog_id varchar,is_active boolean,is_deleted boolean);
CREATE TABLE poynt_terminal_bindings(pos_device_id varchar,organization_id varchar,store_id varchar,integration_configuration_id varchar,poynt_store_id varchar,poynt_business_id varchar,is_deleted boolean);
CREATE TABLE pos_devices(pos_device_id varchar,organization_id varchar,store_id varchar,is_deleted boolean,revoked_at timestamptz);
CREATE FUNCTION can_administer_organization(varchar,varchar) RETURNS boolean LANGUAGE sql AS $$ SELECT $1='organization' AND $2='admin' $$;
\i :migration_file

INSERT INTO commerce_store_catalog_sources VALUES ('organization','store','integration');
INSERT INTO integration_configurations VALUES ('organization','integration','POYNT',false,'active');
INSERT INTO entity_status VALUES ('active','active',true),('inactive','inactive',true);
INSERT INTO statuses VALUES ('active','ACTIVE'),('inactive','INACTIVE');
INSERT INTO commerce_provider_catalog_configurations VALUES ('organization','integration',false,'VERIFIED','business');
INSERT INTO stores VALUES ('store','organization',false,'active');
INSERT INTO poynt_store_catalog_configurations VALUES ('organization','store','integration','catalog','poynt-store');
INSERT INTO commerce_product_mappings VALUES ('mapping','organization','store','integration','catalog',true,false,'product');
INSERT INTO product VALUES ('product','organization',false,'entity-status-product-active');
INSERT INTO product_catalog VALUES ('organization','integration','catalog',true,false);
INSERT INTO poynt_terminal_bindings VALUES ('device','organization','store','integration','poynt-store','business',false);
INSERT INTO pos_devices VALUES ('device','organization','store',false,NULL);

DO $checks$
DECLARE
    scenario record;
    result varchar[];
BEGIN
    IF ARRAY(SELECT mapping_id FROM commerce_get_operational_catalog_mappings('organization','integration','admin')) <> ARRAY['mapping']::varchar[] THEN
        RAISE EXCEPTION 'Expected one eligible mapping';
    END IF;
    IF EXISTS (SELECT 1 FROM commerce_get_operational_catalog_mappings('organization','unrelated','admin')) THEN
        RAISE EXCEPTION 'Unrelated integration returned mappings';
    END IF;
    BEGIN
        PERFORM commerce_get_operational_catalog_mappings('organization','integration','unauthorized');
        RAISE EXCEPTION 'Unauthorized actor received results';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;

    FOR scenario IN SELECT * FROM (VALUES
        ('inactive integration', 'UPDATE integration_configurations SET integration_status_id=''inactive'''),
        ('deleted integration', 'UPDATE integration_configurations SET is_deleted=true'),
        ('provider unverified', 'UPDATE commerce_provider_catalog_configurations SET connection_status=''UNVERIFIED'''),
        ('inactive store', 'UPDATE stores SET store_status_id=''inactive'''),
        ('deleted store', 'UPDATE stores SET is_deleted=true'),
        ('inactive catalog', 'UPDATE product_catalog SET is_active=false'),
        ('deleted catalog', 'UPDATE product_catalog SET is_deleted=true'),
        ('unlinked catalog', 'DELETE FROM commerce_store_catalog_sources'),
        ('unselected integration', 'UPDATE commerce_store_catalog_sources SET integration_configuration_id=''other'''),
        ('catalog identity mismatch', 'UPDATE poynt_store_catalog_configurations SET effective_catalog_id=''other'''),
        ('released binding', 'UPDATE poynt_terminal_bindings SET is_deleted=true'),
        ('wrong provider store', 'UPDATE poynt_terminal_bindings SET poynt_store_id=''other'''),
        ('wrong provider business', 'UPDATE poynt_terminal_bindings SET poynt_business_id=''other'''),
        ('revoked device', 'UPDATE pos_devices SET revoked_at=now()'),
        ('deleted device', 'UPDATE pos_devices SET is_deleted=true'),
        ('inactive mapping', 'UPDATE commerce_product_mappings SET is_active=false'),
        ('deleted mapping', 'UPDATE commerce_product_mappings SET is_deleted=true'),
        ('wrong organization', 'UPDATE commerce_product_mappings SET organization_id=''other'''),
        ('inactive product', 'UPDATE product SET status_id=''inactive'''),
        ('deleted product', 'UPDATE product SET is_deleted=true')
    ) checks(label,mutation)
    LOOP
        BEGIN
            EXECUTE scenario.mutation;
            SELECT ARRAY(SELECT mapping_id FROM commerce_get_operational_catalog_mappings('organization','integration','admin')) INTO result;
            IF cardinality(result) <> 0 THEN
                RAISE EXCEPTION 'Unexpected mapping in scenario %', scenario.label;
            END IF;
            RAISE SQLSTATE 'P0004';
        EXCEPTION WHEN SQLSTATE 'P0004' THEN NULL;
        END;
    END LOOP;
END;
$checks$;
ROLLBACK;
