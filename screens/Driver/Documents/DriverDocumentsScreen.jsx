// Driver documents: expiry status from the admin dashboard, and replacement
// uploads. A replacement is sent for approval; the current document stays
// live until an admin accepts the new one.
import React, { useEffect, useState } from 'react';
import {
  ScrollView,
  View,
  Linking,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
} from 'react-native';
import { Text } from '../../../components/ui/Text';
import { Alert } from '../../../components/ui/alert';
import { watchMyDriverRecord } from '../../../utils/driverPrivate';
import { auth, db } from '../../../config/firebase';
import { selectUploadAsset } from '../../../helpers/uploadPicker';
import { DRIVER_DOCUMENTS, expiryStatus, describeExpiry, expiryAlertsFor } from '../../../constants/driverDocuments';
import { submitChangeRequest, uploadPendingDocument, useChangeRequests } from '../../../utils/changeRequests';
import {
  COLORS, TYPE, SPACE, Screen, ScreenHeader, Section, Card, StatusPill, Button, Field, SkeletonList, FadeIn,
} from '../../../components/ui/kit';
import { haptics } from '../../../utils/haptics';

// "31/12/2027" -> "2027-12-31", or null if not a real date.
function parseUkDate(text) {
  const m = String(text || '').trim().match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (!m) return null;
  const [, d, mo, y] = m.map(Number);
  const date = new Date(y, mo - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export default function DriverDocumentsScreen({ navigation }) {
  const driverId = auth.currentUser?.uid;
  const [driver, setDriver] = useState(null);
  const [active, setActive] = useState(null); // doc id being replaced
  const [asset, setAsset] = useState(null);
  const [expiryText, setExpiryText] = useState('');
  const [sending, setSending] = useState(false);
  const { items, pendingFor } = useChangeRequests(driverId);

  useEffect(() => {
    if (!driverId) return undefined;
    return watchMyDriverRecord(driverId, (record) => setDriver(record || {}));
  }, [driverId]);

  const pickFile = async () => {
    const picked = await selectUploadAsset();
    if (!picked) return;
    if (picked.error) {
      Alert.alert('Could not use that file', picked.error);
      return;
    }
    setAsset(picked);
  };

  const send = async (item) => {
    if (!asset) {
      Alert.alert(item.label, 'Choose the new document first.');
      return;
    }
    let expiry = null;
    if (item.expiryKey) {
      expiry = parseUkDate(expiryText);
      if (!expiry) {
        Alert.alert('Expiry date', 'Enter the expiry date as DD/MM/YYYY.');
        return;
      }
      // A replacement document must still be in date.
      const today = new Date();
      const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
      if (expiry < todayKey) {
        Alert.alert('Expiry date', 'That date has already passed. Enter the expiry date of the new document.');
        return;
      }
    }
    setSending(true);
    try {
      const fileUrl = await uploadPendingDocument(driverId, item.id, asset);
      await submitChangeRequest(driverId, driver?.fullName, {
        kind: 'document',
        field: item.urlField,
        fieldLabel: item.label,
        currentValue: driver?.[item.urlField] || null,
        requestedValue: expiry, // new expiry date, if the document has one
        fileUrl,
        note: item.expiryKey ? `expiryKey:${item.expiryKey}` : '',
      });
      setActive(null);
      setAsset(null);
      setExpiryText('');
      haptics.success();
      Alert.alert('Document sent', 'We will check it and update your record. You can keep driving on your current document until it expires.');
    } catch (error) {
      console.log('Document request error:', error);
      haptics.error();
      Alert.alert(
        'Upload failed',
        error?.code
          ? `Your document was not sent. Check your connection and try again. (${error.code})`
          : 'Your document was not sent. Check your connection and try again.'
      );
    } finally {
      setSending(false);
    }
  };

  if (!driver) {
    return (
      <Screen scroll={false}>
        <View style={styles.content}>
          <SkeletonList count={4} lines={2} />
        </View>
      </Screen>
    );
  }

  const alerts = expiryAlertsFor(driver);
  // The company hire permission letter only applies to a company-owned car.
  const documents = DRIVER_DOCUMENTS.filter((item) => !item.companyOnly || driver.ownershipType === 'company');
  const uploaded = documents.filter(
    (item) => driver[item.urlField] || (item.urlField.startsWith('driverLicense') ? driver.driverLicenseUrl : null)
  ).length;

  return (
    <Screen scroll={false}>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <ScreenHeader
            title="My documents"
            subtitle="Keep these in date to stay on the road."
            onBack={() => navigation.goBack()}
          />

          <FadeIn>
          <Card tone="dark" style={styles.hero}>
            <Text style={styles.heroLabel}>Uploaded</Text>
            <Text style={styles.heroValue}>
              {uploaded} of {documents.length}
            </Text>
            <View style={styles.heroPill}>
              <StatusPill
                status={alerts.length ? (alerts[0].status === 'expired' ? 'expired' : 'expiring') : 'valid'}
                label={alerts.length ? `${alerts.length} to update` : 'All in date'}
                dot
              />
            </View>
          </Card>

          {alerts.length ? (
            <Card tone={alerts[0].status === 'expired' ? 'danger' : 'warning'} style={{ marginTop: SPACE[4] }}>
              <Text style={[TYPE.heading, { color: alerts[0].status === 'expired' ? COLORS.red : COLORS.amber }]}>
                {alerts.length === 1 ? '1 document needs updating' : `${alerts.length} documents need updating`}
              </Text>
              {alerts.map((a) => (
                <Text key={a.key} style={[TYPE.body, { marginTop: SPACE[1] }]}>
                  {a.label}: {describeExpiry(a).toLowerCase()}
                </Text>
              ))}
            </Card>
          ) : null}

          <Section title="Documents">
            {documents.map((item) => {
              const e = item.expiryKey ? expiryStatus(driver.documentExpiry?.[item.expiryKey]) : null;
              const pending = pendingFor(item.urlField);
              // Newest first, so this is the last request for this document.
              const latest = items.find((r) => r.field === item.urlField);
              const refused = latest?.status === 'rejected' ? latest : null;
              const url = driver[item.urlField] || (item.urlField.startsWith('driverLicense') ? driver.driverLicenseUrl : null);
              const isActive = active === item.id;
              return (
                <Card key={item.id} style={{ marginBottom: SPACE[3] }}>
                  <View style={styles.docHead}>
                    <View style={{ flex: 1, paddingRight: SPACE[3] }}>
                      <Text style={styles.docTitle}>{item.label}</Text>
                      <Text style={TYPE.small}>
                        {e ? describeExpiry(e) : 'No expiry date'}
                        {!url ? '. Not uploaded yet' : ''}
                      </Text>
                    </View>
                    {pending ? <StatusPill status="pending" label="In review" /> : e ? <StatusPill status={e.status} /> : null}
                  </View>

                  {refused ? (
                    <Text style={[TYPE.small, { color: COLORS.red, marginTop: SPACE[2] }]}>
                      Your last upload was not accepted{refused.adminNote ? `: ${refused.adminNote}` : '.'} Please upload a new one.
                    </Text>
                  ) : null}

                  {isActive ? (
                    <View style={{ marginTop: SPACE[4] }}>
                      <Button
                        title={asset ? `Chosen: ${asset.name || 'document'}` : 'Choose file or photo'}
                        variant="secondary"
                        icon={asset ? 'checkmark-circle' : 'cloud-upload-outline'}
                        onPress={pickFile}
                      />
                      {item.expiryKey ? (
                        <Field
                          style={{ marginTop: SPACE[4] }}
                          label="New expiry date"
                          placeholder="DD/MM/YYYY"
                          hint="As printed on the new document"
                          keyboardType="numbers-and-punctuation"
                          value={expiryText}
                          onChangeText={setExpiryText}
                        />
                      ) : <View style={{ height: SPACE[4] }} />}
                      <View style={{ flexDirection: 'row', gap: SPACE[3] }}>
                        <Button title="Cancel" variant="secondary" style={{ flex: 1 }} onPress={() => { setActive(null); setAsset(null); }} />
                        <Button title="Send for approval" style={{ flex: 1.5 }} loading={sending} onPress={() => send(item)} />
                      </View>
                    </View>
                  ) : (
                    <View style={styles.docActions}>
                      {url ? (
                        <Button
                          title="View"
                          variant="ghost"
                          size="small"
                          style={styles.smallBtn}
                          accessibilityLabel={`View ${item.label}`}
                          onPress={() => Linking.openURL(url)}
                        />
                      ) : null}
                      {!pending ? (
                        <Button
                          title={url ? 'Upload new' : 'Upload'}
                          variant="ghost"
                          size="small"
                          style={styles.smallBtn}
                          accessibilityLabel={`${url ? 'Upload a new' : 'Upload'} ${item.label}`}
                          onPress={() => { setActive(item.id); setAsset(null); setExpiryText(''); }}
                        />
                      ) : null}
                    </View>
                  )}
                </Card>
              );
            })}
          </Section>
          </FadeIn>
        </ScrollView>
      </KeyboardAvoidingView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { padding: SPACE[5], paddingBottom: SPACE[12] },
  hero: { marginTop: SPACE[4] },
  heroLabel: { ...TYPE.label, color: COLORS.onDark },
  heroValue: { ...TYPE.display, color: COLORS.white, marginTop: SPACE[1] },
  heroPill: { marginTop: SPACE[3], flexDirection: 'row' },
  docHead: { flexDirection: 'row', alignItems: 'flex-start' },
  docTitle: { ...TYPE.subhead, marginBottom: 2 },
  docActions: { flexDirection: 'row', justifyContent: 'flex-end', marginTop: SPACE[2], marginRight: -SPACE[3] },
  smallBtn: { paddingHorizontal: SPACE[3] },
});
