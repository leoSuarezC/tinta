import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Eraser, Eye, FilePlus2, Hand, Highlighter, Minus, PenLine, Plus, Redo2, Undo2 } from 'lucide-react';
import { useServices } from '../app/services';
import { markUserInput, registerFlush } from '../app/hooks';
import { useApp } from '../app/state';
import type { LocalItem } from '../db/db';
import {
  apply as applyMatrix,
  drawStroke,
  HIGHLIGHT_COLORS,
  HIGHLIGHT_SIZES,
  hitStroke,
  invert,
  PEN_COLORS,
  PEN_SIZES,
  strokeId,
  type InkStroke,
  type Matrix,
} from '../ink/model';
import type { Template } from '../ink/pdfInk';
import { openPdf, type PDFDocumentProxy, type PDFPageProxy } from '../ink/pdfjs';
import { DRAWING_MIME, inkBounds, strokesToSvg } from '../ink/svgInk';
import { loadImage } from '../lib/images';
import { cls, Empty } from './common';
import { FileHeader, FileStatus } from './FileHeader';
import { PageButtons } from './PageButtons';

type Tool = 'pen' | 'highlighter' | 'eraser';

interface PageModel {
  /** Tamaño en px CSS con zoom 1 (antes de ajustar al ancho). */
  w: number;
  h: number;
  /** Matriz unidades de página → px CSS para una escala dada. */
  matrix(scale: number): Matrix;
  draw(canvas: HTMLCanvasElement, scale: number, pixelRatio: number): Promise<void>;
  cancel?(): void;
}

interface UndoEntry {
  page: number;
  added?: InkStroke[];
  removed?: InkStroke[];
}

export type InkSource =
  | { kind: 'pdf'; bytes: Uint8Array }
  | { kind: 'image'; blob: Blob }
  /** Dibujo de una nota: hoja blanca que se guarda como SVG. */
  | { kind: 'drawing'; strokes: InkStroke[] };

const MAX_CANVAS_PIXELS = 7_500_000;
const NO_STROKES: InkStroke[] = [];

/** Hojas con algo escrito: índice de la última + 1. */
const inkedPages = (strokes: InkStroke[][]) => strokes.reduce((n, s, i) => (s.length ? i + 1 : n), 0);

function capture(el: Element, pointerId: number) {
  try {
    el.setPointerCapture(pointerId);
  } catch {
    /* puntero sintético o ya liberado */
  }
}

interface InkEditorProps {
  /** Archivo que se edita. Un dibujo nuevo no lo tiene: se crea con su primer guardado (`create`). */
  item?: LocalItem;
  source: InkSource;
  /** Se abrió encima de otra vista: muestra «Listo» para volver a ella. */
  onClose?: () => void;
  /** Dibujo dentro de una nota: no muestra el nombre del archivo, porque la nota lo enlaza con él. */
  embedded?: boolean;
  /** Crea el archivo de un dibujo nuevo y devuelve su lid. */
  create?: (blob: Blob) => Promise<string>;
  /** El dibujo que se creó aquí quedó vacío al salir. */
  onDiscard?: (lid: string) => void;
}

export function InkEditor({ item, source, onClose, embedded, create, onDiscard }: InkEditorProps) {
  const { engine } = useServices();
  const settings = useApp((s) => s.settings);
  const updateSettings = useApp((s) => s.updateSettings);
  const toast = useApp((s) => s.toast);

  /** Páginas del archivo (o la hoja del dibujo). */
  const [pages, setPages] = useState<PageModel[] | null>(null);
  const [strokes, setStrokes] = useState<InkStroke[][]>([]);
  /** Hojas del cuaderno que se conservan aunque estén vacías: las que ya tenía y las agregadas a propósito. */
  const [keptPages, setKeptPages] = useState(0);
  const [error, setError] = useState<string>();
  const [template, setTemplate] = useState<Template>();
  const [drawMode, setDrawMode] = useState(false);
  const [tool, setTool] = useState<Tool>('pen');
  const [penColor, setPenColor] = useState(PEN_COLORS[0].value);
  const [penSize, setPenSize] = useState(PEN_SIZES[1]);
  const [hlColor, setHlColor] = useState(HIGHLIGHT_COLORS[0].value);
  const [hlSize, setHlSize] = useState(HIGHLIGHT_SIZES[1]);
  const [zoom, setZoom] = useState(1);
  const [fit, setFit] = useState(1);
  const [renderScale, setRenderScale] = useState(1);
  const [saving, setSaving] = useState(false);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paneW, setPaneW] = useState(() => window.innerWidth);

  const scrollRef = useRef<HTMLDivElement>(null);
  const pdfInk = useRef<typeof import('../ink/pdfInk') | null>(null);
  const baseRef = useRef<Uint8Array | null>(null);
  /** Hoja en blanco con la plantilla del cuaderno, para dibujar las que se van agregando. */
  const blankRef = useRef<{ pdf: PDFDocumentProxy; page: PDFPageProxy } | null>(null);
  const extraPages = useRef<PageModel[]>([]);
  const imageRef = useRef<{ img: CanvasImageSource; w: number; h: number; type: string } | null>(null);
  const pdfRef = useRef<PDFDocumentProxy | null>(null);
  const strokesRef = useRef<InkStroke[][]>([]);
  strokesRef.current = strokes;
  const keptRef = useRef(0);
  keptRef.current = keptPages;
  const lidRef = useRef(item?.lid);
  const undoRef = useRef<UndoEntry[]>([]);
  const redoRef = useRef<UndoEntry[]>([]);
  const dirtyRef = useRef(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const savingRef = useRef<Promise<void> | null>(null);
  const isPdf = source.kind === 'pdf';
  const isDrawing = source.kind === 'drawing';
  const canEdit = item ? item.canEdit : true;
  const penOnly = settings.penOnly === true;

  // ---------- carga ----------
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        if (source.kind === 'pdf') {
          const lib = (pdfInk.current = await import('../ink/pdfInk'));
          const loaded = await lib.loadPdfForInk(source.bytes);
          if (!alive) return;
          if (loaded.error) setError(loaded.error);
          baseRef.current = loaded.baseBytes;
          const pdf = await openPdf(loaded.baseBytes);
          if (!alive) return void pdf.loadingTask.destroy();
          pdfRef.current = pdf;
          const models: PageModel[] = [];
          for (let i = 1; i <= pdf.numPages; i++) models.push(pdfPageModel(await pdf.getPage(i)));
          const notebook = loaded.template && loaded.editable && canEdit ? loaded.template : undefined;
          if (notebook) {
            const last = models[models.length - 1];
            const blank = await openPdf(await lib.createNotebook(notebook, '', [last.w, last.h]));
            if (!alive) return void blank.loadingTask.destroy();
            blankRef.current = { pdf: blank, page: await blank.getPage(1) };
            extraPages.current = [];
          }
          if (!alive) return;
          setTemplate(notebook);
          setDrawMode(!!notebook);
          setKeptPages(models.length);
          setStrokes(models.map((_, i) => loaded.pages[i] ?? []));
          setPages(models);
        } else if (source.kind === 'image') {
          const { img, w, h } = await loadImage(source.blob);
          if (!alive) return;
          imageRef.current = { img, w, h, type: source.blob.type };
          setStrokes([[]]);
          setPages([imagePageModel(img, w, h)]);
          setDrawMode(true);
        } else {
          setStrokes([source.strokes]);
          setPages([drawingSheet(source.strokes)]);
          setDrawMode(true);
        }
      } catch (e) {
        if (alive) setError(`No se pudo abrir el archivo: ${(e as Error)?.message ?? e}`);
      }
    })();
    return () => {
      alive = false;
      void pdfRef.current?.loadingTask.destroy();
      void blankRef.current?.pdf.loadingTask.destroy();
      pdfRef.current = null;
      blankRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item?.lid, source]);

  // El cuaderno sigue: al escribir siempre hay una hoja en blanco después de la última. Solo pasa
  // a ser del archivo cuando se escribe en ella o se toca «Agregar página».
  const realPages = Math.max(keptPages, inkedPages(strokes));
  const shown = useMemo(() => {
    const blank = blankRef.current;
    if (!pages || !blank) return pages;
    const out = pages.slice();
    const total = realPages + (drawMode ? 1 : 0);
    while (out.length < total) out.push((extraPages.current[out.length - pages.length] ??= pdfPageModel(blank.page)));
    return out;
  }, [pages, realPages, drawMode]);
  const shownRef = useRef(shown);
  shownRef.current = shown;

  // ---------- ajuste al ancho ----------
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !pages?.length) return;
    const measure = () => {
      const maxW = Math.max(...pages.map((p) => p.w));
      // La hoja llena el ancho, de borde a borde. MAX_CANVAS_PIXELS cuida la memoria en monitores anchos.
      const next = Math.max(0.2, el.clientWidth / maxW);
      setFit(next);
      setPaneW(el.clientWidth);
      // Un dibujo llena también el alto: su hoja se alarga hasta el borde de abajo.
      const minH = el.clientHeight / next;
      if (isDrawing && pages[0].h < minH - 1) setPages([blankSheet(pages[0].w, minH)]);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [pages, isDrawing]);

  // La hoja de un dibujo crece cuando lo dibujado se acerca a su borde de abajo.
  useEffect(() => {
    if (!isDrawing || !pages) return;
    const bottom = inkBounds(strokes[0] ?? NO_STROKES)?.[3] ?? 0;
    if (bottom > pages[0].h - 60) setPages([blankSheet(pages[0].w, bottom + pages[0].h / 2)]);
  }, [strokes, pages, isDrawing]);

  const scale = fit * zoom;
  // La resolución de los lienzos se actualiza un momento después del zoom (el zoom es fluido).
  useEffect(() => {
    const t = setTimeout(() => setRenderScale(scale), 180);
    return () => clearTimeout(t);
  }, [scale]);

  // ---------- guardado ----------
  // Si la sincronización reemplaza el archivo (cambió en otro dispositivo), esta vista se recarga
  // y no debe volver a guardar su versión vieja encima.
  const replacedRef = useRef(false);
  useEffect(() => engine.onContentReplaced((lid) => !!item && lid === item.lid && (replacedRef.current = true)), [engine, item?.lid]);

  const createRef = useRef(create);
  createRef.current = create;
  const save = useCallback(async () => {
    // Un guardado a la vez: quien llega durante otro lo espera y guarda lo que falte.
    while (savingRef.current) await savingRef.current;
    if (!dirtyRef.current || replacedRef.current) return;
    dirtyRef.current = false;
    const snapshot = strokesRef.current;
    const run = (async () => {
      setSaving(true);
      try {
        let blob: Blob;
        if (source.kind === 'pdf') {
          const count = Math.max(keptRef.current, inkedPages(snapshot));
          const all = Array.from({ length: count }, (_, i) => snapshot[i] ?? NO_STROKES);
          const bytes = await pdfInk.current!.savePdfWithInk(baseRef.current!, all, template);
          blob = new Blob([bytes as BlobPart], { type: 'application/pdf' });
        } else if (source.kind === 'image') {
          blob = await flattenImage(imageRef.current!, snapshot[0] ?? NO_STROKES);
        } else {
          blob = new Blob([strokesToSvg(snapshot[0] ?? NO_STROKES)], { type: DRAWING_MIME });
        }
        if (lidRef.current) await engine.saveBlob(lidRef.current, blob);
        else if (snapshot[0]?.length) lidRef.current = await createRef.current!(blob);
      } catch (e) {
        dirtyRef.current = true;
        toast(`No se pudo guardar: ${(e as Error)?.message ?? e}`, { tone: 'error' });
      } finally {
        setSaving(false);
      }
    })();
    savingRef.current = run;
    await run;
    savingRef.current = null;
  }, [engine, source.kind, template, toast]);

  const scheduleSave = useCallback(() => {
    dirtyRef.current = true;
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void save(), source.kind === 'image' ? 4000 : 2200);
  }, [save, source.kind]);

  useEffect(() => registerFlush(save), [save]);
  // Al salir (también con el botón Atrás) se guarda lo pendiente.
  const leave = useRef(async () => {});
  leave.current = async () => {
    clearTimeout(saveTimer.current);
    await save();
    if (create && lidRef.current && !strokesRef.current[0]?.length) onDiscard?.(lidRef.current);
  };
  useEffect(() => () => void leave.current(), []);
  useEffect(() => {
    const onHide = () => document.visibilityState === 'hidden' && void save();
    document.addEventListener('visibilitychange', onHide);
    return () => document.removeEventListener('visibilitychange', onHide);
  }, [save]);

  // ---------- trazos ----------
  const commit = useCallback(
    (entry: UndoEntry, record = true) => {
      setStrokes((prev) => {
        const next = prev.slice();
        let page = next[entry.page] ?? [];
        if (entry.removed?.length) {
          const ids = new Set(entry.removed.map((s) => s.id));
          page = page.filter((s) => !ids.has(s.id));
        }
        if (entry.added?.length) page = [...page, ...entry.added];
        next[entry.page] = page;
        strokesRef.current = next;
        return next;
      });
      if (record) {
        undoRef.current.push(entry);
        if (undoRef.current.length > 200) undoRef.current.shift();
        redoRef.current = [];
      }
      setCanUndo(undoRef.current.length > 0);
      setCanRedo(redoRef.current.length > 0);
      scheduleSave();
    },
    [scheduleSave],
  );

  const finish = async () => {
    await save();
    onClose?.();
  };

  const undo = useCallback(() => {
    const e = undoRef.current.pop();
    if (!e) return;
    redoRef.current.push(e);
    commit({ page: e.page, added: e.removed, removed: e.added }, false);
  }, [commit]);
  const redo = useCallback(() => {
    const e = redoRef.current.pop();
    if (!e) return;
    undoRef.current.push(e);
    commit(e, false);
  }, [commit]);

  const escape = useRef(() => {});
  escape.current = () => {
    // Con una hoja abierta encima, Escape la cierra a ella.
    if (onClose && (embedded || !useApp.getState().dialog)) void finish();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest('input, textarea')) return;
      if (e.key === 'Escape') return escape.current();
      if (!(e.ctrlKey || e.metaKey)) return;
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if ((k === 'z' && e.shiftKey) || k === 'y') {
        e.preventDefault();
        redo();
      } else if (k === 's') {
        e.preventDefault();
        void save();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undo, redo, save]);

  // ---------- entrada (lápiz, dedo, mouse) ----------
  const live = useRef<{
    pointerId: number;
    page: number;
    inv: Matrix;
    stroke?: InkStroke;
    erasing?: boolean;
    removed: InkStroke[];
    wet?: CanvasRenderingContext2D | null;
    m?: Matrix;
    lastCss?: [number, number];
  } | null>(null);
  const touches = useRef(new Map<number, { x: number; y: number }>());
  const pan = useRef<{ x: number; y: number; vx: number; vy: number; t: number; pinch?: { d: number; zoom: number; cx: number; cy: number } } | null>(null);
  const inertia = useRef<number>(0);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const scaleRef = useRef(scale);
  scaleRef.current = scale;

  const canDraw = canEdit && !error;
  const manualPan = canDraw && (drawMode || penOnly);

  const toolState = useRef({ tool, penColor, penSize, hlColor, hlSize, drawMode, penOnly });
  toolState.current = { tool, penColor, penSize, hlColor, hlSize, drawMode, penOnly };

  const pageAt = (target: EventTarget | null) => {
    const el = (target as HTMLElement | null)?.closest<HTMLElement>('[data-page]');
    return el ? { el, index: Number(el.dataset.page) } : null;
  };

  const startStroke = (e: PointerEvent, el: HTMLElement, index: number, erasing: boolean) => {
    const page = shownRef.current![index];
    const m = page.matrix(scaleRef.current);
    const inv = invert(m);
    const st = toolState.current;
    const wetCanvas = el.querySelector<HTMLCanvasElement>('canvas.wet');
    const wet = wetCanvas?.getContext('2d', { desynchronized: true }) ?? null;
    if (wet && wetCanvas) {
      const dpr = wetCanvas.width / Math.max(1, wetCanvas.clientWidth);
      wet.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    const highlighter = st.tool === 'highlighter';
    live.current = {
      pointerId: e.pointerId,
      page: index,
      inv,
      m,
      wet,
      erasing,
      removed: [],
      stroke: erasing
        ? undefined
        : {
            id: strokeId(),
            tool: highlighter ? 'highlighter' : 'pen',
            color: highlighter ? st.hlColor : st.penColor,
            size: highlighter ? st.hlSize : st.penSize,
            pts: [],
            sim: e.pointerType !== 'pen',
          },
    };
    addPoints(e, el);
  };

  const addPoints = (e: PointerEvent, el: HTMLElement) => {
    const l = live.current;
    if (!l) return;
    const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
    const list = events.length ? events : [e];
    const r = el.getBoundingClientRect();
    if (l.erasing) {
      const radius = 10 / scaleRef.current;
      const pageStrokes = strokesRef.current[l.page] ?? [];
      const already = new Set(l.removed.map((s) => s.id));
      for (const ev of list) {
        const [x, y] = applyMatrix(l.inv, ev.clientX - r.left, ev.clientY - r.top);
        for (const s of pageStrokes) if (!already.has(s.id) && hitStroke(s, x, y, radius)) {
          l.removed.push(s);
          already.add(s.id);
        }
      }
      if (l.removed.length) {
        // Vista inmediata: se ocultan los trazos tocados.
        const ids = new Set(l.removed.map((s) => s.id));
        setStrokes((prev) => {
          const next = prev.slice();
          next[l.page] = (next[l.page] ?? []).filter((s) => !ids.has(s.id));
          strokesRef.current = next;
          return next;
        });
      }
      return;
    }
    const s = l.stroke!;
    for (const ev of list) {
      const cx = ev.clientX - r.left;
      const cy = ev.clientY - r.top;
      const [x, y] = applyMatrix(l.inv, cx, cy);
      const p = ev.pointerType === 'pen' ? (ev.pressure || 0.5) : 0.5;
      s.pts.push(x, y, p);
      // Trazo "húmedo": segmentos simples, rápidos de dibujar (importante en e-ink).
      if (l.wet && l.lastCss) {
        const w = s.size * scaleRef.current * (s.tool === 'highlighter' ? 1 : 0.55 + p * 0.7);
        l.wet.globalAlpha = s.tool === 'highlighter' ? 0.4 : 1;
        l.wet.strokeStyle = s.color;
        l.wet.lineWidth = w;
        l.wet.lineCap = 'round';
        l.wet.lineJoin = 'round';
        l.wet.beginPath();
        l.wet.moveTo(l.lastCss[0], l.lastCss[1]);
        l.wet.lineTo(cx, cy);
        l.wet.stroke();
      }
      l.lastCss = [cx, cy];
    }
  };

  const endStroke = (cancelled = false) => {
    const l = live.current;
    live.current = null;
    if (!l) return;
    if (l.wet) {
      const c = l.wet.canvas;
      l.wet.setTransform(1, 0, 0, 1, 0, 0);
      l.wet.clearRect(0, 0, c.width, c.height);
    }
    if (l.erasing) {
      if (l.removed.length) {
        undoRef.current.push({ page: l.page, removed: l.removed });
        redoRef.current = [];
        setCanUndo(true);
        setCanRedo(false);
        scheduleSave();
      }
      return;
    }
    if (cancelled || !l.stroke || l.stroke.pts.length < 3) return;
    commit({ page: l.page, added: [l.stroke] });
  };

  const stopInertia = () => cancelAnimationFrame(inertia.current);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !pages) return;

    const onDown = (e: PointerEvent) => {
      const hit = pageAt(e.target);
      const st = toolState.current;
      if (e.pointerType === 'pen' && useApp.getState().settings.penOnly === null) {
        updateSettings({ penOnly: true });
        toast('Lápiz detectado: ahora el dedo desplaza y solo el lápiz escribe.');
      }
      if (e.pointerType === 'touch') {
        if (live.current && live.current.pointerId !== e.pointerId) {
          // Segundo dedo durante un trazo con el dedo: se cancela el trazo y empieza el gesto.
          endStroke(true);
        }
        touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
        const fingerDraws = canDraw && st.drawMode && !st.penOnly && touches.current.size === 1;
        if (fingerDraws && hit) {
          stopInertia();
          capture(el, e.pointerId);
          startStroke(e, hit.el, hit.index, st.tool === 'eraser');
          return;
        }
        // Un dedo desplaza y dos dedos hacen zoom (siempre a mano: así el lápiz nunca desplaza la página).
        stopInertia();
        capture(el, e.pointerId);
        beginPan();
        return;
      }
      // Lápiz o mouse
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const penWrites = e.pointerType === 'pen' && canDraw && (st.drawMode || st.penOnly);
      const mouseWrites = e.pointerType === 'mouse' && canDraw && st.drawMode;
      if ((penWrites || mouseWrites) && hit) {
        e.preventDefault();
        stopInertia();
        capture(el, e.pointerId);
        const eraserButton = (e.buttons & 32) !== 0 || (e.pointerType === 'pen' && (e.buttons & 2) !== 0);
        startStroke(e, hit.el, hit.index, st.tool === 'eraser' || eraserButton);
      }
    };

    const beginPan = () => {
      const pts = [...touches.current.values()];
      if (pts.length >= 2) {
        const [a, b] = pts;
        const rect = el.getBoundingClientRect();
        pan.current = {
          x: (a.x + b.x) / 2,
          y: (a.y + b.y) / 2,
          vx: 0,
          vy: 0,
          t: performance.now(),
          pinch: { d: Math.hypot(a.x - b.x, a.y - b.y), zoom: zoomRef.current, cx: (a.x + b.x) / 2 - rect.left, cy: (a.y + b.y) / 2 - rect.top },
        };
      } else if (pts.length === 1) {
        pan.current = { x: pts[0].x, y: pts[0].y, vx: 0, vy: 0, t: performance.now() };
      }
    };

    const onMove = (e: PointerEvent) => {
      const l = live.current;
      if (l && l.pointerId === e.pointerId) {
        const hit = el.querySelector<HTMLElement>(`[data-page="${l.page}"]`);
        if (hit) addPoints(e, hit);
        markUserInput();
        return;
      }
      if (e.pointerType !== 'touch' || !touches.current.has(e.pointerId)) return;
      touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const p = pan.current;
      if (!p) return;
      const pts = [...touches.current.values()];
      if (p.pinch && pts.length >= 2) {
        const [a, b] = pts;
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        const nextZoom = clampZoom((p.pinch.zoom * d) / p.pinch.d);
        zoomAround(nextZoom, p.pinch.cx, p.pinch.cy);
        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2;
        el.scrollLeft -= mx - p.x;
        el.scrollTop -= my - p.y;
        p.x = mx;
        p.y = my;
      } else if (pts.length === 1) {
        const now = performance.now();
        const dx = e.clientX - p.x;
        const dy = e.clientY - p.y;
        el.scrollLeft -= dx;
        el.scrollTop -= dy;
        const dt = Math.max(1, now - p.t);
        p.vx = 0.8 * (dx / dt) + 0.2 * p.vx;
        p.vy = 0.8 * (dy / dt) + 0.2 * p.vy;
        p.x = e.clientX;
        p.y = e.clientY;
        p.t = now;
      }
    };

    const onUp = (e: PointerEvent) => {
      const l = live.current;
      if (l && l.pointerId === e.pointerId) {
        const hit = el.querySelector<HTMLElement>(`[data-page="${l.page}"]`);
        if (hit && e.type === 'pointerup') addPoints(e, hit);
        endStroke(e.type === 'pointercancel' && !l.erasing);
      }
      if (e.pointerType === 'touch') {
        touches.current.delete(e.pointerId);
        const p = pan.current;
        if (touches.current.size === 0) {
          pan.current = null;
          // Inercia al soltar (no en e-ink).
          if (p && !p.pinch && !useApp.getState().settings.eink && Math.hypot(p.vx, p.vy) > 0.15) {
            let vx = p.vx * 16;
            let vy = p.vy * 16;
            const step = () => {
              el.scrollLeft -= vx;
              el.scrollTop -= vy;
              vx *= 0.94;
              vy *= 0.94;
              if (Math.hypot(vx, vy) > 0.5) inertia.current = requestAnimationFrame(step);
            };
            inertia.current = requestAnimationFrame(step);
          }
        } else beginPan();
      }
    };

    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      zoomAround(clampZoom(zoomRef.current * Math.exp(-e.deltaY * 0.0025)), e.clientX - rect.left, e.clientY - rect.top);
    };

    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      el.removeEventListener('wheel', onWheel);
      stopInertia();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pages, canDraw, settings.penOnly]);

  const clampZoom = (z: number) => Math.max(0.2, Math.min(4, z));

  /** Cambia el zoom manteniendo fijo el punto (cx, cy) del contenedor. */
  const zoomAround = (next: number, cx: number, cy: number) => {
    const el = scrollRef.current;
    const prev = zoomRef.current;
    if (!el || next === prev) return;
    const ratio = next / prev;
    const left = (el.scrollLeft + cx) * ratio - cx;
    const top = (el.scrollTop + cy) * ratio - cy;
    zoomRef.current = next;
    setZoom(next);
    requestAnimationFrame(() => {
      el.scrollLeft = left;
      el.scrollTop = top;
    });
  };

  const zoomBy = (factor: number) => {
    const el = scrollRef.current;
    if (!el) return;
    zoomAround(clampZoom(zoomRef.current * factor), el.clientWidth / 2, el.clientHeight / 2);
  };

  /** Página que ocupa el centro de la pantalla. */
  const currentPage = () => {
    const el = scrollRef.current!;
    const r = el.getBoundingClientRect();
    const boxes = [...el.querySelectorAll('.ink-page')];
    const i = boxes.findIndex((b) => b.getBoundingClientRect().bottom > r.top + r.height / 2);
    return i < 0 ? boxes.length - 1 : i;
  };
  const showPage = (index: number) =>
    requestAnimationFrame(() => scrollRef.current?.querySelector(`[data-page="${index}"]`)?.scrollIntoView({ block: 'start', inline: 'center' }));

  /** Alterna entre la hoja a todo el ancho y la hoja completa (útil en monitores anchos). */
  const fitZoom = () => {
    const el = scrollRef.current;
    if (!el || !shown) return;
    const index = currentPage();
    const whole = clampZoom(el.clientHeight / (shown[index].h * fit));
    const next = zoom === 1 && whole < 0.98 ? whole : 1;
    zoomRef.current = next;
    setZoom(next);
    showPage(index);
  };

  const addPage = () => {
    setKeptPages(realPages + 1);
    keptRef.current = realPages + 1;
    scheduleSave();
    showPage(realPages);
  };

  // ---------- render ----------
  if (error && !pages) {
    return (
      <div className="viewer">
        {item && <FileHeader item={item} />}
        <Empty title="No se pudo abrir">{error}</Empty>
      </div>
    );
  }

  const colors = tool === 'highlighter' ? HIGHLIGHT_COLORS : PEN_COLORS;
  const sizes = tool === 'highlighter' ? HIGHLIGHT_SIZES : PEN_SIZES;
  const curColor = tool === 'highlighter' ? hlColor : penColor;
  const curSize = tool === 'highlighter' ? hlSize : penSize;
  const showTools = canDraw && (drawMode || !isPdf);
  // Lo que cabe en la barra depende del ancho real del panel (la lista puede estar al lado).
  const eink = settings.eink;
  const compactTools = paneW < (eink ? 845 : 780);
  // Al leer no hay barra: el zoom va en el encabezado, si no le quita el espacio al título.
  const zoomSteps = paneW >= (!showTools ? 640 : eink ? 595 : 530);
  const zoomPercent = zoom !== 1 || paneW >= (!showTools ? 640 : eink ? 490 : 440);

  const swatches = colors.map((c) => (
    <button
      key={c.id}
      className={cls('swatch', curColor === c.value && 'is-on')}
      style={{ '--sw': c.value } as React.CSSProperties}
      onClick={() => {
        if (tool === 'highlighter') setHlColor(c.value);
        else setPenColor(c.value);
        setPaletteOpen(false);
      }}
      aria-label={c.label}
      aria-pressed={curColor === c.value}
    />
  ));
  const sizeDots = sizes.map((sz, i) => (
    <button
      key={sz}
      className={cls('size-dot', curSize === sz && 'is-on')}
      onClick={() => {
        if (tool === 'highlighter') setHlSize(sz);
        else setPenSize(sz);
        setPaletteOpen(false);
      }}
      aria-label={['Fino', 'Medio', 'Grueso'][i]}
      aria-pressed={curSize === sz}
    >
      <span style={{ width: 4 + i * 4, height: 4 + i * 4 }} />
    </button>
  ));

  // En teléfonos el zoom se hace con dos dedos; el porcentaje aparece para volver al ancho completo.
  const zoomControl = pages && (zoomSteps || zoomPercent) && (
    <div className="zoom-ctl" role="group" aria-label="Zoom">
      {zoomSteps && (
        <button className="icon-btn" onClick={() => zoomBy(1 / 1.25)} aria-label="Alejar" title="Alejar">
          <Minus size={20} />
        </button>
      )}
      <button className="zoom-value" onClick={fitZoom} title={zoom === 1 ? 'Ver la hoja completa' : 'Ajustar al ancho'} aria-label={`Zoom ${Math.round(zoom * 100)}%. ${zoom === 1 ? 'Ver la hoja completa' : 'Ajustar al ancho'}`}>
        {Math.round(zoom * 100)}%
      </button>
      {zoomSteps && (
        <button className="icon-btn" onClick={() => zoomBy(1.25)} aria-label="Acercar" title="Acercar">
          <Plus size={20} />
        </button>
      )}
    </div>
  );

  const headButtons = (
    <>
      {!showTools && zoomControl}
      <PageButtons target={scrollRef} inline />
      {isPdf && canDraw && (
        <button
          className={cls('icon-btn', 'labeled', drawMode && 'is-on')}
          onClick={() => setDrawMode(!drawMode)}
          aria-pressed={drawMode}
          aria-label={drawMode ? 'Leer' : 'Anotar'}
          title={drawMode ? 'Volver a leer' : 'Escribir y anotar'}
        >
          {drawMode ? <Eye size={20} /> : <PenLine size={20} />}
          <span>{drawMode ? 'Leer' : 'Anotar'}</span>
        </button>
      )}
      {template && showTools && (
        <button className="icon-btn" onClick={addPage} aria-label="Agregar página" title="Agregar página">
          <FilePlus2 size={21} />
        </button>
      )}
      {onClose && (
        <button className="btn small" onClick={() => void finish()}>
          Listo
        </button>
      )}
    </>
  );

  return (
    <div className={cls('viewer', 'ink-viewer', drawMode && 'is-drawing', manualPan && 'manual-pan')}>
      {item && !embedded ? (
        <FileHeader item={item} saving={saving}>
          {headButtons}
        </FileHeader>
      ) : (
        <header className="file-head">
          <button className="icon-btn" onClick={() => void finish()} aria-label="Volver a la nota">
            <ArrowLeft size={22} />
          </button>
          <h1 className="file-title plain">Dibujo</h1>
          {item && <FileStatus item={item} saving={saving} />}
          {headButtons}
        </header>
      )}

      {showTools && (
        <div className="ink-tools" role="toolbar" aria-label="Herramientas de escritura">
          <ToolBtn on={tool === 'pen'} label="Lápiz" onClick={() => setTool('pen')} icon={<PenLine size={20} />} />
          <ToolBtn on={tool === 'highlighter'} label="Resaltador" onClick={() => setTool('highlighter')} icon={<Highlighter size={20} />} />
          <ToolBtn on={tool === 'eraser'} label="Borrador" onClick={() => setTool('eraser')} icon={<Eraser size={20} />} />
          <span className="fmt-sep" aria-hidden="true" />
          {tool !== 'eraser' &&
            (compactTools ? (
              <>
                <button
                  className={cls('style-btn', paletteOpen && 'is-on')}
                  onClick={() => setPaletteOpen(!paletteOpen)}
                  aria-expanded={paletteOpen}
                  aria-label="Color y grosor"
                  title="Color y grosor"
                >
                  <span className="style-dot" style={{ background: curColor, width: 8 + sizes.indexOf(curSize) * 5, height: 8 + sizes.indexOf(curSize) * 5 }} />
                </button>
                <span className="fmt-sep" aria-hidden="true" />
              </>
            ) : (
              <>
                {swatches}
                <span className="fmt-sep" aria-hidden="true" />
                {sizeDots}
                <span className="fmt-sep" aria-hidden="true" />
              </>
            ))}
          <ToolBtn label="Deshacer" onClick={undo} disabled={!canUndo} icon={<Undo2 size={20} />} />
          <ToolBtn label="Rehacer" onClick={redo} disabled={!canRedo} icon={<Redo2 size={20} />} />
          <span className="fmt-sep" aria-hidden="true" />
          <ToolBtn
            on={penOnly}
            label={penOnly ? 'Solo lápiz: el dedo desplaza' : 'El dedo también escribe'}
            onClick={() => updateSettings({ penOnly: !penOnly })}
            icon={<Hand size={20} />}
          />
          {zoomControl}
        </div>
      )}

      {showTools && compactTools && paletteOpen && tool !== 'eraser' && (
        <div className="ink-palette" role="group" aria-label="Color y grosor">
          {swatches}
          <span className="fmt-sep" aria-hidden="true" />
          {sizeDots}
        </div>
      )}

      <div className="ink-scroll" ref={scrollRef}>
        {!shown ? (
          <div className="ink-loading" aria-busy="true">
            Abriendo…
          </div>
        ) : (
          <div className="ink-pages">
            {shown.map((p, i) => (
              <PageView key={i} index={i} page={p} scale={scale} renderScale={renderScale} strokes={strokes[i] ?? NO_STROKES} />
            ))}
          </div>
        )}
      </div>

      {error && <div className="ink-note">{error}</div>}
    </div>
  );
}

function ToolBtn({ on, label, icon, onClick, disabled }: { on?: boolean; label: string; icon: React.ReactNode; onClick: () => void; disabled?: boolean }) {
  return (
    <button className={cls('icon-btn', on && 'is-on')} onClick={onClick} aria-label={label} title={label} aria-pressed={on} disabled={disabled}>
      {icon}
    </button>
  );
}

const PageView = memo(function PageView({ index, page, scale, renderScale, strokes }: { index: number; page: PageModel; scale: number; renderScale: number; strokes: InkStroke[] }) {
  const bgRef = useRef<HTMLCanvasElement>(null);
  const inkRef = useRef<HTMLCanvasElement>(null);
  const wetRef = useRef<HTMLCanvasElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(index < 2);
  const prevStrokes = useRef<InkStroke[]>([]);
  const drawnScale = useRef(0);
  const cssW = page.w * scale;
  const cssH = page.h * scale;

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setVisible(e.isIntersecting), { rootMargin: '120% 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  const ratio = useMemo(() => {
    const dpr = window.devicePixelRatio || 1;
    const area = page.w * renderScale * page.h * renderScale;
    return Math.min(dpr, Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, area)));
  }, [page, renderScale]);

  // Fondo (página del PDF o imagen)
  useEffect(() => {
    const c = bgRef.current;
    if (!c) return;
    if (!visible) {
      c.width = 0;
      c.height = 0;
      drawnScale.current = 0;
      return;
    }
    let cancelled = false;
    c.width = Math.round(page.w * renderScale * ratio);
    c.height = Math.round(page.h * renderScale * ratio);
    page.draw(c, renderScale, ratio).catch(() => undefined).then(() => {
      if (!cancelled) drawnScale.current = renderScale;
    });
    return () => {
      cancelled = true;
      page.cancel?.();
    };
  }, [page, renderScale, ratio, visible]);

  // Tinta: redibuja todo, o solo el último trazo si se agregó uno.
  useEffect(() => {
    const c = inkRef.current;
    const w = wetRef.current;
    if (!c || !w) return;
    if (!visible) {
      // Fuera de pantalla se libera la memoria de los lienzos (cuadernos largos en el Boox).
      if (c.width) {
        c.width = 0;
        c.height = 0;
        w.width = 0;
        w.height = 0;
      }
      prevStrokes.current = [];
      return;
    }
    const pw = Math.round(page.w * renderScale * ratio);
    const ph = Math.round(page.h * renderScale * ratio);
    const resized = c.width !== pw || c.height !== ph;
    if (resized) {
      c.width = pw;
      c.height = ph;
      w.width = pw;
      w.height = ph;
    }
    const ctx = c.getContext('2d')!;
    const m = page.matrix(renderScale);
    const prev = prevStrokes.current;
    const appended = !resized && strokes.length === prev.length + 1 && prev.every((s, i) => strokes[i] === s);
    ctx.setTransform(ratio * m[0], ratio * m[1], ratio * m[2], ratio * m[3], ratio * m[4], ratio * m[5]);
    if (appended) drawStroke(ctx, strokes[strokes.length - 1]);
    else {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, c.width, c.height);
      ctx.restore();
      for (const s of strokes) drawStroke(ctx, s);
    }
    prevStrokes.current = strokes;
  }, [strokes, page, renderScale, ratio, visible]);

  return (
    <div className="ink-page" data-page={index} ref={boxRef} style={{ width: cssW, height: cssH }}>
      <canvas className="bg" ref={bgRef} />
      <canvas className="ink" ref={inkRef} />
      <canvas className="wet" ref={wetRef} />
    </div>
  );
});

function pdfPageModel(page: PDFPageProxy): PageModel {
  const vp1 = page.getViewport({ scale: 1 });
  let task: { cancel(): void; promise: Promise<void> } | null = null;
  return {
    w: vp1.width,
    h: vp1.height,
    matrix: (scale) => page.getViewport({ scale }).transform as Matrix,
    async draw(canvas, scale, ratio) {
      task?.cancel();
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const viewport = page.getViewport({ scale: scale * ratio });
      task = page.render({ canvasContext: ctx, canvas, viewport } as Parameters<typeof page.render>[0]);
      try {
        await task.promise;
      } catch {
        /* cancelado */
      }
    },
    cancel: () => task?.cancel(),
  };
}

/** Hoja blanca de un dibujo. */
function blankSheet(w: number, h: number): PageModel {
  return {
    w,
    h,
    matrix: (scale) => [scale, 0, 0, scale, 0, 0],
    async draw(canvas) {
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    },
  };
}

/**
 * Hoja para un dibujo: del ancho de una página en teléfonos y tabletas, y más amplia en pantallas
 * grandes (ahí el lápiz se vería muy grueso). Siempre cabe todo lo que ya está dibujado.
 */
function drawingSheet(strokes: InkStroke[]): PageModel {
  const b = inkBounds(strokes);
  const w = Math.max(612, Math.min(1200, window.innerWidth / 1.6), b ? b[2] + 24 : 0);
  return blankSheet(w, Math.max(w / 2, b ? b[3] + 90 : 0));
}

/** Las imágenes se anotan en un espacio de 612 unidades de ancho (como una página PDF). */
function imagePageModel(img: CanvasImageSource, iw: number, ih: number): PageModel {
  const w = 612;
  const h = (612 * ih) / iw;
  return {
    w,
    h,
    matrix: (scale) => [scale, 0, 0, scale, 0, 0],
    async draw(canvas) {
      const ctx = canvas.getContext('2d')!;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    },
  };
}

/** Funde los trazos en la imagen original a resolución completa. */
async function flattenImage(src: { img: CanvasImageSource; w: number; h: number; type: string }, strokes: InkStroke[]): Promise<Blob> {
  const c = document.createElement('canvas');
  c.width = src.w;
  c.height = src.h;
  const ctx = c.getContext('2d')!;
  ctx.drawImage(src.img, 0, 0, src.w, src.h);
  const k = src.w / 612;
  ctx.setTransform(k, 0, 0, k, 0, 0);
  for (const s of strokes) drawStroke(ctx, s);
  const type = /png|gif|webp|svg/.test(src.type) ? 'image/png' : 'image/jpeg';
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('No se pudo generar la imagen'))), type, 0.92));
}
