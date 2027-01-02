/** The mark of the product: an account, with debit on the left and credit on the right. */
export const Logo = () => (
  <svg className="logo" viewBox="0 0 32 32" aria-hidden="true">
    <path d="M3 7h26M16 7v20" />
    <path className="debit" d="M5 14h6.5M5 20h6.5" />
    <path className="credit" d="M20.5 14H27M20.5 20H27" />
  </svg>
);

/** One set, drawn with the same line as the mark. They only stand beside a word. */
const PATHS = {
  overview: 'M4 5h16M12 5v14M7 10h2M7 14h2M15 10h2M15 14h2',
  sell: 'M5 9h14v10H5zM8 9V4.5h8V9M8.5 13h7M8.5 16h3',
  selling: 'M6 3.5v17l2-1.3 2 1.3 2-1.3 2 1.3 2-1.3 2 1.3v-17zM9 8h6M9 12h6',
  buying: 'M3 7h11v10H3zM14 10.5h4l3 3V17h-7M7 19.2a1.7 1.7 0 1 0 0-3.4 1.7 1.7 0 0 0 0 3.4M17.5 19.2a1.7 1.7 0 1 0 0-3.4 1.7 1.7 0 0 0 0 3.4',
  inventory: 'M4 8l8-4 8 4v8.5l-8 4-8-4zM4 8l8 4 8-4M12 12v8.5',
  accounting: 'M5 4h13.5v16H5zM8.5 4v16M11.5 8.5h4M11.5 12h4',
  reports: 'M4 20h16M6.5 20v-6M12 20V5M17.5 20v-9.5',
  company: 'M4 10l1.5-5h13L20 10M4 10v10h16V10M4 10h16M9.5 20v-5.5h5V20',
  platform: 'M4 4.5h7v7H4zM13.5 4.5H20v7h-6.5zM4 14h7v5.5H4zM13.5 14H20v5.5h-6.5z',
  menu: 'M4 7h16M4 12h16M4 17h16',
  close: 'M6 6l12 12M18 6L6 18',
  down: 'M7 10l5 5 5-5',
  next: 'M10 7l5 5-5 5',
  search: 'M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13M15.5 15.5L20 20',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  attention: 'M12 4L3 19.5h18zM12 10v4.5M12 17v.1',
  download: 'M12 4v11M7.5 11L12 15.5 16.5 11M4.5 20h15',
  minus: 'M6 12h12',
  plus: 'M6 12h12M12 6v12',
} as const;
export type IconName = keyof typeof PATHS;

export const Icon = ({ name }: { name: IconName }) => (
  <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d={PATHS[name]} /></svg>
);
