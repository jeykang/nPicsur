// The times after which an image can expire, in seconds, 0 for never
export const ExpiryOptions: { name: string; seconds: number }[] = [
  { name: 'Never', seconds: 0 },
  { name: '5 minutes', seconds: 5 * 60 },
  { name: '10 minutes', seconds: 10 * 60 },
  { name: '30 minutes', seconds: 30 * 60 },
  { name: '1 hour', seconds: 60 * 60 },
  { name: '6 hours', seconds: 6 * 60 * 60 },
  { name: '12 hours', seconds: 12 * 60 * 60 },
  { name: '1 day', seconds: 24 * 60 * 60 },
  { name: '1 week', seconds: 7 * 24 * 60 * 60 },
  { name: '30 days', seconds: 30 * 24 * 60 * 60 },
];

const Units: [string, number][] = [
  ['day', 24 * 60 * 60],
  ['hour', 60 * 60],
  ['minute', 60],
  ['second', 1],
];

// Like "2 hours", also for a time that is none of the options
export function ExpiryName(seconds: number): string {
  const option = ExpiryOptions.find((option) => option.seconds === seconds);
  if (option !== undefined) return option.name;
  const [unit, size] = Units.find(([, size]) => seconds % size === 0)!;
  const count = seconds / size;
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}
