import React, { useState } from 'react';
import {
  View,
  StyleSheet,
  SafeAreaView,
  ScrollView,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { Text } from '../../../components/ui/Text';
import { Alert } from '../../../components/ui/alert';
import { CardField, useStripe } from '@stripe/stripe-react-native';
import { httpsCallable } from 'firebase/functions';
import { functions, auth } from '../../../config/firebase';
import {
  COLORS,
  SPACE,
  RADIUS,
  Card,
  Field,
  Button,
  Banner,
  Footer,
  ScreenHeader,
  TYPE,
} from '../../../components/ui/kit';
import { haptics } from '../../../utils/haptics';

export default function AddCardScreen({ navigation }) {
  const { confirmSetupIntent } = useStripe();
  // The driver's Membership stack shares this screen with passengers.
  const forMembership = navigation.getState?.()?.routes?.some((r) => r.name === 'SubscriptionScreen');

  const [cardDetails, setCardDetails] = useState(null);
  const [cardholderName, setCardholderName] = useState('');
  const [loading, setLoading] = useState(false);

  const ready = Boolean(cardDetails?.complete) && cardholderName.trim().length > 1;

  const handleAddCard = async () => {
    if (!cardDetails?.complete) {
      Alert.alert('Card not complete', 'Please finish entering your card details.');
      return;
    }
    if (!cardholderName.trim()) {
      Alert.alert('Name needed', 'Please enter the name on the card.');
      return;
    }

    const user = auth.currentUser;
    if (!user) {
      Alert.alert('Not signed in', 'Please sign in to add a card.');
      return;
    }

    setLoading(true);

    try {
      // 1. Ask the server for a SetupIntent.
      const createSetupIntent = httpsCallable(functions, 'createSetupIntent');
      const res = await createSetupIntent({});
      const clientSecret = res.data?.clientSecret;
      if (!clientSecret) throw new Error('The server did not return a setup secret.');

      // 2. Confirm it with the card the person typed. The card itself never
      //    touches our servers; Stripe hands back a token.
      const { setupIntent, error } = await confirmSetupIntent(clientSecret, {
        paymentMethodType: 'Card',
        paymentMethodData: { billingDetails: { name: cardholderName.trim() } },
      });

      if (error) {
        console.log('Stripe error:', error);
        haptics.error();
        Alert.alert('Card not added', error.message);
        return;
      }

      const paymentMethodId = setupIntent?.payment_method || setupIntent?.paymentMethodId;
      if (!paymentMethodId) throw new Error('Stripe did not return a payment method.');

      // 3. Save it and make it the card rides are charged to.
      const saveCard = httpsCallable(functions, 'saveCard');
      await saveCard({ paymentMethodId, cardholderName: cardholderName.trim() });

      haptics.success();
      Alert.alert('Card added', forMembership ? 'This card will be used for your membership.' : 'This card will be used for your rides.', [
        { text: 'Done', onPress: () => navigation.goBack() },
      ]);
    } catch (err) {
      console.log('Add card error:', err);
      haptics.error();
      Alert.alert('Card not added', err.message || 'Nothing was saved. Check your connection and try again.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <SafeAreaView style={styles.safe}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={{ flex: 1 }}
      >
        <ScrollView
          contentContainerStyle={styles.content}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          <ScreenHeader
            title="Add a card"
            subtitle={forMembership ? 'Used for your membership. You can change it any time.' : 'Used for your rides. You can change it any time.'}
            onBack={() => navigation.goBack()}
          />

          <Card style={{ marginTop: SPACE[6] }}>
            <Field
              label="Name on the card"
              left="person-outline"
              placeholder="As printed on the card"
              value={cardholderName}
              onChangeText={setCardholderName}
              autoCapitalize="words"
              autoCorrect={false}
            />

            <Text style={styles.label}>Card details</Text>
            <View style={styles.cardFieldWrap}>
              <CardField
                postalCodeEnabled
                placeholders={{ number: '1234 1234 1234 1234', cvc: 'CVC', expiry: 'MM/YY' }}
                cardStyle={{
                  backgroundColor: COLORS.fill,
                  textColor: COLORS.ink,
                  placeholderColor: COLORS.faint,
                  fontSize: 16,
                  borderWidth: 0,
                  borderRadius: RADIUS.md,
                }}
                style={styles.cardField}
                onCardChange={setCardDetails}
              />
            </View>
          </Card>

          <View style={{ marginTop: SPACE[4] }}>
            <Banner
              tone="info"
              icon="lock-closed"
              body="Your card details go straight to Stripe and are never stored on our servers."
            />
          </View>
        </ScrollView>

        <Footer>
          <Button
            title="Save card"
            onPress={handleAddCard}
            disabled={!ready}
            loading={loading}
          />
        </Footer>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: COLORS.surface },
  content: { padding: SPACE[5], paddingBottom: SPACE[8] },

  // Matches the kit's Field label above it.
  label: { ...TYPE.small, fontWeight: '700', color: COLORS.inkSoft, marginBottom: SPACE[2] },
  cardFieldWrap: {
    borderWidth: 1.5,
    borderColor: COLORS.fill,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.fill,
    paddingHorizontal: SPACE[2],
    overflow: 'hidden',
  },
  cardField: { width: '100%', height: 54 },
});
