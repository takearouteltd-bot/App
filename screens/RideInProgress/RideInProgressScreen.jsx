import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  StyleSheet,
  SafeAreaView,
  TouchableOpacity,
} from 'react-native';
import { Text } from '../../components/ui/Text';
import { Alert } from '../../components/ui/alert';
import MapView, { Marker, PROVIDER_GOOGLE } from 'react-native-maps';
import CarMarker from '../../components/CarMarker';
import { remainingStops } from '../../utils/stops';
import { endAddress, onWayOut, turnPoint, useReturnWaiting } from '../../utils/returnTrip';
import RouteDirections from '../../components/RouteDirections';
import StopRows, { StopPin } from '../../components/trips/StopRows';
import BookedForLine from '../../components/BookedForLine';
import { useRoute, useNavigation } from '@react-navigation/native';
import { Ionicons } from '@expo/vector-icons';
import { doc, onSnapshot, updateDoc, serverTimestamp } from 'firebase/firestore';
import { getAuth } from 'firebase/auth';
import { db } from '../../config/firebase';
import SafetyButton from '../../components/SafetyButton';
import ShareTripButton from '../../components/ShareTripButton';
import DriverPhotoPlate from '../../components/DriverPhotoPlate';
import PayByCardInstead from '../../components/PayByCardInstead';
import { confirmMaskedCall } from '../../utils/calling';
import { watchDriver } from '../../utils/rideDriver';
import { currencySymbol, getAppConfig, money } from '../../utils/appConfig';
import {
  canChangeDestination,
  isPending,
  latestChange,
  quoteChange,
  requestChange,
  secondsLeft,
} from '../../utils/destinationChange';
import {
  COLORS,
  TYPE,
  SPACE,
  RADIUS,
  Banner,
  Screen,
  Sheet,
  Card,
  Button,
  PresenceDot,
  IconButton,
  RouteLine,
  Loading,
  MapUnavailable,
  FadeIn,
  isCoord,
  validCoords,
  regionCovering,
} from '../../components/ui/kit';
import { PASSENGER_MAP_STYLE } from '../../utils/passengerMapStyle';
import { haptics } from '../../utils/haptics';


export default function RideInProgressScreen() {
  const route = useRoute();
  const navigation = useNavigation();
  const { rideId } = route.params;

  const mapRef = useRef(null);

  const [ride, setRide] = useState(null);
  const [driverData, setDriverData] = useState(null);
  const [driverLocation, setDriverLocation] = useState(null);
  const [ending, setEnding] = useState(false);
  // "Follow trip": the sheet shrinks to one line and the map follows the car.
  const [following, setFollowing] = useState(false);
  const [etaMinutes, setEtaMinutes] = useState(null);
  // A return trip: the driver waiting at the far end (utils/returnTrip.js).
  const returnClock = useReturnWaiting(ride);
  const [sheetHeight, setSheetHeight] = useState(360);
  // Changing the destination (utils/destinationChange.js): pricing or
  // sending a request, the request whose outcome the passenger closed, and a
  // clock for the driver's countdown.
  const [changeBusy, setChangeBusy] = useState(false);
  const [seenChange, setSeenChange] = useState(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    if (!rideId) return undefined;

    let hasFinished = false;
    let finishTimer = null;
    let endTimer = null;

    const unsubscribe = onSnapshot(doc(db, 'rides', rideId), (snap) => {
      if (!snap.exists()) return;
      const data = snap.data();
      setRide(data);

      /* Ended early by the passenger: the server is about to complete this at
         the fare so far. Wait for that, so they land on the summary, which
         shows what to pay (in cash too) and lets them rate the driver. If it
         never comes, don't leave them on a live-trip screen. */
      if (data.status === 'ongoing' && endTimer) {
        clearTimeout(endTimer);
        endTimer = null;
      }
      if (
        (data.status === 'cancelled' || data.status === 'canceled') &&
        data.endedEarly === true && data.cancelledBy === 'rider' && !hasFinished
      ) {
        if (!endTimer) {
          endTimer = setTimeout(() => {
            hasFinished = true;
            Alert.alert('Trip ended', 'We are still working out the fare. You will find it in Your trips.');
            navigation.popToTop();
          }, 30000);
        }
        return;
      }

      // The driver can abandon a trip that cannot be finished.
      if ((data.status === 'cancelled' || data.status === 'canceled') && !hasFinished) {
        hasFinished = true;
        if (data.cancelledBy === 'driver') {
          haptics.warning();
          Alert.alert(
            'Trip ended',
            'Your driver could not finish this trip. You have not been charged.'
          );
        }
        navigation.popToTop();
        return;
      }

      if (data.status === 'completed' && !hasFinished) {
        hasFinished = true;
        if (endTimer) clearTimeout(endTimer);
        // Once (hasFinished): the trip is done.
        haptics.success();
        // A short beat so the sheet does not vanish mid-sentence.
        finishTimer = setTimeout(() => {
          navigation.reset({
            index: 0,
            routes: [{ name: 'RiderRideCompleted', params: { rideId } }],
          });
        }, 600);
      }
    });

    return () => {
      unsubscribe();
      if (finishTimer) clearTimeout(finishTimer);
      if (endTimer) clearTimeout(endTimer);
    };
  }, [rideId, navigation]);

  useEffect(() => {
    if (!ride?.driverId) return undefined;

    return watchDriver(ride.driverId, (driver) => {
      setDriverData(driver);
      if (isCoord(driver.location)) {
        setDriverLocation({
          latitude: driver.location.latitude,
          longitude: driver.location.longitude,
          heading: typeof driver.heading === 'number' ? driver.heading : null,
        });
      }
    });
  }, [ride?.driverId]);

  /* Same fix as the tracking screen: no more fitting only once the driver's
     location exists, which left the map at 0,0 off West Africa. */
  const recenterMap = () => {
    if (!ride) return;
    // Once moving, what matters is the car and where it's going, not where
    // the trip started.
    const coords = driverLocation
      ? validCoords(driverLocation, ...remainingStops(ride), ride.dropoffLocation)
      : validCoords(ride.pickupLocation, ride.dropoffLocation);
    if (!coords.length) return;
    mapRef.current?.fitToCoordinates(coords, {
      edgePadding: { top: 130, right: 70, bottom: sheetHeight + 50, left: 70 },
      animated: true,
    });
  };

  const lastFollow = useRef(0);
  useEffect(() => {
    if (!following || !driverLocation) return;
    const now = Date.now();
    if (now - lastFollow.current < 4000) return;
    lastFollow.current = now;
    recenterMap();
  }, [following, driverLocation, sheetHeight]);

  const hasFitDriver = useRef(false);
  useEffect(() => {
    if (!ride || !driverLocation || hasFitDriver.current) return;
    hasFitDriver.current = true;
    recenterMap();
  }, [ride, driverLocation]);

  const handleChat = () => {
    navigation.navigate('ChatScreen', {
      rideId,
      currentUser: { uid: ride.riderId },
      userType: 'rider',
      otherUserName: driverData?.displayName || driverData?.fullName || 'Driver',
      otherUserPhoto: driverData?.selfieUrl,
    });
  };

  // Masked call through Twilio. Neither side sees a real number.
  const handleCall = () => confirmMaskedCall(rideId, 'your driver');

  /* ================= CHANGE DESTINATION =================
     The passenger picks a place on the search screen, sees the new price,
     and it goes to the driver to accept. The server prices it from where
     the car is and does the rest (functions/destinationChange.js). */
  const shortName = (p) => String(p?.address || p?.description || '').split(',')[0] || 'the new place';

  const sendChange = async (place, total) => {
    setChangeBusy(true);
    try {
      const result = await requestChange(rideId, place, total);
      if (result?.priceChanged) {
        // The car moved on while they decided: show the new price first.
        confirmChange(place, result.quote);
      }
    } catch (error) {
      haptics.error();
      Alert.alert('Could not change the destination', error?.message || 'Your trip continues as booked. Please try again.');
    } finally {
      setChangeBusy(false);
    }
  };

  const confirmChange = (place, quote) => {
    Alert.alert(
      'Change destination?',
      `Go to ${shortName(place)} instead. New price ${money(quote.total, quote.currency)} ` +
        `(was ${money(quote.was, quote.currency)}). Your driver has to accept the change.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Send to driver', onPress: () => sendChange(place, quote.total) },
      ]
    );
  };

  // The place chosen on the search screen arrives as a route param. It is
  // cleared straight away so it is priced once; clearing it must not cancel
  // the pricing already on its way, so only leaving the screen does.
  const changeTo = route.params?.changeTo;
  const mounted = useRef(true);
  useEffect(() => () => {
    mounted.current = false;
  }, []);
  useEffect(() => {
    if (!changeTo) return;
    navigation.setParams({ changeTo: undefined });
    setChangeBusy(true);
    quoteChange(rideId, changeTo)
      .then((result) => {
        if (mounted.current && result?.quote) confirmChange(changeTo, result.quote);
      })
      .catch((error) => {
        if (!mounted.current) return;
        haptics.error();
        Alert.alert('Could not change the destination', error?.message || 'Your trip continues as booked. Please try again.');
      })
      .finally(() => {
        if (mounted.current) setChangeBusy(false);
      });
    // confirmChange only reads state through its arguments.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changeTo, rideId, navigation]);

  const change = latestChange(ride);
  const changePending = isPending(change, now);
  useEffect(() => {
    if (!changePending) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [changePending]);

  // The driver answered a change of destination while the passenger
  // watched: one buzz when the request stops being pending, kind by answer.
  const wasPending = useRef(false);
  useEffect(() => {
    if (wasPending.current && !changePending && change) {
      if (change.state === 'accepted') haptics.success();
      else haptics.warning();
    }
    wasPending.current = changePending;
    // Keyed on the pending flag only: one buzz per request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changePending]);

  /* Ending a trip that is already under way. The ride is marked cancelled
     with endedEarly; the chargeTripEndedEarly function then completes it at
     the fare so far (the share of the journey done), so the passenger pays
     for that part and gets a receipt. When the office has set "Passenger
     ends the trip early: full fare" (fares.earlyEndFullFare), the whole
     fare is charged instead, and they are told so before they end it. */
  const handleEndEarly = () => {
    if (ending) return;
    const fullFare = Number(getAppConfig()?.fares?.earlyEndFullFare) > 0;
    Alert.alert(
      'End this trip early?',
      fullFare
        ? 'Your driver will be told to pull over when it is safe. You still pay the full fare for this trip.'
        : 'Your driver will be told to pull over when it is safe. You pay only for the part of the journey done so far.',
      [
        { text: 'Stay in the trip', style: 'cancel' },
        {
          text: 'End trip',
          style: 'destructive',
          onPress: async () => {
            setEnding(true);
            try {
              await updateDoc(doc(db, 'rides', rideId), {
                status: 'cancelled',
                cancelledBy: 'rider',
                cancelReason: 'rider_ended_early',
                endedEarly: true,
                cancelledAt: serverTimestamp(),
              });
              const uid = getAuth().currentUser?.uid;
              if (uid) {
                updateDoc(doc(db, 'riders', uid), { currentRideId: null }).catch(() => null);
              }
              // The ride listener above takes them to the trip summary.
            } catch (error) {
              console.log('Error ending trip:', error);
              haptics.error();
              Alert.alert('Could not end the trip', 'Please try again, or speak to your driver.');
              setEnding(false);
            }
          },
        },
      ]
    );
  };

  if (!ride) {
    return (
      <Screen scroll={false}>
        <Loading label="Loading your ride…" />
      </Screen>
    );
  }

  const { pickupLocation, dropoffLocation } = ride;
  // How the latest request ended, until the passenger closes it (or for two
  // minutes, so coming back to the screen later doesn't show it again). A
  // request left pending past its time reads as not taken: the server
  // closes it.
  const answeredMs = change?.answeredAt?.toMillis?.() || change?.expiresAt?.toMillis?.() || 0;
  const changeOutcome =
    change && change.n !== seenChange && !changePending && now - answeredMs < 120000
      ? change.state === 'accepted'
        ? 'accepted'
        : ['declined', 'expired', 'pending'].includes(change.state)
        ? 'declined'
        : null
      : null;
  const fare = ride.fare?.finalTotal ?? ride.fare?.total ?? ride.fareEstimate;
  const rating = driverData?.rating ? Number(driverData.rating).toFixed(1) : null;

  // The useful line now is the driver's remaining route to the dropoff.
  const routeFrom = driverLocation || pickupLocation;
  const initialRegion = regionCovering([dropoffLocation, pickupLocation, turnPoint(ride)], 0.05);

  return (
    <SafeAreaView style={styles.container}>
      {initialRegion ? (
      <MapView
        customMapStyle={PASSENGER_MAP_STYLE}
        ref={mapRef}
        provider={PROVIDER_GOOGLE}
        style={StyleSheet.absoluteFill}
        onMapReady={recenterMap}
        initialRegion={initialRegion}
        showsCompass={false}
        toolbarEnabled={false}
      >
        {isCoord(pickupLocation) ? (
          <Marker coordinate={pickupLocation} anchor={{ x: 0.5, y: 0.5 }}>
            <View style={styles.pickupMarker} />
          </Marker>
        ) : null}

        {isCoord(dropoffLocation) ? (
          <Marker coordinate={dropoffLocation} anchor={{ x: 0.5, y: 1 }}>
            <Ionicons name="location" size={30} color={COLORS.midnight} />
          </Marker>
        ) : null}

        {remainingStops(ride).map((s, i) => (
          <Marker key={`stop-${i}`} coordinate={{ latitude: s.latitude, longitude: s.longitude }} anchor={{ x: 0.5, y: 0.5 }}>
            <StopPin number={(Number(ride.stopsCompleted) || 0) + i + 1} />
          </Marker>
        ))}

        {driverLocation ? (
          <CarMarker
            coordinate={{ latitude: driverLocation.latitude, longitude: driverLocation.longitude }}
            heading={driverLocation.heading}
            tone="green"
            size={1.15}
          />
        ) : null}

        {isCoord(routeFrom) && isCoord(dropoffLocation) ? (
          <RouteDirections
            origin={routeFrom}
            destination={dropoffLocation}
            waypoints={remainingStops(ride)}
            strokeWidth={5}
            strokeColor={COLORS.midnight}
            onReady={(r) => {
              // On the way out of a return trip: to the far end, not home.
              const there = onWayOut(ride) && r.legs?.length > 1
                ? r.legs.slice(0, -1).reduce((sum, l) => sum + l.duration, 0)
                : r.duration;
              setEtaMinutes(Math.max(1, Math.round(there)));
            }}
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
        <View style={styles.topRight}>
          <SafetyButton role="rider" rideId={rideId} />
          <IconButton icon="locate" onPress={recenterMap} accessibilityLabel="Recentre the map" />
        </View>
      </View>

      {following ? (
        <View style={styles.sheet} onLayout={(e) => setSheetHeight(e.nativeEvent.layout.height)}>
          <Sheet>
            <View style={styles.followRow}>
              <View style={{ flex: 1 }}>
                <Text style={styles.followTitle} numberOfLines={1}>
                  {returnClock ? returnClock.title : etaMinutes ? `Arriving in ${etaMinutes} min` : 'On your way'}
                </Text>
                <Text style={TYPE.small} numberOfLines={1}>
                  {returnClock ? returnClock.detail : endAddress(ride) || 'To your destination'}
                </Text>
              </View>
              <IconButton
                icon="chevron-up"
                tone="dark"
                onPress={() => setFollowing(false)}
                accessibilityLabel="Show trip details"
              />
            </View>
          </Sheet>
        </View>
      ) : (
      <View style={styles.sheet} onLayout={(e) => setSheetHeight(e.nativeEvent.layout.height)}>
      <Sheet>
        <View style={styles.headRow}>
          <View style={{ flex: 1 }}>
            <Text style={TYPE.label}>Your ride</Text>
            <Text style={TYPE.title}>{returnClock ? 'Your driver is waiting' : 'On your way'}</Text>
            <Text style={[TYPE.small, { marginTop: SPACE[1] }]}>
              {returnClock
                ? "Go back to the car when you're ready to go home."
                : etaMinutes && turnPoint(ride)
                ? `About ${etaMinutes} min ${onWayOut(ride) ? 'to get there' : 'to get back'}.`
                : etaMinutes
                ? `About ${etaMinutes} min to your destination.`
                : 'Your driver is taking you to the dropoff.'}
            </Text>
          </View>
          {fare ? (
            <View style={styles.fareBox}>
              <Text style={TYPE.label}>Fare</Text>
              <Text style={styles.fareValue}>
                {currencySymbol()}
                {Number(fare).toFixed(2)}
              </Text>
            </View>
          ) : null}
        </View>

        {returnClock ? (
          <View style={styles.changeBanner}>
            <Banner tone="info" icon="time-outline" title={returnClock.title} body={returnClock.detail} />
          </View>
        ) : null}

        {/* The driver's details ease in when they arrive instead of popping. */}
        {driverData ? (
          <FadeIn>
          <Card style={styles.driverCard}>
            <DriverPhotoPlate driver={driverData} size={52} badge={<PresenceDot online />} />

            <View style={{ flex: 1 }}>
              <Text style={styles.driverName} numberOfLines={1}>
                {driverData.displayName || driverData.fullName || 'Your driver'}
              </Text>
              <View style={styles.vehicleRow}>
                <Text style={[TYPE.small, { flexShrink: 1 }]} numberOfLines={1}>
                  {[driverData.vehicleColor, driverData.makeModel].filter(Boolean).join(' ') || 'Vehicle'}
                </Text>
                {rating ? (
                  <View style={styles.rating} accessible accessibilityLabel={`Rated ${rating} out of 5`}>
                    <Ionicons name="star" size={13} color={COLORS.star} />
                    <Text style={styles.ratingText}>{rating}</Text>
                  </View>
                ) : null}
              </View>
            </View>
          </Card>
          </FadeIn>
        ) : null}

        {driverData ? (
          <View style={styles.contact}>
            <Button
              title="Message"
              icon="chatbubble-ellipses-outline"
              variant="secondary"
              size="small"
              style={{ flex: 1 }}
              onPress={handleChat}
            />
            <Button
              title="Call"
              icon="call-outline"
              variant="secondary"
              size="small"
              style={{ flex: 1 }}
              onPress={handleCall}
            />
          </View>
        ) : null}

        {/* A live link for a friend or family member (components/ShareTripButton). */}
        {driverData ? <ShareTripButton rideId={rideId} driver={driverData} style={{ marginTop: SPACE[2] }} /> : null}

        {/* A cash trip: pay by card instead (functions/cardSwitch.js). */}
        <PayByCardInstead ride={ride} rideId={rideId} style={styles.changeBanner} />

        {changePending ? (
          <View style={styles.changeBanner}>
            <Banner
              tone="info"
              title="Waiting for your driver to accept…"
              body={`${shortName(change.to)} for ${money(change.newTotal, change.currency)}. ${secondsLeft(change, now)}s left.`}
            />
          </View>
        ) : changeOutcome ? (
          <View style={styles.changeBanner}>
            <Banner
              tone={changeOutcome === 'accepted' ? 'success' : 'warning'}
              title={changeOutcome === 'accepted' ? 'Destination changed' : 'Destination not changed'}
              body={
                changeOutcome === 'accepted'
                  ? `Your driver accepted. You're now going to ${shortName(dropoffLocation)}. New price ${money(change.newTotal, change.currency)}.`
                  : `Your driver couldn't take the change. Your trip continues to ${shortName(dropoffLocation)}.`
              }
              action={<Button size="small" variant="secondary" title="OK" onPress={() => setSeenChange(change.n)} />}
            />
          </View>
        ) : null}

        <View style={styles.journey}>
          <RouteLine
            compact
            pickup={pickupLocation?.address}
            dropoff={endAddress(ride)}
          />
          <StopRows ride={ride} />
          <BookedForLine ride={ride} live style={{ marginTop: SPACE[3] }} />
        </View>

        {driverLocation ? (
          <Button
            title="Follow trip"
            icon="navigate"
            style={{ marginTop: SPACE[4] }}
            onPress={() => {
              lastFollow.current = 0;
              setFollowing(true);
            }}
          />
        ) : null}

        {canChangeDestination(ride, now) ? (
          <Button
            title={changeBusy ? 'Working out the price…' : 'Change destination'}
            icon="swap-horizontal"
            variant="secondary"
            style={{ marginTop: SPACE[3] }}
            disabled={changeBusy || ending}
            loading={changeBusy}
            // push, not navigate (as "Add stop" in FareEstimationScreen):
            // after an ordinary booking the "Where to?" search is still
            // below this screen, and navigate went back to it, closing the
            // trip; picking a place then opened a trip screen with no ride
            // ("Missing trip", audit 19 Nov 2026). DestinationScreen comes
            // back here with merge.
            onPress={() => navigation.push('DestinationSearch', { mode: 'change', origin: driverLocation || pickupLocation })}
          />
        ) : null}

        <TouchableOpacity
          style={[styles.endEarly, ending && { opacity: 0.5 }]}
          onPress={handleEndEarly}
          disabled={ending}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityState={{ disabled: ending, busy: ending }}
        >
          <Text style={styles.endEarlyText}>
            {ending ? 'Ending…' : 'End trip early'}
          </Text>
        </TouchableOpacity>
      </Sheet>
      </View>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.surface },

  pickupMarker: {
    width: 14, height: 14, borderRadius: 7,
    backgroundColor: COLORS.lime, borderWidth: 3, borderColor: COLORS.midnight,
  },

  topBar: {
    position: 'absolute', top: SPACE[3], left: SPACE[5], right: SPACE[5],
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
  },
  topRight: { flexDirection: 'row', gap: SPACE[2] },

  sheet: { position: 'absolute', left: 0, right: 0, bottom: 0 },
  followRow: { flexDirection: 'row', alignItems: 'center', gap: SPACE[3], paddingBottom: SPACE[2] },
  followTitle: { ...TYPE.subhead, fontSize: 18, color: COLORS.midnight },

  headRow: { flexDirection: 'row', alignItems: 'flex-start', gap: SPACE[4] },
  fareBox: { alignItems: 'flex-end' },
  fareValue: { ...TYPE.figure, marginTop: 2 },

  driverCard: {
    flexDirection: 'row', alignItems: 'center', gap: SPACE[3],
    marginTop: SPACE[4], padding: SPACE[4],
  },
  driverName: { ...TYPE.subhead, fontSize: 17, color: COLORS.midnight },
  vehicleRow: { flexDirection: 'row', alignItems: 'center', gap: SPACE[2], marginTop: 2 },
  rating: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  ratingText: { ...TYPE.caption, color: COLORS.inkSoft, fontWeight: '700' },
  contact: { flexDirection: 'row', gap: SPACE[2], marginTop: SPACE[3] },

  changeBanner: { marginTop: SPACE[4] },

  journey: {
    marginTop: SPACE[4], paddingTop: SPACE[4],
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: COLORS.line,
  },

  // A quiet red pill: destructive, but not the screen's main action.
  endEarly: {
    minHeight: 52, marginTop: SPACE[4],
    alignItems: 'center', justifyContent: 'center',
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.redSoft,
  },
  endEarlyText: { fontSize: 16, fontWeight: '800', color: COLORS.red },
});
