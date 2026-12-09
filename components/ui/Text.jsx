/* The app's Text and TextInput (Dec 2026 polish).

   Every screen imports Text / TextInput from here, not from react-native,
   so all text is set in Plus Jakarta Sans (assets/fonts, embedded at build
   time by the expo-font plugin in app.json).

   Why: before, text used the phone's system font at weight 800 with the
   letters pulled together. Android has no real 800 for its system font and
   fakes it, which is what made text look squashed (Sarfaraz's video,
   6 Dec 2026). A custom font only works per weight if each weight is its
   own file, so fontWeight is turned into the file for that weight here and
   then dropped, so the phone does not fake bold on top of a bold face.

   Nested text with no weight of its own keeps its parent's face, as it
   did with the system font. A style that names its own fontFamily (icons,
   monospace) is left alone. */
import React, { createContext, forwardRef, useContext } from 'react';
import { StyleSheet, Text as RNText, TextInput as RNTextInput } from 'react-native';

export const FONT = {
  regular: 'PlusJakartaSans-Regular',
  medium: 'PlusJakartaSans-Medium',
  semibold: 'PlusJakartaSans-SemiBold',
  bold: 'PlusJakartaSans-Bold',
  extrabold: 'PlusJakartaSans-ExtraBold',
};

const BY_WEIGHT = {
  100: FONT.regular, 200: FONT.regular, 300: FONT.regular,
  400: FONT.regular, normal: FONT.regular,
  500: FONT.medium,
  600: FONT.semibold,
  700: FONT.bold, bold: FONT.bold,
  800: FONT.extrabold, 900: FONT.extrabold,
};

/** The font file for a fontWeight ('800', 700, 'bold'...). */
export function fontFor(weight) {
  if (weight === undefined || weight === null) return FONT.regular;
  return BY_WEIGHT[String(weight)] || FONT.regular;
}

const InText = createContext(false);

function withFont(style, nested) {
  const flat = StyleSheet.flatten(style) || {};
  if (flat.fontFamily) return style;
  const hasWeight = flat.fontWeight !== undefined && flat.fontWeight !== null;
  // Inside another Text with no weight of its own: inherit the parent's face.
  if (nested && !hasWeight) return style;
  const { fontWeight, ...rest } = flat;
  return { ...rest, fontFamily: fontFor(fontWeight) };
}

/* Large system text is honoured, up to a point: past 1.35x the fixed-size
   panels over the map (job offers, the trip sheet) stop fitting and the
   buttons are pushed off screen. A screen can still pass its own limit. */
const MAX_SCALE = 1.35;

export const Text = forwardRef(function Text({ style, maxFontSizeMultiplier = MAX_SCALE, ...props }, ref) {
  const nested = useContext(InText);
  const text = <RNText ref={ref} maxFontSizeMultiplier={maxFontSizeMultiplier} {...props} style={withFont(style, nested)} />;
  return nested ? text : <InText.Provider value>{text}</InText.Provider>;
});

export const TextInput = forwardRef(function TextInput({ style, maxFontSizeMultiplier = MAX_SCALE, ...props }, ref) {
  return <RNTextInput ref={ref} maxFontSizeMultiplier={maxFontSizeMultiplier} {...props} style={withFont(style, false)} />;
});

export default Text;
