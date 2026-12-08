import React, { useState, useEffect } from 'react';
import { View, StyleSheet, ScrollView, Linking } from 'react-native';
import { Text } from '../../../components/ui/Text';
import { Alert } from '../../../components/ui/alert';
import { useNavigation } from '@react-navigation/native';
import { getFirestore, doc, onSnapshot } from 'firebase/firestore';
import { watchMyDriverRecord } from '../../../utils/driverPrivate';
import { getAuth } from 'firebase/auth';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { money, useAppConfig } from '../../../utils/appConfig';
import { openStripeAgreement, openTerms } from '../../../utils/legal';
import { ConsentRow } from '../../../components/onboarding/kit';
import {
  COLORS,
  TYPE,
  SPACE,
  Screen,
  Card,
  Button,
  Banner,
  Divider,
  Footer,
  ScreenHeader,
  SkeletonList,
  FadeIn,
} from '../../../components/ui/kit';
import { haptics } from '../../../utils/haptics';

const SUPPORT_EMAIL = 'support@takearoute.ltd';
const emailSupport = () =>
  Linking.openURL(`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent('Bank details')}`).catch(() =>
    Alert.alert('No email app found', `Email us at ${SUPPORT_EMAIL}.`)
  );

export default function WithdrawScreen() {
  const navigation = useNavigation();
  const db = getFirestore();
  const auth = getAuth();
  const functions = getFunctions();

  const appConfig = useAppConfig();
  const [wallet, setWallet] = useState(null);
  const [driver, setDriver] = useState(null);
  const [loading, setLoading] = useState(true);
  const [requesting, setRequesting] = useState(false);

  const driverId = auth.currentUser ? auth.currentUser.uid : null;

  useEffect(() => {
    if (!driverId) return undefined;

    const unsubscribeWallet = onSnapshot(doc(db, 'driverWallets', driverId), (snap) => {
      if (snap.exists()) setWallet(snap.data());
    });

    const unsubscribeDriver = watchMyDriverRecord(
      driverId,
      (record) => {
        if (record) setDriver(record);
        setLoading(false);
      },
      () => setLoading(false)
    );

    return () => {
      unsubscribeWallet();
      unsubscribeDriver();
    };
  }, [db, driverId]);

  // Set by an admin: withdrawals go straight to the bank on request.
  const autoPayout = driver?.autoPayout === true;
  const instant = appConfig.drivers.instantPayouts === 1;
  // Drivers who added bank details before the Stripe agreement existed are
  // asked once here; automatic payouts need it.
  const needsAgreement = autoPayout && !driver?.payoutTermsAcceptance;
  const [agreed, setAgreed] = useState(false);

  const availableBalance = wallet ? wallet.availableBalance || 0 : 0;
  // Minimum set on the dashboard (Settings, Drivers). Also enforced server-side.
  const minimumPayout = appConfig.drivers.minimumPayout;
  const belowMinimum = availableBalance < minimumPayout;

  const accountDetails = (driver && driver.accountDetails) || {};
  const accountHolder = accountDetails.accountHolder || '';
  const accountNumber = accountDetails.accountNumber || '';
  const sortCode = accountDetails.sortCode || '';
  const hasBank = Boolean(accountNumber && sortCode);

  const maskedAccountNumber =
    accountNumber.length > 4 ? `······${accountNumber.slice(-4)}` : accountNumber;

  const handleWithdraw = async () => {
    if (availableBalance <= 0) {
      Alert.alert('Nothing to withdraw', 'Your available balance is zero.');
      return;
    }
    if (belowMinimum) {
      Alert.alert('Below the minimum', `The smallest withdrawal is ${money(minimumPayout)}.`);
      return;
    }
    if (!hasBank) {
      Alert.alert(
        'No bank details',
        `We do not have your bank details on file. Email ${SUPPORT_EMAIL} to add them.`,
        [
          { text: 'Not now', style: 'cancel' },
          { text: 'Email support', onPress: emailSupport },
        ]
      );
      return;
    }

    if (needsAgreement && !agreed) {
      Alert.alert('One more thing', 'Please accept the Stripe Connected Account Agreement so we can pay you automatically.');
      return;
    }

    setRequesting(true);
    try {
      if (needsAgreement) {
        await httpsCallable(functions, 'recordPayoutTermsAcceptance')();
      }
      const requestPayout = httpsCallable(functions, 'requestDriverPayout');
      const result = await requestPayout({ driverId, amount: availableBalance });

      haptics.success();
      navigation.replace('WithdrawSuccess', {
        payoutId: result.data?.payoutId || null,
        amount: result.data?.amount ?? availableBalance,
        accountNumber: maskedAccountNumber,
        accountHolder,
        // "completed" means it has already been sent; anything else waits
        // for the team to check it.
        status: result.data?.status || 'pending_admin',
      });
    } catch (error) {
      console.error('Withdrawal failed:', error);
      haptics.error();
      Alert.alert('Withdrawal not requested', error.message || 'Check your connection and try again.');
      setRequesting(false);
    }
  };

  if (loading) {
    return (
      <Screen>
        <SkeletonList count={3} lines={3} />
      </Screen>
    );
  }

  return (
    <Screen scroll={false}>
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <ScreenHeader title="Withdraw" onBack={() => navigation.goBack()} />

        <FadeIn>
        <Card tone="dark" style={styles.hero}>
          <Text style={styles.heroLabel}>Available balance</Text>
          <Text style={styles.heroValue} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6}>{money(availableBalance)}</Text>
          {wallet?.totalEarned ? (
            <Text style={styles.heroSub}>{money(wallet.totalEarned)} earned in total</Text>
          ) : null}
        </Card>

        {belowMinimum && availableBalance > 0 ? (
          <View style={styles.gap}>
            <Banner
              tone="warning"
              title={`Minimum is ${money(minimumPayout)}`}
              body="Keep earning and you will be able to withdraw."
            />
          </View>
        ) : null}

        {!hasBank ? (
          <View style={styles.gap}>
            <Banner
              tone="danger"
              title="No bank details on file"
              body={`We cannot pay you out until your bank details are added. Email ${SUPPORT_EMAIL} and we will set them up for you.`}
              action={<Button size="small" title="Email support" icon="mail-outline" onPress={emailSupport} />}
            />
          </View>
        ) : (
          <Card style={styles.gap}>
            <Text style={TYPE.label}>Paying into</Text>
            <Text style={styles.bankValue}>{maskedAccountNumber}</Text>
            <Text style={TYPE.small}>
              Sort code {sortCode}
              {accountHolder ? ` · ${accountHolder}` : ''}
            </Text>
            <Text style={[TYPE.small, { marginTop: SPACE[3] }]}>
              To change these, email{' '}
              <Text style={styles.link} accessibilityRole="link" onPress={emailSupport}>{SUPPORT_EMAIL}</Text>
              . Bank details cannot be edited in the app for security.
            </Text>
          </Card>
        )}

        <Card style={{ marginTop: SPACE[3] }}>
          <View style={styles.row}>
            <Text style={TYPE.body}>Amount</Text>
            <Text style={styles.rowValue}>{money(availableBalance)}</Text>
          </View>
          <Divider />
          <View style={styles.row}>
            <Text style={TYPE.body}>Fee</Text>
            <Text style={styles.rowValue}>{money(0)}</Text>
          </View>
          <Divider />
          <View style={styles.row}>
            <Text style={TYPE.subhead}>You receive</Text>
            <Text style={styles.rowTotal}>{money(availableBalance)}</Text>
          </View>
        </Card>

        {/* Manual payouts are reviewed and sent by hand, so this does not
            promise a bank transfer that has not happened yet. */}
        <Text style={[TYPE.small, { marginTop: SPACE[4] }]}>
          {autoPayout
            ? instant
              ? 'Sent to your bank as soon as you request it, and usually there within minutes.'
              : 'Sent to your bank as soon as you request it. It usually arrives within 1 to 2 working days.'
            : 'Withdrawals are checked by our team before the transfer is sent, usually within 1 to 2 working days.'}
        </Text>

        {needsAgreement ? (
          <View style={{ marginTop: SPACE[4] }}>
            <ConsentRow
              checked={agreed}
              onToggle={() => setAgreed((v) => !v)}
              text="I accept the "
              link={{ label: 'payout terms', onPress: openTerms }}
              link2={{ label: 'Stripe Connected Account Agreement', onPress: openStripeAgreement }}
              suffix=". Payouts are processed by Stripe."
            />
          </View>
        ) : null}
        </FadeIn>
      </ScrollView>

      <Footer>
        <Button
          title="Request withdrawal"
          onPress={handleWithdraw}
          loading={requesting}
          disabled={!hasBank || belowMinimum || availableBalance <= 0}
        />
      </Footer>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { padding: SPACE[5], paddingBottom: SPACE[8] },

  hero: { marginTop: SPACE[5] },
  heroLabel: { ...TYPE.label, color: COLORS.lime },
  heroValue: { ...TYPE.display, color: COLORS.white, marginTop: SPACE[1] },
  heroSub: { ...TYPE.small, color: COLORS.onDark, marginTop: SPACE[1] },

  gap: { marginTop: SPACE[4] },
  bankValue: { ...TYPE.figure, letterSpacing: 1, marginVertical: SPACE[1] },
  link: { color: COLORS.midnight, fontWeight: '700', textDecorationLine: 'underline' },

  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: SPACE[3] },
  rowValue: { ...TYPE.callout },
  rowTotal: { ...TYPE.figure },
});
