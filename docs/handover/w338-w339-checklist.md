# W338/W339 implementation checklist

Unchecked items require end-to-end implementation and verification.

- [ ] Link, unlink, replace, activate, deactivate and restore catalogues, with association history and independent store/catalogue status.
- [ ] Centralize operational eligibility across synchronization, mapping, relinking, product details and runtime pricing/redemption/fulfillment, preserving non-Poynt workflows.
- [ ] Preserve products, memberships, benefits, offers, historical transactions and prices, and distinguish lifecycle-retired and explicitly removed mappings.
- [ ] Implement reviewed replacement with provider discovery, compatibility checks, impact analysis, product decisions, atomic application, preview invalidation and audit.
- [ ] Protect pending transactions, payment intents, terminal attempts and financial exceptions using consistent locking, versions and idempotency.
- [ ] Preserve and complete bulk synchronization selection, review, counts and safe handling beyond 500 rows.
- [ ] Propagate actual Short Code through provider, storage, APIs and UI, and handle ambiguous matches without automatic linking.
- [ ] Update customer-facing terminology, historical-product search and optional Category Mapping.
- [ ] Add forward-only Liquibase SQL/YAML, grants, authorization and integration with existing W335–W337 functions.
- [ ] Run TypeScript, Kotlin and relevant safe local database and regression tests, including all scenarios in the W338/W339 brief.
- [ ] Provide DEV deployment instructions and manual regression checklist after implementation.

The existing classifier supports Short Code as review-only evidence, but the data path and comparison UI remain incomplete. Existing W337 and synchronization working-tree changes predate this checklist.
