import { Suspense, useEffect, useRef, useState } from 'react';
import { useServices } from '../app/services';
import { useItem, useReplacedKey } from '../app/hooks';
import { strokesFromSvg } from '../ink/svgInk';
import { Empty } from './common';
import type { InkSource } from './InkEditor';
import { InkEditor } from './inkLazy';

/** Dibujo de una nota, a pantalla completa encima de ella. Sin `lid` es uno nuevo. */
export function DrawingDialog({
  lid,
  create,
  onDiscard,
  onClose,
}: {
  lid?: string;
  create?: (blob: Blob) => Promise<string>;
  onDiscard?: (lid: string) => void;
  onClose: () => void;
}) {
  const { engine } = useServices();
  const item = useItem(lid);
  const key = useReplacedKey(lid);
  const [source, setSource] = useState<InkSource | null>(lid ? null : { kind: 'drawing', strokes: [] });
  const [failed, setFailed] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!lid) return;
    let alive = true;
    engine
      .readBlob(lid)
      .then((b) => b.text())
      .then((svg) => {
        const strokes = strokesFromSvg(svg);
        if (!alive) return;
        if (strokes) setSource({ kind: 'drawing', strokes });
        else setFailed(true);
      })
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, [engine, lid, key]);

  // El teclado no debe seguir escribiendo en la nota que queda debajo.
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    ref.current?.focus({ preventScroll: true });
    return () => prev?.focus?.({ preventScroll: true });
  }, []);

  const loading = <div className="ink-loading">Abriendo…</div>;
  return (
    <div className="drawing-cover" role="dialog" aria-modal="true" aria-label="Dibujo" tabIndex={-1} ref={ref}>
      {source && (!lid || item) ? (
        <Suspense fallback={loading}>
          <InkEditor key={key} item={item ?? undefined} source={source} embedded create={create} onDiscard={onDiscard} onClose={onClose} />
        </Suspense>
      ) : failed ? (
        <Empty title="No se pudo abrir el dibujo">
          <button className="btn" onClick={onClose}>
            Volver a la nota
          </button>
        </Empty>
      ) : (
        loading
      )}
    </div>
  );
}
