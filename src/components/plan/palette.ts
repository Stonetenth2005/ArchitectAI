const light = {
  background: '#F6F5F2',
  surface: '#FFFFFF',
  /** Inputs, chips and tiles that sit on a surface. */
  surfaceMuted: '#F5F4F8',
  border: '#ECEAF0',
  text: '#0D0E14',
  textSecondary: '#6B6D78',
  textTertiary: '#A2A3AE',
  /** Ink: primary buttons and selected controls. */
  primary: '#0D0E14',
  onPrimary: '#FFFFFF',
  primarySoft: '#F0EBFE',
  /** Small tinted details: icons, bullets, the "listening" state. */
  accent: '#7C63E6',
  /** The signature gradient (lavender -> peach -> lime) for voice and key highlights. */
  aurora: ['#C7B5FB', '#FBCBB4', '#E3F67B'] as readonly string[],
  onAurora: '#0D0E14',
  /** The dark hero card. */
  inkCard: '#0D0E14',
  onInkCard: '#FFFFFF',
  onInkCardMuted: '#A9ABB8',
  inkCardInset: '#1E2029',
  backdropOpacity: 1,
  recording: '#9B85F2',
  danger: '#C2362B',
  dangerSurface: '#FDF0EE',
  warning: '#8A5A0B',
  warningSurface: '#FDF6E7',
  noticeSurface: '#F0EBFE',
  shadowCard: '0 10px 30px rgba(60, 40, 120, 0.07)',
  shadowGlow: '0 0 0 4px rgba(155, 133, 242, 0.22)',
  // Floor plan
  wall: '#2A2E3B',
  grid: '#D5D8E2',
  plotFill: '#FAFAFC',
  roomPublic: '#FCEADD',
  roomPrivate: '#ECE5FD',
  /** Wet and utility rooms: bathrooms, kitchen, wash, store. */
  roomService: '#DDF0EC',
  /** Pooja room. */
  roomAccent: '#EEF6B4',
};

export type PlanPalette = typeof light;

/** Soft pastel colours for the planning screens: ink for actions, one gradient for voice. Light mode only. */
export function usePlanPalette(): PlanPalette {
  return light;
}
