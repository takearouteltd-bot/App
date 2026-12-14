import React, { useEffect, useState, useRef, useCallback } from 'react';
import {
  View,
  StyleSheet,
  TouchableOpacity,
  SafeAreaView,
  ActivityIndicator,
  Animated,
  Easing,
} from 'react-native';
import { Text } from '../../components/ui/Text';
import MapView, { Marker, PROVIDER_GOOGLE } from 'react-native-maps';
import * as Location from 'expo-location';
import { useNavigation, useFocusEffect, useRoute } from '@react-navigation/native';
import { Ionicons } from '@expo/vector-icons';
import { collection, query, where, onSnapshot } from 'firebase/firestore';
import { auth, db } from '../../config/firebase';
import {
  COLORS,
  TYPE,
  SPACE,
  RADIUS,
  SHADOW,
  Sheet,
  IconButton,
  Chip,
  Button,
  isCoord,
} from '../../components/ui/kit';
import { ACTIVE_RIDE_STATUSES } from '../../utils/modeSwitch';
import CarMarker from '../../components/CarMarker';
import { bookedPickupMs, ukWhen } from '../../utils/bookLater';
import { GOOGLE_MAPS_API_KEY } from '../../config/maps';
import { PASSENGER_MAP_STYLE } from '../../utils/passengerMapStyle';

// Nearby cars: free drivers within this distance of the pickup, whose phone
// has reported in recently (a driver whose app was closed mid-shift drops off
// after this long rather than lingering as a ghost car).
const NEARBY_KM = 5;
const NEARBY_FRESH_MS = 5 * 60 * 1000;
const NEARBY_MAX = 25;

function kmBetween(a, b) {
  const R = 6371;
  const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
  const dLng = ((b.longitude - a.longitude) * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.latitude * Math.PI) / 180) * Math.cos((b.latitude * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
import { Alert } from '../../components/ui/alert';


// What the banner says about a trip that is already running.
const RIDE_LABEL = {
  searching: { title: 'Finding your driver', detail: 'This usually takes under a minute.' },
  accepted: { title: 'Driver on the way', detail: 'Tap to follow them to your pickup.' },
  arrived: { title: 'Your driver has arrived', detail: 'Meet them at the pickup point.' },
  ongoing: { title: 'On your way', detail: 'Tap to follow your route.' },
};

export default function HomeScreen() {
  const navigation = useNavigation();
  const route = useRoute();
  const mapRef = useRef(null);
  const slideAnim = useRef(new Animated.Value(120)).current;

  const [location, setLocation] = useState(null);
  const [region, setRegion] = useState(null);
  const [address, setAddress] = useState('');
  const [loadingLocation, setLoadingLocation] = useState(true);
  const [locationDenied, setLocationDenied] = useState(false);
  // GPS never answered (indoors, off, or the phone is slow to get a fix).
  const [locationFailed, setLocationFailed] = useState(false);
  const [savedPlaces, setSavedPlaces] = useState([]);
  const [activeRide, setActiveRide] = useState(null);
  // A pin the passenger dropped themselves, which overrides GPS as the pickup.
  const [pinnedPickup, setPinnedPickup] = useState(null);
  const [nearbyCars, setNearbyCars] = useState([]);
  // Rides booked for later, not yet sent out (functions/bookLater.js).
  const [booked, setBooked] = useState([]);

  /* The sheet always stays up: it no longer slides down when the map is
     dragged or the sheet is pulled. */

  // The sheet rises once, on first paint.
  useEffect(() => {
    Animated.timing(slideAnim, {
      toValue: 0,
      duration: 420,
      useNativeDriver: true,
      easing: Easing.out(Easing.cubic),
    }).start();
  }, [slideAnim]);

  useEffect(() => {
    getCurrentLocation();
  }, []);

  /* Coming back from the map picker. The pin wins over GPS until they clear
     it, because they chose it deliberately. */
  useEffect(() => {
    const picked = route.params?.pickedPickup;
    if (!isCoord(picked)) return;
    setPinnedPickup(picked);
    setRegion({ ...picked, latitudeDelta: 0.005, longitudeDelta: 0.005 });
    mapRef.current?.animateToRegion(
      { ...picked, latitudeDelta: 0.005, longitudeDelta: 0.005 },
      400
    );
    navigation.setParams({ pickedPickup: undefined });
  }, [route.params?.pickedPickup, navigation]);

  /* A trip already in progress. Shown at the top of the sheet rather than
     taking over the screen, so the map and the rest of the app stay usable. */
  useFocusEffect(
    useCallback(() => {
      if (!auth.currentUser) return undefined;

      const ridesQuery = query(
        collection(db, 'rides'),
        where('riderId', '==', auth.currentUser.uid),
        where('status', 'in', ACTIVE_RIDE_STATUSES)
      );

      return onSnapshot(
        ridesQuery,
        (snapshot) => {
          const ride = snapshot.docs[0];
          setActiveRide(ride ? { id: ride.id, ...ride.data() } : null);
        },
        (error) => {
          if (error.code === 'permission-denied') return;
          console.error('Active ride listener error:', error);
        }
      );
    }, [])
  );

  useFocusEffect(
    useCallback(() => {
      if (!auth.currentUser) return undefined;
      return onSnapshot(
        query(
          collection(db, 'rides'),
          where('riderId', '==', auth.currentUser.uid),
          where('status', '==', 'scheduled')
        ),
        (snapshot) =>
          setBooked(
            snapshot.docs
              .map((d) => ({ id: d.id, ...d.data() }))
              .map((r) => ({ ...r, at: r.pickupAt?.toMillis?.() || 0 }))
              .sort((a, b) => a.at - b.at)
          ),
        () => setBooked([])
      );
    }, [])
  );

  useFocusEffect(
    useCallback(() => {
      if (!auth.currentUser) return undefined;

      const placesRef = collection(db, 'riders', auth.currentUser.uid, 'savedPlaces');
      return onSnapshot(
        placesRef,
        (snapshot) => {
          // Home and Work first: only the first three are shown.
          const order = { home: 0, work: 1 };
          setSavedPlaces(
            snapshot.docs
              .map((d) => ({ id: d.id, ...d.data() }))
              .sort((a, b) => (order[a.type] ?? 2) - (order[b.type] ?? 2))
          );
        },
        (error) => {
          if (error.code === 'permission-denied') return;
        }
      );
    }, [])
  );

  /* Free drivers nearby, from their anonymous public positions (nearbyCars,
     no driver id, rounded to about 100 m), never from the driver records. */
  useFocusEffect(
    useCallback(() => {
      if (!auth.currentUser) return undefined;
      return onSnapshot(
        query(collection(db, 'nearbyCars'), where('online', '==', true)),
        (snapshot) =>
          setNearbyCars(
            snapshot.docs.map((d) => {
              const data = d.data();
              return {
                id: d.id,
                latitude: data.latitude,
                longitude: data.longitude,
                heading: data.heading,
                updatedAt: data.updatedAt?.toMillis?.() || 0,
              };
            })
          ),
        () => setNearbyCars([])
      );
    }, [])
  );

  const getCurrentLocation = async () => {
    let gpsTimer = null;
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== 'granted') {
        setLocationDenied(true);
        setLoadingLocation(false);
        return;
      }

      // Stop saying "Finding you…" after a while; a late fix still applies.
      gpsTimer = setTimeout(() => {
        setLocationFailed(true);
        setLoadingLocation(false);
      }, 12000);

      const loc = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.Balanced,
      });
      clearTimeout(gpsTimer);

      const coords = { latitude: loc.coords.latitude, longitude: loc.coords.longitude };
      setLocation(coords);
      setLocationFailed(false);
      setRegion({ ...coords, latitudeDelta: 0.005, longitudeDelta: 0.005 });
      setLoadingLocation(false);
      await getFullAddress(coords.latitude, coords.longitude);
    } catch (error) {
      console.error('Location error:', error);
      setLocationFailed(true);
    } finally {
      clearTimeout(gpsTimer);
      setLoadingLocation(false);
    }
  };

  const getFullAddress = async (lat, lng) => {
    try {
      const response = await fetch(
        `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&key=${GOOGLE_MAPS_API_KEY}`
      );
      const data = await response.json();
      const result = data.results?.[0];
      if (!result) return;

      const part = (...types) =>
        result.address_components.find((c) => types.some((t) => c.types.includes(t)))?.long_name || '';
      const street = part('route', 'street_number');
      const locality = part('locality', 'postal_town');

      setAddress(street && locality ? `${street}, ${locality}` : result.formatted_address);
    } catch (error) {
      console.error('Geocode error:', error);
    }
  };

  const recenterMap = () => {
    if (!location || !mapRef.current) return;
    mapRef.current.animateToRegion({ ...location, latitudeDelta: 0.005, longitudeDelta: 0.005 }, 500);
  };

  // DestinationScreen takes the pickup point as `origin`, plus a `pickupType`
  // telling it whether that came from GPS or a saved place.
  const openDestinationSearch = (origin, pickupType = 'current') => {
    if (!origin) return;
    navigation.navigate('DestinationSearch', { origin, pickupType });
  };

  /* Where we will actually collect them: the pin they dropped if they dropped
     one, otherwise wherever the phone says they are. */
  const pickup = pinnedPickup
    ? { ...pinnedPickup, address: pinnedPickup.address || 'Pinned location' }
    : location
    ? { ...location, address: address || 'Current location' }
    : null;

  const centre = pickup || location;
  const carsToShow = centre
    ? nearbyCars
        .filter(
          (c) =>
            isCoord(c) &&
            Date.now() - c.updatedAt < NEARBY_FRESH_MS &&
            kmBetween(centre, c) <= NEARBY_KM
        )
        .slice(0, NEARBY_MAX)
    : [];

  const openPicker = () =>
    navigation.navigate('PickupPicker', { initial: pickup || location || null });

  const handleSearchPress = () => {
    if (!pickup) return;
    openDestinationSearch(pickup, pinnedPickup ? 'pinned' : 'current');
  };

  // A saved place is where they want to go. The pickup stays their current
  // location or dropped pin, and they go straight to the price. (It used to
  // become the pickup, which sent riders to the fare screen backwards.)
  const handleSavedPlacePress = (place) => {
    if (!isCoord(place)) return;
    if (!pickup) {
      Alert.alert(
        'Set your pickup first',
        'We could not find your location. Set your pickup on the map, then choose where you are going.',
        [{ text: 'Not now', style: 'cancel' }, { text: 'Set pickup', onPress: openPicker }]
      );
      return;
    }
    navigation.navigate('FareEstimation', {
      origin: pickup,
      destination: {
        latitude: place.latitude,
        longitude: place.longitude,
        description: place.name || place.address,
        address: place.address || place.name,
      },
    });
  };

  const placeIcon = (type) =>
    type === 'home' ? 'home' : type === 'work' ? 'briefcase' : 'bookmark';

  const baseRide = activeRide ? RIDE_LABEL[activeRide.status] || RIDE_LABEL.ongoing : null;
  // A ride booked for later that is now finding its driver says for when.
  const bookedAt = bookedPickupMs(activeRide);
  const ride = baseRide && bookedAt && activeRide.status !== 'ongoing'
    ? { ...baseRide, detail: `For your pickup ${ukWhen(bookedAt)}.` }
    : baseRide;

  return (
    <SafeAreaView style={styles.container}>
      {region ? (
        <MapView
          customMapStyle={PASSENGER_MAP_STYLE}
          ref={mapRef}
          provider={PROVIDER_GOOGLE}
          style={StyleSheet.absoluteFill}
          initialRegion={region}
          showsUserLocation={false}
          showsMyLocationButton={false}
          showsCompass={false}
          rotateEnabled={false}
          pitchEnabled={false}
          toolbarEnabled={false}
        >
          {carsToShow.map((car) => (
            <CarMarker
              key={car.id}
              coordinate={{ latitude: car.latitude, longitude: car.longitude }}
              heading={car.heading}
            />
          ))}

          {isCoord(pickup) ? (
            <Marker coordinate={pickup} anchor={{ x: 0.5, y: 0.5 }}>
              <View style={styles.marker}>
                <View style={styles.markerHalo} />
                <View style={styles.markerDot} />
              </View>
            </Marker>
          ) : null}
        </MapView>
      ) : (
        <View style={[StyleSheet.absoluteFill, styles.mapLoading]}>
          {loadingLocation ? <ActivityIndicator size="large" color={COLORS.primary} /> : null}
        </View>
      )}

      {/* Where we will pick you up. Tapping it opens the map so you can put the
          pin exactly where you are standing. */}
      <View style={styles.topBar}>
        <TouchableOpacity
          style={styles.locationPill}
          onPress={openPicker}
          activeOpacity={0.85}
          hitSlop={{ top: 6, bottom: 6 }}
          accessibilityRole="button"
          accessibilityLabel="Change your pickup point"
        >
          <View style={[styles.locationDot, pinnedPickup && { backgroundColor: COLORS.midnight }]} />
          <Text style={styles.locationText} numberOfLines={1}>
            {loadingLocation
              ? 'Finding you…'
              : pinnedPickup
              ? pinnedPickup.address
              : locationDenied
              ? 'Location off'
              : locationFailed && !location
              ? 'Location not found'
              : address || 'Current location'}
          </Text>
          <Ionicons name="chevron-down" size={15} color={COLORS.muted} />
        </TouchableOpacity>
      </View>

      <Animated.View
        style={[styles.sheetWrap, { transform: [{ translateY: slideAnim }] }]}
      >
        {/* Rides on top of the sheet, so it moves with it. */}
        <View style={styles.recenter}>
          <IconButton icon="locate" onPress={recenterMap} accessibilityLabel="Recentre the map" />
        </View>

        <Sheet grabber={false}>
          <View>
            <View style={styles.handle}>
              <View style={styles.grabber} />
            </View>

            {/* A trip already running takes the top of the sheet. */}
            {ride ? (
              <TouchableOpacity
                activeOpacity={0.85}
                style={styles.activeRide}
                accessibilityRole="button"
                accessibilityLabel={`${ride.title}. ${ride.detail}`}
                onPress={() =>
                  navigation.navigate(
                    activeRide.status === 'searching'
                      ? 'RideRequest'
                      : activeRide.status === 'ongoing'
                      ? 'RideInProgress'
                      : 'RideTracking',
                    { rideId: activeRide.id }
                  )
                }
              >
                <View style={styles.activePulseWrap}>
                  <View style={styles.activePulse} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.activeTitle} numberOfLines={1}>{ride.title}</Text>
                  <Text style={styles.activeDetail} numberOfLines={2}>{ride.detail}</Text>
                </View>
                <Ionicons name="chevron-forward" size={20} color={COLORS.onDark} />
              </TouchableOpacity>
            ) : null}

            {/* Rides booked for later: the next one, and how many. */}
            {booked.length ? (
              <TouchableOpacity
                activeOpacity={0.85}
                style={styles.bookedRow}
                onPress={() => navigation.navigate('BookedRides')}
                accessibilityRole="button"
                accessibilityLabel={`${booked.length === 1 ? 'One ride' : `${booked.length} rides`} booked ahead. Next ${ukWhen(booked[0].at)}. Open booked rides`}
              >
                <Ionicons name="calendar-outline" size={18} color={COLORS.midnight} />
                <Text style={styles.bookedText} numberOfLines={1}>
                  {booked.length === 1 ? 'Booked' : `${booked.length} booked`} · next {ukWhen(booked[0].at)}
                </Text>
                <Ionicons name="chevron-forward" size={18} color={COLORS.midnight} />
              </TouchableOpacity>
            ) : null}

            {/* The one thing this screen is for. */}
            <TouchableOpacity
              style={[styles.search, !pickup && { opacity: 0.55 }]}
              onPress={handleSearchPress}
              disabled={!pickup}
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityLabel="Choose where you are going"
            >
              <View style={styles.searchIcon}>
                <Ionicons name="search" size={18} color={COLORS.midnight} />
              </View>
              <Text style={styles.searchText}>Where to?</Text>
              <View style={styles.searchGo}>
                <Ionicons name="arrow-forward" size={18} color={COLORS.lime} />
              </View>
            </TouchableOpacity>
          </View>

          {locationDenied && !pinnedPickup ? (
            <Text style={styles.denied}>
              Location is off. Turn it on in Settings, or set your pickup on the map.
            </Text>
          ) : null}

          {locationFailed && !location && !pinnedPickup ? (
            <Text style={styles.denied}>
              We could not find your location. Set your pickup on the map.
            </Text>
          ) : null}

          <View style={styles.pinRow}>
            <TouchableOpacity
              style={styles.pinRowMain}
              onPress={openPicker}
              activeOpacity={0.7}
              accessibilityRole="button"
            >
              <Ionicons name="pin-outline" size={18} color={COLORS.midnight} />
              <Text style={styles.pinRowText} numberOfLines={1}>
                {pinnedPickup ? 'Change your pickup pin' : 'Set pickup on the map'}
              </Text>
            </TouchableOpacity>
            {pinnedPickup ? (
              <Button title="Use GPS" variant="ghost" size="small" onPress={() => setPinnedPickup(null)} />
            ) : null}
          </View>

          {/* Friends and family, from anywhere: their own pickup, not ours. */}
          <TouchableOpacity
            style={styles.forSomeone}
            onPress={() => navigation.navigate('BookForSomeone')}
            activeOpacity={0.7}
            accessibilityRole="button"
          >
            <Ionicons name="people-outline" size={18} color={COLORS.midnight} />
            <Text style={styles.pinRowText} numberOfLines={1}>Book for someone else</Text>
            <Ionicons name="chevron-forward" size={16} color={COLORS.muted} />
          </TouchableOpacity>

          {savedPlaces.length ? (
            <View style={styles.places}>
              {savedPlaces.slice(0, 3).map((place) => (
                <Chip
                  key={place.id}
                  icon={placeIcon(place.type)}
                  label={place.name || place.address || "Saved place"}
                  onPress={() => handleSavedPlacePress(place)}
                />
              ))}
            </View>
          ) : (
            <View style={styles.addPlaces}>
              <Button
                title="Save home and work for one-tap booking"
                icon="add-circle-outline"
                variant="secondary"
                size="small"
                onPress={() => navigation.navigate('Profile', { screen: 'SavedPlaces' })}
              />
            </View>
          )}
        </Sheet>
      </Animated.View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.surface },
  mapLoading: { alignItems: 'center', justifyContent: 'center', backgroundColor: COLORS.fill },

  marker: { alignItems: 'center', justifyContent: 'center' },
  markerHalo: {
    position: 'absolute',
    width: 44, height: 44, borderRadius: 22,
    backgroundColor: COLORS.lime, opacity: 0.45,
  },
  markerDot: {
    width: 16, height: 16, borderRadius: 8,
    backgroundColor: COLORS.lime,
    borderWidth: 3, borderColor: COLORS.midnight,
  },

  topBar: { position: 'absolute', top: SPACE[3], left: SPACE[5], right: SPACE[5], alignItems: 'center' },
  locationPill: {
    flexDirection: 'row', alignItems: 'center', gap: SPACE[2],
    backgroundColor: COLORS.white,
    paddingHorizontal: SPACE[4], height: 40,
    borderRadius: RADIUS.pill,
    maxWidth: '100%',
    ...SHADOW.float,
  },
  locationDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: COLORS.limeDeep },
  locationText: { ...TYPE.small, color: COLORS.midnight, fontWeight: '700', flexShrink: 1 },

  recenter: { position: 'absolute', right: SPACE[5], top: -(44 + SPACE[4]) },

  handle: { alignSelf: 'stretch', alignItems: 'center', paddingBottom: SPACE[4] },
  grabber: { width: 44, height: 5, borderRadius: 3, backgroundColor: COLORS.lineStrong },

  sheetWrap: { position: 'absolute', left: 0, right: 0, bottom: 0 },

  activeRide: {
    flexDirection: 'row', alignItems: 'center', gap: SPACE[3],
    backgroundColor: COLORS.midnight,
    borderRadius: RADIUS.lg,
    padding: SPACE[4],
    marginBottom: SPACE[4],
  },
  bookedRow: {
    flexDirection: 'row', alignItems: 'center', gap: SPACE[2],
    backgroundColor: COLORS.limeSoft,
    borderWidth: 1, borderColor: COLORS.limeLine,
    borderRadius: RADIUS.lg,
    paddingHorizontal: SPACE[4], paddingVertical: SPACE[3],
    marginBottom: SPACE[4],
  },
  bookedText: { flex: 1, ...TYPE.small, fontWeight: '700', color: COLORS.midnight },
  activePulseWrap: { width: 22, alignItems: 'center', justifyContent: 'center' },
  activePulse: { width: 10, height: 10, borderRadius: 5, backgroundColor: COLORS.lime },
  activeTitle: { ...TYPE.subhead, fontWeight: '800', color: COLORS.white },
  activeDetail: { ...TYPE.small, color: COLORS.onDark, marginTop: 2 },

  search: {
    flexDirection: 'row', alignItems: 'center', gap: SPACE[3],
    backgroundColor: COLORS.fill,
    borderRadius: RADIUS.pill,
    paddingLeft: SPACE[2], paddingRight: SPACE[2],
    height: 64,
  },
  searchIcon: {
    width: 44, height: 44, borderRadius: 22,
    backgroundColor: COLORS.white,
    alignItems: 'center', justifyContent: 'center',
  },
  searchText: { flex: 1, ...TYPE.subhead, fontSize: 19, fontWeight: '800', color: COLORS.midnight, letterSpacing: -0.3 },
  searchGo: {
    width: 48, height: 48, borderRadius: 24,
    backgroundColor: COLORS.midnight,
    alignItems: 'center', justifyContent: 'center',
  },

  denied: { ...TYPE.small, color: COLORS.amber, marginTop: SPACE[3] },

  pinRow: {
    flexDirection: 'row', alignItems: 'center', gap: SPACE[2],
    marginTop: SPACE[4], paddingTop: SPACE[3],
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: COLORS.line,
  },
  pinRowMain: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: SPACE[2], minHeight: 42 },
  pinRowText: { flex: 1, ...TYPE.small, color: COLORS.midnight, fontWeight: '700' },
  forSomeone: { flexDirection: 'row', alignItems: 'center', gap: SPACE[2], minHeight: 42 },

  places: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACE[2], marginTop: SPACE[3] },

  addPlaces: { marginTop: SPACE[3], alignItems: 'flex-start' },
});
