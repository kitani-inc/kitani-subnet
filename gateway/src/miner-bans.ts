function readKeys(name: string): Set<string> {
  const keys = (process.env[name] ?? '').split(/[\s,]+/).filter(Boolean);
  if (keys.some(key => !/^5[1-9A-HJ-NP-Za-km-z]{47}$/.test(key))) {
    throw new Error(`Invalid SN132 account in ${name}`);
  }
  return new Set(keys);
}

const blockedHotkeys = readKeys('KITANI_BANNED_HOTKEYS');
const blockedColdkeys = readKeys('KITANI_BANNED_COLDKEYS');

export function isBlockedMiner(hotkey: string, coldkey?: string): boolean {
  return blockedHotkeys.has(hotkey) || (coldkey !== undefined && blockedColdkeys.has(coldkey));
}
