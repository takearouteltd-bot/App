import React, { useState, useEffect } from 'react';
import { View, StyleSheet } from 'react-native';
import { Text } from '../../../components/ui/Text';
import { Alert } from '../../../components/ui/alert';
import { Ionicons } from '@expo/vector-icons';
import { useNavigation, useRoute } from '@react-navigation/native';
import MapView, { Marker, Polyline, PROVIDER_GOOGLE } from 'react-native-maps';
import { arrayRemove, arrayUnion, doc, onSnapshot, setDoc, deleteField } from 'firebase/firestore';
import { auth, db } from '../../../config/firebase';
import { money } from '../../../utils/appConfig';
import { loadDriverCard } from '../../../utils/rideDriver';
import { stopsOf } from '../../../utils/stops';
import { endAddress, turnPoint } from '../../../utils/returnTrip';
import EmailReceiptButton from '../../../components/EmailReceiptButton';
import StarRating from '../../../components/StarRating';
import TipCard from '../../../components/TipCard';
import { paidTip } from '../../../utils/tips';
import StopRows from '../../../components/trips/StopRows';
import TripChangeNotes from '../../../components/trips/TripChangeNotes';
import ExtendedTripCard from '../../../components/trips/ExtendedTripCard';
import BookedForLine from '../../../components/BookedForLine';
import { STATUS_LABEL, STATUS_PILL } from '../../../components/trips/TripsList';
import {
  COLORS, TYPE, SPACE, RADIUS, Screen, ScreenHeader, Card, Button, Avatar, StatusPill, StatRow,
  RouteLine, Skeleton, formatWhen,
} from '../../../components/ui/kit';
import { haptics } from '../../../utils/haptics';
import { distanceText } from '../../../utils/routes';
import { classLabel } from '../../../constants/vehicleClasses';
import { PASSENGER_MAP_STYLE } from '../../../utils/passengerMapStyle';

export default function RiderTripDetailsScreen() {
  const navigation = useNavigation();
  const route = useRoute();
  const { trip } = route.params;

  const [driver, setDriver] = useState(null);
  // The trip live, for a tip left from here (the list passed a copy).
  const [live, setLive] = useState(null);
  useEffect(() => {
    if (!trip?.id) return undefined;
    return onSnapshot(
      doc(db, 'rides', trip.id),
      (snap) => snap.exists() && setLive({ id: snap.id, ...snap.data() }),
      () => {}
    );
  }, [trip?.id]);
  const [loadingDriver, setLoadingDriver] = useState(true);
  const [blockedDrivers, setBlockedDrivers] = useState([]);
  const riderId = auth.currentUser?.uid;

  // Drivers this passenger asked not to be matched with.
  useEffect(() => {
    if (!riderId) return undefined;
    return onSnapshot(doc(db, 'riders', riderId), (snap) => {
      const list = snap.exists() ? snap.data().blockedDrivers : null;
      setBlockedDrivers(Array.isArray(list) ? list : []);
    });
  }, [riderId]);

  const isBlocked = trip.driverId ? blockedDrivers.includes(trip.driverId) : false;

  const toggleBlockDriver = () => {
    if (!riderId || !trip.driverId) return;
    const name = driver?.name || 'this driver';
    if (isBlocked) {
      setDoc(
        doc(db, 'riders', riderId),
        { blockedDrivers: arrayRemove(trip.driverId), blockedDriverInfo: { [trip.driverId]: deleteField() } },
        { merge: true }
      ).catch(() => {
        haptics.error();
        Alert.alert('Not saved', 'Check your connection and try again.');
      });
      return;
    }
    Alert.alert(
      "Don't match me with this driver?",
      `You won't be offered ${name} on future trips. You can undo this from Profile, Safety.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: "Don't match again",
          style: 'destructive',
          onPress: () =>
            setDoc(
              doc(db, 'riders', riderId),
              {
                blockedDrivers: arrayUnion(trip.driverId),
                blockedDriverInfo: {
                  [trip.driverId]: {
                    name: driver?.name || 'Driver',
                    registration: driver?.registrationNumber || '',
                    at: new Date().toISOString(),
                  },
                },
              },
              { merge: true }
            ).catch(() => {
              haptics.error();
              Alert.alert('Not saved', 'Check your connection and try again.');
            }),
        },
      ]
    );
  };

  // Opens the fare screen with the same pickup and drop-off.
  const bookAgain = () => {
    const p = trip.pickupLocation;
    // A return trip is booked to its turning point (utils/returnTrip.js).
    const turn = turnPoint(trip);
    const d = turn || trip.dropoffLocation;
    if (!p?.latitude || !d?.latitude) {
      Alert.alert('Cannot book this again', 'This trip has no saved locations. Book a new trip from Home instead.');
      return;
    }
    navigation.navigate('Home', {
      screen: 'FareEstimation',
      params: {
        origin: { latitude: p.latitude, longitude: p.longitude, address: p.address },
        destination: { latitude: d.latitude, longitude: d.longitude, address: d.address, description: d.address },
        stops: turn ? stopsOf(trip).slice(0, -1) : stopsOf(trip),
        returnTrip: Boolean(turn),
      },
    });
  };

  // Fetch real driver data from Firestore
  useEffect(() => {
    const fetchDriver = async () => {
      if (!trip.driverId) {
        setLoadingDriver(false);
        return;
      }

      try {
        // The ride's driver card (or, on older rides, the record while allowed).
        const card = await loadDriverCard(trip);
        if (card) {
          setDriver({
            name: card.name,
            firstName: card.name,
            image: card.image,
            rating: card.rating,
            vehicle: `${card.car || ''} ${card.registration || ''}`.trim() || 'Vehicle',
            registrationNumber: card.registration,
          });
        }
      } catch (error) {
        console.error('Error fetching driver:', error);
      } finally {
        setLoadingDriver(false);
      }
    };

    fetchDriver();
  }, [trip.driverId]);

  // The ride's own status; route.status is only ever "calculated".
  const status = trip.status || 'searching';
  const isCompleted = status === 'completed';
  const pillStatus = STATUS_PILL[status] || 'pending';
  const statusLabel = STATUS_LABEL[status] || status;

  // A cancelled trip costs only the fee actually taken, if any.
  const fare = trip.fare || {};
  const isCancelled = status === 'cancelled' || status === 'canceled';
  const feeCharged = isCancelled ? Number(trip.cancellationFee) || 0 : 0;
  const rowMoney = (n) => money(n, trip.currency || fare.currency);

  // Fare is an object; finalTotal (with waiting time) once the trip is paid.
  // Ride credit (functions/referrals.js) came off the card part.
  const rideCredit = isCancelled ? 0 : Number(fare.creditApplied) || 0;
  const fareTotal = isCancelled ? feeCharged : Number(fare.finalTotal ?? fare.total ?? 0) - rideCredit;
  const paymentMethod = trip.paymentMethod || trip.payment?.method || 'card';

  // ✅ Pickup & dropoff from nested location objects
  const pickup = trip.pickupLocation || {};
  const dropoff = trip.dropoffLocation || {};
  const hasRouteCoords =
    typeof pickup.latitude === 'number' &&
    typeof pickup.longitude === 'number' &&
    typeof dropoff.latitude === 'number' &&
    typeof dropoff.longitude === 'number';

  // Route stats from the nested route object, in km like the rest of the app.
  const routeInfo = trip.route || {};
  const distanceKm = Number(routeInfo.distanceKm) || 0;
  const durationMinutes = routeInfo.durationMinutes ?? 0;

  /* Every row that moved the price, so the column adds up to the total. An
     agreed (bidding) price is one figure, so the parts behind the original
     recommendation are left out. */
  const rideMultiplier = Number(fare.rideMultiplier) || 1;
  const surge = Number(fare.surgeMultiplier) || 1;
  // Ended early: the server shrank the subtotal, promo and VAT with the
  // fare (functions/index.js earlyEndFields), while the parts below (first
  // mile, distance, time) are the full trip's. Show everything at the full
  // price, then take the ended-early part off once, so the column adds up
  // to the total (audit 19 Nov 2026).
  const earlyOff = Number(fare.fullTotal) > Number(fare.total) ? Number(fare.fullTotal) - Number(fare.total) : 0;
  const full = earlyOff > 0 && Number(fare.total) > 0 ? Number(fare.fullTotal) / Number(fare.total) : 1;
  const promo = (Number(fare.discountAmount) || 0) * full;
  const beforePromo = (Number(fare.subtotal) || 0) * full + promo;
  // Stops are added after the multipliers (utils/fares.js priceTrip).
  const stopCharge = Number(fare.stopCharge) || 0;
  // The way back of a return trip, after the multipliers too.
  const returnFare = Number(fare.returnFare) || 0;
  const partsTotal =
    ((Number(fare.baseFare) || 0) + (Number(fare.distanceFare) || 0) + (Number(fare.timeFare) || 0)) *
    rideMultiplier * surge + stopCharge + returnFare;
  // The parts are rounded to pennies, so allow for that before calling it.
  const minimumApplied = beforePromo - partsTotal > Math.max(0.02, 0.015 * rideMultiplier * surge);
  const carType = classLabel(trip.rideType);
  const firstMile = fare.pricing === 'first_mile';
  const endedEarlyOff = earlyOff;

  const fareRows = isCancelled
    ? feeCharged > 0
      ? [[trip.cancelReason === 'passenger_no_show' ? 'No-show fee' : 'Cancellation fee', rowMoney(feeCharged)]]
      : []
    : [
        ...(fare.agreedPrice != null
          ? [['Agreed fare', rowMoney((Number(fare.subtotal) || 0) * full)]]
          : [
              // First-mile pricing: one Distance line, so the first-mile
              // price and the rate per mile are not on show (M&S, 20 Nov).
              ...(firstMile
                ? [['Distance', rowMoney((Number(fare.baseFare) || 0) + (Number(fare.distanceFare) || 0))]]
                : [['Base fare', rowMoney(fare.baseFare)], ['Distance fare', rowMoney(fare.distanceFare)]]),
              firstMile && !(Number(fare.timeFare) > 0) ? null : ['Time fare', rowMoney(fare.timeFare)],
              rideMultiplier !== 1 ? [`${carType} pricing`, `× ${rideMultiplier}`] : null,
              surge > 1 ? ['Busy-time pricing', `× ${surge}`] : null,
              stopCharge > 0 ? [`Stops (${Number(fare.stops) || 0})`, rowMoney(stopCharge)] : null,
              returnFare > 0 ? ['Way back', rowMoney(returnFare)] : null,
              minimumApplied ? ['Minimum fare', rowMoney(beforePromo)] : null,
              promo > 0 ? [`Promo${fare.promoCode ? ` ${fare.promoCode}` : ''}`, `-${rowMoney(promo)}`] : null,
            ]),
        fare.vat > 0 ? ['VAT', rowMoney(Number(fare.vat) * full)] : null,
        endedEarlyOff > 0 ? ['Trip ended early', `-${rowMoney(endedEarlyOff)}`] : null,
        // If the waiting charge could not be taken it is not part of the total.
        fare.waitingCharge > 0 && !trip.extraChargeFailed ? ['Waiting time', rowMoney(fare.waitingCharge)] : null,
        // Miles past the drop-off, once approved (functions/extendedTrips.js).
        fare.extendedExtra > 0 ? ['Extra miles past the drop-off', rowMoney(fare.extendedExtra)] : null,
        rideCredit > 0 ? ['Ride credit', `-${rowMoney(rideCredit)}`] : null,
      ].filter(Boolean);
  // A tip is its own card payment after the trip, shown under the fare.
  const tip = paidTip(live || trip);
  if (tip > 0) fareRows.push(['Tip for your driver', rowMoney(tip)]);

  return (
    <Screen>
      <ScreenHeader title="Trip details" subtitle={formatWhen(trip.timestamps?.createdAt) || 'Date unknown'} />

      <View style={styles.statusRow}>
        <StatusPill status={pillStatus} label={statusLabel} dot />
      </View>

      {/* Map. Trips without saved coordinates simply have no map, rather
          than falling back to a fixed point on the other side of the world. */}
      {hasRouteCoords ? (
      <View style={styles.mapContainer}>
        <MapView
          provider={PROVIDER_GOOGLE}
          customMapStyle={PASSENGER_MAP_STYLE}
          style={styles.map}
          initialRegion={{
            latitude: pickup.latitude,
            longitude: pickup.longitude,
            latitudeDelta: 0.02,
            longitudeDelta: 0.02,
          }}
          scrollEnabled={false}
          zoomEnabled={false}
        >
          <Marker
            coordinate={{
              latitude: pickup.latitude,
              longitude: pickup.longitude,
            }}
            pinColor={COLORS.primary}
          />

          <Marker
            coordinate={{
              latitude: dropoff.latitude,
              longitude: dropoff.longitude,
            }}
            pinColor={COLORS.red}
          />

          <Polyline
            coordinates={[
              {
                latitude: pickup.latitude,
                longitude: pickup.longitude,
              },
              {
                latitude: dropoff.latitude,
                longitude: dropoff.longitude,
              },
            ]}
            strokeColor={COLORS.midnight}
            strokeWidth={3}
          />
        </MapView>
      </View>
      ) : null}

      {/* Journey */}
      <Card style={{ marginTop: SPACE[4] }}>
        <RouteLine
          pickup={pickup.address || 'Unknown pickup'}
          dropoff={endAddress(trip) || 'Unknown destination'}
        />
        <StopRows ride={trip} />
        <BookedForLine ride={trip} style={{ marginTop: SPACE[3] }} />
      </Card>

      {/* Driver card, with real data. A trip nobody accepted has no driver. */}
      {trip.driverId ? (
        loadingDriver ? (
          <Skeleton lines={2} style={{ marginTop: SPACE[3] }} />
        ) : (
          <Card style={styles.driverCard}>
            <Avatar uri={driver?.image} name={driver?.name} size={52} />

            <View style={{ marginLeft: SPACE[3], flex: 1 }}>
              <Text style={styles.driverName} numberOfLines={1}>{driver?.name || 'Driver'}</Text>
              <Text style={[TYPE.small, { marginTop: 2 }]} numberOfLines={1}>{driver?.vehicle || 'Vehicle'}</Text>
            </View>

            <View
              style={styles.driverRating}
              accessible
              accessibilityLabel={driver?.rating ? `Rated ${driver.rating} stars` : 'New driver, no rating yet'}
            >
              <Ionicons name="star" size={16} color={COLORS.star} />
              <Text style={styles.ratingText}>{driver?.rating || 'New'}</Text>
            </View>
          </Card>
        )
      ) : null}

      {/* The summary screen only appears if the trip screen was open at the
          end, so an unrated trip can be rated here too. */}
      {isCompleted && trip.driverId && !trip.driverRating ? (
        <Card style={{ marginTop: SPACE[3] }}>
          <StarRating rideId={trip.id} who="rider" prompt={`How was ${driver?.name || 'your driver'}?`} />
        </Card>
      ) : null}

      {/* Duration & Distance */}
      <Card style={{ marginTop: SPACE[3] }}>
        <StatRow
          items={[
            { value: durationMinutes ? `${Math.ceil(durationMinutes)} min` : 'N/A', label: 'Duration' },
            { value: distanceKm ? distanceText(distanceKm) : 'N/A', label: 'Distance' },
            { value: trip.paymentStatus === 'no_charge' ? 'No charge' : paymentMethod === 'cash' ? 'Cash' : ['held', 'paid'].includes(trip.paymentSwitch?.state) ? 'Card (booked as cash)' : 'Card', label: 'Paid by' },
          ]}
        />
      </Card>

      {/* Payment Summary */}
      <Card style={{ marginTop: SPACE[3] }}>
        <Text style={[TYPE.label, { marginBottom: SPACE[2] }]}>Payment summary</Text>

        {fareRows.map(([label, value]) => (
          <View key={label} style={styles.paymentRow}>
            <Text style={[TYPE.small, { flexShrink: 1 }]}>{label}</Text>
            <Text style={TYPE.callout}>{value}</Text>
          </View>
        ))}

        <View style={styles.totalRow}>
          <Text style={styles.totalLabel}>Total paid</Text>
          <Text style={styles.totalValue}>{rowMoney(fareTotal + tip)}</Text>
        </View>
      </Card>

      {/* Went past the drop-off: approve or dispute the extra. */}
      <ExtendedTripCard ride={live} rideId={trip.id} style={{ marginTop: SPACE[3] }} />

      <TripChangeNotes ride={live || trip} driverName={driver?.firstName || driver?.fullName || 'your driver'} />

      <TipCard
        ride={live}
        rideId={trip.id}
        driverName={driver?.firstName || driver?.fullName || 'your driver'}
        onAddCard={() => navigation.navigate('AddPaymentMethod')}
        style={{ marginTop: SPACE[3] }}
      />

      {/* Buttons */}
      <View style={styles.actions}>
        {isCompleted ? (
          <EmailReceiptButton rideId={trip.id} />
        ) : null}

        <Button title="Book this trip again" icon="refresh" onPress={bookAgain} />

        {trip.driverId ? (
          <Button
            title={isBlocked ? 'Allow this driver again' : "Don't match me with this driver"}
            icon={isBlocked ? 'person-add-outline' : 'person-remove-outline'}
            variant="secondary"
            onPress={toggleBlockDriver}
          />
        ) : null}

        <Button
          title="Report an issue"
          icon="warning-outline"
          variant="danger"
          onPress={() => navigation.navigate('ReportIssueScreen', {
            trip: trip,
            reporterType: 'rider'
          })}
        />
      </View>
    </Screen>
  );
}


const styles = StyleSheet.create({
  statusRow: { flexDirection: 'row', alignItems: 'center', marginTop: SPACE[3] },

  mapContainer: {
    height: 180,
    borderRadius: RADIUS.lg,
    overflow: 'hidden',
    marginTop: SPACE[4],
  },
  map: { flex: 1 },

  driverCard: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: SPACE[3],
    minHeight: 87,
  },
  driverName: { ...TYPE.subhead, color: COLORS.midnight },
  driverRating: { flexDirection: 'row', alignItems: 'center', gap: SPACE[1], marginLeft: SPACE[2] },
  ratingText: { ...TYPE.callout, color: COLORS.inkSoft },

  paymentRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: SPACE[3],
    paddingVertical: SPACE[2],
  },
  totalRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: SPACE[2],
    paddingTop: SPACE[3],
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: COLORS.line,
  },
  totalLabel: { ...TYPE.subhead, color: COLORS.midnight },
  totalValue: { ...TYPE.figure, fontSize: 20 },

  actions: { marginTop: SPACE[6], gap: SPACE[3], paddingBottom: SPACE[4] },
});
