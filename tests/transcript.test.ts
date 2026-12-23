import { describe, expect, it } from 'vitest';
import type { LocalItem } from '../src/db/db';
import { findTranscript } from '../src/lib/transcript';

const FOLDER = 'application/vnd.google-apps.folder';
const item = (lid: string, name: string, parentLid: string | null, extra: Partial<LocalItem> = {}) => ({ lid, name, parentLid, mimeType: '', ...extra }) as LocalItem;
const folder = (lid: string, name: string, parentLid: string | null, extra: Partial<LocalItem> = {}) => item(lid, name, parentLid, { isFolder: true, mimeType: FOLDER, ...extra });

const root = folder('root', 'Notas', null);
const audios = folder('audios', 'Audios', 'root');
const mes = folder('mes', '2026-12', 'audios');
const otra = folder('otra', 'Otra', 'root');
const base = [root, audios, mes, otra];
const audio = item('a', 'Reunión.m4a', 'mes');
const find = (...files: LocalItem[]) => findTranscript(audio, [...base, audio, ...files])?.lid;

describe('transcripción de un audio', () => {
  it('es la nota con el mismo nombre, con o sin la extensión del audio', () => {
    expect(find(item('t', 'Reunión.md', 'mes'))).toBe('t');
    expect(find(item('t', 'Reunión.m4a.md', 'mes'))).toBe('t');
    expect(find(item('t', 'reunión.txt', 'mes'))).toBe('t');
    // La tilde puede venir en dos caracteres (nombres creados en un Mac).
    expect(find(item('t', 'Reunio\u0301n.md', 'mes'))).toBe('t');
  });

  it('no confunde otras notas, otros tipos de archivo ni carpetas', () => {
    expect(find(item('t', 'Reunión 2.md', 'mes'))).toBeUndefined();
    expect(find(item('t', 'Reunión.pdf', 'mes'))).toBeUndefined();
    expect(find(folder('t', 'Reunión.md', 'mes'))).toBeUndefined();
  });

  it('puede estar en otra carpeta y gana la más cercana', () => {
    const lejos = item('lejos', 'Reunión.md', 'otra');
    const arriba = item('arriba', 'Reunión.md', 'audios');
    const junto = item('junto', 'Reunión.txt', 'mes');
    expect(find(lejos)).toBe('lejos');
    expect(find(lejos, arriba)).toBe('arriba');
    expect(find(lejos, arriba, junto)).toBe('junto');
    // En la misma carpeta, la nota Markdown antes que el texto plano.
    expect(find(junto, item('md', 'Reunión.md', 'mes'))).toBe('md');
  });

  it('ignora lo eliminado, también si la que se eliminó fue su carpeta', () => {
    expect(find(item('t', 'Reunión.md', 'mes', { deleted: true }))).toBeUndefined();
    const vieja = folder('vieja', 'Vieja', 'root', { deleted: true });
    expect(find(vieja, item('t', 'Reunión.md', 'vieja'))).toBeUndefined();
  });
});
