// utils/useAreaPricing.js
// Live copy of config/pricing (utils/areaPrices.js), for the fare screen.
import { useEffect, useState } from 'react';
import { doc, onSnapshot } from 'firebase/firestore';
import { db } from '../config/firebase';

/**
 * @return {{pricing: Object|null, ready: boolean, now: number}} ready once
 *   the prices are known (or can't be read: the server then has the last
 *   word). now moves on every half minute, so night prices start on time on
 *   an open screen.
 */
export function useAreaPricing() {
  const [state, setState] = useState({ pricing: null, ready: false });
  const [now, setNow] = useState(() => Date.now());
  useEffect(
    () =>
      onSnapshot(
        doc(db, 'config', 'pricing'),
        (snap) => setState({ pricing: snap.exists() ? snap.data() : null, ready: true }),
        () => setState({ pricing: null, ready: true })
      ),
    []
  );
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  return { ...state, now };
}
