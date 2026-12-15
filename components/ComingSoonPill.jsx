// components/ComingSoonPill.jsx
// A small "Launching soon" tab floating at the top of every screen, for
// passengers and drivers, while config/app launch.comingSoon is 1 (dashboard
// Settings > Launching soon). It never takes a tap: everything under it
// still works. Switched off at launch with no app update.
import React from "react";
import { View, StyleSheet } from "react-native";
import { initialWindowMetrics } from "react-native-safe-area-context";
import { Text } from "./ui/Text";
import { COLORS } from "./ui/kit";
import { useAppConfig, comingSoonShown } from "../utils/appConfig";

export default function ComingSoonPill() {
  const config = useAppConfig();
  if (!comingSoonShown(config)) return null;
  const top = (initialWindowMetrics?.insets?.top || 24) + 4;
  return (
    <View pointerEvents="none" style={[styles.wrap, { top }]}>
      <View style={styles.pill} accessibilityRole="text" accessibilityLabel="Launching soon">
        <View style={styles.dot} />
        <Text style={styles.label}>Launching soon</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: "absolute", left: 0, right: 0, alignItems: "center", zIndex: 999, elevation: 20 },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: COLORS.midnight,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 5,
    shadowColor: "#000",
    shadowOpacity: 0.2,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
  },
  dot: { width: 7, height: 7, borderRadius: 4, backgroundColor: COLORS.lime, marginRight: 7 },
  label: { color: COLORS.lime, fontSize: 12, fontWeight: "700", letterSpacing: 0.3 },
});
