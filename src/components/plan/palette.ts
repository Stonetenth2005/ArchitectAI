import { useColorScheme } from '@/hooks/use-color-scheme';

const light = {
  background: '#FFFFFF',
  surface: '#FAFAFA',
  border: '#DCDCE0',
  text: '#16171A',
  textSecondary: '#63666D',
  primary: '#16171A',
  onPrimary: '#FFFFFF',
  recording: '#D13438',
  danger: '#B3261E',
  dangerSurface: '#FCEEEE',
  noticeSurface: '#F1F3F5',
  // Floor plan
  wall: '#16171A',
  grid: '#EEEEF1',
  plotFill: '#FCFCFD',
  roomPublic: '#F5EFE4',
  roomPrivate: '#E6EDF5',
  roomService: '#EFEFF2',
  roomAccent: '#E5F0E8',
};

const dark: typeof light = {
  background: '#000000',
  surface: '#141517',
  border: '#34363B',
  text: '#F2F2F3',
  textSecondary: '#A3A7AE',
  primary: '#F2F2F3',
  onPrimary: '#101113',
  recording: '#F0575B',
  danger: '#FF8A80',
  dangerSurface: '#2C1616',
  noticeSurface: '#1C1D20',
  wall: '#E8E8EA',
  grid: '#1B1C1F',
  plotFill: '#0B0B0C',
  roomPublic: '#3A3324',
  roomPrivate: '#24303D',
  roomService: '#2A2B2F',
  roomAccent: '#24362A',
};

export type PlanPalette = typeof light;

/** Neutral, high-contrast colours for the planning screens, in light and dark. */
export function usePlanPalette(): PlanPalette {
  return useColorScheme() === 'dark' ? dark : light;
}
