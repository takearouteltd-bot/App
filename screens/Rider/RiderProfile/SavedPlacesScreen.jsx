import React, { useState, useEffect } from "react";
import {
  View,
  StyleSheet,
  TouchableOpacity,
  Modal,
} from "react-native";
import { Text } from "../../../components/ui/Text";
import { Alert, AlertHost } from "../../../components/ui/alert";
import { Ionicons } from "@expo/vector-icons";
import { useNavigation } from "@react-navigation/native";
import {
  doc,
  collection,
  updateDoc,
  deleteDoc,
  onSnapshot,
  serverTimestamp,
} from "firebase/firestore";
import { auth, db } from "../../../config/firebase";
import {
  COLORS,
  TYPE,
  SPACE,
  Screen,
  ScreenHeader,
  Section,
  Card,
  RowGroup,
  Button,
  Chip,
  Field,
  EmptyState,
  SkeletonList,
  FadeIn,
} from '../../../components/ui/kit';
import { haptics } from '../../../utils/haptics';

const PLACE_TYPES = {
  home: { icon: "home", label: "Home" },
  work: { icon: "briefcase", label: "Work" },
  other: { icon: "location", label: "Saved" },
};

export default function SavedPlacesScreen() {
  const navigation = useNavigation();
  const user = auth.currentUser;

  const [places, setPlaces] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  // Edit modal state
  const [editModalVisible, setEditModalVisible] = useState(false);
  const [editingPlace, setEditingPlace] = useState(null);
  const [editName, setEditName] = useState("");
  const [editType, setEditType] = useState("other");

  // Real-time listener
  useEffect(() => {
    if (!user) {
      navigation.goBack();
      return;
    }

    const placesRef = collection(db, "riders", user.uid, "savedPlaces");
    const unsubscribe = onSnapshot(
      placesRef,
      (snapshot) => {
        const placesList = snapshot.docs.map((doc) => ({
          id: doc.id,
          ...doc.data(),
        }));
        // Sort: home first, then work, then others
        placesList.sort((a, b) => {
          const order = { home: 0, work: 1, other: 2 };
          return (order[a.type] ?? 2) - (order[b.type] ?? 2);
        });
        setPlaces(placesList);
        setFailed(false);
        setLoading(false);
      },
      (error) => {
        console.error("Snapshot error:", error);
        setFailed(true);
        setLoading(false);
      }
    );

    return unsubscribe;
  }, [user]);

  const handleAddPlace = (type) => {
    navigation.navigate("MapPicker", {
      placeType: type,
      existingTypes: places.map((p) => p.type),
    });
  };

  const openEditModal = (place) => {
    setEditingPlace(place);
    setEditName(place.name);
    setEditType(place.type);
    setEditModalVisible(true);
  };

  const handleUpdatePlace = async () => {
    if (!editName.trim()) {
      Alert.alert("Name needed", "Give this place a name.");
      return;
    }

    setSaving(true);
    try {
      const placeDoc = doc(db, "riders", user.uid, "savedPlaces", editingPlace.id);
      await updateDoc(placeDoc, {
        name: editName.trim(),
        type: editType,
        updatedAt: serverTimestamp(),
      });
      haptics.success();
      setEditModalVisible(false);
    } catch (error) {
      console.error("Update error:", error);
      haptics.error();
      Alert.alert("Not saved", "Your changes were not saved. Check your connection and try again.");
    } finally {
      setSaving(false);
    }
  };

  const handleDeletePlace = (place) => {
    Alert.alert("Delete this place?", `Remove "${place.name}" from your saved places?`, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: async () => {
          try {
            const placeDoc = doc(db, "riders", user.uid, "savedPlaces", place.id);
            await deleteDoc(placeDoc);
          } catch (error) {
            haptics.error();
            Alert.alert("Not deleted", "Check your connection and try again.");
          }
        },
      },
    ]);
  };

  const getPlaceStyle = (type) => PLACE_TYPES[type] || PLACE_TYPES.other;

  const hasHome = places.some((p) => p.type === "home");
  const hasWork = places.some((p) => p.type === "work");

  if (loading) {
    return (
      <Screen>
        <SkeletonList count={3} lines={2} />
      </Screen>
    );
  }

  return (
    <Screen>
        <ScreenHeader title="Saved places" />

        {(!hasHome || !hasWork) && (
          <View style={styles.quickAdd}>
            {!hasHome && (
              <Button title="Add home" icon="home-outline" variant="secondary" size="small" onPress={() => handleAddPlace("home")} />
            )}
            {!hasWork && (
              <Button title="Add work" icon="briefcase-outline" variant="secondary" size="small" onPress={() => handleAddPlace("work")} />
            )}
          </View>
        )}

        <Section>
          {places.length === 0 ? (
            failed ? (
              <EmptyState
                icon="cloud-offline-outline"
                title="Your places could not load"
                body="Check your connection, then open this screen again."
              />
            ) : (
              <EmptyState
                icon="location-outline"
                title="No saved places"
                body="Save home, work or places you often go, so you can pick them in one tap when booking."
              />
            )
          ) : (
            <FadeIn>
            <RowGroup
              items={places.map((place) => {
                const style = getPlaceStyle(place.type);
                return {
                  key: place.id,
                  icon: style.icon,
                  iconColor: COLORS.midnight,
                  title: place.name,
                  detail: place.address,
                  onPress: () => openEditModal(place),
                  right: (
                    <TouchableOpacity
                      style={styles.deleteBtn}
                      onPress={() => handleDeletePlace(place)}
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                      accessibilityRole="button"
                      accessibilityLabel={`Delete ${place.name}`}
                    >
                      <Ionicons name="trash-outline" size={18} color={COLORS.red} />
                    </TouchableOpacity>
                  ),
                };
              })}
            />
            </FadeIn>
          )}
        </Section>

        <Button title="Add a new place" icon="add" style={{ marginTop: SPACE[5] }} onPress={() => handleAddPlace("other")} />

      {/* Edit Modal */}
      <Modal
        visible={editModalVisible}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setEditModalVisible(false)}
      >
        <Screen contentStyle={{ paddingHorizontal: 0 }}>
          <ScreenHeader
            compact
            title="Edit place"
            onBack={() => setEditModalVisible(false)}
            right={<Button title="Save" size="small" onPress={handleUpdatePlace} loading={saving} disabled={saving} />}
          />

          <View style={{ paddingHorizontal: SPACE[5], paddingTop: SPACE[3] }}>
            <Card>
              <View style={styles.addressRow}>
                <Ionicons name="location" size={20} color={COLORS.limeInk} />
                <Text style={[TYPE.callout, { flex: 1 }]} numberOfLines={3}>
                  {editingPlace?.address}
                </Text>
              </View>
            </Card>

            <Field
              label="Place name"
              left="bookmark-outline"
              value={editName}
              onChangeText={setEditName}
              placeholder="Place name"
              style={{ marginTop: SPACE[5] }}
            />

            <Text style={styles.fieldLabel}>Place type</Text>
            <View style={styles.typeSelector}>
              {/* One Home and one Work, as when adding a place. */}
              {Object.entries(PLACE_TYPES)
                .filter(([key]) => key === "other" || !places.some((p) => p.id !== editingPlace?.id && p.type === key))
                .map(([key, config]) => (
                <Chip
                  key={key}
                  label={config.label}
                  icon={config.icon}
                  active={editType === key}
                  onPress={() => setEditType(key)}
                />
              ))}
            </View>
          </View>
        </Screen>
        <AlertHost />
      </Modal>
    </Screen>
  );
}

const styles = StyleSheet.create({
  quickAdd: { flexDirection: "row", gap: SPACE[3], marginTop: SPACE[4], flexWrap: "wrap" },
  deleteBtn: {
    width: 36, height: 36, borderRadius: 18,
    backgroundColor: COLORS.redSoft,
    alignItems: "center", justifyContent: "center",
  },
  addressRow: { flexDirection: "row", alignItems: "flex-start", gap: SPACE[3] },
  // Matches the kit's Field label above it.
  fieldLabel: { ...TYPE.small, fontWeight: "700", color: COLORS.inkSoft, marginBottom: SPACE[2] },
  typeSelector: { flexDirection: "row", gap: SPACE[2], flexWrap: "wrap" },
});
