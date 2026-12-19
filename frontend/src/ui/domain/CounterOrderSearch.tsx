import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { CounterApi, type CounterContext, type CounterOrder } from "@/src/data/api/counter-api";
import { Button, Card, Input, Text } from "@/src/ui";
import { counterOrderSearchTerm, counterPhoneOrderSearchTerm } from "./counter-pickup-model";
import { counterOrderDate } from "./counter-orders-model";

const api = new CounterApi();
const pageSize = 25;

/** Identification only: selecting a result never authorizes collection. */
export function CounterOrderSearch({ context, onSelect, disabled = false, phoneOnly = false, expectedOrderId }: {
  context: CounterContext; onSelect: (order: CounterOrder) => void;
  disabled?: boolean; phoneOnly?: boolean; expectedOrderId?: string;
}) {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<{ query: string; orders: CounterOrder[]; total: number; offset: number }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const live = useRef(false);
  const generation = useRef(0);
  const running = useRef(false);
  useEffect(() => {
    live.current = true;
    setQuery(""); setPage(undefined); setError(""); setBusy(false);
    return () => { live.current = false; generation.current++; running.current = false; };
  }, [context.organizationId, context.storeId, context.staffId, expectedOrderId]);
  const search = async (raw: string, offset = 0) => {
    if (running.current || disabled) return;
    const term = phoneOnly ? counterPhoneOrderSearchTerm(raw) : counterOrderSearchTerm(raw);
    if (!term) {
      setError(phoneOnly ? "Enter at least four phone digits." : "Enter a name, phone, order reference or membership code.");
      return;
    }
    const request = ++generation.current;
    running.current = true; setBusy(true); setError(""); setPage(undefined);
    try {
      const result = await api.orders(context, { status: "ALL", search: term, offset, expectedOrderId });
      if (!live.current || generation.current !== request) return;
      if (!result.success) { setError(result.error.message); return; }
      setPage({ query: term, orders: result.data.orders, total: result.data.total, offset });
      if (!result.data.total) setError(expectedOrderId ? "No customer match for this order. Check the name or phone." : "No matching orders at this Store.");
    } catch {
      if (live.current && generation.current === request) setError("Could not search orders. Try again.");
    } finally {
      if (live.current && generation.current === request) { running.current = false; setBusy(false); }
    }
  };
  const matches = page?.orders.filter(order => order.storeId === context.storeId && (!expectedOrderId || order.id === expectedOrderId)) ?? [];
  return <View style={{ gap: 8 }}>
    <Input label={phoneOnly ? "Find existing orders by phone" : expectedOrderId ? "Find customer for this order" : "Find an existing order"}
      placeholder={phoneOnly ? "Full or partial phone number" : expectedOrderId ? "Customer name or phone" : "Order reference, name, phone or membership code"}
      value={query} onChangeText={value => { setQuery(value); setPage(undefined); setError(""); }}
      keyboardType={phoneOnly ? "phone-pad" : "default"} autoCapitalize="none" autoCorrect={false}
      maxLength={64} editable={!busy && !disabled} returnKeyType="search" onSubmitEditing={() => void search(query)} />
    <Button label={busy ? "Searching…" : "Find order"} variant="outline" disabled={busy || disabled || !query.trim()} onPress={() => void search(query)} />
    <Text variant="caption" color="textMuted">Finding an order does not verify the customer.{phoneOnly ? " Numeric references can also match; check the customer and masked phone." : ""}</Text>
    {error ? <Text color="danger" accessibilityLiveRegion="polite">{error}</Text> : null}
    {page && page.total > 0 ? <View style={{ gap: 8 }}>
      {expectedOrderId && !matches.length ? <Text variant="caption">No customer match for the selected order. Refine the search.</Text> : null}
      {!expectedOrderId ? <Text variant="bodyStrong">{page.total} matching {page.total === 1 ? "order" : "orders"}</Text> : null}
      {matches.map(order => <Card key={order.id} padding="sm" elevation="none" style={{ gap: 4 }}>
        <Text variant="bodyStrong">{order.reference}</Text>
        {order.customerName ? <Text>{order.customerName}</Text> : null}
        {order.customerPhoneLast4 ? <Text variant="caption">Phone ••••{order.customerPhoneLast4}</Text> : null}
        {order.membershipNumberLast4 ? <Text variant="caption">Membership ••••{order.membershipNumberLast4}</Text> : null}
        <Text variant="caption">{order.status.replace(/_/g, " ")} · {counterOrderDate(order.pickupAt, order.timezone)}</Text>
        <Button label={expectedOrderId ? "Select customer" : "Open order"} size="sm" variant="outline" disabled={busy || disabled} onPress={() => onSelect(order)} />
      </Card>)}
      {!expectedOrderId && page.total > pageSize ? <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Button label="Previous" size="sm" variant="outline" disabled={busy || disabled || page.offset === 0} onPress={() => void search(page.query, Math.max(0, page.offset - pageSize))} />
        <Text variant="caption">{page.offset + 1}–{page.offset + page.orders.length} of {page.total}</Text>
        <Button label="Next" size="sm" variant="outline" disabled={busy || disabled || page.offset + pageSize >= page.total || page.offset >= 5000} onPress={() => void search(page.query, page.offset + pageSize)} />
      </View> : null}
    </View> : null}
  </View>;
}
