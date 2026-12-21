import React, { useEffect, useState, useRef, useCallback, useMemo } from 'react';
import {
  View,
  StyleSheet,
  SafeAreaView,
  TouchableOpacity,
  Animated,
  Dimensions,
  StatusBar,
} from 'react-native';
import { Text } from '../../../components/ui/Text';
import { haptics } from '../../../utils/haptics';
import { shortAddress } from '../../../utils/format';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Alert } from '../../../components/ui/alert';
import MapView, { Marker, Polyline, PROVIDER_GOOGLE } from 'react-native-maps';
import { Ionicons } from '@expo/vector-icons';
import { useRoute, useNavigation } from '@react-navigation/native';
import { doc, getDoc, onSnapshot, serverTimestamp, updateDoc, writeBatch } from 'firebase/firestore';
import { db } from '../../../config/firebase';
import { useDriverPosition, retryJobSharing } from '../../../utils/driverLocation';

import { currencySymbol, getAppConfig, money, waitingCharge } from '../../../utils/appConfig';
import { fareSoFar } from '../../../utils/fareSoFar';
import { openNavigation, remainingStops, stopsOf } from '../../../utils/stops';
import { onWayOut, returnWaitingDue, turnPoint, useReturnWaiting, waitingAtTurn } from '../../../utils/returnTrip';
import { clearArrival, watchArrival } from '../../../utils/arrivalAlert';
import { fetchRoute as fetchDrivingRoute, durationText, distanceText } from '../../../utils/routes';
import SafetyButton from '../../../components/SafetyButton';
import PhoneCustomerCard from '../../../components/PhoneCustomerCard';
import { riderOnTrip } from '../../../utils/bookingFor';
import FollowOnCard from '../../../components/FollowOnCard';
import { confirmMaskedCall } from '../../../utils/calling';
import {
  COLORS, TYPE, SPACE, RADIUS, SHADOW,
  Avatar, Banner, Button, Chip, FadeIn, IconButton, Loading, StatRow, isCoord,
} from '../../../components/ui/kit';
import { whenSaved } from '../../../utils/slowSave';
import { cardOnCompletion, paidByCardInstead, switchOf } from '../../../utils/cardSwitch';
import { DRIVER_MAP_STYLE } from '../../../utils/driverMapStyle';
import { bookedPickupMs } from '../../../utils/bookLater';

const { height } = Dimensions.get('window');

// Within this many metres of the drop-off the trip counts as arrived.
const ARRIVAL_DISTANCE_M = 60;
// Completing further away than this asks the driver to confirm first.
const COMPLETE_RADIUS_KM = 0.5;
// The route is redrawn at most this often, to keep Directions calls sane.
const ROUTE_REFRESH_MS = 25000;

// The driver's record once a trip is over: free for the next job.
const RELEASE = { isOnRide: false, currentRideId: null, status: 'online' };

export default function DriverRideToDropoffScreen() {
  // No tab bar on a job (navigation/DriverTabs.js): keep clear of the phone's own bar.
  const insets = useSafeAreaInsets();
  const route = useRoute();
  const navigation = useNavigation();
  const { rideId } = route.params;

  const mapRef = useRef(null);
  const slideAnim = useRef(new Animated.Value(400)).current;
  const pulseAnim = useRef(new Animated.Value(1)).current;
  const lastRouteAt = useRef(0);

  const [ride, setRide] = useState(null);
  const [riderData, setRiderData] = useState(null);
  // The phone's own GPS (session watcher) first; the Firestore mirror of it
  // as a fallback, e.g. on a cold resume before the first fix.
  const position = useDriverPosition();
  const [mirroredLocation, setMirroredLocation] = useState(null);
  const liveLat = position.coords?.latitude;
  const liveLng = position.coords?.longitude;
  const driverLocation = useMemo(
    () =>
      Number.isFinite(liveLat) && Number.isFinite(liveLng)
        ? { latitude: liveLat, longitude: liveLng }
        : mirroredLocation,
    [liveLat, liveLng, mirroredLocation]
  );
  const [routeCoords, setRouteCoords] = useState([]);
  const [arrived, setArrived] = useState(false);
  const [eta, setEta] = useState('');
  const [dropoffDistance, setDropoffDistance] = useState('');
  const [completing, setCompleting] = useState(false);
  const [followDriver, setFollowDriver] = useState(true);

  useEffect(() => {
    Animated.timing(slideAnim, {
      toValue: 0,
      duration: 600,
      delay: 250,
      useNativeDriver: true,
    }).start();
  }, [slideAnim]);

  useEffect(() => {
    const pulse = Animated.loop(
      Animated.sequence([
        Animated.timing(pulseAnim, { toValue: 1.2, duration: 1000, useNativeDriver: true }),
        Animated.timing(pulseAnim, { toValue: 1, duration: 1000, useNativeDriver: true }),
      ])
    );
    pulse.start();
    return () => pulse.stop();
  }, [pulseAnim]);

  /* ================= RIDE ================= */
  const leftScreen = useRef(false);

  useEffect(() => {
    if (!rideId) return undefined;
    return onSnapshot(doc(db, 'rides', rideId), (snap) => {
      if (!snap.exists()) return;
      const data = snap.data();
      setRide(data);

      // The passenger can end a trip early. Without this the driver's screen
      // sat on a journey that had already been called off. The server then
      // turns it into a completed trip at the fare so far (chargeTripEndedEarly),
      // so a phone that missed the cancelled moment sees "completed" instead.
      const endedByPassenger = data.status === 'completed' &&
        (data.endedEarly === true || data.endedEarlyBy === 'rider');
      if ((data.status === 'cancelled' || data.status === 'canceled' || endedByPassenger) && !leftScreen.current) {
        leftScreen.current = true;
        if (data.cancelledBy === 'rider' || endedByPassenger) {
          Alert.alert(
            'Trip ended',
            data.endedEarly
              ? data.paymentMethod === 'cash'
                ? `Your passenger ended the trip early. ${Number(getAppConfig()?.fares?.earlyEndFullFare) > 0 ? 'The full fare' : 'The fare so far'} is on its way in a notification: collect it in cash before they leave.`
                : `Your passenger ended the trip early. They pay ${Number(getAppConfig()?.fares?.earlyEndFullFare) > 0 ? 'the full fare' : 'the fare so far'}, and you are paid for it as usual.`
              : 'Your passenger ended this trip. You are free for the next job.'
          );
        }
        if (data.driverId) {
          updateDoc(doc(db, 'drivers', data.driverId), {
            isOnRide: false,
            currentRideId: null,
            status: 'online',
          }).catch(() => null);
        }
        navigation.reset({ index: 0, routes: [{ name: 'DriverHome' }] });
      }
    });
  }, [rideId, navigation]);

  /* ================= WHERE THE DRIVER ACTUALLY IS =================
     drivers/{id}.location is the session watcher's mirror of the phone's GPS
     (the same position the passenger sees). Used until the first live fix. */
  useEffect(() => {
    if (!ride?.driverId) return undefined;

    return onSnapshot(doc(db, 'drivers', ride.driverId), (snap) => {
      if (!snap.exists()) return;
      const loc = snap.data().location;
      if (!loc || typeof loc.latitude !== 'number') return;
      setMirroredLocation({ latitude: loc.latitude, longitude: loc.longitude });
    });
  }, [ride?.driverId]);

  // Keep the camera on the car as it moves, until the driver pans away.
  useEffect(() => {
    if (followDriver && isCoord(driverLocation)) {
      mapRef.current?.animateCamera({ center: driverLocation });
    }
  }, [driverLocation, followDriver]);

  useEffect(() => {
    if (!ride?.riderId) return undefined;
    return onSnapshot(doc(db, 'riderPublic', ride.riderId), (snap) => {
      if (snap.exists()) setRiderData(snap.data());
    });
  }, [ride?.riderId]);

  /* ================= ROUTE ================= */
  // Through any stops not reached yet; the ETA shown is to the next point.
  const fetchRoute = useCallback(async (start, destination, stops = []) => {
    try {
      const route = await fetchDrivingRoute({ origin: start, destination, waypoints: stops });
      if (!route) return;

      setRouteCoords(route.coordinates);

      const leg = route.legs[0] || route;
      setEta(durationText(leg.duration));
      setDropoffDistance(distanceText(leg.distance));
    } catch (error) {
      console.log('Route fetch error:', error);
    }
  }, []);

  // A destination change the driver accepted (DestinationChangePopup) moves
  // the drop-off: redraw the route now rather than at the next refresh.
  const dropLat = ride?.dropoffLocation?.latitude;
  const dropLng = ride?.dropoffLocation?.longitude;
  useEffect(() => {
    lastRouteAt.current = 0;
  }, [dropLat, dropLng]);

  // A return trip (utils/returnTrip.js): on the way to the far end, or waiting
  // there for the passenger to come back.
  const goingOut = onWayOut(ride);
  const waitingThere = waitingAtTurn(ride);
  const returnClock = useReturnWaiting(ride);
  const turnName = shortAddress(turnPoint(ride)?.address) || 'the stop';

  // Redrawn from where the driver is now, but not on every GPS tick.
  useEffect(() => {
    if (!isCoord(driverLocation) || !isCoord(ride?.dropoffLocation)) return;
    const now = Date.now();
    if (now - lastRouteAt.current < ROUTE_REFRESH_MS) return;
    lastRouteAt.current = now;
    fetchRoute(driverLocation, ride.dropoffLocation, remainingStops(ride));
  }, [driverLocation, ride?.dropoffLocation, ride?.stopsCompleted, fetchRoute]);

  /* ================= DISTANCE ================= */
  const metresBetween = (a, b) => {
    if (!a || !b) return null;
    const toRad = (x) => (x * Math.PI) / 180;
    const R = 6371000;
    const dLat = toRad(b.latitude - a.latitude);
    const dLon = toRad(b.longitude - a.longitude);
    const h =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  };

  // Arrival is judged on the driver's real position, never a simulated one.
  useEffect(() => {
    const away = metresBetween(driverLocation, ride?.dropoffLocation);
    if (away === null) return;
    // A return trip starts at its drop-off: not there until it has turned.
    setArrived(!goingOut && !waitingThere && away < ARRIVAL_DISTANCE_M);
  }, [driverLocation, ride?.dropoffLocation, goingOut, waitingThere]);

  /* ================= COMPLETE =================
     Ending early is allowed (the passenger may ask to get out) but needs a
     confirmation and is flagged on the ride so support can see it if the fare
     is disputed. The button stays enabled so that path is reachable. */
  // What the passenger owes: the booked fare plus any waiting at pickup,
  // worked out the same way the payment function does.
  // Ending away from the drop-off (leftKm still to go) charges the fare so far.
  const amountDue = (leftKm = null) => {
    const base =
      leftKm === null
        ? Number(ride?.fare?.total || 0)
        : fareSoFar(ride, leftKm, getAppConfig().fares.minimumFare, driverLocation);
    // Booked for later and there early: waiting counts from the booked time
    // (functions/index.js computeWaitingCharge).
    const arrivedMs = ride?.arrivedAt?.toMillis?.() && Math.max(ride.arrivedAt.toMillis(), bookedPickupMs(ride));
    const startedMs = ride?.startedAt?.toMillis?.();
    const waiting =
      arrivedMs && startedMs ? waitingCharge(startedMs - arrivedMs, ride?.waitingPolicy) : 0;
    // Waiting at the far end of a return trip. Home again without "start the
    // return" pressed: the server can't tell waiting from driving, so none.
    const there = waitingThere && leftKm === null ? 0 : returnWaitingDue(ride);
    return Math.round((base + waiting + there) * 100) / 100;
  };

  // Cash rides: the driver confirms they have been paid before the trip closes.
  const finish = (extra) => {
    // A card ride whose fare went up mid-trip by more than the card would
    // hold: the rest is paid in cash (functions/destinationChange.js).
    const cashExtra = Number(ride?.cashExtraDue) || 0;
    if (ride?.paymentMethod !== 'cash' && cashExtra > 0) {
      Alert.alert(
        `Collect ${money(cashExtra, ride?.currency)} in cash`,
        "The passenger's card covers the rest of the fare. Take the extra in cash, then confirm.",
        [
          { text: 'Not yet', style: 'cancel' },
          { text: 'Cash received', onPress: () => completeRide({ ...extra, cashCollected: true }) },
        ]
      );
      return;
    }
    // An account job goes on the client's bill, so there is nothing to collect.
    // The passenger switched to card (functions/cardSwitch.js): nothing in cash.
    if (ride?.paymentMethod !== 'cash' || ride?.collectBy === 'account' || paidByCardInstead(ride)) return completeRide(extra);
    const leftKm = extra?.completedAwayFromDropoff ? extra.completeDistanceKm : null;
    const terminal = ride?.collectBy === 'card';
    // No cash: the trip is completed without it and the next screen takes a
    // card payment for the final fare (a QR code and a texted link).
    const byCard = !terminal && cardOnCompletion(ride, getAppConfig());
    Alert.alert(
      `Collect ${money(amountDue(leftKm), ride?.currency)} ${terminal ? 'by card' : 'in cash'}`,
      terminal
        ? 'Take the card payment on your terminal, then confirm.'
        : byCard
        ? 'This is a cash ride. Take cash, then confirm. No cash? The passenger can pay by card.'
        : 'This is a cash ride. Take payment from the passenger, then confirm.',
      [
        { text: 'Not yet', style: 'cancel' },
        ...(byCard ? [{ text: 'Customer wants to pay by card', onPress: () => completeRide(extra, { payByCard: true }) }] : []),
        { text: terminal ? 'Card payment taken' : 'Cash received', onPress: () => completeRide({ ...extra, cashCollected: true }) },
      ]
    );
  };

  const handleCompleteRide = () => {
    if (completing) return;
    const awayM = metresBetween(driverLocation, ride?.dropoffLocation);
    const awayKm = awayM === null ? null : awayM / 1000;

    // A return trip not turned yet, or still waiting at the far end.
    if (goingOut || waitingThere) {
      const home = awayKm !== null && awayKm <= COMPLETE_RADIUS_KM;
      const outHere = {
        text: goingOut ? 'Passenger got out here' : "They're not coming back",
        style: 'destructive',
        onPress: () =>
          finish({
            completedAwayFromDropoff: true,
            completeDistanceKm: awayKm === null ? null : Number(awayKm.toFixed(2)),
          }),
      };
      Alert.alert(
        'This is a return trip',
        home
          ? `If you have been to ${turnName} and brought the passenger back, complete the trip. If they got out before that, they pay the fare so far, about ${money(amountDue(awayKm), ride?.currency)}.`
          : `The passenger still has the way back. End it here only if they are not coming back with you: they pay the fare so far, about ${money(amountDue(awayKm), ride?.currency)}.`,
        [
          { text: goingOut ? 'Keep driving' : 'Keep waiting', style: 'cancel' },
          outHere,
          ...(home
            ? [{
              text: 'Been there and back',
              onPress: () => finish({ completedAwayFromDropoff: false, completeDistanceKm: Number(awayKm.toFixed(2)) }),
            }]
            : []),
        ]
      );
      return;
    }

    // Past the drop-off after being there: an extended trip. The server
    // works out the extra miles from where the car really went, and the
    // passenger approves them before they are added (functions/
    // destinationChange.js, extendedTrips.js), so there is no fare so far
    // here.
    const extended =
      Number(getAppConfig().extendedTrips?.enabled) === 1 && Boolean(ride?.reachedDropoffAt);
    if (awayKm !== null && awayKm > COMPLETE_RADIUS_KM && extended) {
      Alert.alert(
        'You went past the drop-off',
        `You are ${distanceText(awayKm)} past it. If the passenger asked to go on, complete here: the extra miles are priced, and the passenger is asked to approve them before they're added to the fare.`,
        [
          { text: 'Keep driving', style: 'cancel' },
          {
            text: 'Complete here',
            onPress: () =>
              completeRide({
                completedAwayFromDropoff: true,
                completeDistanceKm: Number(awayKm.toFixed(2)),
              }),
          },
        ]
      );
      return;
    }

    if (awayKm !== null && awayKm > COMPLETE_RADIUS_KM) {
      const shown = distanceText(awayKm);
      Alert.alert(
        'You are not at the drop-off yet',
        `You are ${shown} away. Only complete the trip here if the passenger has asked to get out. They pay the fare so far, about ${money(amountDue(awayKm), ride?.currency)}.`,
        [
          { text: 'Keep driving', style: 'cancel' },
          {
            text: 'Passenger got out here',
            style: 'destructive',
            onPress: () =>
              finish({
                completedAwayFromDropoff: true,
                completeDistanceKm: Number(awayKm.toFixed(2)),
              }),
          },
        ]
      );
      return;
    }

    finish({
      completedAwayFromDropoff: false,
      completeDistanceKm: awayKm === null ? null : Number(awayKm.toFixed(2)),
    });
  };

  /* After a failed write: if the ride already reached `status` (the first
     try landed), free the driver and carry on instead of failing for ever. */
  const rideAlreadyEnded = async (status) => {
    try {
      const snap = await getDoc(doc(db, 'rides', rideId));
      if (!snap.exists() || snap.data().status !== status) return false;
      await updateDoc(doc(db, 'drivers', ride.driverId), RELEASE).catch(() => {});
      return true;
    } catch (e) {
      return false;
    }
  };

  const completeRide = async (extra, next = {}) => {
    if (completing) return;
    setCompleting(true);

    try {
      // One batch, so the ride can't end up completed while the driver is
      // still marked on it (a retry would then be refused for ever).
      const batch = writeBatch(db);
      batch.update(doc(db, 'rides', rideId), {
        status: 'completed',
        expiresAt: serverTimestamp(),
        completedAt: serverTimestamp(),
        ...extra,
      });
      batch.update(doc(db, 'drivers', ride.driverId), RELEASE);
      await whenSaved(batch.commit());

      haptics.success();
      navigation.navigate('RideCompleted', { rideId, ...next });
    } catch (error) {
      console.log('Error completing ride:', error);
      // The first tap may have got through before the connection dropped.
      if (await rideAlreadyEnded('completed')) {
        haptics.success();
        navigation.navigate('RideCompleted', { rideId, ...next });
        return;
      }
      haptics.error();
      Alert.alert('Could not complete the trip', 'Check your connection and try again.');
      setCompleting(false);
    }
  };

  /* Abandoning a trip that has already started — a breakdown, a safety
     problem, a passenger who has to be put out. Distinct from "End trip here",
     which completes the journey and charges for it. This marks the ride
     cancelled, so the hold on the passenger's card is released. */
  const handleCancelTrip = () => {
    if (completing) return;
    Alert.alert(
      'Cancel this trip?',
      'Use this only if the journey cannot be finished. The trip ends here: the passenger pays the fare so far, and it counts as a trip you drove.',
      [
        { text: 'Keep driving', style: 'cancel' },
        {
          text: 'Cancel trip',
          style: 'destructive',
          onPress: async () => {
            setCompleting(true);
            try {
              const batch = writeBatch(db);
              batch.update(doc(db, 'rides', rideId), {
                status: 'cancelled',
                cancelledBy: 'driver',
                cancelReason: 'driver_ended_mid_trip',
                endedEarly: true,
                cancelledAt: serverTimestamp(),
              });
              batch.update(doc(db, 'drivers', ride.driverId), RELEASE);
              await batch.commit();
              leftScreen.current = true;
              navigation.reset({ index: 0, routes: [{ name: 'DriverHome' }] });
            } catch (error) {
              console.log('Error cancelling trip:', error);
              if (await rideAlreadyEnded('cancelled')) {
                leftScreen.current = true;
                navigation.reset({ index: 0, routes: [{ name: 'DriverHome' }] });
                return;
              }
              haptics.error();
              Alert.alert('Could not cancel the trip', 'Check your connection and try again.');
              setCompleting(false);
            }
          },
        },
      ]
    );
  };

  const handleNavigate = () => {
    const left = remainingStops(ride);
    // A return trip: to the far end first, not straight through and home.
    const point = goingOut ? left[left.length - 1] : ride?.dropoffLocation;
    if (!point?.latitude) return;
    openNavigation(point, goingOut ? left.slice(0, -1) : left).catch(() =>
      Alert.alert('Could not open maps', 'No maps app is available.')
    );
  };

  // "You've arrived at the destination" over Google Maps (utils/
  // arrivalAlert.js), while the trip is under way and this screen is open.
  const tripStatus = ride?.status;
  const turnLat = turnPoint(ride)?.latitude;
  const turnLng = turnPoint(ride)?.longitude;
  useEffect(() => {
    if (!rideId) return;
    if (tripStatus === 'ongoing' && goingOut) {
      watchArrival(rideId, 'turn', { latitude: turnLat, longitude: turnLng });
    } else if (tripStatus === 'ongoing' && Number.isFinite(dropLat) && Number.isFinite(dropLng)) {
      watchArrival(rideId, 'dropoff', { latitude: dropLat, longitude: dropLng });
    } else {
      clearArrival(rideId, 'dropoff');
    }
  }, [rideId, tripStatus, dropLat, dropLng, goingOut, turnLat, turnLng]);
  useEffect(() => () => {
    clearArrival(rideId, 'dropoff');
    clearArrival(rideId, 'turn');
  }, [rideId]);

  /* Stops: the driver ticks each one off as they reach it. */
  const [markingStop, setMarkingStop] = useState(false);
  const markStopReached = async () => {
    if (markingStop) return;
    setMarkingStop(true);
    try {
      await updateDoc(doc(db, 'rides', rideId), {
        stopsCompleted: (Number(ride?.stopsCompleted) || 0) + 1,
        // The far end of a return trip: waiting is charged from now.
        ...(ride?.returnTrip === true && remainingStops(ride).length === 1
          ? { returnArrivedAt: serverTimestamp() }
          : {}),
      });
      haptics.success();
    } catch (error) {
      haptics.error();
      Alert.alert('Could not mark the stop', 'Check your connection and try again.');
    } finally {
      setMarkingStop(false);
    }
  };

  // The passenger is back in the car: the waiting stops.
  const startReturn = async () => {
    if (markingStop) return;
    setMarkingStop(true);
    try {
      await updateDoc(doc(db, 'rides', rideId), { returnLeftAt: serverTimestamp() });
      haptics.success();
    } catch (error) {
      haptics.error();
      Alert.alert('Could not start the return', 'Check your connection and try again.');
    } finally {
      setMarkingStop(false);
    }
  };

  if (!ride || !isCoord(driverLocation) || !isCoord(ride.dropoffLocation)) {
    return (
      <SafeAreaView style={styles.container}>
        <Loading label={ride ? 'Waiting for your location…' : 'Loading the trip…'} />
      </SafeAreaView>
    );
  }

  const destination = ride.dropoffLocation;
  const allStops = stopsOf(ride);
  const nextStop = remainingStops(ride)[0] || null;
  const stopNumber = (Number(ride.stopsCompleted) || 0) + 1;
  const nextIsTurn = ride.returnTrip === true && stopNumber === allStops.length;

  return (
    <View style={styles.container}>
      <StatusBar barStyle="dark-content" backgroundColor="transparent" translucent />

      <MapView
        ref={mapRef}
        provider={PROVIDER_GOOGLE}
        style={StyleSheet.absoluteFill}
        customMapStyle={DRIVER_MAP_STYLE}
        initialRegion={{
          latitude: driverLocation.latitude,
          longitude: driverLocation.longitude,
          latitudeDelta: 0.01,
          longitudeDelta: 0.01,
        }}
        onPanDrag={() => setFollowDriver(false)}
        showsCompass={false}
        toolbarEnabled={false}
      >
        <Marker coordinate={driverLocation} anchor={{ x: 0.5, y: 0.5 }} flat>
          <View style={styles.markerWrap}>
            <Animated.View style={[styles.markerPulse, { transform: [{ scale: pulseAnim }] }]} />
            <View style={styles.driverMarker}>
              <Ionicons name="car-sport" size={16} color={COLORS.lime} />
            </View>
          </View>
        </Marker>

        {remainingStops(ride).map((s, i) => (
          <Marker key={`stop-${i}`} coordinate={s} anchor={{ x: 0.5, y: 0.5 }}>
            <View style={styles.stopMarker}>
              <Text style={styles.stopMarkerText}>{(Number(ride.stopsCompleted) || 0) + i + 1}</Text>
            </View>
          </Marker>
        ))}

        {isCoord(destination) ? (
          <Marker coordinate={destination} anchor={{ x: 0.5, y: 1 }}>
            <Ionicons name="location" size={32} color={COLORS.midnight} />
          </Marker>
        ) : null}

        {routeCoords.length ? (
          <Polyline coordinates={routeCoords} strokeColor={COLORS.midnight} strokeWidth={4} />
        ) : null}
      </MapView>

      <SafeAreaView style={styles.topBar} pointerEvents="box-none">
        {/* No back button: this screen replaced the earlier trip screens,
            so there is nothing behind it until the trip ends. */}
        <View />
        <View />
        <SafetyButton role="driver" rideId={rideId} />
      </SafeAreaView>

      {Number(ride.cashExtraDue) > 0 ? (
        <View style={styles.cashWarning}>
          <Banner
            tone="warning"
            title={`Collect ${money(ride.cashExtraDue, ride.currency)} extra in cash`}
            body="The passenger changed the destination and their card didn't cover the new price."
          />
        </View>
      ) : null}

      {position.jobSharing === 'failed' ? (
        <View style={styles.shareWarning}>
          <Banner
            tone="warning"
            title="Your passenger can’t follow you"
            body="Your location only updates while TakeARoute is open. Allow location for the app and keep it on screen, or tap Try again."
            action={<Button size="small" title="Try again" onPress={() => retryJobSharing(ride.driverId)} />}
          />
        </View>
      ) : null}

      <View style={styles.mapControls}>
        <IconButton
          icon={followDriver ? 'navigate' : 'locate'}
          onPress={() => {
            setFollowDriver(true);
            mapRef.current?.animateCamera({ center: driverLocation });
          }}
          accessibilityLabel="Follow my position"
        />
      </View>

      <Animated.View style={[styles.sheet, { paddingBottom: SPACE[8] + insets.bottom, transform: [{ translateY: slideAnim }] }]}>
        <View style={styles.handle} />

        {/* The next job already accepted. A follow-on job on offer pops up
            over the screen (components/FollowOnPopup.jsx). */}
        {ride?.driverId ? <FollowOnCard driverId={ride.driverId} rideId={rideId} nextOnly /> : null}

        <View style={styles.headRow}>
          <View style={{ flex: 1 }}>
            <Text style={TYPE.heading} numberOfLines={1}>
              {waitingThere
                ? returnClock?.title || 'Waiting'
                : nextStop && nextIsTurn
                ? 'Driving out, then back'
                : ride.returnTrip === true && !nextStop && !arrived
                ? 'Driving back'
                : nextStop
                ? `Stop ${stopNumber} of ${allStops.length}`
                : arrived
                ? 'At the drop-off'
                : 'Driving to drop-off'}
            </Text>
            <Text style={[TYPE.small, { marginTop: 2 }]} numberOfLines={2}>
              {waitingThere
                ? returnClock?.detail
                : shortAddress(nextStop ? nextStop.address : destination?.address) || 'Unknown destination'}
            </Text>
            {nextStop ? (
              <Button
                size="small"
                title={markingStop ? 'Saving…' : nextIsTurn ? 'Arrived, start waiting' : `Arrived at stop ${stopNumber}`}
                icon="flag"
                onPress={markStopReached}
                disabled={markingStop}
                style={styles.stopDone}
              />
            ) : null}
          </View>
          <View style={{ alignItems: 'flex-end', gap: SPACE[1] }}>
            <Text style={TYPE.figure} numberOfLines={1}>
              {currencySymbol()}
              {Number(ride.fare?.total || 0).toFixed(2)}
            </Text>
            {paidByCardInstead(ride) ? (
              <Chip label="Card" icon="card-outline" />
            ) : ride.paymentMethod === 'cash' ? (
              ride.collectBy === 'account'
                ? <Chip label="Account" icon="business-outline" />
                : ride.collectBy === 'card'
                ? <Chip label="Card" icon="card-outline" />
                : <Chip label="Cash" icon="cash-outline" />
            ) : null}
          </View>
        </View>

        {eta && !waitingThere ? (
          <FadeIn>
            <StatRow
              style={styles.stats}
              items={[
                { value: eta, label: nextStop ? (nextIsTurn ? 'To get there' : 'To next stop') : 'To drop-off' },
                dropoffDistance ? { value: dropoffDistance, label: 'Distance' } : null,
              ]}
            />
          </FadeIn>
        ) : null}

        {/* The passenger switched from cash to card in their app
            (functions/cardSwitch.js): live, so the driver doesn't take cash. */}
        {paidByCardInstead(ride) ? (
          <View style={styles.cardBanner}>
            <Banner
              tone="success"
              title="Paid by card ✓"
              body="The passenger is paying by card instead of cash. Don't take cash: their card is charged the final fare when the trip ends."
            />
          </View>
        ) : switchOf(ride)?.state === 'pending' && switchOf(ride)?.method === 'app' ? (
          <View style={styles.cardBanner}>
            <Banner tone="info" title="The passenger is paying by card…" body="Wait a moment before taking cash: this changes once their card goes through." />
          </View>
        ) : null}

        {riderData ? (
          <FadeIn style={styles.riderRow}>
            <Avatar
              uri={riderOnTrip(ride, riderData).photo}
              name={riderOnTrip(ride, riderData).name}
              size={40}
            />
            <Text style={styles.riderName} numberOfLines={1}>
              {riderOnTrip(ride, riderData).name}
            </Text>
            <View style={styles.contact}>
              <IconButton
                icon="chatbubble-ellipses-outline"
                size={40}
                accessibilityLabel="Message your passenger"
                onPress={() =>
                  navigation.navigate('ChatScreen', {
                    rideId,
                    currentUser: { uid: ride.driverId },
                    userType: 'driver',
                    otherUserName: riderData?.fullName || 'Passenger',
                    otherUserPhoto: riderData?.profileImage || riderData?.photoURL,
                  })
                }
              />
              <IconButton
                icon="call-outline"
                size={40}
                accessibilityLabel="Call your passenger"
                onPress={() => confirmMaskedCall(rideId, ride?.passengerFor?.hasPhone ? ride.passengerFor.name : 'your passenger')}
              />
            </View>
          </FadeIn>
        ) : null}

        {ride?.source === 'phone' ? <PhoneCustomerCard ride={ride} rideId={rideId} compact /> : null}

        {waitingThere ? (
          <Button
            title="Passenger is back, start the return"
            icon="return-down-back"
            onPress={startReturn}
            loading={markingStop}
            disabled={markingStop || completing}
            style={styles.startReturn}
          />
        ) : null}

        <Button
          title={arrived ? 'Complete the trip' : 'End trip here'}
          variant={arrived ? 'primary' : 'secondary'}
          onPress={handleCompleteRide}
          disabled={completing}
          loading={completing}
        />

        {!arrived ? (
          <Button
            title="Open in Maps"
            icon="navigate"
            variant="dark"
            onPress={handleNavigate}
            style={styles.secondary}
          />
        ) : null}

        <TouchableOpacity
          style={styles.cancelTrip}
          onPress={handleCancelTrip}
          disabled={completing}
          activeOpacity={0.7}
          accessibilityRole="button"
        >
          <Text style={styles.cancelTripText}>Cannot finish this trip?</Text>
        </TouchableOpacity>
      </Animated.View>
    </View>
  );
}


const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.surface },

  stopDone: { alignSelf: 'flex-start', marginTop: SPACE[3] },
  stopMarker: {
    width: 24, height: 24, borderRadius: 12, backgroundColor: COLORS.midnight,
    borderWidth: 2, borderColor: COLORS.white, alignItems: 'center', justifyContent: 'center',
  },
  stopMarkerText: { fontSize: 11, fontWeight: '800', color: COLORS.lime },

  markerWrap: { width: 46, height: 46, alignItems: 'center', justifyContent: 'center' },
  markerPulse: {
    position: 'absolute', width: 46, height: 46, borderRadius: 23,
    backgroundColor: COLORS.lime, opacity: 0.45,
  },
  driverMarker: {
    width: 32, height: 32, borderRadius: 16,
    backgroundColor: COLORS.midnight,
    alignItems: 'center', justifyContent: 'center',
    borderWidth: 2, borderColor: COLORS.white,
  },

  shareWarning: { position: 'absolute', top: 120, left: SPACE[5], right: SPACE[5] },
  cashWarning: { position: 'absolute', top: 200, left: SPACE[5], right: SPACE[5] },
  topBar: {
    position: 'absolute', top: 0, left: SPACE[5], right: SPACE[5],
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingTop: SPACE[3],
  },

  mapControls: { position: 'absolute', right: SPACE[5], bottom: height * 0.42 },

  sheet: {
    position: 'absolute', left: 0, right: 0, bottom: 0,
    backgroundColor: COLORS.white,
    borderTopLeftRadius: RADIUS.xl, borderTopRightRadius: RADIUS.xl,
    paddingHorizontal: SPACE[5], paddingTop: SPACE[3], paddingBottom: SPACE[8],
    ...SHADOW.sheet,
  },
  handle: {
    width: 44, height: 5, borderRadius: 3, backgroundColor: COLORS.lineStrong,
    alignSelf: 'center', marginBottom: SPACE[5],
  },

  headRow: { flexDirection: 'row', alignItems: 'flex-start', gap: SPACE[4] },

  stats: { marginTop: SPACE[5] },
  cardBanner: { marginTop: SPACE[4] },

  riderRow: {
    flexDirection: 'row', alignItems: 'center', gap: SPACE[3],
    marginTop: SPACE[5], paddingTop: SPACE[4], paddingBottom: SPACE[5],
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: COLORS.line,
  },
  riderName: { flex: 1, ...TYPE.subhead },
  contact: { flexDirection: 'row', gap: SPACE[3] },

  secondary: { marginTop: SPACE[3] },
  startReturn: { marginTop: SPACE[4], marginBottom: SPACE[3] },

  cancelTrip: { alignItems: 'center', paddingVertical: SPACE[4] },
  cancelTripText: { fontSize: 14, fontWeight: '700', color: COLORS.red },
});
