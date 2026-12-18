// components/UpdatePrompt.jsx
// "A new version is ready" card for passengers and drivers on an older app.
// Shown while config/app update.ask is 1 and this app's version is below
// update.minVersion (dashboard Settings > App update). "Update" opens the
// store page; "Not now" hides it until the app is next opened. Off, or no
// version known, means nothing shows.
import React, { useState } from "react";
import { View, StyleSheet, Linking, Platform } from "react-native";
import Constants from "expo-constants";
import { Text } from "./ui/Text";
import { COLORS, SPACE, TYPE, RADIUS, Button } from "./ui/kit";
import { useAppConfig, updateWanted } from "../utils/appConfig";

const STORE = Platform.select({
  ios: ["itms-apps://apps.apple.com/app/id6839563812", "https://apps.apple.com/app/id6839563812"],
  default: ["market://details?id=com.takearoute.app", "https://play.google.com/store/apps/details?id=com.takearoute.app"],
});

function appVersion() {
  try {
    return Constants?.expoConfig?.version || "";
  } catch {
    return "";
  }
}

function openStore() {
  Linking.openURL(STORE[0]).catch(() => Linking.openURL(STORE[1]).catch(() => {}));
}

export default function UpdatePrompt() {
  const config = useAppConfig();
  const [hidden, setHidden] = useState(false);
  if (hidden || !updateWanted(appVersion(), config)) return null;
  return (
    <View style={styles.backdrop} accessibilityViewIsModal>
      <View style={styles.card}>
        <Text style={[TYPE.heading, styles.title]}>A new version of Take A Route is ready</Text>
        <Text style={[TYPE.body, styles.body]}>
          Update the app to keep everything working as it should. It only takes a moment.
        </Text>
        <Button title="Update" onPress={openStore} />
        <Button title="Not now" variant="ghost" onPress={() => setHidden(true)} style={{ marginTop: SPACE[2] }} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: "rgba(11,15,26,0.55)",
    justifyContent: "center",
    padding: 24,
    zIndex: 1000,
    elevation: 30,
  },
  card: { backgroundColor: COLORS.white, borderRadius: RADIUS.lg, padding: 24 },
  title: { color: COLORS.ink, marginBottom: 8 },
  body: { color: COLORS.inkSoft, marginBottom: 20 },
});
