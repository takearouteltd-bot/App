// Passenger's end-of-trip screen: the amount paid, the journey, a rating for
// the driver, the receipt and the way back home.
import React, { useEffect, useRef, useState } from 'react';
import { View, StyleSheet, Animated, Easing } from 'react-native';
import { Text } from '../../components/ui/Text';
import { useRoute, useNavigation } from '@react-navigation/native';
import { doc, onSnapshot } from 'firebase/firestore';
import { db } from '../../config/firebase';
import { money } from '../../utils/appConfig';
import { loadDriverCard } from '../../utils/rideDriver';
import EmailReceiptButton from '../../components/EmailReceiptButton';
import StarRating from '../../components/StarRating';
import TipCard from '../../components/TipCard';
import PayByCardInstead from '../../components/PayByCardInstead';
import { paidByCardInstead } from '../../utils/cardSwitch';
import { endAddress } from '../../utils/returnTrip';
import StopRows from '../../components/trips/StopRows';
import TripChangeNotes from '../../components/trips/TripChangeNotes';
import ExtendedTripCard from '../../components/trips/ExtendedTripCard';
import { COLORS, TYPE, SPACE, Screen, Card, Button, SkeletonList, RouteLine } from '../../components/ui/kit';
import { distanceText } from '../../utils/routes';
import { haptics } from '../../utils/haptics';

export default function RiderRideCompletedScreen() {
  const route = useRoute();
  const navigation = useNavigation();
  const { rideId } = route.params || {};

  const [ride, setRide] = useState(null);
  const [driver, setDriver] = useState(null);
  // Payment is confirmed by a Cloud Function after the driver completes. If
  // that takes a while, say so rather than leaving the screen looking stuck.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 45000);
    return () => clearTimeout(timer);
  }, []);

  const rise = useRef(new Animated.Value(24)).current;
  const fade = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (!rideId) return undefined;
    return onSnapshot(doc(db, 'rides', rideId), (snap) => snap.exists() && setRide(snap.data()));
  }, [rideId]);

  useEffect(() => {
    if (!ride?.driverId) return;
    // The ride's driver card (or, on older rides, the record while allowed).
    loadDriverCard(ride).then((card) => card && setDriver({ firstName: card.name })).catch(() => {});
  }, [ride?.driverId]);

  // One entrance: the total settles into place. Nothing else moves.
  useEffect(() => {
    if (!ride) return;
    Animated.parallel([
      Animated.timing(rise, { toValue: 0, duration: 500, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
      Animated.timing(fade, { toValue: 1, duration: 400, useNativeDriver: true }),
    ]).start();
  }, [ride]);

  // A buzz when the payment settles while the passenger is looking: only on
  // the change from waiting to paid (or failed), never on opening the screen.
  const lastPayment = useRef(null);
  useEffect(() => {
    if (!ride) return;
    const st = ride.paymentStatus || ride.payment?.status || 'pending';
    const now = ['captured', 'paid', 'succeeded', 'no_charge'].includes(st) ? 'paid' : st === 'failed' ? 'failed' : 'pending';
    const before = lastPayment.current;
    lastPayment.current = now;
    if (before !== 'pending' || now === 'pending' || ride.paymentMethod === 'cash') return;
    if (now === 'paid') haptics.success();
    else haptics.error();
  }, [ride]);

  if (!ride) {
    return (
      <Screen>
        {/* The shape of the summary while it loads: calmer than a spinner. */}
        <View style={{ marginTop: SPACE[2] }}>
          <SkeletonList count={3} lines={3} />
        </View>
      </Screen>
    );
  }

  // paymentStatus is what the payment function writes; the nested payment
  // object is only kept up to date by the Stripe webhook.
  const paymentStatus = ride.paymentStatus || ride.payment?.status || 'pending';
  // 'authorized' is only the hold: the charge itself comes a moment later.
  const isPaid = ['captured', 'paid', 'succeeded', 'no_charge'].includes(paymentStatus);
  const isNoCharge = paymentStatus === 'no_charge';
  const isFailed = paymentStatus === 'failed';
  const isPending = !isPaid && !isFailed;
  const isCash = ride.paymentMethod === 'cash';

  const fare = ride.fare || {};
  // Ride credit (functions/referrals.js) came off the card part.
  const rideCredit = Number(fare.creditApplied) || 0;
  const total = Number(fare.finalTotal ?? fare.total ?? ride.fareEstimate ?? 0) - rideCredit;
  const currency = ride.currency || fare.currency;
  const distance = ride.route?.distanceKm ? distanceText(ride.route.distanceKm) : null;
  const duration = ride.route?.durationMinutes ? `${Math.ceil(ride.route.durationMinutes)} min` : null;

  // fare.subtotal is already after the promo, so the promo is added back to
  // show the fare it came off. An agreed (bidding) price has no promo line:
  // the price itself is the deal.
  const endedEarlyOff = Number(fare.fullTotal) > Number(fare.total) ? Number(fare.fullTotal) - Number(fare.total) : 0;
  // Ended early: the server already shrank the subtotal, promo and VAT with
  // the fare (functions/index.js earlyEndFields), so show them at the full
  // trip's price and then take the ended-early part off once; otherwise the
  // lines came to less than the total (audit 19 Nov 2026).
  const full = endedEarlyOff > 0 && Number(fare.total) > 0 ? Number(fare.fullTotal) / Number(fare.total) : 1;
  const promo = (fare.agreedPrice == null ? Number(fare.discountAmount) || 0 : 0) * full;
  const lines = [
    ['Fare', (Number(fare.subtotal) || 0) * full + promo],
    promo > 0 ? ['Promo discount', -promo] : null,
    fare.vat !== undefined ? [`VAT (${fare.vatPercent || 20}%)`, Number(fare.vat) * full] : null,
    endedEarlyOff > 0 ? ['Trip ended early', -endedEarlyOff] : null,
    // If the waiting charge could not be taken it is not part of the total.
    fare.waitingCharge > 0 && !ride.extraChargeFailed ? ['Waiting time', fare.waitingCharge] : null,
    // Miles past the drop-off, once approved (functions/extendedTrips.js).
    fare.extendedExtra > 0 ? ['Extra miles past the drop-off', fare.extendedExtra] : null,
    rideCredit > 0 ? ['Ride credit', -rideCredit] : null,
  ].filter(Boolean);

  const driverName = driver?.firstName || 'your driver';

  return (
    <Screen>
      <Animated.View style={{ opacity: fade, transform: [{ translateY: rise }] }}>
        <Card tone="dark" style={styles.hero}>
          <Text style={styles.heroLabel}>
            {isCash || isPaid ? 'Trip complete' : isFailed ? 'Payment did not go through' : 'Finishing up'}
          </Text>
          <Text style={styles.heroAmount}>{money(total, currency)}</Text>
          <Text style={styles.heroSub}>
            {isNoCharge
              ? 'Nothing to pay on this trip.'
              : isCash
              ? ride.cashCollected
                ? 'Paid in cash'
                : `Please pay ${driverName} in cash`
              : isPaid
              ? `${paidByCardInstead(ride) ? 'Booked as cash, charged' : 'Charged'} to your card${ride.cardLast4 ? ` ending ${ride.cardLast4}` : ''}`
              : isFailed
              ? "Please email support@takearoute.ltd and we'll sort it out."
              : slow
              ? 'This is taking longer than usual. Your receipt is emailed once the payment goes through.'
              : 'Confirming your payment. You can book your next ride while we finish.'}
          </Text>
          {isPending && !isCash && !slow ? <View style={styles.pendingBar} /> : null}
          {ride.extraChargeFailed ? (
            <Text style={styles.heroNote}>Waiting charges could not be taken.</Text>
          ) : null}
        </Card>
      </Animated.View>

      {/* No cash: pay by card instead, for a while after the trip
          (functions/cardSwitch.js). */}
      {isCash && !ride.cashCollected ? (
        <PayByCardInstead ride={ride} rideId={rideId} style={{ marginTop: SPACE[4] }} />
      ) : null}

      {/* Went past the drop-off: approve or dispute the extra miles. */}
      <ExtendedTripCard ride={ride} rideId={rideId} style={{ marginTop: SPACE[4] }} />

      {/* Journey */}
      <Card style={{ marginTop: SPACE[4] }}>
        <RouteLine pickup={ride.pickupLocation?.address || 'Pickup'} dropoff={endAddress(ride) || 'Drop-off'} />
        <StopRows ride={ride} />
        {distance || duration ? (
          <Text style={[TYPE.small, { marginTop: SPACE[3] }]}>{[distance, duration].filter(Boolean).join(', ')}</Text>
        ) : null}
      </Card>

      {/* Breakdown */}
      {lines.length ? (
        <Card style={{ marginTop: SPACE[3] }}>
          {lines.map(([label, value]) => (
            <View key={label} style={styles.lineRow}>
              <Text style={[TYPE.small, styles.lineLabel]}>{label}</Text>
              <Text style={[TYPE.callout, styles.lineValue, value < 0 && { color: COLORS.success }]}>
                {value < 0 ? '-' : ''}{money(Math.abs(Number(value) || 0), currency)}
              </Text>
            </View>
          ))}
          <View style={[styles.lineRow, styles.totalRow]}>
            <Text style={styles.totalLabel}>Total</Text>
            <Text style={styles.totalValue}>{money(total, currency)}</Text>
          </View>
        </Card>
      ) : null}

      {/* Extended trip, destination changed, part paid in cash. */}
      <TripChangeNotes ride={ride} driverName={driverName} />

      {/* Rating */}
      {ride.driverId ? (
        <Card style={{ marginTop: SPACE[3] }}>
          <StarRating rideId={rideId} who="rider" existing={ride.driverRating} prompt={`How was ${driverName}?`} />
        </Card>
      ) : null}

      {/* Tip: asked once the trip is done. */}
      <TipCard
        ride={ride}
        rideId={rideId}
        driverName={driver?.firstName || driverName}
        onAddCard={() => navigation.navigate('AddPayment', { screen: 'AddPaymentMethod' })}
        style={{ marginTop: SPACE[3] }}
      />

      <View style={{ marginTop: SPACE[5], gap: SPACE[3] }}>
        <EmailReceiptButton rideId={rideId} />
        {/* Never locked: payment finishes on the server whether or not the
            passenger waits here. It used to stay disabled until payment
            confirmed, which froze the app for good if it never did. */}
        <Button
          title="Complete ride"
          icon="checkmark"
          onPress={() => navigation.reset({ index: 0, routes: [{ name: 'HomeScreen' }] })}
        />
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  hero: { padding: SPACE[6], marginTop: SPACE[2], overflow: 'hidden' },
  heroLabel: { ...TYPE.label, color: COLORS.lime },
  heroAmount: { ...TYPE.display, color: COLORS.white, fontSize: 48, letterSpacing: -1, marginTop: SPACE[2] },
  heroSub: { ...TYPE.small, color: COLORS.onDark, marginTop: SPACE[2] },
  heroNote: { ...TYPE.caption, color: COLORS.amberSoft, marginTop: SPACE[3] },
  pendingBar: { height: 4, borderRadius: 2, backgroundColor: COLORS.lime, opacity: 0.8, marginTop: SPACE[5], width: '40%' },
  lineRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: SPACE[2] },
  lineLabel: { flexShrink: 1, marginRight: SPACE[3] },
  lineValue: { fontVariant: ['tabular-nums'] },
  totalRow: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: COLORS.line, marginTop: SPACE[2], paddingTop: SPACE[3] },
  totalLabel: { ...TYPE.subhead, color: COLORS.midnight },
  totalValue: { ...TYPE.figure, fontSize: 20 },
});
