const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const root = join(__dirname, "../..");
const src = path => readFileSync(join(root, path), "utf8");
const modelPath = "frontend/src/ui/domain/counter-pickup-model.ts";
let ts;
try { ts = require("typescript"); } catch (error) { if (error.code !== "MODULE_NOT_FOUND") throw error; }
const model = ts ? (() => {
  const exports = {};
  new Function("exports", ts.transpileModule(src(modelPath), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText)(exports);
  return exports;
})() : require(join(root, modelPath));

test("explicit phone mode accepts the full international number and rejects fragments", () => {
  assert.equal(model.counterAssistedCredential("phone", "+1 (416) 555-0123"), "PHONE:+1 (416) 555-0123");
  assert.equal(model.counterAssistedCredential("phone", "4165550123"), undefined);
  assert.equal(model.counterAssistedCredential("phone", "+1 0123"), undefined);
  assert.equal(model.counterAssistedCredential("phone", "John Smith"), undefined);
  assert.equal(model.counterAssistedCredential("phone", "+1 416 555 0123 ext 9"), undefined);
});

test("membership input is never implicitly treated as a phone and QR parsing stays strict", () => {
  assert.equal(model.counterAssistedCredential("membership", "MEM-12345"), "MEM-12345");
  assert.equal(model.counterAssistedCredential("membership", "4165550123"), "4165550123");
  assert.equal(model.counterAssistedCredential("membership", "PHONE:+14165550123"), undefined);
  assert.equal(model.pickupQrReference("PHONE:+14165550123"), undefined);
});

test("staff popup keeps both choices and the existing OTP flow", () => {
  const popup = src("frontend/src/ui/domain/CounterOrdersDashboard.tsx").split("export function CounterOrderVerification(")[1].split("export function CounterOrdersPanels(")[0];
  assert.match(popup, /useState<AssistedVerificationMethod>\("phone"\)/);
  assert.match(popup, /counterAssistedCredential\(assistedMethod, entry\)/);
  assert.match(popup, /selectMethod\("membership"\)/);
  assert.match(popup, /api\.requestOrderPickupOtp/);
  assert.match(popup, /api\.authorizeOrderPickupOtp/);
  assert.match(popup, /api\.authorizeOrderPickup\(/);
});

test("existing lifecycle uses exact order-bound evidence, no extra DB function or phone persistence", () => {
  const sql = src("DB/liquibase/sql/348-counter-assisted-phone-verification.sql");
  assert.equal((sql.match(/CREATE OR REPLACE FUNCTION/g) || []).length, 1);
  assert.equal((sql.match(/\$body\$;/g) || []).length, 1);
  assert.match(sql, /counter_order_operator\(p_org,p_store,p_staff,p_actor\)/);
  assert.match(sql, /f0\.organization_id=p_org AND f0\.store_id=p_store FOR UPDATE OF f0/);
  assert.match(sql, /ou\.organization_id=p_org AND ou\.user_id=f\.customer_user_id AND NOT ou\.is_deleted/);
  assert.match(sql, /account\.user_id=f\.customer_user_id AND NOT account\.is_deleted/);
  assert.match(sql, /account\.primary_phone=substring\(p_hash from 7\)/);
  assert.match(sql, /ELSE upper\(s\.subscription_number\)=upper\(p_hash\)/);
  assert.match(sql, /SELECT s\.organization_user_id INTO v_source/);
  assert.match(sql, /jsonb_build_object\('method',v_method,'sourceId',v_source/);
  assert.match(sql, /counter_order_collection_payment/);
  assert.doesNotMatch(sql, /CREATE TRIGGER|CREATE TABLE|DROP FUNCTION/i);
});

test("customer sees own membership number, but not on plan previews", () => {
  const screen = src("frontend/src/experience/BusinessExperience.tsx");
  assert.match(screen, /!isPlanExploration && !isPreviewMode && subscription\?\.subscriptionNumber/);
  assert.match(screen, /Clipboard\.setStringAsync\(number\)/);
});
