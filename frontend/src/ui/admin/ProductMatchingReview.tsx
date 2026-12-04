import type { ReactNode } from "react";
import { ScrollView, View } from "react-native";
import { useTheme } from "@/src/providers";

export function ProductMatchingReview({
  height,
  children,
  footer,
}: {
  height: number;
  children: ReactNode;
  footer: ReactNode;
}) {
  const theme = useTheme();
  return (
    <View style={{ maxHeight: height * 0.72, flexShrink: 1, minHeight: 0, gap: theme.spacing.sm }}>
      <ScrollView
        style={{ maxHeight: height * 0.48, flexGrow: 0, flexShrink: 1, minHeight: 0 }}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ gap: theme.spacing.sm, paddingBottom: theme.spacing.sm }}
      >
        {children}
      </ScrollView>
      <View style={{ flexShrink: 0, gap: theme.spacing.sm, borderTopWidth: 1, borderColor: theme.colors.border, paddingTop: theme.spacing.sm }}>
        {footer}
      </View>
    </View>
  );
}
