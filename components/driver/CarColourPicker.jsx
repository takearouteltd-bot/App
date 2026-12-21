// The car colour, one tap (constants/carColours.js). A colour the office typed
// that is not on the list shows as its own chip, so it is never lost.
import React from 'react';
import { StyleSheet, View } from 'react-native';
import { Chip, SPACE } from '../ui/kit';
import { CAR_COLOURS } from '../../constants/carColours';

export default function CarColourPicker({ value, onChange, style }) {
  const own = value && !CAR_COLOURS.some((c) => c.toLowerCase() === value.toLowerCase());
  const options = own ? [value, ...CAR_COLOURS] : CAR_COLOURS;
  return (
    <View style={[styles.wrap, style]}>
      {options.map((c) => (
        <Chip
          key={c}
          label={c}
          active={Boolean(value) && c.toLowerCase() === value.toLowerCase()}
          onPress={() => onChange(c)}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACE[2] },
});
