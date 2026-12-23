import { lazy } from 'react';

/** El editor de tinta (con pdf.js) se carga solo cuando se abre un PDF, se anota una imagen o se dibuja. */
export const InkEditor = lazy(() => import('./InkEditor').then((m) => ({ default: m.InkEditor })));
