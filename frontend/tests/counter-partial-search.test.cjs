const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const src = (path) => readFileSync(join(__dirname, "..", path), "utf8");
const load = (path) => {
  let ts;
  try { ts = require("typescript"); } catch (error) { if (error.code !== "MODULE_NOT_FOUND") throw error; }
  if (!ts) return require(join(__dirname, "..", path));
  const exports = {};
  new Function("exports", ts.transpileModule(src(path), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText)(exports);
  return exports;
};
const { matchesCounterCustomer } = load("src/ui/domain/counter-customer-search.ts");
const { pickupOrderReference, pickupQrReference } = load("src/ui/domain/counter-pickup-model.ts");
const row = {
  user: { displayName: "Test Customer", primaryPhone: { number: "4165550123" }, primaryEmail: "test@example.test" },
  subscriptions: [{ id: "SUB_abc123def", subscriptionNumber: "MEM-2026-001234" }],
};
test("membership and subscription references match full or partial text without case sensitivity", () => {
  for (const query of ["MEM-2026-001234", "  mem-2026 ", "001234", "abc123", "SUB_ABC123DEF"]) {
    assert.equal(matchesCounterCustomer(row, query), true, query);
  }
  assert.equal(matchesCounterCustomer(row, "MEM-9999"), false);
  assert.equal(matchesCounterCustomer({ ...row, subscriptions: [] }, "MEM-2026"), false);
});
test("existing name, email and phone searches remain available", () => {
  for (const query of ["customer", "TEST@EXAMPLE", "555-0123", "", "4165550123"]) {
    assert.equal(matchesCounterCustomer(row, query), true, query);
  }
  assert.equal(matchesCounterCustomer(row, "MEM-0123"), false, "reference digits are not treated as a phone query");
});
test("partial order reference search uses the authorized shared list and never verifies pickup", () => {
  const modal = src("src/ui/domain/CounterPickupLookup.tsx");
  const search = src("src/ui/domain/CounterOrderSearch.tsx");
  assert.equal(pickupOrderReference(" #000091 "), "000091");
  assert.equal(pickupQrReference("000091"), undefined);
  assert.match(modal, /<CounterOrderSearch context=\{context\}/);
  assert.match(search, /api\.orders\(context, \{ status: "ALL", search: term, offset, expectedOrderId \}\)/);
  assert.match(modal, /onMatch\(\{ orderId: order.id, kind: "reference" \}\)/);
  assert.match(search, /Finding an order does not verify the customer/);
  assert.match(search, /page.offset \+ pageSize >= page.total/);
});
test("customer search is applied only to the existing authorized list", () => {
  const customers = src("app/counter/customers.tsx");
  assert.match(customers, /services\.counter\.subscriptions\(validContext\)/);
  assert.match(customers, /rows\.filter\(\(row\) => matchesCounterCustomer\(row, search\)\)/);
});

test("order lookup accepts customer names and formatted phones, while QR parsing remains strict", () => {
  const pickup = load("src/ui/domain/counter-pickup-model.ts");
  for (const query of ["John Smith", "+1 (416) 555-0123", "MEM-2026-01", "1234"]) {
    assert.equal(pickup.counterOrderSearchTerm(query), query);
    assert.equal(pickup.pickupQrReference(query), undefined);
  }
  assert.equal(pickup.counterOrderSearchTerm("A\nB"), undefined);
  assert.equal(pickup.counterOrderSearchTerm("x".repeat(65)), undefined);
  assert.equal(pickup.counterOrderSearchTerm(" #ORD-01 "), "ORD-01");
  const modal = src("src/ui/domain/CounterPickupLookup.tsx");
  assert.match(modal, /const value = pickupQrReference\(raw\)/);
  assert.match(modal, /\{!expectedOrderId \? <Card/);
  assert.match(modal, /<CounterOrderSearch context=\{context\}/);
});

test("migration only replaces the existing authorized read, with owned subscription and literal matching", () => {
  const sql = readFileSync(join(__dirname, "../../DB/liquibase/sql/347-counter-order-customer-search.sql"), "utf8");
  assert.equal((sql.match(/CREATE OR REPLACE FUNCTION/g) || []).length, 1);
  assert.match(sql, /get_counter_fulfillment_orders\(/);
  assert.match(sql, /get_counter_order_stores\(p_org,p_actor,p_staff,p_store\)/);
  assert.match(sql, /f.store_id=s.store_id AND f.organization_id=p_org/);
  assert.match(sql, /ou.organization_id=p_org AND ou.user_id=f.customer_user_id/);
  assert.match(sql, /strpos\(lower\(f.fulfillment_id\),lower\(p_search\)\)>0/);
  assert.match(sql, /search_customer.display_name/);
  assert.match(sql, /regexp_replace\(p_search,'\[\^0-9\]','','g'\)/);
  assert.match(sql, /linked_subscription.subscription_number/);
  assert.match(sql, /'customerPhoneLast4'/);
  assert.match(sql, /'membershipNumberLast4'/);
  assert.doesNotMatch(sql, /CREATE TRIGGER|CREATE TABLE|DROP FUNCTION|UPDATE fulfillments|INSERT INTO/i);
});
