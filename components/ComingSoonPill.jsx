// components/ComingSoonPill.jsx
// A small message floating at the top of every screen, for passengers and
// drivers, while config/app launch.comingSoon is 1. Its words are
// launch.message (dashboard Settings > App banner), "Launching soon" when
// none are written. It never takes a tap: everything under it still works.
// Changed or switched off with no app update.
import React from "react";
import { View, StyleSheet } from "react-native";
import { initialWindowMetrics } from "react-native-safe-area-context";
import { Text } from "./ui/Text";
import { COLORS } from "./ui/kit";
import { useAppConfig, comingSoonShown } from "../utils/appConfig";

export default function ComingSoonPill() {
  const config = useAppConfig();
  if (!comingSoonShown(config)) return null;
  const message = config.launch.message;
  const top = (initialWindowMetrics?.insets?.top || 24) + 4;
  return (
    <View pointerEvents="none" style={[styles.wrap, { top }]}>
      <View style={styles.pill} accessibilityRole="text" accessibilityLabel={message}>
        <View style={styles.dot} />
        <Text style={styles.label} numberOfLines={2}>{message}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: "absolute", left: 0, right: 0, alignItems: "center", paddingHorizontal: 24, zIndex: 999, elevation: 20 },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: COLORS.midnight,
    borderRadius: 16,
    maxWidth: "100%",
    paddingHorizontal: 12,
    paddingVertical: 5,
    shadowColor: "#000",
    shadowOpacity: 0.2,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
  },
  dot: { width: 7, height: 7, borderRadius: 4, backgroundColor: COLORS.lime, marginRight: 7 },
  label: { color: COLORS.lime, fontSize: 12, fontWeight: "700", letterSpacing: 0.3, flexShrink: 1, textAlign: "center" },
});
