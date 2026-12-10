import { Children, Fragment, isValidElement, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { openExternal, type DiffLines, type Display, type Todo } from './api';
import { t, useTranslation } from './i18n';

// ---------- icons: 16 by 16, stroked in the current color ----------

const PATHS: Record<string, string> = {
  plus: 'M8 3v10M3 8h10',
  close: 'M4 4l8 8M12 4l-8 8',
  // The return key: down the right, then back left to an arrowhead.
  enter: 'M12.5 3.5v4.5a1.5 1.5 0 0 1-1.5 1.5H3.5M6.300 6.700L3.5 9.500l2.800 2.800',
  eraser: 'M7 13.5h6.5M2.900 9.700l5.700-5.700a1.400 1.400 0 0 1 2 0l2.400 2.400a1.400 1.400 0 0 1 0 2L8 13.500H5.700L2.900 10.700a.700.700 0 0 1 0-1zM5.800 6.800l4.400 4.400',
  check: 'M3.5 8.5l3 3 6-7',
  inbox: 'M2 9h3.5l1 2h3l1-2H14M3.5 3h9L14 9v4H2V9z',
  search: 'M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zM11 11l3 3',
  filter: 'M2.500 3h11l-4.300 5.200v4.300l-2.400 1.200V8.200z',
  chevronRight: 'M6 3.5L10.5 8 6 12.5',
  chevronDown: 'M3.5 6L8 10.5 12.5 6',
  chevronUp: 'M3.5 10L8 5.5 12.5 10',
  more: 'M3.5 8h.01M8 8h.01M12.5 8h.01',
  sidebar: 'M5 3.5h6a2.5 2.5 0 0 1 2.5 2.5v4a2.5 2.5 0 0 1-2.5 2.5H5A2.5 2.5 0 0 1 2.5 10V6A2.5 2.5 0 0 1 5 3.5zM6.5 3.5v9',
  panel: 'M5 3.5h6a2.5 2.5 0 0 1 2.5 2.5v4a2.5 2.5 0 0 1-2.5 2.5H5A2.5 2.5 0 0 1 2.5 10V6A2.5 2.5 0 0 1 5 3.5zM9.5 3.5v9',
  folder: 'M2 4.5h4l1.5 1.5H14v6.5H2z',
  folderOpen: 'M2 12.5V4h3.800l1.500 1.500h5.200v2M2 12.500l1.900-5h10.600l-1.900 5z',
  hammer: 'M3 13l6.300-6.300M7.200 4.600l2-2 4.200 4.200-2 2z',
  pin: 'M5.500 2.500h5M6.300 2.500v4.200L4.300 9.500h7.400L9.700 6.700V2.500M8 9.500v4',
  folderPlus: 'M2 4.5h4l1.5 1.5H14v6.5H2zM8 7.600v3.300M6.350 9.250h3.300',
  home: 'M2.500 7.500L8 3l5.500 4.500M4 6.500V13h3V9.500h2V13h3V6.500',
  desktop: 'M2.500 3h11v7.500h-11zM6 13.500h4M8 10.500v3',
  drive: 'M2.500 9.500l1.500-6h8l1.500 6v3.500h-11zM2.500 9.500h11M10.500 11.250h.01',
  forward: 'M6.500 3.500L11 8l-4.500 4.500',
  eye: 'M1.800 8S4 3.800 8 3.800 14.200 8 14.200 8 12 12.200 8 12.200 1.800 8 1.800 8zM8 9.800a1.800 1.800 0 1 0 0-3.600 1.800 1.800 0 0 0 0 3.600z',
  eyeOff: 'M1.800 8S4 3.800 8 3.800 14.200 8 14.200 8 12 12.200 8 12.200 1.800 8 1.800 8zM8 9.800a1.800 1.800 0 1 0 0-3.600 1.800 1.800 0 0 0 0 3.600zM2.500 2.500l11 11',
  file: 'M4 2h5l3 3v9H4zM9 2v3h3',
  memory: 'M4.500 2.500h7v11L8 11l-3.500 2.500z',
  terminal: 'M2.5 3.5h11v9h-11zM5 6.5L7 8l-2 1.5M8.5 10H11',
  changes: 'M4 5.400a1.700 1.700 0 1 0 0-3.400 1.700 1.700 0 0 0 0 3.400zM12 14a1.700 1.700 0 1 0 0-3.400 1.700 1.700 0 0 0 0 3.400zM12 10.600V6a2 2 0 0 0-2-2H7.500M9.300 2.200L7.500 4l1.800 1.800M4 5.400V10a2 2 0 0 0 2 2h2.500M6.700 10.200L8.500 12l-1.800 1.800',
  // A branch: a trunk with one limb splitting off it, for Agent Router.
  route: 'M5 5.200v5.600M5 13.800a1.500 1.500 0 1 0 0-3 1.500 1.500 0 0 0 0 3zM5 5.200a1.500 1.500 0 1 0 0-3 1.500 1.500 0 0 0 0 3zM11 6.200a1.500 1.500 0 1 0 0-3 1.500 1.500 0 0 0 0 3zM11 6.200c0 2.800-6 2-6 4.600',
  // A soft house: a rounded roof and walls with an arched door, for the rail's way back to the chats.
  house: 'M2.800 7.300L7.200 3.500a1.200 1.200 0 0 1 1.600 0l4.400 3.800V12a1.500 1.500 0 0 1-1.500 1.500h-7.400A1.500 1.500 0 0 1 2.800 12zM6.500 13.500v-2.800a1.500 1.500 0 0 1 3 0v2.800',
  code: 'M5.500 4.500L2 8l3.500 3.500M10.500 4.500L14 8l-3.500 3.500',
  files: 'M3 2.5h6l3 3v8H3zM9 2.5v3h3M5.5 9h4M5.5 11h4',
  gear: 'M6.78 3.46L7.01 1.78L8.99 1.78L9.22 3.46L10.35 3.93L11.70 2.90L13.10 4.30L12.07 5.65L12.54 6.78L14.22 7.01L14.22 8.99L12.54 9.22L12.07 10.35L13.10 11.70L11.70 13.10L10.35 12.07L9.22 12.54L8.99 14.22L7.01 14.22L6.78 12.54L5.65 12.07L4.30 13.10L2.90 11.70L3.93 10.35L3.46 9.22L1.78 8.99L1.78 7.01L3.46 6.78L3.93 5.65L2.90 4.30L4.30 2.90L5.65 3.93zM8 10.1a2.1 2.1 0 1 0 0-4.2 2.1 2.1 0 0 0 0 4.2z',
  chart: 'M3 13V8M8 13V3M13 13V6',
  palette: 'M8 2a6 6 0 0 0 0 12c1 0 1.500-.700 1.200-1.500-.400-1 .300-2 1.300-2H12a2 2 0 0 0 2-2C14 4.700 11.300 2 8 2zM5 7.500h.01M6.500 5h.01M9.500 5h.01M11 7.500h.01',
  download: 'M8 2.5v7.5M4.8 7L8 10.2 11.2 7M3 13.5h10',
  user: 'M8 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM2.5 14c.6-3 2.8-4.5 5.5-4.5s4.900 1.500 5.500 4.500',
  bell: 'M4 7a4 4 0 1 1 8 0c0 3.500 1.500 4.500 1.500 4.500h-11S4 10.500 4 7zM6.800 14h2.400',
  clock: 'M8 14a6 6 0 1 0 0-12 6 6 0 0 0 0 12zM8 4.800V8l2.200 1.400',
  chat: 'M2.500 3.500h11v7.500H7l-3 2.500V11H2.500z',
  pencil: 'M3 13l.700-2.800 7-7 2.100 2.100-7 7zM9.700 4.200l2.100 2.100',
  paperclip: 'M12.500 7.500l-4.800 4.800a2.800 2.800 0 0 1-4-4l5.200-5.200a1.900 1.900 0 0 1 2.700 2.700l-5 5a.9.9 0 0 1-1.300-1.300l4.500-4.500',
  copy: 'M6.5 5.5h5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1zM3.5 10.5v-6a1 1 0 0 1 1-1h6',
  arrowUp: 'M8 13V3.500M3.800 7.500L8 3.300l4.200 4.200',
  refresh: 'M13 8a5 5 0 1 1-1.500-3.500M13 2.500v3h-3',
  back: 'M9.500 3.500L5 8l4.500 4.500',
  minimize: 'M3 8h10',
  maximize: 'M3.500 3.500h9v9h-9z',
  restore: 'M5.500 5.500h7v7h-7zM3.500 10.500v-7h7',
  game: 'M5 5h6a3 3 0 0 1 3 3v1a2.300 2.300 0 0 1-4.100 1.400L9.200 9.800H6.800l-.700.600A2.300 2.300 0 0 1 2 9V8a3 3 0 0 1 3-3zM5 6.700v2.200M3.900 7.800h2.200M10.300 7.400h.01M11.700 8.600h.01',
  music: 'M6 12.500V3.800l7-1.300v8.700M6 6.200l7-1.300M4.500 14a1.800 1.800 0 1 0 0-3.600 1.800 1.800 0 0 0 0 3.600zM11.500 12.700a1.800 1.800 0 1 0 0-3.600 1.800 1.800 0 0 0 0 3.600z',
  play: 'M5 3.500l8 4.500-8 4.500z',
  pause: 'M5.500 3.500v9M10.500 3.500v9',
  skipBack: 'M3.500 4v8M12.500 4L6.500 8l6 4z',
  skipForward: 'M12.500 4v8M3.500 4l6 4-6 4z',
  volume: 'M3 6.500h2.500L9 3.500v9l-3.500-3H3zM11.200 5.800a3.200 3.200 0 0 1 0 4.400M12.800 4a5.500 5.500 0 0 1 0 8',
  volumeOff: 'M3 6.500h2.500L9 3.500v9l-3.500-3H3zM11.500 6.500l3 3M14.500 6.500l-3 3',
  repeat: 'M3.500 6.500V5a1.500 1.500 0 0 1 1.500-1.500h7.500M10.500 1.800L12.500 3.500l-2 1.700M12.500 9.500V11a1.500 1.500 0 0 1-1.500 1.500H3.500M5.500 14.200L3.500 12.500l2-1.700',
  upload: 'M8 10.500V3M4.800 6.200L8 3l3.200 3.200M3 13.500h10',
  sparkle: 'M7 2.500l1.300 3.200 3.200 1.300-3.200 1.300L7 11.500 5.700 8.300 2.500 7l3.200-1.300zM12 10v4M10 12h4',
  layers: 'M8 2.500l5.500 3L8 8.500l-5.500-3zM2.500 8L8 11l5.500-3M2.500 10.500L8 13.500l5.500-3',
  shield: 'M8 1.800l5 1.900V8c0 3-2.200 5-5 6.200C5.200 13 3 11 3 8V3.700zM5.800 8l1.600 1.600 2.900-3',
  board: 'M2.500 2.500h3v8h-3zM6.500 2.500h3v5h-3zM10.500 2.500h3v11h-3z',
  phone: 'M5 1.500h6v13H5zM7.300 12.300h1.400',
  wifiOff: 'M8 12.500h.01M5.800 10.300a3.100 3.100 0 0 1 4.400 0M3.600 8.100a6.200 6.200 0 0 1 8.800 0M1.500 5.900a9.200 9.200 0 0 1 13 0M2.500 2.500l11 11',
  globe: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM2 8h12M8 2c1.700 1.700 2.500 3.700 2.500 6S9.700 12.300 8 14M8 2C6.300 3.700 5.500 5.700 5.500 8S6.300 12.300 8 14',
  key: 'M5 13.500a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM7.200 8.300L13 2.500M11 4.500l1.500 1.500M9.500 6l1.200 1.200',
  browser: 'M2 3h12v10H2zM2 5.800h12M4 4.400h.01M5.600 4.400h.01',
  arrowRight: 'M3 8h10M9 4l4 4-4 4',
  star: 'M8 1.800l1.900 3.900 4.300.6-3.100 3 .7 4.300L8 11.600l-3.800 2 .7-4.300-3.100-3 4.300-.6z',
  sliders: 'M2.500 4.500h11M2.500 8h11M2.500 11.500h11M5.500 3v3M10.500 6.500v3M6.800 10v3',
  bolt: 'M8.800 1.800L3.500 9h4.200l-.500 5.200L12.500 7H8.300z',
  credit: 'M2 4h12v8H2zM2 6.800h12M4.500 9.600h3',
  gift: 'M2.500 6.500h11v2h-11zM3.500 8.500h9v5h-9zM8 6.500v7M8 6.500H5.800a1.500 1.500 0 1 1 1.400-2L8 6.500zM8 6.500h2.200a1.500 1.500 0 1 0-1.400-2L8 6.500z',
  lock: 'M4 7.500h8v6H4zM5.500 7.500V5.300a2.500 2.500 0 0 1 5 0v2.200M8 10v1.500',
  cloud: 'M4.600 12.500h6.700a2.800 2.800 0 0 0 .300-5.600 3.900 3.900 0 0 0-7.500.700 2.500 2.500 0 0 0 .500 4.900z',
  stop: 'M4.500 4.500h7v7h-7z',
  // Mission Control: an editor window, its side bar, and code brackets in it.
  mission: 'M2 3.500a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1zM5.500 2.500v11M9 6.800L7.800 8 9 9.200M11 6.800L12.200 8 11 9.200',
  split: 'M2.500 3h11v10h-11zM8 3v10',
  // Entertainment: a screen with a play button in it, on a stand.
  entertainment: 'M2.500 4a1.300 1.300 0 0 1 1.300-1.300h8.400A1.300 1.300 0 0 1 13.500 4v6a1.300 1.300 0 0 1-1.300 1.300H3.800A1.300 1.300 0 0 1 2.500 10zM6.800 5.400v3.200L9.500 7zM5.500 13.800h5',
  // Social: two people, one in front.
  social: 'M6 7.500a2.300 2.300 0 1 0 0-4.600 2.300 2.300 0 0 0 0 4.600zM1.800 13.500c.400-2.400 2-3.700 4.200-3.700s3.800 1.300 4.200 3.700M10.600 7.300a2 2 0 1 0-.500-3.900M11.700 9.900c1.400.400 2.300 1.600 2.600 3.400',
  trash: 'M2.800 4.300h10.400M6.300 4.300V2.800h3.400v1.500M4.200 4.300l.6 8.900h6.400l.6-8.900M6.700 6.800v4M9.300 6.800v4',
};

/** Marks drawn filled, in their own boxes: Epsilon's notched square and Discord's logo. */
const MARKS: Record<string, [string, string]> = {
  epsilon: ['-3 -3 42 42', 'M10 0h14v12h12v14a10 10 0 0 1-10 10H10A10 10 0 0 1 0 26V10A10 10 0 0 1 10 0z'],
  discord: ['0 0 24 24', 'M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z'],
};

export function Icon({ name, size = 16 }: { name: keyof typeof PATHS | string; size?: number }) {
  const mark = MARKS[name];
  if (mark) return <svg className="icon" width={size} height={size} viewBox={mark[0]} fill="currentColor" aria-hidden><path d={mark[1]} /></svg>;
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.400" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={PATHS[name]} />
    </svg>
  );
}

export function Star({ on }: { on: boolean }) {
  return (
    <svg className="icon" width={14} height={14} viewBox="0 0 16 16" fill={on ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.200" strokeLinejoin="round" aria-hidden>
      <path d="M8 1.800l1.900 3.900 4.300.6-3.100 3 .7 4.300L8 11.600l-3.800 2 .7-4.300-3.100-3 4.300-.6z" />
    </svg>
  );
}

export function Spinner({ size = 12 }: { size?: number }) {
  const { t } = useTranslation();
  return <span className="spinner" style={{ width: size, height: size }} aria-label={t('widgets.working')} />;
}

export function IconButton({ icon, tip, onClick, size = 30, active, disabled, className = '' }: { icon: string; tip: string; onClick?: (e: React.MouseEvent) => void; size?: number; active?: boolean; disabled?: boolean; className?: string }) {
  return (
    <button type="button" className={`icon-button ${active ? 'active' : ''} ${className}`} style={{ width: size, height: size }} title={tip} aria-label={tip} disabled={disabled} onClick={onClick}>
      <Icon name={icon} />
    </button>
  );
}

export function Link({ href, children, className = '' }: { href: string; children: ReactNode; className?: string }) {
  return (
    <a className={`link ${className}`} href={href} onClick={(e) => { e.preventDefault(); openExternal(href); }}>
      {children}
    </a>
  );
}

export function Toggle({ on, onChange, label }: { on: boolean; onChange: (on: boolean) => void; label: string }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} className={`toggle ${on ? 'on' : ''}`} onClick={() => onChange(!on)}><span /></button>;
}
export const Switch = Toggle;

export function SectionLabel({ children }: { children: ReactNode }) {
  return <div className="section-label">{children}</div>;
}

// ---------- menus ----------

type OpenPopover = { anchor: () => HTMLSpanElement | null; panel: () => HTMLDivElement | null };
const openPopovers: OpenPopover[] = [];

/** A chip or button that opens a floating panel. Esc or a click outside closes it. */
export function Popover({ trigger, children, align = 'start', side = 'auto', className = '', anchorClassName = '', onOpen, width }: {
  trigger: (open: boolean, toggle: () => void) => ReactNode;
  children: (close: () => void) => ReactNode;
  align?: 'start' | 'end';
  side?: 'auto' | 'top';
  className?: string;
  anchorClassName?: string;
  onOpen?: () => void;
  /** Pixels, or 'anchor' to be as wide as the trigger. */
  width?: number | 'anchor';
}) {
  const [open, setOpen] = useState(false);
  // Closing plays a short exit before the panel goes; reopening in the meantime takes it back.
  const [closing, setClosing] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [style, setStyle] = useState<CSSProperties>({ visibility: 'hidden' });
  const [above, setAbove] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const close = () => {
    if (closeTimer.current) return;
    setClosing(true);
    closeTimer.current = setTimeout(() => {
      closeTimer.current = undefined;
      setClosing(false);
      setOpen(false);
      setStyle({ visibility: 'hidden' });
    }, 110);
  };
  useEffect(() => () => clearTimeout(closeTimer.current), []);
  const toggle = () => {
    if (open && !closing) {
      close();
    } else {
      clearTimeout(closeTimer.current);
      closeTimer.current = undefined;
      setClosing(false);
      if (!open) onOpen?.();
      setOpen(true);
    }
  };
  useLayoutEffect(() => {
    if (!open || !anchor.current || !panel.current) return;
    const a = anchor.current.getBoundingClientRect();
    const p = panel.current.getBoundingClientRect();
    const roomAbove = a.top - 14;
    const roomBelow = window.innerHeight - a.bottom - 14;
    // Opens on the asked side when it fits there, else on the side with more room.
    const above = side === 'top' ? p.height <= roomAbove || roomAbove >= roomBelow : p.height > roomBelow && roomAbove > roomBelow;
    const room = Math.max(0, Math.floor(above ? roomAbove : roomBelow));
    const left = align === 'end' ? a.right - p.width : a.left;
    // Above the anchor it's held by its bottom edge, so it grows upward when what's in it gets longer.
    setAbove(above);
    // --room is how much height there is on that side; the model menu shrinks to it.
    const next: CSSProperties & { '--room': string } = {
      '--room': `${room}px`,
      transformOrigin: `${above ? 'bottom' : 'top'} ${align === 'end' ? 'right' : 'left'}`,
      position: 'fixed',
      left: Math.max(8, Math.min(left, window.innerWidth - p.width - 8)),
      ...(above ? { bottom: window.innerHeight - a.top + 6, maxHeight: room } : { top: a.bottom + 6, maxHeight: room }),
      width: width === 'anchor' ? a.width : width,
    };
    setStyle(next);
  }, [open, align, side, width]);
  useEffect(() => {
    if (!open) return;
    const entry: OpenPopover = { anchor: () => anchor.current, panel: () => panel.current };
    openPopovers.push(entry);
    const down = (e: MouseEvent) => {
      const t = e.target as Node;
      const at = openPopovers.indexOf(entry);
      const inside = openPopovers.slice(at >= 0 ? at : 0).some((o) => o.panel()?.contains(t) || o.anchor()?.contains(t)) || !!(t as Element).closest?.('[data-popover-part]');
      if (!inside) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && openPopovers[openPopovers.length - 1] === entry) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        close();
      }
    };
    document.addEventListener('mousedown', down);
    window.addEventListener('keydown', key, true);
    return () => {
      const at = openPopovers.indexOf(entry);
      if (at >= 0) openPopovers.splice(at, 1);
      document.removeEventListener('mousedown', down);
      window.removeEventListener('keydown', key, true);
    };
  }, [open]);
  return (
    <>
      <span ref={anchor} className={`popover-anchor ${anchorClassName}`}>{trigger(open, toggle)}</span>
      {open && createPortal(
        <div ref={panel} className={`popover ${above ? 'above' : ''} ${closing ? 'closing' : ''} ${className}`} style={{ width: width === 'anchor' ? anchor.current?.offsetWidth : width, ...style }}>{children(close)}</div>,
        document.body,
      )}
    </>
  );
}

export function MenuItem({ selected, onClick, icon, disabled, children }: { selected?: boolean; onClick?: () => void; icon?: string; disabled?: boolean; children: ReactNode }) {
  return (
    <button type="button" className={`menu-item ${selected ? 'selected' : ''}`} disabled={disabled} onClick={onClick}>
      {icon && <Icon name={icon} />}
      <span className="grow ellipsis">{children}</span>
      {selected && <Icon name="check" size={14} />}
    </button>
  );
}

// ---------- select ----------

type SelectOption = { value: string; label: string; disabled?: boolean; group?: string };
/** What onChange gets: shaped like a change event, so handlers written for a native <select> work as they are. */
export type SelectChange = { target: { value: string }; currentTarget: { value: string } };

function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return '';
}

/** Reads the <option> and <optgroup> children, through fragments and maps, the way a native <select> would. */
function readOptions(children: ReactNode, group?: string, out: SelectOption[] = []): SelectOption[] {
  Children.forEach(children, (c) => {
    if (!isValidElement<{ children?: ReactNode; value?: string | number; label?: string; disabled?: boolean }>(c)) return;
    if (c.type === Fragment) readOptions(c.props.children, group, out);
    else if (c.type === 'optgroup') readOptions(c.props.children, c.props.label, out);
    else if (c.type === 'option') {
      const label = textOf(c.props.children);
      out.push({ value: String(c.props.value ?? label), label, disabled: c.props.disabled, group });
    }
  });
  return out;
}

/**
 * Scout's own dropdown, in place of the browser's native list. Takes <option> and <optgroup> children and
 * the same value / onChange / disabled props as a <select>, so swapping one for the other changes nothing else.
 */
export function Select({ value, onChange, disabled, className = '', children, title, 'aria-label': ariaLabel, ...rest }: {
  value: string | number | null | undefined;
  onChange: (e: SelectChange) => void;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
  title?: string;
  'aria-label'?: string;
  [k: `data-${string}`]: string | undefined;
}) {
  const options = readOptions(children);
  const current = String(value ?? '');
  const at = options.findIndex((o) => o.value === current);
  const shown = options[at];
  const [hi, setHi] = useState(at);
  const list = useRef<HTMLDivElement>(null);
  const typed = useRef({ text: '', at: 0 });
  const grow = /(^|\s)grow(\s|$)/.test(className);
  const pick = (o: SelectOption | undefined, close: () => void) => {
    if (!o || o.disabled) return;
    close();
    if (o.value !== current) onChange({ target: { value: o.value }, currentTarget: { value: o.value } });
  };
  const step = (from: number, by: number) => {
    for (let i = from + by; i >= 0 && i < options.length; i += by) if (!options[i].disabled) return i;
    return from;
  };
  // Keeps the highlighted row in view as the arrows move it.
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-i="${hi}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [hi]);
  const keys = (e: React.KeyboardEvent, open: boolean, toggle: () => void, close: () => void) => {
    const k = e.key;
    if (!open) {
      if (k === 'ArrowDown' || k === 'ArrowUp' || k === 'Enter' || k === ' ') { e.preventDefault(); setHi(at); toggle(); }
      return;
    }
    if (k === 'ArrowDown') { e.preventDefault(); setHi((h) => step(h, 1)); }
    else if (k === 'ArrowUp') { e.preventDefault(); setHi((h) => step(h < 0 ? options.length : h, -1)); }
    else if (k === 'Home') { e.preventDefault(); setHi(step(-1, 1)); }
    else if (k === 'End') { e.preventDefault(); setHi(step(options.length, -1)); }
    else if (k === 'Enter' || k === ' ') { e.preventDefault(); e.stopPropagation(); pick(options[hi], close); }
    else if (k === 'Tab') close();
    else if (k.length === 1 && /\S/.test(k)) {
      // Typing jumps to the first row that starts with what was typed in the last moment.
      const now = Date.now();
      typed.current = { text: (now - typed.current.at < 700 ? typed.current.text : '') + k.toLowerCase(), at: now };
      const found = options.findIndex((o) => !o.disabled && o.label.toLowerCase().startsWith(typed.current.text));
      if (found >= 0) setHi(found);
    }
  };
  return (
    <Popover
      width="anchor"
      className="select-menu"
      anchorClassName={`select-anchor ${grow ? 'grow' : ''}`}
      onOpen={() => setHi(at)}
      trigger={(open, toggle) => (
        <button
          type="button"
          className={`${className} select-trigger ${open ? 'open' : ''}`}
          disabled={disabled}
          title={title}
          aria-label={ariaLabel}
          aria-haspopup="listbox"
          aria-expanded={open}
          onClick={toggle}
          onKeyDown={(e) => keys(e, open, toggle, () => open && toggle())}
          {...rest}
        >
          {/* Every label sits in one cell, so the button is as wide as the longest, like a native select. */}
          <span className="select-value">
            {options.map((o, i) => <span key={i} className={i === at ? '' : 'select-sizer'} aria-hidden={i !== at}>{o.label}</span>)}
            {!shown && <span className="dim">{' '}</span>}
          </span>
          <Icon name="chevronDown" size={13} />
        </button>
      )}
    >
      {(close) => (
        <div ref={list} className="select-list" role="listbox" onMouseLeave={() => setHi(-1)}>
          {options.map((o, i) => (
            <Fragment key={i}>
              {o.group !== undefined && o.group !== options[i - 1]?.group && <div className="select-group tiny">{o.group}</div>}
              <button
                type="button"
                role="option"
                data-i={i}
                aria-selected={i === at}
                disabled={o.disabled}
                tabIndex={-1}
                className={`select-option ${i === at ? 'selected' : ''} ${i === hi ? 'hi' : ''}`}
                onMouseEnter={() => setHi(i)}
                onClick={() => pick(o, close)}
              >
                <span className="grow ellipsis">{o.label}</span>
                {i === at && <Icon name="check" size={13} />}
              </button>
            </Fragment>
          ))}
        </div>
      )}
    </Popover>
  );
}

export function Modal({ onClose, children, className = '' }: { onClose: () => void; children: ReactNode; className?: string }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${className}`} role="dialog" aria-modal>{children}</div>
    </div>
  );
}

// ---------- what tools show ----------

export function DiffBody({ lines }: { lines: DiffLines }) {
  const { t } = useTranslation();
  return (
    <div className="diff-body">
      {lines.rows.map((l, i) =>
        l === null ? (
          <div key={i} className="diff-gap">⋯</div>
        ) : (
          <div key={i} className={`diff-line ${l.kind}`}>
            <span className="diff-no">{l.no ?? ''}</span>
            <span className="diff-text">{l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '} {l.text}</span>
          </div>
        ),
      )}
      {lines.more > 0 && <div className="diff-gap">… {t('widgets.more_lines', { n: lines.more })}</div>}
    </div>
  );
}

export function TodoList({ todos }: { todos: Todo[] }) {
  return (
    <ul className="todos">
      {todos.map((t, i) => (
        <li key={i} className={t.status}>
          <span className="todo-mark">{t.status === 'completed' ? <Icon name="check" size={13} /> : t.status === 'in_progress' ? <Spinner size={10} /> : <span className="todo-dot" />}</span>
          <span>{t.content}</span>
        </li>
      ))}
    </ul>
  );
}

function userFacingText(text: string): string {
  if (text.startsWith('The user denied this')) {
    const fb = text.includes(' They said: ') ? text.split(' They said: ')[1] : '';
    const noun = text.includes('bash call') || text.includes('command') ? t('widgets.noun_command') : text.includes('edit') || text.includes('write_file') ? t('widgets.noun_edit') : t('widgets.noun_call');
    return fb ? t('widgets.denied_feedback', { noun, fb }) : t('widgets.denied', { noun });
  }
  return text;
}

export function ShowDisplay({ d }: { d: Display }) {
  const { t } = useTranslation();
  switch (d.type) {
    case 'text':
      return <pre className="tool-text">{userFacingText(d.text)}</pre>;
    case 'todos':
      return <TodoList todos={d.todos} />;
    case 'diffs':
      return <div className="stack">{d.diffs.map((x, i) => <ShowDisplay key={i} d={x} />)}</div>;
    case 'agent':
      return <pre className="tool-text">{d.answer}</pre>;
    case 'diff':
      return (
        <div className="diff">
          <div className="diff-head">
            <span className="mono strong ellipsis">{d.path}</span>
            {d.created && <span className="small dim">{t('widgets.new_file')}</span>}
            <span className="grow" />
            <span className="mono green">+{d.add}</span>
            <span className="mono red">-{d.del}</span>
          </div>
          <DiffBody lines={d.lines} />
        </div>
      );
  }
}

export function CopyButton({ text, label, className = '' }: { text: string; label?: string; className?: string }) {
  const { t } = useTranslation();
  const [done, setDone] = useState(false);
  return (
    <button type="button" className={`button ${className}`} onClick={() => {
      navigator.clipboard.writeText(text);
      setDone(true);
      setTimeout(() => setDone(false), 1200);
    }}>{done ? t('widgets.copied') : (label ?? t('widgets.copy'))}</button>
  );
}

export function CopyIconButton({ text, tip, size = 26, className = '' }: { text: string; tip?: string; size?: number; className?: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <IconButton
      icon={copied ? 'check' : 'copy'}
      tip={copied ? t('widgets.copied') : (tip ?? t('widgets.copy'))}
      size={size}
      className={`${className} ${copied ? 'copied' : ''}`}
      onClick={(e) => {
        e.stopPropagation();
        navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    />
  );
}

export function CodeBlock({ code }: { code: string }) {
  return (
    <div className="code-block">
      <CopyButton text={code} className="code-copy" />
      <pre><code>{code}</code></pre>
    </div>
  );
}

/** An attached image in a prompt box: a small square of it, with a button to take it off. */
export function ImageTile({ src, name, removeLabel, onRemove }: { src: string; name: string; removeLabel: string; onRemove: () => void }) {
  return (
    <span className="image-tile" title={name}>
      <img src={src} alt={name} draggable={false} />
      <button type="button" aria-label={removeLabel} onClick={onRemove}><Icon name="close" size={10} /></button>
    </span>
  );
}

/** A small preview of a picked or pasted image File (a data URL: the CSP has no blob:), or null when it isn't one. */
export function useImageUrl(file: File): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    setUrl(null);
    if (!file.type.startsWith('image/')) return;
    let stale = false;
    createImageBitmap(file).then((bmp) => {
      const scale = Math.min(1, 160 / Math.max(bmp.width, bmp.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bmp.width * scale));
      canvas.height = Math.max(1, Math.round(bmp.height * scale));
      canvas.getContext('2d')?.drawImage(bmp, 0, 0, canvas.width, canvas.height);
      bmp.close();
      if (!stale) setUrl(canvas.toDataURL('image/png'));
    }, () => {});
    return () => { stale = true; };
  }, [file]);
  return url;
}
