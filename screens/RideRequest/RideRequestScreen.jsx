import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  StyleSheet,
  SafeAreaView,
  TouchableOpacity,
  Animated,
  Easing,
} from 'react-native';
import { Text } from '../../components/ui/Text';
import { Alert } from '../../components/ui/alert';
import MapView, { Marker, PROVIDER_GOOGLE } from 'react-native-maps';
import RouteDirections from '../../components/RouteDirections';
import { useRoute, useNavigation } from '@react-navigation/native';
import { Ionicons } from '@expo/vector-icons';
import { collection, doc, onSnapshot, updateDoc, serverTimestamp } from 'firebase/firestore';
import { db } from '../../config/firebase';
import { getAuth } from 'firebase/auth';
import { useAppConfig, money } from '../../utils/appConfig';
import { stopsOf } from '../../utils/stops';
import { endAddress } from '../../utils/returnTrip';
import StopRows, { StopPin } from '../../components/trips/StopRows';
import BookedForLine from '../../components/BookedForLine';
import { acceptCounterOffer, offerIsLive, raiseOffer } from '../../utils/bidding';
import {
  COLORS, TYPE, SPACE, RADIUS, Screen, Sheet, Card, Button, Banner, Avatar, IconButton,
  RouteLine, Loading, MapUnavailable, FadeIn, isCoord, validCoords, regionCovering,
} from '../../components/ui/kit';
import { distanceText } from '../../utils/routes';
import { PASSENGER_MAP_STYLE } from '../../utils/passengerMapStyle';
import { haptics } from '../../utils/haptics';


// How long we have been looking. Real elapsed time, rather than a progress bar
// that implies we know how far through the search we are — we do not.
function useElapsed(active) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!active) return undefined;
    const id = setInterval(() => setSeconds((v) => v + 1), 1000);
    return () => clearInterval(id);
  }, [active]);
  return seconds;
}

export default function RideRequestScreen() {
  const route = useRoute();
  const navigation = useNavigation();
  const { rideId } = route.params;

  const mapRef = useRef(null);
  const pulse = useRef(new Animated.Value(0)).current;

  const [rideData, setRideData] = useState(null);
  const [rideStatus, setRideStatus] = useState('searching');
  const [cancelling, setCancelling] = useState(false);

  const hasNavigatedToTracking = useRef(false);
  const hasLeftScreen = useRef(false);
  const cancelledByMe = useRef(false);
  const handoverTimer = useRef(null);

  // The search sheet starts as one line so the map stays visible; it opens
  // by itself when the passenger has something to act on (below).
  const [compact, setCompact] = useState(true);
  const [sheetHeight, setSheetHeight] = useState(0);

  const isSearching = rideStatus === 'searching';
  const elapsed = useElapsed(isSearching);

  // Female driver only: after the dashboard's wait with no taker, offer to
  // look for any driver instead (the passenger can also keep waiting).
  const appConfig = useAppConfig();
  const femaleWait = Number(appConfig.femaleDriver?.waitSeconds) || 60;
  const [keepWaitingUntil, setKeepWaitingUntil] = useState(femaleWait);
  const [widening, setWidening] = useState(false);
  const askToWiden =
    isSearching && rideData?.femaleDriverOnly === true && elapsed >= keepWaitingUntil;

  // Bidding: drivers' counter-offers for this ride, live.
  const [offers, setOffers] = useState([]);
  const [taking, setTaking] = useState(null);
  const [raising, setRaising] = useState(false);
  // When this phone first saw each offer (keyed by driver and send time, so
  // a fresh offer from the same driver starts its own clock).
  const seenAt = useRef(new Map());
  // Offers come on a bidding ride, or on a BID JOB (functions/bidJobs.js)
  // that lets drivers further out name their price.
  const takesOffers = Boolean(rideData?.bidding || rideData?.bidJob?.allowCounter);
  useEffect(() => {
    if (!rideId || !takesOffers) return undefined;
    return onSnapshot(
      collection(db, 'rides', rideId, 'offers'),
      (snap) => {
        const now = Date.now();
        // A buzz once per new driver offer (each offer key is seen once),
        // not on every update of the list.
        let freshOffer = false;
        setOffers(
          snap.docs.map((d) => {
            const data = d.data();
            const key = `${d.id}:${data.sentAtMs}`;
            if (!seenAt.current.has(key)) {
              seenAt.current.set(key, now);
              if (data.status === 'pending') freshOffer = true;
            }
            return { id: d.id, ...data, seenAtMs: seenAt.current.get(key) };
          })
        );
        if (freshOffer) haptics.warning();
      },
      (error) => console.log('Offers listener error:', error)
    );
  }, [rideId, takesOffers]);

  // `elapsed` ticks every second, so expired offers drop out on their own.
  const liveOffers = offers
    .filter((o) => o.status === 'pending' && offerIsLive(o, Date.now(), o.seenAtMs))
    .sort((a, b) => a.price - b.price)
    .slice(0, 4);

  // Open the sheet when something needs the passenger: a declined card, the
  // female-driver question, or a new driver offer.
  const needsAttention =
    rideData?.paymentStatus === 'auth_failed' || askToWiden || liveOffers.length > 0;
  const offerCount = liveOffers.length;
  useEffect(() => {
    if (needsAttention) setCompact(false);
  }, [needsAttention, offerCount]);

  const takeOffer = async (offer) => {
    setTaking(offer.driverId);
    try {
      await acceptCounterOffer(rideId, offer);
      // The ride listener hands over to tracking.
    } catch (error) {
      haptics.error();
      Alert.alert('Could not take that offer', error.message || 'It may have just run out. Please try another offer.');
    } finally {
      setTaking(null);
    }
  };

  const bumpOffer = async (by) => {
    if (!rideData) return;
    setRaising(true);
    try {
      await raiseOffer(rideId, rideData, Number(rideData.offeredFare || rideData.fareEstimate) + by);
    } catch (error) {
      haptics.error();
      Alert.alert('Could not raise your offer', 'Your offer is unchanged. Check your connection and try again.');
    } finally {
      setRaising(false);
    }
  };

  const findAnyDriver = async () => {
    setWidening(true);
    try {
      await updateDoc(doc(db, 'rides', rideId), {
        femaleDriverOnly: false,
        femalePreferenceDropped: true,
      });
    } catch (error) {
      haptics.error();
      Alert.alert('Could not update your ride', 'We are still looking for a female driver. Check your connection and try again.');
    } finally {
      setWidening(false);
    }
  };

  /* A radar sweep: it says "we are looking", without claiming to know how
     close we are to finding someone. */
  useEffect(() => {
    if (!isSearching) return undefined;
    const loop = Animated.loop(
      Animated.timing(pulse, {
        toValue: 1,
        duration: 2000,
        useNativeDriver: true,
        easing: Easing.out(Easing.ease),
      })
    );
    loop.start();
    return () => loop.stop();
  }, [isSearching, pulse]);

  useEffect(() => {
    if (!rideId) return undefined;

    const unsubscribe = onSnapshot(doc(db, 'rides', rideId), (docSnap) => {
      if (!docSnap.exists()) {
        Alert.alert('Ride not found', 'We could not load this ride.');
        navigation.goBack();
        return;
      }

      const data = docSnap.data();
      setRideData(data);
      setRideStatus(data.status);

      // Let the "driver found" card be read before handing over to tracking.
      if (data.status === 'accepted' && data.driverId && !hasNavigatedToTracking.current) {
        hasNavigatedToTracking.current = true;
        // Once, guarded by the ref above: a driver has taken the job.
        haptics.success();
        handoverTimer.current = setTimeout(() => {
          navigation.replace('RideTracking', { rideId });
        }, 2500);
      }

      // Opened late (say from an old offer notification) when the ride has
      // already moved on: tracking forwards to the right screen itself.
      if (['arrived', 'ongoing', 'completed'].includes(data.status) && !hasNavigatedToTracking.current) {
        hasNavigatedToTracking.current = true;
        navigation.replace('RideTracking', { rideId });
        return;
      }

      // Leave once. Cancelling used to call goBack twice, popping an extra screen.
      if ((data.status === 'cancelled' || data.status === 'canceled') && !hasLeftScreen.current) {
        hasLeftScreen.current = true;
        if (data.cancelledBy === 'timeout') {
          // The server gave up after nobody took the job.
          haptics.warning();
          Alert.alert('No drivers found', 'No driver was free to take your ride. Please try booking again in a few minutes.');
          navigation.popToTop();
          return;
        }
        if (data.cancelledBy === 'system' && data.cancelMessage) {
          // The server refused the booking (outside every city, or a promo
          // code that could not be used) and says why.
          haptics.error();
          Alert.alert('Booking not accepted', data.cancelMessage);
          navigation.popToTop();
          return;
        }
        if (!cancelledByMe.current) {
          Alert.alert('Ride cancelled', 'This ride has been cancelled.');
        }
        // This screen replaced the fare screen, so going back could land on
        // the address search; home is where a cancelled booking belongs.
        navigation.popToTop();
      }
    });

    return () => {
      unsubscribe();
      // Without this, cancelling inside the handover window navigates a screen
      // that is already gone.
      if (handoverTimer.current) clearTimeout(handoverTimer.current);
    };
  }, [rideId, navigation]);

  const fitMap = () => {
    if (!mapRef.current || !rideData) return;
    const coords = validCoords(rideData.pickupLocation, ...stopsOf(rideData), rideData.dropoffLocation);
    if (!coords.length) return;
    mapRef.current.fitToCoordinates(coords, {
      edgePadding: { top: 120, right: 60, bottom: (sheetHeight || 400) + 40, left: 60 },
      animated: true,
    });
  };

  // Refit when the sheet grows or shrinks, so the route is never under it.
  useEffect(() => {
    if (sheetHeight) fitMap();
  }, [sheetHeight]);

  const handleCancelRequest = () => {
    Alert.alert('Cancel this ride?', 'You have not been charged.', [
      { text: 'Keep looking', style: 'cancel' },
      {
        text: 'Cancel ride',
        style: 'destructive',
        onPress: async () => {
          const currentUser = getAuth().currentUser;
          if (!currentUser) return;
          try {
            setCancelling(true);
            cancelledByMe.current = true;
            await updateDoc(doc(db, 'rides', rideId), {
              status: 'cancelled',
              cancelledBy: 'rider',
              cancelledAt: serverTimestamp(),
            });
            await updateDoc(doc(db, 'riders', currentUser.uid), { currentRideId: null });
            // The listener above leaves the screen.
          } catch (error) {
            cancelledByMe.current = false;
            console.error('Failed to cancel ride:', error);
            haptics.error();
            Alert.alert('Could not cancel', 'Check your connection and try again.');
            setCancelling(false);
          }
        },
      },
    ]);
  };

  if (!rideData) {
    return (
      <Screen scroll={false}>
        <Loading label="Loading your ride…" />
      </Screen>
    );
  }

  const { pickupLocation, dropoffLocation, fareEstimate, route: rideRoute } = rideData;
  const distanceKm = rideRoute?.distanceKm || 0;
  const durationMinutes = rideRoute?.durationMinutes || 0;
  const isAccepted = rideStatus === 'accepted' && rideData.driverId;

  const clock = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`;

  // No usable coordinates means no map, rather than a map of the Atlantic.
  const initialRegion = regionCovering([pickupLocation, dropoffLocation], 0.05);

  const haloStyle = {
    opacity: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.5, 0] }),
    transform: [{ scale: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.6, 2.4] }) }],
  };

  return (
    <SafeAreaView style={styles.container}>
      {initialRegion ? (
        <MapView
          customMapStyle={PASSENGER_MAP_STYLE}
          ref={mapRef}
          provider={PROVIDER_GOOGLE}
          style={StyleSheet.absoluteFill}
          initialRegion={initialRegion}
          onMapReady={fitMap}
          showsCompass={false}
          toolbarEnabled={false}
        >
          {isCoord(pickupLocation) ? (
            <Marker coordinate={pickupLocation} anchor={{ x: 0.5, y: 0.5 }}>
              <View style={styles.originMarker} />
            </Marker>
          ) : null}
          {isCoord(dropoffLocation) ? (
            <Marker coordinate={dropoffLocation} anchor={{ x: 0.5, y: 1 }}>
              <Ionicons name="location" size={30} color={COLORS.midnight} />
            </Marker>
          ) : null}
          {stopsOf(rideData).map((s, i) => (
            <Marker key={`stop-${i}`} coordinate={{ latitude: s.latitude, longitude: s.longitude }} anchor={{ x: 0.5, y: 0.5 }}>
              <StopPin number={i + 1} />
            </Marker>
          ))}
          {isCoord(pickupLocation) && isCoord(dropoffLocation) ? (
            <RouteDirections
              origin={pickupLocation}
              destination={dropoffLocation}
              waypoints={stopsOf(rideData)}
              strokeWidth={4}
              strokeColor={COLORS.primary}
            />
          ) : null}
        </MapView>
      ) : (
        <View style={StyleSheet.absoluteFill}>
          <MapUnavailable note="We do not have map coordinates for this trip." />
        </View>
      )}

      <View style={styles.topBar}>
        <IconButton icon="chevron-back" onPress={() => navigation.goBack()} accessibilityLabel="Go back" />
      </View>

      <View style={styles.sheet} onLayout={(e) => setSheetHeight(e.nativeEvent.layout.height)}>
      <Sheet>
        {isSearching && compact ? (
          <View style={styles.compactRow}>
            <View style={styles.compactRadar}>
              <Animated.View style={[styles.compactHalo, haloStyle]} />
              <View style={styles.compactCore}>
                <Ionicons name="car-sport" size={18} color={COLORS.lime} />
              </View>
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.compactTitle} numberOfLines={1}>
                {rideData.femaleDriverOnly ? 'Finding a female driver' : 'Finding your driver'}
              </Text>
              <Text style={TYPE.small} numberOfLines={1}>
                Looking for {clock} · {money(fareEstimate, rideData.currency)}
              </Text>
            </View>
            <IconButton
              icon="chevron-up"
              tone="dark"
              onPress={() => setCompact(false)}
              accessibilityLabel="Show search details"
            />
          </View>
        ) : null}

        {isSearching && !compact ? (
          <View style={styles.searching}>
            <View style={styles.collapse}>
              <IconButton
                icon="chevron-down"
                onPress={() => setCompact(true)}
                accessibilityLabel="Show more of the map"
              />
            </View>
            <View style={styles.radar}>
              <Animated.View style={[styles.halo, haloStyle]} />
              <View style={styles.radarCore}>
                <Ionicons name="car-sport" size={26} color={COLORS.lime} />
              </View>
            </View>

            <Text style={TYPE.label}>Searching</Text>
            <Text style={styles.searchTitle}>
              {rideData.femaleDriverOnly ? 'Finding a female driver' : 'Finding your driver'}
            </Text>
            <Text style={styles.searchClock}>Looking for {clock}</Text>

            {/* The card was declined: at booking (functions/index.js
                holdAtBooking, e.g. insufficient funds), or when a driver
                accepted. No driver is asked until another card works:
                picking a saved card or adding one restarts the search
                (resumeAfterNewCard). */}
            {rideData.paymentStatus === 'auth_failed' ? (
              <View style={styles.widen}>
                <Banner
                  tone="danger"
                  icon="card-outline"
                  title="Your card was declined"
                  body={rideData.paymentFailure?.message || 'Try a different card to keep searching.'}
                  action={
                    <View style={styles.widenRow}>
                      <Button
                        title="Use another card"
                        variant="secondary"
                        size="small"
                        style={{ flex: 1 }}
                        onPress={() => navigation.navigate('AddPayment', { screen: 'AllPaymentMethods' })}
                      />
                      <Button
                        title="Add a card"
                        size="small"
                        style={{ flex: 1 }}
                        onPress={() => navigation.navigate('AddPayment', { screen: 'AddPaymentMethod' })}
                      />
                    </View>
                  }
                />
              </View>
            ) : null}

            {askToWiden ? (
              <View style={styles.widen}>
                <Banner
                  tone="warning"
                  title="No female driver is free right now"
                  body="Switch the preference off for this ride and we will find the nearest driver."
                  action={
                    <View style={styles.widenRow}>
                      <Button
                        title="Keep waiting"
                        variant="secondary"
                        size="small"
                        style={{ flex: 1 }}
                        onPress={() => setKeepWaitingUntil(elapsed + femaleWait)}
                      />
                      <Button
                        title="Find any driver"
                        size="small"
                        style={{ flex: 1 }}
                        onPress={findAnyDriver}
                        loading={widening}
                      />
                    </View>
                  }
                />
              </View>
            ) : null}

            {rideData.bidJob && !rideData.bidding ? (
              <Text style={[TYPE.small, { marginTop: SPACE[3] }]}>
                No driver nearby took it yet, so we've asked drivers further away too.
                {rideData.bidJob.allowCounter ? ' They may offer you their price.' : ''}
              </Text>
            ) : null}

            {takesOffers ? (
              <View style={styles.bid}>
                {rideData.bidding ? (
                <Card tone="accent" style={styles.bidRow}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.bidLabel}>Your offer</Text>
                    <Text style={styles.bidValue}>{money(rideData.offeredFare ?? fareEstimate, rideData.currency)}</Text>
                  </View>
                  <Button
                    title={`Raise ${money(1, rideData.currency)}`}
                    variant="dark"
                    size="small"
                    onPress={() => bumpOffer(1)}
                    loading={raising}
                  />
                </Card>
                ) : null}

                {liveOffers.length ? (
                  <Text style={[TYPE.label, { marginTop: SPACE[4], marginBottom: SPACE[2] }]}>Drivers offering</Text>
                ) : !rideData.bidding ? null : (
                  <Text style={[TYPE.small, { marginTop: SPACE[3] }]}>
                    Nearby drivers can accept your offer or come back with theirs.
                  </Text>
                )}
                {liveOffers.map((o) => {
                  // Timed from when this phone first saw the offer, the same
                  // as offerIsLive: the driver's clock can be minutes out.
                  const offerLength = Number(o.expiresAtMs) - Number(o.sentAtMs);
                  const endsAt = o.seenAtMs && offerLength > 0 ? o.seenAtMs + offerLength : Number(o.expiresAtMs);
                  const left = Math.max(0, Math.round((endsAt - Date.now()) / 1000));
                  return (
                    <FadeIn key={o.id}>
                    <Card style={styles.driverOffer}>
                      <Avatar name={o.driverName || 'D'} size={44} />
                      <View style={{ flex: 1 }}>
                        <View style={styles.offerNameRow}>
                          <Text style={styles.offerName} numberOfLines={1}>{o.driverName || 'Driver'}</Text>
                          {o.rating ? (
                            <View style={styles.rating}>
                              <Ionicons name="star" size={13} color={COLORS.star} />
                              <Text style={styles.ratingText}>{Number(o.rating).toFixed(1)}</Text>
                            </View>
                          ) : null}
                        </View>
                        <Text style={TYPE.caption} numberOfLines={1}>
                          {[o.vehicle, `${left}s left`].filter(Boolean).join(' · ')}
                        </Text>
                      </View>
                      <View style={styles.offerRight}>
                        <Text style={styles.offerPrice}>{money(o.price, rideData.currency)}</Text>
                        <Button
                          title="Accept"
                          size="small"
                          style={styles.acceptBtn}
                          onPress={() => takeOffer(o)}
                          disabled={!!taking}
                          loading={taking === o.driverId}
                          accessibilityLabel={`Accept ${o.driverName || 'this driver'}'s offer of ${money(o.price, rideData.currency)}`}
                        />
                      </View>
                    </Card>
                    </FadeIn>
                  );
                })}
              </View>
            ) : null}

            <View style={styles.facts}>
              <Fact icon="card-outline" text={money(fareEstimate, rideData.currency)} />
              <Fact icon="navigate-outline" text={distanceText(distanceKm)} />
              <Fact icon="time-outline" text={`${Math.ceil(durationMinutes)} min`} />
            </View>

            <TouchableOpacity
              style={[styles.cancel, cancelling && { opacity: 0.5 }]}
              onPress={handleCancelRequest}
              disabled={cancelling}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityState={{ disabled: cancelling, busy: cancelling }}
            >
              <Text style={styles.cancelText}>
                {cancelling ? 'Cancelling…' : 'Cancel ride'}
              </Text>
            </TouchableOpacity>
          </View>
        ) : null}

        {isAccepted ? (
          <FadeIn style={styles.accepted}>
            <View style={styles.foundRow}>
              <View style={styles.foundTick}>
                <Ionicons name="checkmark" size={18} color={COLORS.midnight} />
              </View>
              <View>
                <Text style={TYPE.label}>Good news</Text>
                <Text style={styles.foundText}>Driver found</Text>
              </View>
            </View>

            <View style={styles.journey}>
              <RouteLine
                compact
                pickup={pickupLocation.address}
                dropoff={endAddress(rideData)}
              />
              <StopRows ride={rideData} />
              <BookedForLine ride={rideData} live style={{ marginTop: SPACE[3] }} />
            </View>

            <View style={styles.fareRow}>
              <View>
                <Text style={TYPE.label}>Trip fare</Text>
                <Text style={styles.fareSub}>Includes VAT</Text>
              </View>
              <Text style={styles.fareValue}>{money(fareEstimate, rideData.currency)}</Text>
            </View>

            <Text style={styles.handover}>Opening live tracking…</Text>
          </FadeIn>
        ) : null}
      </Sheet>
      </View>
    </SafeAreaView>
  );
}

function Fact({ icon, text }) {
  return (
    <View style={styles.fact}>
      <Ionicons name={icon} size={15} color={COLORS.inkSoft} />
      <Text style={styles.factText}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.surface },

  originMarker: {
    width: 16, height: 16, borderRadius: 8,
    backgroundColor: COLORS.lime, borderWidth: 3, borderColor: COLORS.midnight,
  },

  topBar: { position: 'absolute', top: SPACE[3], left: SPACE[5] },

  sheet: { position: 'absolute', left: 0, right: 0, bottom: 0 },

  compactRow: { flexDirection: 'row', alignItems: 'center', gap: SPACE[3], paddingBottom: SPACE[2] },
  compactRadar: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  compactHalo: {
    position: 'absolute', width: 48, height: 48, borderRadius: 24,
    backgroundColor: COLORS.lime,
  },
  compactCore: {
    width: 40, height: 40, borderRadius: 20,
    backgroundColor: COLORS.midnight,
    alignItems: 'center', justifyContent: 'center',
  },
  compactTitle: { ...TYPE.subhead, fontSize: 18, color: COLORS.midnight },

  searching: { alignItems: 'center' },
  collapse: { position: 'absolute', top: 0, right: 0, zIndex: 1 },
  radar: { width: 96, height: 96, alignItems: 'center', justifyContent: 'center', marginBottom: SPACE[4] },
  halo: {
    position: 'absolute', width: 96, height: 96, borderRadius: 48,
    backgroundColor: COLORS.lime,
  },
  radarCore: {
    width: 62, height: 62, borderRadius: 31,
    backgroundColor: COLORS.midnight,
    alignItems: 'center', justifyContent: 'center',
  },
  searchTitle: { ...TYPE.title, marginTop: SPACE[1], textAlign: 'center' },
  searchClock: { ...TYPE.small, marginTop: SPACE[1] },

  widen: { alignSelf: 'stretch', marginTop: SPACE[4] },
  widenRow: { flexDirection: 'row', gap: SPACE[2] },

  bid: { alignSelf: 'stretch', marginTop: SPACE[4] },
  bidRow: { flexDirection: 'row', alignItems: 'center', gap: SPACE[3], padding: SPACE[4] },
  bidLabel: { ...TYPE.label, color: COLORS.midnight },
  bidValue: { ...TYPE.figure, marginTop: 2 },
  driverOffer: {
    flexDirection: 'row', alignItems: 'center', gap: SPACE[3],
    padding: SPACE[3], marginBottom: SPACE[2],
  },
  offerNameRow: { flexDirection: 'row', alignItems: 'center', gap: SPACE[2] },
  offerName: { ...TYPE.callout, flexShrink: 1 },
  rating: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  ratingText: { ...TYPE.caption, color: COLORS.inkSoft, fontWeight: '700' },
  offerRight: { alignItems: 'flex-end', gap: SPACE[1] },
  offerPrice: { ...TYPE.figure, fontSize: 18 },
  acceptBtn: { minHeight: 36, paddingHorizontal: SPACE[3] },

  facts: {
    flexDirection: 'row', gap: SPACE[2], flexWrap: 'wrap',
    marginTop: SPACE[5], alignSelf: 'stretch', justifyContent: 'center',
  },
  fact: {
    flexDirection: 'row', alignItems: 'center', gap: SPACE[2],
    paddingHorizontal: SPACE[3], height: 34, borderRadius: RADIUS.pill,
    backgroundColor: COLORS.fill,
  },
  factText: { ...TYPE.small, color: COLORS.ink, fontWeight: '700' },

  // A quiet red pill: destructive, but not the screen's main action.
  cancel: {
    alignSelf: 'stretch', minHeight: 52,
    alignItems: 'center', justifyContent: 'center',
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.redSoft,
    marginTop: SPACE[5],
  },
  cancelText: { fontSize: 16, fontWeight: '800', color: COLORS.red },

  accepted: { paddingBottom: SPACE[2] },
  foundRow: { flexDirection: 'row', alignItems: 'center', gap: SPACE[3] },
  foundTick: {
    width: 40, height: 40, borderRadius: 20, backgroundColor: COLORS.lime,
    alignItems: 'center', justifyContent: 'center',
  },
  foundText: { ...TYPE.heading },

  journey: {
    marginTop: SPACE[5], paddingTop: SPACE[5],
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: COLORS.line,
  },

  fareRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    marginTop: SPACE[5], paddingTop: SPACE[4],
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: COLORS.line,
  },
  fareSub: { ...TYPE.small, marginTop: 2 },
  fareValue: { ...TYPE.figure },

  handover: { ...TYPE.small, textAlign: 'center', marginTop: SPACE[5] },
});
