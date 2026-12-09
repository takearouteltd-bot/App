import React, { useState, useEffect } from 'react';
import { View, StyleSheet, FlatList } from 'react-native';
import { Text } from '../../../components/ui/Text';
import { Alert } from '../../../components/ui/alert';
import { haptics } from '../../../utils/haptics';
import { useNavigation } from '@react-navigation/native';
import { getFirestore, doc, onSnapshot, collection, query, orderBy, where } from 'firebase/firestore';
import { getAuth } from 'firebase/auth';
import { httpsCallable } from 'firebase/functions';
import { functions } from '../../../config/firebase';
import { money, useAppConfig } from '../../../utils/appConfig';
import { periodWord, planPrice, tierOf } from '../../../utils/membership';
import {
  COLORS,
  TYPE,
  SPACE,
  RADIUS,
  Screen,
  ScreenHeader,
  Section,
  Card,
  ListRow,
  Button,
  Chip,
  StatRow,
  EmptyState,
  SkeletonList,
  Banner,
  FadeIn,
} from '../../../components/ui/kit';

export default function EarningsScreen() {
  const navigation = useNavigation();
  const db = getFirestore();
  const auth = getAuth();

  const [wallet, setWallet] = useState(null);
  const [transactions, setTransactions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selectedFilter, setSelectedFilter] = useState('All');
  const [subscription, setSubscription] = useState(null);
  // Set while the driver works for a fleet: card fares go to the fleet.
  const [fleetName, setFleetName] = useState(null);
  const [loadError, setLoadError] = useState(false);
  // Withdrawals requested but not yet approved by an admin.
  const [awaitingPayout, setAwaitingPayout] = useState(0);
  const [payouts, setPayouts] = useState([]);
  const [autoPayout, setAutoPayout] = useState(false);
  // Platform fees owed (functions/platformFee.js): grace period or cash jobs stopped.
  const [feeDebt, setFeeDebt] = useState(null);
  const [payingFees, setPayingFees] = useState(false);

  const driverId = auth.currentUser ? auth.currentUser.uid : null;
  const appConfig = useAppConfig();

  useEffect(() => {
    if (!driverId) return;

    // Listen to wallet document
    const walletRef = doc(db, 'driverWallets', driverId);
    const unsubscribeWallet = onSnapshot(walletRef, (snapshot) => {
      if (snapshot.exists()) {
        setWallet(snapshot.data());
      } else {
        setWallet({
          availableBalance: 0,
          totalEarned: 0,
          pendingBalance: 0,
        });
      }
    });

    // Listen to transactions subcollection
    const txQuery = query(
      collection(db, 'driverWallets', driverId, 'transactions'),
      orderBy('createdAt', 'desc')
    );

    const unsubscribeTx = onSnapshot(
      txQuery,
      (snapshot) => {
        const txList = snapshot.docs.map(doc => ({
          id: doc.id,
          ...doc.data(),
        }));
        setTransactions(txList);
        setLoadError(false);
        setLoading(false);
      },
      (error) => {
        console.log('Transactions load error:', error);
        setLoadError(true);
        setLoading(false);
      }
    );

    // Every withdrawal, so the list below can say what happened to each.
    const payoutsQuery = query(collection(db, 'driverPayouts'), where('driverId', '==', driverId));
    const unsubscribePayouts = onSnapshot(
      payoutsQuery,
      (snapshot) => {
        const rows = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
        setPayouts(rows);
        setAwaitingPayout(
          rows
            .filter((p) => p.status === 'pending_admin')
            .reduce((sum, p) => sum + (Number(p.amount) || 0), 0)
        );
      },
      () => {
        setPayouts([]);
        setAwaitingPayout(0);
      }
    );

    const driverRef = doc(db, 'drivers', driverId);
    const unsubscribeSub = onSnapshot(driverRef, (snapshot) => {
      if (snapshot.exists()) {
        setSubscription(snapshot.data().subscription || null);
        // Only company drivers' fares go to the fleet; self-employed keep theirs.
        setFleetName(snapshot.data().fleetId && snapshot.data().fleetDriverType !== 'self' ? snapshot.data().fleetName || 'your fleet' : null);
        setAutoPayout(snapshot.data().autoPayout === true);
        setFeeDebt(snapshot.data().feeDebt || null);
      }
    });

    return () => {
      unsubscribeWallet();
      unsubscribeTx();
      unsubscribePayouts();
      unsubscribeSub();
    };
  }, [driverId]);

  const totalBalance = wallet ? wallet.availableBalance || 0 : 0;
  const minimumPayout = appConfig.drivers.minimumPayout;

  // Subscription deductions are written as "subscription_deduction" by the
  // payment function; the old filter looked for "subscription" and found none.
  // subscription_card_payment: paid by card, so amount is 0 and cardAmount says
  // what was charged.
  const isSubscription = (t) => ['subscription_deduction', 'subscription', 'subscription_card_payment'].includes(t.type);
  const isPenalty = (t) => t.type === 'cancel_penalty';
  // TakeARoute's fee on each app or National booking centre job, and paying it.
  const isFee = (t) => t.type === 'platform_fee' || t.type === 'platform_fee_payment';
  // A promo code's discount, paid back by TakeARoute: part of the trip's pay.
  const isTripPay = (t) => t.type === 'ride_earning' || t.type === 'promo_top_up';
  // A passenger's tip (functions/tips.js): all of it is the driver's.
  const isTip = (t) => t.type === 'tip';
  const filteredTransactions =
    selectedFilter === 'All'
      ? transactions
      : transactions.filter((t) => {
          if (selectedFilter === 'Trips') return isTripPay(t);
          if (selectedFilter === 'Tips') return isTip(t);
          if (selectedFilter === 'Payouts') return t.type === 'payout_request' || t.type === 'payout';
          if (selectedFilter === 'Subscription') return isSubscription(t);
          if (selectedFilter === 'Penalties') return isPenalty(t);
          if (selectedFilter === 'Platform fees') return isFee(t);
          return true;
        });

  // Earned this week (Monday onwards), from trip earnings.
  const weekStart = (() => {
    const now = new Date();
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return d.getTime();
  })();
  const earnedThisWeek = transactions
    .filter((t) => (isTripPay(t) || isTip(t)) && (t.createdAt?.toMillis?.() || 0) >= weekStart)
    .reduce((sum, t) => sum + (Number(t.amount) || 0), 0);

  const formatDate = (timestamp) => {
    if (!timestamp) return '';
    const date = timestamp.toDate ? timestamp.toDate() : new Date(timestamp);
    return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) + ', ' +
      date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  };

  const payoutsById = Object.fromEntries(payouts.map((p) => [p.id, p]));

  // What happened to a withdrawal, from the payout record it created.
  const payoutState = (item) => {
    if (item.type !== 'payout_request' && item.type !== 'payout') return null;
    const payout = payoutsById[item.payoutId];
    if (item.status === 'rejected' || payout?.status === 'rejected') {
      return { label: 'Returned to balance', detail: payout?.rejectionReason || null, status: 'rejected' };
    }
    if (item.status === 'completed' || payout?.status === 'completed') {
      return { label: payout?.processedBy === 'auto' ? 'Sent to your bank' : 'Paid', detail: null, status: 'approved' };
    }
    if (payout?.autoPayout === 'skipped' || payout?.autoPayout === 'failed') {
      return { label: 'Being sent by our team', detail: 'We could not send this one automatically, so our team will pay it by hand.', status: 'pending' };
    }
    return { label: 'In review', detail: null, status: 'pending' };
  };

  const renderTransaction = ({ item, index }) => {
    const amount = Number(item.amount) || 0;
    const isPositive = amount > 0;
    // Charged to a card, so it did not come out of this balance.
    const paidByCard = item.type === 'subscription_card_payment';
    let icon = 'car-outline';
    let title = item.description || item.type;
    if (item.type === 'ride_earning') title = 'Trip earnings';
    if (item.type === 'promo_top_up') title = 'Promo paid by TakeARoute';
    if (item.type === 'platform_fee') {
      icon = 'receipt-outline';
      title = 'Platform fee';
    }
    if (item.type === 'platform_fee_payment') {
      icon = 'card-outline';
      title = 'Fees paid by card';
    }
    if (isTip(item)) {
      icon = 'heart-outline';
      title = 'Tip from your passenger';
    }
    if (item.type === 'payout_request' || item.type === 'payout') {
      icon = 'arrow-down-outline';
      title = 'Withdrawal';
    }
    if (isSubscription(item)) icon = 'calendar-outline';
    if (isPenalty(item)) icon = 'alert-circle-outline';
    const state = payoutState(item);

    return (
      <View style={[styles.txCard, index === 0 && styles.txCardFirst, index === filteredTransactions.length - 1 && styles.txCardLast]}>
        <ListRow
          icon={icon}
          iconColor={isPositive ? COLORS.limeInk : COLORS.midnight}
          title={title}
          detail={state ? `${formatDate(item.createdAt)} · ${state.label}${state.detail ? `: ${state.detail}` : ''}` : formatDate(item.createdAt)}
          last={index === filteredTransactions.length - 1}
          right={
            <Text numberOfLines={1} style={[styles.txAmount, { color: isPositive ? COLORS.success : state?.status === 'rejected' ? COLORS.muted : COLORS.ink }]}>
              {isPositive ? '+' : paidByCard ? '' : '-'}{money(paidByCard ? Number(item.cardAmount) || 0 : Math.abs(amount))}
            </Text>
          }
        />
      </View>
    );
  };

  // What the driver owes in platform fees: a wallet below zero.
  const owed = !fleetName && totalBalance < 0 ? Math.round(-totalBalance * 100) / 100 : 0;
  const payFees = async () => {
    setPayingFees(true);
    try {
      const res = await httpsCallable(functions, 'payPlatformFees')({});
      haptics.success();
      Alert.alert('Fees paid', `${money(res.data?.amount ?? owed)} was charged to your card.`);
    } catch (error) {
      const noCard = /add a card/i.test(error.message || '');
      haptics.error();
      Alert.alert(
        noCard ? 'Add a card first' : 'Payment did not go through',
        noCard ? 'Add a card, then pay from here.' : error.message || 'Nothing was charged. Check your connection and try again.',
        noCard ? [{ text: 'Not now', style: 'cancel' }, { text: 'Add a card', onPress: () => navigation.navigate('AddPaymentMethod') }] : undefined
      );
    } finally {
      setPayingFees(false);
    }
  };
  const graceDate = feeDebt?.graceUntil?.toDate ? feeDebt.graceUntil.toDate().toLocaleDateString('en-GB', { day: 'numeric', month: 'long' }) : null;

  if (loading) {
    return (
      <Screen>
        <SkeletonList count={4} lines={3} />
      </Screen>
    );
  }

  const header = (
    <FadeIn>
      <ScreenHeader title="Earnings" />

      {/* The one bold element on this screen: the balance you can take out. */}
      <Card tone="dark" style={styles.hero}>
        <Text style={styles.heroLabel}>Available balance</Text>
        <Text style={styles.heroValue} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6}>
          {money(totalBalance)}
        </Text>
        <Text style={styles.heroSub}>
          {totalBalance < minimumPayout
            ? `You can withdraw once you reach ${money(minimumPayout)}.`
            : autoPayout
            ? 'Sent straight to your bank when you withdraw.'
            : 'Paid to your bank after admin approval.'}
        </Text>

        <StatRow
          tone="onDark"
          style={styles.heroStats}
          items={[
            { value: money(earnedThisWeek), label: 'This week' },
            { value: money(wallet ? wallet.totalEarned || 0 : 0), label: 'All time' },
            { value: money(awaitingPayout), label: 'Awaiting payout' },
          ]}
        />

        {/* Company drivers are paid by their fleet, so no withdrawals. */}
        {fleetName ? null : (
          <Button
            title="Withdraw to bank"
            variant="accent"
            icon="wallet-outline"
            style={styles.withdrawBtn}
            disabled={totalBalance <= 0 || totalBalance < minimumPayout}
            onPress={() => navigation.navigate('WithdrawScreen')}
          />
        )}
      </Card>

      {fleetName ? (
        <View style={{ marginTop: SPACE[3] }}>
          <Banner
            tone="info"
            icon="people-outline"
            title={`You drive for ${fleetName}`}
            body={`Your card fares go to ${fleetName}, who pay you. ${subscription?.paymentMethod === 'fleet' ? 'They also pay your membership.' : 'You pay your own membership.'} Withdrawals are not available while you drive for a fleet. See what they owe you under Account > Fleet > My statement.`}
          />
        </View>
      ) : null}

      {subscription && subscription.status === 'active' && !['fleet', 'admin_granted'].includes(subscription.paymentMethod) ? (
        <Card style={{ marginTop: SPACE[3] }}>
          <Text style={styles.txTitle}>
            Subscription {money(planPrice(appConfig, tierOf(subscription)))} a {periodWord(tierOf(subscription))}
          </Text>
          <Text style={TYPE.small}>
            {subscription.autoRenew === false ? 'Ends' : 'Next payment'}{' '}
            {subscription.nextBillingDate?.toDate
              ? subscription.nextBillingDate.toDate().toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })
              : 'date not set'}
            {subscription.autoRenew === false ? ', auto-renew is off.' : fleetName ? ', charged to your card.' : ', taken from your wallet.'}
          </Text>
        </Card>
      ) : null}

      {subscription && subscription.status === 'expired' ? (
        <Card tone="warning" style={{ marginTop: SPACE[3] }}>
          <Text style={styles.txTitle}>Membership ended</Text>
          <Text style={TYPE.small}>Auto-renew was off. Buy a weekly or monthly plan under Membership to drive again.</Text>
        </Card>
      ) : null}

      {subscription && subscription.status === 'suspended' ? (
        <Card tone="danger" style={{ marginTop: SPACE[3] }}>
          <Text style={[styles.txTitle, { color: COLORS.red }]}>Subscription suspended</Text>
          <Text style={TYPE.small}>{fleetName ? 'Pay by card under Membership to start again.' : 'Pay by card under Membership to start again, or complete card rides to top up your wallet.'}</Text>
        </Card>
      ) : null}

      {owed > 0 ? (
        <Card tone={feeDebt?.blocked ? 'danger' : feeDebt ? 'warning' : undefined} style={{ marginTop: SPACE[3] }}>
          <Text style={[styles.txTitle, feeDebt?.blocked ? { color: COLORS.red } : null]}>
            {feeDebt?.blocked ? 'No cash jobs until your fees are paid' : `You owe ${money(owed)} in TakeARoute fees`}
          </Text>
          <Text style={TYPE.small}>
            {feeDebt?.blocked
              ? `You owe ${money(owed)}. Card jobs still come to you and pay it off.`
              : feeDebt && graceDate
              ? `Pay by ${graceDate} to keep getting cash jobs. Card jobs also pay it off.`
              : 'A small fee on each app and National booking centre job. Card jobs pay it off, or pay it now.'}
          </Text>
          <Button
            title={`Pay ${money(owed)} by card`}
            icon="card-outline"
            style={{ marginTop: SPACE[3] }}
            loading={payingFees}
            onPress={payFees}
          />
        </Card>
      ) : null}

      {loadError ? (
        <View style={{ marginTop: SPACE[3] }}>
          <Banner
            tone="warning"
            title="Could not load your activity"
            body="Check your connection and open this screen again."
          />
        </View>
      ) : null}

      <Section title="Activity">
        <View style={styles.filters}>
          {['All', 'Trips', 'Tips', 'Payouts', 'Subscription', 'Penalties', 'Platform fees'].map((f) => (
            <Chip
              key={f}
              label={f}
              active={selectedFilter === f}
              onPress={() => setSelectedFilter(f)}
            />
          ))}
        </View>
      </Section>
    </FadeIn>
  );

  return (
    <Screen scroll={false}>
      <FlatList
        data={filteredTransactions}
        keyExtractor={(item) => item.id}
        renderItem={renderTransaction}
        ListHeaderComponent={header}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        ListEmptyComponent={
          // When the activity failed to load, the banner above already says so.
          loadError ? null : (
            <EmptyState
              icon="receipt-outline"
              title="Nothing here yet"
              body={
                selectedFilter === 'All'
                  ? 'Trip earnings and payouts will show here.'
                  : 'Nothing in this category yet. Everything else is under All.'
              }
              action={
                selectedFilter !== 'All' ? (
                  <Button title="Show all activity" variant="secondary" onPress={() => setSelectedFilter('All')} />
                ) : null
              }
            />
          )
        }
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { padding: SPACE[5], paddingBottom: SPACE[12] },

  hero: { marginTop: SPACE[5] },
  heroLabel: { ...TYPE.label, color: COLORS.lime },
  heroValue: { ...TYPE.display, color: COLORS.white, marginTop: SPACE[1] },
  heroSub: { ...TYPE.small, color: COLORS.onDark, marginTop: SPACE[1] },
  heroStats: { marginTop: SPACE[5], marginHorizontal: -SPACE[2] },
  withdrawBtn: { marginTop: SPACE[5] },

  filters: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACE[2] },

  // One white block for the whole list: rounded at the top of the first
  // row and the bottom of the last, straight edges in between.
  txCard: { backgroundColor: COLORS.white, paddingHorizontal: SPACE[4] },
  txCardFirst: { borderTopLeftRadius: RADIUS.lg, borderTopRightRadius: RADIUS.lg },
  txCardLast: { borderBottomLeftRadius: RADIUS.lg, borderBottomRightRadius: RADIUS.lg },
  txTitle: { ...TYPE.callout },
  txAmount: { ...TYPE.callout },
});
