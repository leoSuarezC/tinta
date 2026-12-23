import { expect, test, type Page } from '@playwright/test';
import { loadPdfForInk } from '../src/ink/pdfInk';
import { strokesFromSvg } from '../src/ink/svgInk';
import { ensureEdit, inkPixels, line, openDemo, openRow, penStroke, remoteBytes, remoteFile, remoteText, syncNow } from './helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */

// La vista de una nota: toda la ventana, dibujos, hojas de cuaderno y transcripción de audios.

const box = async (page: Page, sel: string) => (await page.locator(sel).first().boundingBox())!;
const remoteNames = (page: Page, prefix: string): Promise<string[]> =>
  page.evaluate((p) => (window as any).__tinta.fake.allFiles().filter((f: any) => !f.trashed && f.name.startsWith(p)).map((f: any) => f.name), prefix);

test('la nota llena la ventana, con las herramientas arriba, y la lista se puede dejar al lado', async ({ page, isMobile }) => {
  await openDemo(page);
  await openRow(page, 'Bienvenida');
  await ensureEdit(page);
  const { width, height } = page.viewportSize()!;
  await expect(page.locator('.explorer')).toBeHidden();
  const sheet = await box(page, '.note-page');
  expect(sheet.x).toBe(0);
  expect(sheet.width).toBeGreaterThan(width - 20);
  expect(sheet.y + sheet.height).toBeGreaterThanOrEqual(height - 1);
  const bar = await box(page, '.fmt-bar');
  expect(bar.y + bar.height).toBeLessThanOrEqual((await box(page, '.note-scroll')).y + 1);

  const show = page.getByRole('button', { name: 'Mostrar lista' });
  if (isMobile) {
    await expect(show).toBeHidden();
    return;
  }
  await show.click();
  await expect(page.locator('.explorer')).toBeVisible();
  const list = await box(page, '.explorer');
  expect((await box(page, '.pane')).x).toBeGreaterThanOrEqual(list.x + list.width - 1);
  // La lista sigue ahí al pasar a otra nota, hasta que se oculta.
  await openRow(page, 'Mercado');
  await expect(page.locator('.title-btn')).toHaveText('Mercado');
  await page.getByRole('button', { name: 'Ocultar lista' }).click();
  await expect(page.locator('.explorer')).toBeHidden();
  expect((await box(page, '.pane')).width).toBe(width);
  await page.getByRole('button', { name: 'Volver' }).click();
  await page.getByRole('button', { name: 'Volver' }).click();
  await expect(page.locator('.explorer')).toBeVisible();
  expect((await box(page, '.explorer')).width).toBe(width);
});

test('escribir en una nota larga no mueve la pantalla', async ({ page }) => {
  await openDemo(page);
  await page.evaluate(async () => {
    const t = (window as any).__tinta;
    const text = Array.from({ length: 300 }, (_, i) => `Línea ${i + 1} de una nota larga`).join('\n');
    await t.engine.createFile('root', 'Larga.md', 'text/markdown', text);
  });
  await openRow(page, 'Larga');
  await ensureEdit(page);
  const scroll = page.locator('.note-scroll');
  const top = () => scroll.evaluate((el) => el.scrollTop);
  for (const at of [0.5, 1]) {
    await scroll.evaluate((el, k) => (el.scrollTop = (el.scrollHeight - el.clientHeight) * k), at);
    const b = await scroll.boundingBox();
    await page.mouse.click(b!.x + b!.width / 2, b!.y + b!.height / 3);
    await page.waitForTimeout(150);
    const before = await top();
    expect(before).toBeGreaterThan(1000);
    await page.keyboard.type('abc', { delay: 30 });
    await page.waitForTimeout(100);
    expect(Math.abs((await top()) - before)).toBeLessThan(3);
  }
});

test('dibujar dentro de una nota, seguir editando el dibujo y descartarlo si queda vacío', async ({ page }) => {
  await openDemo(page);
  await openRow(page, 'Mercado');
  await ensureEdit(page);
  const ta = page.getByRole('textbox', { name: 'Texto de la nota' });
  const cover = page.locator('.drawing-cover');
  const sheet = '.drawing-cover .ink-page[data-page="0"]';
  const startDrawing = async () => {
    await page.getByRole('button', { name: 'Dibujar', exact: true }).click();
    await expect(page.locator(`${sheet} canvas.bg`)).toBeVisible();
    await page.waitForTimeout(400);
  };
  await ta.click();
  await page.keyboard.press('Control+End');
  await startDrawing();
  // La hoja llena la pantalla.
  const area = await box(page, '.drawing-cover .ink-scroll');
  const paper = await box(page, sheet);
  expect(paper.width).toBeGreaterThan(area.width - 20);
  expect(paper.height).toBeGreaterThanOrEqual(area.height - 2);
  await penStroke(page, sheet, line(40, 60, 260, 80));
  await page.getByRole('button', { name: 'Listo' }).click();
  await expect(cover).toBeHidden();

  // La nota muestra el dibujo en su propio párrafo; el archivo queda en _adjuntos.
  const embed = page.getByRole('button', { name: 'Editar dibujo' });
  const img = embed.locator('img');
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(100);
  const width = await img.evaluate((el: HTMLImageElement) => el.naturalHeight);
  await page.waitForTimeout(500);
  await syncNow(page);
  const text = (await remoteText(page, 'Mercado.md'))!;
  expect(text).toMatch(/[^\n]\n\n!\[Dibujo\]\(_adjuntos\/dibujo-\d{8}-\d{6}\.svg\)\n$/);
  const [name] = await remoteNames(page, 'dibujo-');
  expect((await remoteFile(page, name)).mimeType).toBe('image/svg+xml');
  expect(strokesFromSvg((await remoteText(page, name))!)).toHaveLength(1);

  // Tocarlo lo abre con sus trazos. El botón Atrás también guarda, y la nota muestra lo nuevo.
  await embed.click();
  await expect(page.locator(`${sheet} canvas.bg`)).toBeVisible();
  await page.waitForTimeout(400);
  expect(await inkPixels(page)).toBeGreaterThan(100);
  await penStroke(page, sheet, line(40, 200, 260, 260));
  await page.goBack();
  await expect(cover).toBeHidden();
  await expect(page.locator('.title-btn')).toHaveText('Mercado');
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalHeight)).toBeGreaterThan(width + 50);
  await syncNow(page);
  expect(strokesFromSvg((await remoteText(page, name))!)).toHaveLength(2);

  // Un dibujo nuevo al que se le quita todo no deja rastro en la nota ni en Drive.
  await page.getByRole('button', { name: 'Editar nota' }).click();
  await expect(ta).toHaveValue(text);
  await startDrawing();
  await penStroke(page, sheet, line(40, 60, 260, 80));
  await page.keyboard.press('Control+s');
  await expect.poll(async () => (await syncNow(page), await remoteNames(page, 'dibujo-')).length).toBe(2);
  await page.getByRole('button', { name: 'Deshacer' }).click();
  await page.keyboard.press('Escape');
  await expect(cover).toBeHidden();
  await expect(ta).toHaveValue(text);
  await expect.poll(async () => (await syncNow(page), await remoteNames(page, 'dibujo-'))).toEqual([name]);

  // Abrir y cerrar sin dibujar no crea nada.
  await startDrawing();
  await page.getByRole('button', { name: 'Volver a la nota' }).click();
  await expect(cover).toBeHidden();
  await expect(ta).toHaveValue(text);
  expect(await remoteNames(page, 'dibujo-')).toEqual([name]);
});

test('un dibujo abierto desde la carpeta también se sigue editando', async ({ page }) => {
  await openDemo(page);
  await openRow(page, 'Mercado');
  await ensureEdit(page);
  await page.getByRole('button', { name: 'Dibujar', exact: true }).click();
  await expect(page.locator('.drawing-cover canvas.bg')).toBeVisible();
  await page.waitForTimeout(400);
  await penStroke(page, '.drawing-cover .ink-page', line(40, 60, 260, 80));
  await page.getByRole('button', { name: 'Listo' }).click();
  await expect(page.getByRole('button', { name: 'Editar dibujo' })).toBeVisible();
  await syncNow(page);
  const [name] = await remoteNames(page, 'dibujo-');
  await page.getByRole('button', { name: 'Volver' }).click();
  await openRow(page, '_adjuntos');
  await openRow(page, name);
  await expect(page.locator('.image-stage img')).toBeVisible();
  await page.getByRole('button', { name: 'Editar dibujo' }).click();
  await expect(page.locator('.ink-page canvas.bg')).toBeVisible();
  await page.waitForTimeout(400);
  await penStroke(page, '.ink-page', line(40, 160, 260, 180));
  await page.getByRole('button', { name: 'Listo' }).click();
  await expect(page.locator('.image-stage img')).toBeVisible();
  await expect.poll(async () => (await syncNow(page), strokesFromSvg((await remoteText(page, name))!)!.length)).toBe(2);
});

test('el cuaderno siempre sigue con una hoja en blanco, que se guarda solo si se escribe en ella', async ({ page }) => {
  await openDemo(page);
  await openRow(page, 'A mano');
  const name = 'Cuaderno de ejemplo.pdf';
  const inkPerPage = async () => (await syncNow(page), (await loadPdfForInk((await remoteBytes(page, name))!)).pages.map((p) => p.length));
  const [first] = await inkPerPage();
  const open = async () => {
    await openRow(page, name);
    await expect(page.locator('.ink-page[data-page="0"] canvas.bg')).toBeVisible();
    await page.waitForTimeout(400);
  };
  await open();
  await expect(page.locator('.ink-page')).toHaveCount(2);
  // La hoja va de borde a borde.
  expect((await box(page, '.ink-page')).width).toBeGreaterThan(page.viewportSize()!.width - 20);
  await penStroke(page, '.ink-page[data-page="0"]', line(40, 300, 200, 320));
  await page.getByRole('button', { name: 'Volver' }).click();
  await expect.poll(inkPerPage).toEqual([first + 1]);

  // Escribir en la hoja en blanco y salir de una vez: queda guardada con su plantilla, y sigue otra.
  await open();
  await penStroke(page, '.ink-page[data-page="1"]', line(40, 60, 200, 60));
  await expect(page.locator('.ink-page')).toHaveCount(3);
  await page.getByRole('button', { name: 'Volver' }).click();
  await expect.poll(inkPerPage).toEqual([first + 1, 1]);
  expect((await loadPdfForInk((await remoteBytes(page, name))!)).template).toBe('rayado');

  // Al leer solo se ven las hojas del cuaderno.
  await open();
  await expect(page.locator('.ink-page')).toHaveCount(3);
  await page.getByRole('button', { name: 'Leer' }).click();
  await expect(page.locator('.ink-page')).toHaveCount(2);
});

test('la transcripción se ve junto al audio y se corrige ahí mismo', async ({ page, isMobile }) => {
  await openDemo(page);
  await openRow(page, 'Grabaciones');
  await openRow(page, 'Idea para el mural.wav');
  const side = page.getByRole('region', { name: 'Transcripción' });
  await expect(page.locator('.media-stage audio')).toBeVisible();
  await expect(side.locator('.md h1')).toHaveText('Idea para el mural');
  const player = await box(page, '.media-stage');
  const text = await box(page, '.media-side');
  if (isMobile) expect(text.y).toBeGreaterThanOrEqual(player.y + player.height - 1);
  else expect(text.x).toBeGreaterThanOrEqual(player.x + player.width - 1);

  await side.getByRole('button', { name: 'Editar nota' }).click();
  await side.getByRole('textbox', { name: 'Texto de la nota' }).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('Corregido mientras suena.');
  await page.waitForTimeout(700);
  await expect(page.locator('.media-stage audio')).toBeVisible();
  await syncNow(page);
  expect(await remoteText(page, 'Idea para el mural.md')).toContain('Corregido mientras suena.');

  // Un audio sin transcripción lo dice, y la muestra apenas llega, aunque esté en otra carpeta.
  await page.evaluate(async () => {
    const t = (window as any).__tinta;
    const wav = await t.fake.download(t.fake.findByName('Idea para el mural.wav').id);
    await t.fake.create({ name: 'Nueva.wav', mimeType: 'audio/wav', parents: [t.fake.findByName('Grabaciones').id] }, wav);
  });
  await syncNow(page);
  await page.getByRole('button', { name: 'Volver' }).click();
  await openRow(page, 'Nueva.wav');
  await expect(side.getByText('Este audio todavía no tiene transcripción')).toBeVisible();
  await page.evaluate(async () => {
    const t = (window as any).__tinta;
    await t.fake.create({ name: 'Nueva.md', mimeType: 'text/markdown', parents: [t.fake.findByName('Proyectos').id] }, new Blob(['Llegó después'], { type: 'text/markdown' }));
  });
  await syncNow(page);
  await expect(side.locator('.md')).toHaveText('Llegó después');
});
