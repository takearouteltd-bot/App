import React, { useEffect, useState } from "react";
import {
  View,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  KeyboardAvoidingView,
  Platform,
  Image,
} from "react-native";
import { Text } from "../../components/ui/Text";
import { Alert } from "../../components/ui/alert";
import { Ionicons } from "@expo/vector-icons";
import * as ImagePicker from "expo-image-picker";

import { auth, db, storage } from "../../config/firebase";
import { doc, getDoc, updateDoc } from "firebase/firestore";
import { ref, uploadBytes, getDownloadURL } from "firebase/storage";
import { uriToBlob } from "../../helpers/uploadPicker";
import {
  COLORS,
  SPACE,
  TYPE,
  Button,
  Field,
  Footer,
  Screen,
  ScreenHeader,
} from '../../components/ui/kit';

import { confirmLeaveSignup } from "../../utils/leaveSignup";
import { useAppConfig } from "../../utils/appConfig";
import { referralsEnabled, applyReferralCode } from "../../utils/referrals";
// Two steps: this one, then location.
const TOTAL_STEPS = 2;

export default function RiderProfileScreen({ navigation }) {
  const [currentStep] = useState(1);
  const [fullName, setFullName] = useState("");
  const [profileImage, setProfileImage] = useState(null);
  // A photo already saved on the record, kept unless a new one uploads.
  const [savedImageURL, setSavedImageURL] = useState(null);
  const [loading, setLoading] = useState(false);
  // Phone sign-ups have no address for receipts. Optional, like the photo.
  const askEmail = !auth.currentUser?.email;
  const [email, setEmail] = useState("");
  // A friend's invite code (functions/referrals.js), only while it is on.
  const appConfig = useAppConfig();
  const askInvite = referralsEnabled(appConfig);
  const [inviteCode, setInviteCode] = useState("");

  const isFormValid = fullName.trim().length > 0;

  // Someone coming back to this step sees what they already entered.
  useEffect(() => {
    const uid = auth.currentUser?.uid;
    if (!uid) return;
    getDoc(doc(db, "riders", uid))
      .then((snap) => {
        if (!snap.exists()) return;
        const data = snap.data();
        if (data.fullName) setFullName((current) => current || data.fullName);
        if (data.email) setEmail((current) => current || data.email);
        if (data.profileImage) {
          setSavedImageURL(data.profileImage);
          setProfileImage((current) => current || data.profileImage);
        }
      })
      .catch(() => {});
  }, []);

  // 📸 Pick image
  const pickImage = async () => {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();

    if (!permission.granted) {
      Alert.alert("Permission required", "Please allow access to upload a photo.");
      return;
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      quality: 0.7,
      allowsEditing: true,
      aspect: [1, 1],
    });

    if (!result.canceled) {
      setProfileImage(result.assets[0].uri);
    }
  };

  // ☁️ Upload image
  const uploadImage = async (uri, uid) => {
    try {
      const blob = await uriToBlob(uri);

      const imageRef = ref(storage, `riders/${uid}/profile.jpg`);
      await uploadBytes(imageRef, blob, { contentType: "image/jpeg" });
      blob.close?.();

      return await getDownloadURL(imageRef);
    } catch (error) {
      console.log("Image upload error:", error);
      return null;
    }
  };

  // 👉 Continue
  const handleContinue = async () => {
    if (!isFormValid) return;

    const receiptEmail = askEmail ? email.trim() : "";
    if (receiptEmail && !/^\S+@\S+\.\S+$/.test(receiptEmail)) {
      Alert.alert("Check your email", "That doesn't look like an email address. Fix it, or leave it blank to carry on.");
      return;
    }

    setLoading(true);

    try {
      const user = auth.currentUser;

      if (!user) {
        Alert.alert("Error", "User not authenticated.");
        return;
      }

      const uid = user.uid;

      let profileImageURL = savedImageURL;

      // A newly picked photo (a local file, not the saved URL).
      if (profileImage && profileImage !== savedImageURL) {
        profileImageURL = await uploadImage(profileImage, uid);
        if (!profileImageURL) {
          profileImageURL = savedImageURL;
          Alert.alert(
            "Photo not uploaded",
            "Your photo could not be uploaded, so we have carried on without it. You can add one later from your profile."
          );
        }
      }

      // 🔥 SAFE UPDATE (no overwrite)
      await updateDoc(doc(db, "riders", uid), {
        fullName: fullName.trim(),
        profileImage: profileImageURL || null,
        onBoardingStep: 'location',
        ...(receiptEmail ? { email: receiptEmail } : {}),
      });

      console.log("✅ Rider profile updated");

      // An invite code that doesn't work never stops sign-up.
      if (askInvite && inviteCode.trim()) {
        try {
          await applyReferralCode(inviteCode);
        } catch (codeError) {
          Alert.alert(
            "Invite code not added",
            `${codeError?.message || "That code could not be used."} You can try again from Profile > Invite friends.`
          );
        }
      }

      // 👉 Move to next onboarding step
      navigation.navigate("EnableLocation");

    } catch (error) {
      console.log("Firestore error:", error);
      Alert.alert("Error", error.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <Screen scroll={false}>
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === "ios" ? "padding" : "height"}
      >
        <ScrollView
          contentContainerStyle={styles.container}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <ScreenHeader
            title="Create Your Profile"
            subtitle={`Step ${currentStep} of ${TOTAL_STEPS}`}
            onBack={() => (navigation.canGoBack() ? navigation.goBack() : confirmLeaveSignup())}
          />

          {/* Progress */}
          <View style={styles.progress} accessibilityLabel={`Step ${currentStep} of ${TOTAL_STEPS}`}>
            {Array.from({ length: TOTAL_STEPS }).map((_, i) => (
              <View
                key={i}
                style={[styles.segment, i < currentStep && styles.segmentDone]}
              />
            ))}
          </View>

          {/* Photo */}
          <View style={styles.photoContainer}>
            <TouchableOpacity
              style={styles.photoCircle}
              onPress={pickImage}
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityLabel={profileImage ? "Change profile photo" : "Add a profile photo"}
            >
              {profileImage ? (
                <Image source={{ uri: profileImage }} style={styles.photo} />
              ) : (
                <Ionicons name="camera-outline" size={34} color={COLORS.muted} />
              )}
              <View style={styles.photoBadge}>
                <Ionicons name={profileImage ? "pencil" : "add"} size={16} color={COLORS.midnight} />
              </View>
            </TouchableOpacity>
            <Text style={styles.photoText}>Profile photo (optional)</Text>
          </View>

          {/* Name */}
          <Field
            label="Full Name"
            left="person-outline"
            placeholder="Enter your full name"
            value={fullName}
            onChangeText={setFullName}
          />

          {askEmail ? (
            <Field
              label="Email (optional)"
              left="mail-outline"
              placeholder="you@example.com"
              value={email}
              onChangeText={setEmail}
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              hint="So we can send you your trip receipts."
            />
          ) : (
            <Text style={TYPE.small}>
              You can add a phone number later from your profile, so your driver can call you.
            </Text>
          )}

          {askInvite ? (
            <Field
              label="Invite code (optional)"
              left="gift-outline"
              placeholder="From a friend"
              value={inviteCode}
              onChangeText={setInviteCode}
              autoCapitalize="characters"
              autoCorrect={false}
              maxLength={12}
              style={{ marginTop: SPACE[4] }}
              hint="Get ride credit after your first trip paid by card."
            />
          ) : null}
        </ScrollView>

        <Footer>
          <Button
            title={loading ? "Saving..." : "Continue"}
            disabled={!isFormValid}
            loading={loading}
            onPress={handleContinue}
          />
        </Footer>
      </KeyboardAvoidingView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { padding: SPACE[5], paddingBottom: SPACE[8] },

  progress: { flexDirection: "row", gap: 6, marginTop: SPACE[4], marginBottom: SPACE[7] },
  segment: { flex: 1, height: 5, borderRadius: 3, backgroundColor: COLORS.line },
  segmentDone: { backgroundColor: COLORS.midnight },

  photoContainer: { alignItems: "center", marginBottom: SPACE[7] },
  photoCircle: {
    width: 116,
    height: 116,
    borderRadius: 58,
    backgroundColor: COLORS.fill,
    justifyContent: "center",
    alignItems: "center",
  },
  photo: { width: "100%", height: "100%", borderRadius: 58 },
  photoBadge: {
    position: "absolute", right: 0, bottom: 0,
    width: 34, height: 34, borderRadius: 17,
    backgroundColor: COLORS.lime,
    borderWidth: 3, borderColor: COLORS.surface,
    alignItems: "center", justifyContent: "center",
  },
  photoText: { ...TYPE.small, marginTop: SPACE[3] },
});
