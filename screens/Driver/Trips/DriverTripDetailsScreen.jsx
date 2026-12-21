import React, { useState, useEffect } from 'react';
import { View, StyleSheet } from 'react-native';
import { Text } from '../../../components/ui/Text';
import { driverFeeOn } from '../../../utils/fares';
import { Ionicons } from '@expo/vector-icons';
import { useNavigation, useRoute } from '@react-navigation/native';
import MapView, { Marker, Polyline, PROVIDER_GOOGLE } from 'react-native-maps';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../../../config/firebase';
import { currencySymbol } from '../../../utils/appConfig';
import { STATUS_LABEL, STATUS_PILL } from '../../../components/trips/TripsList';
import EmailReceiptButton from '../../../components/EmailReceiptButton';
import {
  COLORS, TYPE, SPACE, RADIUS,
  Screen, ScreenHeader, Card, Section, Avatar, Button, RouteLine, StatRow, StatusPill, Skeleton,
  formatWhen,
} from '../../../components/ui/kit';
import { distanceText } from '../../../utils/routes';
import { endAddress } from '../../../utils/returnTrip';
import { DRIVER_MAP_STYLE } from '../../../utils/driverMapStyle';

export default function DriverTripDetailsScreen() {
  const navigation = useNavigation();
  const route = useRoute();
  const { trip } = route.params;

  const [rider, setRider] = useState(null);
  const [loadingRider, setLoadingRider] = useState(true);

  // Fetch real RIDER data from Firestore (the person the driver picked up)
  useEffect(() => {
    const fetchRider = async () => {
      if (!trip.riderId) {
        setLoadingRider(false);
        return;
      }

      try {
        const riderDoc = await getDoc(doc(db, 'riderPublic', trip.riderId));
        if (riderDoc.exists()) {
          const riderData = riderDoc.data();
          setRider({
            name: riderData.name || riderData.fullName || 'Passenger',
            image: riderData.profileImage || riderData.selfieUrl,
            rating: riderData.rating || riderData.averageRating || null,
          });
        }
      } catch (error) {
        console.error('Error fetching rider:', error);
      } finally {
        setLoadingRider(false);
      }
    };

    fetchRider();
  }, [trip.riderId]);

  // The ride's own status; route.status is only ever "calculated".
  const status = trip.status || 'searching';

  // Fare is an object; finalTotal (with waiting time) once the trip is paid.
  const fareTotal = Number(trip.fare?.finalTotal ?? trip.fare?.total ?? 0);
  const currency = currencySymbol(trip.fare?.currency);

  // Pickup & dropoff from nested location objects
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

  // Rides store the method at the top level; the nested payment object is
  // only kept current by the Stripe webhook.
  const paymentMethod = trip.paymentMethod || trip.payment?.method || 'card';

  const statusLabel = STATUS_LABEL[status] || status;
  const pillStatus = STATUS_PILL[status] || 'pending';

  const fareLines = [
    // First-mile pricing: one Distance line (M&S, 20 Nov 2026).
    ...(trip.fare?.pricing === 'first_mile'
      ? [['Distance', (Number(trip.fare?.baseFare) || 0) + (Number(trip.fare?.distanceFare) || 0)]]
      : [['Base fare', trip.fare?.baseFare], ['Distance fare', trip.fare?.distanceFare]]),
    trip.fare?.pricing === 'first_mile' && !(trip.fare?.timeFare > 0) ? null : ['Time fare', trip.fare?.timeFare],
    trip.fare?.stopCharge > 0 ? [`Stops (${Number(trip.fare.stops) || 0})`, trip.fare.stopCharge] : null,
    trip.fare?.returnFare > 0 ? ['Way back', trip.fare.returnFare] : null,
    trip.fare?.vat > 0 ? ['VAT', trip.fare?.vat] : null,
    trip.fare?.fullTotal > trip.fare?.total ? ['Full journey', trip.fare.fullTotal] : null,
    trip.fare?.fullTotal > trip.fare?.total ? ['Ended early, fare so far', trip.fare.total] : null,
    trip.fare?.waitingCharge > 0 ? ['Waiting time', trip.fare.waitingCharge] : null,
  ].filter(Boolean);
  // A phone booking has the name the operator took, and no app profile.
  const phoneCustomer = trip.source === 'phone' ? trip.customer : null;
  const passengerName = phoneCustomer?.name || trip.passengerFor?.name || rider?.name || 'Passenger';

  return (
    <Screen>
      <ScreenHeader title="Trip details" subtitle={formatWhen(trip.timestamps?.createdAt) || 'Date unknown'} />

      {/* Map. Trips without saved coordinates simply have no map, rather
          than falling back to a fixed point on the other side of the world. */}
      {hasRouteCoords ? (
        <View style={styles.mapContainer}>
          <MapView
            provider={PROVIDER_GOOGLE}
            customMapStyle={DRIVER_MAP_STYLE}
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
              anchor={{ x: 0.5, y: 0.5 }}
            >
              <View style={styles.pickupPin} />
            </Marker>

            <Marker
              coordinate={{
                latitude: dropoff.latitude,
                longitude: dropoff.longitude,
              }}
              anchor={{ x: 0.5, y: 0.5 }}
            >
              <View style={styles.dropoffPin} />
            </Marker>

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

      <Card style={styles.card}>
        <View style={styles.statusRow}>
          <StatusPill status={pillStatus} label={statusLabel} dot />
          <Text style={TYPE.figure}>
            {currency}{fareTotal.toFixed(2)}
          </Text>
        </View>
        <RouteLine
          pickup={pickup.address || 'Unknown pickup'}
          dropoff={endAddress(trip) || 'Unknown destination'}
        />
        <StatRow
          style={styles.stats}
          items={[
            { value: durationMinutes ? `${Math.ceil(durationMinutes)} min` : 'N/A', label: 'Duration' },
            { value: distanceKm ? distanceText(distanceKm) : 'N/A', label: 'Distance' },
            { value: trip.paymentStatus === 'no_charge' ? 'No charge' : trip.collectBy === 'online' ? 'Paid online' : trip.collectBy === 'account' ? 'Account' : trip.collectBy === 'card' ? 'Card terminal' : paymentMethod === 'cash' ? 'Cash' : ['held', 'paid'].includes(trip.paymentSwitch?.state) ? 'Card (booked as cash)' : 'Card', label: 'Paid by' },
          ]}
        />
      </Card>

      <Section title="Passenger">
        {loadingRider ? (
          <Skeleton lines={2} />
        ) : (
          <Card>
            <View style={styles.riderRow}>
              <Avatar uri={trip.passengerFor ? null : rider?.image} name={passengerName} size={52} />
              <View style={{ flex: 1 }}>
                <Text style={TYPE.subhead} numberOfLines={1}>{passengerName}</Text>
                {phoneCustomer ? <Text style={TYPE.small}>Phone booking</Text> : null}
                {trip.passengerFor ? (
                  <Text style={TYPE.small} numberOfLines={1}>Booked by {trip.bookedByName || rider?.name || 'a passenger'}</Text>
                ) : null}
              </View>
              {phoneCustomer ? null : (
                <View style={styles.rating}>
                  <Ionicons name="star" size={14} color={COLORS.star} />
                  <Text style={styles.ratingText}>{rider?.rating || 'New'}</Text>
                </View>
              )}
            </View>
          </Card>
        )}
      </Section>

      <Section title="Payment summary">
        <Card>
          {fareLines.map(([label, value]) => (
            <View key={label} style={styles.paymentRow}>
              <Text style={[TYPE.body, { color: COLORS.inkSoft, flexShrink: 1 }]}>{label}</Text>
              <Text style={TYPE.callout}>
                {currency}{value?.toFixed(2) || '0.00'}
              </Text>
            </View>
          ))}
          <View style={styles.totalRow}>
            <Text style={styles.totalLabel}>{status === 'completed' ? 'Total paid' : status === 'cancelled' || status === 'canceled' ? 'Booked fare' : 'Fare'}</Text>
            <Text style={styles.totalLabel}>
              {currency}{fareTotal.toFixed(2)}
            </Text>
          </View>
          {/* TakeARoute's fee for the job, and what the driver keeps (M&S,
              6 Dec 2026: "so driver can see every job fee charged"). */}
          {driverFeeOn(trip) > 0 ? (
            <>
              <View style={styles.paymentRow}>
                <Text style={[TYPE.body, { color: COLORS.inkSoft }]}>Platform fee</Text>
                <Text style={TYPE.callout}>-{currency}{driverFeeOn(trip).toFixed(2)}</Text>
              </View>
              <View style={styles.totalRow}>
                <Text style={styles.totalLabel}>You get</Text>
                <Text style={styles.totalLabel}>{currency}{Math.max(0, fareTotal - driverFeeOn(trip)).toFixed(2)}</Text>
              </View>
            </>
          ) : null}
          {/* Paid on its own after the trip; all of it is the driver's. */}
          {trip.tip?.status === 'paid' ? (
            <View style={styles.paymentRow}>
              <Text style={[TYPE.body, { color: COLORS.success }]}>Tip from your passenger</Text>
              <Text style={[TYPE.callout, { color: COLORS.success }]}>
                {currency}{Number(trip.tip.amount || 0).toFixed(2)}
              </Text>
            </View>
          ) : null}
        </Card>
      </Section>

      {/* Receipt for the driver's records, or to pass to the passenger. */}
      {status === 'completed' && trip.id ? (
        <EmailReceiptButton
          rideId={trip.id}
          callable="emailDriverReceipt"
          style={{ marginTop: SPACE[7] }}
          intro={trip.fleetName
            ? `A receipt from ${trip.fleetName}. Send it to your own email, or to the passenger.`
            : 'Send it to your own email, or to the passenger.'}
        />
      ) : null}

      <Button
        title="Report an issue"
        icon="warning-outline"
        variant="danger"
        style={{ marginTop: status === 'completed' && trip.id ? SPACE[3] : SPACE[7] }}
        onPress={() => navigation.navigate('ReportIssueScreen', {
          trip: trip,
          reporterType: 'driver'
        })}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  mapContainer: {
    height: 200,
    borderRadius: RADIUS.lg,
    overflow: 'hidden',
    marginTop: SPACE[4],
  },
  map: { ...StyleSheet.absoluteFillObject },
  pickupPin: {
    width: 16, height: 16, borderRadius: 8,
    backgroundColor: COLORS.lime, borderWidth: 3, borderColor: COLORS.midnight,
  },
  dropoffPin: {
    width: 16, height: 16, borderRadius: 4,
    backgroundColor: COLORS.midnight, borderWidth: 3, borderColor: COLORS.white,
  },
  card: { marginTop: SPACE[4] },
  statusRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    gap: SPACE[3], marginBottom: SPACE[4],
  },
  stats: {
    marginTop: SPACE[5], paddingTop: SPACE[4],
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: COLORS.line,
  },
  riderRow: { flexDirection: 'row', alignItems: 'center', gap: SPACE[3] },
  rating: {
    flexDirection: 'row', alignItems: 'center', gap: SPACE[1],
    backgroundColor: COLORS.fill, paddingHorizontal: SPACE[3], paddingVertical: SPACE[1],
    borderRadius: RADIUS.pill,
  },
  ratingText: { ...TYPE.small, fontWeight: '700', color: COLORS.ink },
  paymentRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    gap: SPACE[3], paddingVertical: SPACE[2],
  },
  totalRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    marginTop: SPACE[2], paddingTop: SPACE[3],
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: COLORS.line,
  },
  totalLabel: { ...TYPE.subhead, fontWeight: '800', color: COLORS.midnight },
});
