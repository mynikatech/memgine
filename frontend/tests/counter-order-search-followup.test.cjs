const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const root = join(__dirname, "../..");
const src = path => readFileSync(join(root, path), "utf8");
let ts;
try { ts = require("typescript"); } catch (error) { if (error.code !== "MODULE_NOT_FOUND") throw error; }
const modelPath = "frontend/src/ui/domain/counter-pickup-model.ts";
const model = ts ? (() => {
  const exports = {};
  new Function("exports", ts.transpileModule(src(modelPath), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText)(exports);
  return exports;
})() : require(join(root, modelPath));
const counter = "server/src/main/kotlin/com/mynikatech/memgine/component/counter/";
const popup = () => src("frontend/src/ui/domain/CounterOrdersDashboard.tsx").split("export function CounterOrderVerification(")[1].split("export function CounterOrdersPanels(")[0];

test("identification accepts names, partial references, phone formatting and codes", () => {
  for (const query of ["Test Customer", "RTX_0001", "4165", "+1 (416) 555-0123", "MEM_0001"]) {
    assert.equal(model.counterOrderSearchTerm(query), query);
  }
  assert.equal(model.counterOrderSearchTerm(" #RTX_0001 "), "RTX_0001");
  for (const bad of ["", "  ", "hello\nworld", "a".repeat(65)]) assert.equal(model.counterOrderSearchTerm(bad), undefined);
});

test("phone-only entry requires four digits and never turns mixed references into phones", () => {
  for (const query of ["4165", "555-0123", "+1 (416) 555-0123"]) assert.equal(model.counterPhoneOrderSearchTerm(query), query);
  for (const bad of ["ABC1234", "123", "+ ()", "1234\n5678"]) assert.equal(model.counterPhoneOrderSearchTerm(bad), undefined);
});

test("explicit country selection supports local full numbers without suffix verification", () => {
  assert.equal(model.counterAssistedPhoneWithCountry("4165550123", "+1"), "PHONE:+1 4165550123");
  assert.equal(model.counterAssistedPhoneWithCountry("9876543210", "91"), "PHONE:+91 9876543210");
  assert.equal(model.counterAssistedPhoneWithCountry("+1 (416) 555-0123", "+91"), "PHONE:+1 (416) 555-0123");
  for (const bad of ["1234", "MEM_1234", "Test Customer", "4165550123 ext 9"]) assert.equal(model.counterAssistedPhoneWithCountry(bad, "+1"), undefined);
  assert.equal(model.counterAssistedPhoneWithCountry("4165550123"), undefined);
  assert.equal(model.counterAssistedPhoneWithCountry("4165550123", "+0"), undefined);
  assert.equal(model.counterAssistedCredential("membership", "MEM_1234"), "MEM_1234");
});

test("main Counter and pickup modal share read-only search without reusing QR credentials", () => {
  const main = src("frontend/app/counter/index.tsx");
  const lookup = src("frontend/src/ui/domain/CounterPickupLookup.tsx");
  const search = src("frontend/src/ui/domain/CounterOrderSearch.tsx");
  const open = main.split("const openSearchedPickupOrder = async")[1].split("const runPickupPayment = async")[0];
  assert.match(main, /<CounterOrderSearch key=.*context=\{counterContext\(\)\} disabled=\{busy \|\| scannerActive\}/);
  assert.match(main, /<CounterOrderSearch key=.*context=\{counterContext\(\)\} phoneOnly disabled=\{busy\}/);
  assert.match(open, /existingOrderApi\.order\(context, selected.id\)/);
  assert.match(open, /result.data.storeId !== context.storeId/);
  assert.match(open, /generation !== pickupSearchGeneration.current/);
  assert.doesNotMatch(open, /lookupPickupOrderReference|authorizeOrderPickup|startOrderTerminalPayment/);
  assert.match(lookup, /onMatch\(\{ orderId: order.id, kind: "reference" \}\)/);
  assert.match(lookup, /api\.verifyPickupQr\(context, value\)/);
  assert.match(lookup, /api\.authorizePickupCode\(context, pickupCode, expectedOrderId\)/);
  assert.doesNotMatch(search, /authorizeOrderPickup|verifyPickupQr|requestOrderPickupOtp|startOrderTerminalPayment/);
});

test("order-scoped search remains restricted and verification never repeats customer lookup", () => {
  const search = src("frontend/src/ui/domain/CounterOrderSearch.tsx");
  const service = src(counter + "CounterService.kt");
  const routes = src(counter + "CounterRoutes.kt");
  const api = src("frontend/src/data/api/counter-api.ts");
  assert.match(search, /order.storeId === context.storeId && \(!expectedOrderId \|\| order.id === expectedOrderId\)/);
  assert.match(api, /params.set\("expectedOrderId", filters.expectedOrderId\)/);
  assert.match(routes, /expectedOrderId = query\["expectedOrderId"\]/);
  assert.match(service, /return readOrders\(org, store, staff, principal, expectedOrderId, null, reference, null, 1, 0\)/);
  assert.doesNotMatch(popup(), /CounterOrderSearch|selectedCustomer|setSelectedCustomer|Find customer for this order/);
  assert.match(popup(), /counterAssistedPhoneWithCountry\(entry,/);
  assert.match(popup(), /api\.authorizeOrderPickup\(\s*context,\s*order.id,\s*order.lifecycle.version,/);
  assert.match(popup(), /counterAssistedCredential\(assistedMethod, entry\)/);
  assert.match(popup(), /api\.authorizeOrderPickup\(/);
});

test("mock OTP response comes exclusively from the existing central business OTP service", () => {
  const service = src(counter + "CounterService.kt");
  const block = service.split("fun requestOrderPickupOtp(")[1].split("fun startOrderTerminalPayment(")[0];
  assert.match(block, /businessOtp.request\(phone, null, OtpPurpose.COUNTER_REDEMPTION_VERIFY/);
  assert.match(block, /userId = customer, staffId = staff, payloadJson = binding.toString\(\)/);
  assert.match(block, /CounterOrderPickupChallenge\(request.challengeId, request.devCode\)/);
  assert.match(src(counter + "CounterPickupCredential.kt"), /CounterOrderPickupChallenge\(val challengeId: String, val devCode: String\? = null\)/);
  assert.match(popup(), /setDevCode\(result.data.devCode \?\? undefined\)/);
  assert.match(popup(), /mode === "phone" && challenge && devCode/);
  assert.match(popup(), /api\.authorizeOrderPickupOtp\(/);
  assert.match(popup(), /\(!challenge \|\| resend\)/);
  assert.doesNotMatch(block, /123456|environment.lowercase|OtpDeliveryMode.MOCK/);
});

test("masked display uses the existing authorized read and does not expose raw credentials", () => {
  const service = src(counter + "CounterService.kt");
  const detail = service.split("fun order(org:")[1].split("fun changeCollectionExtension")[0];
  assert.match(detail, /readOrders\(org, store, staff, principal, orderId, null, orderId, null, 1, 0\)/);
  assert.match(detail, /listOf\("customerPhoneLast4", "membershipNumberLast4"\)/);
  assert.doesNotMatch(detail, /primaryPhone|subscriptionNumber/);
  assert.match(popup(), /order.customerName/);
  assert.match(popup(), /order.customerPhoneLast4/);
  assert.match(popup(), /order.membershipNumberLast4/);
});
