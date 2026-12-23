import { Platform } from 'react-native';

export const colors = {
  bg: '#08090A',
  bgSoft: '#0D0E10',
  surface: '#121316',
  surfaceRaised: '#191B1F',
  surfaceHi: '#22252A',
  border: '#272A30',
  borderStrong: '#3B4048',
  text: '#F6F5EF',
  textSoft: '#D9D8D0',
  muted: '#949892',
  faint: '#656A66',
  lime: '#D6FF3F',
  limeDim: '#A9CC32',
  ink: '#0A0C05',
  coral: '#FF6B57',
  coralSoft: '#3A1A16',
  blue: '#7DA7FF',
  amber: '#FFD166',
  danger: '#FF6464',
  dangerSoft: '#3A1618',
  success: '#8EF0B0',
  successSoft: '#102C1B',
  scrim: 'rgba(4,5,6,0.72)',
} as const;

export const fonts = {
  regular: 'Manrope_400Regular',
  medium: 'Manrope_500Medium',
  semibold: 'Manrope_600SemiBold',
  bold: 'Manrope_700Bold',
  black: 'Manrope_800ExtraBold',
  mono: 'DMMono_400Regular',
  monoMedium: 'DMMono_500Medium',
} as const;

export const space = {
  xxs: 4,
  xs: 6,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 24,
  xxxl: 32,
  huge: 40,
  giant: 48,
  mega: 64,
} as const;

export const radius = {
  sm: 10,
  md: 16,
  lg: 24,
  xl: 30,
  pill: 999,
} as const;

export const type = {
  display: {
    fontFamily: fonts.black,
    fontSize: 46,
    lineHeight: 48,
    letterSpacing: -2.2,
    color: colors.text,
  },
  h1: {
    fontFamily: fonts.black,
    fontSize: 34,
    lineHeight: 38,
    letterSpacing: -1.4,
    color: colors.text,
  },
  h2: {
    fontFamily: fonts.bold,
    fontSize: 24,
    lineHeight: 29,
    letterSpacing: -0.7,
    color: colors.text,
  },
  h3: {
    fontFamily: fonts.bold,
    fontSize: 18,
    lineHeight: 23,
    letterSpacing: -0.3,
    color: colors.text,
  },
  body: {
    fontFamily: fonts.medium,
    fontSize: 15,
    lineHeight: 22,
    color: colors.textSoft,
  },
  label: {
    fontFamily: fonts.bold,
    fontSize: 12,
    lineHeight: 16,
    letterSpacing: 1.1,
    textTransform: 'uppercase' as const,
    color: colors.muted,
  },
  mono: {
    fontFamily: fonts.mono,
    fontSize: 12,
    lineHeight: 17,
    letterSpacing: 0.3,
    color: colors.muted,
  },
  monoSmall: {
    fontFamily: fonts.mono,
    fontSize: 10,
    lineHeight: 14,
    letterSpacing: 0.6,
    color: colors.muted,
  },
} as const;

export const shadow = {
  card: Platform.select({
    ios: {
      shadowColor: '#000',
      shadowOpacity: 0.35,
      shadowRadius: 18,
      shadowOffset: { width: 0, height: 10 },
    },
    android: { elevation: 8 },
    default: {},
  }),
  floating: Platform.select({
    ios: {
      shadowColor: '#000',
      shadowOpacity: 0.45,
      shadowRadius: 28,
      shadowOffset: { width: 0, height: 14 },
    },
    android: { elevation: 14 },
    default: {},
  }),
} as const;
