// screens/Driver/Fleet/DriverStatementScreen.jsx
// A fleet driver's own statement: what the fleet owes them or they owe the
// fleet, their jobs and the payments the fleet recorded. Read only. The same
// figures the fleet sees on its dashboard (functions/fleet.js settleFleetJob).
import React, { useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';
import { Text } from '../../../components/ui/Text';
import { Ionicons } from '@expo/vector-icons';
import { useNavigation } from '@react-navigation/native';
import { getAuth } from 'firebase/auth';
import { collection, doc, limit, onSnapshot, orderBy, query, where } from 'firebase/firestore';
import { db } from '../../../config/firebase';
import {
  COLORS, TYPE, SPACE,
  Screen, ScreenHeader, Section, Card, Banner, Segmented, EmptyState, SkeletonList, Divider, Button, FadeIn, formatWhen,
} from '../../../components/ui/kit';

const pounds = (pence) => `${pence < 0 ? '-' : ''}£${(Math.abs(pence || 0) / 100).toFixed(2)}`;
const place = (p) => p?.address?.split(',')[0] || '';

const KIND_WORDS = {
  account: 'Account job',
  cash: 'Cash, you kept it',
  card: 'Card, your terminal',
  appCard: 'App card, paid to the fleet',
  appCash: 'App cash, you kept it',
  cancelFee: 'Cancellation fee',
};

const FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'account', label: 'Account' },
  { value: 'cash', label: 'Cash' },
  { value: 'card', label: 'Card' },
];
const matches = (kind, filter) =>
  filter === 'all' ||
  (filter === 'account' && kind === 'account') ||
  (filter === 'cash' && (kind === 'cash' || kind === 'appCash')) ||
  (filter === 'card' && (kind === 'card' || kind === 'appCard'));

function balanceBanner(owed, fleetName) {
  if (owed > 0) return { tone: 'success', title: `${fleetName} owes you ${pounds(owed)}`, body: 'They pay you directly and record it here.' };
  if (owed < 0) return { tone: 'warning', title: `You owe ${fleetName} ${pounds(-owed)}`, body: 'This is their commission on money you already hold. Settle it with them directly.' };
  return { tone: 'info', title: 'Nothing outstanding', body: `You and ${fleetName} are square.` };
}

export default function DriverStatementScreen() {
  const navigation = useNavigation();
  const uid = getAuth().currentUser?.uid;
  const [driver, setDriver] = useState(undefined);
  const [account, setAccount] = useState({});
  const [rides, setRides] = useState(null);
  // Network jobs another fleet booked that this driver did for their own
  // fleet (functions/fleet.js settleFleetJob).
  const [net, setNet] = useState([]);
  const [payments, setPayments] = useState([]);
  const [filter, setFilter] = useState('all');
  const fleetId = driver?.fleetId;

  useEffect(() => {
    if (!uid) return undefined;
    return onSnapshot(doc(db, 'drivers', uid), (snap) => setDriver(snap.exists() ? snap.data() : null), () => setDriver(null));
  }, [uid]);

  useEffect(() => {
    if (!uid || !fleetId) return undefined;
    const unsubs = [
      onSnapshot(doc(db, 'fleets', fleetId, 'driverAccounts', uid), (s) => setAccount(s.exists() ? s.data() : {}), () => setAccount({})),
      onSnapshot(
        query(collection(db, 'rides'), where('fleetId', '==', fleetId), where('driverId', '==', uid), orderBy('timestamps.createdAt', 'desc'), limit(100)),
        (s) => setRides(s.docs.map((d) => ({ id: d.id, ...d.data() })).filter((r) => r.settlement)),
        () => setRides([])
      ),
      onSnapshot(
        query(collection(db, 'fleets', fleetId, 'networkJobs'), where('driverId', '==', uid), limit(100)),
        (s) => setNet(s.docs.map((d) => ({ id: d.id, ...d.data() })).filter((r) => r.settlement)),
        () => setNet([])
      ),
      onSnapshot(
        query(collection(db, 'fleets', fleetId, 'driverPayments'), where('driverId', '==', uid), limit(100)),
        (s) => setPayments(s.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (b.paidAt?.toMillis?.() || 0) - (a.paidAt?.toMillis?.() || 0))),
        () => setPayments([])
      ),
    ];
    return () => unsubs.forEach((u) => u());
  }, [uid, fleetId]);

  if (driver === undefined) {
    return (
      <Screen>
        <ScreenHeader title="My statement" />
        <View style={{ marginTop: SPACE[5] }}>
          <SkeletonList count={3} lines={2} />
        </View>
      </Screen>
    );
  }
  if (!fleetId) {
    return (
      <Screen>
        <ScreenHeader title="My statement" />
        <EmptyState icon="people-outline" title="You're not with a fleet" body="Your statement shows here when you drive for one." />
      </Screen>
    );
  }

  const fleetName = driver.fleetName || 'Your fleet';
  const banner = balanceBanner(account.owedPence || 0, fleetName);
  const at = (r) => r.timestamps?.createdAt?.toMillis?.() || 0;
  const shown = (rides || []).concat(net).sort((a, b) => at(b) - at(a)).filter((r) => matches(r.settlement.kind, filter));

  return (
    <Screen>
      <ScreenHeader title="My statement" subtitle={`Commission now ${account.commissionPercent ?? 0}%`} />
      <Section title="Balance">
        <Banner tone={banner.tone} icon="wallet-outline" title={banner.title} body={banner.body} />
      </Section>

      <Section title="Jobs">
        <Segmented options={FILTERS} value={filter} onChange={setFilter} style={{ marginBottom: SPACE[3] }} />
        {rides === null ? (
          <SkeletonList count={3} lines={3} />
        ) : shown.length === 0 ? (
          <EmptyState
            icon="car-outline"
            title="No jobs here"
            body={
              filter === 'all'
                ? 'Finished jobs show here once they count towards your balance.'
                : 'No jobs of this kind yet. Every job is under All.'
            }
            action={
              filter !== 'all' ? (
                <Button title="Show all jobs" variant="secondary" onPress={() => setFilter('all')} />
              ) : null
            }
          />
        ) : (
          <FadeIn>
          <Card>
            {shown.map((r, i) => {
              const s = r.settlement;
              return (
                <Pressable
                  key={r.id}
                  accessibilityRole="button"
                  accessibilityLabel={`Trip from ${place(r.pickupLocation) || 'pickup'} to ${place(r.dropoffLocation) || 'drop-off'}. Open details and receipt`}
                  onPress={() => navigation.navigate('DriverTripDetails', { trip: r })}
                  style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
                >
                  {i > 0 ? <Divider style={{ marginVertical: SPACE[3] }} /> : null}
                  <Text style={TYPE.small}>{formatWhen(r.completedAt || r.timestamps?.completedAt || r.timestamps?.createdAt)}</Text>
                  <Text style={[TYPE.body, { marginTop: SPACE[1] }]} numberOfLines={2}>{place(r.pickupLocation)} to {place(r.dropoffLocation)}</Text>
                  <Text style={[TYPE.small, { marginTop: SPACE[1] }]}>
                    {s.kind === 'account' && r.account?.company ? `Account job: ${r.account.company}` : KIND_WORDS[s.kind]}
                    {r.network && r.bookedBy ? ` · network job for ${r.bookedBy.fleetName || 'another fleet'}` : ''}
                  </Text>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: SPACE[3], marginTop: SPACE[1] }}>
                    <Text style={[TYPE.small, { flexShrink: 1 }]}>{pounds(s.farePence)}, commission {pounds(s.commissionPence)}</Text>
                    <Text style={[TYPE.body, { color: s.balancePence < 0 ? COLORS.red : COLORS.midnight }]}>{s.balancePence > 0 ? '+' : ''}{pounds(s.balancePence)}</Text>
                  </View>
                  <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: SPACE[1] }}>
                    <Text style={[TYPE.small, { color: COLORS.inkSoft }]}>Details and receipt</Text>
                    <Ionicons name="chevron-forward" size={14} color={COLORS.inkSoft} />
                  </View>
                </Pressable>
              );
            })}
          </Card>
          </FadeIn>
        )}
      </Section>

      <Section title="Payments">
        {payments.length === 0 ? (
          <EmptyState icon="cash-outline" title="No payments recorded" body="Payments between you and the fleet show here." />
        ) : (
          <Card>
            {payments.map((p, i) => (
              <View key={p.id}>
                {i > 0 ? <Divider style={{ marginVertical: SPACE[3] }} /> : null}
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: SPACE[3] }}>
                  <Text style={[TYPE.body, { flex: 1 }]}>{p.direction === 'penalty' ? 'Penalty for cancelling a job' : p.direction === 'toDriver' ? `${fleetName} paid you` : `You paid ${fleetName}`}</Text>
                  <Text style={TYPE.body}>{pounds(p.amountPence)}</Text>
                </View>
                <Text style={[TYPE.small, { marginTop: SPACE[1] }]}>{formatWhen(p.paidAt)}{p.note ? ` · ${p.note}` : ''}</Text>
              </View>
            ))}
          </Card>
        )}
      </Section>
    </Screen>
  );
}
