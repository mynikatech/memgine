import { useState } from "react";
import { Pressable, View } from "react-native";
import { Text } from "@/src/ui";
import { useTheme } from "@/src/providers";
export type MatchSide = { name: string; sku: string; shortCode?: string; category: string; price: string; store: string; catalog: string };
export function ProductMatchComparison({ source, target }: { source: MatchSide; target: MatchSide }) {
  const theme = useTheme();
  return <View style={{ gap: theme.spacing.xs }}>
    <View style={{ flexDirection: "row", gap: 8 }}>
      <View style={{ flex: 1 }} />
      <View style={{ flex: 2 }}><Text color="textMuted" variant="bodySmall">Source product</Text><Text variant="bodyStrong">{source.store}</Text><Text color="textMuted">{source.catalog}</Text></View>
      <View style={{ flex: 2 }}><Text color="textMuted" variant="bodySmall">Existing Memgine product</Text><Text variant="bodyStrong">{target.store}</Text><Text color="textMuted">{target.catalog}</Text></View>
    </View>
    {([['Product','name'],['SKU','sku'],['Short Code','shortCode'],['Category','category'],['Price','price']] as const).map(([label,key]) => <View key={key} style={{ flexDirection: "row", gap: 8, borderBottomWidth: 1, borderColor: theme.colors.border, paddingVertical: 4 }}>
      <View style={{ flex: 1 }}><Text color="textMuted" variant="bodySmall">{label}</Text></View>
      <View style={{ flex: 2 }}><Text variant="bodySmall">{source[key] || "Not provided"}</Text></View>
      <View style={{ flex: 2 }}><Text variant="bodySmall">{target[key] || "Not provided"}</Text></View>
    </View>)}
  </View>;
}
export function ProductMappingPreview({ source, target, current }: { source: MatchSide; target: MatchSide; current?: string }) {
  const [open, setOpen] = useState(false);
  const theme = useTheme();
  return <View style={{ gap: 6 }}><Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen(v => !v)}><Text color="primary">{open ? "⌃" : "⌄"} View mapping preview</Text></Pressable>{open ? <View style={{ alignItems: "center", gap: 4, padding: 8 }}><Text>{source.store} · {source.name}</Text>{current ? <Text color="textMuted">Current: {current}</Text> : null}<View style={{ width: 2, height: 20, backgroundColor: theme.colors.primary }} /><Text variant="bodyStrong">{target.name}</Text><Text color="textMuted">{target.catalog} · {target.store}</Text><Text color="textMuted">Proposed link only</Text></View> : null}</View>;
}
