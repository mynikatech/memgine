type CustomerSearchRow = {
  user: {
    displayName?: string | null;
    firstName?: string | null;
    middleName?: string | null;
    lastName?: string | null;
    primaryEmail?: string | null;
    primaryPhone?: { callingCode?: string | null; number?: string | null } | null;
  };
  subscriptions: ReadonlyArray<{ id: string; subscriptionNumber?: string | null }>;
};

/** Search only the rows already returned by the authorized Counter customer API. */
export function matchesCounterCustomer(row: CustomerSearchRow, query: string): boolean {
  const value = query.trim().toLowerCase();
  if (!value) return true;
  const { user, subscriptions } = row;
  const name = [user.displayName, user.firstName, user.middleName, user.lastName].filter(Boolean).join(" ").toLowerCase();
  const phone = [user.primaryPhone?.callingCode, user.primaryPhone?.number].filter(Boolean).join(" ");
  const phoneDigits = phone.replace(/\D/g, "").slice(-10);
  // Do not extract numeric fragments from alphanumeric membership references.
  const queryDigits = /^[+\d\s().-]+$/.test(value) ? value.replace(/\D/g, "").slice(-10) : "";
  return name.includes(value) || phone.toLowerCase().includes(value) ||
    (user.primaryEmail ?? "").toLowerCase().includes(value) ||
    subscriptions.some((subscription) =>
      [subscription.id, subscription.subscriptionNumber].some((reference) => reference?.toLowerCase().includes(value))
    ) ||
    (queryDigits.length > 0 && phoneDigits.includes(queryDigits));
}
