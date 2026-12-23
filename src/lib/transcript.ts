import type { LocalItem } from '../db/db';
import { baseName, extOf } from '../model/fileTypes';

const TEXT_RANK: Record<string, number> = { md: 0, markdown: 0, txt: 1 };
const norm = (s: string) => s.normalize('NFC').trim().toLowerCase();

/**
 * Transcripción de un audio o video: una nota con su mismo nombre ("Reunión.m4a" → "Reunión.md",
 * también "Reunión.m4a.md"). Puede estar en otra carpeta, por ejemplo todas juntas en la carpeta
 * principal de los audios; si hay varias gana la más cercana: la misma carpeta, luego las de más
 * arriba y al final cualquier otra.
 */
export function findTranscript(media: LocalItem, all: LocalItem[]): LocalItem | undefined {
  const names = new Set([norm(media.name), norm(baseName(media.name))]);
  const byLid = new Map(all.map((i) => [i.lid, i]));
  /** Carpetas desde la que contiene el archivo hasta la raíz; null si alguna está en la papelera. */
  const path = (i: LocalItem): string[] | null => {
    const out: string[] = [];
    for (let lid = i.parentLid; lid && out.length < 64; lid = byLid.get(lid)?.parentLid ?? null) {
      if (byLid.get(lid)?.deleted) return null;
      out.push(lid);
    }
    return out;
  };
  const here = path(media) ?? [];
  let best: LocalItem | undefined;
  let bestScore = Infinity;
  for (const i of all) {
    const rank = TEXT_RANK[extOf(i.name)];
    if (rank === undefined || i.isFolder || i.deleted || !names.has(norm(baseName(i.name)))) continue;
    const folders = path(i);
    if (!folders) continue;
    const up = here.indexOf(folders[0]);
    const score = (up < 0 ? 100 : up) * 10 + rank;
    if (score < bestScore) {
      best = i;
      bestScore = score;
    }
  }
  return best;
}
