import React, { useEffect, useState } from "react";
import { View, StyleSheet, RefreshControl, Linking } from "react-native";
import { Text } from "../../../components/ui/Text";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { getAuth } from "firebase/auth";
import { doc, getDoc, getFirestore, updateDoc } from "firebase/firestore";
import {
  COLORS, TYPE, SPACE, RADIUS,
  Screen, ScreenHeader, Section, Card, RowGroup, StatRow, StatusPill, SkeletonList, Banner, Button, FadeIn,
} from '../../../components/ui/kit';
import { Alert } from '../../../components/ui/alert';
import CarColourPicker from '../../../components/driver/CarColourPicker';
import { haptics } from '../../../utils/haptics';
import { VEHICLE_CLASSES } from '../../../constants/vehicleClasses';

// The one class table the app matches jobs with, plus an icon per class.
const CLASS_ICONS = {
  RouteMini: "car-hatchback",
  RouteXL: "van-passenger",
  RouteExecutive: "car-side",
  RouteWheelchair: "wheelchair-accessibility",
};

const formatValue = (value, fallback = "Not provided") => {
  if (value === undefined || value === null || value === "") return fallback;
  return String(value);
};

export default function VehicleInformationScreen({ navigation }) {
  const auth = getAuth();
  const db = getFirestore();
  const user = auth.currentUser;

  const [driver, setDriver] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);
  const [colour, setColour] = useState('');
  const [savingColour, setSavingColour] = useState(false);

  const fetchVehicleInfo = async () => {
    if (!user?.uid) {
      setLoading(false);
      setRefreshing(false);
      return;
    }

    try {
      const driverRef = doc(db, "drivers", user.uid);
      const snap = await getDoc(driverRef);
      if (snap.exists()) {
        setDriver(snap.data());
      } else {
        setDriver(null);
      }
      setFailed(false);
    } catch (error) {
      console.error("Error fetching vehicle information:", error);
      setFailed(true);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    fetchVehicleInfo();
  }, [user?.uid]);

  // Asked once of drivers who joined before sign-up asked for it. After that
  // only the office changes it (firestore.rules driverAddsColour).
  const saveColour = async () => {
    if (!colour || !user?.uid) return;
    setSavingColour(true);
    try {
      await updateDoc(doc(db, "drivers", user.uid), { vehicleColor: colour });
      haptics.success();
      setDriver((d) => ({ ...d, vehicleColor: colour }));
    } catch (error) {
      console.log("Car colour not saved:", error);
      haptics.error();
      Alert.alert("Not saved", "Check your connection and try again.");
    } finally {
      setSavingColour(false);
    }
  };

  const onRefresh = () => {
    setRefreshing(true);
    fetchVehicleInfo();
  };

  const make = driver?.vehicleMake || driver?.make;
  const model = driver?.vehicleModel || driver?.model;
  const makeModel = driver?.makeModel || [make, model].filter(Boolean).join(" ");
  const registration = driver?.registrationNumber || driver?.plateNumber;
  const year = driver?.vehicleYear || driver?.year;
  // Cars approved as Plus or Eco (no longer offered) count as Normal.
  const rawType = driver?.vehicleType || driver?.bodyType;
  const type = rawType === "RoutePlus" || rawType === "RouteEco" ? "RouteMini" : rawType;
  const typeMeta = VEHICLE_CLASSES.find((c) => c.id === type) || null;
  const seats = driver?.seats || driver?.vehicleSeats || typeMeta?.seats;
  const heroIcon = CLASS_ICONS[type] || "car-sport";
  const heroLabel = typeMeta?.label || "Vehicle category not set";
  const heroDescription =
    typeMeta?.description || "No ride category set. Email support to add one.";

  if (loading) {
    return (
      <Screen>
        <SkeletonList count={3} lines={3} />
      </Screen>
    );
  }

  return (
    <Screen
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={COLORS.midnight} colors={[COLORS.midnight]} />
      }
    >
      <ScreenHeader title="Vehicle information" onBack={() => navigation.goBack()} />

      {failed ? (
        <View style={{ marginTop: SPACE[4] }}>
          <Banner
            tone="warning"
            title="Your vehicle details did not load"
            body="Check your connection, then pull down to try again."
          />
        </View>
      ) : null}

      <FadeIn>
      <Card tone="dark" style={styles.hero}>
        <View style={styles.heroTopRow}>
          <View style={styles.heroIconWrap}>
            <MaterialCommunityIcons name={heroIcon} size={30} color={COLORS.lime} />
          </View>
          <View style={styles.heroBadge}>
            <Text style={styles.heroBadgeText} numberOfLines={1}>{heroLabel}</Text>
          </View>
        </View>
        <Text style={styles.heroTitle} numberOfLines={2}>{formatValue(makeModel, "Vehicle not set")}</Text>
        <Text style={styles.heroSubtitle} numberOfLines={1}>{formatValue(registration, "No registration added")}</Text>
        <Text style={styles.heroDescription}>{heroDescription}</Text>
        <StatRow
          tone="onDark"
          style={styles.heroStats}
          items={[
            { value: formatValue(seats, "-"), label: "Seats" },
            { value: formatValue(year, "-"), label: "Year" },
            { value: driver?.approved ? "Live" : driver?.onboardingStatus === "rejected" ? "Declined" : "Review", label: "Status" },
          ]}
        />
      </Card>

      {driver && !driver.vehicleColor ? (
        <Section title="What colour is your car?">
          <Card>
            <Text style={[TYPE.small, { marginBottom: SPACE[4] }]}>
              Passengers look for it when you arrive. Pick the closest one.
            </Text>
            <CarColourPicker value={colour} onChange={setColour} />
            <Button
              title={colour ? `Save ${colour.toLowerCase()}` : "Save"}
              onPress={saveColour}
              disabled={!colour}
              loading={savingColour}
              style={{ marginTop: SPACE[4] }}
            />
          </Card>
        </Section>
      ) : null}

      <Section title="Ride category">
        <Card>
          <View style={styles.categoryHeader}>
            <View style={styles.categoryIconWrap}>
              <MaterialCommunityIcons name={heroIcon} size={22} color={COLORS.midnight} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={TYPE.subhead}>{heroLabel}</Text>
              <Text style={[TYPE.small, { marginTop: 2 }]}>{heroDescription}</Text>
            </View>
          </View>
          <View style={styles.categoryFooter}>
            <Text style={styles.categoryFooterText}>
              Best for {formatValue(seats, "4")} passengers
            </Text>
          </View>
        </Card>
      </Section>

      <Section title="Vehicle details">
        <RowGroup
          items={[
            { icon: "car-outline", iconColor: COLORS.midnight, title: "Make and model", detail: formatValue(makeModel) },
            { icon: "color-palette-outline", iconColor: COLORS.midnight, title: "Colour", detail: formatValue(driver?.vehicleColor) },
            { icon: "card-outline", iconColor: COLORS.midnight, title: "Registration", detail: formatValue(registration) },
            { icon: "calendar-outline", iconColor: COLORS.midnight, title: "Year", detail: formatValue(year) },
            { icon: "pricetag-outline", iconColor: COLORS.midnight, title: "Ride category", detail: formatValue(heroLabel) },
            { icon: "people-outline", iconColor: COLORS.midnight, title: "Seats", detail: formatValue(seats) },
          ]}
        />
      </Section>

      <Section title="Status">
        <Card>
          <StatusPill
            status={driver?.approved ? "approved" : driver?.onboardingStatus === "rejected" ? "rejected" : "pending"}
            label={driver?.approved ? "Approved vehicle" : driver?.onboardingStatus === "rejected" ? "Not approved" : "Waiting for review"}
            dot
          />
          <Text style={[TYPE.body, { color: COLORS.muted, marginTop: SPACE[3] }]}>
            Changed vehicle? Email{" "}
            <Text
              style={{ color: COLORS.midnight, fontWeight: "700", textDecorationLine: "underline" }}
              accessibilityRole="link"
              onPress={() => Linking.openURL("mailto:support@takearoute.ltd?subject=Change%20my%20vehicle").catch(() => {})}
            >
              support@takearoute.ltd
            </Text>
            {" "}and we will update it once the new documents are checked. These details cannot be edited here.
          </Text>
        </Card>
      </Section>
      </FadeIn>
    </Screen>
  );
}

const styles = StyleSheet.create({
  hero: { marginTop: SPACE[4] },
  heroTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: SPACE[4],
  },
  heroIconWrap: {
    width: 60,
    height: 60,
    borderRadius: 30,
    backgroundColor: COLORS.midnightSoft,
    justifyContent: "center",
    alignItems: "center",
  },
  heroBadge: {
    flexShrink: 1,
    marginLeft: SPACE[3],
    backgroundColor: COLORS.lime,
    paddingHorizontal: SPACE[3],
    paddingVertical: SPACE[2],
    borderRadius: RADIUS.pill,
  },
  heroBadgeText: { ...TYPE.caption, color: COLORS.midnight, fontWeight: "800" },
  heroTitle: { ...TYPE.heading, color: COLORS.white },
  heroSubtitle: { ...TYPE.callout, color: COLORS.lime, marginTop: SPACE[1] },
  heroDescription: { ...TYPE.small, color: COLORS.onDark, marginTop: SPACE[2] },
  heroStats: { marginTop: SPACE[5], justifyContent: "space-between" },
  categoryHeader: { flexDirection: "row", alignItems: "center", gap: SPACE[3] },
  categoryIconWrap: {
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: COLORS.limeSoft,
    justifyContent: "center",
    alignItems: "center",
  },
  categoryFooter: {
    marginTop: SPACE[4],
    paddingTop: SPACE[4],
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: COLORS.line,
  },
  categoryFooterText: { ...TYPE.label, color: COLORS.limeInk },
});
