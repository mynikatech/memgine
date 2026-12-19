-- Preserves the 309c lifecycle contract, locking, authorization, payment and handover.
-- PHONE:<canonical E.164> is an explicit alternative to the exact membership number.
-- Never persist the supplied phone as collection evidence: retain the existing organization_user source.
CREATE OR REPLACE FUNCTION "${schemaName}".update_counter_order_lifecycle(
    p_org varchar,p_store varchar,p_staff varchar,p_actor varchar,p_order varchar,
    p_version integer,p_command varchar,p_hash varchar
) RETURNS varchar LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,"${schemaName}",pg_temp AS $body$
DECLARE f fulfillments%ROWTYPE; qr fulfillment_credentials%ROWTYPE; c commerce_transactions%ROWTYPE;
    t redemption_transaction%ROWTYPE; item redemption_transaction_item%ROWTYPE;
    v_operator varchar; v_state varchar; v_workflow varchar; v_timing varchar; v_target varchar;
        v_target_id varchar;
    v_action varchar; v_payment varchar; v_subscription varchar; v_sub_number varchar; v_success varchar;
    v_ledger_id varchar; v_sequence text; v_now timestamp; v_items integer; v_lines integer;
    v_authorization fulfillment_actions%ROWTYPE; v_method varchar; v_source varchar; v_support_id varchar;
        v_immediate boolean;
BEGIN
    v_operator := counter_order_operator(p_org,p_store,p_staff,p_actor);
    IF v_operator IS NULL THEN RETURN 'FORBIDDEN'; END IF;
    -- The issuer and customer cancellation also lock fulfillment first.
    SELECT f0.* INTO f FROM fulfillments f0
      JOIN statuses kind ON kind.status_id=f0.fulfillment_type_status_id AND kind.status_code='ORDER'
      JOIN statuses timing ON timing.status_id=f0.request_timing_status_id AND timing.status_code IN ('IMMEDIATE',
          'ADVANCE')
    WHERE f0.fulfillment_id=p_order AND f0.organization_id=p_org AND f0.store_id=p_store FOR UPDATE OF f0;
    IF NOT FOUND THEN RETURN 'ORDER_NOT_FOUND'; END IF;
    IF counter_order_operator(p_org,p_store,p_staff,p_actor) IS DISTINCT FROM v_operator THEN RETURN 'FORBIDDEN';
        END IF;
    SELECT status_code INTO STRICT v_state FROM statuses WHERE status_id=f.fulfillment_status_id;
    SELECT status_code INTO STRICT v_workflow FROM statuses WHERE status_id=f.workflow_mode_status_id;
    SELECT status_code INTO STRICT v_timing FROM statuses WHERE status_id=f.payment_timing_status_id;
    SELECT status_code='IMMEDIATE' INTO STRICT v_immediate FROM statuses WHERE status_id=f.request_timing_status_id;
    IF v_state='FULFILLED' OR f.fulfilled_at IS NOT NULL THEN RETURN 'ALREADY_FULFILLED'; END IF;
    IF p_command IN ('LINK_SUPPORT','REQUEST_CANCELLATION','REPORT_NO_SHOW') THEN
      IF f.version_no IS DISTINCT FROM p_version THEN RETURN 'STALE_ORDER'; END IF;
      IF f.cancelled_at IS NOT NULL OR v_state NOT IN ('PLACED','PREPARING','READY','CANCEL_REQUESTED')
        OR (v_state='CANCEL_REQUESTED' AND p_command<>'LINK_SUPPORT') THEN RETURN 'INVALID_TRANSITION'; END IF;
      SELECT r.support_request_id INTO v_support_id FROM customer_support_requests r
      WHERE r.ticket_number=p_hash AND r.organization_id=p_org AND r.customer_user_id=f.customer_user_id
        AND r.status NOT IN ('RESOLVED','CLOSED')
        AND counter_support_request_visible(r.support_request_id,p_org,p_store,p_staff,p_actor) FOR SHARE OF r;
      IF NOT FOUND THEN RETURN 'SUPPORT_CASE_UNAVAILABLE'; END IF;
      v_now := clock_timestamp() AT TIME ZONE 'UTC';
      v_target_id := f.fulfillment_status_id;
      IF p_command='LINK_SUPPORT' THEN
        IF EXISTS (SELECT 1 FROM fulfillment_actions a WHERE a.fulfillment_id=p_order
            AND a.support_reference_id=v_support_id)
          THEN RETURN 'ORDER_UPDATED'; END IF;
        v_action := 'SUPPORT_CASE_LINKED';
      ELSIF p_command='REQUEST_CANCELLATION' THEN
        IF f.cancellation_requested_at IS NOT NULL THEN RETURN 'INVALID_TRANSITION'; END IF;
        v_action := 'CANCELLATION_REQUESTED';
        SELECT status_id INTO STRICT v_target_id FROM statuses WHERE status_code='CANCEL_REQUESTED';
      ELSE
        IF f.no_show_recorded_at IS NOT NULL
            OR NOT (f.effective_policy_snapshot @> '{"staffNoShowRecordingEnabled":true}')
          OR f.expected_collection_at IS NULL OR v_now < f.expected_collection_at
            + make_interval(mins=>coalesce((f.effective_policy_snapshot->>'noShowGraceMinutes')::integer,0))
          THEN RETURN 'INVALID_TRANSITION'; END IF;
        v_action := 'NO_SHOW_RECORDED';
      END IF;
      UPDATE fulfillments SET fulfillment_status_id=v_target_id,version_no=version_no+1,updated_at=v_now,
          updated_by=p_actor,
        cancellation_requested_at=CASE WHEN v_action='CANCELLATION_REQUESTED' THEN v_now ELSE cancellation_requested_at END,
        no_show_recorded_at=CASE WHEN v_action='NO_SHOW_RECORDED' THEN v_now ELSE no_show_recorded_at END
        WHERE fulfillment_id=p_order;
      INSERT INTO fulfillment_actions(fulfillment_action_id,fulfillment_id,action_type_status_id,actor_user_id,
        prior_fulfillment_status_id,new_fulfillment_status_id,support_reference_id,action_details,action_at,
            created_by)
      VALUES(generate_runtime_id('FAC'),p_order,(SELECT status_id FROM statuses WHERE status_code=v_action),
          p_actor,
        f.fulfillment_status_id,v_target_id,v_support_id,jsonb_build_object('staffId',p_staff,'storeId',p_store),
            v_now,p_actor);
      RETURN 'ORDER_UPDATED';
    END IF;
    IF f.cancelled_at IS NOT NULL OR f.cancellation_requested_at IS NOT NULL THEN RETURN 'INVALID_TRANSITION';
        END IF;
    IF p_command IN ('AUTHORIZE_PICKUP_QR','AUTHORIZE_PICKUP_OTP','AUTHORIZE_PICKUP_ASSISTED') THEN
      IF v_state NOT IN ('PLACED','PREPARING','READY') OR p_hash IS NULL THEN RETURN 'INVALID_CREDENTIAL'; END IF;
      IF p_command='AUTHORIZE_PICKUP_QR' THEN
        IF p_hash !~ '^[0-9a-f]{64}$' THEN RETURN 'INVALID_CREDENTIAL'; END IF;
        SELECT q.* INTO qr FROM fulfillment_credentials q
        JOIN statuses s ON s.status_id=q.credential_type_status_id AND s.status_code='PICKUP_QR'
        WHERE q.fulfillment_id=p_order AND q.token_hash=p_hash::char(64) FOR UPDATE OF q;
        IF NOT FOUND THEN
          IF EXISTS (SELECT 1 FROM fulfillment_credentials q JOIN fulfillments other USING(fulfillment_id)
            JOIN statuses kind ON kind.status_id=q.credential_type_status_id AND kind.status_code='PICKUP_QR'
            WHERE q.token_hash=p_hash::char(64) AND other.organization_id=p_org AND other.store_id<>p_store) THEN
            RETURN 'WRONG_STORE';
          END IF;
          RETURN 'INVALID_CREDENTIAL';
        END IF;
        IF qr.used_at IS NOT NULL THEN RETURN 'CREDENTIAL_USED'; END IF;
        IF qr.revoked_at IS NOT NULL THEN RETURN 'CREDENTIAL_REVOKED'; END IF;
        IF qr.expires_at IS NULL OR qr.expires_at<=clock_timestamp() AT TIME ZONE 'UTC' THEN RETURN 'CREDENTIAL_EXPIRED';
            END IF;
        v_method := 'QR';
        v_source := qr.fulfillment_credential_id;
      ELSIF p_command='AUTHORIZE_PICKUP_OTP' THEN
        v_method := 'PHONE_OTP';
        v_source := p_hash;
      ELSE
        SELECT s.organization_user_id INTO v_source FROM redemption_transaction rt
          JOIN subscriptions s ON s.subscription_id=rt.subscription_id AND NOT s.is_deleted
          JOIN organization_user ou ON ou.organization_user_id=s.organization_user_id
            AND ou.organization_id=p_org AND ou.user_id=f.customer_user_id AND NOT ou.is_deleted
        WHERE rt.redemption_transaction_id=f.redemption_transaction_id AND rt.organization_id=p_org
            AND rt.store_id=p_store
          AND customer_has_active_relationship(p_org,f.customer_user_id)
          AND CASE WHEN left(p_hash,6)='PHONE:' THEN
              substring(p_hash from 7) ~ '^[+][1-9][0-9]{7,14}$'
              AND EXISTS (
                SELECT 1 FROM "user" account
                WHERE account.user_id=f.customer_user_id AND NOT account.is_deleted
                  AND account.primary_phone=substring(p_hash from 7)
              )
            ELSE upper(s.subscription_number)=upper(p_hash)
          END;
        IF v_source IS NULL THEN RETURN 'INVALID_CREDENTIAL'; END IF;
        v_method := 'STAFF_ASSISTED';
      END IF;
      IF EXISTS (SELECT 1 FROM fulfillment_actions a
        JOIN statuses s ON s.status_id=a.action_type_status_id AND s.status_code='COLLECTION_AUTHORIZED'
        WHERE a.fulfillment_id=p_order AND a.actor_user_id=p_actor AND a.action_details->>'staffId'=p_staff
          AND a.action_details->>'method'=v_method AND a.action_details->>'sourceId'=v_source
          AND a.action_at+interval '15 minutes'>clock_timestamp() AT TIME ZONE 'UTC') THEN
        RETURN 'COLLECTION_AUTHORIZED';
      END IF;
      IF f.version_no IS DISTINCT FROM p_version THEN RETURN 'STALE_ORDER'; END IF;
      IF v_method='PHONE_OTP' THEN
        IF NOT EXISTS (
          SELECT 1 FROM business_otp_resolve_context(v_source,'COUNTER_REDEMPTION_VERIFY') b
          JOIN otp_challenges o ON o.otp_challenge_id=v_source
              AND o.expires_at>clock_timestamp() AT TIME ZONE 'UTC'
          JOIN redemption_transaction r ON r.redemption_transaction_id=f.redemption_transaction_id
              AND r.subscription_id=b.subscription_id
          WHERE b.organization_id=p_org AND b.store_id=p_store AND b.staff_id=p_staff
              AND b.user_id=f.customer_user_id
            AND b.payload->>'collectionOrderId'=p_order AND b.payload->>'counterActorId'=p_actor
        ) OR NOT business_otp_consume_context(v_source,
            'COUNTER_REDEMPTION_VERIFY') THEN RETURN 'INVALID_CREDENTIAL'; END IF;
      END IF;
      v_now := clock_timestamp() AT TIME ZONE 'UTC';
      INSERT INTO fulfillment_actions(fulfillment_action_id,fulfillment_id,action_type_status_id,actor_user_id,
        prior_fulfillment_status_id,new_fulfillment_status_id,action_details,action_at,created_by)
      VALUES(generate_runtime_id('FAC'),p_order,
          (SELECT status_id FROM statuses WHERE status_code='COLLECTION_AUTHORIZED'),
        p_actor,f.fulfillment_status_id,f.fulfillment_status_id,
        jsonb_build_object('method',v_method,'sourceId',v_source,'staffId',p_staff,'storeId',p_store,'customerId',
            f.customer_user_id),
        v_now,p_actor);
      UPDATE fulfillments SET version_no=version_no+1,updated_at=v_now,
          updated_by=p_actor WHERE fulfillment_id=p_order;
      RETURN 'COLLECTION_AUTHORIZED';
    END IF;
    IF f.version_no IS DISTINCT FROM p_version THEN RETURN 'STALE_ORDER'; END IF;
    IF p_command IN ('START_CASH','CONFIRM_CASH','COMPLETE_COLLECTION') THEN
      PERFORM r.support_request_id FROM customer_support_requests r
        WHERE r.organization_id=p_org AND r.customer_user_id=f.customer_user_id AND EXISTS (
          SELECT 1 FROM fulfillment_actions a WHERE a.fulfillment_id=p_order
              AND a.support_reference_id=r.support_request_id
        ) ORDER BY r.support_request_id FOR SHARE;
      IF EXISTS (SELECT 1 FROM fulfillment_actions a JOIN customer_support_requests r
        ON r.support_request_id=a.support_reference_id AND r.organization_id=p_org
            AND r.customer_user_id=f.customer_user_id
        WHERE a.fulfillment_id=p_order AND r.status NOT IN ('RESOLVED','CLOSED'))
        THEN RETURN 'SUPPORT_UNRESOLVED'; END IF;
    END IF;
    IF p_command IN ('START_CASH','CONFIRM_CASH') THEN
      IF v_timing<>'PAY_AT_COUNTER' OR v_state NOT IN ('PLACED','PREPARING',
          'READY') THEN RETURN 'INVALID_TRANSITION'; END IF;
      SELECT a.* INTO v_authorization FROM fulfillment_actions a
        JOIN statuses s ON s.status_id=a.action_type_status_id AND s.status_code='COLLECTION_AUTHORIZED'
        WHERE a.fulfillment_id=p_order AND a.action_details->>'storeId'=p_store
            AND a.action_details->>'customerId'=f.customer_user_id
        ORDER BY a.action_at DESC,a.fulfillment_action_id DESC LIMIT 1;
      IF NOT FOUND THEN RETURN 'AUTHORIZATION_REQUIRED'; END IF;
      IF NOT (v_authorization.action_details @> '{"origin":"IMMEDIATE"}')
        AND v_authorization.action_at+interval '15 minutes'<=clock_timestamp() AT TIME ZONE 'UTC'
        THEN RETURN 'AUTHORIZATION_EXPIRED'; END IF;
      IF counter_order_operator(p_org,p_store,(v_authorization.action_details->>'staffId')::varchar,
          v_authorization.actor_user_id) IS NULL
        THEN RETURN 'AUTHORIZATION_REVOKED'; END IF;
      PERFORM i.payment_intent_id FROM payment_intents i WHERE i.commerce_transaction_id=f.commerce_transaction_id
        ORDER BY i.payment_intent_id FOR UPDATE;
      SELECT * INTO c FROM commerce_transactions WHERE commerce_transaction_id=f.commerce_transaction_id
        AND organization_id=p_org AND store_id=p_store AND customer_user_id=f.customer_user_id
        AND source_channel=CASE WHEN v_immediate THEN 'COUNTER_REDEMPTION' ELSE 'CUSTOMER_FULFILLMENT' END
        AND NOT is_deleted FOR UPDATE;
      IF NOT FOUND OR c.currency_code IS DISTINCT FROM 'CAD' THEN RETURN 'PAYMENT_UNRESOLVED'; END IF;
      IF NOT EXISTS (
        SELECT 1 FROM redemption_transaction r
        JOIN commerce_transaction_redemptions x ON x.redemption_transaction_id=r.redemption_transaction_id
          AND x.commerce_transaction_id=c.commerce_transaction_id AND NOT x.is_deleted
        WHERE r.redemption_transaction_id=f.redemption_transaction_id AND r.organization_id=p_org
            AND r.store_id=p_store
          AND r.subscription_id=c.subscription_id
              AND r.status=CASE WHEN v_immediate THEN 'PENDING' ELSE 'RESERVED' END
      ) OR NOT EXISTS (
        SELECT 1 FROM redemption_entitlement_reservations h JOIN statuses s
          ON s.status_id=h.reservation_status_id AND s.status_code='RESERVED'
        WHERE h.fulfillment_id=p_order AND h.reserved_quantity>h.consumed_quantity+h.released_quantity
      ) THEN RETURN 'ENTITLEMENT_CONFLICT'; END IF;
      v_payment := counter_order_collection_payment(p_org,p_store,f.customer_user_id,c.commerce_transaction_id,
          v_timing);
      IF p_command='START_CASH' AND v_payment='CASH_CONFIRMATION_REQUIRED' THEN RETURN 'CASH_STARTED'; END IF;
      IF p_command='CONFIRM_CASH' AND v_payment='VERIFIED_AT_COUNTER' THEN RETURN 'PAYMENT_RECORDED'; END IF;
      IF p_command='START_CASH' AND v_payment IN ('PAYMENT_REQUIRED','CASH_RECOVERY_READY') THEN
        PERFORM commerce_begin_counter_redemption_cash_payment(p_org,c.commerce_transaction_id,p_actor);
      ELSIF p_command='CONFIRM_CASH' AND v_payment='CASH_CONFIRMATION_REQUIRED' THEN
        PERFORM commerce_confirm_counter_redemption_cash_payment(p_org,c.commerce_transaction_id,p_actor);
      ELSE
        RETURN 'PAYMENT_UNRESOLVED';
      END IF;
      UPDATE fulfillments SET version_no=version_no+1,updated_at=clock_timestamp() AT TIME ZONE 'UTC',
          updated_by=p_actor
        WHERE fulfillment_id=p_order;
      RETURN CASE WHEN p_command='START_CASH' THEN 'CASH_STARTED' ELSE 'PAYMENT_RECORDED' END;
    END IF;
    v_target := counter_order_next(v_state,v_workflow,p_command);
    IF v_target IS NULL OR f.cancelled_at IS NOT NULL OR f.cancellation_requested_at IS NOT NULL THEN
      RETURN 'INVALID_TRANSITION';
    END IF;
    SELECT status_id INTO STRICT v_target_id FROM statuses WHERE status_code=v_target;
    v_action := CASE p_command WHEN 'START_PREPARING' THEN 'PREPARATION_STARTED'
                  WHEN 'MARK_READY' THEN 'MARKED_READY' ELSE 'HANDOVER_CONFIRMED' END;

    IF p_command='COMPLETE_COLLECTION' THEN
      SELECT a.* INTO v_authorization FROM fulfillment_actions a
      JOIN statuses s ON s.status_id=a.action_type_status_id AND s.status_code='COLLECTION_AUTHORIZED'
      WHERE a.fulfillment_id=p_order AND a.action_details->>'storeId'=p_store
        AND a.action_details->>'customerId'=f.customer_user_id
      ORDER BY a.action_at DESC,a.fulfillment_action_id DESC LIMIT 1;
      IF NOT FOUND THEN RETURN 'AUTHORIZATION_REQUIRED'; END IF;
      IF NOT (v_authorization.action_details @> '{"origin":"IMMEDIATE"}')
        AND v_authorization.action_at+interval '15 minutes'<=clock_timestamp() AT TIME ZONE 'UTC'
        THEN RETURN 'AUTHORIZATION_EXPIRED'; END IF;
      IF counter_order_operator(p_org,p_store,(v_authorization.action_details->>'staffId')::varchar,
         v_authorization.actor_user_id) IS NULL THEN RETURN 'AUTHORIZATION_REVOKED'; END IF;
      IF v_authorization.action_details @> '{"origin":"IMMEDIATE","method":"QR"}' THEN
        PERFORM 1 FROM redemption_transaction_qr q WHERE q.redemption_transaction_id=f.redemption_transaction_id
          AND q.organization_id=p_org AND q.redemption_transaction_qr_id=v_authorization.action_details->>'sourceId';
        IF NOT FOUND THEN RETURN 'AUTHORIZATION_REVOKED'; END IF;
      ELSIF v_authorization.action_details->>'method'='QR' THEN
        -- The issuer may rotate a presented QR. The accepted authorization
        -- has its own expiry and revocation checks after presentation.
        SELECT q.* INTO qr FROM fulfillment_credentials q JOIN statuses s
          ON s.status_id=q.credential_type_status_id AND s.status_code='PICKUP_QR'
        WHERE q.fulfillment_id=p_order
            AND q.fulfillment_credential_id=v_authorization.action_details->>'sourceId' FOR UPDATE OF q;
        IF NOT FOUND THEN RETURN 'AUTHORIZATION_REVOKED'; END IF;
        IF qr.used_at IS NOT NULL THEN RETURN 'CREDENTIAL_USED'; END IF;
      ELSIF v_authorization.action_details->>'method'='STAFF_ASSISTED'
        AND NOT customer_has_active_relationship(p_org,f.customer_user_id) THEN
        RETURN 'AUTHORIZATION_REVOKED';
      END IF;

      SELECT subscription_id INTO v_subscription FROM commerce_transactions
      WHERE commerce_transaction_id=f.commerce_transaction_id AND organization_id=p_org AND store_id=p_store
        AND customer_user_id=f.customer_user_id
        AND source_channel=CASE WHEN v_immediate THEN 'COUNTER_REDEMPTION' ELSE 'CUSTOMER_FULFILLMENT' END
            AND NOT is_deleted;
      IF NOT FOUND THEN RETURN 'PAYMENT_UNRESOLVED'; END IF;
      -- Match 308's subscription -> Collect intent -> Commerce lock order. Refund
      -- requests serialize on the same intent or Commerce row.
      SELECT subscription_number INTO v_sub_number FROM subscriptions
      WHERE subscription_id=v_subscription AND NOT is_deleted FOR UPDATE;
      IF NOT FOUND OR NOT customer_fulfillment_subscription_owned(p_org,v_subscription,f.customer_user_id)
        THEN RETURN 'ENTITLEMENT_CONFLICT'; END IF;
      PERFORM i.payment_intent_id FROM payment_intents i WHERE i.commerce_transaction_id=f.commerce_transaction_id
        ORDER BY i.payment_intent_id FOR UPDATE;
      SELECT * INTO c FROM commerce_transactions
      WHERE commerce_transaction_id=f.commerce_transaction_id AND organization_id=p_org AND store_id=p_store
        AND customer_user_id=f.customer_user_id AND subscription_id=v_subscription
        AND source_channel=CASE WHEN v_immediate THEN 'COUNTER_REDEMPTION' ELSE 'CUSTOMER_FULFILLMENT' END
        AND NOT is_deleted FOR UPDATE;
      IF NOT FOUND OR c.status='COMPLETED' THEN RETURN 'PAYMENT_UNRESOLVED'; END IF;
      v_payment := counter_order_collection_payment(p_org,p_store,f.customer_user_id,c.commerce_transaction_id,
          v_timing);
      IF v_payment NOT IN ('NO_PAYMENT_REQUIRED','VERIFIED_ONLINE','VERIFIED_AT_COUNTER') THEN RETURN v_payment;
          END IF;

      SELECT * INTO t FROM redemption_transaction WHERE redemption_transaction_id=f.redemption_transaction_id
        AND organization_id=p_org AND store_id=p_store AND subscription_id=v_subscription
        AND ((v_immediate AND status='PENDING' AND redemption_method IN ('CUSTOMER_QR','OTP','STAFF_ASSISTED'))
          OR (NOT v_immediate AND status='RESERVED' AND redemption_method='CUSTOMER_FULFILLMENT')) FOR UPDATE;
      IF NOT FOUND OR (SELECT count(*) FROM commerce_transaction_redemptions x
        WHERE x.commerce_transaction_id=c.commerce_transaction_id AND NOT x.is_deleted)<>1
        OR NOT EXISTS (SELECT 1 FROM commerce_transaction_redemptions x WHERE x.commerce_transaction_id=c.commerce_transaction_id
          AND x.redemption_transaction_id=t.redemption_transaction_id AND NOT x.is_deleted)
        THEN RETURN 'ENTITLEMENT_CONFLICT'; END IF;
      PERFORM i.redemption_transaction_item_id FROM redemption_transaction_item i
        WHERE i.redemption_transaction_id=t.redemption_transaction_id ORDER BY i.redemption_transaction_item_id FOR UPDATE;
      PERFORM r.redemption_entitlement_reservation_id FROM redemption_entitlement_reservations r
        WHERE r.fulfillment_id=p_order ORDER BY r.redemption_entitlement_reservation_id FOR UPDATE;
      SELECT count(*) INTO v_items FROM redemption_transaction_item WHERE redemption_transaction_id=t.redemption_transaction_id;
      -- The exact intact, accepted reservation is capacity evidence. Rechecking
      -- usage as a fresh redemption would count this order's own hold as a competitor.
      IF v_items=0 OR v_items<>(SELECT count(*) FROM redemption_entitlement_reservations WHERE fulfillment_id=p_order)
        OR EXISTS (
          SELECT 1 FROM redemption_transaction_item i
          LEFT JOIN redemption_entitlement_reservations r ON r.redemption_transaction_item_id=i.redemption_transaction_item_id
          LEFT JOIN statuses s ON s.status_id=r.reservation_status_id
          WHERE i.redemption_transaction_id=t.redemption_transaction_id AND
           (i.status<>'PENDING' OR i.redemption_id IS NOT NULL OR i.offer_redemption_id IS NOT NULL
            OR r.fulfillment_id IS DISTINCT FROM p_order OR s.status_code IS DISTINCT FROM 'RESERVED'
            OR r.reserved_quantity IS DISTINCT FROM i.quantity OR r.consumed_quantity<>0
                OR r.released_quantity<>0)
        ) THEN RETURN 'ENTITLEMENT_CONFLICT'; END IF;

      -- Finalize only the discount allocations frozen by Phase 308, using the
      -- exact Commerce line + entitlement linkage and matching the settled total.
      IF jsonb_typeof(f.effective_policy_snapshot->'lines') IS DISTINCT FROM 'array' THEN RETURN 'PAYMENT_UNRESOLVED';
          END IF;
      SELECT count(*) INTO v_lines FROM commerce_transaction_lines l
        WHERE l.commerce_transaction_id=c.commerce_transaction_id AND NOT l.is_deleted;
      IF v_lines<>v_items OR v_lines<>jsonb_array_length(f.effective_policy_snapshot->'lines')
        OR v_items<>(SELECT count(DISTINCT fi.redemption_transaction_item_id) FROM fulfillment_items fi
          JOIN commerce_transaction_lines l ON l.commerce_transaction_line_id=fi.line_reference
          WHERE fi.fulfillment_id=p_order AND l.commerce_transaction_id=c.commerce_transaction_id
              AND NOT l.is_deleted)
        OR v_lines<>(SELECT count(*) FROM commerce_transaction_adjustments a
          WHERE a.commerce_transaction_id=c.commerce_transaction_id AND NOT a.is_deleted)
        OR c.subtotal_minor IS DISTINCT FROM (SELECT sum(l.line_subtotal_minor) FROM commerce_transaction_lines l
          WHERE l.commerce_transaction_id=c.commerce_transaction_id AND NOT l.is_deleted)
        OR c.adjustment_total_minor IS DISTINCT FROM (SELECT sum(s."discountMinor")
          FROM jsonb_to_recordset(f.effective_policy_snapshot->'lines') s("discountMinor" bigint))
        OR EXISTS (
          SELECT 1 FROM commerce_transaction_lines l
          WHERE l.commerce_transaction_id=c.commerce_transaction_id AND NOT l.is_deleted
            AND (l.currency_code IS DISTINCT FROM c.currency_code OR l.line_subtotal_minor IS NULL OR 1<>(
              SELECT count(*) FROM fulfillment_items fi
              JOIN redemption_transaction_item i ON i.redemption_transaction_item_id=fi.redemption_transaction_item_id
                AND i.redemption_transaction_id=t.redemption_transaction_id AND fi.quantity=i.quantity
              JOIN commerce_transaction_adjustments a ON a.target_line_id=l.commerce_transaction_line_id
                AND a.commerce_transaction_id=c.commerce_transaction_id AND NOT a.is_deleted
                AND a.status=CASE WHEN v_immediate THEN 'APPLIED' ELSE 'REQUESTED' END
                AND a.source_type=i.item_type AND a.source_id=coalesce(i.benefit_id,i.offer_id)
              JOIN jsonb_to_recordset(f.effective_policy_snapshot->'lines')
                s("itemType" varchar,"itemId" varchar,"productId" varchar,"discountMinor" bigint)
                ON s."itemType"=a.source_type AND s."itemId"=a.source_id AND s."productId"=fi.product_id
                AND s."discountMinor" BETWEEN 0 AND l.line_subtotal_minor
                AND (NOT v_immediate OR a.applied_amount_minor=s."discountMinor")
              WHERE fi.fulfillment_id=p_order AND fi.line_reference=l.commerce_transaction_line_id
                AND fi.quantity=l.quantity AND a.currency_code=c.currency_code
            ))) THEN RETURN 'PAYMENT_UNRESOLVED'; END IF;

      v_now := clock_timestamp() AT TIME ZONE 'UTC';
      IF NOT (v_authorization.action_details @> '{"origin":"IMMEDIATE"}')
        AND v_authorization.action_at+interval '15 minutes'<=v_now THEN RETURN 'AUTHORIZATION_EXPIRED'; END IF;
      IF counter_order_operator(p_org,p_store,p_staff,
          p_actor) IS DISTINCT FROM v_operator THEN RETURN 'FORBIDDEN'; END IF;
      BEGIN
        -- Revalidate pickup eligibility without counting the order's own hold.
        -- If the rule rejects the pickup, roll back the provisional consumption.
        UPDATE redemption_entitlement_reservations SET consumed_quantity=reserved_quantity,consumed_at=v_now,
          reservation_status_id=(SELECT status_id FROM statuses WHERE status_code='CONSUMED'),
          updated_at=v_now,updated_by=p_actor,version_no=version_no+1 WHERE fulfillment_id=p_order;
        PERFORM assert_fulfillment_pickup_entitlements(p_org,v_subscription,p_store,
          ARRAY(SELECT benefit_id FROM redemption_transaction_item WHERE redemption_transaction_id=t.redemption_transaction_id
              AND item_type='BENEFIT'),
          ARRAY(SELECT offer_id FROM redemption_transaction_item WHERE redemption_transaction_id=t.redemption_transaction_id
              AND item_type='OFFER'),
          v_now AT TIME ZONE 'UTC');
      EXCEPTION WHEN unique_violation THEN
        RETURN 'ENTITLEMENT_CONFLICT';
      END;
      SELECT es.entity_status_id INTO STRICT v_success FROM entity_status es
        JOIN entity_type et ON et.entity_type_id=es.entity_type_id AND et.entity_type_code='REDEMPTION'
        JOIN statuses s ON s.status_id=es.status_id AND s.status_code='SUCCESS' WHERE es.is_active;
      FOR item IN SELECT * FROM redemption_transaction_item
        WHERE redemption_transaction_id=t.redemption_transaction_id ORDER BY redemption_transaction_item_id LOOP
        IF item.item_type='BENEFIT' THEN
          v_ledger_id := generate_runtime_id('RDM');
          v_sequence := next_business_sequence('REDEMPTION',v_subscription)::text;
          INSERT INTO redemptions(redemption_id,redemption_number,subscription_id,benefit_id,store_id,staff_id,
              quantity,redemption_status_id,redemption_datetime,created_at,updated_at,created_by,updated_by)
          VALUES(v_ledger_id,v_sub_number||'_RDM_'||lpad(v_sequence,greatest(3,length(v_sequence)),'0'),
              v_subscription,item.benefit_id,p_store,p_staff,item.quantity,v_success,v_now,v_now,v_now,p_actor,
                  p_actor);
        ELSE
          v_ledger_id := generate_runtime_id('ORD');
          INSERT INTO offer_redemptions(offer_redemption_id,redemption_transaction_id,
              redemption_transaction_item_id,
              organization_id,subscription_id,offer_id,store_id,staff_id,quantity,redeemed_at,created_at,
                  updated_at,created_by,updated_by)
          VALUES(v_ledger_id,t.redemption_transaction_id,item.redemption_transaction_item_id,p_org,v_subscription,
              item.offer_id,p_store,p_staff,item.quantity,v_now,v_now,v_now,p_actor,p_actor);
        END IF;
        UPDATE redemption_transaction_item SET status='SUCCESS',
          redemption_id=CASE WHEN item.item_type='BENEFIT' THEN v_ledger_id END,
          offer_redemption_id=CASE WHEN item.item_type='OFFER' THEN v_ledger_id END,
          updated_at=v_now,updated_by=p_actor,version_no=version_no+1
        WHERE redemption_transaction_item_id=item.redemption_transaction_item_id;
      END LOOP;
      UPDATE redemption_transaction SET status='SUCCESS',staff_id=p_staff,completed_at=v_now,
        updated_at=v_now,updated_by=p_actor,
            version_no=version_no+1 WHERE redemption_transaction_id=t.redemption_transaction_id;
      UPDATE commerce_transaction_adjustments a SET status='APPLIED',applied_amount_minor=s."discountMinor",
        updated_at=v_now AT TIME ZONE 'UTC',updated_by=v_operator,version_no=a.version_no+1
      FROM fulfillment_items fi JOIN jsonb_to_recordset(f.effective_policy_snapshot->'lines')
        s("itemType" varchar,"itemId" varchar,"productId" varchar,
            "discountMinor" bigint) ON fi.product_id=s."productId"
      WHERE a.commerce_transaction_id=c.commerce_transaction_id AND NOT a.is_deleted AND a.status='REQUESTED'
        AND fi.fulfillment_id=p_order AND fi.line_reference=a.target_line_id AND a.source_type=s."itemType"
            AND a.source_id=s."itemId";
      UPDATE fulfillment_credentials SET used_at=v_now,verified_by=p_actor,updated_at=v_now,
        updated_by=p_actor,version_no=version_no+1 WHERE fulfillment_credential_id=qr.fulfillment_credential_id;
      UPDATE commerce_transactions SET status='COMPLETED',completed_at=v_now AT TIME ZONE 'UTC',
        updated_at=v_now AT TIME ZONE 'UTC',updated_by=v_operator,version_no=version_no+1
        WHERE commerce_transaction_id=c.commerce_transaction_id;
    ELSE
      v_now := clock_timestamp() AT TIME ZONE 'UTC';
    END IF;
    UPDATE fulfillments SET fulfillment_status_id=v_target_id,updated_at=v_now,updated_by=p_actor,
        version_no=version_no+1,
      fulfilled_at=CASE WHEN v_target='FULFILLED' THEN v_now ELSE fulfilled_at END,
      actual_collection_at=CASE WHEN v_target='FULFILLED' THEN v_now ELSE actual_collection_at END
      WHERE fulfillment_id=p_order;
    INSERT INTO fulfillment_actions(fulfillment_action_id,fulfillment_id,action_type_status_id,actor_user_id,
      prior_fulfillment_status_id,new_fulfillment_status_id,action_details,action_at,created_at,created_by)
    VALUES(generate_runtime_id('FAC'),p_order,(SELECT status_id FROM statuses WHERE status_code=v_action),p_actor,
      f.fulfillment_status_id,v_target_id,jsonb_strip_nulls(jsonb_build_object('staffId',p_staff,'storeId',
          p_store,
        'collectionAuthorizationId',v_authorization.fulfillment_action_id)),v_now,v_now,p_actor);
    RETURN CASE WHEN v_target='FULFILLED' THEN 'COLLECTION_COMPLETED' ELSE 'ORDER_UPDATED' END;
END;
$body$;
