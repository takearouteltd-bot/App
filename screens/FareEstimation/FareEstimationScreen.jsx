import React, { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import {
  View,
  StyleSheet,
  TouchableOpacity,
  SafeAreaView,
  ActivityIndicator,
  ScrollView,
} from 'react-native';
import { Text } from '../../components/ui/Text';
import { Alert } from '../../components/ui/alert';
import MapView, { Marker, PROVIDER_GOOGLE } from 'react-native-maps';
import RouteDirections from '../../components/RouteDirections';
import { useNavigation } from '@react-navigation/native';
import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons';
import { db, functions } from '../../config/firebase';
import { httpsCallable } from 'firebase/functions';
import {
  addDoc,
  collection,
  serverTimestamp,
  doc,
  updateDoc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  query,
  setDoc,
  Timestamp,
  where,
} from 'firebase/firestore';
import { ACTIVE_RIDE_STATUSES } from '../../utils/modeSwitch';
import { getAuth } from 'firebase/auth';
import { useAppConfig, currencySymbol, surgeMultiplier, cashEnabled, femaleDriverEnabled } from '../../utils/appConfig';
import { useCities, useWholeUk, cityFor } from '../../utils/cities';
import { inUk } from '../../utils/ukArea';
import { biddingEnabled, minOffer, fareAtPrice } from '../../utils/bidding';
import { MAX_STOPS } from '../../utils/stops';
import { passengerForField, prettyPhone, savePassengerContact } from '../../utils/bookingFor';
import { priceReturnTrip, priceTrip } from '../../utils/fares';
import { pricesFor } from '../../utils/areaPrices';
import { useAreaPricing } from '../../utils/useAreaPricing';
import { returnTripsOn, returnWaitingTerms } from '../../utils/returnTrip';
import { km } from '../../utils/fareSoFar';
import { RIDE_CLASSES } from '../../constants/vehicleClasses';
import { bookLaterSettings, pickupStillOk, ukWhen } from '../../utils/bookLater';
import BookLaterPicker from '../../components/BookLaterPicker';
import {
  COLORS,
  TYPE,
  SPACE,
  RADIUS,
  SHADOW,
  Button,
  IconButton,
  Sheet,
  Banner,
  Chip,
  Segmented,
  ListRow,
  Field,
  RouteLine,
  MapUnavailable,
  isCoord,
  regionCovering,
} from '../../components/ui/kit';
import { PASSENGER_MAP_STYLE } from '../../utils/passengerMapStyle';
import { haptics } from '../../utils/haptics';


// Job categories (constants/vehicleClasses.js), each priced from its own
// first-mile and per-mile settings (utils/fares.js). No arrival estimates are
// shown here because nothing measures them: the driver's distance is only
// known once a job has been offered.
const RIDE_OPTIONS = RIDE_CLASSES.map((c) => ({ ...c, passengers: c.seats }));

export default function FareEstimationScreen({ route }) {
  const navigation = useNavigation();
  const { origin, destination } = route.params || {};
  // Never without a journey: go back instead of crashing on it.
  const journeyMissing = !origin || !destination;
  useEffect(() => {
    if (journeyMissing && navigation.canGoBack()) navigation.goBack();
  }, [journeyMissing, navigation]);

  const appConfig = useAppConfig();

  // Stops on the way, in order. The route (and so the fare, which is priced
  // on distance and time) goes through every one.
  // "Book again" passes the old trip's stops in.
  const [stops, setStops] = useState(Array.isArray(route.params?.stops) ? route.params.stops : []);
  useEffect(() => {
    if (Array.isArray(route.params?.stops)) setStops(route.params.stops);
  }, [route.params?.stops]);
  useEffect(() => {
    const added = route.params?.addStop;
    if (!added) return;
    setStops((list) => (list.length < MAX_STOPS ? [...list, added] : list));
    navigation.setParams({ addStop: undefined });
  }, [route.params?.addStop, navigation]);
  // Return trip: out to the destination, the driver waits, and back to the
  // pickup (utils/returnTrip.js). "Book again" passes the old trip's in.
  const returnsOffered = returnTripsOn(appConfig);
  const [wantsReturn, setWantsReturn] = useState(route.params?.returnTrip === true);
  useEffect(() => {
    if (route.params?.returnTrip !== undefined) setWantsReturn(route.params.returnTrip === true);
  }, [route.params?.returnTrip]);
  const returnTrip = returnsOffered && wantsReturn;
  // The turn is one of the stops, so it takes one of their places.
  const maxStops = returnTrip ? MAX_STOPS - 1 : MAX_STOPS;
  const wayPoints = useMemo(
    () => (returnTrip && destination ? [...stops, destination] : stops),
    [returnTrip, stops, destination]
  );
  const endPoint = returnTrip ? origin : destination;
  const removeStop = (index) => setStops((list) => list.filter((_, i) => i !== index));
  // Booked for someone else (BookForSomeoneScreen): { name, phone } or null.
  const [passengerFor, setPassengerFor] = useState(route.params?.passengerFor || null);
  useEffect(() => {
    if (route.params?.passengerFor !== undefined) setPassengerFor(route.params.passengerFor || null);
  }, [route.params?.passengerFor]);
  const bookForSomeone = () =>
    navigation.navigate('BookForSomeone', {
      // Their pickup is chosen afresh (not this phone's location) unless it
      // was already theirs.
      prefill: { ...(passengerFor || {}), origin: passengerFor ? origin : null, destination, stops },
    });
  const bookForMe = () => {
    setPassengerFor(null);
    navigation.setParams({ passengerFor: null });
  };
  // push, not navigate: navigate went back to the "Where to?" search already
  // below this screen, which closed it, and the stop then opened a new fare
  // screen with no pickup or destination: "takearoute keeps stopping"
  // (Play crash 12 Nov, JavascriptException). Picking the stop comes back
  // here (DestinationScreen goToFare, merge).
  const addStop = () => navigation.push('DestinationSearch', { origin, mode: 'stop' });
  const mapRef = useRef(null);
  const auth = getAuth();
  const currentUser = auth.currentUser;

  // Which working city the pickup is in, so only that city's drivers get it.
  const cities = useCities();
  const wholeUk = useWholeUk();
  const [distance, setDistance] = useState(0);
  const [duration, setDuration] = useState(0);
  // The way back of a return trip, already part of distance and duration.
  const [wayBack, setWayBack] = useState(null);
  const [selectedRide, setSelectedRide] = useState('RouteMini');
  const [loading, setLoading] = useState(false);
  const [routeDone, setRouteCalculated] = useState(false);
  // Prices by area and time of day: no price is shown, or bookable, until
  // they are known.
  const { pricing, ready: pricesReady, now } = useAreaPricing();
  const routeCalculated = routeDone && pricesReady;
  // Google can fail or find nothing. Without this the button stayed on
  // "Working out your route…" for good, with no way out but Back.
  const [routeFailed, setRouteFailed] = useState(false);
  const [routeAttempt, setRouteAttempt] = useState(0);
  // A new stop means a new route: the old price must not be bookable meanwhile.
  // A new pickup or destination (e.g. after "Someone else") is a new route too.
  const journeyKey = `${origin?.latitude},${origin?.longitude}>${destination?.latitude},${destination?.longitude}${returnTrip ? '>back' : ''}`;
  useEffect(() => {
    setRouteCalculated(false);
    setRouteFailed(false);
  }, [stops, journeyKey]);
  useEffect(() => {
    if (routeCalculated || routeFailed) return undefined;
    const timer = setTimeout(() => setRouteFailed(true), 20000);
    return () => clearTimeout(timer);
  }, [routeCalculated, routeFailed, routeAttempt, stops]);
  const retryRoute = () => {
    setRouteFailed(false);
    setRouteAttempt((n) => n + 1);
  };
  const [promoCode, setPromoCode] = useState('');
  const [promoApplied, setPromoApplied] = useState(false);
  const [discount, setDiscount] = useState(0);
  // Card unless the dashboard allows cash and the passenger picks it.
  const [paymentMethod, setPaymentMethod] = useState('card');
  const allowCash = cashEnabled(appConfig);

  // Bidding: the passenger names their price, from the recommended fare up.
  const bidding = biddingEnabled(appConfig);
  const [offer, setOffer] = useState(null);
  useEffect(() => setOffer(null), [selectedRide, distance, duration, promoApplied]);

  // Now, or booked for later (utils/bookLater.js, functions/bookLater.js):
  // null is now. Not with bidding, where the passenger picks between
  // drivers' prices as they come in.
  const later = useMemo(() => bookLaterSettings(appConfig), [appConfig]);
  const laterAllowed = later.enabled && !bidding;
  const [pickupAtMs, setPickupAtMs] = useState(route.params?.pickupAtMs || null);
  const [pickerOpen, setPickerOpen] = useState(false);
  useEffect(() => {
    if (!laterAllowed && pickupAtMs) setPickupAtMs(null);
  }, [laterAllowed, pickupAtMs]);
  const bookingLater = laterAllowed && Boolean(pickupAtMs);

  // Female driver: starts from the passenger's saved preference.
  const allowFemaleOnly = femaleDriverEnabled(appConfig);
  const [femaleOnly, setFemaleOnly] = useState(false);
  useEffect(() => {
    if (!currentUser) return;
    getDoc(doc(db, 'riders', currentUser.uid))
      .then((snap) => setFemaleOnly(snap.exists() && snap.data().preferFemaleDriver === true))
      .catch(() => {});
  }, [currentUser]);
  useEffect(() => {
    if (!allowCash && paymentMethod === 'cash') setPaymentMethod('card');
  }, [allowCash, paymentMethod]);
  // The card the server will charge: riders/{uid}.defaultPaymentMethodId.
  const [cards, setCards] = useState([]);
  const [defaultCardId, setDefaultCardId] = useState(null);
  const defaultCard = cards.find((c) => (c.paymentMethodId || c.id) === defaultCardId) || cards[0] || null;
  const [showBreakdown, setShowBreakdown] = useState(false);

  useEffect(() => {
    if (!currentUser) return undefined;
    const cardsRef = collection(db, 'riders', currentUser.uid, 'cards');
    return onSnapshot(cardsRef, (snapshot) => {
      setCards(snapshot.docs.map((d) => ({ id: d.id, ...d.data() })));
    });
  }, [currentUser]);

  useEffect(() => {
    if (!currentUser) return undefined;
    return onSnapshot(
      doc(db, 'riders', currentUser.uid),
      (snap) => setDefaultCardId(snap.exists() ? snap.data().defaultPaymentMethodId || null : null),
      () => {}
    );
  }, [currentUser]);

  /* ================= FARE =================
     Rates come from the admin dashboard (config/app), with the original values
     as fallback, or from the fleet whose area the pickup is in; Day, Night or
     Holiday by the pickup time (utils/areaPrices.js). */
  const prices = useMemo(
    () => pricesFor(appConfig, pricing, origin, bookingLater ? pickupAtMs : now),
    [appConfig, pricing, origin, bookingLater, pickupAtMs, now]
  );
  const calculateFareDetails = useCallback(
    (rideType = 'RouteMini') => {
      const { vatPercent } = appConfig.fares;
      // Busy-time multiplier from the dashboard; 1 is normal pricing.
      const surge = surgeMultiplier(appConfig);
      const vatRate = vatPercent / 100;

      const priced = returnTrip && wayBack
        ? priceReturnTrip(
          prices.fares, rideType,
          { distanceKm: distance - wayBack.distance, minutes: duration - wayBack.duration },
          { distanceKm: wayBack.distance, minutes: wayBack.duration },
          surge, wayPoints.length, Math.min(100, appConfig.returnTrips.pricePercent)
        )
        : priceTrip(prices.fares, rideType, distance, duration, surge, wayPoints.length);
      const { baseFare, distanceFare, timeFare, distanceInMiles } = priced;
      const fareBeforeVAT = priced.beforeVat;

      const discountedFare = promoApplied ? fareBeforeVAT * (1 - discount) : fareBeforeVAT;
      const vatAmount = discountedFare * vatRate;
      const total = discountedFare + vatAmount;

      return {
        currency: appConfig.currency,
        vatPercent,
        discountAmount: Number((fareBeforeVAT - discountedFare).toFixed(2)),
        pricing: priced.pricing,
        // Always written: tells the server this build prices by area and
        // time of day (functions/fleet.js appPricing).
        tariff: prices.tariff,
        priceArea: prices.priceArea,
        firstMile: priced.firstMile,
        perMile: priced.perMile,
        // Always written: tells the server this build prices each mile on
        // its own (functions/index.js checkAppFare).
        mileRates: priced.mileRates.map((r) => Number(r.toFixed(2))),
        minimumApplied: priced.minimumApplied,
        baseFare: Number(baseFare.toFixed(2)),
        distanceFare: Number(distanceFare.toFixed(2)),
        timeFare: Number(timeFare.toFixed(2)),
        // Always written (0 with no stops), which tells the server this
        // build charges for stops (functions/index.js checkAppFare).
        stops: priced.stops,
        perStop: priced.perStop,
        stopCharge: Number(priced.stopCharge.toFixed(2)),
        ...(priced.returnFare !== undefined
          ? {
            returnFare: Number(priced.returnFare.toFixed(2)),
            returnMiles: priced.returnMiles,
            returnPercent: priced.returnPercent,
            returnShare: priced.returnShare,
          }
          : {}),
        surgeMultiplier: surge,
        rideMultiplier: 1,
        vat: Number(vatAmount.toFixed(2)),
        total: Number(total.toFixed(2)),
        distanceInMiles: Number(distanceInMiles.toFixed(1)),
        subtotal: Number(discountedFare.toFixed(2)),
      };
    },
    [distance, duration, wayBack, returnTrip, promoApplied, discount, appConfig, prices, wayPoints.length]
  );

  /* ================= PROMO =================
     Codes live in the admin dashboard (promoCodes/{CODE}) as a percentage off
     the fare before VAT. */
  const [promoInput, setPromoInput] = useState('');
  const [promoChecking, setPromoChecking] = useState(false);

  const applyPromo = async () => {
    const code = promoInput.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length < 3) {
      Alert.alert('Promo code', 'Please enter a valid code.');
      return;
    }
    setPromoChecking(true);
    try {
      // The server checks the limits (uses left, once per passenger) that
      // the app cannot see.
      const result = await httpsCallable(functions, 'checkPromoCode')({ code });
      const { ok, percent, message } = result.data || {};
      if (!ok) {
        haptics.error();
        Alert.alert('Promo code', message || 'This code is not valid.');
        return;
      }
      setPromoCode(code);
      setDiscount(percent / 100);
      setPromoApplied(true);
      haptics.success();
    } catch (error) {
      console.log('Promo check failed:', error);
      haptics.error();
      Alert.alert('Promo code', 'Could not check this code right now. Please try again.');
    } finally {
      setPromoChecking(false);
    }
  };

  const removePromo = () => {
    setPromoApplied(false);
    setPromoCode('');
    setDiscount(0);
    setPromoInput('');
  };

  /* ================= BOOK ================= */
  const handleConfirmRide = async () => {
    if (!currentUser) {
      Alert.alert('Not signed in', 'Please sign in to book a ride.');
      return;
    }

    // A time picked a while ago may now be too soon.
    if (bookingLater && !pickupStillOk(pickupAtMs, later)) {
      Alert.alert('Pick a new time', `Pickups can be booked from ${later.minMinutes} minutes ahead. Please choose the time again.`);
      setPickerOpen(true);
      return;
    }

    // One ride at a time. Without this, coming Back to this screen after
    // booking and tapping Confirm again created a second ride. A ride booked
    // for later can be booked alongside one (the server limits how many).
    if (!bookingLater) try {
      const active = await getDocs(
        query(
          collection(db, 'rides'),
          where('riderId', '==', currentUser.uid),
          where('status', 'in', ACTIVE_RIDE_STATUSES),
          limit(1)
        )
      );
      if (!active.empty) {
        Alert.alert('You already have a ride', 'Finish or cancel your current ride before booking another.');
        navigation.popToTop();
        return;
      }
    } catch (error) {
      console.log('Active ride check failed:', error);
    }

    // Once any working city is switched on, TakeARoute only operates inside
    // them. The server checks this too (checkNewRide in functions/index.js).
    // With "All of the UK" on, any UK pickup can book.
    const outside = wholeUk ? !inUk(origin) : cities.length && !cityFor(cities, origin);
    if (outside) {
      Alert.alert(
        'Not in your area yet',
        wholeUk
          ? "TakeARoute doesn't operate at this pickup yet. We currently cover the UK."
          : `TakeARoute doesn't operate at this pickup yet. We currently cover ${cities.map((c) => c.name).join(', ')}.`
      );
      return;
    }

    // Cash rides need no card. Card rides need what the server actually
    // charges with: a Stripe customer and a default card on the rider record,
    // not merely a card in the list.
    if (paymentMethod === 'card') try {
      const riderSnap = await getDoc(doc(db, 'riders', currentUser.uid));
      const rider = riderSnap.exists() ? riderSnap.data() : {};
      if (!rider.stripeCustomerId || !rider.defaultPaymentMethodId) {
        Alert.alert(
          'Add a payment method',
          'You need a card on file before booking a ride.',
          [
            { text: 'Not now', style: 'cancel' },
            { text: 'Add card', onPress: () => navigation.navigate('AddPayment', { screen: 'AddPaymentMethod' }) },
          ]
        );
        return;
      }
    } catch (error) {
      console.error('Error checking cards:', error);
    }

    setLoading(true);

    try {
      const selectedOption = RIDE_OPTIONS.find((r) => r.id === selectedRide);
      const recommendedFare = calculateFareDetails(selectedOption.id);
      // With bidding, the ride is priced at the passenger's offer; the
      // recommendation is kept on the fare for reference.
      const fareDetails = bidding
        ? fareAtPrice(recommendedFare, Math.max(offer ?? recommendedFare.total, minOffer(recommendedFare.total, appConfig)))
        : recommendedFare;

      // Drivers this passenger asked not to be matched with again.
      let blockedDriverIds = [];
      try {
        const riderSnap = await getDoc(doc(db, 'riders', currentUser.uid));
        const list = riderSnap.exists() ? riderSnap.data().blockedDrivers : null;
        if (Array.isArray(list)) blockedDriverIds = list;
      } catch (error) {
        console.log('Could not load blocked drivers:', error);
      }

      const rideData = {
        riderId: currentUser.uid,
        driverId: null,
        // Booked for later: "scheduled" until the server sends it out about
        // leadMinutes before the pickup (functions/bookLater.js).
        status: bookingLater ? 'scheduled' : 'searching',
        ...(bookingLater ? { pickupAt: Timestamp.fromMillis(pickupAtMs) } : {}),
        rideType: selectedRide,

        pickupLocation: {
          latitude: origin.latitude,
          longitude: origin.longitude,
          address: origin.address || 'Pickup location',
        },

        // A return trip: the turning point is the last stop, and the trip ends
        // where it started (utils/returnTrip.js).
        ...(returnTrip ? { returnTrip: true } : {}),
        stops: wayPoints.map((s) => ({
          latitude: s.latitude,
          longitude: s.longitude,
          address: s.description || s.address || 'Stop',
        })),
        stopsCompleted: 0,

        // Booked for someone else: their name only (drivers can read a ride
        // while it searches); their mobile is saved privately just after.
        ...(passengerForField(passengerFor) ? { passengerFor: passengerForField(passengerFor) } : {}),

        dropoffLocation: {
          latitude: endPoint.latitude,
          longitude: endPoint.longitude,
          address: endPoint.description || endPoint.address || 'Dropoff location',
        },

        route: {
          distanceKm: Number(distance.toFixed(2)),
          distanceMiles: fareDetails.distanceInMiles,
          durationMinutes: Number(duration.toFixed(2)),
          status: 'calculated',
        },

        fare: {
          ...fareDetails,
          promoCode: promoApplied ? promoCode : null,
          discount: promoApplied ? discount : 0,
        },

        fareEstimate: fareDetails.total,
        bidding,
        offeredFare: bidding ? fareDetails.total : null,
        femaleDriverOnly: allowFemaleOnly && femaleOnly,
        cityId: cityFor(cities, origin)?.id || null,
        cityName: cityFor(cities, origin)?.name || null,
        currency: appConfig.currency,
        blockedDriverIds,

        // Waiting terms at the time of booking. The completion function charges
        // from these, and both apps show the waiting timer from them.
        waitingPolicy: { ...appConfig.waiting },
        // Cancellation terms at the time of booking, read the same way.
        cancellationPolicy: { ...appConfig.cancellation },

        paymentMethod,
        payment: { method: paymentMethod, status: 'pending', transactionId: null },

        timestamps: {
          createdAt: serverTimestamp(),
          acceptedAt: null,
          startedAt: null,
          completedAt: null,
        },

        cancellation: { by: null, reason: null, at: null },
        rating: { riderToDriver: null, driverToRider: null, feedback: null },
      };

      const rideRef = await addDoc(collection(db, 'rides'), rideData);
      if (rideData.passengerFor?.hasPhone) {
        // Not fatal: without it the driver's calls go to the booker.
        await savePassengerContact(rideRef.id, passengerFor).catch((error) =>
          console.log('Could not save their mobile:', error)
        );
      }

      // A ride booked for later is not the current ride until it is sent out
      // (the server sets it then).
      if (!bookingLater) {
        await updateDoc(doc(db, 'riders', currentUser.uid), { currentRideId: rideRef.id });
      }

      // Keyed by place id so booking the same destination twice moves it up the
      // recent list rather than adding a duplicate.
      const key =
        destination.placeId ||
        `${destination.latitude.toFixed(5)},${destination.longitude.toFixed(5)}`;
      await setDoc(
        doc(db, 'riders', currentUser.uid, 'recentSearches', key),
        {
          description: destination.description || destination.address,
          address: destination.address || destination.description,
          latitude: destination.latitude,
          longitude: destination.longitude,
          placeId: destination.placeId || null,
          searchedAt: serverTimestamp(),
        },
        { merge: true }
      ).catch(() => null);

      setLoading(false);
      // The booking went through.
      haptics.success();
      if (bookingLater) {
        // Home, then the booked rides list (which says if the server turns
        // it down), so Back goes home rather than to the address search.
        navigation.popToTop();
        navigation.navigate('BookedRides', { rideId: rideRef.id });
        Alert.alert(
          'Ride booked',
          `Pickup ${ukWhen(pickupAtMs)} (UK time). We'll start finding your driver about ${later.leadMinutes} minutes before and let you know. Free to cancel until a driver accepts.`
        );
        return;
      }
      // Replace, so Back from the ride screens cannot return here and book
      // the same trip twice.
      navigation.replace('RideRequest', { rideId: rideRef.id });
    } catch (error) {
      console.error(error);
      setLoading(false);
      haptics.error();
      Alert.alert('Could not book', 'Your ride was not booked. Check your connection and try again.');
    }
  };

  // They added the far end as a stop and came back to the pickup by hand.
  const couldBeReturn = returnsOffered && !returnTrip && stops.length > 0 && km(origin, destination) < 0.3;
  const makeReturn = () => {
    const turn = stops[stops.length - 1];
    setStops(stops.slice(0, -1));
    setWantsReturn(true);
    navigation.setParams({ destination: turn });
  };

  const selectedOption = RIDE_OPTIONS.find((r) => r.id === selectedRide);
  const fare = calculateFareDetails(selectedOption.id);
  const floor = minOffer(fare.total, appConfig);
  const offerValue = Math.max(offer ?? fare.total, floor);
  const nudgeOffer = (delta) =>
    setOffer(Math.max(floor, Math.round((offerValue + delta) * 2) / 2));
  const money = (n) => `${currencySymbol()}${Number(n).toFixed(2)}`;
  // Short trips are lifted to the minimum, so the parts above it don't add up.
  const minimumApplied = fare.minimumApplied;

  // Averaging a missing coordinate gives NaN, and the map opens on 0,0.
  const initialRegion = regionCovering([origin, destination], 0.05);
  if (journeyMissing) return null;

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.mapWrap}>
        {initialRegion ? (
        <MapView
          customMapStyle={PASSENGER_MAP_STYLE}
          ref={mapRef}
          provider={PROVIDER_GOOGLE}
          style={StyleSheet.absoluteFill}
          initialRegion={initialRegion}
          showsCompass={false}
          toolbarEnabled={false}
        >
          {isCoord(origin) ? (
            <Marker coordinate={origin} anchor={{ x: 0.5, y: 0.5 }}>
              <View style={styles.originMarker} />
            </Marker>
          ) : null}

          {isCoord(destination) ? (
            <Marker coordinate={destination} anchor={{ x: 0.5, y: 1 }}>
              <Ionicons name="location" size={30} color={COLORS.midnight} />
            </Marker>
          ) : null}

          {stops.map((s, i) => (
            <Marker key={`stop-${i}`} coordinate={{ latitude: s.latitude, longitude: s.longitude }} anchor={{ x: 0.5, y: 0.5 }}>
              <View style={styles.stopMarker}>
                <Text style={styles.stopMarkerText}>{i + 1}</Text>
              </View>
            </Marker>
          ))}

          {isCoord(origin) && isCoord(destination) ? (
          <RouteDirections
            key={`${routeAttempt}-${journeyKey}`}
            origin={origin}
            destination={endPoint}
            waypoints={wayPoints.map((s) => ({ latitude: s.latitude, longitude: s.longitude }))}
            strokeWidth={4}
            strokeColor={COLORS.primary}
            onError={() => setRouteFailed(true)}
            onReady={(result) => {
              // The way back is priced on its own, so it must be known.
              const back = returnTrip ? result.legs?.[wayPoints.length] : null;
              if (returnTrip && !back) {
                setRouteFailed(true);
                return;
              }
              setWayBack(back);
              setDistance(result.distance);
              setDuration(result.duration);
              setRouteCalculated(true);
              setRouteFailed(false);
              mapRef.current?.fitToCoordinates(result.coordinates, {
                edgePadding: { top: 80, right: 60, bottom: 60, left: 60 },
                animated: true,
              });
            }}
          />
          ) : null}
        </MapView>
        ) : (
          <MapUnavailable note="We could not place this journey on a map." />
        )}

        <View style={styles.topBar}>
          <IconButton icon="chevron-back" onPress={() => navigation.goBack()} accessibilityLabel="Go back" />
          {routeCalculated ? (
            <View style={styles.tripPill}>
              <Text style={styles.tripPillText}>{Math.ceil(duration)} min</Text>
              <View style={styles.pillDivider} />
              <Text style={styles.tripPillText}>{fare.distanceInMiles} mi</Text>
            </View>
          ) : null}
          <View style={{ width: 44 }} />
        </View>
      </View>

      <Sheet style={styles.sheet}>
        <View style={styles.journey}>
          <RouteLine
            compact
            pickup={origin.address}
            dropoff={destination.description || destination.address}
          />

          {/* Stops on the way. The fare follows the route through all of them. */}
          {stops.map((s, i) => (
            <View key={`stop-row-${i}`} style={styles.stopRow}>
              <View style={styles.stopDot}>
                <Text style={styles.stopDotText}>{i + 1}</Text>
              </View>
              <Text style={styles.stopText} numberOfLines={1}>
                {s.description || s.address}
              </Text>
              <TouchableOpacity
                onPress={() => removeStop(i)}
                hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
                accessibilityRole="button"
                accessibilityLabel={`Remove stop ${i + 1}`}
              >
                <Ionicons name="close-circle" size={20} color={COLORS.faint} />
              </TouchableOpacity>
            </View>
          ))}
          {returnTrip ? (
            <View style={styles.stopRow}>
              <View style={styles.stopDot}>
                <Ionicons name="return-down-back" size={13} color={COLORS.lime} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.returnText} numberOfLines={1}>Then back to your pickup</Text>
                <Text style={TYPE.caption}>
                  Your driver waits for you there. {returnWaitingTerms(appConfig.returnTrips, appConfig.currency) || 'No charge for waiting'}.
                </Text>
              </View>
              <TouchableOpacity
                onPress={() => setWantsReturn(false)}
                hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
                accessibilityRole="button"
                accessibilityLabel="Remove the return trip"
              >
                <Ionicons name="close-circle" size={20} color={COLORS.faint} />
              </TouchableOpacity>
            </View>
          ) : null}
          {couldBeReturn ? (
            <View style={{ marginTop: SPACE[3] }}>
              <Banner
                tone="info"
                icon="return-down-back"
                title="Coming back to where you started?"
                body="Book it as a return trip: the way back costs less and your driver waits for you."
                action={<Button size="small" title="Make it a return trip" onPress={makeReturn} />}
              />
            </View>
          ) : null}
          {/* Who's riding: the booker, or someone they book for. */}
          <View style={styles.whoRow}>
            <Segmented
              style={{ flex: 1 }}
              options={[
                { value: 'me', label: 'Me' },
                { value: 'other', label: 'Someone else' },
              ]}
              value={passengerFor ? 'other' : 'me'}
              onChange={(v) => (v === 'me' ? bookForMe() : bookForSomeone())}
            />
            {/* Add a stop sits beside it, so the box is shorter. */}
            {stops.length < maxStops ? (
              <Chip icon="add" label={stops.length ? 'Stop' : 'Add stop'} onPress={addStop} />
            ) : null}
          </View>
          {returnsOffered && !returnTrip && !couldBeReturn ? (
            <Chip
              icon="return-down-back"
              label="Return trip: driver waits and brings you back"
              onPress={() => setWantsReturn(true)}
              style={{ alignSelf: 'flex-start', marginTop: SPACE[3] }}
            />
          ) : null}
          {passengerFor ? (
            <TouchableOpacity
              style={styles.forRow}
              onPress={bookForSomeone}
              accessibilityRole="button"
              accessibilityLabel={`Booking for ${passengerFor.name}. Edit`}
            >
              <Ionicons name="person-outline" size={16} color={COLORS.midnight} />
              <Text style={styles.forText} numberOfLines={1}>
                For {passengerFor.name}
                {passengerFor.phone ? ` · ${prettyPhone(passengerFor.phone)}` : ' · no mobile'}
              </Text>
              <Text style={styles.forEdit}>Edit</Text>
            </TouchableOpacity>
          ) : null}

        </View>

        <ScrollView showsVerticalScrollIndicator={false} style={{ flexGrow: 0 }}>
          {fare.surgeMultiplier > 1 ? (
            <View style={{ marginTop: SPACE[4] }}>
              <Banner
                tone="warning"
                icon="flash"
                body={`Busy right now, so fares are ${fare.surgeMultiplier}× the usual price.`}
              />
            </View>
          ) : null}

          {routeCalculated && prices.tariff !== 'day' ? (
            <View style={{ marginTop: SPACE[4] }}>
              <Banner
                tone="info"
                icon={prices.tariff === 'night' ? 'moon-outline' : 'calendar-outline'}
                body={`${prices.tariff === 'night' ? 'Night' : 'Holiday'} prices apply at your pickup time.`}
              />
            </View>
          ) : null}

          {/* Vehicle class. Price updates with the selection. */}
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.classRow}
          >
            {RIDE_OPTIONS.map((item) => {
              const itemFare = calculateFareDetails(item.id);
              const active = item.id === selectedRide;
              return (
                <TouchableOpacity
                  key={item.id}
                  style={[styles.classCard, active && styles.classCardActive]}
                  onPress={() => {
                    if (!active) haptics.select();
                    setSelectedRide(item.id);
                  }}
                  activeOpacity={0.85}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: active, checked: active }}
                  accessibilityLabel={`${item.label}, ${item.passengers} seats${routeCalculated ? `, ${money(itemFare.total)}` : ''}`}
                >
                  {/* A tick as well as the outline, so the choice reads at a glance. */}
                  {active ? (
                    <View style={styles.classTick} pointerEvents="none">
                      <Ionicons name="checkmark-circle" size={20} color={COLORS.midnight} />
                    </View>
                  ) : null}
                  <View style={[styles.classIcon, active && styles.classIconActive]}>
                    <MaterialCommunityIcons
                      name={item.icon}
                      size={24}
                      color={active ? COLORS.lime : COLORS.midnight}
                    />
                  </View>
                  <Text style={[styles.className, active && styles.classNameActive]} numberOfLines={1}>
                    {item.label}
                  </Text>
                  <Text style={styles.classSeats} numberOfLines={1}>{item.passengers} seats</Text>
                  {routeCalculated ? (
                    <Text
                      style={[styles.classFare, active && { color: COLORS.midnight }]}
                      numberOfLines={1}
                      adjustsFontSizeToFit
                      minimumFontScale={0.75}
                    >
                      {money(itemFare.total)}
                    </Text>
                  ) : (
                    // Price still being worked out: a quiet grey bar, not a dash.
                    <View style={styles.classFarePending} />
                  )}
                </TouchableOpacity>
              );
            })}
          </ScrollView>

          <Text style={styles.classDescription}>{selectedOption.description}</Text>

          {bidding && routeCalculated ? (
            <View style={styles.offerBox}>
              <View style={{ flex: 1 }}>
                <Text style={TYPE.label}>Your offer</Text>
                <Text style={styles.offerValue}>{money(offerValue)}</Text>
                <Text style={TYPE.caption}>
                  Recommended {money(fare.total)}. Drivers can accept or offer more.
                </Text>
              </View>
              <View
                style={offerValue <= floor && { opacity: 0.35 }}
                pointerEvents={offerValue <= floor ? 'none' : 'auto'}
              >
                <IconButton
                  icon="remove"
                  onPress={() => nudgeOffer(-0.5)}
                  accessibilityLabel="Lower your offer"
                />
              </View>
              <IconButton
                icon="add"
                tone="dark"
                onPress={() => nudgeOffer(0.5)}
                accessibilityLabel="Raise your offer"
              />
            </View>
          ) : null}

          {/* Now or later. Shown only when the dashboard allows booking ahead. */}
          {laterAllowed ? (
            <View style={styles.options}>
              <ListRow
                icon="time-outline"
                iconColor={COLORS.midnight}
                title={bookingLater ? `Pickup ${ukWhen(pickupAtMs)}` : 'Pickup now'}
                detail={bookingLater ? 'UK time. Tap to change' : 'Or book for later'}
                onPress={() => setPickerOpen(true)}
                last
              />
            </View>
          ) : null}

          {/* Payment. Cash appears only when the dashboard allows it. */}
          {allowCash ? (
            <Segmented
              style={styles.payChoice}
              value={paymentMethod}
              onChange={setPaymentMethod}
              options={[
                { value: 'card', label: 'Card' },
                { value: 'cash', label: 'Cash' },
              ]}
            />
          ) : null}

          <View style={styles.options}>
            {paymentMethod === 'cash' ? (
              <ListRow
                icon="cash-outline"
                iconColor={COLORS.midnight}
                title="Pay your driver in cash at the end"
                right={null}
                last={!allowFemaleOnly}
              />
            ) : (
              <ListRow
                icon="card-outline"
                iconColor={COLORS.midnight}
                title={
                  defaultCard
                    ? `${(defaultCard.brand || 'Card').toUpperCase()} ···· ${defaultCard.last4}`
                    : 'No card added'
                }
                onPress={() => navigation.navigate('AddPayment', defaultCard ? undefined : { screen: 'AddPaymentMethod' })}
                last={!allowFemaleOnly}
              />
            )}

            {allowFemaleOnly ? (
              <TouchableOpacity
                style={styles.optionRow}
                onPress={() => {
                  haptics.select();
                  setFemaleOnly((v) => !v);
                }}
                activeOpacity={0.7}
                accessibilityRole="switch"
                accessibilityLabel="Female driver only"
                accessibilityState={{ checked: femaleOnly }}
              >
                <View style={styles.optionIcon}>
                  <Ionicons name="woman-outline" size={20} color={COLORS.midnight} />
                </View>
                <Text style={styles.optionLabel}>Female driver only</Text>
                <Ionicons
                  name={femaleOnly ? 'checkbox' : 'square-outline'}
                  size={22}
                  color={femaleOnly ? COLORS.midnight : COLORS.lineStrong}
                />
              </TouchableOpacity>
            ) : null}
          </View>

          {/* Promo */}
          {promoApplied ? (
            <View style={styles.promoApplied}>
              <Ionicons name="pricetag" size={18} color={COLORS.limeInk} />
              <Text style={styles.promoAppliedText}>
                {promoCode} · {Math.round(discount * 100)}% off
              </Text>
              <TouchableOpacity
                onPress={removePromo}
                accessibilityRole="button"
                accessibilityLabel={`Remove promo code ${promoCode}`}
                hitSlop={{ top: 12, bottom: 12, left: 8, right: 8 }}
              >
                <Text style={styles.promoRemove}>Remove</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <Field
              left="pricetag-outline"
              placeholder="Promo code"
              autoCapitalize="characters"
              autoCorrect={false}
              value={promoInput}
              onChangeText={setPromoInput}
              onSubmitEditing={applyPromo}
              returnKeyType="done"
              style={styles.promoField}
              right={
                <TouchableOpacity
                  onPress={applyPromo}
                  disabled={promoChecking || !promoInput.trim()}
                  accessibilityRole="button"
                  accessibilityLabel="Apply promo code"
                  accessibilityState={{ disabled: promoChecking || !promoInput.trim(), busy: promoChecking }}
                  hitSlop={{ top: 12, bottom: 12, left: 8, right: 8 }}
                >
                  {promoChecking ? (
                    <ActivityIndicator size="small" color={COLORS.midnight} />
                  ) : (
                    <Text
                      style={[styles.promoApply, !promoInput.trim() && { color: COLORS.faint }]}
                    >
                      Apply
                    </Text>
                  )}
                </TouchableOpacity>
              }
            />
          )}

          {/* Breakdown, folded away until asked for. */}
          <TouchableOpacity
            style={styles.breakdownToggle}
            onPress={() => setShowBreakdown((v) => !v)}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityState={{ expanded: showBreakdown }}
          >
            <Text style={styles.breakdownToggleText}>
              {showBreakdown ? 'Hide fare breakdown' : 'Fare breakdown'}
            </Text>
            <Ionicons
              name={showBreakdown ? 'chevron-up' : 'chevron-down'}
              size={16}
              color={COLORS.midnight}
            />
          </TouchableOpacity>

          {showBreakdown ? (
            <View style={styles.breakdown}>
              {/* One line for the distance: the first-mile price and the
                  rate per mile are not shown to passengers or drivers
                  (M&S, 20 Nov 2026). */}
              <Row
                label={`${fare.returnFare !== undefined ? 'Way there' : 'Distance'} · ${Math.round((fare.distanceInMiles - (fare.returnMiles || 0)) * 10) / 10} mi`}
                value={money((Number(fare.baseFare) || 0) + (Number(fare.distanceFare) || 0))}
              />
              {fare.timeFare > 0 ? (
                <Row label={`Time · ${Math.ceil(duration)} min`} value={money(fare.timeFare)} />
              ) : null}
              {fare.surgeMultiplier > 1 ? (
                <Row label="Busy-time pricing" value={`× ${fare.surgeMultiplier}`} tone={COLORS.amber} />
              ) : null}
              {fare.stopCharge > 0 ? (
                <Row label={`Stops (${fare.stops}) at ${money(fare.perStop)}`} value={money(fare.stopCharge)} />
              ) : null}
              {fare.returnFare !== undefined ? (
                <Row label={`Way back · ${fare.returnMiles} mi`} value={money(fare.returnFare)} />
              ) : null}
              {minimumApplied ? (
                <Row label="Minimum fare" value={money(prices.fares.minimumFare)} />
              ) : null}
              {promoApplied ? (
                <Row
                  label={`Promo ${promoCode}`}
                  value={`-${money(fare.discountAmount)}`}
                  tone={COLORS.success}
                />
              ) : null}
              <View style={styles.breakdownLine} />
              <Row label="Subtotal" value={money(fare.subtotal)} />
              {fare.vatPercent > 0 ? <Row label={`VAT ${fare.vatPercent}%`} value={money(fare.vat)} /> : null}
              <View style={styles.breakdownLine} />
              <Row label="Total" value={money(fare.total)} strong />
            </View>
          ) : null}
        </ScrollView>

        <TouchableOpacity
          style={[styles.confirm, (loading || (!routeCalculated && !routeFailed)) && { opacity: 0.5 }]}
          onPress={() => {
            // The same light tick as the kit's main Button.
            haptics.tap();
            if (routeFailed) retryRoute();
            else handleConfirmRide();
          }}
          disabled={loading || (!routeCalculated && !routeFailed)}
          activeOpacity={0.9}
          accessibilityRole="button"
          accessibilityState={{ disabled: loading || (!routeCalculated && !routeFailed), busy: loading }}
        >
          {loading ? (
            <ActivityIndicator color={COLORS.onPrimary} style={{ flex: 1 }} />
          ) : (
            <>
              <Text style={styles.confirmText} numberOfLines={1}>
                {routeFailed
                  ? "Couldn't get your route. Try again"
                  : !routeCalculated
                  ? 'Working out your route…'
                  : bidding
                  ? `Offer for ${selectedOption.label}`
                  : bookingLater
                  ? `Book for ${ukWhen(pickupAtMs)}`
                  : `Book ${selectedOption.label}`}
              </Text>
              {routeCalculated ? (
                <Text style={styles.confirmPrice}>{money(bidding ? offerValue : fare.total)}</Text>
              ) : null}
            </>
          )}
        </TouchableOpacity>
      </Sheet>

      <BookLaterPicker
        visible={pickerOpen}
        settings={later}
        value={pickupAtMs}
        onPick={(ms) => {
          setPickupAtMs(ms);
          setPickerOpen(false);
        }}
        onNow={() => {
          setPickupAtMs(null);
          setPickerOpen(false);
        }}
        onClose={() => setPickerOpen(false)}
      />
    </SafeAreaView>
  );
}

function Row({ label, value, strong, tone }) {
  return (
    <View style={styles.row}>
      <Text style={[styles.rowLabel, strong && styles.rowStrong, tone && { color: tone }]}>
        {label}
      </Text>
      <Text style={[styles.rowValue, strong && styles.rowStrong, tone && { color: tone }]}>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.white },

  mapWrap: { flex: 1 },
  originMarker: {
    width: 16, height: 16, borderRadius: 8,
    backgroundColor: COLORS.lime, borderWidth: 3, borderColor: COLORS.midnight,
  },
  topBar: {
    position: 'absolute', top: SPACE[3], left: SPACE[5], right: SPACE[5],
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
  },
  tripPill: {
    flexDirection: 'row', alignItems: 'center', gap: SPACE[3],
    backgroundColor: COLORS.white, height: 40,
    paddingHorizontal: SPACE[4], borderRadius: RADIUS.pill,
    ...SHADOW.float,
  },
  tripPillText: { ...TYPE.small, fontWeight: '700', color: COLORS.midnight, fontVariant: ['tabular-nums'] },
  pillDivider: { width: StyleSheet.hairlineWidth, height: 16, backgroundColor: COLORS.line },

  // Tall enough that the whole booking shows without sliding on most phones;
  // the map keeps the top part.
  sheet: { maxHeight: '82%', paddingBottom: SPACE[6] },
  journey: { paddingBottom: SPACE[4], borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: COLORS.line },

  classRow: { gap: SPACE[3], paddingVertical: SPACE[4], paddingRight: SPACE[4] },
  classCard: {
    width: 118, padding: SPACE[3], borderRadius: RADIUS.lg,
    borderWidth: 2, borderColor: COLORS.white,
    backgroundColor: COLORS.white, gap: 2,
    ...SHADOW.card,
  },
  classCardActive: { borderColor: COLORS.midnight, backgroundColor: COLORS.limeSoft },
  classIcon: {
    width: 40, height: 40, borderRadius: 20,
    backgroundColor: COLORS.fill,
    alignItems: 'center', justifyContent: 'center',
  },
  classIconActive: { backgroundColor: COLORS.midnight },
  classTick: { position: 'absolute', top: SPACE[2], right: SPACE[2] },
  className: { ...TYPE.callout, fontWeight: '700', color: COLORS.inkSoft, marginTop: SPACE[2] },
  classNameActive: { color: COLORS.midnight },
  classSeats: { ...TYPE.caption },
  classFare: { ...TYPE.figure, fontSize: 20, color: COLORS.inkSoft, marginTop: SPACE[1] },
  // Roughly the height of the price line, so the cards do not jump when
  // the prices arrive.
  classFarePending: {
    width: 56, height: 14, borderRadius: 7,
    backgroundColor: COLORS.fill,
    marginTop: SPACE[1] + 6, marginBottom: 6,
  },
  classDescription: { ...TYPE.small, marginBottom: SPACE[4] },

  payChoice: { marginBottom: SPACE[3] },
  options: {
    backgroundColor: COLORS.white,
    borderRadius: RADIUS.lg,
    borderWidth: 1, borderColor: COLORS.line,
    paddingHorizontal: SPACE[4],
    marginBottom: SPACE[3],
  },
  optionRow: { flexDirection: 'row', alignItems: 'center', minHeight: 56, paddingVertical: SPACE[3], gap: SPACE[3] },
  optionIcon: {
    width: 40, height: 40, borderRadius: 20,
    backgroundColor: COLORS.fill,
    alignItems: 'center', justifyContent: 'center',
  },
  optionLabel: { flex: 1, ...TYPE.subhead },

  stopRow: { flexDirection: 'row', alignItems: 'center', gap: SPACE[3], marginTop: SPACE[3] },
  stopDot: {
    width: 20, height: 20, borderRadius: 10, backgroundColor: COLORS.midnight,
    alignItems: 'center', justifyContent: 'center',
  },
  stopDotText: { fontSize: 11, fontWeight: '800', color: COLORS.lime },
  stopText: { flex: 1, ...TYPE.small, color: COLORS.ink },
  whoRow: { flexDirection: 'row', alignItems: 'center', gap: SPACE[3], marginTop: SPACE[3] },
  forRow: { flexDirection: 'row', alignItems: 'center', gap: SPACE[2], marginTop: SPACE[2] },
  forText: { flex: 1, ...TYPE.small, color: COLORS.midnight, fontWeight: '600' },
  forEdit: { ...TYPE.small, color: COLORS.blue, fontWeight: '700' },
  returnText: { ...TYPE.small, color: COLORS.ink, fontWeight: '600' },
  stopMarker: {
    width: 24, height: 24, borderRadius: 12, backgroundColor: COLORS.midnight,
    borderWidth: 2, borderColor: COLORS.white, alignItems: 'center', justifyContent: 'center',
  },
  stopMarkerText: { fontSize: 11, fontWeight: '800', color: COLORS.lime },

  offerBox: {
    flexDirection: 'row', alignItems: 'center', gap: SPACE[3],
    padding: SPACE[4], marginBottom: SPACE[4],
    borderRadius: RADIUS.lg, backgroundColor: COLORS.limeSoft,
    borderWidth: 1, borderColor: COLORS.limeLine,
  },
  offerValue: { ...TYPE.figure, fontSize: 28, marginVertical: 2 },

  promoField: { marginBottom: SPACE[3] },
  promoApply: { fontSize: 14, fontWeight: '800', color: COLORS.midnight },
  promoApplied: {
    flexDirection: 'row', alignItems: 'center', gap: SPACE[3],
    paddingHorizontal: SPACE[4], minHeight: 54, marginBottom: SPACE[3],
    borderRadius: RADIUS.md, backgroundColor: COLORS.limeSoft,
    borderWidth: 1, borderColor: COLORS.limeLine,
  },
  promoAppliedText: { flex: 1, ...TYPE.callout, color: COLORS.success },
  promoRemove: { fontSize: 14, fontWeight: '700', color: COLORS.red },

  breakdownToggle: {
    flexDirection: 'row', alignItems: 'center', gap: SPACE[2],
    paddingVertical: SPACE[3],
  },
  breakdownToggleText: { fontSize: 14, fontWeight: '700', color: COLORS.midnight },
  breakdown: { paddingBottom: SPACE[4] },
  breakdownLine: { height: StyleSheet.hairlineWidth, backgroundColor: COLORS.line, marginVertical: SPACE[2] },

  row: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: SPACE[1] },
  rowLabel: { ...TYPE.body, color: COLORS.inkSoft, flexShrink: 1, marginRight: SPACE[3] },
  rowValue: { ...TYPE.body, color: COLORS.ink, fontVariant: ['tabular-nums'] },
  rowStrong: { fontWeight: '800', color: COLORS.midnight },

  confirm: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    backgroundColor: COLORS.primary,
    borderRadius: RADIUS.pill,
    minHeight: 56, paddingHorizontal: SPACE[5],
    marginTop: SPACE[3],
  },
  confirmText: { flexShrink: 1, marginRight: SPACE[3], fontSize: 16, fontWeight: '800', color: COLORS.onPrimary },
  confirmPrice: { fontSize: 17, fontWeight: '800', color: COLORS.white, fontVariant: ['tabular-nums'] },
});
