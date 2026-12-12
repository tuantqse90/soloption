import { type ReactNode, useId, useState } from "react";

import { useAppState } from "../store/react";

type IconProps = { size?: number; stroke?: number };

function Icon({ size = 22, stroke = 1.6, children }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flex: "none", display: "block" }}
    >
      {children}
    </svg>
  );
}

/**
 * The SOLOPTION mark: a hexagon cut in two at the strike. Above it Higher, in
 * green; below it Lower, in red; a chevron for each way a price can go. With
 * `tile` the hexagon is filled, for a place whose background is not ours.
 */
export const Logo = ({ size = 28, tile = false }: { size?: number; tile?: boolean }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    strokeWidth="2.600"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    style={{ flex: "none", display: "block" }}
  >
    {tile ? <path d="M16 2.400 27.800 9.200v13.600L16 29.600 4.200 22.800V9.200z" fill="#1A1F2E" /> : null}
    <path d="M4.200 14.600V9.200L16 2.400l11.800 6.800v5.400" stroke="#3BD16F" />
    <path d="M4.200 17.400v5.400L16 29.600l11.800-6.800v-5.400" stroke="#FF6B5B" />
    <path d="M10.800 13.800 16 9l5.200 4.800M10.800 18.200 16 23l5.200-4.800" stroke="#FFFFFF" />
  </svg>
);

/** The name next to the mark. */
export const Wordmark = () => (
  <span className="wordmark">
    <b>SOL</b>OPTION
  </span>
);

export const IconChart = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4 19h16M7 15V9M12 15V5M17 15v-4" />
  </Icon>
);
export const IconHistory = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4 12a8 8 0 1 0 2.6-5.9M4 5v4h4M12 8v4l3 2" />
  </Icon>
);
export const IconVault = (p: IconProps) => (
  <Icon {...p}>
    <rect x="4" y="5" width="16" height="14" rx="2" />
    <circle cx="12" cy="12" r="3" />
    <path d="M12 9V7.5M12 16.5V15M7 19v1.5M17 19v1.5" />
  </Icon>
);
export const IconWallet = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4 8a2 2 0 0 1 2-2h11v3M4 8v9a2 2 0 0 0 2 2h13a1 1 0 0 0 1-1V10a1 1 0 0 0-1-1H6a2 2 0 0 1-2-1z" />
    <path d="M16 14h.5" />
  </Icon>
);
export const IconUser = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="12" cy="9" r="3.5" />
    <path d="M5.5 19.5c1-3.2 3.4-4.8 6.5-4.8s5.500 1.600 6.500 4.800" />
  </Icon>
);
export const IconPortfolio = (p: IconProps) => (
  <Icon {...p}>
    <rect x="4" y="8" width="16" height="11" rx="2" />
    <path d="M9 8V6.500a1.500 1.500 0 0 1 1.500-1.500h3A1.500 1.500 0 0 1 15 6.500V8M4 13h16" />
  </Icon>
);
export const IconUp = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4 16l5-5 4 3 7-7M15 7h5v5" />
  </Icon>
);
export const IconDown = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4 8l5 5 4-3 7 7M15 17h5v-5" />
  </Icon>
);
export const IconArrowUp = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12 19V5M6 11l6-6 6 6" />
  </Icon>
);
export const IconArrowDown = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12 5v14M6 13l6 6 6-6" />
  </Icon>
);
export const IconPlus = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12 6v12M6 12h12" />
  </Icon>
);
export const IconMinus = (p: IconProps) => (
  <Icon {...p}>
    <path d="M6 12h12" />
  </Icon>
);
export const IconClose = (p: IconProps) => (
  <Icon {...p}>
    <path d="M6 6l12 12M18 6L6 18" />
  </Icon>
);
export const IconBolt = (p: IconProps) => (
  <Icon {...p}>
    <path d="M13 3L5 13.500h6L10 21l8-10.500h-6L13 3z" />
  </Icon>
);
export const IconClock = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="12" cy="13" r="7" />
    <path d="M12 9.500V13l2.500 1.500M10 3h4" />
  </Icon>
);
export const IconCheck = (p: IconProps) => (
  <Icon {...p}>
    <path d="M5 12.500l4.500 4.500L19 7.500" />
  </Icon>
);
export const IconCopy = (p: IconProps) => (
  <Icon {...p}>
    <rect x="8" y="8" width="11" height="11" rx="2" />
    <path d="M5 15V6a1 1 0 0 1 1-1h9" />
  </Icon>
);
export const IconMenu = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4 7h16M4 12h16M4 17h16" />
  </Icon>
);
export const IconChevron = (p: IconProps) => (
  <Icon {...p}>
    <path d="M7 10l5 5 5-5" />
  </Icon>
);
export const IconCoins = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="12" cy="12" r="8" />
    <path d="M14.500 9.500c-.500-.800-1.400-1.200-2.500-1.200-1.500 0-2.500.700-2.500 1.800 0 2.600 5.200 1.200 5.200 3.900 0 1.100-1.100 1.800-2.700 1.800-1.200 0-2.200-.500-2.700-1.300M12 6.800v1.500M12 15.800v1.400" />
  </Icon>
);
export const IconLine = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4 15l4-4 3 3 4-6 5 5" />
  </Icon>
);
/** Back to now: an arrow up against a bar. */
export const IconToEnd = (p: IconProps) => (
  <Icon {...p}>
    <path d="M5 12h10M11 7l5 5-5 5M19 6v12" />
  </Icon>
);
/** Indicators: a line weaving through a baseline. */
export const IconIndicators = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3 12h18" strokeDasharray="2 3" />
    <path d="M3 15c3 0 3-8 6-8s3 10 6 10 3-7 6-7" />
  </Icon>
);
/** Drawing tools: a pencil. */
export const IconPencil = (p: IconProps) => (
  <Icon {...p}>
    <path d="M5 19l1-4L16 5l3 3L9 18l-4 1zM14 7l3 3" />
  </Icon>
);
/** A trend line between two points. */
export const IconTrend = (p: IconProps) => (
  <Icon {...p}>
    <path d="M6.5 16.5l11-9" />
    <circle cx="5" cy="18" r="2" />
    <circle cx="19" cy="6" r="2" />
  </Icon>
);
/** A price level: a line straight across. */
export const IconLevel = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3 12h4M10 12h4M17 12h4" />
    <circle cx="12" cy="12" r="2" />
  </Icon>
);
export const IconTrash = (p: IconProps) => (
  <Icon {...p}>
    <path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12M10 11v5M14 11v5" />
  </Icon>
);
export const IconCandles = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8 4v3M8 15v5M16 4v6M16 17v3" />
    <rect x="6" y="7" width="4" height="8" rx="1" />
    <rect x="14" y="10" width="4" height="7" rx="1" />
  </Icon>
);
export const IconShield = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12 3.500l7 2.500v5.500c0 4.300-2.900 7.700-7 9-4.100-1.300-7-4.700-7-9V6l7-2.500z" />
  </Icon>
);
export const IconExternal = (p: IconProps) => (
  <Icon {...p}>
    <path d="M14 5h5v5M19 5l-8 8M17 13.500V18a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h4.500" />
  </Icon>
);
export const IconDrop = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12 3.500s6 6.300 6 10.500a6 6 0 0 1-12 0c0-4.200 6-10.500 6-10.500z" />
  </Icon>
);

export const IconTrophy = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8 4h8v5a4 4 0 0 1-8 0V4zM8 6H5v1.500A3 3 0 0 0 8 10.500M16 6h3v1.500a3 3 0 0 1-3 3M12 13v3.500M8.500 20h7M9.500 20c0-2 1-3.500 2.500-3.500s2.500 1.500 2.500 3.500" />
  </Icon>
);

export const Spinner = ({ size = 14 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" className="spin" aria-hidden="true" style={{ flex: "none", display: "block" }}>
    <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeOpacity="0.3" strokeWidth="3" />
    <path d="M12 3a9 9 0 0 1 9 9" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
  </svg>
);

// The marks of the majors, from the cryptocurrency-icons set (CC0 1.0), kept
// here as path data. The test USDC is this project's own token and gets a badge
// drawn here. Every other market shows the logo the service sends with it
// (CoinGecko's), and a lettered badge until that loads or when there is none.
const BTC_PATH =
  "M23.189 14.02c.314-2.096-1.283-3.223-3.465-3.975l.708-2.84-1.728-.43-.69 2.765c-.454-.114-.92-.22-1.385-.326l.695-2.783L15.596 6l-.708 2.839c-.376-.086-.746-.17-1.104-.26l.002-.009-2.384-.595-.46 1.846s1.283.294 1.256.312c.7.175.826.638.805 1.006l-.806 3.235c.048.012.11.03.18.057l-.183-.045-1.13 4.532c-.086.212-.303.531-.793.41.018.025-1.256-.313-1.256-.313l-.858 1.978 2.25.561c.418.105.828.215 1.231.318l-.715 2.872 1.727.43.708-2.84c.472.127.93.245 1.378.357l-.706 2.828 1.728.43.715-2.866c2.948.558 5.164.333 6.097-2.333.752-2.146-.037-3.385-1.588-4.192 1.13-.26 1.98-1.003 2.207-2.538zm-3.95 5.538c-.533 2.147-4.148.986-5.32.695l.95-3.805c1.172.293 4.929.872 4.37 3.11zm.535-5.569c-.487 1.953-3.495.96-4.47.717l.86-3.45c.975.243 4.118.696 3.61 2.733z";
const SOL_PATH =
  "M9.925 19.687a.59.59 0 01.415-.17h14.366a.29.29 0 01.207.497l-2.838 2.815a.59.59 0 01-.415.171H7.294a.291.291 0 01-.207-.498l2.838-2.815zm0-10.517A.59.59 0 0110.34 9h14.366c.261 0 .392.314.207.498l-2.838 2.815a.59.59 0 01-.415.17H7.294a.291.291 0 01-.207-.497L9.925 9.17zm12.15 5.225a.59.59 0 00-.415-.17H7.294a.291.291 0 00-.207.498l2.838 2.815c.11.109.26.17.415.17h14.366a.291.291 0 00.207-.498l-2.838-2.815z";

function CoinArt({ symbol, gradient }: { symbol: string; gradient: string }): ReactNode {
  switch (symbol) {
    case "BTC":
      return (
        <>
          <circle cx="16" cy="16" r="16" fill="#F7931A" />
          <path fill="#FFF" d={BTC_PATH} />
        </>
      );
    case "ETH":
      return (
        <>
          <circle cx="16" cy="16" r="16" fill="#627EEA" />
          <g fill="#FFF">
            <path fillOpacity=".602" d="M16.498 4v8.87l7.497 3.35z" />
            <path d="M16.498 4L9 16.22l7.498-3.35z" />
            <path fillOpacity=".602" d="M16.498 21.968v6.027L24 17.616z" />
            <path d="M16.498 27.995v-6.028L9 17.616z" />
            <path fillOpacity=".2" d="M16.498 20.573l7.497-4.353-7.497-3.348z" />
            <path fillOpacity=".602" d="M9 16.22l7.498 4.353v-7.701z" />
          </g>
        </>
      );
    case "SOL":
      return (
        <>
          <defs>
            <linearGradient id={gradient} x1="26" y1="7" x2="6" y2="25" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="#14F195" />
              <stop offset="1" stopColor="#9945FF" />
            </linearGradient>
          </defs>
          <circle cx="16" cy="16" r="16" fill="#0B0F1A" />
          <path fill={`url(#${gradient})`} d={SOL_PATH} />
        </>
      );
    case "TUSD":
      return (
        <>
          <circle cx="16" cy="16" r="16" fill="#1F8A5B" />
          <circle cx="16" cy="16" r="12.200" fill="none" stroke="#57C792" strokeWidth="1.600" />
          <path
            d="M19.600 12.400c-.600-1.100-1.900-1.800-3.600-1.800-2.200 0-3.700 1.100-3.700 2.700 0 3.600 7.500 1.700 7.500 5.400 0 1.600-1.500 2.700-3.800 2.700-1.900 0-3.300-.800-3.900-2M16 8.600v14.800"
            fill="none"
            stroke="#FFF"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </>
      );
    default: {
      // A colour of its own for each symbol, the same every time.
      let sum = 0;
      for (let i = 0; i < symbol.length; i++) sum = (sum * 31 + symbol.charCodeAt(i)) % 360;
      const letters = symbol.replace(/[^A-Za-z0-9]/g, "").slice(0, symbol.length > 3 ? 2 : 1);
      return (
        <>
          <circle cx="16" cy="16" r="16" fill={`hsl(${sum} 42% 36%)`} />
          <text x="16" y={letters.length > 1 ? 20.5 : 21.5} textAnchor="middle" fontSize={letters.length > 1 ? 12 : 15} fontWeight="700" fill="#FFF">
            {letters}
          </text>
        </>
      );
    }
  }
}

/** Logos that did not load: not asked for again, the drawn badge stands in. */
const brokenImages = new Set<string>();

/**
 * The logo of a market's coin ("BTC/USD" → Bitcoin), as a round badge. Drawn
 * here for the majors and USDC; for any other market the logo the service
 * sent with it, when there is one and it loads.
 */
export function Coin({ symbol, size = 24 }: { symbol: string; size?: number }) {
  const key = symbol.split("/")[0]?.toUpperCase() ?? "";
  const gradient = useId();
  const { config } = useAppState();
  const drawn = key === "BTC" || key === "ETH" || key === "SOL" || key === "TUSD";
  const image = drawn ? undefined : config?.feeds.find((f) => f.id === symbol)?.image;
  const [, retry] = useState(0);
  if (image && /^https:\/\//.test(image) && !brokenImages.has(image)) {
    return (
      <img
        aria-hidden="true"
        alt=""
        className="coin coin-img"
        src={image}
        width={size}
        height={size}
        loading="lazy"
        referrerPolicy="no-referrer"
        style={{ flex: "none", display: "block", width: size, height: size }}
        onError={() => {
          brokenImages.add(image);
          retry((n) => n + 1);
        }}
      />
    );
  }
  return (
    <svg
      aria-hidden="true"
      className="coin"
      width={size}
      height={size}
      viewBox="0 0 32 32"
      style={{ flex: "none", display: "block" }}
    >
      <CoinArt symbol={key} gradient={gradient} />
    </svg>
  );
}
