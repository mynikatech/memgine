-- Run on disposable PostgreSQL after applying the local changelog through W339.
-- For the two-session test, hold ROW SHARE on commerce_catalog_sync_previews
-- in another session and pass -v w339_check_busy=1 in this session.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path=memginedev,pg_catalog;

INSERT INTO "user"(user_id,user_code,first_name,primary_phone,created_by,updated_by)
VALUES ('w339-user','W339USER','Lifecycle','+14165550139','w339-user','w339-user');
INSERT INTO organization(organization_id,organization_code,organization_name,organization_type_id,organization_status_id,
    primary_email,primary_phone,created_at,created_by,updated_at,updated_by,is_deleted,version_no)
VALUES ('w339-org','W339ORG','Lifecycle Fixture','organization-type-coffee','entity-status-org-active',
    'w339@example.test','+14165550139',now(),'w339-user',now(),'w339-user',false,1);
INSERT INTO organization_user(organization_user_id,organization_id,user_id,organization_user_type_id,
    organization_user_status_id,created_by,updated_by)
VALUES ('w339-actor','w339-org','w339-user','organization-user-type-owner','entity-status-org-user-active','w339-user','w339-user');
SELECT rbac_ensure_organization_base_role('w339-actor','role-owner','w339-user');
INSERT INTO stores(store_id,organization_id,store_code,store_name,store_type_id,address_line1,city,state,postal_code,
    country,timezone,store_status_id,created_by,updated_by)
SELECT 'w339-store-'||store_number,'w339-org','W339STORE'||store_number,'Test Store '||store_number,
    'store-type-branch','1 Test Street','Test City','ON','M5V 1A1','CA','America/Toronto','entity-status-store-active',
    'w339-user','w339-user'
FROM generate_series(1,2) store_number;
INSERT INTO integration_configurations(integration_configuration_id,organization_id,integration_name,integration_type_id,
    integration_status_id,provider,created_by,updated_by)
VALUES ('w339-integration','w339-org','Test POS','integration-type-pos','entity-status-integrate-config-active',
    'POYNT','w339-actor','w339-actor');
INSERT INTO commerce_provider_catalog_configurations(integration_configuration_id,organization_id,application_id,
    provider_business_id,credential_secret_reference,merchant_currency_code,connection_status,created_by,updated_by)
VALUES ('w339-integration','w339-org','w339-app','w339-provider-business','fixture-only','CAD','VERIFIED','w339-actor','w339-actor');
INSERT INTO pos_devices(pos_device_id,organization_id,store_id,device_name,device_token_hash,created_by,updated_by)
SELECT 'w339-device-'||store_number,'w339-org','w339-store-'||store_number,'Test Terminal '||store_number,
    repeat(store_number::text,64),'w339-user','w339-user' FROM generate_series(1,2) store_number;
INSERT INTO poynt_terminal_bindings(poynt_terminal_binding_id,pos_device_id,organization_id,store_id,
    poynt_business_id,poynt_store_id,poynt_terminal_id,integration_configuration_id,created_by)
SELECT 'w339-binding-'||store_number,'w339-device-'||store_number,'w339-org','w339-store-'||store_number,
    'w339-provider-business','w339-provider-store-'||store_number,'w339-terminal-'||store_number,'w339-integration','w339-actor'
FROM generate_series(1,2) store_number;
INSERT INTO product_catalog(product_catalog_id,organization_id,integration_configuration_id,external_catalog_id,
    catalog_name,created_by,updated_by)
VALUES ('w339-original','w339-org','w339-integration','original','Original','w339-actor','w339-actor'),
       ('w339-destination','w339-org','w339-integration','destination','Destination','w339-actor','w339-actor');
INSERT INTO product(product_id,organization_id,product_catalog_id,product_code,product_name,status_id,created_by,updated_by)
VALUES ('w339-product','w339-org','w339-original','W339PRODUCT','Test Product','entity-status-product-active','w339-user','w339-user');
INSERT INTO commerce_product_mappings(commerce_product_mapping_id,organization_id,integration_configuration_id,store_id,
    external_catalog_id,external_product_id,product_id,is_active,is_deleted,created_by,updated_by)
VALUES ('w339-original-1','w339-org','w339-integration','w339-store-1','original','remote-original','w339-product',true,false,'w339-actor','w339-actor'),
       ('w339-original-2','w339-org','w339-integration','w339-store-2','original','remote-original','w339-product',true,false,'w339-actor','w339-actor'),
       ('w339-destination-1','w339-org','w339-integration','w339-store-1','destination','remote-destination','w339-product',true,false,'w339-actor','w339-actor'),
       ('w339-explicitly-removed','w339-org','w339-integration','w339-store-1','original','remote-removed','w339-product',false,true,'w339-actor','w339-actor');
INSERT INTO commerce_product_snapshots(commerce_product_snapshot_id,organization_id,integration_configuration_id,store_id,
    external_catalog_id,external_product_id,product_name,currency_code,unit_price_minor_snapshot,
    commerce_product_mapping_id,created_by,updated_by)
SELECT commerce_product_mapping_id||'-price',organization_id,integration_configuration_id,store_id,external_catalog_id,
    external_product_id,'Test Product','CAD',273,commerce_product_mapping_id,'w339-actor','w339-actor'
FROM commerce_product_mappings WHERE organization_id='w339-org' AND NOT is_deleted;
INSERT INTO commerce_catalog_sync_previews(catalog_sync_preview_id,organization_id,integration_configuration_id,
    product_catalog_id,store_id,external_catalog_id,expires_at,created_by)
VALUES ('w339-stale','w339-org','w339-integration','w339-original','w339-store-1','original',now()+interval '1 hour','w339-actor'),
       ('w339-other-store','w339-org','w339-integration','w339-original','w339-store-2','original',now()+interval '1 hour','w339-actor');

CREATE FUNCTION pg_temp.w339_evidence(store_number integer,catalog_id text) RETURNS jsonb LANGUAGE sql AS $test$
    SELECT jsonb_build_object('poyntBusinessId','w339-provider-business','poyntStoreId','w339-provider-store-'||store_number,
        'catalogId',catalog_id,'terminals',jsonb_build_array(jsonb_build_object(
            'bindingId','w339-binding-'||store_number,'posDeviceId','w339-device-'||store_number,
            'terminalId','w339-terminal-'||store_number,'poyntBusinessId','w339-provider-business',
            'poyntStoreId','w339-provider-store-'||store_number,'catalogId',catalog_id,'active',true)));
$test$;
CREATE FUNCTION pg_temp.w339_token(catalog_id varchar,store_id varchar) RETURNS text LANGUAGE sql AS $test$
    SELECT commerce_preview_catalog_lifecycle('w339-org',catalog_id,store_id,'w339-user')->>'reviewToken';
$test$;
CREATE FUNCTION pg_temp.w339_review(mapping_id varchar) RETURNS jsonb LANGUAGE sql AS $test$
    SELECT jsonb_build_array(jsonb_build_object('mappingId',mapping.commerce_product_mapping_id,
        'mappingVersion',mapping.version_no,'productId',mapping.product_id,'externalProductId',mapping.external_product_id,
        'externalVariantId',mapping.external_variant_id,'snapshotId',snapshot.commerce_product_snapshot_id,
        'snapshotVersion',snapshot.version_no,'verifiedPriceMinor',snapshot.unit_price_minor_snapshot,
        'verifiedCurrency',snapshot.currency_code))
    FROM commerce_product_mappings mapping JOIN commerce_product_snapshots snapshot USING (commerce_product_mapping_id)
    WHERE mapping.commerce_product_mapping_id=mapping_id;
$test$;

\if :{?w339_check_busy}
DO $test$
BEGIN
    BEGIN
        PERFORM commerce_apply_catalog_lifecycle('w339-org','w339-original','w339-store-1','LINK',
            pg_temp.w339_token('w339-original','w339-store-1'),pg_temp.w339_evidence(1,'original'),NULL,'w339-user');
        RAISE EXCEPTION 'Lifecycle operation did not fail fast behind a concurrent synchronization lock';
    EXCEPTION WHEN lock_not_available THEN NULL;
    END;
    IF EXISTS (SELECT 1 FROM commerce_catalog_lifecycle_history WHERE organization_id='w339-org')
       OR EXISTS (SELECT 1 FROM commerce_store_catalog_sources WHERE organization_id='w339-org') THEN
        RAISE EXCEPTION 'Concurrent conflict left lifecycle changes behind';
    END IF;
END;
$test$;
\else
DO $test$
DECLARE
    token text;
BEGIN
    IF NOT can_administer_organization('w339-org','w339-user') THEN RAISE EXCEPTION 'Fixture authorization failed'; END IF;
    BEGIN
        PERFORM commerce_preview_catalog_lifecycle('w339-org','w339-original','w339-store-1','unauthorized');
        RAISE EXCEPTION 'Unauthorized preview accepted';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    IF has_table_privilege('memgine_app_dev','commerce_catalog_lifecycle_history','SELECT')
       OR has_function_privilege('memgine_app_dev',
            'commerce_save_store_catalog_source_configuration(varchar,varchar,varchar,integer,varchar)','EXECUTE') THEN
        RAISE EXCEPTION 'Private history or internal writer exposed to application role';
    END IF;

    BEGIN
        PERFORM commerce_apply_catalog_lifecycle('w339-org','w339-original','w339-store-1','LINK',
            pg_temp.w339_token('w339-original','w339-store-1'),pg_temp.w339_evidence(2,'original'),NULL,'w339-user');
        RAISE EXCEPTION 'Wrong terminal evidence accepted';
    EXCEPTION WHEN serialization_failure OR invalid_parameter_value THEN NULL;
    END;
    PERFORM commerce_apply_catalog_lifecycle('w339-org','w339-original','w339-store-1','LINK',
        pg_temp.w339_token('w339-original','w339-store-1'),pg_temp.w339_evidence(1,'original'),NULL,'w339-user');
    PERFORM commerce_apply_catalog_lifecycle('w339-org','w339-original','w339-store-2','LINK',
        pg_temp.w339_token('w339-original','w339-store-2'),pg_temp.w339_evidence(2,'original'),NULL,'w339-user');
    IF (SELECT count(*) FROM commerce_get_operational_catalog_mappings('w339-org','w339-integration','w339-user'))<>2 THEN
        RAISE EXCEPTION 'First and second Store should both be operational';
    END IF;

    UPDATE commerce_catalog_sync_previews SET status='READY',expires_at=now()+interval '1 hour'
     WHERE catalog_sync_preview_id IN ('w339-stale','w339-other-store');
    token := pg_temp.w339_token('w339-original','w339-store-1');
    PERFORM commerce_apply_catalog_lifecycle('w339-org','w339-original','w339-store-1','UNLINK',token,NULL,NULL,'w339-user');
    IF ARRAY(SELECT eligible.mapping_id FROM commerce_get_operational_catalog_mappings('w339-org','w339-integration','w339-user') eligible)
          IS DISTINCT FROM ARRAY['w339-original-2']::varchar[] THEN
        RAISE EXCEPTION 'Unlink must leave the other Store operational';
    END IF;
    IF (SELECT status FROM commerce_catalog_sync_previews WHERE catalog_sync_preview_id='w339-stale')<>'EXPIRED'
       OR (SELECT status FROM commerce_catalog_sync_previews WHERE catalog_sync_preview_id='w339-other-store')<>'READY' THEN
        RAISE EXCEPTION 'Wrong synchronization preview invalidated';
    END IF;
    BEGIN
        UPDATE commerce_product_mappings SET is_active=true WHERE commerce_product_mapping_id='w339-original-1';
        RAISE EXCEPTION 'An ordinary mapping update revived a lifecycle-retired mapping';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
        PERFORM commerce_save_store_catalog_source('w339-org','w339-store-1','w339-integration',0,'w339-user');
        RAISE EXCEPTION 'Legacy source save bypassed reviewed restoration';
    EXCEPTION WHEN invalid_parameter_value THEN NULL;
    END;
    BEGIN
        PERFORM commerce_apply_catalog_sync_preview('w339-org','w339-stale','new-apply-key','w339-user');
        RAISE EXCEPTION 'Expired synchronization preview was applied';
    EXCEPTION WHEN serialization_failure THEN NULL;
    END;
    BEGIN
        PERFORM commerce_apply_catalog_lifecycle('w339-org','w339-original','w339-store-1','RESTORE',
            token,pg_temp.w339_evidence(1,'original'),'[]','w339-user');
        RAISE EXCEPTION 'Stale lifecycle review was accepted';
    EXCEPTION WHEN serialization_failure THEN NULL;
    END;
    BEGIN
        PERFORM commerce_apply_catalog_lifecycle('w339-org','w339-original','w339-store-1','RESTORE',
            pg_temp.w339_token('w339-original','w339-store-1'),pg_temp.w339_evidence(1,'original'),
            '[{"mappingId":"w339-explicitly-removed"}]','w339-user');
        RAISE EXCEPTION 'Explicitly removed mapping was restored';
    EXCEPTION WHEN serialization_failure THEN NULL;
    END;
    PERFORM commerce_apply_catalog_lifecycle('w339-org','w339-original','w339-store-1','RESTORE',
        pg_temp.w339_token('w339-original','w339-store-1'),pg_temp.w339_evidence(1,'original'),
        pg_temp.w339_review('w339-original-1'),'w339-user');
    IF NOT EXISTS (SELECT 1 FROM commerce_product_snapshots WHERE commerce_product_snapshot_id='w339-original-1-price'
                    AND is_active AND unit_price_minor_snapshot=273) THEN
        RAISE EXCEPTION 'Historical Store price was not preserved and restored';
    END IF;

    PERFORM commerce_apply_catalog_lifecycle('w339-org','w339-destination','w339-store-1','REPLACE',
        pg_temp.w339_token('w339-destination','w339-store-1'),pg_temp.w339_evidence(1,'destination'),
        pg_temp.w339_review('w339-destination-1'),'w339-user');
    IF ARRAY(SELECT eligible.mapping_id FROM commerce_get_operational_catalog_mappings('w339-org','w339-integration','w339-user') eligible
             ORDER BY eligible.mapping_id) IS DISTINCT FROM ARRAY['w339-destination-1','w339-original-2']::varchar[] THEN
        RAISE EXCEPTION 'Replacement did not preserve the established Store and product identities';
    END IF;

    INSERT INTO commerce_transactions(commerce_transaction_id,organization_id,store_id,integration_configuration_id,
        source_channel,status,idempotency_key,created_by,updated_by)
    VALUES ('w339-pending','w339-org','w339-store-2','w339-integration','COUNTER_REDEMPTION','DRAFT','w339-pending','w339-actor','w339-actor');
    BEGIN
        PERFORM commerce_apply_catalog_lifecycle('w339-org','w339-original',NULL,'DEACTIVATE',
            pg_temp.w339_token('w339-original',NULL),NULL,NULL,'w339-user');
        RAISE EXCEPTION 'Pending transaction did not block deactivation';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    UPDATE commerce_transactions SET status='CANCELLED' WHERE commerce_transaction_id='w339-pending';
    INSERT INTO commerce_provider_payment_attempts(commerce_provider_payment_attempt_id,commerce_transaction_id,
        provider_status,amount_minor,currency_code,created_by)
    VALUES ('w339-attempt','w339-pending','STARTED',273,'CAD','w339-actor');
    BEGIN
        PERFORM commerce_apply_catalog_lifecycle('w339-org','w339-original',NULL,'DEACTIVATE',
            pg_temp.w339_token('w339-original',NULL),NULL,NULL,'w339-user');
        RAISE EXCEPTION 'Unresolved terminal payment did not block deactivation';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    UPDATE commerce_provider_payment_attempts SET provider_status='FAILED'
     WHERE commerce_provider_payment_attempt_id='w339-attempt';

    INSERT INTO fulfillments(fulfillment_id,organization_id,store_id,customer_user_id,fulfillment_number,
        request_channel_status_id,request_timing_status_id,payment_timing_status_id,fulfillment_type_status_id,
        workflow_mode_status_id,fulfillment_status_id,created_by,updated_by)
    VALUES ('w339-pending-fulfillment','w339-org','w339-store-2','w339-user','W339F',
        (SELECT status_id FROM statuses WHERE status_code='CUSTOMER'),
        (SELECT status_id FROM statuses WHERE status_code='ADVANCE'),
        (SELECT status_id FROM statuses WHERE status_code='PAY_AT_COUNTER'),
        (SELECT status_id FROM statuses WHERE status_code='ORDER'),
        (SELECT status_id FROM statuses WHERE status_code='NONE'),
        (SELECT status_id FROM statuses WHERE status_code='PLACED'),'w339-user','w339-user');
    BEGIN
        PERFORM commerce_apply_catalog_lifecycle('w339-org','w339-original',NULL,'DEACTIVATE',
            pg_temp.w339_token('w339-original',NULL),NULL,NULL,'w339-user');
        RAISE EXCEPTION 'Pending fulfillment did not block deactivation';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    DELETE FROM fulfillments WHERE fulfillment_id='w339-pending-fulfillment';

    INSERT INTO payment_provider_configs(payment_provider_config_id,organization_id,provider_code,display_name)
    VALUES ('w339-payment-config','w339-org','TEST','Test only');
    INSERT INTO payment_intents(payment_intent_id,organization_id,payment_provider_config_id,store_id,
        amount,currency_code,idempotency_key,status,subtotal_amount,tax_rate,tax_amount,
        authorization_mode,customer_user_id,commerce_transaction_id,fulfillment_checkout)
    VALUES ('w339-pending-intent','w339-org','w339-payment-config','w339-store-2',2.73,'CAD',
        'w339-intent-key','PROCESSING',2.73,0,0,'CUSTOMER_SESSION','w339-user','w339-pending','{}');
    BEGIN
        PERFORM commerce_apply_catalog_lifecycle('w339-org','w339-original',NULL,'DEACTIVATE',
            pg_temp.w339_token('w339-original',NULL),NULL,NULL,'w339-user');
        RAISE EXCEPTION 'Processing payment intent did not block deactivation';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    UPDATE payment_intents SET status='FAILED' WHERE payment_intent_id='w339-pending-intent';

    PERFORM commerce_apply_catalog_lifecycle('w339-org','w339-original',NULL,'DEACTIVATE',
        pg_temp.w339_token('w339-original',NULL),NULL,NULL,'w339-user');
    IF NOT EXISTS (SELECT 1 FROM commerce_store_catalog_sources WHERE store_id='w339-store-2')
       OR EXISTS (SELECT 1 FROM commerce_get_operational_catalog_mappings('w339-org','w339-integration','w339-user') eligible
                   WHERE eligible.mapping_id LIKE 'w339-original-%') THEN
        RAISE EXCEPTION 'Deactivation must keep the association but disable operational mappings';
    END IF;
    PERFORM commerce_apply_catalog_lifecycle('w339-org','w339-original',NULL,'ACTIVATE',
        pg_temp.w339_token('w339-original',NULL),NULL,NULL,'w339-user');
    IF EXISTS (SELECT 1 FROM commerce_product_mappings WHERE commerce_product_mapping_id='w339-original-2' AND is_active) THEN
        RAISE EXCEPTION 'Activation automatically restored a retired mapping';
    END IF;
    PERFORM commerce_apply_catalog_lifecycle('w339-org','w339-original','w339-store-2','RESTORE',
        pg_temp.w339_token('w339-original','w339-store-2'),pg_temp.w339_evidence(2,'original'),
        pg_temp.w339_review('w339-original-2'),'w339-user');
    IF (SELECT count(*) FROM commerce_get_catalog_lifecycle_history('w339-org',NULL,NULL,NULL,50,'w339-user'))<>8 THEN
        RAISE EXCEPTION 'Expected eight audit actions';
    END IF;
    IF (SELECT count(*) FROM poynt_terminal_bindings WHERE organization_id='w339-org' AND NOT is_deleted)<>2 THEN
        RAISE EXCEPTION 'Existing terminal bindings changed';
    END IF;
END;
$test$;
\endif
ROLLBACK;
