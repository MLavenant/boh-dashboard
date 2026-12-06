/**
 * Bottle Service table sets + time windows — mirrors FP&A Excel methodology.
 *
 * Casa Neos Beach Club (regular): VIP floor + cabanas + dock, 2:30–8:00 PM
 * Casa Neos Beach Club MM Rooftop (Aug 1 – Oct 4): rooftop VIP + bar M1–M12,
 *   same 2:30–8:00 PM window — from
 *   "Bottle Service - Beach Club Sales Moved to MM Rooftop.xlsx"
 *   After Sunday Oct 4 → regular Beach Club tables again.
 *
 * VIP display tiers (Flash columns) exclude BAR/Lounge/Booths/Seating/Cabana/Deck;
 * those still count in BS day totals via getBsTables().
 */
'use strict';

const CASA_NEOS_BEACH_TABLES = new Set([
  '34','51','52','31','41','32','33','35','36','42','43','46','48','49',
  '53','54','55','56','45','44','47','24','25','26','27','28','19','20',
  '21','22','23','C1','C2','C3','C4','C5','C6','C7','C8','C9','C10',
  'C1A','C2A','C3A','C4A','C5A','C6A','C7A','C8A','C9A','C10A',
  'D1','D2','D3','D4','D5','D6','D7',
]);

/* Rooftop inventory — Diamond/Prestige/Platinum/Gold + Bar M1–M12 (no M13–M15 / dock). */
const CASA_NEOS_ROOFTOP_TABLES = new Set([
  '61','63','81','83','73',           // Diamond
  '64','65','84','85','74',           // Prestige
  '66','68','76','75','88','86',      // Platinum
  '91','92','93','94',                // Gold
  'M1','M2','M3','M4','M5','M6','M7','M8','M9','M10','M11','M12',
]);

const BS_CONFIG = {
  casa_neos: {
    label: 'Casa Neos Beach Club',
    days: [6, 0], // Saturday, Sunday
    tables: CASA_NEOS_BEACH_TABLES,
    rooftopTables: CASA_NEOS_ROOFTOP_TABLES,
    /* Rooftop BS = pictured tier tables + M1–M12 only; exclude blank / No Table checks. */
    rooftopIncludeNoTable: false,
    startFrac: 0.604167, // 2:30 PM
    endFrac: 0.833333,   // 8:00 PM
    crossesMidnight: false,
  },
  mm_mila: {
    label: 'MILA Lounge',
    days: [3, 4, 5, 6],
    tables: new Set([
      '402','304','303','302','301','308','410','401','403','404','305','306',
      '307','408','408bis','407','405','409','406','1','2','3','4','5','6','7',
      '8','9','10','11','12','1A','2A','3A','4A','5A','6A','7A','8A','9A',
      '10A','11A','12A','S1','S2','S3','S4','S5','S6','S7','S8','S9','S10',
      'S11','S12','S13','S14','S15','S16','S17','S18','S19','S20','S21',
      'S22','S23','S24','S25','S26','S27','S28','S29','S30',
      /* MM Club tables, counted exactly like the Lounge tables. */
      '201','202','203','204','205','206','207','208','501','502','503','504',
    ]),
    startFrac: 0.979167,
    endFrac: 0.208333,
    crossesMidnight: true,
  },
  casa_neos_lounge: {
    label: 'Casa Neos Lounge',
    days: [4, 5, 6, 0],
    tables: new Set([
      '809','808','905','904','903','902','810','811','906','907','908','909','910',
      '911','912','901','807','806','805','804','803','L1','L2','L3','L4',
      'L5','L6','L7','L8','L9','L10','L11','L12','L1A','L2A','L3A','L4A',
      'L5A','L6A','L7A','L8A','L9A','L10A','L11A','L12A','44',
    ]),
    startFrac: 0.958333,
    endFrac: 0.208333,
    crossesMidnight: true,
    /* Excel Bottle Service tab only sums named floor-plan tables (no blank / No Table). */
    includeNoTable: false,
    sundayStartFrac: 0.75,
  },
};

/** VIP tier maps for Flash columns (BAR/Lounge still in BS totals via tables sets). */
const VIP_TIER_MAP_BEACH = {
  Diamond:   { tables: new Set(['34','51','52']), minPerTable: 4000 },
  Prestige:  { tables: new Set(['31','41']), minPerTable: 3500 },
  Platinum:  { tables: new Set(['32','33','35','36','42','43','45','46','47','48','49','53','54','55','56']), minPerTable: 2000 },
  Gold:      { tables: new Set(['24','25','26','27','28']), minPerTable: 1500 },
  Riverwalk: { tables: new Set(['19','20','21','22','23']), minPerTable: 1000 },
  Cabana:    { tables: new Set(['C1','C2','C3','C4','C5','C6','C7','C8','C9','C10','C1A','C2A','C3A','C4A','C5A','C6A','C7A','C8A','C9A','C10A']), minPerTable: 500 },
  Deck:      { tables: new Set(['D1','D2','D3','D4','D5','D6','D7']), minPerTable: 500 },
};

const VIP_TIER_MAP_ROOFTOP = {
  Diamond:  { tables: new Set(['61','63','81','83','73']), minPerTable: 3000 },
  Prestige: { tables: new Set(['64','65','84','85','74']), minPerTable: 2000 },
  Platinum: { tables: new Set(['66','68','76','75','88','86']), minPerTable: 1500 },
  Gold:     { tables: new Set(['91','92','93','94']), minPerTable: 1000 },
};

const VIP_TIER_MAP_MILA = {
  Diamond:  { tables: new Set(['305','306','307','408','408bis','407','405','409','406']), minPerTable: 2000 },
  Prestige: { tables: new Set(['403','404']), minPerTable: 3000 },
  Gold:     { tables: new Set(['402','304','303','302','301','308','410','401']), minPerTable: 1000 },
  Booths:   { tables: new Set(['1','2','3','4','5','6','7','8','9','10','11','12','1A','2A','3A','4A','5A','6A','7A','8A','9A','10A','11A','12A']), minPerTable: 500 },
  Seating:  { tables: new Set(['S1','S2','S3','S4','S5','S6','S7','S8','S9','S10','S11','S12','S13','S14','S15','S16','S17','S18','S19','S20','S21','S22','S23','S24','S25','S26','S27','S28','S29','S30']), minPerTable: 200 },
  /* MM Club: tables 201-208 and 501-504. Counted in BS and in Night DATA, kept out of the Flash VIP columns. */
  'MM Club': { tables: new Set(['201','202','203','204','205','206','207','208','501','502','503','504']), minPerTable: 0 },
};

const VIP_TIER_MAP_CN_LOUNGE = {
  Diamond:  { tables: new Set(['809','808','905','904','903','902']), minPerTable: 2000 },
  Platinum: { tables: new Set(['810','811','906','907','908','909','910','911','912','901','807']), minPerTable: 1500 },
  Gold:     { tables: new Set(['806','805','804','803']), minPerTable: 1000 },
  Lounge:   { tables: new Set(['L1','L2','L3','L4','L5','L6','L7','L8','L9','L10','L11','L12','L1A','L2A','L3A','L4A','L5A','L6A','L7A','L8A','L9A','L10A','L11A','L12A']), minPerTable: 500 },
};

/** Flash VIP columns only (exclusions match js/flash-forecast.js _vipExcludedTiers). */
const VIP_DISPLAY_TIERS = {
  casa_neos: ['Diamond', 'Prestige', 'Platinum', 'Gold', 'Riverwalk'],
  mm_mila: ['Diamond', 'Prestige', 'Gold'],
  casa_neos_lounge: ['Diamond', 'Platinum', 'Gold'],
};

/** Aug 1 – Oct 4 (inclusive): Beach Club bottle service uses MM Rooftop floor plan.
 *  From Oct 5 onward → regular Beach Club tables. */
function isCnbcSummerRoof(dateStr) {
  const parts = String(dateStr || '').split('-');
  if (parts.length < 3) return false;
  const m = +parts[1];
  const d = +parts[2];
  if (m === 8 || m === 9) return true;
  if (m === 10 && d <= 4) return true;
  return false;
}

/** CN Lounge Oct 1 floor — 15 tables from the live booking map. 811 and 908 are off the plan. */
const CNL_OCT_TABLES = new Set([
  '803','804','805','806','901','902','907',
  '807','903','906',
  '808','809','810',
  '904','905',
  /* Named Lounge / BAR tables remain in BS totals, but not VIP tier columns. */
  'L1','L2','L3','L4','L5','L6','L7','L8','L9','L10','L11','L12',
  'L1A','L2A','L3A','L4A','L5A','L6A','L7A','L8A','L9A','L10A','L11A','L12A',
]);

const VIP_TIER_MAP_CN_LOUNGE_OCT = {
  Diamond:  { tables: new Set(['803','804','805','806','901','902','907']), minPerTable: 3500 },
  Prestige: { tables: new Set(['807','903','906']), minPerTable: 3000 },
  Platinum: { tables: new Set(['808','809','810']), minPerTable: 2500 },
  Gold:     { tables: new Set(['904','905']), minPerTable: 1500 },
};

/** Oct 1, 2026 onward: new CN Lounge floor replaces the remodel. */
function isCnlOctFloor(dateStr) {
  return String(dateStr || '') >= '2026-10-01';
}

/* ---------------------------------------------------------------------------------------------
 * Art Basel week, Casa Neos Beach Club (Fri Dec 4 - Sun Dec 6, 2026): the "Casa Neos Parcel" floor plan.
 * 45 plan tables = the regular Beach Club tables on the plan + the new P tables (same plan as the 3D / Flash).
 * BS also counts the off-plan tables: C1-C15, C1A-C15A, D6, D7, 28, 47, 48, 49, 56 (tiers "Cabana" and "Other").
 * ------------------------------------------------------------------------------------------- */
const BASEL_BC_FIRST = '2026-12-04';
const BASEL_BC_LAST = '2026-12-06';

const VIP_TIER_MAP_BASEL = {
  ESSENTIAL: { tables: new Set(['24','25','26','27']), minPerTable: 14000 },
  PREMIER:   { tables: new Set(['33','34','46','51','52','53','54','55','P66','P67']), minPerTable: 20000 },
  GRAND:     { tables: new Set(['P61','P62']), minPerTable: 50000 },
  SELECT:    { tables: new Set(['P74','P75','P76','P77']), minPerTable: 13000 },
  SIGNATURE: { tables: new Set(['31','32','35','36','41','42','43','44','45','P63','P64','P65','P71','P72','P73']), minPerTable: 18000 },
  RESERVE:   { tables: new Set(['19','20','21','22','23']), minPerTable: 10000 },
  SLIP:      { tables: new Set(['D1','D2','D3','D4','D5']), minPerTable: 10000 },
  /* Off-plan but counted in BS (kept out of the 45-table VIP columns, like Cabana/Deck always were). */
  Cabana:    { tables: new Set(Array.from({ length: 15 }, (_, i) => 'C' + (i + 1)).concat(Array.from({ length: 15 }, (_, i) => 'C' + (i + 1) + 'A'))), minPerTable: 0 },
  Other:     { tables: new Set(['D6','D7','28','47','48','49','56','P68','P69','P70','P78','P79']), minPerTable: 0 },
};
const BASEL_PLAN_TIERS = ['ESSENTIAL','PREMIER','GRAND','SELECT','SIGNATURE','RESERVE','SLIP'];
const BASEL_BC_TABLES = new Set(
  Object.values(VIP_TIER_MAP_BASEL).reduce((a, t) => a.concat([...t.tables]), [])
);

function isBaselBeach(venueKey, dateStr) {
  return venueKey === 'casa_neos' && String(dateStr || '') >= BASEL_BC_FIRST && String(dateStr || '') <= BASEL_BC_LAST;
}

/**
 * Time window of one night. Normally the venue's own window. Basel week at the Beach Club:
 *   Fri Dec 4: party ran 3 PM, so 2:30 - 8:00 PM (as before).
 *   Sat Dec 5 + Sun Dec 6: party moved from 3 PM to 10 PM, so 10:00 PM - 5:00 AM.
 * exactTz = convert with real New York time (EST in December). The old code subtracts a fixed 4 hours (EDT).
 */
function getBsWindow(venueKey, dateStr) {
  const cfg = BS_CONFIG[venueKey];
  if (isBaselBeach(venueKey, dateStr)) {
    /* Fri Dec 4 and Sat Dec 5: Toast shows the party ran in the afternoon (checks opened ~3-8 PM), so the day window. */
    if (dateStr === BASEL_BC_FIRST || dateStr === '2026-12-05') {
      /* 2:00 - 8:00 PM (was 2:30): P63 opened at 2:00 PM and must count. */
      return { startFrac: 0.583333, endFrac: 0.833333, crossesMidnight: false, exactTz: true };
    }
    return { startFrac: 0.916667, endFrac: 0.208333, crossesMidnight: true, exactTz: true }; /* 10:00 PM - 5:00 AM */
  }
  if (!cfg) return null;
  return { startFrac: cfg.startFrac, endFrac: cfg.endFrac, crossesMidnight: !!cfg.crossesMidnight, exactTz: false };
}

/** Basel week: the new P tables (P61-P79) count for the whole business night, whatever time the check was opened. */
function isBaselAllNightTable(venueKey, dateStr, tableName) {
  return isBaselBeach(venueKey, dateStr) && /^P\d+$/i.test(String(tableName || ''));
}

function getBsTables(venueKey, dateStr) {
  const cfg = BS_CONFIG[venueKey];
  if (!cfg) return new Set();
  if (isBaselBeach(venueKey, dateStr)) return BASEL_BC_TABLES;
  if (venueKey === 'casa_neos' && isCnbcSummerRoof(dateStr) && cfg.rooftopTables) {
    return cfg.rooftopTables;
  }
  if (venueKey === 'casa_neos_lounge' && isCnlOctFloor(dateStr)) return CNL_OCT_TABLES;
  return cfg.tables;
}

function getVipTierMap(venueKey, dateStr) {
  if (isBaselBeach(venueKey, dateStr)) return VIP_TIER_MAP_BASEL;
  if (venueKey === 'casa_neos') {
    return isCnbcSummerRoof(dateStr) ? VIP_TIER_MAP_ROOFTOP : VIP_TIER_MAP_BEACH;
  }
  if (venueKey === 'mm_mila') return VIP_TIER_MAP_MILA;
  if (venueKey === 'casa_neos_lounge') {
    return isCnlOctFloor(dateStr) ? VIP_TIER_MAP_CN_LOUNGE_OCT : VIP_TIER_MAP_CN_LOUNGE;
  }
  return {};
}

function getVipDisplayTiers(venueKey, dateStr) {
  if (isBaselBeach(venueKey, dateStr)) return BASEL_PLAN_TIERS;
  if (venueKey === 'casa_neos' && isCnbcSummerRoof(dateStr)) {
    return ['Diamond', 'Prestige', 'Platinum', 'Gold'];
  }
  if (venueKey === 'casa_neos_lounge' && isCnlOctFloor(dateStr)) {
    return ['Diamond', 'Prestige', 'Platinum', 'Gold'];
  }
  return VIP_DISPLAY_TIERS[venueKey] || [];
}

/** Whether unassigned (no-table) checks count toward BS for this venue/date. */
function includeNoTable(venueKey, dateStr) {
  const cfg = BS_CONFIG[venueKey];
  if (!cfg) return false;
  if (venueKey === 'casa_neos' && isCnbcSummerRoof(dateStr) && cfg.rooftopIncludeNoTable) return true;
  return !!cfg.includeNoTable;
}

function isOperatingDay(venueKey, dateStr) {
  const cfg = BS_CONFIG[venueKey];
  if (!cfg || !cfg.days) return true;
  if (isBaselBeach(venueKey, dateStr)) return true;
  const dow = new Date(dateStr + 'T12:00:00').getDay();
  return cfg.days.includes(dow);
}

module.exports = {
  BS_CONFIG,
  CASA_NEOS_BEACH_TABLES,
  CASA_NEOS_ROOFTOP_TABLES,
  VIP_TIER_MAP_BEACH,
  VIP_TIER_MAP_ROOFTOP,
  VIP_TIER_MAP_MILA,
  VIP_TIER_MAP_CN_LOUNGE,
  VIP_TIER_MAP_CN_LOUNGE_OCT,
  CNL_OCT_TABLES,
  VIP_DISPLAY_TIERS,
  isCnbcSummerRoof,
  isCnlOctFloor,
  isBaselBeach,
  isBaselAllNightTable,
  getBsWindow,
  BASEL_BC_TABLES,
  VIP_TIER_MAP_BASEL,
  getBsTables,
  getVipTierMap,
  getVipDisplayTiers,
  includeNoTable,
  isOperatingDay,
};
